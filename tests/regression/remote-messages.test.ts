// E5.3 (docs/_arch/evolucion/CONTRACT_E5_ASISTENTE_REMOTO.md §3.3, §4): mandar mensajes desde el telefono. Servidor
// REAL (remote-server.ts) en 127.0.0.1 con puerto del sistema; el "telefono" fija el certificado y firma con su propia
// clave EC P-256 (la cadena firmada se arma ACA, aparte de la del servidor). Turnos REALES de runTurnForWindow con un
// runtime API falso en el borde, que registra que le llega (texto, historial, esfuerzo).
// Prueba del contrato: una reconexion del telefono no repite el envio (idempotencia por clientRequestId).
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import https from 'node:https'
import tls from 'node:tls'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { X509Certificate, createHash, generateKeyPairSync, randomBytes, randomUUID, sign, type KeyObject } from 'node:crypto'
import { ensureChatSession, loadChatMessages, saveChatMessage } from '../../src/main/chat-store'
import { runTurnForWindow } from '../../src/main/ipc-agent'
import { getSession, sessionRegistry } from '../../src/main/runtime-state'
import { listRunsForChat } from '../../src/main/run-store'
import { getAppDataRoot } from '../../src/main/app-paths'
import { acknowledgeRemoteAccess, findSentRequest, forgetSentRequestsInMemoryForTests, SENT_REQUEST_TTL_MS } from '../../src/main/remote-devices'
import { REMOTE_CHANNELS, projectForRemote, remoteEventsSince } from '../../src/main/remote-observers'
import {
  acknowledgeRemoteControlAccess, confirmRemoteControl, confirmRemotePairing, getRemoteAccessStatus, revokeRemoteDevice, startRemoteAccess,
  startRemotePairing, stopRemoteAccess
} from '../../src/main/remote-server'
import type { ConversationMessage, ModelProfile, ProviderProfile } from '../../src/shared/types'

const HOST = '127.0.0.1'
let port = 0
let pin = ''
let pinnedPem = ''
const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms))
const spkiOf = (raw: Buffer): string => createHash('sha256').update(new X509Certificate(raw).publicKey.export({ type: 'spki', format: 'der' })).digest('base64url')
const sha256hex = (s: string): string => createHash('sha256').update(Buffer.from(s, 'utf8')).digest('hex')
const configDir = (): string => path.join(getAppDataRoot(), 'config')
/** Carpeta de trabajo real (TEMP del runner, en D:): el contexto del turno la exige. */
const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'amatista-remote-messages-'))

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
/** Lo que manda el telefono. `extra` = campos que el telefono NO deberia poder elegir (se ignoran). */
function send(phone: Phone, chatId: string, text: string, clientRequestId: string, opts: { unsigned?: boolean; extra?: Record<string, unknown>; rawBody?: string } = {}): ReturnType<typeof request> {
  const p = `/api/v1/chats/${encodeURIComponent(chatId)}/messages`
  const body = opts.rawBody ?? JSON.stringify({ text, clientRequestId, ...(opts.extra ?? {}) })
  return request('POST', p, opts.unsigned ? bearer(phone) : signed(phone, 'POST', p, body), body)
}

// ---- runtime API falso: registra que le llega y puede quedarse esperando o fallar ----
const provider: ProviderProfile = { id: 'api', name: 'API (prueba)', type: 'anthropic', authMode: 'api-key', enabled: true, models: [] }
const model: ModelProfile = { id: 'api-m', providerId: 'api', displayName: 'Modelo API', model: 'modelo-api', runtime: 'anthropic-api', enabled: true, capabilities: { tools: true, reasoning: false, vision: false, web: false } }
interface Call { text: string; history: ConversationMessage[]; effort?: string }
function fakeModel() {
  const calls: Call[] = []
  let holding: (() => void) | null = null
  let holdNext = false
  let failNext: string | null = null
  return {
    calls,
    holdNext: () => { holdNext = true },
    release: () => { holding?.(); holding = null },
    failNext: (message: string) => { failNext = message },
    runtime: {
      send: async (text: string, context: { history: ConversationMessage[] }, _signal: AbortSignal, effort?: string) => {
        calls.push({ text, history: context.history.map(m => ({ role: m.role, text: m.text })), effort })
        if (failNext) { const message = failNext; failNext = null; throw new Error(message) }
        if (holdNext) { holdNext = false; await new Promise<void>(resolve => { holding = resolve }) }
        return { text: `Respuesta a: ${text}` }
      }
    }
  }
}
function connect(chatId: string, title: string) {
  ensureChatSession({ id: chatId, title, workspacePath: workspace, workspaceName: 'ws' })
  const fake = fakeModel()
  const session = getSession(chatId)
  session.activeRuntime = 'anthropic-api'
  session.activeChatId = chatId
  session.activeWorkspace = workspace
  session.sandbox = 'read-only'
  session.provider = provider
  session.model = model
  session.apiRuntime = fake.runtime as unknown as typeof session.apiRuntime
  session.eventLog = []
  return { fake, session }
}
async function settled(chatId: string): Promise<void> {
  for (let i = 0; i < 400 && getSession(chatId).turnInFlight; i++) await sleep(10)
  assert.equal(getSession(chatId).turnInFlight, false, 'el turno termino')
}
const userMessages = (chatId: string, text: string) => loadChatMessages(chatId).filter(m => m.role === 'user' && m.text === text)
const newId = (): string => randomUUID()

let phoneA: Phone // con control
let phoneB: Phone // solo lectura
let phoneC: Phone // con control, despues revocado
let phoneD: Phone // con control (el limite es de 20 pedidos de control por minuto por telefono)
let phoneE: Phone // con control, para la prueba del limite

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
  phoneE = await pair('Telefono E')
  acknowledgeRemoteControlAccess()
  await grantControl(phoneA)
  await grantControl(phoneC)
  await grantControl(phoneD)
  await grantControl(phoneE)
})
after(async () => {
  await stopRemoteAccess('fin de los tests')
  for (const id of [...sessionRegistry.keys()]) sessionRegistry.delete(id)
  fs.rmSync(workspace, { recursive: true, force: true })
})

test('sin control: 403 aunque firme; con control pero sin firma: 401. Nada se manda', async () => {
  const { fake } = connect('chat-permisos', 'Permisos')
  const r = await send(phoneB, 'chat-permisos', 'hola', newId())
  assert.equal(r.status, 403)
  assert.equal(r.json.error, 'scope_required')
  const u = await send(phoneA, 'chat-permisos', 'hola', newId(), { unsigned: true })
  assert.equal(u.status, 401)
  assert.equal(u.json.error, 'missing_signature')
  assert.equal(fake.calls.length, 0)
  assert.equal(loadChatMessages('chat-permisos').length, 0)
})

test('mandar: un turno real con el modelo, el sandbox, el esfuerzo y el historial de la SESION; lo que trae el pedido se ignora', async () => {
  const chatId = 'chat-m1'
  const { fake, session } = connect(chatId, 'Mensajes')
  saveChatMessage({ id: 'm1-u1', chatId, role: 'user', text: 'Hola' })
  saveChatMessage({ id: 'm1-a1', chatId, role: 'assistant', text: 'Hola, ¿en qué te ayudo?' })
  // Un turno de la PC deja su esfuerzo (el selector vive en el panel).
  await runTurnForWindow(chatId, { text: 'turno de la PC', chatId, providerId: 'api', modelId: 'api-m', sandbox: 'read-only', effort: 'high' })
  assert.equal(session.lastPcEffort, 'high')

  const id = newId()
  const r = await send(phoneA, chatId, '  desde el telefono  ', id, {
    extra: { providerId: 'otro', modelId: 'otro-m', sandbox: 'danger-full-access', effort: 'low', history: [{ role: 'user', text: 'INYECTADO' }] }
  })
  assert.equal(r.status, 200, r.body)
  assert.equal(r.json.duplicate, false)
  const runId = r.json.runId as string
  assert.match(runId, /^run_/)
  await settled(chatId)

  const call = fake.calls[fake.calls.length - 1]
  assert.equal(call.text, 'desde el telefono', 'el texto, recortado')
  assert.equal(call.effort, 'high', 'el esfuerzo del ultimo turno de la PC, no el del pedido')
  const history = call.history.map(m => m.text)
  assert.ok(history.includes('Hola') && history.includes('Hola, ¿en qué te ayudo?') && history.includes('Respuesta a: turno de la PC'), JSON.stringify(history))
  assert.ok(!history.includes('INYECTADO'), 'el historial sale de lo guardado, no del pedido')
  assert.ok(!history.includes('desde el telefono'), 'el mensaje nuevo no va dos veces')

  const runs = listRunsForChat(chatId)
  const run = runs.find(x => x.id === runId)
  assert.ok(run, 'el runId que devuelve es el de la ejecucion que se abrio')
  assert.equal(run!.engine.providerId, 'api')
  assert.equal(run!.engine.modelId, 'api-m')
  assert.equal(run!.engine.sandbox, 'read-only')
  assert.equal(run!.lifecycle, 'terminado')

  const stored = userMessages(chatId, 'desde el telefono')
  assert.equal(stored.length, 1, 'main guardo el mensaje')
  assert.deepEqual(stored[0].crossWindow, { direction: 'received', windowLabel: 'Telefono A', providerType: undefined, source: 'phone' })
  assert.ok(loadChatMessages(chatId).some(m => m.role === 'assistant' && m.text === 'Respuesta a: desde el telefono'))

  const started = session.eventLog.find(e => e.channel === 'agent:event' && e.payload.method === 'run/started' && (e.payload.params as { runId?: string }).runId === runId)
  assert.equal((started?.payload.params as { source?: string }).source, 'phone', 'el panel de la PC lo trata como un turno propio')
  assert.ok(session.eventLog.some(e => e.channel === 'chat:incomingMessage' && e.payload.text === 'desde el telefono'), 'el panel ve el mensaje')
  assert.ok(getRemoteAccessStatus().recentActions.some(a => a.deviceName === 'Telefono A' && a.text === 'mandó un mensaje a «Mensajes»'))
})

test('idempotencia: el mismo clientRequestId (otra firma, otro nonce) no repite el envio, ni despues de reiniciar; otro texto con el mismo id es un error', async () => {
  const chatId = 'chat-idem'
  const { fake } = connect(chatId, 'Idempotencia')
  const id = newId()
  const first = await send(phoneA, chatId, 'una sola vez', id)
  assert.equal(first.status, 200)
  await settled(chatId)
  const again = await send(phoneA, chatId, 'una sola vez', id)
  assert.equal(again.status, 200)
  assert.equal(again.json.duplicate, true)
  assert.equal(again.json.runId, first.json.runId, 'la misma ejecucion')
  forgetSentRequestsInMemoryForTests() // como si la app se hubiera reiniciado: queda lo guardado en disco
  const afterRestart = await send(phoneA, chatId, 'una sola vez', id)
  assert.equal(afterRestart.json.duplicate, true)
  assert.equal(afterRestart.json.runId, first.json.runId)
  assert.equal(fake.calls.filter(c => c.text === 'una sola vez').length, 1, 'el modelo lo recibio una vez')
  assert.equal(userMessages(chatId, 'una sola vez').length, 1, 'un solo mensaje guardado')
  assert.equal(listRunsForChat(chatId).length, 1, 'una sola ejecucion')

  const conflict = await send(phoneA, chatId, 'otro texto', id)
  assert.equal(conflict.status, 409)
  assert.equal(conflict.json.error, 'request_id_conflict')
  const otherChat = await send(phoneA, 'chat-m1', 'una sola vez', id)
  assert.equal(otherChat.json.error, 'request_id_conflict', 'el mismo id en otro chat tampoco')
  const otherPhone = await send(phoneC, chatId, 'una sola vez', id)
  assert.equal(otherPhone.status, 200)
  assert.equal(otherPhone.json.duplicate, false, 'el id es de cada telefono: el de otro telefono es otro pedido')
  await settled(chatId)

  const file = fs.readFileSync(path.join(configDir(), 'remote-requests.json'), 'utf8')
  assert.ok(file.includes(id) && !file.includes('una sola vez'), 'se guarda la huella del pedido, nunca el texto')
  assert.ok(findSentRequest(phoneA.deviceId, id), 'se recuerda')
  assert.equal(findSentRequest(phoneA.deviceId, id, Date.now() + SENT_REQUEST_TTL_MS + 60_000), null, 'y se olvida a los 30 dias')
})

test('ocupado: 409 sin guardar ni registrar nada; un repetido del turno en curso sigue siendo repetido; al liberarse, el MISMO id se manda', async () => {
  const chatId = 'chat-ocupado'
  const { fake } = connect(chatId, 'Ocupado')
  fake.holdNext()
  const idX = newId()
  const x = await send(phoneA, chatId, 'primero', idX)
  assert.equal(x.status, 200)
  assert.equal(getSession(chatId).turnInFlight, true)
  const idY = newId()
  const busy = await send(phoneA, chatId, 'segundo', idY)
  assert.equal(busy.status, 409)
  assert.equal(busy.json.error, 'busy')
  assert.equal(userMessages(chatId, 'segundo').length, 0)
  const repeated = await send(phoneA, chatId, 'primero', idX)
  assert.equal(repeated.status, 200, 'la repeticion del turno que esta corriendo no es "ocupado"')
  assert.equal(repeated.json.duplicate, true)
  fake.release()
  await settled(chatId)
  const retry = await send(phoneA, chatId, 'segundo', idY)
  assert.equal(retry.status, 200)
  assert.equal(retry.json.duplicate, false, 'un rechazo no quedo registrado: ahora se manda')
  await settled(chatId)
  assert.deepEqual(fake.calls.map(c => c.text), ['primero', 'segundo'])
  assert.equal(userMessages(chatId, 'segundo').length, 1)
})

test('chat no conectado: 409 not_connected; chat que no existe: 404. Al conectarlo, el mismo id se manda', async () => {
  ensureChatSession({ id: 'chat-sin-agente', title: 'Sin agente', workspacePath: 'C:\\ws', workspaceName: 'ws' })
  const id = newId()
  const r = await send(phoneA, 'chat-sin-agente', 'hola', id)
  assert.equal(r.status, 409)
  assert.equal(r.json.error, 'not_connected')
  const missing = await send(phoneA, 'chat-que-no-existe', 'hola', newId())
  assert.equal(missing.status, 404)
  const { fake } = connect('chat-sin-agente', 'Sin agente')
  const ok = await send(phoneA, 'chat-sin-agente', 'hola', id)
  assert.equal(ok.status, 200)
  await settled('chat-sin-agente')
  assert.equal(fake.calls.length, 1)
})

test('cuerpo: texto vacio o de mas de 4000 caracteres, id invalido, JSON roto o cuerpo de mas (413): nada se manda', async () => {
  const chatId = 'chat-cuerpo'
  const { fake } = connect(chatId, 'Cuerpo')
  for (const [text, id, error] of [['   ', newId(), 'bad_text'], ['x'.repeat(4001), newId(), 'bad_text'], ['hola', 'corto', 'bad_request_id'], ['hola', 'con espacios no vale 123', 'bad_request_id']] as const) {
    const r = await send(phoneD, chatId, text, id)
    assert.equal(r.status, 400, `${text.slice(0, 10)} ${id}`)
    assert.equal(r.json.error, error)
  }
  const broken = await send(phoneD, chatId, '', '', { rawBody: '{"text": "hola",' })
  assert.equal(broken.status, 400)
  assert.equal(broken.json.error, 'bad_json')
  const huge = await send(phoneD, chatId, '', '', { rawBody: JSON.stringify({ text: 'x'.repeat(40_000), clientRequestId: newId() }) })
  assert.equal(huge.status, 413)
  assert.equal(fake.calls.length, 0)
  const max = await send(phoneD, chatId, 'ñ'.repeat(4000), newId())
  assert.equal(max.status, 200, '4000 caracteres fuera de ASCII entran en el limite del cuerpo')
  await settled(chatId)
})

test('un turno del telefono que falla: el chat guarda el aviso (el mismo id que viaja en el evento) y la ejecucion queda "fallido"', async () => {
  const chatId = 'chat-falla'
  const { fake, session } = connect(chatId, 'Falla')
  fake.failNext('el proveedor devolvio 500')
  const r = await send(phoneD, chatId, 'esto falla', newId())
  assert.equal(r.status, 200)
  await settled(chatId)
  for (let i = 0; i < 100 && !session.eventLog.some(e => e.payload.method === 'error'); i++) await sleep(10)
  const notice = loadChatMessages(chatId).find(m => m.role === 'system' && m.text.startsWith('ERROR AGENTE: '))
  assert.ok(notice && /el proveedor devolvio 500/.test(notice.text), 'aviso guardado')
  const event = session.eventLog.find(e => e.payload.method === 'error')
  assert.equal((event?.payload.params as { messageId?: string }).messageId, notice!.id, 'la interfaz reusa el id: un solo mensaje')
  assert.equal(listRunsForChat(chatId).find(x => x.id === r.json.runId)?.lifecycle, 'fallido')
  const again = await send(phoneD, chatId, 'esto falla', newId())
  assert.equal(again.status, 200, 'el chat quedo libre')
  await settled(chatId)
})

test('foto de chats y stream: `connected` por chat; el mensaje del telefono viaja con su marca y sin rutas ni contenido de adjuntos', async () => {
  const chats = (await request('GET', '/api/v0/chats', bearer(phoneB))).json as { sessions: Array<{ id: string; connected: boolean }>; messages: Record<string, Array<{ text: string; crossWindow?: Record<string, unknown> }>> }
  assert.equal(chats.sessions.find(s => s.id === 'chat-m1')?.connected, true)
  ensureChatSession({ id: 'chat-nunca-conectado', title: 'Nunca', workspacePath: 'C:\\ws', workspaceName: 'ws' })
  const again = (await request('GET', '/api/v0/chats', bearer(phoneB))).json as typeof chats
  assert.equal(again.sessions.find(s => s.id === 'chat-nunca-conectado')?.connected, false)
  const mine = chats.messages['chat-m1'].find(m => m.text === 'desde el telefono')
  assert.deepEqual(mine?.crossWindow, { direction: 'received', windowLabel: 'Telefono A', source: 'phone' })

  assert.ok(REMOTE_CHANNELS.has('chat:incomingMessage'))
  const events = remoteEventsSince(0, new Set(['chat-m1']))
  assert.ok(!('gap' in events))
  const live = (events as { events: Array<{ channel: string; payload: Record<string, unknown> }> }).events.find(e => e.channel === 'chat:incomingMessage' && e.payload.text === 'desde el telefono')
  assert.ok(live, 'el telefono lo recibe por el stream')
  assert.equal((live!.payload.crossWindow as { source?: string }).source, 'phone')
  const projected = JSON.stringify(projectForRemote('chat:incomingMessage', {
    id: 'm', chatId: 'c', role: 'user', text: 't', createdAt: 'x', workspace: 'C:\\RUTA\\PRIVADA',
    attachments: [{ id: 'a', name: 'foto.png', path: 'C:\\RUTA\\PRIVADA\\foto.png', mimeType: 'image/png', size: 3, kind: 'image', preview: 'data:image/png;base64,AAAA', text: 'contenido' }]
  }))
  assert.ok(projected.includes('foto.png') && !/RUTA|PRIVADA|data:|contenido/.test(projected), projected)
})

test('frecuencia: los mensajes comparten con Detener el limite de 20 pedidos de control por minuto por telefono', async () => {
  const codes: number[] = []
  for (let i = 0; i < 21; i++) codes.push((await send(phoneE, 'chat-limite', '', newId())).status)
  assert.deepEqual(codes.slice(0, 20), Array(20).fill(400), 'texto vacio: se atiende y se rechaza')
  assert.equal(codes[20], 429, 'el 21 ya no se atiende')
  const p = '/api/v1/chats/chat-limite/cancel'
  const cancel = await request('POST', p, signed(phoneE, 'POST', p, '{"runId":"run_x"}'), '{"runId":"run_x"}')
  assert.equal(cancel.status, 429, 'Detener cuenta en el mismo limite')
})

test('revocado: 401 y nada se manda. Auditoria: cada pedido con su clientRequestId y su resultado, nunca el texto ni la firma', async () => {
  const chatId = 'chat-revocado'
  const { fake } = connect(chatId, 'Revocado')
  assert.equal(revokeRemoteDevice(phoneC.deviceId), true)
  const r = await send(phoneC, chatId, 'despues de revocar', newId())
  assert.equal(r.status, 401)
  assert.equal(fake.calls.length, 0)

  const log = fs.readFileSync(path.join(configDir(), 'remote-access.log'), 'utf8')
  const entries = log.split('\n').filter(Boolean).map(l => JSON.parse(l) as Record<string, unknown>).filter(e => e.event === 'remote-message')
  const results = new Set(entries.map(e => e.result))
  for (const expected of ['started', 'duplicate', 'busy', 'not_connected', 'not_found', 'request_id_conflict', 'bad_text', 'bad_request_id']) assert.ok(results.has(expected), expected)
  assert.ok(entries.every(e => typeof e.clientRequestId === 'string' || e.result === 'bad_request_id'))
  assert.ok(entries.filter(e => e.result === 'started').every(e => typeof e.runId === 'string' && typeof e.chars === 'number'))
  for (const secret of ['desde el telefono', 'una sola vez', 'primero', 'esto falla', 'X-Amatista', 'Signature', phoneA.token, phoneA.spki]) {
    assert.ok(!log.includes(secret), `la auditoria no tiene: ${secret.slice(0, 20)}`)
  }
})
