// E5.6 (docs/_arch/evolucion/CONTRACT_E5_ASISTENTE_REMOTO.md §3.3, §3.5, §4): iniciar procedimientos verificables desde
// el telefono. Decision 3 del contrato (usuario, 2026-11-23): la corrida de un procedimiento REMOTO que solo edita
// archivos del workspace se puede aprobar desde el telefono; el resto de las corridas de recetas, solo rechazar.
// Servidor REAL (remote-server.ts) en 127.0.0.1; el "telefono" fija el certificado y firma con su propia clave EC
// P-256. El procedimiento corre en main por toolRegistry.execute con el contexto de la sesion, sin modelo.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import https from 'node:https'
import tls from 'node:tls'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { X509Certificate, createHash, generateKeyPairSync, randomBytes, randomUUID, sign, type KeyObject } from 'node:crypto'
import { ensureChatSession, loadChatMessages } from '../../src/main/chat-store'
import { buildSessionToolContext } from '../../src/main/ipc-agent'
import { getAppDataRoot } from '../../src/main/app-paths'
import { getSession, sessionRegistry, toolRegistry } from '../../src/main/runtime-state'
import type { ExecuteContext } from '../../src/main/tool-registry'
import { acknowledgeRemoteAccess } from '../../src/main/remote-devices'
import { recipesDir } from '../../src/main/composed-tools'
import { listRunEvents } from '../../src/main/run-store'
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
const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'amatista-remote-procedures-'))
const SECRET = 'sk-e56prueba0123456789ABCDEFghij'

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
const runPath = (chatId: string, name: string): string => `/api/v1/chats/${encodeURIComponent(chatId)}/procedures/${name}/run`
const requestId = (): string => randomUUID()
function start(phone: Phone, chatId: string, name: string, inputs: Record<string, unknown> = {}, id = requestId(), opts: { unsigned?: boolean } = {}): ReturnType<typeof request> {
  return post(phone, runPath(chatId, name), { inputs, clientRequestId: id }, opts)
}
interface ProcedureView { name: string; description: string; inputs: Array<{ name: string }>; preconditions: string[]; verify: string[]; actions: string[] }
interface RunView { runId: string; name: string; status: string; reason: string; checks: Array<{ phase: string; label: string; outcome: string }> }
async function procedures(phone: Phone, chatId: string): Promise<{ connected: boolean; running: { runId: string } | null; procedures: ProcedureView[]; runs: RunView[] }> {
  const r = await request('GET', `/api/v1/chats/${encodeURIComponent(chatId)}/procedures`, bearer(phone))
  assert.equal(r.status, 200, r.body)
  return r.json as unknown as Awaited<ReturnType<typeof procedures>>
}
interface ApprovalView { id: string; kind: string; canApprove: boolean; title: string; detail: string }
async function approvals(phone: Phone, chatId: string): Promise<ApprovalView[]> {
  const r = await request('GET', `/api/v1/chats/${encodeURIComponent(chatId)}/approvals`, bearer(phone))
  assert.equal(r.status, 200, r.body)
  return (r.json as { approvals: ApprovalView[] }).approvals
}
const answer = (phone: Phone, chatId: string, id: string, body: Record<string, unknown>): ReturnType<typeof request> =>
  post(phone, `/api/v1/chats/${encodeURIComponent(chatId)}/approvals/${encodeURIComponent(id)}`, body)

/** Un chat CONECTADO (el telefono solo inicia procedimientos en chats conectados) y sin panel: los eventos quedan en
 *  su eventLog (asi se ve lo que recibiria la PC). */
function openChat(chatId: string, connected = true) {
  ensureChatSession({ id: chatId, title: chatId, workspacePath: workspace, workspaceName: 'ws' })
  const session = getSession(chatId)
  session.activeChatId = chatId
  session.activeWorkspace = workspace
  session.sandbox = 'workspace-write'
  session.activeRuntime = (connected ? 'api' : null) as typeof session.activeRuntime
  session.eventLog = []
  return session
}
async function waitPending(chatId: string): Promise<void> {
  for (let i = 0; i < 400 && getSession(chatId).pendingToolApprovals.size === 0; i++) await sleep(10)
  assert.equal(getSession(chatId).pendingToolApprovals.size, 1, 'la aprobacion de la corrida quedo pendiente')
}
async function waitIdle(chatId: string): Promise<void> {
  for (let i = 0; i < 1000 && getSession(chatId).turnInFlight; i++) await sleep(10)
  assert.equal(getSession(chatId).turnInFlight, false, 'la ejecucion termino')
}
const notices = (chatId: string): string[] => loadChatMessages(chatId).filter(m => m.role === 'system').map(m => m.text)

/** Crear recetas: el dialogo duro de creacion se aprueba aca (es de la PC, no del telefono). */
const creator: ExecuteContext = { workspace, sessionId: 'creador', sandbox: 'workspace-write', confirm: async () => true, hardConfirm: async () => true }
async function create(recipe: { name: string; inputs?: unknown[]; apply?: unknown[]; procedure?: unknown }): Promise<void> {
  const result = await toolRegistry.execute('propose_composed_tool', {
    name: recipe.name,
    description: `Prueba ${recipe.name} en ${workspace} con API_KEY=${SECRET}`,
    inputs: JSON.stringify(recipe.inputs ?? []),
    discover: '[]',
    apply: JSON.stringify(recipe.apply ?? []),
    ...(recipe.procedure !== undefined ? { procedure: JSON.stringify(recipe.procedure) } : {})
  }, creator)
  assert.equal(result.ok, true, result.output)
}

let phoneA: Phone // con control
let phoneB: Phone // solo lectura
let phoneC: Phone // con control, despues revocado
let phoneD: Phone // con control (rechazos e idempotencia; el limite es de 20 pedidos de control por minuto)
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
  const note = { kind: 'file-exists', path: 'nota-remota.txt' }
  await create({
    name: 'nota_remota',
    inputs: [{ name: 'texto', description: 'Texto de la nota' }],
    apply: [{ id: 'escribir', tool: 'write_file', args: { path: 'nota-remota.txt', content: '{{input.texto}}' } }],
    procedure: { preconditions: [{ kind: 'process-running', name: 'node' }], scope: { apps: [] }, verify: [note], verifyWaitSeconds: 2, remote: true }
  })
  await create({
    name: 'solo_comprueba',
    procedure: { scope: { apps: [] }, verify: [{ kind: 'file-exists', path: path.join(workspace, 'nota-remota.txt') }], verifyWaitSeconds: 0, remote: true }
  })
  await create({
    name: 'falla_verify',
    apply: [{ id: 'escribir', tool: 'write_file', args: { path: 'falla.txt', content: 'x' } }],
    procedure: { scope: { apps: [] }, verify: [{ kind: 'file-exists', path: 'nunca-existe.txt' }], verifyWaitSeconds: 1, remote: true }
  })
  await create({
    name: 'local_no_remoto',
    apply: [{ id: 'escribir', tool: 'write_file', args: { path: 'local.txt', content: 'x' } }],
    procedure: { scope: { apps: [] }, verify: [note] }
  })
  await create({ name: 'receta_comun', apply: [{ id: 'escribir', tool: 'write_file', args: { path: 'comun.txt', content: 'x' } }] })
})
after(async () => {
  await stopRemoteAccess('fin de los tests')
  for (const id of [...sessionRegistry.keys()]) sessionRegistry.delete(id)
  fs.rmSync(workspace, { recursive: true, force: true })
})

test('permisos: el de solo lectura no ve ni inicia (403); con control pero sin firma, 401; nada corre', async () => {
  const chatId = 'chat-permisos'
  openChat(chatId)
  const read = await request('GET', `/api/v1/chats/${chatId}/procedures`, bearer(phoneB))
  assert.equal(read.status, 403)
  assert.equal(read.json.error, 'scope_required')
  assert.equal((await start(phoneB, chatId, 'nota_remota', { texto: 'x' })).status, 403)
  assert.equal((await start(phoneA, chatId, 'nota_remota', { texto: 'x' }, requestId(), { unsigned: true })).status, 401)
  assert.equal(getSession(chatId).turnInFlight, false)
  assert.equal(fs.existsSync(path.join(workspace, 'nota-remota.txt')), false)
})

test('lista: solo los procedimientos remotos y validos del workspace del chat, en texto legible y sin rutas ni secretos', async () => {
  const chatId = 'chat-lista'
  openChat(chatId)
  const view = await procedures(phoneA, chatId)
  assert.equal(view.connected, true)
  assert.equal(view.running, null)
  assert.deepEqual(view.procedures.map(p => p.name).sort(), ['falla_verify', 'nota_remota', 'solo_comprueba'], 'ni los no remotos ni las recetas comunes')
  const nota = view.procedures.find(p => p.name === 'nota_remota')!
  assert.deepEqual(nota.inputs.map(i => i.name), ['texto'])
  assert.deepEqual(nota.preconditions, ['Esta corriendo el proceso "node"'])
  assert.deepEqual(nota.verify, ['existe el archivo "nota-remota.txt"'])
  assert.deepEqual(nota.actions, ['Escribe el archivo nota-remota.txt'])
  const text = JSON.stringify(view)
  assert.ok(!text.includes(SECRET), 'sin el secreto de la descripcion')
  assert.ok(!text.toLowerCase().includes(workspace.toLowerCase()), 'sin la ruta del workspace (ni en la comprobacion con ruta absoluta)')
  assert.equal((await request('GET', '/api/v1/chats/chat-que-no-existe/procedures', bearer(phoneA))).status, 404)
})

test('iniciar (prueba del contrato, de punta a punta): corre sin modelo en el chat; la corrida de solo ediciones se aprueba desde el telefono; verify decide; la PC lo ve', async () => {
  const chatId = 'chat-iniciar'
  const session = openChat(chatId)
  const started = await start(phoneA, chatId, 'nota_remota', { texto: 'hola desde el telefono' })
  assert.equal(started.status, 200, started.body)
  const runId = started.json.runId as string
  assert.equal(started.json.duplicate, false)
  // En la PC: una ejecucion propia del panel (Detener y vigilancia), con su id, marcada como del telefono.
  const runStarted = session.eventLog.find(e => e.channel === 'agent:event' && (e.payload as { method?: string }).method === 'run/started')
  assert.deepEqual((runStarted?.payload as { params: Record<string, unknown> }).params.source, 'phone')
  assert.equal((runStarted?.payload as { params: Record<string, unknown> }).params.runId, runId)
  assert.equal((runStarted?.payload as { params: Record<string, unknown> }).params.procedure, 'nota_remota')
  assert.deepEqual((await procedures(phoneA, chatId)).running, { runId })
  // Ocupado mientras corre: ni otro procedimiento ni un mensaje.
  assert.equal((await start(phoneA, chatId, 'solo_comprueba')).status, 409)
  // La aprobacion de la corrida: de receta, pero aprobable desde el telefono (decision 3: solo ediciones).
  await waitPending(chatId)
  const [pending] = await approvals(phoneA, chatId)
  assert.equal(pending.kind, 'recipe-run')
  assert.equal(pending.canApprove, true)
  assert.match(pending.title, /Correr herramienta: nota_remota -- 1 accion/)
  assert.ok(!pending.detail.toLowerCase().includes(workspace.toLowerCase()), 'el detalle sin la ruta del workspace')
  const approved = await answer(phoneA, chatId, pending.id, { approved: true, trust: true })
  assert.equal(approved.status, 200, approved.body)
  await waitIdle(chatId)
  assert.equal(session.toolTrustSession, false, 'la confianza de sesion nunca se activa por la red')
  assert.equal(fs.readFileSync(path.join(workspace, 'nota-remota.txt'), 'utf8'), 'hola desde el telefono')
  // verify decidio: completado. Queda en la lista del telefono y en el registro de la ejecucion.
  const after = await procedures(phoneA, chatId)
  assert.equal(after.running, null)
  assert.equal(after.runs[0].runId, runId)
  assert.equal(after.runs[0].status, 'completado')
  assert.deepEqual(after.runs[0].checks.map(c => `${c.phase}:${c.outcome}`), ['pre:ok', 'verify:ok'])
  assert.equal(listRunEvents(runId).find(e => e.kind === 'procedure_result')?.payload.status, 'completado')
  assert.equal(listRunEvents(runId).find(e => e.kind === 'procedure_started')?.payload.deviceName, 'Telefono A')
  // En la PC: los dos avisos del chat y la linea del telefono.
  const texts = notices(chatId)
  assert.ok(texts.some(t => t === '📱 «Telefono A» inicio el procedimiento «nota_remota» (texto=hola desde el telefono).'), texts.join('\n'))
  assert.ok(texts.some(t => t.startsWith('📱 Procedimiento «nota_remota»: COMPLETADO -- se cumplen todas las comprobaciones de despues.')), texts.join('\n'))
  assert.ok(getRemoteAccessStatus().recentActions.some(a => a.text === `inició el procedimiento «nota_remota» en «${chatId}»`))
  assert.ok(session.eventLog.some(e => e.channel === 'agent:event' && (e.payload as { method?: string; params?: { runId?: string } }).method === 'run/finished' && (e.payload as { params: { runId: string } }).params.runId === runId))

  // Un procedimiento que solo comprueba (sin acciones): ninguna aprobacion.
  const check = await start(phoneA, chatId, 'solo_comprueba')
  assert.equal(check.status, 200, check.body)
  await waitIdle(chatId)
  const latest = (await procedures(phoneA, chatId)).runs[0]
  assert.equal(latest.name, 'solo_comprueba')
  assert.equal(latest.status, 'completado')
})

test('verify que no se cumple desde el telefono: FALLIDO en la lista y en el aviso, aunque la accion se hizo', async () => {
  const chatId = 'chat-falla'
  openChat(chatId)
  assert.equal((await start(phoneA, chatId, 'falla_verify')).status, 200)
  await waitPending(chatId)
  const [pending] = await approvals(phoneA, chatId)
  assert.equal((await answer(phoneA, chatId, pending.id, { approved: true })).status, 200)
  await waitIdle(chatId)
  const run = (await procedures(phoneA, chatId)).runs[0]
  assert.equal(run.status, 'fallido')
  assert.match(run.reason, /una comprobacion de despues no se cumple/)
  assert.equal(fs.existsSync(path.join(workspace, 'falla.txt')), true)
  assert.ok(notices(chatId).some(t => t.startsWith('📱 Procedimiento «falla_verify»: FALLIDO')))
})

test('las demas corridas siguen siendo solo-rechazar: una receta comun o un procedimiento no remoto da 403 al aprobar desde el telefono', async () => {
  const chatId = 'chat-comun'
  const session = openChat(chatId)
  const ctx = buildSessionToolContext(chatId, session)
  for (const name of ['receta_comun', 'local_no_remoto']) {
    const running = toolRegistry.execute(`composed__${name}`, {}, ctx)
    await waitPending(chatId)
    const [pending] = await approvals(phoneD, chatId)
    assert.equal(pending.kind, 'recipe-run', name)
    assert.equal(pending.canApprove, false, name)
    const blocked = await answer(phoneD, chatId, pending.id, { approved: true })
    assert.equal(blocked.status, 403, name)
    assert.equal(blocked.json.error, 'local_presence_required')
    assert.equal((await answer(phoneD, chatId, pending.id, { approved: false })).status, 200, name)
    assert.equal((await running).ok, false, name)
  }
  assert.equal(fs.existsSync(path.join(workspace, 'comun.txt')), false)
  assert.equal(fs.existsSync(path.join(workspace, 'local.txt')), false)
  // Y el no remoto tampoco se puede iniciar desde el telefono.
  assert.equal((await start(phoneD, chatId, 'local_no_remoto')).json.error, 'not_remote')
})

test('idempotencia: el mismo clientRequestId no lo corre dos veces (devuelve la misma ejecucion); otros inputs con el mismo id, 409', async () => {
  const chatId = 'chat-repetido'
  openChat(chatId)
  const id = requestId()
  const first = await start(phoneD, chatId, 'solo_comprueba', {}, id)
  assert.equal(first.status, 200)
  await waitIdle(chatId)
  const again = await start(phoneD, chatId, 'solo_comprueba', {}, id)
  assert.equal(again.status, 200)
  assert.deepEqual(again.json, { runId: first.json.runId, duplicate: true })
  const conflict = await start(phoneD, chatId, 'nota_remota', { texto: 'otro' }, id)
  assert.equal(conflict.status, 409)
  assert.equal(conflict.json.error, 'request_id_conflict')
  assert.equal((await procedures(phoneD, chatId)).runs.length, 1, 'corrio una sola vez')
})

test('rechazos: chat inexistente 404, no conectado 409, inputs que faltan o sobran 400, nombre desconocido 404, cuerpo de mas 413; nada corre', async () => {
  const chatId = 'chat-rechazos'
  openChat(chatId)
  openChat('chat-desconectado', false)
  const cases: Array<[Promise<{ status: number; json: Record<string, unknown> }>, number, string | undefined]> = [
    [start(phoneD, 'chat-que-no-existe', 'solo_comprueba'), 404, 'not_found'],
    [start(phoneD, 'chat-desconectado', 'solo_comprueba'), 409, 'not_connected'],
    [start(phoneD, chatId, 'nota_remota', {}), 400, 'bad_inputs'],
    [start(phoneD, chatId, 'nota_remota', { texto: 'x', otro: 'y' }), 400, 'bad_inputs'],
    [start(phoneD, chatId, 'nota_remota', { texto: 7 }), 400, 'bad_inputs'],
    [start(phoneD, chatId, 'no_existe_e56'), 404, 'not_found'],
    [post(phoneD, runPath(chatId, 'solo_comprueba'), { inputs: {}, clientRequestId: 'corto' }), 400, 'bad_request_id'],
    [post(phoneD, runPath(chatId, 'solo_comprueba'), JSON.stringify({ inputs: { relleno: 'x'.repeat(20_000) }, clientRequestId: requestId() })), 413, 'too_large'],
    [post(phoneD, '/api/v1/chats/chat-rechazos/procedures/Nombre-Invalido/run', { inputs: {}, clientRequestId: requestId() }), 404, 'not_found']
  ]
  for (const [promise, status, error] of cases) {
    const r = await promise
    assert.equal(r.status, status, JSON.stringify(r.json))
    if (error) assert.equal(r.json.error, error)
  }
  assert.equal(getSession(chatId).turnInFlight, false)
  assert.equal((await procedures(phoneD, chatId)).runs.length, 0)
})

test('cancelar con el runId (E5.2) mientras espera la aprobacion: NO INICIADO y nada escrito', async () => {
  const chatId = 'chat-cancelar'
  openChat(chatId)
  fs.rmSync(path.join(workspace, 'nota-remota.txt'), { force: true })
  const started = await start(phoneA, chatId, 'nota_remota', { texto: 'no deberia escribirse' })
  const runId = started.json.runId as string
  await waitPending(chatId)
  const cancelled = await post(phoneA, `/api/v1/chats/${chatId}/cancel`, { runId })
  assert.equal(cancelled.status, 200, cancelled.body)
  await waitIdle(chatId)
  const run = (await procedures(phoneA, chatId)).runs[0]
  assert.equal(run.runId, runId)
  assert.equal(run.status, 'no_iniciado')
  assert.equal(fs.existsSync(path.join(workspace, 'nota-remota.txt')), false)
})

test('frecuencia: iniciar comparte el limite de 20 pedidos de control por minuto por telefono', async () => {
  openChat('chat-frecuencia')
  for (let i = 0; i < 20; i++) assert.equal((await start(phoneE, 'chat-frecuencia', 'no_existe_e56')).status, 404, `pedido ${i + 1}`)
  assert.equal((await start(phoneE, 'chat-frecuencia', 'no_existe_e56')).status, 429)
})

test('revocado: 401 y nada corre. Auditoria: cada pedido con su chat, procedimiento, nombres de inputs y resultado; nunca los valores, el token ni la firma', async () => {
  const chatId = 'chat-revocado'
  openChat(chatId)
  assert.equal(revokeRemoteDevice(phoneC.deviceId), true)
  assert.equal((await start(phoneC, chatId, 'solo_comprueba')).status, 401)
  assert.equal((await request('GET', `/api/v1/chats/${chatId}/procedures`, bearer(phoneC))).status, 401)
  assert.equal(getSession(chatId).turnInFlight, false)

  const log = fs.readFileSync(path.join(configDir(), 'remote-access.log'), 'utf8')
  const entries = log.split('\n').filter(Boolean).map(l => JSON.parse(l) as Record<string, unknown>).filter(e => e.event === 'remote-procedure')
  const results = new Set(entries.map(e => e.result))
  for (const expected of ['started', 'duplicate', 'request_id_conflict', 'not_found', 'not_connected', 'bad_inputs', 'not_remote', 'busy', 'bad_request_id']) assert.ok(results.has(expected), expected)
  assert.ok(entries.some(e => e.procedure === 'nota_remota' && e.inputs === 'texto'), 'los nombres de los inputs, no sus valores')
  for (const secret of ['hola desde el telefono', 'no deberia escribirse', 'X-Amatista', 'Signature', phoneA.token, phoneA.spki]) {
    assert.ok(!log.includes(secret), `la auditoria no tiene: ${secret.slice(0, 20)}`)
  }
})
