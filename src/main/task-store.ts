// E2.1 (docs/_arch/evolucion/CONTRACT_E2_TAREAS_CON_EVIDENCIA.md): tareas con evidencia -- validacion del pedido,
// derivacion PURA del estado de evidencia y alta/lectura de tareas. E2.2: la tarea activa de cada chat, los hechos
// que salen del registro de sus ejecuciones y el estado derivado guardado al terminar cada una. Las comprobaciones
// las corre el CheckRunner en E2.6; la aceptacion la escribe la accion humana (E2.7).
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { getChatDatabase } from './chat-store'
import { WORKSPACE_CHANGE_TOOL_NAMES } from './composed-tools'
import { listRunEvents, recordOnStoredRun } from './run-store'
import type {
  AcceptanceCriterion,
  AuxiliaryUsage,
  CheckProcedure,
  CheckStatus,
  CriterionGap,
  EngineIdentity,
  GapReason,
  RunError,
  StoredTaskCheck,
  TaskDetail,
  TaskEvidence,
  TaskRunSummary,
  UsageRecord,
  WorkspaceChange,
  EvidenceKind,
  EvidenceState,
  RunLifecycle,
  SandboxMode,
  StoredTask,
  TaskContract,
  TaskId
} from '../shared/types'

// ---------------------------------------------------------------------------------------------------------------
// Validacion del pedido

const EVIDENCE_KINDS: ReadonlySet<EvidenceKind> = new Set(['diff', 'checks', 'human-review'])
/** Tope de una comprobacion por comando (30 min): un valor mayor casi seguro es un error de unidades. */
export const MAX_CHECK_TIMEOUT_MS = 30 * 60_000

const nonEmpty = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0

function validateProcedure(where: string, check: CheckProcedure): string[] {
  switch (check.kind) {
    case 'command': {
      const errors: string[] = []
      if (!nonEmpty(check.command)) errors.push(`${where}: el comando esta vacio.`)
      if (check.cwd !== 'workspace') errors.push(`${where}: el comando corre en el workspace de la tarea (cwd 'workspace').`)
      if (!Number.isInteger(check.timeoutMs) || check.timeoutMs <= 0 || check.timeoutMs > MAX_CHECK_TIMEOUT_MS) {
        errors.push(`${where}: el tiempo maximo tiene que ser un entero de 1 a ${MAX_CHECK_TIMEOUT_MS} ms.`)
      }
      if (!Number.isInteger(check.expectExitCode)) errors.push(`${where}: el codigo de salida esperado tiene que ser un entero.`)
      return errors
    }
    case 'diagnostics': {
      const errors: string[] = []
      if (!Array.isArray(check.paths) || check.paths.length === 0 || !check.paths.every(nonEmpty)) {
        errors.push(`${where}: hace falta al menos una ruta para los diagnosticos.`)
      }
      if (!Number.isInteger(check.maxErrors) || check.maxErrors < 0) errors.push(`${where}: el maximo de errores tiene que ser un entero >= 0.`)
      return errors
    }
    case 'manual':
      return nonEmpty(check.instructions) ? [] : [`${where}: la comprobacion manual necesita instrucciones.`]
    default:
      return [`${where}: tipo de comprobacion desconocido.`]
  }
}

/** Errores del pedido (vacio = valido). Mensajes para mostrar tal cual. */
export function validateTaskContract(contract: TaskContract): string[] {
  const errors: string[] = []
  if (!nonEmpty(contract.objective)) errors.push('Falta el objetivo.')
  if (!Array.isArray(contract.constraints) || !contract.constraints.every(nonEmpty)) errors.push('Las restricciones tienen que ser textos no vacios.')
  const workspaces = contract.authorizedResources?.workspaces
  if (!Array.isArray(workspaces) || !workspaces.every(nonEmpty)) errors.push('Los workspaces autorizados tienen que ser rutas no vacias.')

  const ids = new Set<string>()
  for (const [index, criterion] of (contract.acceptance ?? []).entries()) {
    const where = `Criterio ${index + 1}${nonEmpty(criterion.id) ? ` (${criterion.id})` : ''}`
    if (!nonEmpty(criterion.id)) errors.push(`${where}: falta el id.`)
    else if (ids.has(criterion.id)) errors.push(`${where}: el id esta repetido.`)
    else ids.add(criterion.id)
    if (!nonEmpty(criterion.text)) errors.push(`${where}: falta el texto.`)
    if (typeof criterion.required !== 'boolean') errors.push(`${where}: falta indicar si es obligatorio.`)
    if (criterion.check) errors.push(...validateProcedure(where, criterion.check))
  }

  const runsInWorkspace = (contract.acceptance ?? []).some(c => c.check?.kind === 'command' || c.check?.kind === 'diagnostics')
  if (runsInWorkspace && Array.isArray(workspaces) && workspaces.length === 0) {
    errors.push('Hay comprobaciones que corren en el workspace: hace falta al menos un workspace autorizado.')
  }

  const evidence = contract.evidenceRequired ?? []
  if (!Array.isArray(evidence) || !evidence.every(kind => EVIDENCE_KINDS.has(kind))) errors.push('Tipo de evidencia desconocido.')
  else if (new Set(evidence).size !== evidence.length) errors.push('Un tipo de evidencia esta repetido.')
  if (evidence.includes('checks') && !(contract.acceptance ?? []).some(c => c.check)) {
    errors.push('Se pide evidencia de comprobaciones pero ningun criterio tiene una comprobacion.')
  }
  return errors
}

// ---------------------------------------------------------------------------------------------------------------
// Derivacion PURA del estado de evidencia (contrato E2 §4.1)

/** Contrato E2 §4.4: con el sandbox `read-only` solo corren `diagnostics` y `manual`. */
export function checkCanRunInSandbox(check: CheckProcedure, sandbox: SandboxMode): boolean {
  return sandbox !== 'read-only' || check.kind !== 'command'
}

/** Lo que se sabe de una ejecucion de la tarea (lo arma E2.2 a partir de task_runs/run_events). */
export interface EvidenceRunFact {
  lifecycle: RunLifecycle
  /** Registro algun cambio o accion con efectos (diario de acciones de E1.6; cambios de E2.5). */
  hadChangesOrActions: boolean
}

/** Resultado de una comprobacion: `at` = cuando termino (o empezo, si no termino). */
export interface EvidenceCheckFact {
  criterionId: string
  status: CheckStatus
  at: string
}

export interface EvidenceFacts {
  criteria: AcceptanceCriterion[]
  runs: EvidenceRunFact[]
  /** Hora del ultimo cambio registrado (ISO), o null si ninguno. */
  lastChangeAt: string | null
  checks: EvidenceCheckFact[]
  /** Sandbox con el que corren las comprobaciones de la tarea. */
  sandbox: SandboxMode
  /** Aceptacion humana (ISO), o null. */
  acceptedAt: string | null
}

// E2.7: GapReason, CriterionGap y TaskEvidence viven en shared/types.ts (los usa la interfaz).
export type { CriterionGap, GapReason, TaskEvidence } from '../shared/types'

const GAP_BY_STATUS: Record<Exclude<CheckStatus, 'passed'>, GapReason> = { failed: 'fallo', inconclusive: 'inconcluso', skipped: 'omitido' }

/**
 * Estado de evidencia de una tarea a partir de sus hechos. Pura y determinista: no lee la base ni la hora.
 *
 * Lectura de las transiciones de §4.1 (documentada en docs/_arch/CONTRACT.md → "E2.1"):
 * - `propuesto`: ninguna ejecucion `terminado` registro cambios o acciones.
 * - `implementado`: hay trabajo hecho y, desde el ultimo cambio, no corrio ninguna comprobacion de un criterio
 *   obligatorio. Tambien cuando no hay criterios obligatorios con comprobacion: se acepta solo por revision humana.
 * - `pendiente_de_comprobar`: desde el ultimo cambio corrio al menos una de esas comprobaciones, o alguna no puede
 *   correr (falta acceso), y no todas pasaron.
 * - `comprobado`: hay al menos un criterio obligatorio con comprobacion y TODOS pasaron despues del ultimo cambio.
 * - `aceptado`: aceptacion humana sin cambios posteriores. Un cambio posterior la deja obsoleta (`acceptanceStale`).
 * Un cambio posterior a una comprobacion la deja obsoleta y la tarea vuelve a `implementado`.
 */
export function deriveEvidence(facts: EvidenceFacts): TaskEvidence {
  const lastChange = facts.lastChangeAt
  const current = facts.checks.filter(check => lastChange === null || check.at > lastChange)
  const obsoleteChecks = facts.checks.length - current.length

  const checkable = facts.criteria.filter(criterion => criterion.required && criterion.check)
  const gaps: CriterionGap[] = []
  for (const criterion of checkable) {
    if (!checkCanRunInSandbox(criterion.check!, facts.sandbox)) {
      gaps.push({ criterionId: criterion.id, reason: 'sin_acceso' })
      continue
    }
    const latest = current
      .filter(check => check.criterionId === criterion.id)
      .reduce<EvidenceCheckFact | null>((best, check) => (best === null || check.at >= best.at ? check : best), null)
    if (!latest) gaps.push({ criterionId: criterion.id, reason: 'sin_resultado' })
    else if (latest.status !== 'passed') gaps.push({ criterionId: criterion.id, reason: GAP_BY_STATUS[latest.status] })
  }

  const acceptanceValid = facts.acceptedAt !== null && (lastChange === null || lastChange <= facts.acceptedAt)
  const acceptanceStale = facts.acceptedAt !== null && !acceptanceValid
  const result = (state: EvidenceState): TaskEvidence => ({ state, gaps, obsoleteChecks, acceptanceStale })

  if (acceptanceValid) return result('aceptado')
  const implemented = facts.runs.some(run => run.lifecycle === 'terminado' && run.hadChangesOrActions)
  if (!implemented) return result('propuesto')
  if (checkable.length === 0) return result('implementado')
  if (gaps.length === 0) return result('comprobado')
  const checkableIds = new Set(checkable.map(criterion => criterion.id))
  const verificationStarted = current.some(check => checkableIds.has(check.criterionId))
  const blocked = gaps.some(gap => gap.reason === 'sin_acceso')
  return result(verificationStarted || blocked ? 'pendiente_de_comprobar' : 'implementado')
}

// ---------------------------------------------------------------------------------------------------------------
// Alta y lectura

interface TaskRow {
  id: string
  origin_chat_id: string | null
  active_chat_id: string | null
  accepted_source: string | null
  title: string
  contract_json: string
  evidence_state: string
  created_at: string
  updated_at: string
  accepted_at: string | null
  deleted_at: string | null
}

function toStoredTask(row: TaskRow): StoredTask {
  return {
    id: row.id as TaskId,
    ...(row.origin_chat_id ? { originChatId: row.origin_chat_id } : {}),
    ...(row.active_chat_id ? { activeChatId: row.active_chat_id } : {}),
    title: row.title,
    contract: JSON.parse(row.contract_json) as TaskContract,
    evidenceState: row.evidence_state as EvidenceState,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.accepted_at ? { acceptedAt: row.accepted_at } : {}),
    ...(row.accepted_source === 'pc' || row.accepted_source === 'phone' ? { acceptedSource: row.accepted_source } : {}),
    ...(row.deleted_at ? { deletedAt: row.deleted_at } : {})
  }
}

/** Crea una tarea `propuesto`. Lanza con los errores de validacion si el pedido no es valido (no guarda nada). La
 *  decision 3 del usuario (contrato E2 §7.1): la crea el humano, o el modelo la propone y existe recien al confirmar
 *  -- quien llame a esto ya tiene esa confirmacion. */
export function createTask(input: { title: string; contract: TaskContract; originChatId?: string }): StoredTask {
  const errors = [...(nonEmpty(input.title) ? [] : ['Falta el titulo.']), ...validateTaskContract(input.contract)]
  if (errors.length > 0) throw new Error(`La tarea no es valida:\n- ${errors.join('\n- ')}`)
  const now = new Date().toISOString()
  const id: TaskId = `task_${randomUUID()}`
  getChatDatabase()
    .prepare(`
      INSERT INTO tasks (id, origin_chat_id, title, contract_json, evidence_state, created_at, updated_at, accepted_at, deleted_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL)
    `)
    .run(id, input.originChatId?.trim() || null, input.title.trim(), JSON.stringify(input.contract), 'propuesto' satisfies EvidenceState, now, now)
  return getTask(id)!
}

export function getTask(id: string): StoredTask | null {
  const row = getChatDatabase().prepare('SELECT * FROM tasks WHERE id = ?').get(id) as TaskRow | undefined
  return row ? toStoredTask(row) : null
}

/** Tareas no borradas, de la mas reciente a la mas vieja. */
export function listTasks(): StoredTask[] {
  const rows = getChatDatabase()
    .prepare('SELECT * FROM tasks WHERE deleted_at IS NULL ORDER BY updated_at DESC, rowid DESC')
    .all() as unknown as TaskRow[]
  return rows.map(toStoredTask)
}

// ---------------------------------------------------------------------------------------------------------------
// E2.2 (contrato E2 §3, §5, §6): las ejecuciones se unen a una tarea.
//
// Cada chat puede tener UNA tarea activa (y una tarea esta activa en un chat como mucho): sus turnos se unen a ella.
// Un turno puede traer ademas una tarea explicita (`RunTurnPayload.taskId`: sub-tareas de la etapa 3, el telefono en
// la etapa 5), que manda. La interfaz para elegirla llega en E2.7.

/** Activa `taskId` en `chatId` (o ninguna, con null). La que estaba activa en ese chat deja de estarlo; si la tarea
 *  estaba activa en otro chat, pasa a este. */
export function setActiveTaskForChat(chatId: string, taskId: string | null): void {
  const database = getChatDatabase()
  database.exec('BEGIN IMMEDIATE')
  try {
    if (taskId) {
      const task = getTask(taskId)
      if (!task || task.deletedAt) throw new Error(`La tarea "${taskId}" no existe.`)
    }
    database.prepare('UPDATE tasks SET active_chat_id = NULL WHERE active_chat_id = ?').run(chatId)
    if (taskId) database.prepare('UPDATE tasks SET active_chat_id = ?, updated_at = ? WHERE id = ?').run(chatId, new Date().toISOString(), taskId)
    database.exec('COMMIT')
  } catch (error) {
    database.exec('ROLLBACK')
    throw error
  }
}

export function activeTaskForChat(chatId: string): TaskId | null {
  const row = getChatDatabase().prepare('SELECT id FROM tasks WHERE active_chat_id = ? AND deleted_at IS NULL LIMIT 1').get(chatId) as { id?: string } | undefined
  return (row?.id as TaskId | undefined) ?? null
}

/** Tarea de un turno que empieza: la explicita si existe; si no, la activa del chat. Una explicita que no existe NO
 *  cae en la activa (seria unir el turno a otra tarea sin que nadie lo pida): el turno queda sin tarea. */
export function resolveTaskForRun(chatId: string, explicitTaskId?: string): TaskId | null {
  if (explicitTaskId) {
    const task = getTask(explicitTaskId)
    if (task && !task.deletedAt) return task.id
    console.error(`[amatista] el turno pidio la tarea "${explicitTaskId}", que no existe: se registra sin tarea`)
    return null
  }
  return activeTaskForChat(chatId)
}

/** Lo que dice el registro sobre la tarea: los hechos que consume deriveEvidence. */
export function collectTaskFacts(taskId: string): EvidenceFacts | null {
  const task = getTask(taskId)
  if (!task) return null
  const database = getChatDatabase()
  const runs = database
    .prepare('SELECT id, lifecycle, engine_json FROM task_runs WHERE task_id = ? ORDER BY started_at, rowid')
    .all(taskId) as Array<{ id: string; lifecycle: string; engine_json: string }>

  let lastChangeAt: string | null = null
  const noteChange = (at: string): void => { if (lastChangeAt === null || at > lastChangeAt) lastChangeAt = at }
  const runFacts: EvidenceRunFact[] = runs.map(run => {
    const events = listRunEvents(run.id)
    const startedTool = new Map(events.filter(event => event.kind === 'action_started').map(event => [String(event.payload.actionId), String(event.payload.tool ?? '')]))
    const finished = new Map(events.filter(event => event.kind === 'action_finished').map(event => [String(event.payload.actionId), event.at]))
    let hadChangesOrActions = false
    for (const event of events) {
      if (event.kind === 'file_change') {
        hadChangesOrActions = true
        noteChange(event.at)
      } else if (event.kind === 'workspace_change' && event.payload.measured === true && event.payload.changed === true) {
        // E2.5: lo que midio Amatista en el workspace (tambien lo que un CLI o Codex cambio sin pasar por las tools).
        hadChangesOrActions = true
        noteChange(event.at)
      } else if (event.kind === 'action_started') {
        hadChangesOrActions = true
        // Una herramienta que puede cambiar el workspace cuenta como cambio cuando termina (o desde que empezo, si
        // nunca termino: su efecto es desconocido).
        if (WORKSPACE_CHANGE_TOOL_NAMES.has(startedTool.get(String(event.payload.actionId)) ?? '')) {
          noteChange(finished.get(String(event.payload.actionId)) ?? event.at)
        }
      }
    }
    return { lifecycle: run.lifecycle as RunLifecycle, hadChangesOrActions }
  })

  const checks = (database
    .prepare('SELECT criterion_id, status, started_at, ended_at FROM task_checks WHERE task_id = ? ORDER BY started_at, rowid')
    .all(taskId) as Array<{ criterion_id: string; status: string; started_at: string; ended_at: string | null }>)
    .map(row => ({ criterionId: row.criterion_id, status: row.status as CheckStatus, at: row.ended_at ?? row.started_at }))

  // Sandbox con el que corren las comprobaciones: el de la ultima ejecucion (provisorio hasta el CheckRunner, E2.6).
  const lastEngine = runs.length > 0 ? JSON.parse(runs[runs.length - 1].engine_json) as { sandbox?: SandboxMode } : {}
  return {
    criteria: task.contract.acceptance,
    runs: runFacts,
    lastChangeAt,
    checks,
    sandbox: lastEngine.sandbox ?? 'workspace-write',
    acceptedAt: task.acceptedAt ?? null
  }
}

/** Recalcula y guarda el estado de evidencia de la tarea (al terminar cada ejecucion suya). Nunca escribe `aceptado`
 *  por su cuenta: deriveEvidence solo lo devuelve si ya hay una aceptacion humana guardada. */
export function refreshTaskEvidence(taskId: string): TaskEvidence | null {
  const facts = collectTaskFacts(taskId)
  if (!facts) return null
  const evidence = deriveEvidence(facts)
  getChatDatabase()
    .prepare('UPDATE tasks SET evidence_state = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL')
    .run(evidence.state, new Date().toISOString(), taskId)
  return evidence
}

/** Contrato E2 §5: la evidencia de una tarea (pedido, ejecuciones, ultimo cambio, comprobaciones, faltantes). */
export function getTaskEvidence(taskId: string): { task: StoredTask; evidence: TaskEvidence; facts: EvidenceFacts } | null {
  const task = getTask(taskId)
  const facts = task ? collectTaskFacts(taskId) : null
  return task && facts ? { task, evidence: deriveEvidence(facts), facts } : null
}

/** E2.6: las comprobaciones de la tarea, en orden (todas: las que pasaron, fallaron, se omitieron o no concluyeron). */
export function listTaskChecks(taskId: string): StoredTaskCheck[] {
  const rows = getChatDatabase()
    .prepare('SELECT * FROM task_checks WHERE task_id = ? ORDER BY started_at, rowid')
    .all(taskId) as Array<Record<string, string | number | null>>
  return rows.map(row => ({
    id: String(row.id),
    taskId: String(row.task_id) as TaskId,
    ...(row.run_id ? { runId: String(row.run_id) } : {}),
    criterionId: String(row.criterion_id),
    procedure: JSON.parse(String(row.procedure_json)) as CheckProcedure,
    status: String(row.status) as CheckStatus,
    ...(typeof row.exit_code === 'number' ? { exitCode: row.exit_code } : {}),
    ...(row.output_excerpt !== null ? { outputExcerpt: String(row.output_excerpt) } : {}),
    startedAt: String(row.started_at),
    ...(row.ended_at ? { endedAt: String(row.ended_at) } : {})
  }))
}

// ---------------------------------------------------------------------------------------------------------------
// E2.7 (contrato E2 §5, §6): aceptar y auditar una tarea sin leer el chat.

/** Contrato E2 §5: el UNICO que escribe la aceptacion. La decide el humano (la PC hoy; el telefono en la etapa 5),
 *  sea cual sea el estado: si faltan comprobaciones, la interfaz lo avisa antes. Queda tambien en el registro de la
 *  ultima ejecucion de la tarea. Un cambio posterior la deja obsoleta (deriveEvidence). */
export function acceptTask(taskId: string, source: 'pc' | 'phone', deviceName?: string): TaskDetail {
  const task = getTask(taskId)
  if (!task || task.deletedAt) throw new Error(`La tarea "${taskId}" no existe.`)
  const acceptedAt = new Date().toISOString()
  getChatDatabase().prepare('UPDATE tasks SET accepted_at = ?, accepted_source = ?, updated_at = ? WHERE id = ?').run(acceptedAt, source, acceptedAt, taskId)
  const before = deriveEvidence(collectTaskFacts(taskId)!)
  const latest = getChatDatabase().prepare('SELECT id FROM task_runs WHERE task_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 1').get(taskId) as { id?: string } | undefined
  // E5.4: desde el telefono, cual (la ruta de evolucion pide registrar el dispositivo que autoriza cada accion).
  const from = source === 'pc' ? 'la PC' : `el telefono${deviceName ? ` «${deviceName.slice(0, 80)}»` : ''}`
  if (latest?.id) recordOnStoredRun(latest.id, 'human_note', { kind: 'tarea-aceptada', text: `Aceptada desde ${from}`, pendingGaps: before.gaps.length })
  refreshTaskEvidence(taskId)
  return getTaskDetail(taskId)!
}

/** Borra la tarea (papelera, como los chats): deja de estar activa y de recibir turnos; su registro queda. */
export function deleteTask(taskId: string): void {
  getChatDatabase().prepare('UPDATE tasks SET deleted_at = ?, active_chat_id = NULL WHERE id = ? AND deleted_at IS NULL').run(new Date().toISOString(), taskId)
}

const asText = (value: unknown): string => (typeof value === 'string' ? value : '')

/** E5.4: una ruta de herramienta dentro de un workspace de la tarea, relativa y con "/": asi se junta con la de la
 *  medicion de Git (relativa a la raiz del repo) y el mismo archivo no aparece dos veces. Una de afuera queda igual. */
function relativeToTask(file: string, roots: string[]): string {
  if (!path.isAbsolute(file)) return file.replace(/\\/g, '/')
  for (const root of [...roots].sort((a, b) => b.length - a.length)) {
    if (typeof root !== 'string' || !root) continue
    const inside = path.relative(root, file)
    if (inside && !inside.startsWith('..') && !path.isAbsolute(inside)) return inside.split(path.sep).join('/')
  }
  return file
}

/** Una ejecucion resumida desde su registro (lo que la tarjeta de la tarea muestra). */
function summarizeRun(row: { id: string; chat_id: string; lifecycle: string; started_at: string; ended_at: string | null; engine_json: string; usage_json: string | null; error_json: string | null }, roots: string[] = []): TaskRunSummary {
  const events = listRunEvents(row.id)
  const engine = JSON.parse(row.engine_json) as EngineIdentity
  const changed = new Set<string>()
  let toolCalls = 0
  let failedToolCalls = 0
  let workspaceChange: WorkspaceChange | undefined
  const errors: string[] = []
  const approvals = { aprobadas: 0, rechazadas: 0, canceladas: 0, porConfianza: 0 }
  const notes: Array<{ kind: string; text: string }> = []
  const auxiliaryUsage: AuxiliaryUsage[] = []
  for (const event of events) {
    const payload = event.payload
    if (event.kind === 'tool_call') {
      toolCalls++
      if (payload.ok === false) failedToolCalls++
    } else if (event.kind === 'file_change') {
      for (const file of Array.isArray(payload.paths) ? payload.paths : []) if (typeof file === 'string') changed.add(relativeToTask(file, roots))
    } else if (event.kind === 'workspace_change') {
      workspaceChange = payload as unknown as WorkspaceChange
      for (const file of workspaceChange.paths ?? []) changed.add(file)
    } else if (event.kind === 'error') {
      if (errors.length < 5) errors.push(asText(payload.message))
    } else if (event.kind === 'approval_decided') {
      if (payload.origin === 'confianza') approvals.porConfianza++
      if (payload.decision === 'aprobada') approvals.aprobadas++
      else if (payload.decision === 'rechazada') approvals.rechazadas++
      else if (payload.decision === 'cancelada') approvals.canceladas++
    } else if (event.kind === 'human_note') {
      notes.push({ kind: asText(payload.kind), text: asText(payload.text) })
    } else if (event.kind === 'aux_usage') {
      auxiliaryUsage.push(payload as unknown as AuxiliaryUsage)
    }
  }
  return {
    id: row.id,
    chatId: row.chat_id,
    lifecycle: row.lifecycle as RunLifecycle,
    startedAt: row.started_at,
    ...(row.ended_at ? { endedAt: row.ended_at } : {}),
    engine: { providerId: engine.providerId, modelId: engine.modelId, modelString: engine.modelString, runtime: engine.runtime, sandbox: engine.sandbox },
    ...(row.usage_json ? { usage: JSON.parse(row.usage_json) as UsageRecord } : {}),
    toolCalls,
    failedToolCalls,
    changedPaths: [...changed].sort().slice(0, 200),
    ...(workspaceChange ? { workspaceChange } : {}),
    errors,
    ...(row.error_json ? { error: JSON.parse(row.error_json) as RunError } : {}),
    approvals,
    notes,
    auxiliaryUsage
  }
}

/** Contrato E2 §5: la evidencia completa de una tarea -- pedido, estado, ejecuciones, cambios, comprobaciones. */
export function getTaskDetail(taskId: string): TaskDetail | null {
  const task = getTask(taskId)
  const facts = task ? collectTaskFacts(taskId) : null
  if (!task || !facts) return null
  const rows = getChatDatabase()
    .prepare('SELECT id, chat_id, lifecycle, started_at, ended_at, engine_json, usage_json, error_json FROM task_runs WHERE task_id = ? ORDER BY started_at, rowid')
    .all(taskId) as Array<{ id: string; chat_id: string; lifecycle: string; started_at: string; ended_at: string | null; engine_json: string; usage_json: string | null; error_json: string | null }>
  const checks = listTaskChecks(taskId)
  const lastChange = facts.lastChangeAt
  const obsoleteCheckIds = lastChange === null ? [] : checks.filter(check => !((check.endedAt ?? check.startedAt) > lastChange)).map(check => check.id)
  return { task, evidence: deriveEvidence(facts), lastChangeAt: lastChange, runs: rows.map(row => summarizeRun(row, task.contract.authorizedResources.workspaces)), checks, obsoleteCheckIds }
}
