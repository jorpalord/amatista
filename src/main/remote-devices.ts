// Acceso remoto F0 (docs/_experiments/remote-control/CONTRACT.md §4): consentimiento, dispositivos emparejados,
// emparejamiento y auditoria.
//
// Todo vive en archivos PROPIOS de config/, nunca en settings.json: evita la reserializacion de settings (que
// re-cifra las API keys) y la clasificacion de campos de ipc-settings.ts. Solo el proceso principal los escribe.
//   remote-access.json   -- { acknowledged, port, bindAddress? }  (el "encendido" NO persiste: F0 arranca apagado)
//   remote-devices.json  -- dispositivos: SOLO el hash SHA-256 del token, nunca el token
//   remote-access.log    -- auditoria (una linea JSON por evento), nunca tokens ni codigos
//
// E5.2 (docs/_arch/evolucion/CONTRACT_E5_ASISTENTE_REMOTO.md §3.2): scopes `read` y `control`. El control se otorga
// aparte: segundo consentimiento local (controlAcknowledged), pedido del telefono con su clave publica de firma (la
// privada vive en su Keystore y no se puede exportar), y confirmacion EN LA PC con 6 digitos que el telefono calcula
// de su propia clave. Vencimientos por inactividad: el dispositivo a los 30 dias sin verse; el control, a los 30 dias
// sin usarse (vuelve a solo lectura). Se aplican al leer, sin temporizadores.
//
// E5.3: remote-requests.json -- los mensajes del telefono ya atendidos, por `clientRequestId` (idempotencia: una
// reconexion que repite el pedido no repite el envio). Guarda la huella del pedido (hash), nunca el texto.
import { createHash, createHmac, createPublicKey, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { getAppDataSubdir } from './app-paths'
import type { RemoteScope } from '../shared/types'

export const PAIRING_CODE_TTL_MS = 120_000
export const PAIRING_CONFIRM_TTL_MS = 120_000
export const PAIRING_MAX_FAILURES = 5
export const DEFAULT_REMOTE_PORT = 47823
const DAY_MS = 24 * 3600_000
/** E5.2: un dispositivo que no se conecta en 30 dias se borra (F0 lo habia dejado pendiente, §4.3). */
export const DEVICE_IDLE_EXPIRY_MS = 30 * DAY_MS
/** E5.2: el control que no se usa en 30 dias vence; el dispositivo sigue, con solo lectura. */
export const CONTROL_IDLE_EXPIRY_MS = 30 * DAY_MS
export const CONTROL_GRANT_TTL_MS = 120_000

export interface RemoteAccessConfig { acknowledged: boolean; port: number; bindAddress?: string; controlAcknowledged: boolean }
/** E5.2: clave publica de firma del telefono (SPKI DER en base64, EC P-256) y cuando se otorgo y uso el control. */
export interface RemoteControlGrant { publicKey: string; keyProtection: string; grantedAt: string; lastUsedAt: string }
export interface RemoteDevice {
  deviceId: string; name: string; tokenHash: string; createdAt: string; lastSeenAt: string
  scopes: RemoteScope[]
  control?: RemoteControlGrant
}
export type PublicRemoteDevice = Omit<RemoteDevice, 'tokenHash'>

/** E5.2: el scope `control` vale solo con su clave registrada (un archivo editado a mano no alcanza). */
export const hasControl = (device: Pick<RemoteDevice, 'scopes' | 'control'>): boolean =>
  device.scopes.includes('control') && typeof device.control?.publicKey === 'string' && device.control.publicKey.length > 0

const configDir = (): string => getAppDataSubdir('config')
const accessFile = (): string => path.join(configDir(), 'remote-access.json')
const devicesFile = (): string => path.join(configDir(), 'remote-devices.json')
const auditFile = (): string => path.join(configDir(), 'remote-access.log')
const sentRequestsFile = (): string => path.join(configDir(), 'remote-requests.json')

function readJson<T>(file: string, fallback: T): T {
  if (!existsSync(file)) return fallback
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T
  } catch {
    try { renameSync(file, `${file}.ilegible-${Date.now()}`) } catch { /* sin permiso: se sigue igual */ }
    return fallback
  }
}
function writeJsonAtomic(file: string, data: unknown): void {
  const tmp = `${file}.tmp`
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
  renameSync(tmp, file)
}

// ---- auditoria ----
export function audit(event: string, details: Record<string, string | number | boolean | undefined> = {}): void {
  try {
    appendFileSync(auditFile(), `${JSON.stringify({ at: new Date().toISOString(), event, ...details })}\n`, 'utf8')
  } catch { /* la auditoria nunca rompe el flujo principal */ }
}
export function readAuditLog(): Array<Record<string, unknown>> {
  if (!existsSync(auditFile())) return []
  return readFileSync(auditFile(), 'utf8').split('\n').filter(Boolean).map(l => { try { return JSON.parse(l) as Record<string, unknown> } catch { return { raw: l } } })
}

// ---- consentimiento y configuracion ----
export function readRemoteAccessConfig(): RemoteAccessConfig {
  const raw = readJson<Partial<RemoteAccessConfig>>(accessFile(), {})
  const port = Number.isInteger(raw.port) && (raw.port as number) > 1024 && (raw.port as number) < 65536 ? raw.port as number : DEFAULT_REMOTE_PORT
  const acknowledged = raw.acknowledged === true
  return {
    acknowledged,
    port,
    ...(typeof raw.bindAddress === 'string' && raw.bindAddress ? { bindAddress: raw.bindAddress } : {}),
    // El control exige el consentimiento de F0: sin el, el segundo no cuenta.
    controlAcknowledged: acknowledged && raw.controlAcknowledged === true
  }
}
/** Unico punto que marca el consentimiento: lo llama SOLO el boton "Entiendo los riesgos" (via IPC). */
export function acknowledgeRemoteAccess(): void {
  writeJsonAtomic(accessFile(), { ...readRemoteAccessConfig(), acknowledged: true })
  audit('consent-acknowledged')
}
/** E5.2: segundo consentimiento local, SOLO desde el boton "Entiendo los riesgos del control remoto" (via IPC). */
export function acknowledgeRemoteControl(): boolean {
  const config = readRemoteAccessConfig()
  if (!config.acknowledged) return false
  writeJsonAtomic(accessFile(), { ...config, controlAcknowledged: true })
  audit('control-consent-acknowledged')
  return true
}
/** E5.2: "Retirar el control a todos": se apaga el consentimiento y ningun dispositivo conserva el scope. */
export function withdrawRemoteControl(): number {
  writeJsonAtomic(accessFile(), { ...readRemoteAccessConfig(), controlAcknowledged: false })
  controlGrants.clear()
  const devices = readDevices()
  const withControl = devices.filter(d => d.scopes.includes('control') || d.control).length
  writeDevices(devices.map(dropControl))
  audit('control-consent-withdrawn', { devices: withControl })
  return withControl
}

// ---- dispositivos ----
interface DevicesFile { version: 1; devices: RemoteDevice[] }
function dropControl(device: RemoteDevice): RemoteDevice {
  const { control: _omit, ...rest } = device
  return { ...rest, scopes: ['read'] }
}
/** E5.2: vencimientos. Falla cerrado: una fecha ilegible cuenta como vencida. */
function isPast(isoDate: string | undefined, maxAgeMs: number, now: number): boolean {
  const at = Date.parse(isoDate ?? '')
  return !(now - at <= maxAgeMs)
}
function applyExpiry(devices: RemoteDevice[], now: number): RemoteDevice[] {
  let changed = false
  const next: RemoteDevice[] = []
  for (const device of devices) {
    if (isPast(device.lastSeenAt, DEVICE_IDLE_EXPIRY_MS, now)) {
      audit('device-expired', { deviceId: device.deviceId })
      changed = true
      continue
    }
    const scopes = Array.isArray(device.scopes) ? device.scopes.filter((s): s is RemoteScope => s === 'read' || s === 'control') : []
    if ((scopes.includes('control') || device.control) && (!hasControl({ scopes, control: device.control }) || isPast(device.control?.lastUsedAt, CONTROL_IDLE_EXPIRY_MS, now))) {
      audit('control-expired', { deviceId: device.deviceId })
      changed = true
      next.push(dropControl(device))
      continue
    }
    next.push({ ...device, scopes: scopes.includes('read') ? scopes : ['read', ...scopes] })
  }
  if (changed) writeDevices(next)
  return next
}
function readDevices(): RemoteDevice[] {
  return applyExpiry(readJson<DevicesFile>(devicesFile(), { version: 1, devices: [] }).devices ?? [], Date.now())
}
function writeDevices(devices: RemoteDevice[]): void {
  writeJsonAtomic(devicesFile(), { version: 1, devices })
}
export const hashToken = (token: string): string => createHash('sha256').update(token, 'utf8').digest('hex')

export function listDevices(): PublicRemoteDevice[] {
  return readDevices().map(({ tokenHash: _omit, ...rest }) => rest)
}

const lastSeenWrites = new Map<string, number>()
/** Busca el dispositivo por el HASH del token presentado, en tiempo constante por comparacion. */
export function authenticateToken(token: string | undefined): PublicRemoteDevice | null {
  if (!token || token.length > 200) return null
  const presented = Buffer.from(hashToken(token), 'hex')
  const devices = readDevices()
  let match: RemoteDevice | null = null
  for (const d of devices) {
    const stored = Buffer.from(d.tokenHash, 'hex')
    if (stored.length === presented.length && timingSafeEqual(stored, presented)) match = d
  }
  if (!match) return null
  // lastSeenAt a disco como mucho una vez por minuto por dispositivo (cada pedido no reescribe el archivo)
  const now = Date.now()
  if (now - (lastSeenWrites.get(match.deviceId) ?? 0) > 60_000) {
    lastSeenWrites.set(match.deviceId, now)
    writeDevices(devices.map(d => d.deviceId === match!.deviceId ? { ...d, lastSeenAt: new Date(now).toISOString() } : d))
  }
  const { tokenHash: _omit, ...rest } = match
  return rest
}

export function revokeDevice(deviceId: string): boolean {
  const devices = readDevices()
  const next = devices.filter(d => d.deviceId !== deviceId)
  for (const [grantId, grant] of controlGrants) if (grant.deviceId === deviceId) controlGrants.delete(grantId)
  if (next.length === devices.length) return false
  writeDevices(next)
  audit('device-revoked', { deviceId })
  return true
}
export function revokeAllDevices(): number {
  const n = readDevices().length
  writeDevices([])
  controlGrants.clear()
  audit('devices-revoked-all', { count: n })
  return n
}

// ---- emparejamiento ----
interface PairingWindow { code: string; expiresAt: number; failures: number }
interface PendingPairing {
  pairingId: string
  pairingSecret: string
  deviceName: string
  sas: string
  expiresAt: number
  status: 'awaiting-confirmation' | 'approved' | 'rejected'
  token?: string
  deviceId?: string
}
let pairingWindow: PairingWindow | null = null
const pendingById = new Map<string, PendingPairing>()

/** Codigo corto de verificacion: 6 digitos derivados del codigo del QR y del secreto de esta solicitud. Se
 *  muestra en la PC y en el telefono -- si no coinciden, el usuario rechaza (alguien uso el QR antes). */
export function shortAuthString(code: string, pairingSecret: string): string {
  const mac = createHmac('sha256', code).update(pairingSecret).digest()
  return String(mac.readUInt32BE(0) % 1_000_000).padStart(6, '0')
}

export function startPairingWindow(): { code: string; expiresAt: number } {
  pairingWindow = { code: randomBytes(16).toString('base64url'), expiresAt: Date.now() + PAIRING_CODE_TTL_MS, failures: 0 }
  audit('pairing-window-opened', { expiresAt: new Date(pairingWindow.expiresAt).toISOString() })
  return { code: pairingWindow.code, expiresAt: pairingWindow.expiresAt }
}
export function cancelPairingWindow(): void {
  if (pairingWindow) audit('pairing-window-closed')
  pairingWindow = null
}
export function pairingWindowState(): { active: boolean; expiresAt?: number } {
  if (pairingWindow && Date.now() > pairingWindow.expiresAt) pairingWindow = null
  return pairingWindow ? { active: true, expiresAt: pairingWindow.expiresAt } : { active: false }
}

export type SubmitResult =
  | { ok: true; pairingId: string; pairingSecret: string; sas: string; deviceName: string; expiresAt: number }
  | { ok: false; reason: 'no-window' | 'expired' | 'invalid' | 'locked' }

/** El telefono presenta el codigo del QR. Un solo uso: el primer codigo valido cierra la ventana. */
export function submitPairingCode(code: unknown, deviceName: unknown, remoteAddress: string): SubmitResult {
  const window = pairingWindow
  if (!window) { audit('pairing-rejected', { reason: 'no-window', remoteAddress }); return { ok: false, reason: 'no-window' } }
  if (Date.now() > window.expiresAt) { pairingWindow = null; audit('pairing-rejected', { reason: 'expired', remoteAddress }); return { ok: false, reason: 'expired' } }
  const presented = Buffer.from(typeof code === 'string' ? code : '', 'utf8')
  const expected = Buffer.from(window.code, 'utf8')
  const valid = presented.length === expected.length && timingSafeEqual(presented, expected)
  if (!valid) {
    window.failures += 1
    audit('pairing-code-invalid', { remoteAddress, failures: window.failures })
    if (window.failures >= PAIRING_MAX_FAILURES) {
      pairingWindow = null
      audit('pairing-window-locked', { remoteAddress })
      return { ok: false, reason: 'locked' }
    }
    return { ok: false, reason: 'invalid' }
  }
  pairingWindow = null // un solo uso
  const name = (typeof deviceName === 'string' ? deviceName : '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 60) || 'Dispositivo sin nombre'
  const pairingSecret = randomBytes(16).toString('base64url')
  const pending: PendingPairing = {
    pairingId: randomUUID(),
    pairingSecret,
    deviceName: name,
    sas: shortAuthString(window.code, pairingSecret),
    expiresAt: Date.now() + PAIRING_CONFIRM_TTL_MS,
    status: 'awaiting-confirmation'
  }
  pendingById.set(pending.pairingId, pending)
  audit('pairing-code-accepted', { pairingId: pending.pairingId, deviceName: name, remoteAddress })
  return { ok: true, pairingId: pending.pairingId, pairingSecret, sas: pending.sas, deviceName: name, expiresAt: pending.expiresAt }
}

/** Decision del usuario EN LA PC (unico camino a un token): acepta o rechaza, despues de comparar los 6 digitos. */
export function confirmPairing(pairingId: string, accept: boolean): { ok: boolean; deviceId?: string } {
  const pending = pendingById.get(pairingId)
  if (!pending || pending.status !== 'awaiting-confirmation' || Date.now() > pending.expiresAt) return { ok: false }
  if (!accept) {
    pending.status = 'rejected'
    audit('pairing-rejected-by-user', { pairingId })
    return { ok: true }
  }
  const token = randomBytes(32).toString('base64url') // 256 bits
  const now = new Date().toISOString()
  const device: RemoteDevice = { deviceId: randomUUID(), name: pending.deviceName, tokenHash: hashToken(token), createdAt: now, lastSeenAt: now, scopes: ['read'] }
  writeDevices([...readDevices(), device])
  pending.status = 'approved'
  pending.token = token // se entrega UNA sola vez por pollPairing() y se borra
  pending.deviceId = device.deviceId
  pending.expiresAt = Date.now() + PAIRING_CONFIRM_TTL_MS
  audit('device-paired', { deviceId: device.deviceId, deviceName: device.name })
  return { ok: true, deviceId: device.deviceId }
}

export type PollResult =
  | { status: 'awaiting-confirmation' | 'rejected' | 'expired' | 'unknown' }
  | { status: 'approved'; token: string; deviceId: string }

/** El telefono pregunta por su solicitud con el secreto que recibio al presentar el codigo. */
export function pollPairing(pairingSecret: string | undefined): PollResult {
  if (!pairingSecret) return { status: 'unknown' }
  const presented = Buffer.from(pairingSecret, 'utf8')
  for (const pending of pendingById.values()) {
    const stored = Buffer.from(pending.pairingSecret, 'utf8')
    if (stored.length !== presented.length || !timingSafeEqual(stored, presented)) continue
    if (Date.now() > pending.expiresAt) { pendingById.delete(pending.pairingId); return { status: 'expired' } }
    if (pending.status === 'approved' && pending.token && pending.deviceId) {
      const result = { status: 'approved' as const, token: pending.token, deviceId: pending.deviceId }
      pendingById.delete(pending.pairingId) // entregado una sola vez
      return result
    }
    if (pending.status === 'rejected') { pendingById.delete(pending.pairingId); return { status: 'rejected' } }
    return { status: 'awaiting-confirmation' }
  }
  return { status: 'unknown' }
}

export function listPendingPairings(): Array<{ pairingId: string; deviceName: string; sas: string; expiresAt: number }> {
  const now = Date.now()
  return [...pendingById.values()]
    .filter(p => p.status === 'awaiting-confirmation' && p.expiresAt > now)
    .map(({ pairingId, deviceName, sas, expiresAt }) => ({ pairingId, deviceName, sas, expiresAt }))
}

/** Al apagar el acceso remoto: ninguna ventana ni solicitud a medio camino sobrevive. */
export function clearPairingState(): void {
  pairingWindow = null
  pendingById.clear()
  controlGrants.clear()
}

// ---- E5.2: pedido de control (scope `control`) ----
interface PendingControlGrant {
  grantId: string
  deviceId: string
  deviceName: string
  publicKey: string
  keyProtection: string
  sas: string
  expiresAt: number
  status: 'awaiting-confirmation' | 'approved' | 'rejected'
}
const controlGrants = new Map<string, PendingControlGrant>()
const MAX_PUBLIC_KEY_BYTES = 200

/** 6 digitos derivados de la clave publica del telefono y de un nonce de la PC. El telefono los calcula con SU clave:
 *  si la PC registrara otra (un token robado pidiendo control), los digitos de las dos pantallas no coinciden. */
export function controlSas(publicKeyDer: Buffer, nonce: string): string {
  const digest = createHash('sha256').update(publicKeyDer).update(Buffer.from(nonce, 'utf8')).digest()
  return String(digest.readUInt32BE(0) % 1_000_000).padStart(6, '0')
}

/** Solo EC P-256 en SPKI DER (lo que genera el Keystore de Android con KeyProperties.KEY_ALGORITHM_EC). */
export function parseControlPublicKey(value: unknown): Buffer | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > 400) return null
  const der = Buffer.from(value, 'base64')
  if (der.length === 0 || der.length > MAX_PUBLIC_KEY_BYTES) return null
  try {
    const key = createPublicKey({ key: der, format: 'der', type: 'spki' })
    if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') return null
    return der
  } catch {
    return null
  }
}

export type ControlRequestResult =
  | { ok: true; grantId: string; nonce: string; sas: string; expiresAt: number }
  | { ok: false; reason: 'control_not_enabled' | 'bad_key' | 'unknown_device' }

/** El telefono (autenticado con su token) pide control y presenta su clave publica de firma. Uno por dispositivo:
 *  un pedido nuevo reemplaza al anterior que siguiera esperando. */
export function requestControl(deviceId: string, publicKey: unknown, keyProtection: unknown): ControlRequestResult {
  if (!readRemoteAccessConfig().controlAcknowledged) {
    audit('control-request-refused', { deviceId, reason: 'control_not_enabled' })
    return { ok: false, reason: 'control_not_enabled' }
  }
  const device = readDevices().find(d => d.deviceId === deviceId)
  if (!device) return { ok: false, reason: 'unknown_device' }
  const der = parseControlPublicKey(publicKey)
  if (!der) {
    audit('control-request-refused', { deviceId, reason: 'bad_key' })
    return { ok: false, reason: 'bad_key' }
  }
  for (const [id, grant] of controlGrants) if (grant.deviceId === deviceId) controlGrants.delete(id)
  const nonce = randomBytes(16).toString('base64url')
  const grant: PendingControlGrant = {
    grantId: randomUUID(),
    deviceId,
    deviceName: device.name,
    publicKey: der.toString('base64'),
    keyProtection: (typeof keyProtection === 'string' ? keyProtection : '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 60) || 'desconocida',
    sas: controlSas(der, nonce),
    expiresAt: Date.now() + CONTROL_GRANT_TTL_MS,
    status: 'awaiting-confirmation'
  }
  controlGrants.set(grant.grantId, grant)
  audit('control-requested', { deviceId, grantId: grant.grantId, keyProtection: grant.keyProtection })
  return { ok: true, grantId: grant.grantId, nonce, sas: grant.sas, expiresAt: grant.expiresAt }
}

/** Decision del usuario EN LA PC (unico camino al scope `control`), despues de comparar los 6 digitos. */
export function confirmControlGrant(grantId: string, accept: boolean): { ok: boolean } {
  const grant = controlGrants.get(grantId)
  if (!grant || grant.status !== 'awaiting-confirmation' || Date.now() > grant.expiresAt) return { ok: false }
  if (!accept) {
    grant.status = 'rejected'
    audit('control-rejected-by-user', { deviceId: grant.deviceId, grantId })
    return { ok: true }
  }
  // Entre el pedido y la confirmacion pudo revocarse el dispositivo o retirarse el consentimiento.
  const devices = readDevices()
  if (!readRemoteAccessConfig().controlAcknowledged || !devices.some(d => d.deviceId === grant.deviceId)) {
    controlGrants.delete(grantId)
    return { ok: false }
  }
  const now = new Date().toISOString()
  writeDevices(devices.map((d): RemoteDevice => d.deviceId === grant.deviceId
    ? { ...d, scopes: ['read', 'control'], control: { publicKey: grant.publicKey, keyProtection: grant.keyProtection, grantedAt: now, lastUsedAt: now } }
    : d))
  grant.status = 'approved'
  grant.expiresAt = Date.now() + CONTROL_GRANT_TTL_MS
  audit('control-granted', { deviceId: grant.deviceId, grantId, keyProtection: grant.keyProtection })
  return { ok: true }
}

export type ControlGrantStatus = 'awaiting-confirmation' | 'approved' | 'rejected' | 'expired' | 'unknown'
/** El telefono pregunta por SU pedido (atado a su deviceId: otro dispositivo no lo ve). Un resultado final se entrega
 *  una vez y el pedido se borra. */
export function controlGrantStatus(deviceId: string, grantId: string): ControlGrantStatus {
  const grant = controlGrants.get(grantId)
  if (!grant || grant.deviceId !== deviceId) return 'unknown'
  if (Date.now() > grant.expiresAt) { controlGrants.delete(grantId); return 'expired' }
  if (grant.status !== 'awaiting-confirmation') controlGrants.delete(grantId)
  return grant.status
}

export function listPendingControlGrants(): Array<{ grantId: string; deviceName: string; sas: string; keyProtection: string; expiresAt: number }> {
  const now = Date.now()
  return [...controlGrants.values()]
    .filter(g => g.status === 'awaiting-confirmation' && g.expiresAt > now)
    .map(({ grantId, deviceName, sas, keyProtection, expiresAt }) => ({ grantId, deviceName, sas, keyProtection, expiresAt }))
}

/** E5.2: "Quitar control" de un dispositivo desde la PC: vuelve a solo lectura. */
export function removeControl(deviceId: string): boolean {
  const devices = readDevices()
  const target = devices.find(d => d.deviceId === deviceId)
  if (!target || !hasControl(target)) return false
  writeDevices(devices.map(d => d.deviceId === deviceId ? dropControl(d) : d))
  audit('control-removed', { deviceId })
  return true
}

/** E5.2: el dispositivo con su scope y su clave, para verificar un pedido de control. Aplica los vencimientos. */
export function findDevice(deviceId: string): PublicRemoteDevice | null {
  const device = readDevices().find(d => d.deviceId === deviceId)
  if (!device) return null
  const { tokenHash: _omit, ...rest } = device
  return rest
}

/** E5.2: el control se uso ahora (corre el vencimiento de 30 dias). */
export function touchControlUse(deviceId: string): void {
  const devices = readDevices()
  const now = new Date().toISOString()
  writeDevices(devices.map(d => d.deviceId === deviceId && d.control ? { ...d, control: { ...d.control, lastUsedAt: now } } : d))
}

// ---- E5.3: pedidos ya atendidos (idempotencia por clientRequestId) ----
/** Un mensaje del telefono que ya arranco un turno. `fingerprint` = SHA-256 del chat y el texto: el mismo id con otro
 *  contenido es un error del telefono, no una repeticion. */
export interface SentRequest { deviceId: string; clientRequestId: string; chatId: string; runId: string; fingerprint: string; at: number }
/** Lo que dura el recuerdo: lo mismo que un dispositivo sin conectarse (despues, el dispositivo mismo ya vencio). */
export const SENT_REQUEST_TTL_MS = DEVICE_IDLE_EXPIRY_MS
const SENT_REQUESTS_MAX = 500
/** Copia en memoria: si el disco fallara al guardar, el mismo proceso igual reconoce la repeticion. */
const sentInMemory = new Map<string, SentRequest>()
const sentKey = (deviceId: string, clientRequestId: string): string => `${deviceId}|${clientRequestId}`
const isSentRequest = (value: unknown): value is SentRequest => {
  const r = value as Partial<SentRequest> | null
  return !!r && typeof r.deviceId === 'string' && typeof r.clientRequestId === 'string' && typeof r.chatId === 'string' &&
    typeof r.runId === 'string' && typeof r.fingerprint === 'string' && typeof r.at === 'number'
}
function readSentRequests(now: number): SentRequest[] {
  const list = readJson<unknown>(sentRequestsFile(), [])
  return Array.isArray(list) ? list.filter(isSentRequest).filter(r => now - r.at <= SENT_REQUEST_TTL_MS) : []
}

export function findSentRequest(deviceId: string, clientRequestId: string, now = Date.now()): SentRequest | null {
  const key = sentKey(deviceId, clientRequestId)
  const inMemory = sentInMemory.get(key)
  if (inMemory && now - inMemory.at <= SENT_REQUEST_TTL_MS) return inMemory
  return readSentRequests(now).find(r => sentKey(r.deviceId, r.clientRequestId) === key) ?? null
}

/** Solo para verificacion: olvida la copia en memoria (como un reinicio de la app); queda lo guardado en disco. */
export function forgetSentRequestsInMemoryForTests(): void { sentInMemory.clear() }

/** Se llama en el mismo tick en que arranca el turno (sin await de por medio): un pedido repetido que llegue despues
 *  ya lo encuentra. */
export function recordSentRequest(entry: Omit<SentRequest, 'at'>, now = Date.now()): void {
  const record: SentRequest = { ...entry, at: now }
  const key = sentKey(entry.deviceId, entry.clientRequestId)
  sentInMemory.set(key, record)
  if (sentInMemory.size > SENT_REQUESTS_MAX) {
    const oldest = sentInMemory.keys().next().value
    if (oldest !== undefined) sentInMemory.delete(oldest)
  }
  try {
    const list = readSentRequests(now).filter(r => sentKey(r.deviceId, r.clientRequestId) !== key)
    list.push(record)
    writeJsonAtomic(sentRequestsFile(), list.slice(-SENT_REQUESTS_MAX))
  } catch (error) {
    audit('sent-request-not-saved', { deviceId: entry.deviceId, reason: error instanceof Error ? error.message.slice(0, 120) : 'desconocido' })
  }
}
