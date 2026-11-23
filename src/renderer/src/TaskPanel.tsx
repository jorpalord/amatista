// E2.7 (docs/_arch/evolucion/CONTRACT_E2_TAREAS_CON_EVIDENCIA.md §5, §6): interfaz minima de las tareas con evidencia.
// Un boton en el encabezado del panel muestra la tarea activa del chat (titulo y estado) y abre la tarjeta: contrato,
// estado y lo que falta, ejecuciones, comprobaciones (todas, tambien las que fallaron o quedaron obsoletas) y el boton
// Aceptar. Criterio de cierre: una tarea se audita sin leer el chat. Todo sale de main (ipc-tasks.ts); la interfaz no
// deriva ningun estado propio.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type {
  AcceptanceCriterion,
  CheckProcedure,
  CheckStatus,
  EvidenceKind,
  EvidenceState,
  GapReason,
  StoredTask,
  StoredTaskCheck,
  TaskContract,
  TaskDetail,
  TaskResult,
  TaskRunSummary,
  UsageRecord
} from '../../shared/types'

const STATE_LABEL: Record<EvidenceState, string> = {
  propuesto: 'Propuesta',
  implementado: 'Implementada',
  pendiente_de_comprobar: 'Falta comprobar',
  comprobado: 'Comprobada',
  aceptado: 'Aceptada'
}

const STATE_EXPLANATION: Record<EvidenceState, string> = {
  propuesto: 'Todavía no hay trabajo registrado en esta tarea.',
  implementado: 'Hubo trabajo, y desde el último cambio no corrió ninguna comprobación obligatoria.',
  pendiente_de_comprobar: 'Hay comprobaciones obligatorias que faltan, fallaron o no pueden correr.',
  comprobado: 'Todas las comprobaciones obligatorias pasaron sobre la versión actual del trabajo.',
  aceptado: 'La aceptaste, y el trabajo no cambió después.'
}

const GAP_LABEL: Record<GapReason, string> = {
  sin_resultado: 'sin resultado sobre la versión actual',
  fallo: 'falló',
  inconcluso: 'no concluyó',
  omitido: 'se omitió',
  sin_acceso: 'no puede correr (sandbox de solo lectura)'
}

const CHECK_LABEL: Record<CheckStatus, string> = {
  passed: 'pasó',
  failed: 'falló',
  skipped: 'omitida',
  inconclusive: 'no concluyó'
}

const LIFECYCLE_LABEL: Record<string, string> = {
  en_cola: 'en cola',
  ejecutando: 'ejecutando',
  esperando_aprobacion: 'esperando aprobación',
  terminado: 'terminó',
  fallido: 'falló',
  cancelado: 'cancelada',
  interrumpido: 'interrumpida'
}

const formatTime = (iso?: string): string => (iso ? new Date(iso).toLocaleString() : '—')

function durationOf(startedAt: string, endedAt?: string): string {
  if (!endedAt) return 'en curso'
  const seconds = Math.max(0, Math.round((Date.parse(endedAt) - Date.parse(startedAt)) / 1000))
  return seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} min ${seconds % 60} s`
}

function describeProcedure(check?: CheckProcedure): string {
  if (!check) return 'Sin comprobación: se acepta solo por revisión humana.'
  if (check.kind === 'command') return `Comando: ${check.command} (código esperado ${check.expectExitCode}, máximo ${Math.round(check.timeoutMs / 1000)} s)`
  if (check.kind === 'diagnostics') return `Diagnósticos de ${check.paths.join(', ')} (máximo ${check.maxErrors} error(es))`
  return `Manual: ${check.instructions}`
}

/** Uso de la ejecucion: los datos que hay, y "desconocido" cuando no se informo (nunca 0 inventado). */
function describeUsage(usage?: UsageRecord): string {
  if (!usage || usage.tokenSource === 'unknown') return 'tokens: desconocido'
  const parts = [
    usage.inputTokens !== undefined ? `entrada ${usage.inputTokens}` : null,
    usage.outputTokens !== undefined ? `salida ${usage.outputTokens}` : null,
    usage.cachedTokens !== undefined ? `caché ${usage.cachedTokens}` : null,
    usage.reasoningTokens !== undefined ? `razonamiento ${usage.reasoningTokens}` : null
  ].filter(Boolean)
  const cost = usage.costUsd !== undefined ? ` · costo USD ${usage.costUsd.toFixed(4)} (${usage.costSource})` : ''
  return `tokens: ${parts.join(', ') || (usage.totalTokens !== undefined ? `total ${usage.totalTokens}` : 'desconocido')}${cost}`
}

function StateBadge({ state }: { state: EvidenceState }) {
  return <span className={`task-state task-state-${state}`}>{STATE_LABEL[state]}</span>
}

async function unwrap<T>(pending: Promise<TaskResult<T>>, onError: (message: string) => void): Promise<T | undefined> {
  try {
    const result = await pending
    if (result.ok) return result.value
    onError(result.error)
  } catch (error) {
    onError(error instanceof Error ? error.message : String(error))
  }
  return undefined
}

// ---------------------------------------------------------------------------------------------------------------
// Tarjeta de la tarea

function RunCard({ run, index }: { run: TaskRunSummary; index: number }) {
  const change = run.workspaceChange
  const approvals = run.approvals
  const approvalText = approvals.aprobadas + approvals.rechazadas + approvals.canceladas > 0
    ? `aprobaciones: ${approvals.aprobadas} aprobadas${approvals.porConfianza ? ` (${approvals.porConfianza} por confianza)` : ''}, ${approvals.rechazadas} rechazadas, ${approvals.canceladas} canceladas`
    : 'sin aprobaciones'
  return (
    <li className="task-run">
      <div className="task-run-head">
        <strong>Ejecución {index + 1}</strong>
        <span className={`task-run-lifecycle task-run-${run.lifecycle}`}>{LIFECYCLE_LABEL[run.lifecycle] ?? run.lifecycle}</span>
        <span className="task-muted">{formatTime(run.startedAt)} · {durationOf(run.startedAt, run.endedAt)}</span>
      </div>
      <div className="task-muted">
        {run.engine.modelString || run.engine.modelId} · {run.engine.runtime} · sandbox {run.engine.sandbox}
      </div>
      <div className="task-muted">
        {describeUsage(run.usage)} · herramientas: {run.toolCalls}{run.failedToolCalls ? ` (${run.failedToolCalls} con error)` : ''} · {approvalText}
      </div>
      {change && (
        <div className="task-muted">
          {change.measured
            ? `Workspace medido: ${change.changed ? `${change.paths.length} archivo(s) cambiado(s)` : 'sin cambios'}${change.headMoved ? ', hubo commits nuevos' : ''}${change.partial ? ' (medición parcial)' : ''}${change.ambiguous ? ' (otra ejecución trabajó a la vez: atribución no segura)' : ''}`
            : 'El workspace no se pudo medir (no es Git o falló la foto): la evidencia de cambios es parcial.'}
        </div>
      )}
      {run.changedPaths.length > 0 && (
        <details>
          <summary>Archivos cambiados ({run.changedPaths.length})</summary>
          <ul className="task-paths">{run.changedPaths.map(file => <li key={file}><code>{file}</code></li>)}</ul>
        </details>
      )}
      {run.errors.length > 0 && <div className="task-errors">{run.errors.map((message, i) => <div key={i}>Error: {message || 'sin mensaje'}</div>)}</div>}
      {run.notes.length > 0 && (
        <details>
          <summary>Notas ({run.notes.length})</summary>
          {run.notes.map((note, i) => <pre key={i} className="task-excerpt"><span className="task-muted">{note.kind}</span>{'\n'}{note.text}</pre>)}
        </details>
      )}
    </li>
  )
}

function CheckRow({ check, criterionText, obsolete }: { check: StoredTaskCheck; criterionText: string; obsolete: boolean }) {
  return (
    <li className={obsolete ? 'task-check obsolete' : 'task-check'}>
      <div className="task-run-head">
        <span className={`task-check-status task-check-${check.status}`}>{CHECK_LABEL[check.status]}</span>
        <span>{criterionText}</span>
        {check.exitCode !== undefined && <span className="task-muted">código {check.exitCode}</span>}
        <span className="task-muted">{formatTime(check.endedAt ?? check.startedAt)}</span>
        {obsolete && <span className="task-obsolete-tag">obsoleta: el trabajo cambió después</span>}
      </div>
      {check.outputExcerpt && (
        <details>
          <summary>Salida</summary>
          <pre className="task-excerpt">{check.outputExcerpt}</pre>
        </details>
      )}
    </li>
  )
}

interface TaskCardProps {
  detail: TaskDetail
  chatId: string
  busy: string | null
  onRunAll: () => void
  onRunOne: (criterionId: string, manual?: { passed: boolean; note?: string }) => void
  onAccept: () => void
  onSetActive: (active: boolean) => void
  onDelete: () => void
}

/** La tarjeta de una tarea. Tambien la usa la cara de arriba del espacio cubico (K3, ActiveTaskSection). */
export function TaskCard({ detail, chatId, busy, onRunAll, onRunOne, onAccept, onSetActive, onDelete }: TaskCardProps) {
  const { task, evidence } = detail
  const [notes, setNotes] = useState<Record<string, string>>({})
  const obsolete = useMemo(() => new Set(detail.obsoleteCheckIds), [detail.obsoleteCheckIds])
  const gapByCriterion = useMemo(() => new Map(evidence.gaps.map(gap => [gap.criterionId, gap.reason])), [evidence.gaps])
  const textOf = (criterionId: string): string => task.contract.acceptance.find(c => c.id === criterionId)?.text ?? criterionId
  const latestCheck = (criterionId: string): StoredTaskCheck | undefined =>
    [...detail.checks].reverse().find(check => check.criterionId === criterionId)
  const hasAutomatic = task.contract.acceptance.some(c => c.check && c.check.kind !== 'manual')
  const activeHere = task.activeChatId === chatId
  const contract = task.contract

  return (
    <div className="task-card">
      <div className="task-card-head">
        <h2>{task.title}</h2>
        <StateBadge state={evidence.state} />
      </div>
      <p className="task-explanation">{STATE_EXPLANATION[evidence.state]}</p>
      {task.acceptedAt && (
        <p className={evidence.acceptanceStale ? 'task-warning' : 'task-muted'}>
          Aceptada el {formatTime(task.acceptedAt)} desde {task.acceptedSource === 'phone' ? 'el teléfono' : 'la PC'}.
          {evidence.acceptanceStale && ' El trabajo cambió después: esa aceptación ya no vale.'}
        </p>
      )}
      <p className="task-muted">
        {activeHere ? 'Activa en este chat: sus próximos turnos se registran en ella.' : task.activeChatId ? 'Activa en otro chat.' : 'No está activa en ningún chat.'}
        {detail.lastChangeAt ? ` Último cambio: ${formatTime(detail.lastChangeAt)}.` : ''}
      </p>

      <section className="task-section">
        <h3>Pedido</h3>
        <p className="task-objective">{contract.objective}</p>
        {contract.constraints.length > 0 && (
          <>
            <div className="task-label">Restricciones</div>
            <ul>{contract.constraints.map((item, i) => <li key={i}>{item}</li>)}</ul>
          </>
        )}
        <div className="task-label">Workspace</div>
        <ul>{contract.authorizedResources.workspaces.map(ws => <li key={ws}><code>{ws}</code></li>)}</ul>
        <div className="task-muted">Evidencia pedida: {contract.evidenceRequired.join(', ') || 'ninguna'}</div>
      </section>

      <section className="task-section">
        <h3>Criterios de aceptación</h3>
        <ul className="task-criteria">
          {contract.acceptance.map(criterion => {
            const latest = latestCheck(criterion.id)
            const gap = gapByCriterion.get(criterion.id)
            const isManual = criterion.check?.kind === 'manual'
            return (
              <li key={criterion.id} className="task-criterion">
                <div className="task-run-head">
                  <strong>{criterion.text}</strong>
                  <span className="task-muted">{criterion.required ? 'obligatorio' : 'opcional'}</span>
                  {latest && (
                    <span className={`task-check-status task-check-${latest.status}`}>
                      {CHECK_LABEL[latest.status]}{obsolete.has(latest.id) ? ' (obsoleta)' : ''}
                    </span>
                  )}
                </div>
                <div className="task-muted">{describeProcedure(criterion.check)}</div>
                {gap && <div className="task-warning">Falta: {GAP_LABEL[gap]}</div>}
                {criterion.check && !isManual && (
                  <button className="task-btn" disabled={busy !== null} onClick={() => onRunOne(criterion.id)}>Correr</button>
                )}
                {isManual && (
                  <div className="task-manual">
                    <input
                      placeholder="Nota (opcional)"
                      value={notes[criterion.id] ?? ''}
                      onChange={event => setNotes(current => ({ ...current, [criterion.id]: event.target.value }))}
                    />
                    <button className="task-btn" disabled={busy !== null} onClick={() => onRunOne(criterion.id, { passed: true, note: notes[criterion.id] })}>Pasa</button>
                    <button className="task-btn" disabled={busy !== null} onClick={() => onRunOne(criterion.id, { passed: false, note: notes[criterion.id] })}>No pasa</button>
                  </div>
                )}
              </li>
            )
          })}
          {contract.acceptance.length === 0 && <li className="task-muted">Sin criterios: se acepta solo por revisión humana.</li>}
        </ul>
      </section>

      <section className="task-section">
        <h3>Ejecuciones ({detail.runs.length})</h3>
        {detail.runs.length === 0
          ? <p className="task-muted">Ninguna todavía. Los turnos de un chat con esta tarea activa se registran acá.</p>
          : <ul className="task-runs">{[...detail.runs].reverse().map(run => <RunCard key={run.id} run={run} index={detail.runs.indexOf(run)} />)}</ul>}
      </section>

      <section className="task-section">
        <h3>Comprobaciones ({detail.checks.length}{evidence.obsoleteChecks ? `, ${evidence.obsoleteChecks} obsoleta(s)` : ''})</h3>
        {detail.checks.length === 0
          ? <p className="task-muted">Ninguna todavía.</p>
          : <ul className="task-checks">{[...detail.checks].reverse().map(check => (
              <CheckRow key={check.id} check={check} criterionText={textOf(check.criterionId)} obsolete={obsolete.has(check.id)} />
            ))}</ul>}
      </section>

      <div className="task-actions">
        {hasAutomatic && <button className="task-btn" disabled={busy !== null} onClick={onRunAll}>Correr comprobaciones</button>}
        <button className="task-btn primary" disabled={busy !== null || evidence.state === 'aceptado'} onClick={onAccept}>
          {evidence.state === 'aceptado' ? 'Aceptada' : 'Aceptar'}
        </button>
        <button className="task-btn" disabled={busy !== null} onClick={() => onSetActive(!activeHere)}>
          {activeHere ? 'Quitar de este chat' : 'Activar en este chat'}
        </button>
        <button className="task-btn danger" disabled={busy !== null} onClick={onDelete}>Borrar</button>
        {busy && <span className="task-muted">{busy}</span>}
      </div>
    </div>
  )
}

/** Aceptar una tarea que no esta comprobada pide confirmacion: la aceptacion queda registrada con ese estado. */
export function confirmAcceptance(current: TaskDetail): boolean {
  const state = current.evidence.state
  if (state === 'comprobado') return true
  const missing = current.evidence.gaps.length
  const reason = `La tarea está en "${STATE_LABEL[state]}"${missing ? ` y faltan ${missing} comprobación(es) obligatoria(s)` : ''}.`
  return window.confirm(`${reason}\n\n¿Aceptarla igual? La aceptación queda registrada con ese estado.`)
}

export function confirmTaskDeletion(current: TaskDetail): boolean {
  return window.confirm(`¿Borrar la tarea "${current.task.title}"? Deja de recibir turnos; su registro queda.`)
}

// ---------------------------------------------------------------------------------------------------------------
// Alta de una tarea

type CheckKindDraft = 'none' | 'command' | 'diagnostics' | 'manual'
interface CriterionDraft {
  text: string
  required: boolean
  kind: CheckKindDraft
  command: string
  timeoutSeconds: string
  expectExitCode: string
  paths: string
  maxErrors: string
  instructions: string
}

const emptyCriterion = (): CriterionDraft => ({
  text: '', required: true, kind: 'command', command: '', timeoutSeconds: '120', expectExitCode: '0', paths: '', maxErrors: '0', instructions: ''
})

function toCriterion(draft: CriterionDraft, index: number): AcceptanceCriterion {
  const base = { id: `c${index + 1}`, text: draft.text.trim(), required: draft.required }
  if (draft.kind === 'command') {
    return { ...base, check: { kind: 'command', command: draft.command.trim(), cwd: 'workspace', timeoutMs: Math.round(Number(draft.timeoutSeconds) * 1000), expectExitCode: Number(draft.expectExitCode) } }
  }
  if (draft.kind === 'diagnostics') {
    return { ...base, check: { kind: 'diagnostics', paths: draft.paths.split(',').map(item => item.trim()).filter(Boolean), maxErrors: Number(draft.maxErrors) } }
  }
  if (draft.kind === 'manual') return { ...base, check: { kind: 'manual', instructions: draft.instructions.trim() } }
  return base
}

function CreateTaskForm({ workspacePath, busy, onCreate, onCancel }: {
  workspacePath: string
  busy: string | null
  onCreate: (title: string, contract: TaskContract, activate: boolean) => void
  onCancel: () => void
}) {
  const [title, setTitle] = useState('')
  const [objective, setObjective] = useState('')
  const [constraints, setConstraints] = useState('')
  const [workspace, setWorkspace] = useState(workspacePath)
  const [criteria, setCriteria] = useState<CriterionDraft[]>([emptyCriterion()])
  const [activate, setActivate] = useState(true)
  const update = (index: number, patch: Partial<CriterionDraft>): void =>
    setCriteria(current => current.map((item, i) => (i === index ? { ...item, ...patch } : item)))

  function submit(): void {
    const acceptance = criteria.map(toCriterion)
    const evidence: EvidenceKind[] = ['diff']
    if (acceptance.some(c => c.check)) evidence.push('checks')
    if (acceptance.length === 0 || acceptance.some(c => !c.check || c.check.kind === 'manual')) evidence.push('human-review')
    onCreate(title, {
      objective: objective.trim(),
      constraints: constraints.split('\n').map(line => line.trim()).filter(Boolean),
      authorizedResources: { workspaces: workspace.trim() ? [workspace.trim()] : [] },
      acceptance,
      evidenceRequired: evidence
    }, activate)
  }

  return (
    <div className="task-form">
      <h2>Nueva tarea</h2>
      <label>Título<input value={title} onChange={event => setTitle(event.target.value)} /></label>
      <label>Objetivo<textarea rows={3} value={objective} onChange={event => setObjective(event.target.value)} /></label>
      <label>Restricciones (una por línea)<textarea rows={2} value={constraints} onChange={event => setConstraints(event.target.value)} /></label>
      <label>Workspace<input value={workspace} onChange={event => setWorkspace(event.target.value)} /></label>
      <div className="task-label">Criterios de aceptación</div>
      {criteria.map((draft, index) => (
        <div key={index} className="task-form-criterion">
          <input placeholder={`Criterio ${index + 1}`} value={draft.text} onChange={event => update(index, { text: event.target.value })} />
          <label className="task-inline"><input type="checkbox" checked={draft.required} onChange={event => update(index, { required: event.target.checked })} /> obligatorio</label>
          <select value={draft.kind} onChange={event => update(index, { kind: event.target.value as CheckKindDraft })}>
            <option value="command">Comando</option>
            <option value="diagnostics">Diagnósticos</option>
            <option value="manual">Manual</option>
            <option value="none">Sin comprobación</option>
          </select>
          {draft.kind === 'command' && (
            <>
              <input placeholder="Comando (p. ej. npm test)" value={draft.command} onChange={event => update(index, { command: event.target.value })} />
              <label className="task-inline">máximo (s)<input className="task-num" value={draft.timeoutSeconds} onChange={event => update(index, { timeoutSeconds: event.target.value })} /></label>
              <label className="task-inline">código esperado<input className="task-num" value={draft.expectExitCode} onChange={event => update(index, { expectExitCode: event.target.value })} /></label>
            </>
          )}
          {draft.kind === 'diagnostics' && (
            <>
              <input placeholder="Archivos, separados por coma" value={draft.paths} onChange={event => update(index, { paths: event.target.value })} />
              <label className="task-inline">máximo de errores<input className="task-num" value={draft.maxErrors} onChange={event => update(index, { maxErrors: event.target.value })} /></label>
            </>
          )}
          {draft.kind === 'manual' && (
            <input placeholder="Qué tiene que revisar el humano" value={draft.instructions} onChange={event => update(index, { instructions: event.target.value })} />
          )}
          <button className="task-btn" onClick={() => setCriteria(current => current.filter((_, i) => i !== index))}>Quitar</button>
        </div>
      ))}
      <button className="task-btn" onClick={() => setCriteria(current => [...current, emptyCriterion()])}>+ Criterio</button>
      <label className="task-inline"><input type="checkbox" checked={activate} onChange={event => setActivate(event.target.checked)} /> Activar en este chat</label>
      <div className="task-actions">
        <button className="task-btn primary" disabled={busy !== null} onClick={submit}>Crear</button>
        <button className="task-btn" onClick={onCancel}>Cancelar</button>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------------------------------------------
// Boton del encabezado + ventana

type View = { kind: 'detail'; taskId: string } | { kind: 'list' } | { kind: 'create' }

export function TaskControl({ chatId, workspacePath, turnActive }: { chatId: string; workspacePath: string; turnActive: boolean }) {
  const api = window.universalAgent
  const [active, setActive] = useState<TaskDetail | null>(null)
  const [open, setOpen] = useState(false)
  const [view, setView] = useState<View>({ kind: 'list' })
  const [detail, setDetail] = useState<TaskDetail | null>(null)
  const [tasks, setTasks] = useState<StoredTask[]>([])
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState('')

  const refreshActive = useCallback(async (): Promise<TaskDetail | null> => {
    const value = await unwrap(api.activeTaskForChat(chatId), setError)
    setActive(value ?? null)
    return value ?? null
  }, [api, chatId])

  // La tarea activa del chat: al cambiar de chat, al terminar cada turno y al cerrar la ventana.
  useEffect(() => { void refreshActive() }, [refreshActive, turnActive, open])
  // E5.4: el telefono puede aceptar una tarea; cada accion remota cambia el estado del acceso remoto y el boton se
  // pone al dia (la ventana abierta ya se refresca sola cada 3 s).
  useEffect(() => api.onRemoteAccessStatus(() => { void refreshActive() }), [api, refreshActive])

  const loadView = useCallback(async (next: View): Promise<void> => {
    setView(next)
    if (next.kind === 'detail') {
      const value = await unwrap(api.taskDetail(next.taskId), setError)
      if (value) setDetail(value)
    } else if (next.kind === 'list') {
      setTasks((await unwrap(api.listTasks(), setError)) ?? [])
    }
  }, [api])

  // Mientras la ventana esta abierta, la tarjeta se mantiene al dia (un turno puede estar corriendo).
  useEffect(() => {
    if (!open || view.kind !== 'detail' || busy) return
    const timer = window.setInterval(() => { void unwrap(api.taskDetail(view.taskId), () => {}).then(value => { if (value) setDetail(value) }) }, 3000)
    return () => window.clearInterval(timer)
  }, [api, open, view, busy])

  async function openWindow(): Promise<void> {
    setError('')
    setOpen(true)
    const current = await refreshActive()
    await loadView(current ? { kind: 'detail', taskId: current.task.id } : { kind: 'list' })
  }

  async function act(label: string, work: () => Promise<TaskResult<TaskDetail>>): Promise<void> {
    setBusy(label)
    setError('')
    const value = await unwrap(work(), setError)
    if (value) setDetail(value)
    setBusy(null)
    void refreshActive()
  }

  function accept(current: TaskDetail): void {
    if (!confirmAcceptance(current)) return
    void act('Aceptando…', () => api.acceptTask(current.task.id))
  }

  async function setActiveHere(current: TaskDetail, makeActive: boolean): Promise<void> {
    const done = await unwrap(api.setActiveTask(chatId, makeActive ? current.task.id : null), setError)
    if (done !== undefined) await loadView({ kind: 'detail', taskId: current.task.id })
    void refreshActive()
  }

  async function remove(current: TaskDetail): Promise<void> {
    if (!confirmTaskDeletion(current)) return
    const done = await unwrap(api.deleteTask(current.task.id), setError)
    if (done !== undefined) await loadView({ kind: 'list' })
    void refreshActive()
  }

  async function create(title: string, contract: TaskContract, activate: boolean): Promise<void> {
    setBusy('Creando…')
    setError('')
    const value = await unwrap(api.createTask({ title, contract, chatId, activate }), setError)
    setBusy(null)
    if (value) {
      setDetail(value)
      setView({ kind: 'detail', taskId: value.task.id })
      void refreshActive()
    }
  }

  const label = active ? `${active.task.title} · ${STATE_LABEL[active.evidence.state]}` : 'Tarea'
  return (
    <>
      <button
        className={active ? `topbar-btn task-header-btn task-header-${active.evidence.state}` : 'topbar-btn task-header-btn'}
        title={active ? `Tarea activa: ${label}` : 'Tareas con evidencia de este chat'}
        onClick={() => void openWindow()}
      >
        <span className="task-header-label">📋 {label}</span>
      </button>
      {open && createPortal(
        <div className="task-overlay" onClick={() => setOpen(false)}>
          <div className="task-shell" role="dialog" aria-label="Tarea" onClick={event => event.stopPropagation()}>
            <div className="task-bar">
              <div className="task-tabs">
                <button className={view.kind === 'list' ? 'task-tab active' : 'task-tab'} onClick={() => void loadView({ kind: 'list' })}>Todas las tareas</button>
                {active && (
                  <button className={view.kind === 'detail' && view.taskId === active.task.id ? 'task-tab active' : 'task-tab'} onClick={() => void loadView({ kind: 'detail', taskId: active.task.id })}>
                    Activa en este chat
                  </button>
                )}
                <button className={view.kind === 'create' ? 'task-tab active' : 'task-tab'} onClick={() => setView({ kind: 'create' })}>Nueva tarea</button>
              </div>
              <button className="topbar-btn" title="Cerrar" onClick={() => setOpen(false)}>×</button>
            </div>
            <div className="task-body">
              {error && <pre className="task-error">{error}</pre>}
              {view.kind === 'detail' && detail && detail.task.id === view.taskId && (
                <TaskCard
                  detail={detail}
                  chatId={chatId}
                  busy={busy}
                  onRunAll={() => void act('Corriendo comprobaciones…', () => api.runTaskChecks(detail.task.id))}
                  onRunOne={(criterionId, manual) => void act(manual ? 'Guardando…' : 'Corriendo…', () => api.runTaskCheck({ taskId: detail.task.id, criterionId, ...(manual ? { manual } : {}) }))}
                  onAccept={() => accept(detail)}
                  onSetActive={makeActive => void setActiveHere(detail, makeActive)}
                  onDelete={() => void remove(detail)}
                />
              )}
              {view.kind === 'list' && (
                <ul className="task-list">
                  {tasks.length === 0 && <li className="task-muted">No hay tareas. Creá una con "Nueva tarea".</li>}
                  {tasks.map(task => (
                    <li key={task.id} className="task-list-item">
                      <button className="task-list-open" onClick={() => void loadView({ kind: 'detail', taskId: task.id })}>
                        <strong>{task.title}</strong>
                        <span className="task-muted">{task.activeChatId === chatId ? 'activa en este chat' : task.activeChatId ? 'activa en otro chat' : ''}</span>
                      </button>
                      <StateBadge state={task.evidenceState} />
                    </li>
                  ))}
                </ul>
              )}
              {view.kind === 'create' && (
                <CreateTaskForm workspacePath={workspacePath} busy={busy} onCreate={(t, c, a) => void create(t, c, a)} onCancel={() => void loadView({ kind: 'list' })} />
              )}
            </div>
          </div>
        </div>,
        document.body
      )}
    </>
  )
}

// ---------------------------------------------------------------------------------------------------------------
// Espacio cubico, K3 (docs/_experiments/cubic-interface/DISENO_V2_PANELES_Y_XR.md, D2): la tarea activa del chat de
// frente, en la cara de arriba. Misma tarjeta y mismas acciones que la ventana de arriba (correr comprobaciones,
// Aceptar, activar, borrar), con las mismas confirmaciones. `live`: la cara esta de frente; mientras, se mantiene al dia.

export function ActiveTaskSection({ chatId, live }: { chatId: string; live: boolean }) {
  const api = window.universalAgent
  const [detail, setDetail] = useState<TaskDetail | null | undefined>(undefined) // undefined = cargando
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState('')
  // El cubo gira: una respuesta que llega tarde no puede pintar la tarea de otro chat.
  const chatRef = useRef(chatId)
  chatRef.current = chatId

  const refresh = useCallback(async (): Promise<void> => {
    const forChat = chatId
    const value = await unwrap(api.activeTaskForChat(forChat), message => { if (chatRef.current === forChat) setError(message) })
    if (chatRef.current === forChat) setDetail(value ?? null)
  }, [api, chatId])

  useEffect(() => { setDetail(undefined); setError(''); void refresh() }, [refresh])
  useEffect(() => {
    if (!live || busy) return
    const timer = window.setInterval(() => { void refresh() }, 3000)
    return () => window.clearInterval(timer)
  }, [live, busy, refresh])

  async function act(label: string, work: () => Promise<TaskResult<TaskDetail | null>>): Promise<void> {
    setBusy(label)
    setError('')
    await unwrap(work(), setError)
    setBusy(null)
    await refresh()
  }

  if (detail === undefined) return <p className="task-muted">Cargando la tarea…</p>
  return (
    <>
      {error && <pre className="task-error">{error}</pre>}
      {detail === null
        ? <p className="task-muted">Este chat no tiene una tarea activa. Se crea o se activa con el botón "Tarea" del panel.</p>
        : (
          <TaskCard
            detail={detail}
            chatId={chatId}
            busy={busy}
            onRunAll={() => void act('Corriendo comprobaciones…', () => api.runTaskChecks(detail.task.id))}
            onRunOne={(criterionId, manual) => void act(manual ? 'Guardando…' : 'Corriendo…', () => api.runTaskCheck({ taskId: detail.task.id, criterionId, ...(manual ? { manual } : {}) }))}
            onAccept={() => { if (confirmAcceptance(detail)) void act('Aceptando…', () => api.acceptTask(detail.task.id)) }}
            onSetActive={makeActive => void act('Guardando…', () => api.setActiveTask(chatId, makeActive ? detail.task.id : null))}
            onDelete={() => { if (confirmTaskDeletion(detail)) void act('Borrando…', () => api.deleteTask(detail.task.id)) }}
          />
        )}
    </>
  )
}
