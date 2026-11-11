// E1.3 (docs/_arch/evolucion/CONTRACT_E1_EJECUCION_CONFIABLE.md §3.2): registro de ejecuciones. Una ejecucion es un
// turno concreto: se abre en runTurnForWindow() antes de llamar al runtime, con la identidad del motor tomada de la
// sesion, y se cierra en su `finally` con el ciclo real (terminado, cancelado, fallido). Base de la recuperacion tras
// un cierre (E1.6), de las tareas con evidencia (etapa 2) y de la cancelacion remota por id de ejecucion (etapa 5).
//
// Regla de este modulo: registrar NUNCA hace fallar un turno. Cualquier error de la base se registra en la consola y
// la ejecucion sigue (sin fila, `persisted: false`); por eso las tablas no tienen FK a chat_sessions.
import { randomUUID } from 'node:crypto'
import { getChatDatabase, saveChatMessage } from './chat-store'
import { asRecord, asString, extractText } from '../shared/agent-event-text'
import { unknownUsage } from './usage'
import { priceUsage } from './price-table'
import type { ApprovalDecision, ApprovalOrigin, AuxiliaryUsage, EngineIdentity, RecordedApprovalKind, RunError, RunLifecycle, StoredRun, UsageRecord, WorkspaceSnapshot } from '../shared/types'

export interface RunHandle {
  runId: string
  chatId: string
  startedAt: string
  /** false si la base rechazo la fila de inicio: el resto de las escrituras de esta ejecucion se saltean. */
  persisted: boolean
  nextSeq: number
  /** E2.2: tarea a la que pertenece (null = turno sin tarea, que tambien se registra: decision 4 del usuario). */
  taskId: string | null
  /** E2.3: consumo de la ejecucion, a medida que el runtime lo informa (lo ultimo manda). */
  usage?: UsageRecord
  /** E4.3: identidad del motor (para el precio de la tabla al cerrar). */
  engine?: EngineIdentity
}

/** E2.5: guarda la foto del workspace de la ejecucion (al empezar o al terminar). Nunca rompe el turno. */
export function setRunWorkspaceSnapshot(handle: RunHandle, which: 'before' | 'after', snapshot: WorkspaceSnapshot): void {
  if (!handle.persisted) return
  const column = which === 'before' ? 'workspace_before_json' : 'workspace_after_json'
  try {
    getChatDatabase().prepare(`UPDATE task_runs SET ${column} = ? WHERE id = ?`).run(JSON.stringify(snapshot), handle.runId)
  } catch (error) {
    logFailure('guardar la foto del workspace', error)
  }
}

/** E2.3: consumo de la ejecucion en curso de `chatId` (lo guarda endRun en `usage_json`). */
export function setRunUsage(chatId: string, usage: UsageRecord): void {
  const handle = activeRunFor(chatId)
  if (handle) handle.usage = usage
}

export interface StoredRunEvent {
  runId: string
  seq: number
  at: string
  kind: string
  payload: Record<string, unknown>
}

function logFailure(action: string, error: unknown): void {
  console.error(`[amatista] registro de ejecuciones: no se pudo ${action}`, error)
}

/** E1.6: ejecucion en curso de cada chat (la registra beginRun y la libera endRun). La usan el diario de acciones
 *  (tool-registry.ts) y los eventos de aprobacion (runtime-state.ts) sin depender de la sesion. */
const activeRuns = new Map<string, RunHandle>()

/** Ejecucion en curso de `chatId`, o null. */
export function activeRunFor(chatId: string | undefined): RunHandle | null {
  return chatId ? activeRuns.get(chatId) ?? null : null
}

/** Abre una ejecucion `ejecutando` y registra su evento `run_started`. E2.2: `taskId` la une a una tarea; la
 *  identidad del motor se toma de la SESION al empezar (E1.3), asi que cambiar despues el modelo del panel no la
 *  altera. */
export function beginRun(chatId: string, engine: EngineIdentity, taskId: string | null = null): RunHandle {
  const handle: RunHandle = { runId: `run_${randomUUID()}`, chatId, startedAt: new Date().toISOString(), persisted: false, nextSeq: 1, taskId, engine }
  activeRuns.set(chatId, handle)
  try {
    getChatDatabase()
      .prepare('INSERT INTO task_runs (id, chat_id, engine_json, lifecycle, started_at, ended_at, task_id) VALUES (?, ?, ?, ?, ?, NULL, ?)')
      .run(handle.runId, chatId, JSON.stringify(engine), 'ejecutando' satisfies RunLifecycle, handle.startedAt, taskId)
    handle.persisted = true
  } catch (error) {
    logFailure('abrir la ejecucion', error)
    return handle
  }
  appendRunEvent(handle, 'run_started', taskId ? { engine, taskId } : { engine })
  return handle
}

/** Agrega un evento al registro append-only de la ejecucion (secuencia creciente por ejecucion). */
export function appendRunEvent(handle: RunHandle, kind: string, payload: Record<string, unknown>): void {
  if (!handle.persisted) return
  const seq = handle.nextSeq++
  try {
    getChatDatabase()
      .prepare('INSERT INTO run_events (run_id, seq, at, kind, payload_json) VALUES (?, ?, ?, ?, ?)')
      .run(handle.runId, seq, new Date().toISOString(), kind, JSON.stringify(payload))
  } catch (error) {
    logFailure(`registrar el evento "${kind}"`, error)
  }
}

/** E4.3: el consumo de la ejecucion con su costo por la tabla de precios, si corresponde (price-table.ts). */
function pricedRunUsage(handle: RunHandle): UsageRecord {
  const usage = handle.usage ?? unknownUsage()
  const engine = handle.engine
  if (!engine) return usage
  return priceUsage(usage, { authMode: engine.authMode, providerType: engine.providerType, runtime: engine.runtime, model: engine.modelString })
}

/** Cierra la ejecucion con su ciclo final y registra `run_finished`. Devuelve la hora de cierre. */
export function endRun(handle: RunHandle, lifecycle: RunLifecycle, failure?: string, runError?: RunError): string {
  const endedAt = new Date().toISOString()
  if (activeRuns.get(handle.chatId) === handle) activeRuns.delete(handle.chatId)
  if (!handle.persisted) return endedAt
  try {
    // E2.3: siempre se escribe el consumo; si el runtime no informo nada, queda explicito como desconocido (nunca 0, y
    // distinto de una ejecucion anterior a E2.3, que no tiene usage_json).
    getChatDatabase()
      .prepare('UPDATE task_runs SET lifecycle = ?, ended_at = ?, usage_json = ?, error_json = ? WHERE id = ?')
      .run(lifecycle, endedAt, JSON.stringify(pricedRunUsage(handle)), runError ? JSON.stringify(runError) : null, handle.runId)
  } catch (error) {
    logFailure('cerrar la ejecucion', error)
  }
  appendRunEvent(handle, 'run_finished', { lifecycle, ...(failure ? { failure } : {}), ...(runError ? { errorKind: runError.kind } : {}) })
  return endedAt
}

type RunRow = {
  id: string; chat_id: string; engine_json: string; lifecycle: string; started_at: string; ended_at: string | null
  task_id: string | null; usage_json: string | null; workspace_before_json: string | null; workspace_after_json: string | null
  error_json: string | null
}

function toStoredRun(row: RunRow): StoredRun {
  return {
    id: row.id,
    chatId: row.chat_id,
    engine: JSON.parse(row.engine_json) as EngineIdentity,
    lifecycle: row.lifecycle as RunLifecycle,
    startedAt: row.started_at,
    ...(row.ended_at ? { endedAt: row.ended_at } : {}),
    ...(row.task_id ? { taskId: row.task_id } : {}),
    ...(row.usage_json ? { usage: JSON.parse(row.usage_json) as UsageRecord } : {}),
    ...(row.workspace_before_json ? { workspaceBefore: JSON.parse(row.workspace_before_json) as WorkspaceSnapshot } : {}),
    ...(row.workspace_after_json ? { workspaceAfter: JSON.parse(row.workspace_after_json) as WorkspaceSnapshot } : {}),
    ...(row.error_json ? { error: JSON.parse(row.error_json) as RunError } : {})
  }
}

/** Ejecuciones de un chat, de la mas vieja a la mas nueva. */
export function listRunsForChat(chatId: string): StoredRun[] {
  const rows = getChatDatabase()
    .prepare('SELECT id, chat_id, engine_json, lifecycle, started_at, ended_at, task_id, usage_json, workspace_before_json, workspace_after_json, error_json FROM task_runs WHERE chat_id = ? ORDER BY started_at, rowid')
    .all(chatId) as RunRow[]
  return rows.map(toStoredRun)
}

/** Eventos de una ejecucion, en orden. */
export function listRunEvents(runId: string): StoredRunEvent[] {
  const rows = getChatDatabase()
    .prepare('SELECT run_id, seq, at, kind, payload_json FROM run_events WHERE run_id = ? ORDER BY seq')
    .all(runId) as Array<{ run_id: string; seq: number; at: string; kind: string; payload_json: string }>
  return rows.map(row => ({ runId: row.run_id, seq: Number(row.seq), at: row.at, kind: row.kind, payload: JSON.parse(row.payload_json) as Record<string, unknown> }))
}

// ---------------------------------------------------------------------------------------------------------------
// E1.6 (docs/_arch/evolucion/CONTRACT_E1_EJECUCION_CONFIABLE.md §3.4): diario de acciones con efectos y aprobaciones.
// Antes de ejecutar una herramienta con efectos, `action_started`; al terminar, `action_finished`. Un
// `action_started` sin su `action_finished` es una accion cuyo resultado se desconoce: la recuperacion la deja
// PENDIENTE DE REVISAR en el chat y nunca la repite.

/** Accion registrada en curso (lo que devuelve beginAction y recibe finishAction). */
export interface ActionToken {
  handle: RunHandle
  actionId: string
}

const clipLabel = (value: string): string => (value.length > 200 ? `${value.slice(0, 199)}…` : value)

/** Que se toco, en pocas palabras, SIN contenido sensible: nunca el texto de keyboard_type/clipboard_set, ni el
 *  contenido de un archivo, ni el mensaje completo a otro chat. */
export function actionTargetLabel(args: Record<string, unknown>): string {
  for (const key of ['command', 'path', 'url', 'destino', 'name', 'action']) {
    const value = args[key]
    if (typeof value === 'string' && value.trim()) return clipLabel(value.trim())
  }
  return ''
}

/** Registra el inicio de una accion con efectos de la ejecucion en curso de `chatId` (null si no hay ejecucion:
 *  por ejemplo una herramienta llamada fuera de un turno). */
export function beginAction(chatId: string | undefined, tool: string, args: Record<string, unknown>): ActionToken | null {
  const handle = activeRunFor(chatId)
  if (!handle || !handle.persisted) return null
  const actionId = `act_${randomUUID()}`
  appendRunEvent(handle, 'action_started', { actionId, tool, target: actionTargetLabel(args) })
  return { handle, actionId }
}

export function finishAction(token: ActionToken | null, ok: boolean, error?: string): void {
  if (!token) return
  appendRunEvent(token.handle, 'action_finished', error ? { actionId: token.actionId, ok, error: clipLabel(error) } : { actionId: token.actionId, ok })
}

/** Una aprobacion pedida durante la ejecucion en curso del chat. Permite distinguir, al recuperar, una accion que
 *  esperaba la aprobacion (nunca llego a ejecutarse) de una que ya estaba corriendo (E1.6). */
export function recordApprovalRequested(chatId: string, approvalId: string, title: string, kind: RecordedApprovalKind): void {
  const handle = activeRunFor(chatId)
  if (handle) appendRunEvent(handle, 'approval_requested', { approvalId, kind, title: clipLabel(title) })
}

/** E2.4 (contrato E2 §4.2): una decision sobre una aprobacion -- id, tipo, titulo, decision, origen (la hora es la del
 *  evento). `waitedMs`: cuanto espero la respuesta (intervencion humana). Reemplaza a `approval_resolved` de E1.6. */
export interface ApprovalDecided {
  approvalId: string
  kind: RecordedApprovalKind
  title: string
  decision: ApprovalDecision
  origin: ApprovalOrigin
  /** Por que se anulo (origen `sistema`). */
  reason?: string
  /** Se pidio confiar en la sesion: se activo (solo en las de tipo `session`) o se ignoro (E5.0). */
  trust?: 'activada' | 'ignorada'
  waitedMs?: number
  /** Respuesta de Codex tal cual, cuando no es un texto simple o no se reconoce. */
  rawDecision?: string
}

export function recordApprovalDecided(chatId: string, decided: ApprovalDecided): void {
  const handle = activeRunFor(chatId)
  if (!handle) return
  const payload = Object.fromEntries(Object.entries({ ...decided, title: clipLabel(decided.title) }).filter(([, value]) => value !== undefined))
  appendRunEvent(handle, 'approval_decided', payload)
}

/** E2.4: milisegundos desde `requestedAtIso` (ISO) hasta ahora; undefined si no se sabe. */
export function waitedSince(requestedAtIso: string | undefined): number | undefined {
  const start = requestedAtIso ? Date.parse(requestedAtIso) : Number.NaN
  return Number.isFinite(start) ? Math.max(0, Date.now() - start) : undefined
}

/** E2.4 (contrato E2 §4.5): una nota humana en la ejecucion en curso (p. ej. el plan aprobado de exit_plan_mode, que
 *  antes se perdia). El texto se recorta a 8.000 caracteres. */
export function recordHumanNote(chatId: string | undefined, note: { kind: string; text: string }): void {
  const handle = activeRunFor(chatId)
  if (!handle) return
  const text = note.text.length > 8000 ? `${note.text.slice(0, 7999)}…` : note.text
  appendRunEvent(handle, 'human_note', { kind: note.kind, text })
}

/** E2.4: que decidio el humano en una respuesta a Codex (`{ decision }`, protocolo de codex 0.157.1:
 *  accept | acceptForSession | {acceptWithExecpolicyAmendment} | {applyNetworkPolicyAmendment} | decline | cancel; las
 *  elicitaciones usan `action`). Pura. */
export function codexApprovalDecision(result: unknown): Pick<ApprovalDecided, 'decision' | 'trust' | 'rawDecision'> {
  const record = asRecord(result)
  const value = record.decision ?? record.action
  if (typeof value === 'string') {
    if (value === 'accept' || value === 'approved') return { decision: 'aprobada' }
    if (value === 'acceptForSession' || value === 'approved_for_session') return { decision: 'aprobada', trust: 'activada' }
    if (value === 'decline' || value === 'denied' || value === 'abort') return { decision: 'rechazada' }
    if (value === 'cancel') return { decision: 'cancelada' }
    return { decision: 'otra', rawDecision: clipLabel(value) }
  }
  if (value && typeof value === 'object') {
    const variant = Object.keys(value)[0] ?? ''
    if (variant.startsWith('accept') || variant.startsWith('apply')) return { decision: 'aprobada', rawDecision: variant }
    return { decision: 'otra', rawDecision: clipLabel(variant) }
  }
  return { decision: 'otra', rawDecision: clipLabel(JSON.stringify(result ?? null)) }
}

/** Agrega un evento a una ejecucion por id: por su handle si sigue en curso (mantiene su secuencia), o con la
 *  siguiente secuencia de la base si ya termino. */
function appendEventToRun(runId: string, chatId: string, kind: string, payload: Record<string, unknown>): void {
  const active = activeRuns.get(chatId)
  if (active?.runId === runId) {
    appendRunEvent(active, kind, payload)
    return
  }
  try {
    getChatDatabase()
      .prepare('INSERT INTO run_events (run_id, seq, at, kind, payload_json) SELECT ?, COALESCE(MAX(seq), 0) + 1, ?, ?, ? FROM run_events WHERE run_id = ?')
      .run(runId, new Date().toISOString(), kind, JSON.stringify(payload), runId)
  } catch (error) {
    logFailure(`registrar el evento "${kind}"`, error)
  }
}

/** E2.6: una comprobacion de la tarea queda tambien en el registro de la ejecucion cuyo resultado comprobo (evento
 *  `check`), aunque esa ejecucion ya haya terminado. */
export function recordCheckOnRun(runId: string, payload: Record<string, unknown>): void {
  recordOnStoredRun(runId, 'check', payload)
}

/** E4.1: el consumo del modelo barato en la ejecucion EN CURSO del chat (explore, durante el turno). */
export function recordAuxiliaryUsage(chatId: string | undefined, aux: AuxiliaryUsage): void {
  const handle = activeRunFor(chatId)
  if (handle) appendRunEvent(handle, 'aux_usage', aux as unknown as Record<string, unknown>)
}

/** E2.7: un evento en una ejecucion guardada (en curso o terminada), p. ej. la aceptacion de su tarea. */
export function recordOnStoredRun(runId: string, kind: string, payload: Record<string, unknown>): void {
  try {
    const row = getChatDatabase().prepare('SELECT chat_id FROM task_runs WHERE id = ?').get(runId) as { chat_id?: string } | undefined
    if (row?.chat_id) appendEventToRun(runId, row.chat_id, kind, payload)
  } catch (error) {
    logFailure(`registrar "${kind}" en la ejecucion`, error)
  }
}

// ---------------------------------------------------------------------------------------------------------------
// E1.6 §3.4: recuperacion al arrancar.

/** Texto EXACTO del aviso de una ejecucion interrumpida (contrato E1 §3.4). */
export const INTERRUPTED_RUN_NOTICE = 'Este turno se interrumpió por un cierre de la app; no se completó.'

export interface PendingAction {
  actionId: string
  tool: string
  target: string
  /** true si al cerrarse esperaba una aprobacion sin responder: no llego a ejecutarse. */
  awaitingApproval: boolean
}

export interface RecoveredRun {
  runId: string
  chatId: string
  pendingActions: PendingAction[]
}

/** Texto del aviso de una accion sin resultado conocido. */
export function pendingActionNotice(action: PendingAction): string {
  const what = action.target ? `\`${action.tool}\` (${action.target})` : `\`${action.tool}\``
  return action.awaitingApproval
    ? `No se ejecutó ${what}: esperaba tu aprobación cuando se cerró la app.`
    : `Pendiente de revisar: ${what} empezó y la app se cerró antes de saber el resultado. Puede haberse aplicado del todo, en parte o nada. No se repite sola: revisá su efecto antes de seguir.`
}

/** Acciones de una ejecucion sin `action_finished`, en orden. */
export function unfinishedActions(runId: string): PendingAction[] {
  const events = listRunEvents(runId)
  const finished = new Set(events.filter(ev => ev.kind === 'action_finished').map(ev => String(ev.payload.actionId)))
  // E2.4: `approval_decided` reemplaza a `approval_resolved` (E1.6); los dos cuentan (ejecuciones viejas y nuevas).
  const resolved = new Set(events.filter(ev => ev.kind === 'approval_resolved' || ev.kind === 'approval_decided').map(ev => String(ev.payload.approvalId)))
  return events
    .filter(ev => ev.kind === 'action_started' && !finished.has(String(ev.payload.actionId)))
    .map(started => ({
      actionId: String(started.payload.actionId),
      tool: String(started.payload.tool ?? ''),
      target: String(started.payload.target ?? ''),
      // La aprobacion de una herramienta se pide DENTRO de su ejecucion: una pedida despues de este inicio y nunca
      // resuelta significa que la accion seguia esperandola.
      awaitingApproval: events.some(ev =>
        ev.kind === 'approval_requested' && ev.seq > started.seq && !resolved.has(String(ev.payload.approvalId)))
    }))
}

/**
 * Al arrancar: toda ejecucion que quedo `ejecutando` o `esperando_aprobacion` (sin cierre) es de una sesion anterior
 * que se corto. Pasa a `interrumpido` (nunca se muestra como terminada), y main deja en su chat el aviso de la
 * interrupcion y uno por cada accion sin resultado conocido. Nada se repite. Idempotente: una ejecucion ya
 * recuperada tiene cierre y no vuelve a entrar.
 */
export function recoverInterruptedRuns(): RecoveredRun[] {
  const database = getChatDatabase()
  const rows = database
    .prepare("SELECT id, chat_id FROM task_runs WHERE ended_at IS NULL AND lifecycle IN ('ejecutando', 'esperando_aprobacion') ORDER BY started_at, rowid")
    .all() as Array<{ id: string; chat_id: string }>
  const recovered: RecoveredRun[] = []
  for (const row of rows) {
    if (activeRuns.get(row.chat_id)?.runId === row.id) continue // en curso en ESTE proceso: no es de una sesion anterior
    const pendingActions = unfinishedActions(row.id)
    const endedAt = new Date().toISOString()
    try {
      database.prepare("UPDATE task_runs SET lifecycle = 'interrumpido', ended_at = ? WHERE id = ? AND ended_at IS NULL").run(endedAt, row.id)
    } catch (error) {
      logFailure('marcar la ejecucion interrumpida', error)
      continue
    }
    for (const action of pendingActions) {
      appendEventToRun(row.id, row.chat_id, 'action_unreconciled', { actionId: action.actionId, awaitingApproval: action.awaitingApproval })
    }
    appendEventToRun(row.id, row.chat_id, 'run_interrupted', { pendingActions: pendingActions.length })
    for (const text of [INTERRUPTED_RUN_NOTICE, ...pendingActions.map(pendingActionNotice)]) {
      try {
        saveChatMessage({ id: `msg_${randomUUID()}`, chatId: row.chat_id, role: 'system', text })
      } catch (error) {
        logFailure('guardar el aviso de la ejecucion interrumpida', error) // chat borrado: la ejecucion queda marcada igual
      }
    }
    recovered.push({ runId: row.id, chatId: row.chat_id, pendingActions })
  }
  return recovered
}

// ---------------------------------------------------------------------------------------------------------------
// E1.6 (contrato E1 §3.2, regla 6): editar o regenerar borra mensajes desde un punto. Las ejecuciones que pudieron
// producir algo desde ese punto quedan DESCARTADAS (evento `run_discarded`): lo que produjeron ya no es del chat.

/** Marca descartadas las ejecuciones de `chatId` que siguen en curso o terminaron en `sinceIso` o despues (la hora
 *  del primer mensaje borrado): solo esas pudieron escribir algo desde ese punto. Se mira el cierre y no el inicio
 *  porque la ejecucion que produjo una respuesta empezo ANTES de que esa respuesta existiera (regenerar), y la de un
 *  pedido de otro chat empieza antes de guardar ese pedido. Devuelve sus ids. */
export function discardRunsSince(chatId: string, sinceIso: string, fromMessageId: string): string[] {
  let rows: Array<{ id: string }> = []
  try {
    rows = getChatDatabase()
      .prepare('SELECT id FROM task_runs WHERE chat_id = ? AND (ended_at IS NULL OR ended_at >= ?) ORDER BY started_at, rowid')
      .all(chatId, sinceIso) as Array<{ id: string }>
  } catch (error) {
    logFailure('buscar las ejecuciones a descartar', error)
  }
  for (const row of rows) appendEventToRun(row.id, chatId, 'run_discarded', { fromMessageId })
  return rows.map(row => row.id)
}

// ---------------------------------------------------------------------------------------------------------------
// E2.2 (docs/_arch/evolucion/CONTRACT_E2_TAREAS_CON_EVIDENCIA.md §4.2): el registro de la ejecucion se amplia con las
// llamadas a herramientas, los cambios de archivos y los errores. Un solo punto de enganche (sendToChatWindow,
// runtime-state.ts, en try/catch como fanOutToRemote): nunca rompe ni demora un turno.
//
// Se guarda una PROYECCION armada a mano, nunca el evento crudo: asi no entra contenido (el `content` de write_file,
// el texto de keyboard_type, un `data:`) ni secretos. A diferencia del filtro del acceso remoto, la ruta SI se guarda:
// es la evidencia de que archivo cambio, y no sale de la PC.

export interface ProjectedRunEvent {
  kind: 'tool_call' | 'file_change' | 'error'
  payload: Record<string, unknown>
}

const clipText = (value: string, max: number): string => (value.length > max ? `${value.slice(0, max - 1)}…` : value)
const numberOrUndefined = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) ? value : undefined)

/** Que se guarda de un evento de sesion (pura). Ver el encabezado de esta seccion. */
export function projectRunEvents(channel: string, payload: Record<string, unknown>): ProjectedRunEvent[] {
  if (channel !== 'agent:event') return []
  const method = asString(payload.method)
  const params = asRecord(payload.params)

  if (method === 'item/toolCall/status') {
    if (asString(params.phase) === 'start') return [] // el inicio de las que tienen efectos ya esta (action_started, E1.6)
    const tool = asString(params.name) || 'tool'
    const ok = params.ok !== false
    // `name` es el nombre de la herramienta en este evento, no un argumento: no puede ser el destino.
    const { name: _tool, ...args } = params
    const target = actionTargetLabel(args)
    const detail = !ok && asString(params.detail).trim() ? { detail: clipText(asString(params.detail).trim(), 500) } : {}
    const events: ProjectedRunEvent[] = [{ kind: 'tool_call', payload: { tool, ok, ...(target ? { target } : {}), ...detail } }]
    const lineDiff = asRecord(params.lineDiff)
    const added = numberOrUndefined(lineDiff.added)
    const removed = numberOrUndefined(lineDiff.removed)
    if (ok && (added !== undefined || removed !== undefined)) {
      events.push({ kind: 'file_change', payload: { tool, paths: target ? [target] : [], added: added ?? 0, removed: removed ?? 0 } })
    }
    return events
  }

  if (method === 'item/completed' || method.includes('item/completed')) {
    const item = asRecord(params.item)
    const type = asString(item.type)
    if (type === 'commandExecution') {
      const command = asString(item.command) || asString(item.cmd)
      const exitCode = numberOrUndefined(item.exitCode ?? item.exit_code)
      return [{ kind: 'tool_call', payload: { tool: 'command', ok: exitCode === undefined ? true : exitCode === 0, ...(command ? { target: clipText(command, 200) } : {}), ...(exitCode !== undefined ? { exitCode } : {}) } }]
    }
    if (type === 'fileChange') {
      const paths = (Array.isArray(item.changes) ? item.changes : []).map(change => asString(asRecord(change).path)).filter(Boolean).slice(0, 50)
      return paths.length > 0 ? [{ kind: 'file_change', payload: { tool: 'codex', paths } }] : []
    }
    return []
  }

  if (method === 'error' || method.endsWith('/error')) {
    const message = extractText(params.error) || extractText(params) || 'Error del agente sin detalle.'
    return [{ kind: 'error', payload: { message: clipText(message, 1000) } }]
  }
  return []
}

/** Agrega al registro de la ejecucion en curso de `chatId` lo que corresponda del evento (si no hay ejecucion, nada). */
export function recordSessionEvent(chatId: string, channel: string, payload: Record<string, unknown>): void {
  const handle = activeRunFor(chatId)
  if (!handle?.persisted) return
  for (const event of projectRunEvents(channel, payload)) appendRunEvent(handle, event.kind, event.payload)
}

// ---------------------------------------------------------------------------------------------------------------
// E2.2: retencion (decision del usuario, contrato E2 §7.3): el registro interno de los turnos SIN tarea se guarda 30
// dias, con purga manual. Solo se borran sus eventos (la fila de la ejecucion queda: sirve para medir en la etapa 4)
// y solo de ejecuciones ya cerradas. Los mensajes del chat no se tocan. Las ejecuciones de una tarea son su evidencia.

export const RUN_EVENTS_RETENTION_DAYS = 30

/** Borra los eventos de las ejecuciones sin tarea cerradas hace mas de `olderThanDays` dias (0 = todas las cerradas). */
export function purgeTasklessRunEvents(olderThanDays: number, nowMs: number = Date.now()): { runs: number; events: number } {
  const cutoff = new Date(nowMs - Math.max(0, olderThanDays) * 86_400_000).toISOString()
  const database = getChatDatabase()
  database.exec('BEGIN IMMEDIATE')
  try {
    const runs = database
      .prepare('SELECT DISTINCT r.id FROM task_runs r JOIN run_events e ON e.run_id = r.id WHERE r.task_id IS NULL AND r.ended_at IS NOT NULL AND r.ended_at <= ?')
      .all(cutoff) as Array<{ id: string }>
    let events = 0
    const remove = database.prepare('DELETE FROM run_events WHERE run_id = ?')
    for (const run of runs) events += Number(remove.run(run.id).changes)
    database.exec('COMMIT')
    return { runs: runs.length, events }
  } catch (error) {
    database.exec('ROLLBACK')
    throw error
  }
}
