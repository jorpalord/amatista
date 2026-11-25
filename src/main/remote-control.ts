// E5.2 (docs/_arch/evolucion/CONTRACT_E5_ASISTENTE_REMOTO.md §3.2, §3.3): lo que el telefono puede hacer ADEMAS de
// mirar, y como se comprueba. Este modulo no conoce HTTP: remote-server.ts le pasa el dispositivo autenticado, los
// encabezados de la firma y el cuerpo crudo, y responde lo que devuelve aca.
//
// - Firma: cada pedido de control lleva `X-Amatista-Time`, `X-Amatista-Nonce` y `X-Amatista-Signature` (ECDSA P-256
//   con SHA-256, DER, en base64) sobre una cadena canonica que ata el dispositivo, el metodo, la ruta, la hora, el
//   nonce y el hash del cuerpo. La clave privada vive en el Keystore del telefono y no se puede exportar: un token
//   robado no alcanza para controlar. Ventana de hora de ±2 min y nonces de un solo uso (contra la repeticion).
// - Cancelar exige el runId de la ejecucion EN CURSO: una cancelacion tardia nunca corta un turno nuevo (R5).
// - Tareas: proyeccion de solo lectura, sin rutas locales, comandos ni salidas de las comprobaciones.
//
// E5.5: aprobaciones blandas desde el telefono: aprobar solo lo de la lista blanca, rechazar cualquiera, nunca la
// confianza de sesion.
//
// E5.4: revisar una tarea desde el telefono -- cambios (archivos relativos al workspace), comprobaciones (procedimiento
// y salida) y resultados (errores, consumo, notas) -- sin rutas locales ni secretos (remote-sanitize.ts), y aceptarla
// con control y firma, solo sobre la version del trabajo que el telefono reviso.
//
// E5.3: mandar un mensaje a un chat ya conectado y libre. Proveedor, modelo, sandbox, esfuerzo e historial salen de la
// sesion y de lo guardado: el telefono solo manda el texto. Idempotente por `clientRequestId` (una reconexion que
// repite el pedido devuelve la misma ejecucion y no manda nada de nuevo).
//
// E5.6: procedimientos de Windows verificables. El telefono lista los procedimientos REMOTOS del workspace del chat
// (firmados, validos y marcados `remote`) con sus comprobaciones, los ultimos resultados, y puede iniciar uno: corre en
// main sin modelo (startProcedureFromMain), con las aprobaciones de siempre en ese chat. Idempotente por
// `clientRequestId`, igual que un mensaje.
import { createHash, createPublicKey, verify as verifySignature } from 'node:crypto'
import path from 'node:path'
import { getChatSessionMeta, getChatTitle, loadChatMessages } from './chat-store'
import { startProcedureFromMain, startTurnFromMain } from './ipc-agent'
import { findSentRequest, hasControl, recordSentRequest, type PublicRemoteDevice } from './remote-devices'
import {
  answerServerRequest, cancelSessionTurn, findResolvedApproval, remotePanic, resolveToolApproval, sendSessionEvent, sendToChatWindow, sessionRegistry,
  toolRegistry
} from './runtime-state'
import { COMPOSED_TOOL_PREFIX, describeCall, describeCheck, listStoredRecipes, loadStoredRecipe, type ComposedRecipe, type RecipeStep } from './composed-tools'
import type { ProcedureRunRecord } from './procedure-checks'
import { listRunEvents, listRunsForChat } from './run-store'
import { scrubDeep, sanitizeRemotePath, sanitizeRemoteText } from './remote-sanitize'
import { acceptTask, getTaskDetail, listTasks } from './task-store'
import { persistSystemNotice } from './turn-output'
import type { CheckProcedure, ConversationMessage, EvidenceState, StoredTask, TaskDetail, TaskRunSummary, UsageRecord } from '../shared/types'

export const SIGNATURE_MAX_SKEW_MS = 120_000
const NONCE_TTL_MS = 2 * SIGNATURE_MAX_SKEW_MS + 10_000
const MAX_NONCES_PER_DEVICE = 1000
export const SIGNATURE_PREFIX = 'amatista-control-v1'

// ---- limites de frecuencia por dispositivo (ventana de 1 minuto) ----
export const RATE_LIMITS = { read: 120, 'control-request': 6, control: 20 } as const
export type RateClass = keyof typeof RATE_LIMITS
const rateWindows = new Map<string, { start: number; count: number }>()
/** true = se puede atender; false = 429. */
export function takeRate(deviceId: string, rateClass: RateClass, now = Date.now()): boolean {
  const key = `${deviceId}|${rateClass}`
  const window = rateWindows.get(key)
  if (!window || now - window.start >= 60_000) {
    rateWindows.set(key, { start: now, count: 1 })
    return true
  }
  if (window.count >= RATE_LIMITS[rateClass]) return false
  window.count += 1
  return true
}

// ---- firma de los pedidos de control ----
export const sha256Hex = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex')

/** La cadena que firma el telefono. El cuerpo entra por su hash: un cuerpo cambiado invalida la firma. */
export function canonicalControlString(p: { deviceId: string; method: string; path: string; time: string; nonce: string; body: string }): string {
  return [SIGNATURE_PREFIX, p.deviceId, p.method.toUpperCase(), p.path, p.time, p.nonce, sha256Hex(Buffer.from(p.body, 'utf8'))].join('\n')
}

export type SignatureFailure = 'scope_required' | 'missing_signature' | 'stale' | 'bad_signature' | 'replay'
export type SignatureCheck = { ok: true } | { ok: false; reason: SignatureFailure }

const seenNonces = new Map<string, Map<string, number>>()
function nonceSeen(deviceId: string, nonce: string, now: number): boolean {
  let byDevice = seenNonces.get(deviceId)
  if (!byDevice) { byDevice = new Map(); seenNonces.set(deviceId, byDevice) }
  for (const [n, expiresAt] of byDevice) if (expiresAt <= now) byDevice.delete(n)
  if (byDevice.has(nonce)) return true
  if (byDevice.size >= MAX_NONCES_PER_DEVICE) {
    const oldest = byDevice.keys().next().value
    if (oldest !== undefined) byDevice.delete(oldest)
  }
  byDevice.set(nonce, now + NONCE_TTL_MS)
  return false
}

const TIME = /^\d{1,16}$/
const NONCE = /^[A-Za-z0-9_-]{16,64}$/
const SIGNATURE = /^[A-Za-z0-9+/=_-]{16,200}$/

/** Comprueba el scope y la firma de un pedido de control. El nonce se registra solo si la firma es valida (un tercero
 *  sin la clave no puede "gastar" los nonces del telefono). */
export function verifyControlRequest(
  device: PublicRemoteDevice,
  headers: { time?: string; nonce?: string; signature?: string },
  request: { method: string; path: string; body: string },
  now = Date.now()
): SignatureCheck {
  if (!hasControl(device) || !device.control) return { ok: false, reason: 'scope_required' }
  const { time, nonce, signature } = headers
  if (!time || !nonce || !signature || !TIME.test(time) || !NONCE.test(nonce) || !SIGNATURE.test(signature)) return { ok: false, reason: 'missing_signature' }
  if (!(Math.abs(now - Number(time)) <= SIGNATURE_MAX_SKEW_MS)) return { ok: false, reason: 'stale' }
  const data = Buffer.from(canonicalControlString({ deviceId: device.deviceId, method: request.method, path: request.path, time, nonce, body: request.body }), 'utf8')
  let valid = false
  try {
    const key = createPublicKey({ key: Buffer.from(device.control.publicKey, 'base64'), format: 'der', type: 'spki' })
    valid = verifySignature('sha256', data, { key, dsaEncoding: 'der' }, Buffer.from(signature, 'base64'))
  } catch {
    valid = false
  }
  if (!valid) return { ok: false, reason: 'bad_signature' }
  if (nonceSeen(device.deviceId, nonce, now)) return { ok: false, reason: 'replay' }
  return { ok: true }
}

// ---- acciones recientes (la PC las muestra: "controlado desde el telefono") ----
export interface RemoteAction { at: number; deviceName: string; text: string }
const RECENT_ACTIONS_MAX = 5
const recentActions: RemoteAction[] = []
export function recordRemoteAction(deviceName: string, text: string): void {
  recentActions.unshift({ at: Date.now(), deviceName, text })
  recentActions.length = Math.min(recentActions.length, RECENT_ACTIONS_MAX)
}
export const listRecentRemoteActions = (): RemoteAction[] => recentActions.map(a => ({ ...a }))
export function clearRecentRemoteActions(): void { recentActions.length = 0 }

// ---- cancelar con runId ----
export type CancelResult =
  | { ok: true; runId: string; destructive: boolean }
  | { ok: false; status: 409; error: 'no_turn' | 'stale_run' | 'not_cancellable' }

/** Mismo mecanismo que el boton Detener (cancelSessionTurn), pero SOLO si `runId` es el de la ejecucion en curso.
 *  La comparacion y la cancelacion ocurren en el mismo tick: no hay espera en la que pueda empezar otro turno. */
export function cancelRunFromRemote(chatId: string, runId: unknown): CancelResult {
  const session = sessionRegistry.get(chatId)
  if (!session || !session.turnInFlight || !session.currentRunId) return { ok: false, status: 409, error: 'no_turn' }
  if (typeof runId !== 'string' || runId !== session.currentRunId) return { ok: false, status: 409, error: 'stale_run' }
  // Codex: cancelar corta el proceso y hay que reconectar en la PC (R6); el telefono lo avisa.
  const destructive = session.activeRuntime === 'codex'
  if (!cancelSessionTurn(chatId)) return { ok: false, status: 409, error: 'not_cancellable' }
  return { ok: true, runId, destructive }
}
export const chatTitleForRemote = (chatId: string): string => getChatTitle(chatId) ?? chatId

// ---- E5.3: mandar un mensaje ----
export const MAX_REMOTE_MESSAGE_CHARS = 4000
const CLIENT_REQUEST_ID = /^[A-Za-z0-9-]{16,64}$/
/** Mismo tope y mismo armado que la interfaz de la PC (App.tsx: toRuntimeHistory, IPC_HISTORY_PAYLOAD_CAP). */
const HISTORY_CAP = 500

/** Historial del turno: lo GUARDADO del chat (la base es la fuente de verdad, E1.4), nunca algo que mande el telefono. */
export function remoteTurnHistory(chatId: string): ConversationMessage[] {
  return loadChatMessages(chatId)
    .filter(m => m.text.trim())
    .slice(-HISTORY_CAP)
    .map(m => ({ role: m.role, text: m.text.trim() }))
}

export type RemoteSendError = 'bad_request_id' | 'bad_text' | 'not_found' | 'not_connected' | 'busy' | 'request_id_conflict'
export type RemoteSendResult =
  | { ok: true; runId: string; duplicate: boolean }
  | { ok: false; status: 400 | 404 | 409; error: RemoteSendError }

/** Un mensaje del telefono. El orden importa: primero el id (un repetido devuelve lo que ya paso, aunque el chat ahora
 *  este ocupado justamente por ese turno), despues el chat y la sesion. Un rechazo no queda registrado: el mismo id se
 *  puede volver a intentar cuando el chat se libere. Entre comprobar y registrar no hay ningun await. */
export function sendMessageFromRemote(
  device: Pick<PublicRemoteDevice, 'deviceId' | 'name'>,
  chatId: string,
  body: { text?: unknown; clientRequestId?: unknown },
  now = Date.now()
): RemoteSendResult {
  const clientRequestId = body.clientRequestId
  if (typeof clientRequestId !== 'string' || !CLIENT_REQUEST_ID.test(clientRequestId)) return { ok: false, status: 400, error: 'bad_request_id' }
  const text = typeof body.text === 'string' ? body.text.trim() : ''
  if (!text || text.length > MAX_REMOTE_MESSAGE_CHARS) return { ok: false, status: 400, error: 'bad_text' }
  const fingerprint = sha256Hex(`${chatId}\n${text}`)
  const previous = findSentRequest(device.deviceId, clientRequestId, now)
  if (previous) {
    if (previous.fingerprint !== fingerprint) return { ok: false, status: 409, error: 'request_id_conflict' }
    return { ok: true, runId: previous.runId, duplicate: true }
  }
  if (!getChatSessionMeta(chatId)) return { ok: false, status: 404, error: 'not_found' }
  const session = sessionRegistry.get(chatId)
  if (!session?.activeRuntime) return { ok: false, status: 409, error: 'not_connected' }
  if (session.turnInFlight) return { ok: false, status: 409, error: 'busy' }
  const started = startTurnFromMain(chatId, {
    text,
    chatId,
    providerId: session.provider?.id ?? '',
    modelId: session.model?.id ?? '',
    sandbox: session.sandbox,
    history: remoteTurnHistory(chatId),
    ...(session.lastPcEffort ? { effort: session.lastPcEffort } : {}),
    injectedBy: { fromLabel: device.name, source: 'phone' }
  })
  if (!started.ok) return { ok: false, status: 409, error: started.error }
  recordSentRequest({ deviceId: device.deviceId, clientRequestId, chatId, runId: started.runId, fingerprint }, now)
  started.settled.catch(error => reportRemoteTurnFailure(chatId, error))
  return { ok: true, runId: started.runId, duplicate: false }
}

/** Un turno del telefono que termina con error: en la PC, lo que hace la interfaz cuando falla un turno propio (aviso
 *  guardado y estado de error del panel); el telefono lo ve por el stream. Mismo texto que el renderer guarda para un
 *  evento 'error' (App.tsx), con el mismo id: un solo mensaje. */
function reportRemoteTurnFailure(chatId: string, error: unknown): void {
  const detail = error instanceof Error ? error.message : String(error)
  const messageId = persistSystemNotice(chatId, `ERROR AGENTE: ${detail}`)
  sendSessionEvent(chatId, { kind: 'notification', method: 'error', params: { error: detail, messageId } })
}

// ---- tareas: E5.2 el estado; E5.4 tambien los cambios, las comprobaciones y los resultados ----
// Sin rutas locales ni secretos (remote-sanitize.ts): lo de los workspaces de la tarea va relativo, cualquier otra ruta
// queda marcada, y los secretos reconocibles se omiten. Nunca el contenido de un archivo: Amatista no guarda diffs (la
// foto del workspace guarda huellas, E2.5). Cada campo se arma a mano y al final `scrubDeep` repasa todos los textos.
const MAX_TEXT = 4000
const MAX_EXCERPT = 3000
const MAX_PATHS = 200
const MAX_ERRORS = 5
const clip = (value: string, max = MAX_TEXT): string => (value.length > max ? `${value.slice(0, max)}… [recortado]` : value)

/** Las raices contra las que se relativiza: los workspaces autorizados de la tarea. */
const taskRoots = (task: StoredTask): string[] => task.contract.authorizedResources.workspaces.filter(ws => typeof ws === 'string')
/** Del workspace solo el nombre de la carpeta, nunca la ruta. */
const workspaceNames = (task: StoredTask): string[] =>
  taskRoots(task).map(ws => path.win32.basename(ws.replace(/\//g, '\\').replace(/[\\]+$/, ''))).filter(Boolean)

function projectProcedure(check: CheckProcedure | undefined, roots: string[]): Record<string, unknown> | null {
  if (!check) return null
  if (check.kind === 'command') {
    return { kind: 'command', command: clip(sanitizeRemoteText(check.command, roots), 500), expectExitCode: check.expectExitCode, timeoutSeconds: Math.round(check.timeoutMs / 1000) }
  }
  if (check.kind === 'diagnostics') return { kind: 'diagnostics', paths: check.paths.slice(0, 50).map(p => sanitizeRemotePath(p, roots)), maxErrors: check.maxErrors }
  return { kind: 'manual', instructions: clip(sanitizeRemoteText(check.instructions, roots), 1000) }
}

function projectUsage(usage: UsageRecord | undefined): Record<string, unknown> | null {
  if (!usage) return null
  const out: Record<string, unknown> = { tokenSource: usage.tokenSource, costSource: usage.costSource }
  for (const key of ['inputTokens', 'outputTokens', 'cachedTokens', 'reasoningTokens', 'totalTokens', 'costUsd'] as const) {
    if (typeof usage[key] === 'number') out[key] = usage[key]
  }
  return out
}

function projectRun(run: TaskRunSummary, roots: string[]): Record<string, unknown> {
  const change = run.workspaceChange
  const changedPaths = [...new Set(run.changedPaths.map(p => sanitizeRemotePath(p, roots)))]
  return {
    id: run.id,
    chatId: run.chatId,
    chatTitle: clip(chatTitleForRemote(run.chatId), 200),
    lifecycle: run.lifecycle,
    startedAt: run.startedAt,
    ...(run.endedAt ? { endedAt: run.endedAt } : {}),
    engine: { providerId: run.engine.providerId, modelId: run.engine.modelId, modelString: run.engine.modelString, runtime: run.engine.runtime, sandbox: run.engine.sandbox },
    usage: projectUsage(run.usage),
    toolCalls: run.toolCalls,
    failedToolCalls: run.failedToolCalls,
    changedFiles: changedPaths.length,
    changedPaths: changedPaths.slice(0, MAX_PATHS),
    workspaceChange: change
      ? {
          measured: change.measured, changed: change.changed, headMoved: change.headMoved, partial: change.partial, ambiguous: change.ambiguous,
          pathsTruncated: change.pathsTruncated === true,
          commitPaths: (change.commitPaths ?? []).slice(0, MAX_PATHS).map(p => sanitizeRemotePath(p, roots))
        }
      : null,
    // `errors` sigue siendo la cantidad (lo que leia la app 0.2/0.3); los textos van en `errorMessages`.
    errors: run.errors.length,
    errorMessages: run.errors.slice(0, MAX_ERRORS).map(message => clip(sanitizeRemoteText(message, roots), 1000)),
    ...(run.error
      ? {
          errorKind: run.error.kind,
          error: { kind: run.error.kind, ...(run.error.httpStatus !== undefined ? { httpStatus: run.error.httpStatus } : {}), excerpt: clip(sanitizeRemoteText(run.error.excerpt, roots), 1000) }
        }
      : {}),
    approvals: run.approvals,
    notes: run.notes.map(note => ({ kind: clip(note.kind, 80), text: clip(sanitizeRemoteText(note.text, roots), 2000) }))
  }
}

export function projectTaskSummary(task: StoredTask): Record<string, unknown> {
  return scrubDeep({
    id: task.id,
    title: clip(task.title),
    evidenceState: task.evidenceState,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    ...(task.acceptedAt ? { acceptedAt: task.acceptedAt, acceptedSource: task.acceptedSource ?? 'pc' } : {}),
    ...(task.activeChatId ? { activeChatId: task.activeChatId } : {}),
    ...(task.originChatId ? { originChatId: task.originChatId } : {})
  }, taskRoots(task))
}

/** E5.4: el detalle para revisar la tarea desde el telefono (lo mismo que la tarjeta de la PC, sin rutas locales ni
 *  secretos). Del workspace solo el nombre de la carpeta. */
export function projectTaskDetail(detail: TaskDetail): Record<string, unknown> {
  const roots = taskRoots(detail.task)
  const obsolete = new Set(detail.obsoleteCheckIds)
  return scrubDeep({
    task: {
      ...projectTaskSummary(detail.task),
      objective: clip(detail.task.contract.objective),
      constraints: detail.task.contract.constraints.map(c => clip(c)),
      acceptance: detail.task.contract.acceptance.map(c => ({
        id: c.id, text: clip(c.text), required: c.required, check: c.check?.kind ?? null, procedure: projectProcedure(c.check, roots)
      })),
      evidenceRequired: detail.task.contract.evidenceRequired,
      workspaceNames: workspaceNames(detail.task)
    },
    evidence: {
      state: detail.evidence.state,
      gaps: detail.evidence.gaps,
      obsoleteChecks: detail.evidence.obsoleteChecks,
      acceptanceStale: detail.evidence.acceptanceStale
    },
    lastChangeAt: detail.lastChangeAt,
    runs: detail.runs.map(run => projectRun(run, roots)),
    checks: detail.checks.map(c => ({
      id: c.id,
      criterionId: c.criterionId,
      ...(c.runId ? { runId: c.runId } : {}),
      kind: c.procedure.kind,
      status: c.status,
      ...(c.exitCode !== undefined ? { exitCode: c.exitCode } : {}),
      startedAt: c.startedAt,
      ...(c.endedAt ? { endedAt: c.endedAt } : {}),
      obsolete: obsolete.has(c.id),
      ...(c.outputExcerpt ? { output: clip(sanitizeRemoteText(c.outputExcerpt, roots), MAX_EXCERPT) } : {})
    }))
  }, roots)
}

export const listTasksForRemote = (): Record<string, unknown> => ({ tasks: listTasks().map(projectTaskSummary) })
export const taskTitleForRemote = (taskId: string): string => getTaskDetail(taskId)?.task.title ?? taskId
export function taskDetailForRemote(taskId: string): Record<string, unknown> | null {
  const detail = getTaskDetail(taskId)
  return detail && !detail.task.deletedAt ? projectTaskDetail(detail) : null
}

// ---- E5.4: aceptar una tarea desde el telefono ----
export type RemoteAcceptError = 'bad_request' | 'not_found' | 'task_changed' | 'confirmation_required'
export type RemoteAcceptResult =
  | { ok: true; duplicate: boolean; acceptedAt: string; acceptedSource: 'pc' | 'phone'; evidenceState: EvidenceState }
  | { ok: false; status: 400 | 404 | 409; error: RemoteAcceptError; current?: { lastChangeAt: string | null; evidenceState: EvidenceState } }

/** El telefono acepta LO QUE REVISO: manda el `lastChangeAt` y el estado que vio. Si el trabajo o el estado cambiaron
 *  desde entonces, 409 `task_changed` y el telefono vuelve a cargar la tarea. Si no esta comprobada, hace falta
 *  `confirmIncomplete: true` (la misma advertencia que la PC, aca tambien en el protocolo). Ya aceptada sobre la misma
 *  version: devuelve la aceptacion que hay sin escribir otra (una reconexion que repite el pedido). Sin awaits. */
export function acceptTaskFromRemote(
  device: Pick<PublicRemoteDevice, 'deviceId' | 'name'>,
  taskId: string,
  body: { lastChangeAt?: unknown; evidenceState?: unknown; confirmIncomplete?: unknown }
): RemoteAcceptResult {
  const seenChange = body.lastChangeAt
  if (!(seenChange === null || typeof seenChange === 'string') || typeof body.evidenceState !== 'string') {
    return { ok: false, status: 400, error: 'bad_request' }
  }
  const detail = getTaskDetail(taskId)
  if (!detail || detail.task.deletedAt) return { ok: false, status: 404, error: 'not_found' }
  const current = { lastChangeAt: detail.lastChangeAt, evidenceState: detail.evidence.state }
  if (seenChange !== detail.lastChangeAt) return { ok: false, status: 409, error: 'task_changed', current }
  if (detail.evidence.state === 'aceptado' && detail.task.acceptedAt) {
    return { ok: true, duplicate: true, acceptedAt: detail.task.acceptedAt, acceptedSource: detail.task.acceptedSource ?? 'pc', evidenceState: 'aceptado' }
  }
  if (body.evidenceState !== detail.evidence.state) return { ok: false, status: 409, error: 'task_changed', current }
  if (detail.evidence.state !== 'comprobado' && body.confirmIncomplete !== true) return { ok: false, status: 409, error: 'confirmation_required', current }
  const after = acceptTask(taskId, 'phone', device.name)
  return { ok: true, duplicate: false, acceptedAt: after.task.acceptedAt ?? new Date().toISOString(), acceptedSource: 'phone', evidenceState: after.evidence.state }
}


// ---- E5.5: aprobaciones desde el telefono ----
// Decisiones del usuario (plan §4, 10 y 11): `run_command` cuenta como dura para el telefono, y rechazar una dura desde
// el telefono se permite (va en la direccion segura). Recetas: solo rechazar (contrato E5 §5.3, recomendacion).
// - APROBAR: solo una aprobacion blanda que el punto que la pide marco como aprobable (tool-registry.ts,
//   REMOTE_APPROVABLE) o un cambio de archivos de Codex. Lo demas: 403 `local_presence_required`, y queda pendiente.
// - RECHAZAR: cualquier pendiente.
// - La confianza de sesion nunca se activa por la red (un `trust` en el pedido se ignora), y de Codex nunca se manda
//   `acceptForSession`.
/** De Codex, lo unico que el telefono puede aprobar: cambiar archivos (como write_file). Comandos y el resto, no. */
const CODEX_REMOTE_APPROVABLE = new Set(['item/fileChange/requestApproval'])
const MAX_APPROVAL_DETAIL = 6000

const WHY_PC_ONLY: Record<string, string> = {
  hard: 'Acción dura (escritorio, navegador, apagar o bloquear la PC): se aprueba solo en la PC.',
  'recipe-run': 'Corrida de una receta (o de un procedimiento que hace algo mas que editar archivos): se aprueba solo en la PC.',
  plan: 'Repartir trabajo entre chats: se aprueba solo en la PC.',
  session: 'Comandos, herramientas del sistema y de servidores MCP: se aprueban solo en la PC.',
  codex: 'Comandos y otros pedidos de Codex: se aprueban solo en la PC.'
}

export interface RemoteApprovalView {
  id: string
  source: 'tool' | 'codex'
  kind: string
  title: string
  detail: string
  requestedAt?: string
  canApprove: boolean
  /** Por que no se puede aprobar desde el telefono (rechazar si se puede). */
  onlyAtPc?: string
}

function codexTitle(method: string): string {
  if (method === 'item/fileChange/requestApproval') return 'Codex quiere cambiar archivos'
  if (method === 'item/commandExecution/requestApproval') return 'Codex quiere ejecutar un comando'
  return `Codex pide: ${method}`
}

/** Las pendientes de un chat, para el telefono. El detalle va sin rutas locales ni secretos (remote-sanitize.ts). null
 *  si el chat no existe. */
export function listApprovalsForRemote(chatId: string): RemoteApprovalView[] | null {
  if (!getChatSessionMeta(chatId)) return null
  const session = sessionRegistry.get(chatId)
  if (!session) return []
  const roots = session.activeWorkspace ? [session.activeWorkspace] : []
  const clean = (text: string): string => {
    const value = sanitizeRemoteText(text, roots)
    return value.length > MAX_APPROVAL_DETAIL ? `${value.slice(0, MAX_APPROVAL_DETAIL)}… [recortado]` : value
  }
  const tools: RemoteApprovalView[] = [...session.pendingToolApprovals.entries()].map(([id, pending]) => ({
    id,
    source: 'tool',
    kind: pending.kind,
    title: clean(pending.title),
    detail: clean(pending.detail),
    requestedAt: pending.requestedAt,
    canApprove: pending.remote === 'approve',
    ...(pending.remote === 'approve' ? {} : { onlyAtPc: WHY_PC_ONLY[pending.kind] ?? WHY_PC_ONLY.session })
  }))
  const codex: RemoteApprovalView[] = [...session.pendingServerRequests.entries()].map(([id, pending]) => {
    const canApprove = CODEX_REMOTE_APPROVABLE.has(pending.method)
    return {
      id,
      source: 'codex',
      kind: 'codex-server-request',
      title: codexTitle(pending.method),
      detail: clean(JSON.stringify(pending.params, null, 2)),
      ...(pending.requestedAt ? { requestedAt: pending.requestedAt } : {}),
      canApprove,
      ...(canApprove ? {} : { onlyAtPc: WHY_PC_ONLY.codex })
    }
  })
  return [...tools, ...codex]
}

export type RemoteApprovalError = 'bad_request' | 'not_found' | 'local_presence_required' | 'already_resolved'
export type RemoteApprovalResult =
  | { ok: true; approved: boolean; duplicate: boolean; title: string; kind: string }
  | { ok: false; status: 400 | 403 | 404 | 409; error: RemoteApprovalError; kind?: string; resolved?: { decision: string; origin: string } }

/** Responder una aprobacion desde el telefono. Sin awaits: comprobar y resolver ocurren en el mismo tick. */
export function answerApprovalFromRemote(
  chatId: string,
  approvalId: string,
  body: { approved?: unknown; trust?: unknown }
): RemoteApprovalResult {
  if (typeof body.approved !== 'boolean') return { ok: false, status: 400, error: 'bad_request' }
  const approved = body.approved
  if (!getChatSessionMeta(chatId)) return { ok: false, status: 404, error: 'not_found' }
  const view = listApprovalsForRemote(chatId)?.find(item => item.id === approvalId)
  if (!view) {
    // Ya resuelta: un pedido repetido del telefono (la respuesta se perdio) recibe lo que paso.
    const resolved = findResolvedApproval(chatId, approvalId)
    if (!resolved) return { ok: false, status: 404, error: 'not_found' }
    const same = resolved.origin === 'phone' && resolved.decision === (approved ? 'aprobada' : 'rechazada')
    if (same) return { ok: true, approved, duplicate: true, title: '', kind: '' }
    return { ok: false, status: 409, error: 'already_resolved', resolved: { decision: resolved.decision, origin: resolved.origin } }
  }
  if (approved && !view.canApprove) return { ok: false, status: 403, error: 'local_presence_required', kind: view.kind }
  if (view.source === 'tool') {
    // `trust` siempre false: la confianza de sesion nunca se activa por la red (E5 §3.4), venga lo que venga.
    if (!resolveToolApproval(chatId, approvalId, approved, false, 'phone')) return { ok: false, status: 409, error: 'already_resolved' }
  } else if (!answerServerRequest(chatId, approvalId, { decision: approved ? 'accept' : 'decline' }, 'phone')) {
    return { ok: false, status: 409, error: 'already_resolved' }
  }
  return { ok: true, approved, duplicate: false, title: view.title, kind: view.kind }
}

// ---- E5.6: procedimientos de Windows verificables ----
// El telefono ve solo los procedimientos remotos (firmados, validos hoy y marcados `remote`), con sus comprobaciones y
// los pasos en texto legible; nunca el JSON. Todo pasa por remote-sanitize.ts contra el workspace del chat.
const MAX_PROCEDURE_INPUT = 1000
const MAX_PROCEDURE_RUNS = 10
const RUNS_SCANNED = 60
const INPUT_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,40}$/

export interface RemoteProcedureView {
  name: string
  description: string
  inputs: Array<{ name: string; description: string }>
  preconditions: string[]
  verify: string[]
  /** Los pasos de `apply` en texto (con sus plantillas, antes de correr). */
  actions: string[]
  verifyWaitSeconds: number
}

export interface RemoteProcedureRunView {
  /** Id de la EJECUCION (el mismo que devuelve iniciar, y el que acepta cancelar). */
  runId: string
  name: string
  status: string
  reason: string
  startedAt: string
  endedAt: string
  actionsDone: number
  actionsTotal: number
  checks: Array<{ phase: string; label: string; outcome: string; detail: string }>
}

function describeApplySteps(steps: readonly RecipeStep[], lines: string[], prefix = ''): void {
  for (const step of steps) {
    if (step.foreach) {
      lines.push(`${prefix}Para cada elemento de ${step.foreach.in} (hasta ${step.foreach.maxIterations}):`)
      describeApplySteps(step.steps ?? [], lines, `${prefix}  `)
      continue
    }
    const tool = step.tool ?? ''
    lines.push(`${prefix}${tool.startsWith(COMPOSED_TOOL_PREFIX) ? `Corre ${tool}` : describeCall(tool, step.args ?? {})}`)
  }
}

function projectProcedureView(recipe: ComposedRecipe, roots: string[]): RemoteProcedureView {
  const spec = recipe.procedure!
  const clean = (text: string): string => sanitizeRemoteText(text, roots)
  const actions: string[] = []
  describeApplySteps(recipe.apply, actions)
  return {
    name: recipe.name,
    description: clean(recipe.description),
    inputs: recipe.inputs.map(input => ({ name: input.name, description: clean(input.description) })),
    preconditions: spec.preconditions.map(check => clean(describeCheck(check))),
    verify: spec.verify.map(check => clean(describeCheck(check))),
    actions: actions.slice(0, 20).map(clean),
    verifyWaitSeconds: spec.verifyWaitSeconds
  }
}

/** Los ultimos resultados de procedimientos del chat, del mas nuevo al mas viejo (de lo guardado: sobreviven a un
 *  reinicio). El id es el de la ejecucion. */
function recentProcedureRuns(chatId: string, roots: string[]): RemoteProcedureRunView[] {
  const clean = (text: string): string => sanitizeRemoteText(text, roots)
  const out: RemoteProcedureRunView[] = []
  for (const run of listRunsForChat(chatId).slice(-RUNS_SCANNED).reverse()) {
    for (const event of listRunEvents(run.id).filter(item => item.kind === 'procedure_result').reverse()) {
      const record = event.payload as unknown as ProcedureRunRecord
      out.push({
        runId: run.id,
        name: String(record.name ?? ''),
        status: String(record.status ?? ''),
        reason: clean(String(record.reason ?? '')),
        startedAt: String(record.startedAt ?? ''),
        endedAt: String(record.endedAt ?? ''),
        actionsDone: Number(record.actionsDone ?? 0),
        actionsTotal: Number(record.actionsTotal ?? 0),
        checks: (Array.isArray(record.checks) ? record.checks : []).map(check => ({
          phase: String(check.phase),
          label: clean(String(check.label)),
          outcome: String(check.outcome),
          detail: clean(String(check.detail))
        }))
      })
      if (out.length >= MAX_PROCEDURE_RUNS) return out
    }
  }
  return out
}

/** Lo que ve el telefono en un chat: si esta conectado, la ejecucion en curso (si hay), los procedimientos remotos y
 *  los ultimos resultados. null si el chat no existe. */
export function listProceduresForRemote(chatId: string): Record<string, unknown> | null {
  if (!getChatSessionMeta(chatId)) return null
  const session = sessionRegistry.get(chatId)
  const workspace = session?.activeWorkspace ?? null
  const roots = workspace ? [workspace] : []
  const procedures = workspace
    ? listStoredRecipes(workspace)
      .filter(recipe => recipe.procedure?.remote === true && toolRegistry.isRecipeValid(workspace, recipe))
      .map(recipe => projectProcedureView(recipe, roots))
    : []
  return scrubDeep({
    connected: Boolean(session?.activeRuntime),
    running: session?.turnInFlight && session.currentRunId ? { runId: session.currentRunId } : null,
    procedures,
    runs: recentProcedureRuns(chatId, roots)
  }, roots) as Record<string, unknown>
}

export type RemoteProcedureError =
  | 'bad_request_id'
  | 'bad_inputs'
  | 'not_found'
  | 'not_remote'
  | 'invalid_procedure'
  | 'not_connected'
  | 'no_workspace'
  | 'busy'
  | 'request_id_conflict'
export type RemoteProcedureStartResult =
  | { ok: true; runId: string; duplicate: boolean }
  | { ok: false; status: 400 | 403 | 404 | 409; error: RemoteProcedureError }

function canonicalInputs(inputs: Record<string, string>): string {
  return JSON.stringify(Object.keys(inputs).sort().map(key => [key, inputs[key]]))
}

/** Iniciar un procedimiento desde el telefono. Mismo orden que un mensaje (E5.3): primero el id (un repetido devuelve
 *  lo que ya paso), despues el chat, la sesion y el procedimiento. Solo uno REMOTO, valido hoy, con exactamente sus
 *  inputs. Entre comprobar e iniciar no hay ningun await. */
export function startProcedureFromRemote(
  device: Pick<PublicRemoteDevice, 'deviceId' | 'name'>,
  chatId: string,
  name: string,
  body: { inputs?: unknown; clientRequestId?: unknown },
  now = Date.now()
): RemoteProcedureStartResult {
  const clientRequestId = body.clientRequestId
  if (typeof clientRequestId !== 'string' || !CLIENT_REQUEST_ID.test(clientRequestId)) return { ok: false, status: 400, error: 'bad_request_id' }
  const rawInputs = body.inputs === undefined ? {} : body.inputs
  if (typeof rawInputs !== 'object' || rawInputs === null || Array.isArray(rawInputs)) return { ok: false, status: 400, error: 'bad_inputs' }
  const inputs: Record<string, string> = {}
  for (const [key, value] of Object.entries(rawInputs)) {
    if (!INPUT_NAME.test(key) || typeof value !== 'string' || value.length > MAX_PROCEDURE_INPUT) return { ok: false, status: 400, error: 'bad_inputs' }
    inputs[key] = value
  }
  const fingerprint = sha256Hex(`procedure\n${chatId}\n${name}\n${canonicalInputs(inputs)}`)
  const previous = findSentRequest(device.deviceId, clientRequestId, now)
  if (previous) {
    if (previous.fingerprint !== fingerprint) return { ok: false, status: 409, error: 'request_id_conflict' }
    return { ok: true, runId: previous.runId, duplicate: true }
  }
  if (!getChatSessionMeta(chatId)) return { ok: false, status: 404, error: 'not_found' }
  const session = sessionRegistry.get(chatId)
  if (!session?.activeRuntime) return { ok: false, status: 409, error: 'not_connected' }
  const workspace = session.activeWorkspace
  if (!workspace) return { ok: false, status: 409, error: 'no_workspace' }
  const loaded = loadStoredRecipe(workspace, name)
  if (!loaded.ok) return { ok: false, status: 404, error: 'not_found' }
  if (loaded.recipe.procedure?.remote !== true) return { ok: false, status: 403, error: 'not_remote' }
  if (!toolRegistry.isRecipeValid(workspace, loaded.recipe)) return { ok: false, status: 409, error: 'invalid_procedure' }
  const declared = loaded.recipe.inputs.map(input => input.name)
  if (Object.keys(inputs).length !== declared.length || declared.some(input => inputs[input] === undefined)) {
    return { ok: false, status: 400, error: 'bad_inputs' }
  }
  if (session.turnInFlight) return { ok: false, status: 409, error: 'busy' }
  const started = startProcedureFromMain(chatId, name, inputs, { deviceName: device.name })
  if (!started.ok) return { ok: false, status: 409, error: started.error }
  recordSentRequest({ deviceId: device.deviceId, clientRequestId, chatId, runId: started.runId, fingerprint }, now)
  started.settled.catch(error => console.error('[amatista] procedimiento desde el telefono', error))
  return { ok: true, runId: started.runId, duplicate: false }
}

// ---- Decision 12: panico remoto ----
// Detener todo y desarmar la Familia A y el navegador desde el telefono (runtime-state.ts, remotePanic). Con control y
// firma, como Detener. Idempotente por `clientRequestId`: una respuesta perdida que el telefono repite devuelve lo que
// paso y NO vuelve a detener nada (un turno que se haya empezado en la PC despues no se corta por la repeticion).
export interface RemotePanicSummary { cancelled: number; destructive: number; disarmedDesktop: number; disarmedBrowser: number }
export type RemotePanicOutcome =
  | ({ ok: true; duplicate: boolean } & RemotePanicSummary)
  | { ok: false; status: 400 | 409; error: 'bad_request_id' | 'request_id_conflict' }

const PANIC_FINGERPRINT = sha256Hex('panic')
const PANIC_PREFIX = 'panic:'

function decodePanicSummary(runId: string): RemotePanicSummary {
  try {
    const parsed = JSON.parse(runId.slice(PANIC_PREFIX.length)) as Partial<RemotePanicSummary>
    return { cancelled: Number(parsed.cancelled ?? 0), destructive: Number(parsed.destructive ?? 0), disarmedDesktop: Number(parsed.disarmedDesktop ?? 0), disarmedBrowser: Number(parsed.disarmedBrowser ?? 0) }
  } catch {
    return { cancelled: 0, destructive: 0, disarmedDesktop: 0, disarmedBrowser: 0 }
  }
}

/** Panico desde el telefono. Primero el id (un repetido devuelve lo que ya paso), despues detener y desarmar, todo en el
 *  mismo tick. Cada chat detenido guarda un aviso con el nombre del telefono. */
export function panicFromRemote(device: Pick<PublicRemoteDevice, 'deviceId' | 'name'>, body: { clientRequestId?: unknown }, now = Date.now()): RemotePanicOutcome {
  const clientRequestId = body.clientRequestId
  if (typeof clientRequestId !== 'string' || !CLIENT_REQUEST_ID.test(clientRequestId)) return { ok: false, status: 400, error: 'bad_request_id' }
  const previous = findSentRequest(device.deviceId, clientRequestId, now)
  if (previous) {
    if (previous.fingerprint !== PANIC_FINGERPRINT || !previous.runId.startsWith(PANIC_PREFIX)) return { ok: false, status: 409, error: 'request_id_conflict' }
    return { ok: true, duplicate: true, ...decodePanicSummary(previous.runId) }
  }
  const result = remotePanic()
  const summary: RemotePanicSummary = {
    cancelled: result.cancelled.length,
    destructive: result.destructive.length,
    disarmedDesktop: result.disarmedDesktop.length,
    disarmedBrowser: result.disarmedBrowser.length
  }
  recordSentRequest({ deviceId: device.deviceId, clientRequestId, chatId: '', runId: PANIC_PREFIX + JSON.stringify(summary), fingerprint: PANIC_FINGERPRINT }, now)
  for (const chatId of result.cancelled) {
    const text = `📱 «${device.name}» activó el pánico remoto: este turno se detuvo${result.destructive.includes(chatId) ? ' (Codex: hay que reconectar)' : ''}.`
    const id = persistSystemNotice(chatId, text)
    sendToChatWindow(chatId, 'chat:incomingMessage', { id, chatId, role: 'system', text })
  }
  return { ok: true, duplicate: false, ...summary }
}
