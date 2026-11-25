// E5.5 (docs/_arch/evolucion/CONTRACT_E5_ASISTENTE_REMOTO.md §3.3, §3.4, §4): aprobaciones blandas desde el telefono.
// Decisiones del usuario (plan §4, 10 y 11): `run_command` cuenta como dura para el telefono, y rechazar una dura desde
// el telefono se permite. Servidor REAL (remote-server.ts) en 127.0.0.1 con puerto del sistema; el "telefono" fija el
// certificado y firma con su propia clave EC P-256. Las aprobaciones las piden las herramientas REALES
// (toolRegistry.execute con el contexto de la sesion) y un cliente de Codex falso en el borde.
// Prueba del contrato: una aprobacion dura devuelve 403; nunca se activa la confianza.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import https from 'node:https'
import tls from 'node:tls'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { X509Certificate, createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto'
import { ipcMain } from 'electron'
import { ensureChatSession } from '../../src/main/chat-store'
import { buildSessionToolContext, registerAgentIpc } from '../../src/main/ipc-agent'
import { getAppDataRoot } from '../../src/main/app-paths'
import {
  attachPanelToChat, detachPanelFromChat, getSession, requestHardToolApproval, requestPlanApproval, requestRecipeRunApproval,
  requestSessionToolApproval, sessionRegistry, toolRegistry, wireCodex
} from '../../src/main/runtime-state'
import { acknowledgeRemoteAccess } from '../../src/main/remote-devices'
import { projectForRemote } from '../../src/main/remote-observers'
import { REMOTE_PROCEDURE_TOOLS } from '../../src/main/composed-tools'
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
const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'amatista-remote-approvals-'))
const SECRET = 'sk-e55prueba0123456789ABCDEFghij'

registerAgentIpc()
const ipcHandler = (channel: string) => (ipcMain as unknown as { __handlers: Map<string, (...args: unknown[]) => unknown> }).__handlers.get(channel)!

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
interface View { id: string; source: string; kind: string; title: string; detail: string; canApprove: boolean; onlyAtPc?: string }
async function list(phone: Phone, chatId: string): Promise<View[]> {
  const r = await request('GET', `/api/v1/chats/${encodeURIComponent(chatId)}/approvals`, bearer(phone))
  assert.equal(r.status, 200, r.body)
  return (r.json as { approvals: View[] }).approvals
}
function answer(phone: Phone, chatId: string, id: string, body: Record<string, unknown> | string, opts: { unsigned?: boolean } = {}): ReturnType<typeof request> {
  const p = `/api/v1/chats/${encodeURIComponent(chatId)}/approvals/${encodeURIComponent(id)}`
  const raw = typeof body === 'string' ? body : JSON.stringify(body)
  return request('POST', p, opts.unsigned ? bearer(phone) : signed(phone, 'POST', p, raw), raw)
}

/** Un chat conectado SIN panel: los eventos de sesion quedan en su eventLog (asi se ve lo que recibiria la PC). */
function openChat(chatId: string) {
  ensureChatSession({ id: chatId, title: chatId, workspacePath: workspace, workspaceName: 'ws' })
  const session = getSession(chatId)
  session.activeChatId = chatId
  session.activeWorkspace = workspace
  session.sandbox = 'workspace-write'
  session.eventLog = []
  return session
}
const pendingCount = (chatId: string): number => getSession(chatId).pendingToolApprovals.size
const resolvedEvents = (chatId: string) => getSession(chatId).eventLog.filter(e => e.channel === 'agent:toolApprovalResolved').map(e => e.payload as { id: string; approved: boolean; origin: string })
async function waitPending(chatId: string, count = 1): Promise<void> {
  for (let i = 0; i < 200 && pendingCount(chatId) < count; i++) await sleep(5)
  assert.equal(pendingCount(chatId), count, 'la aprobacion quedo pendiente')
}

let phoneA: Phone // con control
let phoneB: Phone // solo lectura
let phoneC: Phone // con control, despues revocado
let phoneD: Phone // con control (el limite es de 20 pedidos de control por minuto por telefono)
let phoneF: Phone // con control, para Codex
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
  phoneF = await pair('Telefono F')
  phoneE = await pair('Telefono E')
  acknowledgeRemoteControlAccess()
  await grantControl(phoneA)
  await grantControl(phoneC)
  await grantControl(phoneD)
  await grantControl(phoneF)
  await grantControl(phoneE)
})
after(async () => {
  await stopRemoteAccess('fin de los tests')
  for (const id of [...sessionRegistry.keys()]) sessionRegistry.delete(id)
  fs.rmSync(workspace, { recursive: true, force: true })
})

test('permisos: solo lectura no ve el detalle ni responde (403); con control pero sin firma 401; nada se resuelve', async () => {
  const chatId = 'chat-permisos'
  openChat(chatId)
  const decision = requestSessionToolApproval(chatId, 'Buscar en la web', 'clima', { remote: 'approve' })
  const id = [...getSession(chatId).pendingToolApprovals.keys()][0]
  const read = await request('GET', `/api/v1/chats/${chatId}/approvals`, bearer(phoneB))
  assert.equal(read.status, 403)
  assert.equal(read.json.error, 'scope_required')
  const readAnswer = await answer(phoneB, chatId, id, { approved: true })
  assert.equal(readAnswer.status, 403)
  const unsigned = await answer(phoneA, chatId, id, { approved: true }, { unsigned: true })
  assert.equal(unsigned.status, 401)
  assert.equal(pendingCount(chatId), 1, 'sigue pendiente')
  assert.equal((await answer(phoneA, chatId, id, { approved: false })).status, 200)
  assert.equal(await decision, false)
})

test('lista blanca con las herramientas reales (prueba del contrato): write_file se aprueba y se escribe; run_command (decision 10) da 403 y sigue pendiente; rechazarlo si se puede y el comando no corre', async () => {
  const chatId = 'chat-herramientas'
  const session = openChat(chatId)
  const ctx = buildSessionToolContext(chatId, session)
  // write_file: aprobable desde el telefono. El contenido lleva un secreto: el detalle llega sin el.
  const writing = toolRegistry.execute('write_file', { path: 'nota.txt', content: `hola desde el telefono\nAPI_KEY=${SECRET}\n` }, ctx)
  await waitPending(chatId)
  let views = await list(phoneA, chatId)
  assert.equal(views.length, 1)
  assert.equal(views[0].canApprove, true)
  assert.equal(views[0].kind, 'session')
  assert.match(views[0].title, /Escribir archivo: nota\.txt/)
  assert.ok(!JSON.stringify(views).includes(SECRET), 'el detalle no trae el secreto')
  assert.ok(views.every(v => !`${v.title}\n${v.detail}`.toLowerCase().includes(workspace.toLowerCase())), 'ni la ruta del workspace')
  // Un `trust` en el pedido se ignora: la confianza de sesion nunca se activa por la red.
  const approved = await answer(phoneA, chatId, views[0].id, { approved: true, trust: true })
  assert.equal(approved.status, 200, approved.body)
  assert.deepEqual(approved.json, { approved: true, duplicate: false })
  const written = await writing
  assert.equal(written.ok, true, written.output)
  assert.equal(fs.readFileSync(path.join(workspace, 'nota.txt'), 'utf8').startsWith('hola desde el telefono'), true)
  assert.equal(session.toolTrustSession, false, 'la confianza de sesion NO se activo')
  const resolved = resolvedEvents(chatId).find(e => e.id === views[0].id)
  assert.equal(resolved?.approved, true, 'la PC recibe que se resolvio')
  assert.equal(resolved?.origin, 'phone')
  assert.ok(getRemoteAccessStatus().recentActions.some(a => a.text === `aprobó «Escribir archivo: nota.txt» en «${chatId}»`))

  // run_command: blanda en la PC, pero para el telefono solo se rechaza.
  const marker = path.join(workspace, 'corrio.txt')
  const running = toolRegistry.execute('run_command', { command: `node -e "require('fs').writeFileSync('corrio.txt','x')"` }, ctx)
  await waitPending(chatId)
  views = await list(phoneA, chatId)
  assert.equal(views[0].canApprove, false)
  assert.match(views[0].onlyAtPc ?? '', /solo en la PC/)
  const blocked = await answer(phoneA, chatId, views[0].id, { approved: true })
  assert.equal(blocked.status, 403)
  assert.equal(blocked.json.error, 'local_presence_required')
  assert.equal(pendingCount(chatId), 1, 'sigue pendiente: la decide la PC')
  const rejected = await answer(phoneA, chatId, views[0].id, { approved: false })
  assert.equal(rejected.status, 200)
  const ran = await running
  assert.equal(ran.ok, false)
  assert.equal(fs.existsSync(marker), false, 'el comando no corrio')
})

test('duras y recetas: aprobar da 403 local_presence_required y siguen pendientes; rechazarlas desde el telefono (decision 11) las rechaza', async () => {
  const chatId = 'chat-duras'
  const session = openChat(chatId)
  const hard = requestHardToolApproval(chatId, 'Cerrar Bloc de notas', 'close_app: notepad.exe')
  const recipe = requestRecipeRunApproval(chatId, 'Correr la receta «ordenar»', '3 pasos')
  // Una dura no se vuelve aprobable aunque el que la pide lo diga (no hay forma de pedirlo: solo 'session').
  const sneaky = requestSessionToolApproval(chatId, 'Comando', 'rm -rf x') // sin marca: solo rechazar
  await waitPending(chatId, 3)
  const views = await list(phoneA, chatId)
  assert.deepEqual(views.map(v => [v.kind, v.canApprove]), [['hard', false], ['recipe-run', false], ['session', false]])
  for (const view of views) {
    const r = await answer(phoneA, chatId, view.id, { approved: true, trust: true })
    assert.equal(r.status, 403, view.kind)
    assert.equal(r.json.error, 'local_presence_required')
  }
  assert.equal(pendingCount(chatId), 3, 'ninguna se resolvio')
  for (const view of views) assert.equal((await answer(phoneA, chatId, view.id, { approved: false })).status, 200, view.kind)
  assert.deepEqual(await Promise.all([hard, recipe, sneaky]), [false, false, false])
  assert.equal(session.toolTrustSession, false)
})

test('repetidos: el mismo pedido otra vez devuelve lo que paso (duplicate); otra decision o una que resolvio la PC, 409 already_resolved; id o chat desconocido, 404', async () => {
  const chatId = 'chat-repetidos'
  openChat(chatId)
  const first = requestSessionToolApproval(chatId, 'Buscar en la web', 'uno', { remote: 'approve' })
  const [id1] = [...getSession(chatId).pendingToolApprovals.keys()]
  assert.equal((await answer(phoneD, chatId, id1, { approved: true })).status, 200)
  assert.equal(await first, true)
  const again = await answer(phoneD, chatId, id1, { approved: true })
  assert.equal(again.status, 200)
  assert.deepEqual(again.json, { approved: true, duplicate: true })
  const other = await answer(phoneD, chatId, id1, { approved: false })
  assert.equal(other.status, 409)
  assert.deepEqual(other.json, { error: 'already_resolved', resolved: { decision: 'aprobada', origin: 'phone' } })
  // La resolvio la PC (el dialogo de siempre).
  attachPanelToChat('panel-repetidos', chatId)
  const second = requestSessionToolApproval(chatId, 'Buscar en la web', 'dos', { remote: 'approve' })
  const [id2] = [...getSession(chatId).pendingToolApprovals.keys()]
  ipcHandler('agent:toolApproval:respond')(undefined, { panelId: 'panel-repetidos', id: id2, approved: false })
  assert.equal(await second, false)
  const late = await answer(phoneD, chatId, id2, { approved: true })
  assert.equal(late.status, 409)
  assert.deepEqual(late.json, { error: 'already_resolved', resolved: { decision: 'rechazada', origin: 'pc' } })
  detachPanelFromChat('panel-repetidos')
  assert.equal((await answer(phoneD, chatId, 'no-existe-1234', { approved: false })).status, 404)
  assert.equal((await answer(phoneD, 'chat-que-no-existe', 'x1', { approved: false })).status, 404)
  assert.equal((await request('GET', '/api/v1/chats/chat-que-no-existe/approvals', bearer(phoneD))).status, 404)
  // Cuerpo mal armado.
  const third = requestSessionToolApproval(chatId, 'Buscar en la web', 'tres', { remote: 'approve' })
  const [id3] = [...getSession(chatId).pendingToolApprovals.keys()]
  assert.equal((await answer(phoneD, chatId, id3, { approved: 'si' })).status, 400)
  assert.equal((await answer(phoneD, chatId, id3, '{roto')).status, 400)
  assert.equal((await answer(phoneD, chatId, id3, JSON.stringify({ approved: false, relleno: 'x'.repeat(600) }))).status, 413)
  assert.equal(pendingCount(chatId), 1)
  assert.equal((await answer(phoneD, chatId, id3, { approved: false })).status, 200)
  assert.equal(await third, false)
})

test('Codex: un cambio de archivos se aprueba con "accept" (nunca acceptForSession); un comando da 403 y se puede rechazar con "decline"', async () => {
  const chatId = 'chat-codex'
  const session = openChat(chatId)
  const answers: Array<[unknown, unknown]> = []
  class FakeCodex extends EventEmitter { respondToServerRequest(id: unknown, result: unknown): void { answers.push([id, result]) } stop(): void {} }
  const client = new FakeCodex()
  session.codexClient = client as unknown as typeof session.codexClient
  wireCodex(chatId, client as unknown as Parameters<typeof wireCodex>[1])
  client.emit('serverRequest', { id: 21, method: 'item/fileChange/requestApproval', params: { reason: `cambiar ${path.join(workspace, 'src', 'a.ts')}` } })
  client.emit('serverRequest', { id: 22, method: 'item/commandExecution/requestApproval', params: { command: `curl -H "Authorization: Bearer ${'Z'.repeat(30)}" x` } })
  const views = await list(phoneF, chatId)
  assert.deepEqual(views.map(v => [v.id, v.source, v.canApprove]), [['21', 'codex', true], ['22', 'codex', false]])
  assert.match(views[0].detail, /cambiar src[\\/]+a\.ts/)
  assert.ok(!views[1].detail.includes('Z'.repeat(30)), 'el Bearer del comando no sale')
  assert.equal((await answer(phoneF, chatId, '22', { approved: true })).status, 403)
  assert.equal((await answer(phoneF, chatId, '21', { approved: true, trust: true })).status, 200)
  assert.equal((await answer(phoneF, chatId, '22', { approved: false })).status, 200)
  assert.deepEqual(answers, [[21, { decision: 'accept' }], [22, { decision: 'decline' }]])
  assert.equal(session.pendingServerRequests.size, 0)
  assert.ok(session.eventLog.some(e => e.channel === 'agent:serverRequestResolved' && (e.payload as { origin?: string }).origin === 'phone'))
  // La PC ya no puede responder lo que respondio el telefono (no se manda dos veces a Codex).
  attachPanelToChat('panel-codex', chatId)
  assert.deepEqual(await ipcHandler('agent:reply')(undefined, { panelId: 'panel-codex', requestId: 21, result: { decision: 'decline' } }), { success: false })
  assert.equal(answers.length, 2)
  detachPanelFromChat('panel-codex')
})

test('stream: que una aprobacion se resolvio llega al telefono sin id ni decision', () => {
  assert.deepEqual(projectForRemote('agent:toolApprovalResolved', { id: 'x', approved: true, origin: 'phone', panelId: 'p' }), { resolved: true })
  assert.deepEqual(projectForRemote('agent:serverRequestResolved', { requestId: '7', origin: 'pc' }), { resolved: true })
})

test('frecuencia: responder comparte el limite de 20 pedidos de control por minuto por telefono', async () => {
  openChat('chat-frecuencia')
  for (let i = 0; i < 20; i++) assert.equal((await answer(phoneE, 'chat-frecuencia', `nada-${i}`, { approved: false })).status, 404, `pedido ${i + 1}`)
  const limited = await answer(phoneE, 'chat-frecuencia', 'nada-x', { approved: false })
  assert.equal(limited.status, 429)
})

test('revocado: 401 y nada se resuelve. Auditoria: cada respuesta con su chat, id, tipo y resultado; nunca el detalle, el token ni la firma', async () => {
  const chatId = 'chat-revocado'
  openChat(chatId)
  const pending = requestSessionToolApproval(chatId, 'Buscar en la web', `detalle con ${SECRET}`, { remote: 'approve' })
  const [id] = [...getSession(chatId).pendingToolApprovals.keys()]
  assert.equal(revokeRemoteDevice(phoneC.deviceId), true)
  assert.equal((await answer(phoneC, chatId, id, { approved: true })).status, 401)
  assert.equal(pendingCount(chatId), 1)
  assert.equal((await answer(phoneA, chatId, id, { approved: false })).status, 200)
  assert.equal(await pending, false)

  const log = fs.readFileSync(path.join(configDir(), 'remote-access.log'), 'utf8')
  const entries = log.split('\n').filter(Boolean).map(l => JSON.parse(l) as Record<string, unknown>).filter(e => e.event === 'remote-approval')
  const results = new Set(entries.map(e => e.result))
  for (const expected of ['approved', 'rejected', 'local_presence_required', 'duplicate', 'already_resolved', 'not_found', 'bad_request']) assert.ok(results.has(expected), expected)
  assert.ok(entries.filter(e => e.result === 'local_presence_required').every(e => typeof e.kind === 'string'))
  assert.ok(entries.some(e => e.trustIgnored === true))
  for (const secret of [SECRET, 'hola desde el telefono', 'X-Amatista', 'Signature', phoneA.token, phoneA.spki]) {
    assert.ok(!log.includes(secret), `la auditoria no tiene: ${secret.slice(0, 20)}`)
  }
})

test('E3.2: el plan de parallel_ask se aprueba desde el telefono tal como se muestra (sin elegir modelos)', async () => {
  const chatId = 'chat-plan-remoto'
  openChat(chatId)
  const view = { planId: 'plan-remoto', nodes: [], modelOptions: [] }
  const pending = requestPlanApproval(chatId, 'Repartir 1 sub-tarea(s) en paralelo', `detalle con ${SECRET}`, view)
  const [id] = [...getSession(chatId).pendingToolApprovals.keys()]
  const [shown] = await list(phoneF, chatId)
  assert.deepEqual([shown.kind, shown.canApprove, shown.onlyAtPc], ['plan', true, undefined])
  assert.ok(!shown.detail.includes(SECRET), 'el detalle llega limpio')
  assert.equal((await answer(phoneF, chatId, id, { approved: true, trust: true })).status, 200)
  assert.deepEqual(await pending, { approved: true, planTargets: null }, 'con los modelos que se mostraron')
  assert.equal(getSession(chatId).toolTrustSession, false, 'ni el telefono ni nadie activa "confiar" con un plan')
})

test('la lista blanca es exactamente esta: ninguna otra herramienta se marca como aprobable desde el telefono', () => {
  // Sin comentarios: solo cuenta el codigo. Cada tramo va de un `case` o de una funcion al siguiente.
  const source = fs.readFileSync(path.join(process.cwd(), 'src', 'main', 'tool-registry.ts'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '')
  const marked = new Set<string>()
  const starts = [...source.matchAll(/case '([a-z_]+)': \{|(?:private |export )?(?:async )?function (\w+)\(|private (?:async )?(\w+)\(/g)]
  starts.forEach((match, i) => {
    const end = i + 1 < starts.length ? starts[i + 1].index! : source.length
    const label = match[1] ?? `funcion ${match[2] ?? match[3]}`
    if (/REMOTE_APPROVABLE\b(?!:)/.test(source.slice(match.index!, end))) marked.add(label)
  })
  assert.deepEqual([...marked].sort(), [
    'apply_patch', 'exit_plan_mode', 'funcion executeRecipeRun', 'generate_image', 'revert_file', 'send_to_window', 'web_fetch', 'web_search', 'write_file'
  ])
  // E3.2: parallel_ask (repartir trabajo, en la lista desde E5.5) ya no pasa por ctx.confirm: se aprueba el PLAN
  // (requestPlanApproval, siempre aprobable desde el telefono tal como se muestra; ver la prueba siguiente).
  assert.ok(source.includes('const decision = await ctx.approveParallelPlan(draft.planId)'))
  // E5.6 (decision 3): la unica marca fuera de una herramienta es la corrida de un procedimiento REMOTO cuyo plan solo
  // edita archivos -- con esa condicion exacta, y esa lista exacta.
  assert.ok(source.includes("procedure?.remote === true && plan.every(call => REMOTE_PROCEDURE_TOOLS.has(call.tool))"))
  assert.deepEqual([...REMOTE_PROCEDURE_TOOLS].sort(), ['apply_patch', 'revert_file', 'write_file'])
})
