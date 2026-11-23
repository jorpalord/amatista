// E5.2 (docs/_arch/evolucion/CONTRACT_E5_ASISTENTE_REMOTO.md §3.2, §3.3, §4): scopes `read` y `control`, la clave de
// firma del telefono, los vencimientos, consultar tareas y cancelar con runId. Servidor REAL (remote-server.ts) en
// 127.0.0.1 con puerto del sistema; el "telefono" es un cliente HTTPS que fija el certificado y firma con una clave
// EC P-256 propia (como el Keystore de Android). La cadena firmada se arma ACA, aparte de la del servidor.
// Pruebas del contrato: cancelacion con runId viejo rechazada; dispositivo revocado rechazado; firma invalida rechazada.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import https from 'node:https'
import tls from 'node:tls'
import fs from 'node:fs'
import path from 'node:path'
import { X509Certificate, createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto'
import { ensureChatSession } from '../../src/main/chat-store'
import { getSession, sendSessionEvent } from '../../src/main/runtime-state'
import { getAppDataRoot } from '../../src/main/app-paths'
import { acknowledgeRemoteAccess } from '../../src/main/remote-devices'
import { createTask, deleteTask } from '../../src/main/task-store'
import {
  acknowledgeRemoteControlAccess, confirmRemoteControl, confirmRemotePairing, getRemoteAccessStatus, removeRemoteControl, revokeRemoteDevice,
  startRemoteAccess, startRemotePairing, stopRemoteAccess, withdrawRemoteControlAccess
} from '../../src/main/remote-server'

const HOST = '127.0.0.1'
const DAY = 24 * 3600_000
let port = 0
let pin = ''
let pinnedPem = ''
const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms))
const spkiOf = (raw: Buffer): string => createHash('sha256').update(new X509Certificate(raw).publicKey.export({ type: 'spki', format: 'der' })).digest('base64url')
const sha256hex = (s: string): string => createHash('sha256').update(Buffer.from(s, 'utf8')).digest('hex')
const configDir = (): string => path.join(getAppDataRoot(), 'config')

function request(method: string, p: string, headers: Record<string, string> = {}, body?: string): Promise<{ status: number; body: string; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = https.request({ host: HOST, port, method, path: p, ca: pinnedPem, checkServerIdentity: (_h, c) => (spkiOf(c.raw) === pin ? undefined : new Error('pin')), headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers } },
      res => {
        let b = ''
        res.on('data', c => { b += c })
        res.on('end', () => { let json: Record<string, unknown> = {}; try { json = JSON.parse(b) } catch { /* no es JSON */ } resolve({ status: res.statusCode ?? 0, body: b, json }) })
      })
    req.on('error', reject)
    if (body !== undefined) req.write(body)
    req.end()
  })
}

interface Phone { name: string; token: string; deviceId: string; key: KeyObject; spki: string }
const keyPair = (): { privateKey: KeyObject; spki: string } => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  return { privateKey, spki: publicKey.export({ type: 'spki', format: 'der' }).toString('base64') }
}
async function pair(name: string): Promise<Phone> {
  const qr = startRemotePairing()
  const code = new URLSearchParams(qr.url.split('#')[1]).get('c') as string
  const submit = await request('POST', '/api/v0/pair', {}, JSON.stringify({ code, deviceName: name }))
  const { pairingSecret } = submit.json as { pairingSecret: string }
  const pending = getRemoteAccessStatus().pendingPairings.find(p => p.deviceName === name)!
  confirmRemotePairing(pending.pairingId, true)
  const approved = (await request('GET', '/api/v0/pair/status', { Authorization: `Pairing ${pairingSecret}` })).json as { token: string; deviceId: string }
  const { privateKey, spki } = keyPair()
  return { name, token: approved.token, deviceId: approved.deviceId, key: privateKey, spki }
}
const bearer = (phone: Phone): Record<string, string> => ({ Authorization: `Bearer ${phone.token}` })

const sentSignatures: string[] = []
/** Lo que hace el telefono: firma metodo, ruta, hora, nonce y hash del cuerpo con su clave privada. */
function signed(phone: Phone, method: string, p: string, body: string, opts: { time?: number; nonce?: string; key?: KeyObject; signBody?: string; signPath?: string } = {}): Record<string, string> {
  const time = String(opts.time ?? Date.now())
  const nonce = opts.nonce ?? randomBytes(18).toString('base64url')
  const canonical = ['amatista-control-v1', phone.deviceId, method, opts.signPath ?? p, time, nonce, sha256hex(opts.signBody ?? body)].join('\n')
  const signature = sign('sha256', Buffer.from(canonical, 'utf8'), { key: opts.key ?? phone.key, dsaEncoding: 'der' }).toString('base64')
  sentSignatures.push(signature)
  return { ...bearer(phone), 'X-Amatista-Time': time, 'X-Amatista-Nonce': nonce, 'X-Amatista-Signature': signature }
}
function cancel(phone: Phone, chatId: string, runId: string, opts: Parameters<typeof signed>[4] & { unsigned?: boolean } = {}): ReturnType<typeof request> {
  const p = `/api/v1/chats/${encodeURIComponent(chatId)}/cancel`
  const body = JSON.stringify({ runId })
  return request('POST', p, opts.unsigned ? bearer(phone) : signed(phone, 'POST', p, body, opts), body)
}
/** Los 6 digitos que calcula el telefono con SU clave y el nonce de la PC (independiente del servidor). */
const phoneSas = (spki: string, nonce: string): string =>
  String(createHash('sha256').update(Buffer.from(spki, 'base64')).update(Buffer.from(nonce, 'utf8')).digest().readUInt32BE(0) % 1_000_000).padStart(6, '0')
async function grantControl(phone: Phone): Promise<void> {
  const asked = await request('POST', '/api/v1/control/request', bearer(phone), JSON.stringify({ publicKey: phone.spki, keyProtection: 'software (prueba)' }))
  assert.equal(asked.status, 200, asked.body)
  const grant = getRemoteAccessStatus().pendingControlGrants.find(g => g.deviceName === phone.name)!
  assert.equal(confirmRemoteControl(grant.grantId, true).ok, true)
}
/** Un turno "en curso" del runtime API: lo que mira cancelSessionTurn (el mismo camino que el boton Detener). */
function fakeTurn(chatId: string, runId: string, runtime: 'anthropic-api' | 'codex' = 'anthropic-api'): { abort: AbortController; codexCancelled: () => boolean } {
  const session = getSession(chatId)
  const abort = new AbortController()
  let codexCancelled = false
  session.turnInFlight = true
  session.currentRunId = runId
  session.activeRuntime = runtime
  if (runtime === 'codex') { session.currentTurnAbort = null; session.cancelCurrentTurn = () => { codexCancelled = true } } else { session.currentTurnAbort = abort; session.cancelCurrentTurn = null }
  return { abort, codexCancelled: () => codexCancelled }
}
function editDevices(edit: (devices: Array<Record<string, unknown>>) => void): void {
  const file = path.join(configDir(), 'remote-devices.json')
  const data = JSON.parse(fs.readFileSync(file, 'utf8')) as { version: 1; devices: Array<Record<string, unknown>> }
  edit(data.devices)
  fs.writeFileSync(file, JSON.stringify(data, null, 2))
}

let phoneA: Phone
let phoneB: Phone
let phoneC: Phone

before(async () => {
  acknowledgeRemoteAccess()
  const status = await startRemoteAccess({ bindAddress: HOST, port: 0 })
  port = status.port as number
  pin = status.pin as string
  pinnedPem = await new Promise<string>((resolve, reject) => {
    const s = tls.connect({ host: HOST, port, rejectUnauthorized: false }, () => {
      const raw = s.getPeerCertificate(true).raw
      s.end()
      spkiOf(raw) === pin ? resolve(new X509Certificate(raw).toString()) : reject(new Error('pin'))
    })
  })
  phoneA = await pair('Telefono A')
  phoneB = await pair('Telefono B')
  phoneC = await pair('Telefono C')
  ensureChatSession({ id: 'chat-c', title: 'Chat cancelable', workspacePath: 'C:\\RUTA\\PRIVADA\\ws', workspaceName: 'ws' })
})
after(async () => { await stopRemoteAccess('fin de los tests') })

test('scopes: un telefono recien emparejado es de solo lectura; /me lo dice; cancelar exige control (403)', async () => {
  const me = await request('GET', '/api/v1/me', bearer(phoneA))
  assert.equal(me.status, 200)
  assert.deepEqual(me.json.scopes, ['read'])
  assert.equal(me.json.control, null)
  assert.equal(me.json.controlEnabled, false)
  assert.ok(Math.abs((me.json.serverTime as number) - Date.now()) < 5000, 'la hora de la PC, para que el telefono ajuste su reloj')
  const r = await cancel(phoneA, 'chat-c', 'run_x', { unsigned: true })
  assert.equal(r.status, 403)
  assert.equal(r.json.error, 'scope_required')
  const s = await cancel(phoneA, 'chat-c', 'run_x')
  assert.equal(s.status, 403, 'firmado pero sin el scope: igual 403')
})

test('pedir control: sin el segundo consentimiento local se rechaza; una clave que no es EC P-256 tambien', async () => {
  const refused = await request('POST', '/api/v1/control/request', bearer(phoneA), JSON.stringify({ publicKey: phoneA.spki, keyProtection: 'x' }))
  assert.equal(refused.status, 403)
  assert.equal(refused.json.error, 'control_not_enabled')
  assert.equal(getRemoteAccessStatus().pendingControlGrants.length, 0)
  assert.equal(acknowledgeRemoteControlAccess(), true)
  assert.equal(getRemoteAccessStatus().controlAcknowledged, true)
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
  const p384 = generateKeyPairSync('ec', { namedCurve: 'secp384r1' }).publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
  for (const publicKey of [rsa, p384, 'no-es-una-clave', '']) {
    const r = await request('POST', '/api/v1/control/request', bearer(phoneB), JSON.stringify({ publicKey, keyProtection: 'x' }))
    assert.ok(r.status === 400 || r.status === 429, `${publicKey.slice(0, 12)}: ${r.status}`)
  }
  assert.equal(getRemoteAccessStatus().pendingControlGrants.length, 0)
})

test('pedir control: los 6 digitos que calcula el telefono con su clave son los de la PC; sin confirmar no hay control; rechazar no lo da; confirmar si', async () => {
  const asked = await request('POST', '/api/v1/control/request', bearer(phoneA), JSON.stringify({ publicKey: phoneA.spki, keyProtection: 'StrongBox (prueba)' }))
  assert.equal(asked.status, 200)
  const { grantId, nonce } = asked.json as { grantId: string; nonce: string }
  assert.equal(asked.json.sas, undefined, 'los 6 digitos no viajan: los calcula el telefono')
  const pending = getRemoteAccessStatus().pendingControlGrants
  assert.equal(pending.length, 1)
  assert.equal(pending[0].sas, phoneSas(phoneA.spki, nonce), 'la PC muestra los digitos de la clave del telefono')
  assert.equal(pending[0].keyProtection, 'StrongBox (prueba)')
  assert.equal((await request('GET', `/api/v1/control/status?grant=${grantId}`, bearer(phoneA))).json.status, 'awaiting-confirmation')
  assert.equal((await request('GET', `/api/v1/control/status?grant=${grantId}`, bearer(phoneB))).json.status, 'unknown', 'otro telefono no ve el pedido')
  assert.deepEqual((await request('GET', '/api/v1/me', bearer(phoneA))).json.scopes, ['read'], 'sin confirmar en la PC no hay control')
  assert.equal(confirmRemoteControl(grantId, false).ok, true)
  assert.equal((await request('GET', `/api/v1/control/status?grant=${grantId}`, bearer(phoneA))).json.status, 'rejected')
  assert.deepEqual((await request('GET', '/api/v1/me', bearer(phoneA))).json.scopes, ['read'])
  assert.equal(confirmRemoteControl(grantId, true).ok, false, 'un pedido rechazado no se puede confirmar despues')

  const again = await request('POST', '/api/v1/control/request', bearer(phoneA), JSON.stringify({ publicKey: phoneA.spki, keyProtection: 'StrongBox (prueba)' }))
  const second = again.json as { grantId: string }
  assert.equal(confirmRemoteControl(second.grantId, true).ok, true)
  assert.equal((await request('GET', `/api/v1/control/status?grant=${second.grantId}`, bearer(phoneA))).json.status, 'approved')
  assert.equal((await request('GET', `/api/v1/control/status?grant=${second.grantId}`, bearer(phoneA))).json.status, 'unknown', 'el resultado se entrega una vez')
  const me = (await request('GET', '/api/v1/me', bearer(phoneA))).json as { scopes: string[]; control: { expiresAt: string; keyProtection: string } }
  assert.deepEqual(me.scopes, ['read', 'control'])
  assert.ok(Math.abs(Date.parse(me.control.expiresAt) - (Date.now() + 30 * DAY)) < 60_000, 'vence a los 30 dias sin uso')
  const device = getRemoteAccessStatus().devices.find(d => d.deviceId === phoneA.deviceId)!
  assert.equal(device.control?.keyProtection, 'StrongBox (prueba)')
  assert.ok(!JSON.stringify(getRemoteAccessStatus()).includes(phoneA.spki), 'la interfaz no recibe la clave')
})

test('cancelar con runId: sin turno 409; el runId viejo se rechaza y NO corta el turno nuevo; el actual corta con el mismo mecanismo que Detener', async () => {
  const none = await cancel(phoneA, 'chat-sin-turno', 'run_x')
  assert.equal(none.status, 409)
  assert.equal(none.json.error, 'no_turn')
  fakeTurn('chat-c', 'run_viejo')
  const current = fakeTurn('chat-c', 'run_nuevo') // termino el viejo y empezo otro en la PC
  const late = await cancel(phoneA, 'chat-c', 'run_viejo')
  assert.equal(late.status, 409)
  assert.equal(late.json.error, 'stale_run')
  assert.equal(current.abort.signal.aborted, false, 'la cancelacion tardia no corto el turno nuevo')
  editDevices(devices => {
    const a = devices.find(d => d.deviceId === phoneA.deviceId) as { control: { lastUsedAt: string } }
    a.control.lastUsedAt = new Date(Date.now() - 10 * DAY).toISOString()
  })
  const ok = await cancel(phoneA, 'chat-c', 'run_nuevo')
  assert.equal(ok.status, 200, ok.body)
  assert.deepEqual(ok.json, { cancelled: true, runId: 'run_nuevo', destructive: false })
  assert.equal(current.abort.signal.aborted, true, 'cancelSessionTurn corto el turno en curso')
  const used = getRemoteAccessStatus().devices.find(d => d.deviceId === phoneA.deviceId)?.control?.lastUsedAt as string
  assert.ok(Date.now() - Date.parse(used) < 60_000, 'usar el control corre su vencimiento')
  const action = getRemoteAccessStatus().recentActions[0]
  assert.equal(action.deviceName, 'Telefono A')
  assert.match(action.text, /Chat cancelable/)

  const codex = fakeTurn('chat-codex', 'run_codex', 'codex')
  const r = await cancel(phoneA, 'chat-codex', 'run_codex')
  assert.equal(r.status, 200)
  assert.equal(r.json.destructive, true, 'Codex: hay que reconectar en la PC')
  assert.equal(codex.codexCancelled(), true)
})

test('firma: sin firma, otra clave, cuerpo o ruta cambiados, hora vieja o nonce repetido: todo rechazado y nada se corta', async () => {
  const turn = fakeTurn('chat-c', 'run_x')
  const expectReject = async (r: Awaited<ReturnType<typeof request>>, error: string): Promise<void> => {
    assert.equal(r.status, 401, `${error}: ${r.body}`)
    assert.equal(r.json.error, error)
  }
  await expectReject(await cancel(phoneA, 'chat-c', 'run_x', { unsigned: true }), 'missing_signature')
  await expectReject(await cancel(phoneA, 'chat-c', 'run_x', { key: keyPair().privateKey }), 'bad_signature')
  await expectReject(await cancel(phoneA, 'chat-c', 'run_x', { signBody: JSON.stringify({ runId: 'run_otro' }) }), 'bad_signature')
  await expectReject(await cancel(phoneA, 'chat-c', 'run_x', { signPath: '/api/v1/chats/chat-otro/cancel' }), 'bad_signature')
  await expectReject(await cancel(phoneA, 'chat-c', 'run_x', { time: Date.now() - 10 * 60_000 }), 'stale')
  await expectReject(await cancel(phoneA, 'chat-c', 'run_x', { time: Date.now() + 10 * 60_000 }), 'stale')
  const nonce = randomBytes(18).toString('base64url')
  const time = Date.now()
  const first = await cancel(phoneA, 'chat-c', 'run_y', { nonce, time })
  assert.equal(first.status, 409, 'firma valida, runId que no es el actual')
  await expectReject(await cancel(phoneA, 'chat-c', 'run_y', { nonce, time }), 'replay')
  assert.equal(turn.abort.signal.aborted, false, 'ningun pedido rechazado corto el turno')
  const ok = await cancel(phoneA, 'chat-c', 'run_x')
  assert.equal(ok.status, 200)
  assert.equal(turn.abort.signal.aborted, true)
})

test('quitar el control desde la PC y retirar el consentimiento: el telefono vuelve a solo lectura', async () => {
  assert.equal(removeRemoteControl(phoneA.deviceId), true)
  assert.deepEqual((await request('GET', '/api/v1/me', bearer(phoneA))).json.scopes, ['read'])
  fakeTurn('chat-c', 'run_q')
  assert.equal((await cancel(phoneA, 'chat-c', 'run_q')).status, 403, 'la clave vieja ya no sirve')
  await grantControl(phoneA)
  assert.deepEqual((await request('GET', '/api/v1/me', bearer(phoneA))).json.scopes, ['read', 'control'])
  assert.equal(withdrawRemoteControlAccess(), 1)
  const status = getRemoteAccessStatus()
  assert.equal(status.controlAcknowledged, false)
  assert.ok(status.devices.every(d => !d.control))
  assert.deepEqual((await request('GET', '/api/v1/me', bearer(phoneA))).json.scopes, ['read'])
  assert.equal((await cancel(phoneA, 'chat-c', 'run_q')).status, 403)
  const asked = await request('POST', '/api/v1/control/request', bearer(phoneA), JSON.stringify({ publicKey: phoneA.spki, keyProtection: 'x' }))
  assert.equal(asked.json.error, 'control_not_enabled')
  assert.equal(acknowledgeRemoteControlAccess(), true)
})

test('dispositivo revocado: su lectura y su control se rechazan (401) y su pedido pendiente se borra', async () => {
  await grantControl(phoneB)
  await request('POST', '/api/v1/control/request', bearer(phoneB), JSON.stringify({ publicKey: phoneB.spki, keyProtection: 'x' }))
  assert.ok(getRemoteAccessStatus().pendingControlGrants.some(g => g.deviceName === 'Telefono B'))
  const turn = fakeTurn('chat-c', 'run_r')
  revokeRemoteDevice(phoneB.deviceId)
  assert.ok(!getRemoteAccessStatus().pendingControlGrants.some(g => g.deviceName === 'Telefono B'))
  assert.equal((await request('GET', '/api/v1/me', bearer(phoneB))).status, 401)
  const r = await cancel(phoneB, 'chat-c', 'run_r')
  assert.equal(r.status, 401)
  assert.equal(r.json.error, 'unauthorized')
  assert.equal(turn.abort.signal.aborted, false)
})

test('vencimientos: el control sin usar 30 dias vuelve a solo lectura; el dispositivo sin verse 30 dias se borra', async () => {
  await grantControl(phoneA)
  editDevices(devices => {
    const a = devices.find(d => d.deviceId === phoneA.deviceId) as { control: { lastUsedAt: string } }
    a.control.lastUsedAt = new Date(Date.now() - 31 * DAY).toISOString()
  })
  assert.deepEqual((await request('GET', '/api/v1/me', bearer(phoneA))).json.scopes, ['read'])
  fakeTurn('chat-c', 'run_s')
  assert.equal((await cancel(phoneA, 'chat-c', 'run_s')).status, 403)
  editDevices(devices => {
    const a = devices.find(d => d.deviceId === phoneA.deviceId) as { lastSeenAt: string }
    a.lastSeenAt = new Date(Date.now() - 31 * DAY).toISOString()
  })
  assert.equal((await request('GET', '/api/v1/me', bearer(phoneA))).status, 401)
  assert.ok(!getRemoteAccessStatus().devices.some(d => d.deviceId === phoneA.deviceId), 'el dispositivo vencido se borro')
  editDevices(devices => {
    const c = devices.find(d => d.deviceId === phoneC.deviceId) as { lastSeenAt: string }
    c.lastSeenAt = 'fecha-ilegible'
  })
  assert.equal((await request('GET', '/api/v1/me', bearer(phoneC))).status, 401, 'una fecha ilegible cuenta como vencida')
  phoneC = await pair('Telefono C2')
})

// E5.4 suma al detalle los comandos, las instrucciones y las salidas, limpios (remote-review.test.ts): aca sigue lo de
// E5.2, que no se ven las rutas locales ni los recursos autorizados.
test('tareas: lista y detalle sin rutas locales ni recursos autorizados; id desconocido o borrado 404', async () => {
  const task = createTask({
    title: 'Arreglar el build',
    contract: {
      objective: 'Que el build pase',
      constraints: ['No tocar la base'],
      authorizedResources: { workspaces: ['C:\\RUTA\\PRIVADA\\ws'] },
      acceptance: [
        { id: 'c1', text: 'El build compila', required: true, check: { kind: 'command', command: 'npm run build --prefix C:\\RUTA\\PRIVADA\\ws', cwd: 'workspace', timeoutMs: 60_000, expectExitCode: 0 } },
        { id: 'c2', text: 'Se ve bien', required: false, check: { kind: 'manual', instructions: 'Mirar C:\\RUTA\\PRIVADA\\ws\\captura.png' } }
      ],
      evidenceRequired: ['checks']
    }
  })
  const list = await request('GET', '/api/v1/tasks', bearer(phoneC))
  assert.equal(list.status, 200)
  assert.match(list.body, /Arreglar el build/)
  const detail = await request('GET', `/api/v1/tasks/${task.id}`, bearer(phoneC))
  assert.equal(detail.status, 200)
  const body = detail.json as { task: { objective: string; acceptance: Array<{ id: string; check: string | null }> }; evidence: { state: string } }
  assert.equal(body.task.objective, 'Que el build pase')
  assert.deepEqual(body.task.acceptance.map(c => [c.id, c.check]), [['c1', 'command'], ['c2', 'manual']])
  assert.equal(body.evidence.state, 'propuesto')
  for (const secret of ['PRIVADA', 'RUTA', 'C:\\\\', 'workspaces', 'authorizedResources']) {
    assert.ok(!list.body.includes(secret) && !detail.body.includes(secret), `no expone ${secret}`)
  }
  assert.equal((await request('GET', '/api/v1/tasks/task_no-existe', bearer(phoneC))).status, 404)
  deleteTask(task.id)
  assert.equal((await request('GET', `/api/v1/tasks/${task.id}`, bearer(phoneC))).status, 404, 'una tarea borrada no se ve')
  assert.ok(!(await request('GET', '/api/v1/tasks', bearer(phoneC))).body.includes(task.id))
  assert.equal((await request('GET', '/api/v1/tasks')).status, 401, 'sin token, 401')
})

test('lista blanca v1: metodo o ruta desconocidos 404 aunque el token sea valido; cuerpo grande 413; frecuencia 429', async () => {
  // E5.3 agrego POST .../messages (remote-messages.test.ts): aca queda el GET, y una ruta de E5.5 que todavia no existe.
  for (const [method, p] of [['GET', '/api/v1/chats/chat-c/cancel'], ['GET', '/api/v1/chats/chat-c/messages'], ['POST', '/api/v1/chats/chat-c/approvals'], ['GET', '/api/v1/settings'],
    ['POST', '/api/v1/me'], ['DELETE', '/api/v1/tasks'], ['POST', '/api/v1/chats/../settings/cancel'], ['POST', '/api/v1/chats/a%2Fb/cancel'], ['GET', '/api/v1/tasks/otra-cosa']]) {
    assert.equal((await request(method, p, bearer(phoneC), method === 'POST' ? '{}' : undefined)).status, 404, `${method} ${p}`)
  }
  const big = await request('POST', '/api/v1/chats/chat-c/cancel', bearer(phoneC), JSON.stringify({ runId: 'x'.repeat(600) }))
  assert.equal(big.status, 413)
  const codes: number[] = []
  for (let i = 0; i < 8; i++) codes.push((await request('POST', '/api/v1/control/request', bearer(phoneC), JSON.stringify({ publicKey: phoneC.spki, keyProtection: 'x' }))).status)
  assert.deepEqual(codes, [200, 200, 200, 200, 200, 200, 429, 429], 'pedidos de control: 6 por minuto')
})

test('actividad: el telefono recibe el runId de la ejecucion en curso (en vivo y en la foto inicial)', async () => {
  const events: string[] = []
  const req = https.request({ host: HOST, port, path: '/api/v0/events?chat=chat-act', ca: pinnedPem, checkServerIdentity: (_h, c) => (spkiOf(c.raw) === pin ? undefined : new Error('pin')), headers: bearer(phoneC) },
    res => { res.on('data', chunk => { events.push(String(chunk)) }) })
  req.end()
  await sleep(250)
  sendSessionEvent('chat-act', { kind: 'notification', method: 'run/started', params: { runId: 'run_act', startedAt: Date.now() } })
  await sleep(200)
  const activity = events.join('').split('\n\n').find(b => b.includes('event: remote:activity'))
  assert.ok(activity, 'llego la actividad')
  const data = JSON.parse(activity.split('\n').find(l => l.startsWith('data: '))!.slice(6)) as { payload: { chats: Record<string, { runId?: string }> } }
  assert.equal(data.payload.chats['chat-act'].runId, 'run_act')
  req.destroy()
  await sleep(150)
  const second: string[] = []
  const req2 = https.request({ host: HOST, port, path: '/api/v0/events', ca: pinnedPem, checkServerIdentity: (_h, c) => (spkiOf(c.raw) === pin ? undefined : new Error('pin')), headers: bearer(phoneC) },
    res => { res.on('data', chunk => { second.push(String(chunk)) }) })
  req2.end()
  await sleep(250)
  const hello = second.join('').split('\n\n').find(b => b.includes('event: hello'))!
  assert.equal((JSON.parse(hello.split('\n').find(l => l.startsWith('data: '))!.slice(6)) as { activity: Record<string, { runId?: string }> }).activity['chat-act'].runId, 'run_act')
  req2.destroy()
  await sleep(150)
})

test('auditoria: registra pedidos, otorgamientos, rechazos, cancelaciones y vencimientos; nunca el token, la firma ni la clave', () => {
  const log = fs.readFileSync(path.join(configDir(), 'remote-access.log'), 'utf8')
  for (const event of ['control-consent-acknowledged', 'control-request-refused', 'control-requested', 'control-rejected-by-user', 'control-granted',
    'control-rejected', 'remote-cancel', 'control-removed', 'control-consent-withdrawn', 'control-expired', 'device-expired', 'rate-limited']) {
    assert.match(log, new RegExp(`"event":"${event}"`), event)
  }
  for (const phone of [phoneA, phoneB, phoneC]) {
    assert.ok(!log.includes(phone.token), 'sin tokens')
    assert.ok(!log.includes(phone.spki), 'sin claves')
  }
  assert.ok(sentSignatures.length > 10)
  assert.ok(sentSignatures.every(s => !log.includes(s)), 'sin firmas')
})
