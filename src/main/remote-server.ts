// Acceso remoto F0 (docs/_experiments/remote-control/CONTRACT.md): puente de red de SOLO LECTURA.
//
// HTTPS con certificado propio (remote-tls.ts) en la IP de red local de la PC -- nunca en 0.0.0.0. La API es
// NUEVA y chica, no un reenvio del IPC: de los 62 canales IPC solo 2 funciones de lectura se ofrecen, filtradas
// (chats:load -> GET /api/v0/chats, projects:list -> GET /api/v0/projects), mas el stream de eventos (SSE) y el
// emparejamiento. Cualquier otra ruta -- incluidas settings:get (API keys) y agent:attach (vacia el eventLog de la
// PC) -- responde 404: no existe ningun camino desde la red hacia el ipcMain.
//
// E5.2 (docs/_arch/evolucion/CONTRACT_E5_ASISTENTE_REMOTO.md §3.3): rutas /api/v1 con scope por ruta, limite de cuerpo
// y de frecuencia propios. Lectura (`read`): quien soy, tareas. Control (`control` + firma del Keystore): cancelar la
// ejecucion en curso por su runId. Cada una llama a una funcion de main (remote-control.ts); tampoco reenvian IPC.
// E5.3: mandar un mensaje a un chat conectado y libre (control + firma), idempotente por `clientRequestId`.
import { randomBytes, randomUUID } from 'node:crypto'
import https from 'node:https'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isIP, type AddressInfo } from 'node:net'
import os from 'node:os'
import { renderSVG } from 'uqr'
import { Notification } from 'electron'
import { getChatTitle, loadChatSnapshot } from './chat-store'
import { scanProjectRoot } from './project-registry'
import {
  CONTROL_IDLE_EXPIRY_MS, acknowledgeRemoteControl, audit, authenticateToken, cancelPairingWindow, clearPairingState, confirmControlGrant,
  confirmPairing, controlGrantStatus, hasControl, listDevices, listPendingControlGrants, listPendingPairings, pairingWindowState, pollPairing,
  readRemoteAccessConfig, removeControl, requestControl, revokeAllDevices, revokeDevice, startPairingWindow, submitPairingCode, touchControlUse,
  withdrawRemoteControl, type PublicRemoteDevice
} from './remote-devices'
import {
  acceptTaskFromRemote, answerApprovalFromRemote, cancelRunFromRemote, chatTitleForRemote, clearRecentRemoteActions, listApprovalsForRemote, listProceduresForRemote,
  listRecentRemoteActions, listTasksForRemote, panicFromRemote, recordRemoteAction, sendMessageFromRemote, startProcedureFromRemote, takeRate, taskDetailForRemote, taskTitleForRemote,
  verifyControlRequest, type RateClass
} from './remote-control'
import {
  activitySnapshot, addObserver, closeObserversForDevice, connectedDeviceIds, currentRemoteSeq, observerCount, projectForRemote,
  projectStoredMessage, remoteEventsSince, removeObserver, startRemoteRecording, stopRemoteRecording, type RemoteEvent
} from './remote-observers'
import { issueSelfSignedCertificate, loadOrCreateRemoteIdentity } from './remote-tls'
import { waitForSafeStorageKeyOnDisk } from './safe-storage-guard'
import { sessionRegistry, settings } from './runtime-state'
import type { ChatDatabaseSnapshot, RemoteAccessStatus } from '../shared/types'
import { isLabChat } from '../shared/lab-assistant'

export const MAX_OBSERVERS_TOTAL = 4
export const MAX_OBSERVERS_PER_DEVICE = 2
const MAX_BODY_BYTES = 4096
/** E5.2: limite de cuerpo por ruta (las de lectura no leen cuerpo). */
const MAX_CONTROL_REQUEST_BODY = 1024
const MAX_CANCEL_BODY = 512
/** E5.3: hasta 4000 caracteres de texto (un caracter fuera de ASCII puede ocupar varios bytes, o 6 si va escapado). */
const MAX_MESSAGE_BODY = 32_768
/** E5.4: aceptar lleva la version que el telefono reviso (lastChangeAt y estado). */
const MAX_ACCEPT_BODY = 1024
/** Decision 12: el panico lleva solo su clientRequestId. */
const MAX_PANIC_BODY = 512
/** E5.6: iniciar un procedimiento lleva sus inputs (hasta 10, de hasta 1000 caracteres cada uno). */
const MAX_PROCEDURE_BODY = 16_384
const HEARTBEAT_MS = 25_000

interface Running { server: https.Server; bindAddress: string; port: number; bootId: string; pin: string; identityPersistent: boolean; identityReplaced: boolean }
let running: Running | null = null
let statusListener: ((status: RemoteAccessStatus) => void) | null = null
let lastError: string | undefined

export function setRemoteAccessStatusListener(listener: ((status: RemoteAccessStatus) => void) | null): void {
  statusListener = listener
}
function emitStatus(): void {
  try { statusListener?.(getRemoteAccessStatus()) } catch { /* la UI nunca rompe el puente */ }
}

// ---- direccion de escucha: IP privada de red local, nunca 0.0.0.0 ----
const VIRTUAL_ADAPTER = /vEthernet|VirtualBox|VMware|Hyper-V|WSL|Loopback|Tailscale|ZeroTier|docker|vboxnet|Bluetooth/i
export function isPrivateIPv4(ip: string): boolean {
  if (isIP(ip) !== 4) return false
  const [a, b] = ip.split('.').map(Number)
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
}
export function pickLanAddress(): string | null {
  const candidates: string[] = []
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    if (VIRTUAL_ADAPTER.test(name)) continue
    for (const a of addrs ?? []) if (a.family === 'IPv4' && !a.internal && isPrivateIPv4(a.address)) candidates.push(a.address)
  }
  const rank = (ip: string): number => ip.startsWith('192.168.') ? 0 : ip.startsWith('10.') ? 1 : 2
  return candidates.sort((x, y) => rank(x) - rank(y))[0] ?? null
}
function assertBindable(address: string): void {
  if (address === '127.0.0.1' || isPrivateIPv4(address)) return
  throw new Error(`Direccion de escucha no permitida: ${address} (solo IPv4 privada de red local, o 127.0.0.1 para pruebas).`)
}

// ---- estado ----
const controlExpiresAt = (lastUsedAt: string): string => new Date(Date.parse(lastUsedAt) + CONTROL_IDLE_EXPIRY_MS).toISOString()

export function getRemoteAccessStatus(): RemoteAccessStatus {
  const connected = connectedDeviceIds()
  const config = readRemoteAccessConfig()
  const devices = listDevices().map((d: PublicRemoteDevice) => ({
    deviceId: d.deviceId, name: d.name, createdAt: d.createdAt, lastSeenAt: d.lastSeenAt, connected: connected.has(d.deviceId),
    ...(hasControl(d) && d.control
      ? { control: { grantedAt: d.control.grantedAt, lastUsedAt: d.control.lastUsedAt, expiresAt: controlExpiresAt(d.control.lastUsedAt), keyProtection: d.control.keyProtection } }
      : {})
  }))
  return {
    acknowledged: config.acknowledged,
    controlAcknowledged: config.controlAcknowledged,
    running: running !== null,
    ...(running ? { bindAddress: running.bindAddress, port: running.port, pin: running.pin, identityPersistent: running.identityPersistent, ...(running.identityReplaced ? { identityReplaced: true } : {}) } : {}),
    devices,
    connectedCount: devices.filter(d => d.connected).length,
    pairing: running ? pairingWindowState() : { active: false },
    pendingPairings: running ? listPendingPairings() : [],
    pendingControlGrants: running ? listPendingControlGrants() : [],
    recentActions: listRecentRemoteActions(),
    ...(lastError ? { error: lastError } : {})
  }
}

// ---- ciclo de vida ----
export class RemoteAccessNotAcknowledgedError extends Error {}

/** Doble guard: aunque la UI solo muestre el interruptor despues del consentimiento, el servidor se niega a
 *  arrancar si remote-access.json no tiene acknowledged:true. Sin consentimiento, el puerto ni se abre. */
export async function startRemoteAccess(options: { bindAddress?: string; port?: number } = {}): Promise<RemoteAccessStatus> {
  const config = readRemoteAccessConfig()
  if (!config.acknowledged) {
    audit('start-refused-no-consent')
    throw new RemoteAccessNotAcknowledgedError('El acceso remoto no esta confirmado: primero hay que aceptar la advertencia ("Entiendo los riesgos").')
  }
  if (running) return getRemoteAccessStatus()
  const bindAddress = options.bindAddress ?? config.bindAddress ?? pickLanAddress()
  if (!bindAddress) throw new Error('No se encontro una IP de red local (Wi-Fi o Ethernet) en esta PC.')
  assertBindable(bindAddress)
  // E1.8 (contrato E1 §3.8): la primera vez se cifra la clave del certificado; dentro de la ventana del primer arranque
  // de un perfil nuevo, se espera a que la clave maestra este en `Local State` (si no, un corte la volveria ilegible).
  await waitForSafeStorageKeyOnDisk()
  const identity = loadOrCreateRemoteIdentity()
  const cert = issueSelfSignedCertificate(identity.privateKey, [bindAddress])
  const bootId = randomBytes(6).toString('hex')
  const server = https.createServer({ key: identity.keyPem, cert, minVersion: 'TLSv1.2' })
  server.headersTimeout = 10_000
  server.requestTimeout = 15_000
  server.maxConnections = 32
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(options.port ?? config.port, bindAddress, () => { server.off('error', reject); resolve() })
  })
  // Puerto REAL (options.port 0 = el que asigne el sistema, usado por los tests): entra en el Host esperado y en el QR.
  const port = (server.address() as AddressInfo).port
  const state: Running = { server, bindAddress, port, bootId, pin: identity.pin, identityPersistent: identity.persistent, identityReplaced: identity.replacedUnreadable === true }
  server.on('request', (req, res) => {
    handleRequest(state, req, res).catch(() => { if (!res.headersSent) sendJson(res, 500, { error: 'internal' }); else res.end() })
  })
  running = state
  lastError = undefined
  const seed = [...sessionRegistry.entries()]
    .filter(([, s]) => s.turnInFlight && s.turnStartedAt !== null)
    .map(([chatId, s]) => ({ chatId, chatTitle: getChatTitle(chatId) ?? chatId, startedAt: s.turnStartedAt as number, ...(s.currentRunId ? { runId: s.currentRunId } : {}) }))
  startRemoteRecording(seed)
  audit('server-started', { bindAddress, port })
  emitStatus()
  return getRemoteAccessStatus()
}

export async function stopRemoteAccess(reason = 'user'): Promise<void> {
  const state = running
  if (!state) return
  running = null
  stopRemoteRecording() // cierra todos los streams
  clearPairingState()
  clearRecentRemoteActions()
  await new Promise<void>(resolve => {
    state.server.close(() => resolve())
    state.server.closeAllConnections()
  })
  audit('server-stopped', { reason })
  emitStatus()
}

// ---- emparejamiento (lado PC) ----
export function startRemotePairing(): { url: string; svg: string; expiresAt: number } {
  if (!running) throw new Error('El acceso remoto no esta encendido.')
  const { code, expiresAt } = startPairingWindow()
  // El codigo y el pin viajan en el FRAGMENTO (#): nunca llegan a ningun servidor ni a un registro de pedidos.
  const url = `https://${running.bindAddress}:${running.port}/pair#c=${code}&k=${running.pin}`
  emitStatus()
  return { url, svg: renderSVG(url), expiresAt }
}
export function cancelRemotePairing(): void {
  cancelPairingWindow()
  emitStatus()
}
export function confirmRemotePairing(pairingId: string, accept: boolean): { ok: boolean } {
  const result = confirmPairing(pairingId, accept)
  emitStatus()
  return { ok: result.ok }
}
export function revokeRemoteDevice(deviceId: string): boolean {
  const removed = revokeDevice(deviceId)
  closeObserversForDevice(deviceId) // corta sus streams en este mismo ciclo
  emitStatus()
  return removed
}
export function revokeAllRemoteDevices(): number {
  const n = revokeAllDevices()
  for (const deviceId of connectedDeviceIds()) closeObserversForDevice(deviceId)
  emitStatus()
  return n
}
// ---- E5.2: control (lado PC) ----
export function acknowledgeRemoteControlAccess(): boolean {
  const ok = acknowledgeRemoteControl()
  emitStatus()
  return ok
}
export function withdrawRemoteControlAccess(): number {
  const n = withdrawRemoteControl()
  emitStatus()
  return n
}
export function confirmRemoteControl(grantId: string, accept: boolean): { ok: boolean } {
  const result = confirmControlGrant(grantId, accept)
  emitStatus()
  return result
}
export function removeRemoteControl(deviceId: string): boolean {
  const removed = removeControl(deviceId)
  emitStatus()
  return removed
}

// ---- HTTP ----
function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
  res.end(JSON.stringify(body))
}
/** null = el cuerpo supera el limite. E5.2: lo que sobra se descarta sin guardarlo y se responde 413 (antes se cortaba
 *  la conexion y el telefono veia "socket hang up" en vez del motivo); un cuerpo sin fin lo corta requestTimeout. */
function readBody(req: IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<string | null> {
  return new Promise(resolve => {
    let size = 0
    let tooLarge = false
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > maxBytes) { tooLarge = true; chunks.length = 0; return }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(tooLarge ? null : Buffer.concat(chunks).toString('utf8')))
    req.on('error', () => resolve(null))
  })
}
function bearer(req: IncomingMessage, scheme: 'Bearer' | 'Pairing'): string | undefined {
  const header = req.headers.authorization
  if (typeof header !== 'string' || !header.startsWith(`${scheme} `)) return undefined
  return header.slice(scheme.length + 1).trim()
}

let authFailuresThisMinute = 0
let authFailureWindowStart = Date.now()
function auditAuthFailure(remoteAddress: string | undefined, route: string): void {
  const now = Date.now()
  if (now - authFailureWindowStart > 60_000) { authFailureWindowStart = now; authFailuresThisMinute = 0 }
  authFailuresThisMinute += 1
  if (authFailuresThisMinute <= 20) audit('auth-failed', { remoteAddress, route })
}

/** Rutas: esta tabla ES la lista blanca. Cualquier otra combinacion de metodo y ruta devuelve 404. */
export const REMOTE_ROUTES = [
  'POST /api/v0/pair', 'GET /api/v0/pair/status', 'GET /api/v0/chats', 'GET /api/v0/projects', 'GET /api/v0/events',
  // E5.2
  'GET /api/v1/me', 'GET /api/v1/tasks', 'GET /api/v1/tasks/:taskId', 'POST /api/v1/control/request', 'GET /api/v1/control/status',
  'POST /api/v1/chats/:chatId/cancel',
  // E5.3
  'POST /api/v1/chats/:chatId/messages',
  // E5.4
  'POST /api/v1/tasks/:taskId/accept',
  // E5.5
  'GET /api/v1/chats/:chatId/approvals', 'POST /api/v1/chats/:chatId/approvals/:approvalId',
  // E5.6
  'GET /api/v1/chats/:chatId/procedures', 'POST /api/v1/chats/:chatId/procedures/:name/run',
  // Decision 12
  'POST /api/v1/panic'
] as const

async function handleRequest(state: Running, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const expectedHost = `${state.bindAddress}:${state.port}`
  // Host exacto: corta DNS rebinding y pedidos dirigidos a otro nombre.
  if (req.headers.host !== expectedHost) return sendJson(res, 421, { error: 'misdirected' })
  // F0 no admite navegadores: el cliente es la app nativa (sin Origin). Una pagina web ajena siempre manda Origin.
  if (req.headers.origin !== undefined) return sendJson(res, 403, { error: 'forbidden' })
  const url = new URL(req.url ?? '/', `https://${expectedHost}`)
  const route = `${req.method ?? ''} ${url.pathname}`
  const remoteAddress = req.socket.remoteAddress
  switch (route) {
    case 'POST /api/v0/pair': {
      const raw = await readBody(req)
      if (raw === null) return sendJson(res, 413, { error: 'too_large' })
      let body: { code?: unknown; deviceName?: unknown } = {}
      try { body = JSON.parse(raw) as typeof body } catch { return sendJson(res, 400, { error: 'bad_json' }) }
      const result = submitPairingCode(body.code, body.deviceName, remoteAddress ?? '')
      emitStatus()
      if (!result.ok) return sendJson(res, 403, { error: result.reason })
      return sendJson(res, 200, { pairingSecret: result.pairingSecret, sas: result.sas, expiresAt: result.expiresAt })
    }
    case 'GET /api/v0/pair/status': {
      const poll = pollPairing(bearer(req, 'Pairing'))
      if (poll.status === 'unknown') return sendJson(res, 401, { error: 'unauthorized' })
      if (poll.status === 'approved') emitStatus()
      return sendJson(res, 200, poll)
    }
    case 'GET /api/v0/chats':
    case 'GET /api/v0/projects':
    case 'GET /api/v0/events': {
      const device = authenticateToken(bearer(req, 'Bearer'))
      if (!device) { auditAuthFailure(remoteAddress, route); return sendJson(res, 401, { error: 'unauthorized' }) }
      if (route === 'GET /api/v0/chats') return sendJson(res, 200, projectChats(loadChatSnapshot()))
      if (route === 'GET /api/v0/projects') return sendJson(res, 200, { projects: projectNames() })
      return openEventStream(state, req, res, device, url)
    }
    default:
      if (url.pathname.startsWith('/api/v1/')) return handleV1(req, res, url, remoteAddress)
      return sendJson(res, 404, { error: 'not_found' })
  }
}

// ---- E5.2: /api/v1 ----
const TASK_ROUTE = /^\/api\/v1\/tasks\/(task_[A-Za-z0-9-]{1,80})$/
const TASK_ACCEPT_ROUTE = /^\/api\/v1\/tasks\/(task_[A-Za-z0-9-]{1,80})\/accept$/
const CHAT_ACTION_ROUTE = /^\/api\/v1\/chats\/([^/]{1,240})\/(cancel|messages)$/
const CHAT_APPROVALS_ROUTE = /^\/api\/v1\/chats\/([^/]{1,240})\/approvals$/
const CHAT_APPROVAL_ROUTE = /^\/api\/v1\/chats\/([^/]{1,240})\/approvals\/([A-Za-z0-9_-]{1,80})$/
/** E5.6: el nombre de un procedimiento es el de su receta (snake_case, composed-tools.ts NAME_RE). */
const CHAT_PROCEDURES_ROUTE = /^\/api\/v1\/chats\/([^/]{1,240})\/procedures$/
const CHAT_PROCEDURE_RUN_ROUTE = /^\/api\/v1\/chats\/([^/]{1,240})\/procedures\/([a-z][a-z0-9_]{1,40})\/run$/
const GRANT_ID = /^[0-9a-f-]{36}$/
type V1Route = 'me' | 'tasks' | 'task' | 'control-request' | 'control-status' | 'cancel' | 'message' | 'accept' | 'approvals' | 'approval' | 'procedures' | 'procedure-run' | 'panic'

// Banco de pruebas L5: el chat del analista del laboratorio no existe para el telefono (ni se lee, ni se le escribe, ni
// se aprueba nada suyo desde ahi): sus rutas dan 404 como un chat que no existe. El analista solo se maneja desde la
// pantalla Laboratorio de la PC. Q SI se ve y se usa desde el telefono (decision del usuario: es su forma de interactuar).
const decodeChatId = (raw: string): string | null => {
  try { const value = decodeURIComponent(raw); return CHAT_ID.test(value) && !isLabChat(value) ? value : null } catch { return null }
}
export function matchV1(method: string, pathname: string): { route: V1Route; param: string; param2?: string } | null {
  if (method === 'GET' && pathname === '/api/v1/me') return { route: 'me', param: '' }
  if (method === 'GET' && pathname === '/api/v1/tasks') return { route: 'tasks', param: '' }
  if (method === 'GET') {
    const task = TASK_ROUTE.exec(pathname)
    if (task) return { route: 'task', param: task[1] }
    const approvals = CHAT_APPROVALS_ROUTE.exec(pathname)
    const chatId = approvals ? decodeChatId(approvals[1]) : null
    if (chatId) return { route: 'approvals', param: chatId }
    const procedures = CHAT_PROCEDURES_ROUTE.exec(pathname)
    const proceduresChat = procedures ? decodeChatId(procedures[1]) : null
    if (proceduresChat) return { route: 'procedures', param: proceduresChat }
  }
  if (method === 'POST' && pathname === '/api/v1/control/request') return { route: 'control-request', param: '' }
  if (method === 'POST' && pathname === '/api/v1/panic') return { route: 'panic', param: '' }
  if (method === 'GET' && pathname === '/api/v1/control/status') return { route: 'control-status', param: '' }
  if (method === 'POST') {
    const accept = TASK_ACCEPT_ROUTE.exec(pathname)
    if (accept) return { route: 'accept', param: accept[1] }
    const approval = CHAT_APPROVAL_ROUTE.exec(pathname)
    const approvalChat = approval ? decodeChatId(approval[1]) : null
    if (approval && approvalChat) return { route: 'approval', param: approvalChat, param2: approval[2] }
    const procedureRun = CHAT_PROCEDURE_RUN_ROUTE.exec(pathname)
    const procedureChat = procedureRun ? decodeChatId(procedureRun[1]) : null
    if (procedureRun && procedureChat) return { route: 'procedure-run', param: procedureChat, param2: procedureRun[2] }
    const action = CHAT_ACTION_ROUTE.exec(pathname)
    if (action) {
      let chatId = ''
      try { chatId = decodeURIComponent(action[1]) } catch { return null }
      if (CHAT_ID.test(chatId) && !isLabChat(chatId)) return { route: action[2] === 'cancel' ? 'cancel' : 'message', param: chatId }
    }
  }
  return null
}
const RATE_CLASS: Record<V1Route, RateClass> = { me: 'read', tasks: 'read', task: 'read', 'control-status': 'read', 'control-request': 'control-request', cancel: 'control', message: 'control', accept: 'control', approvals: 'read', approval: 'control', procedures: 'read', 'procedure-run': 'control', panic: 'control' }
const header = (req: IncomingMessage, name: string): string | undefined => {
  const value = req.headers[name]
  return typeof value === 'string' ? value : undefined
}

async function handleV1(req: IncomingMessage, res: ServerResponse, url: URL, remoteAddress: string | undefined): Promise<void> {
  const method = req.method ?? ''
  const match = matchV1(method, url.pathname)
  if (!match) return sendJson(res, 404, { error: 'not_found' })
  const route = `${method} ${url.pathname}`
  const device = authenticateToken(bearer(req, 'Bearer'))
  if (!device) { auditAuthFailure(remoteAddress, route); return sendJson(res, 401, { error: 'unauthorized' }) }
  if (!takeRate(device.deviceId, RATE_CLASS[match.route])) {
    audit('rate-limited', { deviceId: device.deviceId, route: match.route })
    return sendJson(res, 429, { error: 'rate_limited' })
  }
  switch (match.route) {
    case 'me': {
      const control = hasControl(device) && device.control
        ? { grantedAt: device.control.grantedAt, lastUsedAt: device.control.lastUsedAt, expiresAt: controlExpiresAt(device.control.lastUsedAt), keyProtection: device.control.keyProtection }
        : null
      return sendJson(res, 200, {
        deviceId: device.deviceId,
        name: device.name,
        scopes: control ? ['read', 'control'] : ['read'],
        control,
        controlEnabled: readRemoteAccessConfig().controlAcknowledged,
        // El telefono ajusta su reloj con esto: la firma lleva la hora y la PC la acepta con ±2 min.
        serverTime: Date.now()
      })
    }
    case 'tasks':
      return sendJson(res, 200, listTasksForRemote())
    case 'task': {
      const detail = taskDetailForRemote(match.param)
      return detail ? sendJson(res, 200, detail) : sendJson(res, 404, { error: 'not_found' })
    }
    case 'control-request': {
      const raw = await readBody(req, MAX_CONTROL_REQUEST_BODY)
      if (raw === null) return sendJson(res, 413, { error: 'too_large' })
      let body: { publicKey?: unknown; keyProtection?: unknown } = {}
      try { body = JSON.parse(raw) as typeof body } catch { return sendJson(res, 400, { error: 'bad_json' }) }
      const result = requestControl(device.deviceId, body.publicKey, body.keyProtection)
      emitStatus()
      if (!result.ok) return sendJson(res, result.reason === 'bad_key' ? 400 : result.reason === 'unknown_device' ? 401 : 403, { error: result.reason })
      // Los 6 digitos NO viajan: el telefono los calcula con su propia clave y el nonce (remote-devices.ts, controlSas).
      return sendJson(res, 200, { grantId: result.grantId, nonce: result.nonce, expiresAt: result.expiresAt })
    }
    case 'control-status': {
      const grantId = url.searchParams.get('grant') ?? ''
      if (!GRANT_ID.test(grantId)) return sendJson(res, 400, { error: 'bad_grant' })
      const status = controlGrantStatus(device.deviceId, grantId)
      if (status === 'approved' || status === 'rejected') emitStatus()
      return sendJson(res, 200, { status })
    }
    case 'approvals': {
      // El detalle de una aprobacion solo lo ve un telefono con control (el de solo lectura ve el titulo por el
      // stream, como en F0). Es una lectura: sin firma.
      if (!hasControl(device)) return sendJson(res, 403, { error: 'scope_required' })
      const approvals = listApprovalsForRemote(match.param)
      return approvals ? sendJson(res, 200, { approvals }) : sendJson(res, 404, { error: 'not_found' })
    }
    case 'procedures': {
      // E5.6: los procedimientos y sus resultados solo los ve un telefono con control. Es una lectura: sin firma.
      if (!hasControl(device)) return sendJson(res, 403, { error: 'scope_required' })
      const view = listProceduresForRemote(match.param)
      return view ? sendJson(res, 200, view) : sendJson(res, 404, { error: 'not_found' })
    }
    case 'cancel':
    case 'message':
    case 'accept':
    case 'approval':
    case 'procedure-run':
    case 'panic': {
      const maxBody = match.route === 'panic'
        ? MAX_PANIC_BODY
        : match.route === 'cancel' || match.route === 'approval'
        ? MAX_CANCEL_BODY
        : match.route === 'accept' ? MAX_ACCEPT_BODY : match.route === 'procedure-run' ? MAX_PROCEDURE_BODY : MAX_MESSAGE_BODY
      const raw = await readBody(req, maxBody)
      if (raw === null) return sendJson(res, 413, { error: 'too_large' })
      const check = verifyControlRequest(
        device,
        { time: header(req, 'x-amatista-time'), nonce: header(req, 'x-amatista-nonce'), signature: header(req, 'x-amatista-signature') },
        { method, path: req.url ?? url.pathname, body: raw }
      )
      if (!check.ok) {
        audit('control-rejected', { deviceId: device.deviceId, route: match.route, reason: check.reason })
        return sendJson(res, check.reason === 'scope_required' ? 403 : 401, { error: check.reason })
      }
      touchControlUse(device.deviceId)
      if (match.route === 'message') return handleRemoteMessage(res, device, match.param, raw)
      if (match.route === 'accept') return handleRemoteAccept(res, device, match.param, raw)
      if (match.route === 'approval') return handleRemoteApproval(res, device, match.param, match.param2 ?? '', raw)
      if (match.route === 'procedure-run') return handleRemoteProcedureRun(res, device, match.param, match.param2 ?? '', raw)
      if (match.route === 'panic') return handleRemotePanic(res, device, raw)
      let body: { runId?: unknown } = {}
      try { body = JSON.parse(raw) as typeof body } catch { return sendJson(res, 400, { error: 'bad_json' }) }
      const chatId = match.param
      const result = cancelRunFromRemote(chatId, body.runId)
      audit('remote-cancel', {
        deviceId: device.deviceId, chatId, runId: typeof body.runId === 'string' ? body.runId.slice(0, 80) : undefined,
        result: result.ok ? (result.destructive ? 'cancelled-destructive' : 'cancelled') : result.error
      })
      if (!result.ok) return sendJson(res, result.status, { error: result.error })
      recordRemoteAction(device.name, `detuvo el turno de «${chatTitleForRemote(chatId)}»`)
      emitStatus()
      return sendJson(res, 200, { cancelled: true, runId: result.runId, destructive: result.destructive })
    }
  }
}

/** E5.3: un mensaje del telefono (la firma ya se comprobo). El texto nunca va a la auditoria: solo su largo. */
function handleRemoteMessage(res: ServerResponse, device: PublicRemoteDevice, chatId: string, raw: string): void {
  let body: { text?: unknown; clientRequestId?: unknown } = {}
  try { body = JSON.parse(raw) as typeof body } catch { return sendJson(res, 400, { error: 'bad_json' }) }
  if (typeof body !== 'object' || body === null) return sendJson(res, 400, { error: 'bad_json' })
  const result = sendMessageFromRemote(device, chatId, body)
  const clientRequestId = typeof body.clientRequestId === 'string' ? body.clientRequestId.slice(0, 80) : undefined
  audit('remote-message', {
    deviceId: device.deviceId, chatId, clientRequestId,
    ...(result.ok ? { runId: result.runId } : {}),
    result: result.ok ? (result.duplicate ? 'duplicate' : 'started') : result.error,
    chars: typeof body.text === 'string' ? body.text.length : 0
  })
  if (!result.ok) return sendJson(res, result.status, { error: result.error })
  if (!result.duplicate) {
    recordRemoteAction(device.name, `mandó un mensaje a «${chatTitleForRemote(chatId)}»`)
    emitStatus()
  }
  return sendJson(res, 200, { runId: result.runId, duplicate: result.duplicate })
}

/** E5.5: responder una aprobacion (la firma ya se comprobo). Ni el detalle ni el cuerpo van a la auditoria. */
function handleRemoteApproval(res: ServerResponse, device: PublicRemoteDevice, chatId: string, approvalId: string, raw: string): void {
  let body: { approved?: unknown; trust?: unknown } = {}
  try { body = JSON.parse(raw) as typeof body } catch { return sendJson(res, 400, { error: 'bad_json' }) }
  if (typeof body !== 'object' || body === null) return sendJson(res, 400, { error: 'bad_json' })
  const result = answerApprovalFromRemote(chatId, approvalId, body)
  audit('remote-approval', {
    deviceId: device.deviceId, chatId, approvalId,
    requested: body.approved === true ? 'approve' : body.approved === false ? 'reject' : 'invalid',
    ...(result.ok ? { kind: result.kind } : result.kind ? { kind: result.kind } : {}),
    result: result.ok ? (result.duplicate ? 'duplicate' : result.approved ? 'approved' : 'rejected') : result.error,
    ...(body.trust !== undefined ? { trustIgnored: true } : {})
  })
  if (!result.ok) return sendJson(res, result.status, { error: result.error, ...(result.resolved ? { resolved: result.resolved } : {}) })
  if (!result.duplicate) {
    recordRemoteAction(device.name, `${result.approved ? 'aprobó' : 'rechazó'} «${result.title}» en «${chatTitleForRemote(chatId)}»`)
    emitStatus()
  }
  return sendJson(res, 200, { approved: result.approved, duplicate: result.duplicate })
}

/** E5.6: iniciar un procedimiento (la firma ya se comprobo). Los valores de los inputs no van a la auditoria: solo
 *  sus nombres. */
function handleRemoteProcedureRun(res: ServerResponse, device: PublicRemoteDevice, chatId: string, name: string, raw: string): void {
  let body: { inputs?: unknown; clientRequestId?: unknown } = {}
  try { body = JSON.parse(raw) as typeof body } catch { return sendJson(res, 400, { error: 'bad_json' }) }
  if (typeof body !== 'object' || body === null) return sendJson(res, 400, { error: 'bad_json' })
  const result = startProcedureFromRemote(device, chatId, name, body)
  const inputNames = body.inputs && typeof body.inputs === 'object' && !Array.isArray(body.inputs) ? Object.keys(body.inputs).slice(0, 10) : []
  audit('remote-procedure', {
    deviceId: device.deviceId, chatId, procedure: name, inputs: inputNames.join(','),
    clientRequestId: typeof body.clientRequestId === 'string' ? body.clientRequestId.slice(0, 80) : undefined,
    ...(result.ok ? { runId: result.runId } : {}),
    result: result.ok ? (result.duplicate ? 'duplicate' : 'started') : result.error
  })
  if (!result.ok) return sendJson(res, result.status, { error: result.error })
  if (!result.duplicate) {
    recordRemoteAction(device.name, `inició el procedimiento «${name}» en «${chatTitleForRemote(chatId)}»`)
    emitStatus()
  }
  return sendJson(res, 200, { runId: result.runId, duplicate: result.duplicate })
}

/** Decision 12: panico remoto (la firma ya se comprobo). La PC lo ve en la linea de acciones remotas, en un aviso del
 *  sistema y en cada chat detenido. */
function handleRemotePanic(res: ServerResponse, device: PublicRemoteDevice, raw: string): void {
  let body: { clientRequestId?: unknown } = {}
  try { body = JSON.parse(raw) as typeof body } catch { return sendJson(res, 400, { error: 'bad_json' }) }
  if (typeof body !== 'object' || body === null) return sendJson(res, 400, { error: 'bad_json' })
  const result = panicFromRemote(device, body)
  audit('remote-panic', {
    deviceId: device.deviceId,
    clientRequestId: typeof body.clientRequestId === 'string' ? body.clientRequestId.slice(0, 80) : undefined,
    result: result.ok ? (result.duplicate ? 'duplicate' : 'done') : result.error,
    ...(result.ok ? { cancelled: result.cancelled, destructive: result.destructive, disarmedDesktop: result.disarmedDesktop, disarmedBrowser: result.disarmedBrowser } : {})
  })
  if (!result.ok) return sendJson(res, result.status, { error: result.error })
  if (!result.duplicate) {
    const text = `activó el pánico remoto: detuvo ${result.cancelled} turno(s) y desarmó el control de escritorio y el navegador`
    recordRemoteAction(device.name, text)
    emitStatus()
    if (Notification.isSupported()) new Notification({ title: 'AMATISTA — pánico remoto', body: `«${device.name}» ${text}.` }).show()
  }
  const { ok: _ok, ...payload } = result
  return sendJson(res, 200, payload)
}

/** E5.4: aceptar una tarea (la firma ya se comprobo). */
function handleRemoteAccept(res: ServerResponse, device: PublicRemoteDevice, taskId: string, raw: string): void {
  let body: { lastChangeAt?: unknown; evidenceState?: unknown; confirmIncomplete?: unknown } = {}
  try { body = JSON.parse(raw) as typeof body } catch { return sendJson(res, 400, { error: 'bad_json' }) }
  if (typeof body !== 'object' || body === null) return sendJson(res, 400, { error: 'bad_json' })
  const result = acceptTaskFromRemote(device, taskId, body)
  audit('remote-task-accept', {
    deviceId: device.deviceId, taskId,
    result: result.ok ? (result.duplicate ? 'duplicate' : 'accepted') : result.error,
    ...(result.ok ? { evidenceState: result.evidenceState } : {}),
    confirmIncomplete: body.confirmIncomplete === true
  })
  if (!result.ok) return sendJson(res, result.status, { error: result.error, ...(result.current ? { current: result.current } : {}) })
  if (!result.duplicate) {
    recordRemoteAction(device.name, `aceptó la tarea «${taskTitleForRemote(taskId)}»`)
    emitStatus()
  }
  return sendJson(res, 200, { accepted: true, duplicate: result.duplicate, acceptedAt: result.acceptedAt, acceptedSource: result.acceptedSource, evidenceState: result.evidenceState })
}

// ---- lectura 1/2: chats:load, filtrado (sin rutas locales ni contenido de adjuntos) ----
/** E5.3: `connected` = el chat tiene un agente conectado en la PC (solo a esos el telefono les puede escribir). */
export function projectChats(snapshot: ChatDatabaseSnapshot): unknown {
  return {
    sessions: snapshot.sessions.filter(s => !isLabChat(s.id)).map(s => ({
      id: s.id, title: s.title, workspaceName: s.workspaceName, createdAt: s.createdAt, updatedAt: s.updatedAt,
      providerId: s.providerId, modelId: s.modelId, runtime: s.runtime, parentChatId: s.parentChatId,
      connected: Boolean(sessionRegistry.get(s.id)?.activeRuntime)
    })),
    messages: Object.fromEntries(Object.entries(snapshot.messages).filter(([chatId]) => !isLabChat(chatId)).map(([chatId, list]) => [chatId, list.map(projectStoredMessage)]))
  }
}
// ---- lectura 2/2: projects:list, solo nombres ----
function projectNames(): string[] {
  const names = settings.projectRoots.flatMap(root => { try { return scanProjectRoot(root).map(p => p.name) } catch { return [] } })
  return [...new Set(names)]
}

// ---- eventos (SSE): solo del servidor al telefono ----
function formatEvent(bootId: string, event: RemoteEvent): string {
  return `id: ${bootId}-${event.seq}\nevent: ${event.channel}\ndata: ${JSON.stringify({ chatId: event.chatId, payload: event.payload, at: event.at })}\n\n`
}
const CHAT_ID = /^[A-Za-z0-9._:-]{1,80}$/

/** Los chats que el telefono pide observar (`?chat=`), sin los reservados (Q, analista): ni siquiera al reanudar con
 *  Last-Event-ID se le reenvia algo de ellos. */
export function remoteStreamChatIds(url: URL): Set<string> {
  return new Set(url.searchParams.getAll('chat').filter(id => CHAT_ID.test(id) && !isLabChat(id)).slice(0, 50))
}

function openEventStream(state: Running, req: IncomingMessage, res: ServerResponse, device: PublicRemoteDevice, url: URL): void {
  if (observerCount() >= MAX_OBSERVERS_TOTAL || observerCount(device.deviceId) >= MAX_OBSERVERS_PER_DEVICE) return sendJson(res, 429, { error: 'too_many_streams' })
  const chatIds = remoteStreamChatIds(url)
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Content-Type-Options': 'nosniff' })
  res.write('retry: 3000\n\n')

  // Reanudar: Last-Event-ID = "<bootId>-<seq>". Otro bootId (Amatista se reinicio) o un hueco mas viejo que el
  // anillo => "resync": el telefono vuelve a pedir GET /api/v0/chats y abre el stream sin id.
  const lastEventId = (req.headers['last-event-id'] as string | undefined) ?? url.searchParams.get('since') ?? undefined
  let resumed = false
  if (lastEventId) {
    const [bootId, seqText] = lastEventId.split('-')
    const since = bootId === state.bootId ? remoteEventsSince(Number(seqText), chatIds) : { gap: true as const }
    if ('gap' in since) res.write(`event: resync\ndata: {}\n\n`)
    else { for (const e of since.events) res.write(formatEvent(state.bootId, e)); resumed = true }
  }
  if (!resumed) {
    res.write(`event: hello\ndata: ${JSON.stringify({ bootId: state.bootId, seq: currentRemoteSeq(), activity: activitySnapshot() })}\n\n`)
    // Eventos de un turno que corrio sin panel en la PC y todavia no se guardaron: COPIA del eventLog, sin vaciarlo
    // (lo sigue necesitando el panel de la PC para su propio replay).
    for (const chatId of chatIds) {
      for (const entry of sessionRegistry.get(chatId)?.eventLog ?? []) {
        res.write(`event: backlog\ndata: ${JSON.stringify({ chatId, channel: entry.channel, payload: projectForRemote(entry.channel, entry.payload) })}\n\n`)
      }
    }
  }

  const observerId = randomUUID()
  const heartbeat = setInterval(() => { res.write(': ping\n\n') }, HEARTBEAT_MS)
  addObserver({
    observerId,
    deviceId: device.deviceId,
    chatIds,
    push: event => {
      if (res.writableEnded || res.writableLength > 1_000_000) return false
      res.write(formatEvent(state.bootId, event))
      return true
    },
    close: () => { clearInterval(heartbeat); res.end() }
  })
  audit('stream-opened', { deviceId: device.deviceId, chats: chatIds.size })
  emitStatus()
  req.on('close', () => {
    clearInterval(heartbeat)
    removeObserver(observerId)
    audit('stream-closed', { deviceId: device.deviceId })
    emitStatus()
  })
}

/** Solo para verificacion: el bootId del servidor en marcha (forma parte de los ids de los eventos). */
export const runningBootIdForTests = (): string | null => running?.bootId ?? null
