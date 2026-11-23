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
import { createHash, createPublicKey, verify as verifySignature } from 'node:crypto'
import { getChatTitle } from './chat-store'
import { hasControl, type PublicRemoteDevice } from './remote-devices'
import { cancelSessionTurn, sessionRegistry } from './runtime-state'
import { getTaskDetail, listTasks } from './task-store'
import type { StoredTask, TaskDetail } from '../shared/types'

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

// ---- tareas: solo lectura, sin rutas locales ni contenidos ----
const MAX_TEXT = 4000
const clip = (value: string): string => (value.length > MAX_TEXT ? `${value.slice(0, MAX_TEXT)}… [recortado]` : value)

export function projectTaskSummary(task: StoredTask): Record<string, unknown> {
  return {
    id: task.id,
    title: clip(task.title),
    evidenceState: task.evidenceState,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    ...(task.acceptedAt ? { acceptedAt: task.acceptedAt, acceptedSource: task.acceptedSource ?? 'pc' } : {}),
    ...(task.activeChatId ? { activeChatId: task.activeChatId } : {}),
    ...(task.originChatId ? { originChatId: task.originChatId } : {})
  }
}

/** Detalle para consultar el estado. Quedan afuera (E5.4 decide que se muestra de los cambios): los workspaces
 *  autorizados, los comandos y rutas de las comprobaciones, las rutas cambiadas, las salidas y los textos de error. */
export function projectTaskDetail(detail: TaskDetail): Record<string, unknown> {
  const obsolete = new Set(detail.obsoleteCheckIds)
  return {
    task: {
      ...projectTaskSummary(detail.task),
      objective: clip(detail.task.contract.objective),
      constraints: detail.task.contract.constraints.map(clip),
      acceptance: detail.task.contract.acceptance.map(c => ({ id: c.id, text: clip(c.text), required: c.required, check: c.check?.kind ?? null })),
      evidenceRequired: detail.task.contract.evidenceRequired
    },
    evidence: {
      state: detail.evidence.state,
      gaps: detail.evidence.gaps,
      obsoleteChecks: detail.evidence.obsoleteChecks,
      acceptanceStale: detail.evidence.acceptanceStale
    },
    lastChangeAt: detail.lastChangeAt,
    runs: detail.runs.map(r => ({
      id: r.id,
      chatId: r.chatId,
      lifecycle: r.lifecycle,
      startedAt: r.startedAt,
      ...(r.endedAt ? { endedAt: r.endedAt } : {}),
      engine: { providerId: r.engine.providerId, modelId: r.engine.modelId, runtime: r.engine.runtime },
      toolCalls: r.toolCalls,
      failedToolCalls: r.failedToolCalls,
      changedFiles: r.changedPaths.length,
      errors: r.errors.length,
      ...(r.error ? { errorKind: r.error.kind } : {}),
      approvals: r.approvals
    })),
    checks: detail.checks.map(c => ({
      id: c.id,
      criterionId: c.criterionId,
      kind: c.procedure.kind,
      status: c.status,
      ...(c.exitCode !== undefined ? { exitCode: c.exitCode } : {}),
      startedAt: c.startedAt,
      ...(c.endedAt ? { endedAt: c.endedAt } : {}),
      obsolete: obsolete.has(c.id)
    }))
  }
}

export const listTasksForRemote = (): Record<string, unknown> => ({ tasks: listTasks().map(projectTaskSummary) })
export function taskDetailForRemote(taskId: string): Record<string, unknown> | null {
  const detail = getTaskDetail(taskId)
  return detail && !detail.task.deletedAt ? projectTaskDetail(detail) : null
}
