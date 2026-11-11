// E1.3 (docs/_arch/evolucion/CONTRACT_E1_EJECUCION_CONFIABLE.md §3.2): registro de ejecuciones. Una ejecucion es un
// turno concreto: se abre en runTurnForWindow() antes de llamar al runtime, con la identidad del motor tomada de la
// sesion, y se cierra en su `finally` con el ciclo real (terminado, cancelado, fallido). Base de la recuperacion tras
// un cierre (E1.6), de las tareas con evidencia (etapa 2) y de la cancelacion remota por id de ejecucion (etapa 5).
//
// Regla de este modulo: registrar NUNCA hace fallar un turno. Cualquier error de la base se registra en la consola y
// la ejecucion sigue (sin fila, `persisted: false`); por eso las tablas no tienen FK a chat_sessions.
import { randomUUID } from 'node:crypto'
import { getChatDatabase, saveChatMessage } from './chat-store'
import type { EngineIdentity, RunLifecycle, StoredRun } from '../shared/types'

export interface RunHandle {
  runId: string
  chatId: string
  startedAt: string
  /** false si la base rechazo la fila de inicio: el resto de las escrituras de esta ejecucion se saltean. */
  persisted: boolean
  nextSeq: number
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

/** Abre una ejecucion `ejecutando` y registra su evento `run_started`. */
export function beginRun(chatId: string, engine: EngineIdentity): RunHandle {
  const handle: RunHandle = { runId: `run_${randomUUID()}`, chatId, startedAt: new Date().toISOString(), persisted: false, nextSeq: 1 }
  activeRuns.set(chatId, handle)
  try {
    getChatDatabase()
      .prepare('INSERT INTO task_runs (id, chat_id, engine_json, lifecycle, started_at, ended_at) VALUES (?, ?, ?, ?, ?, NULL)')
      .run(handle.runId, chatId, JSON.stringify(engine), 'ejecutando' satisfies RunLifecycle, handle.startedAt)
    handle.persisted = true
  } catch (error) {
    logFailure('abrir la ejecucion', error)
    return handle
  }
  appendRunEvent(handle, 'run_started', { engine })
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

/** Cierra la ejecucion con su ciclo final y registra `run_finished`. Devuelve la hora de cierre. */
export function endRun(handle: RunHandle, lifecycle: RunLifecycle, failure?: string): string {
  const endedAt = new Date().toISOString()
  if (activeRuns.get(handle.chatId) === handle) activeRuns.delete(handle.chatId)
  if (!handle.persisted) return endedAt
  try {
    getChatDatabase()
      .prepare('UPDATE task_runs SET lifecycle = ?, ended_at = ? WHERE id = ?')
      .run(lifecycle, endedAt, handle.runId)
  } catch (error) {
    logFailure('cerrar la ejecucion', error)
  }
  appendRunEvent(handle, 'run_finished', failure ? { lifecycle, failure } : { lifecycle })
  return endedAt
}

function toStoredRun(row: { id: string; chat_id: string; engine_json: string; lifecycle: string; started_at: string; ended_at: string | null }): StoredRun {
  return {
    id: row.id,
    chatId: row.chat_id,
    engine: JSON.parse(row.engine_json) as EngineIdentity,
    lifecycle: row.lifecycle as RunLifecycle,
    startedAt: row.started_at,
    ...(row.ended_at ? { endedAt: row.ended_at } : {})
  }
}

/** Ejecuciones de un chat, de la mas vieja a la mas nueva. */
export function listRunsForChat(chatId: string): StoredRun[] {
  const rows = getChatDatabase()
    .prepare('SELECT id, chat_id, engine_json, lifecycle, started_at, ended_at FROM task_runs WHERE chat_id = ? ORDER BY started_at, rowid')
    .all(chatId) as Array<{ id: string; chat_id: string; engine_json: string; lifecycle: string; started_at: string; ended_at: string | null }>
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

/** Una aprobacion pedida / resuelta durante la ejecucion en curso del chat. Permite distinguir, al recuperar, una
 *  accion que esperaba la aprobacion (nunca llego a ejecutarse) de una que ya estaba corriendo. */
export function recordApprovalRequested(chatId: string, approvalId: string, title: string): void {
  const handle = activeRunFor(chatId)
  if (handle) appendRunEvent(handle, 'approval_requested', { approvalId, title: clipLabel(title) })
}

export function recordApprovalResolved(chatId: string, approvalId: string, approved: boolean): void {
  const handle = activeRunFor(chatId)
  if (handle) appendRunEvent(handle, 'approval_resolved', { approvalId, approved })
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
  const resolved = new Set(events.filter(ev => ev.kind === 'approval_resolved').map(ev => String(ev.payload.approvalId)))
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
