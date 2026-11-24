// Decision 12 del plan (docs/_arch/evolucion/CONTRACT_E5_ASISTENTE_REMOTO.md §5.4): "panico remoto" desde un telefono
// con control. Detiene TODO turno en curso (cualquier chat; tambien un procedimiento que inicio un telefono) con el
// mismo mecanismo que Detener, y desarma el control de escritorio y el navegador en todos los chats. Va en la direccion
// segura: nunca arma, aprueba ni inicia nada. Idempotente por clientRequestId: repetirlo no corta un turno nuevo.
// Servidor REAL (remote-server.ts) en 127.0.0.1; el "telefono" fija el certificado y firma con su clave EC P-256.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import https from 'node:https'
import tls from 'node:tls'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { X509Certificate, createHash, generateKeyPairSync, randomBytes, randomUUID, sign, type KeyObject } from 'node:crypto'
import { globalShortcut } from 'electron'
import { ensureChatSession, loadChatMessages } from '../../src/main/chat-store'
import { getAppDataRoot } from '../../src/main/app-paths'
import {
  COMPUTER_USE_PANIC_KEY_ACCELERATOR, getSession, requestSessionToolApproval, sessionRegistry, setBrowserControlActive, setComputerUseActive, toolRegistry
} from '../../src/main/runtime-state'
import type { ExecuteContext } from '../../src/main/tool-registry'
import { acknowledgeRemoteAccess, recordSentRequest } from '../../src/main/remote-devices'
import {
  acknowledgeRemoteControlAccess, confirmRemoteControl, confirmRemotePairing, getRemoteAccessStatus, revokeRemoteDevice, startRemoteAccess,
  startRemotePairing, stopRemoteAccess
} from '../../src/main/remote-server'

const HOST = '127.0.0.1'
let port = 0
let pin = ''
let pinnedPem = ''
const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms))
const spkiOf = (raw: Buffer): string => createHash('sha256').update(new X509Certificate(raw).publicKey.export({ type: 'spki', format: 'der' })).digest('base64url')
const sha256hex = (s: string): string => createHash('sha256').update(Buffer.from(s, 'utf8')).digest('hex')
const configDir = (): string => path.join(getAppDataRoot(), 'config')
const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'amatista-remote-panic-'))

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
async function pair(name: string): Promise<Phone> {
  const qr = startRemotePairing()
  const code = new URLSearchParams(qr.url.split('#')[1]).get('c') as string
  const submit = await request('POST', '/api/v0/pair', {}, JSON.stringify({ code, deviceName: name }))
  const { pairingSecret } = submit.json as { pairingSecret: string }
  const pending = getRemoteAccessStatus().pendingPairings.find(p => p.deviceName === name)!
  confirmRemotePairing(pending.pairingId, true)
  const approved = (await request('GET', '/api/v0/pair/status', { Authorization: `Pairing ${pairingSecret}` })).json as { token: string; deviceId: string }
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  return { name, token: approved.token, deviceId: approved.deviceId, key: privateKey, spki: publicKey.export({ type: 'spki', format: 'der' }).toString('base64') }
}
const bearer = (phone: Phone): Record<string, string> => ({ Authorization: `Bearer ${phone.token}` })
async function grantControl(phone: Phone): Promise<void> {
  const asked = await request('POST', '/api/v1/control/request', bearer(phone), JSON.stringify({ publicKey: phone.spki, keyProtection: 'software (prueba)' }))
  assert.equal(asked.status, 200, asked.body)
  const grant = getRemoteAccessStatus().pendingControlGrants.find(g => g.deviceName === phone.name)!
  assert.equal(confirmRemoteControl(grant.grantId, true).ok, true)
}
function signed(phone: Phone, method: string, p: string, body: string): Record<string, string> {
  const time = String(Date.now())
  const nonce = randomBytes(18).toString('base64url')
  const canonical = ['amatista-control-v1', phone.deviceId, method, p, time, nonce, sha256hex(body)].join('\n')
  const signature = sign('sha256', Buffer.from(canonical, 'utf8'), { key: phone.key, dsaEncoding: 'der' }).toString('base64')
  return { ...bearer(phone), 'X-Amatista-Time': time, 'X-Amatista-Nonce': nonce, 'X-Amatista-Signature': signature }
}
function post(phone: Phone, p: string, body: Record<string, unknown> | string, opts: { unsigned?: boolean } = {}): ReturnType<typeof request> {
  const raw = typeof body === 'string' ? body : JSON.stringify(body)
  return request('POST', p, opts.unsigned ? bearer(phone) : signed(phone, 'POST', p, raw), raw)
}
const panic = (phone: Phone, id = randomUUID(), opts: { unsigned?: boolean } = {}): ReturnType<typeof request> => post(phone, '/api/v1/panic', { clientRequestId: id }, opts)

/** Un chat CONECTADO y sin panel: sus eventos quedan en el eventLog (lo que recibiria la PC). */
function openChat(chatId: string) {
  ensureChatSession({ id: chatId, title: chatId, workspacePath: workspace, workspaceName: 'ws' })
  const session = getSession(chatId)
  session.activeChatId = chatId
  session.activeWorkspace = workspace
  session.sandbox = 'workspace-write'
  session.activeRuntime = 'anthropic-api' as typeof session.activeRuntime
  session.eventLog = []
  return session
}
/** Un turno "en curso", con el mismo gancho que mira Detener (cancelSessionTurn). */
function fakeTurn(chatId: string, runtime: 'anthropic-api' | 'codex' = 'anthropic-api'): { abort: AbortController; codexCancelled: () => boolean } {
  const session = getSession(chatId)
  const abort = new AbortController()
  let codexCancelled = false
  session.turnInFlight = true
  session.currentRunId = `run_${randomUUID()}`
  session.activeRuntime = runtime as typeof session.activeRuntime
  if (runtime === 'codex') { session.currentTurnAbort = null; session.cancelCurrentTurn = () => { codexCancelled = true } } else { session.currentTurnAbort = abort; session.cancelCurrentTurn = null }
  return { abort, codexCancelled: () => codexCancelled }
}
/** Lo que hace runTurnForWindow al terminar un turno cancelado (aca no hay runtime que lo haga). */
function endTurn(chatId: string): void {
  const session = getSession(chatId)
  session.turnInFlight = false
  session.currentRunId = null
  session.currentTurnAbort = null
  session.cancelCurrentTurn = null
}
const notices = (chatId: string): string[] => loadChatMessages(chatId).filter(m => m.role === 'system').map(m => m.text)
const panicKeyRegistered = (): boolean => globalShortcut.isRegistered(COMPUTER_USE_PANIC_KEY_ACCELERATOR)

let phoneA: Phone // con control
let phoneB: Phone // solo lectura
let phoneC: Phone // con control, despues revocado
let phoneD: Phone // con control (el limite es de 20 pedidos de control por minuto)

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
  phoneD = await pair('Telefono D')
  acknowledgeRemoteControlAccess()
  await grantControl(phoneA)
  await grantControl(phoneC)
  await grantControl(phoneD)
})
after(async () => {
  await stopRemoteAccess('fin de los tests')
  for (const id of [...sessionRegistry.keys()]) sessionRegistry.delete(id)
  fs.rmSync(workspace, { recursive: true, force: true })
})

test('permisos: el de solo lectura no puede (403) y con control sin firma tampoco (401); nada se detiene ni se desarma', async () => {
  openChat('chat-permisos')
  const turn = fakeTurn('chat-permisos')
  setComputerUseActive('chat-permisos', true)
  assert.equal((await panic(phoneB)).status, 403)
  assert.equal((await panic(phoneA, randomUUID(), { unsigned: true })).status, 401)
  assert.equal(turn.abort.signal.aborted, false)
  assert.equal(getSession('chat-permisos').computerUseActive, true)
  setComputerUseActive('chat-permisos', false)
  endTurn('chat-permisos')
})

test('panico (prueba principal): detiene TODO turno en curso y desarma el escritorio y el navegador en todos los chats; los demas, intactos', async () => {
  const a = openChat('chat-api')
  const b = openChat('chat-codex')
  const c = openChat('chat-navegador')
  openChat('chat-quieto')
  const apiTurn = fakeTurn('chat-api')
  const codexTurn = fakeTurn('chat-codex', 'codex')
  setComputerUseActive('chat-api', true)
  setBrowserControlActive('chat-navegador', true)
  assert.equal(panicKeyRegistered(), true)
  // Una aprobacion pendiente del turno detenido queda rechazada (nunca aprobada).
  const pending = requestSessionToolApproval('chat-api', 'Buscar en la web', 'clima', { remote: 'approve' })
  const done = await panic(phoneA)
  assert.equal(done.status, 200, done.body)
  assert.deepEqual(done.json, { duplicate: false, cancelled: 2, destructive: 1, disarmedDesktop: 1, disarmedBrowser: 1 })
  assert.equal(apiTurn.abort.signal.aborted, true, 'el turno API se corto (como Detener)')
  assert.equal(codexTurn.codexCancelled(), true, 'el de Codex tambien (destructivo)')
  assert.equal(await pending, false, 'la aprobacion pendiente quedo rechazada')
  assert.equal(a.computerUseActive, false)
  assert.equal(c.browserControlActive, false)
  assert.equal(panicKeyRegistered(), false, 'sin nada armado, la tecla de panico se suelta')
  assert.ok(a.eventLog.some(e => e.channel === 'agent:computerUse' && (e.payload as { active?: boolean }).active === false), 'la PC ve el escritorio desarmado')
  assert.ok(c.eventLog.some(e => e.channel === 'agent:browserControl' && (e.payload as { active?: boolean }).active === false), 'y el navegador')
  // En la PC: un aviso en cada chat detenido y la linea del telefono.
  assert.ok(notices('chat-api').includes('📱 «Telefono A» activó el pánico remoto: este turno se detuvo.'), notices('chat-api').join('\n'))
  assert.ok(notices('chat-codex').includes('📱 «Telefono A» activó el pánico remoto: este turno se detuvo (Codex: hay que reconectar).'))
  assert.deepEqual(notices('chat-quieto'), [], 'un chat sin turno no recibe nada')
  assert.ok(getRemoteAccessStatus().recentActions.some(x => x.text === 'activó el pánico remoto: detuvo 2 turno(s) y desarmó el control de escritorio y el navegador'))
  assert.equal(b.toolTrustSession, false)
  endTurn('chat-api')
  endTurn('chat-codex')
})

test('idempotencia: repetir el mismo pedido (una respuesta perdida) devuelve lo que paso y NO corta un turno nuevo; otro id si', async () => {
  openChat('chat-repetido')
  const first = fakeTurn('chat-repetido')
  const id = randomUUID()
  const once = await panic(phoneD, id)
  assert.equal(once.status, 200)
  assert.equal(once.json.cancelled, 1)
  assert.equal(first.abort.signal.aborted, true)
  endTurn('chat-repetido')
  // La PC empezo otro turno; el telefono repite el pedido (no supo la respuesta).
  const second = fakeTurn('chat-repetido')
  const again = await panic(phoneD, id)
  assert.equal(again.status, 200)
  assert.deepEqual(again.json, { duplicate: true, cancelled: 1, destructive: 0, disarmedDesktop: 0, disarmedBrowser: 0 })
  assert.equal(second.abort.signal.aborted, false, 'la repeticion no corto el turno nuevo')
  const fresh = await panic(phoneD)
  assert.equal(fresh.json.cancelled, 1)
  assert.equal(second.abort.signal.aborted, true, 'un panico NUEVO si lo corta')
  endTurn('chat-repetido')
  // El mismo id ya usado para otra cosa: 409, nada se detiene.
  const other = randomUUID()
  recordSentRequest({ deviceId: phoneD.deviceId, clientRequestId: other, chatId: 'chat-repetido', runId: 'run_x', fingerprint: 'otra-cosa' })
  const third = fakeTurn('chat-repetido')
  const conflict = await panic(phoneD, other)
  assert.equal(conflict.status, 409)
  assert.equal(conflict.json.error, 'request_id_conflict')
  assert.equal(third.abort.signal.aborted, false)
  endTurn('chat-repetido')
  assert.equal((await post(phoneD, '/api/v1/panic', { clientRequestId: 'corto' })).status, 400)
  assert.equal((await post(phoneD, '/api/v1/panic', JSON.stringify({ clientRequestId: randomUUID(), relleno: 'x'.repeat(600) }))).status, 413)
})

test('sin nada en curso: 200 con todo en cero (va en la direccion segura, no falla)', async () => {
  const r = await panic(phoneD)
  assert.equal(r.status, 200)
  assert.deepEqual(r.json, { duplicate: false, cancelled: 0, destructive: 0, disarmedDesktop: 0, disarmedBrowser: 0 })
})

test('un procedimiento que inicio el telefono, esperando su aprobacion: el panico lo detiene y queda NO INICIADO, sin escribir nada', async () => {
  const chatId = 'chat-procedimiento'
  openChat(chatId)
  const creator: ExecuteContext = { workspace, sessionId: 'creador', sandbox: 'workspace-write', confirm: async () => true, hardConfirm: async () => true }
  const created = await toolRegistry.execute('propose_composed_tool', {
    name: 'nota_panico', description: 'Escribe una nota', inputs: '[]', discover: '[]',
    apply: JSON.stringify([{ id: 'escribir', tool: 'write_file', args: { path: 'panico.txt', content: 'no deberia' } }]),
    procedure: JSON.stringify({ scope: { apps: [] }, verify: [{ kind: 'file-exists', path: 'panico.txt' }], remote: true })
  }, creator)
  assert.equal(created.ok, true, created.output)
  const p = `/api/v1/chats/${chatId}/procedures/nota_panico/run`
  const started = await post(phoneA, p, { inputs: {}, clientRequestId: randomUUID() })
  assert.equal(started.status, 200, started.body)
  for (let i = 0; i < 400 && getSession(chatId).pendingToolApprovals.size === 0; i++) await sleep(10)
  assert.equal(getSession(chatId).pendingToolApprovals.size, 1)
  const done = await panic(phoneA)
  assert.equal(done.json.cancelled, 1)
  for (let i = 0; i < 400 && getSession(chatId).turnInFlight; i++) await sleep(10)
  assert.equal(getSession(chatId).turnInFlight, false)
  assert.equal(fs.existsSync(path.join(workspace, 'panico.txt')), false)
  assert.ok(notices(chatId).some(t => t.startsWith('📱 Procedimiento «nota_panico»: NO INICIADO')), notices(chatId).join('\n'))
})

test('frecuencia: el panico comparte el limite de 20 pedidos de control por minuto por telefono', async () => {
  const phoneE = await pair('Telefono E')
  await grantControl(phoneE)
  for (let i = 0; i < 20; i++) assert.equal((await panic(phoneE)).status, 200, `pedido ${i + 1}`)
  assert.equal((await panic(phoneE)).status, 429)
})

test('revocado: 401 y nada se detiene. Auditoria: cada pedido con su resultado y lo que detuvo; nunca el token ni la firma', async () => {
  openChat('chat-revocado')
  const turn = fakeTurn('chat-revocado')
  assert.equal(revokeRemoteDevice(phoneC.deviceId), true)
  assert.equal((await panic(phoneC)).status, 401)
  assert.equal(turn.abort.signal.aborted, false)
  endTurn('chat-revocado')
  const log = fs.readFileSync(path.join(configDir(), 'remote-access.log'), 'utf8')
  const entries = log.split('\n').filter(Boolean).map(l => JSON.parse(l) as Record<string, unknown>).filter(e => e.event === 'remote-panic')
  const results = new Set(entries.map(e => e.result))
  for (const expected of ['done', 'duplicate', 'request_id_conflict', 'bad_request_id']) assert.ok(results.has(expected), expected)
  assert.ok(entries.some(e => e.result === 'done' && e.cancelled === 2 && e.destructive === 1 && e.disarmedDesktop === 1 && e.disarmedBrowser === 1))
  for (const secret of ['X-Amatista', 'Signature', phoneA.token, phoneA.spki]) assert.ok(!log.includes(secret), `la auditoria no tiene: ${secret.slice(0, 20)}`)
})
