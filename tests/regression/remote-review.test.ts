// E5.4 (docs/_arch/evolucion/CONTRACT_E5_ASISTENTE_REMOTO.md §3.3, §4): revisar desde el telefono los cambios, las
// comprobaciones y los resultados de una tarea, y aceptarla. Servidor REAL (remote-server.ts) en 127.0.0.1 con puerto
// del sistema; el "telefono" fija el certificado y firma con su propia clave EC P-256 (la cadena firmada se arma ACA).
// Las ejecuciones y las comprobaciones son REALES: run-store y check-runner, con un comando de verdad que imprime rutas
// y secretos.
// Prueba del contrato: sin rutas locales ni contenido sensible en las respuestas.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import https from 'node:https'
import tls from 'node:tls'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { X509Certificate, createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto'
import { ensureChatSession } from '../../src/main/chat-store'
import { getAppDataRoot } from '../../src/main/app-paths'
import { runCheck } from '../../src/main/check-runner'
import { appendRunEvent, beginRun, endRun, listRunEvents, setRunUsage } from '../../src/main/run-store'
import { createTask, deleteTask, getTask, getTaskDetail } from '../../src/main/task-store'
import { acknowledgeRemoteAccess } from '../../src/main/remote-devices'
import { findLocalPaths, sanitizeRemotePath, sanitizeRemoteText, scrubDeep } from '../../src/main/remote-sanitize'
import {
  acknowledgeRemoteControlAccess, confirmRemoteControl, confirmRemotePairing, getRemoteAccessStatus, revokeRemoteDevice, startRemoteAccess,
  startRemotePairing, stopRemoteAccess
} from '../../src/main/remote-server'
import type { EngineIdentity, StoredTask, TaskContract } from '../../src/shared/types'

const HOST = '127.0.0.1'
let port = 0
let pin = ''
let pinnedPem = ''
const spkiOf = (raw: Buffer): string => createHash('sha256').update(new X509Certificate(raw).publicKey.export({ type: 'spki', format: 'der' })).digest('base64url')
const sha256hex = (s: string): string => createHash('sha256').update(Buffer.from(s, 'utf8')).digest('hex')
const configDir = (): string => path.join(getAppDataRoot(), 'config')
/** Carpeta de trabajo real (TEMP del runner, en D:). */
const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'amatista-remote-review-'))
const home = os.homedir()
const user = os.userInfo().username

// Secretos sembrados: ninguno puede salir de la PC.
const SECRET_TOKEN = 'tok3n-0123456789abcdef'
const SECRET_KEY = 'sk-prueba0123456789ABCDEFghij'
const SECRET_PASSWORD = 'hunter2-muy-secreta'
const SECRET_BEARER = `abcdefghijklmnopqrstuvwxyz${'0'.repeat(10)}`
const SECRETS = [SECRET_TOKEN, SECRET_KEY, SECRET_PASSWORD, SECRET_BEARER]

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
function accept(phone: Phone, taskId: string, body: Record<string, unknown> | string, opts: { unsigned?: boolean } = {}): ReturnType<typeof request> {
  const p = `/api/v1/tasks/${taskId}/accept`
  const raw = typeof body === 'string' ? body : JSON.stringify(body)
  return request('POST', p, opts.unsigned ? bearer(phone) : signed(phone, 'POST', p, raw), raw)
}
async function view(phone: Phone, taskId: string): Promise<{ lastChangeAt: string | null; state: string; body: Record<string, unknown> }> {
  const r = await request('GET', `/api/v1/tasks/${taskId}`, bearer(phone))
  assert.equal(r.status, 200, r.body)
  return { lastChangeAt: r.json.lastChangeAt as string | null, state: (r.json.evidence as { state: string }).state, body: r.json }
}

// ---- tareas, ejecuciones y comprobaciones reales ----
const engine = (): EngineIdentity => ({
  providerId: 'api', providerType: 'anthropic', modelId: 'api-m', modelString: 'modelo-api', runtime: 'anthropic-api', sandbox: 'workspace-write',
  planMode: { active: false, enforced: false }, authMode: 'api-key'
})
const NODE = `"${process.execPath}"`
function script(name: string, body: string): string {
  fs.writeFileSync(path.join(workspace, name), body)
  return name
}
function contract(command: string, extra: Partial<TaskContract> = {}): TaskContract {
  return {
    objective: 'Que el login funcione',
    constraints: [],
    authorizedResources: { workspaces: [workspace] },
    acceptance: [{ id: 'c1', text: 'Las pruebas pasan', required: true, check: { kind: 'command', command, cwd: 'workspace', timeoutMs: 30_000, expectExitCode: 0 } }],
    evidenceRequired: ['checks'],
    ...extra
  }
}
/** Una ejecucion terminada de la tarea que cambio un archivo (asi la tarea pasa a "implementada"). */
function changingRun(chatId: string, taskId: string, file = 'src/app.ts'): string {
  const handle = beginRun(chatId, engine(), taskId)
  appendRunEvent(handle, 'file_change', { tool: 'write_file', paths: [path.join(workspace, file)], added: 1, removed: 0 })
  endRun(handle, 'terminado')
  return handle.runId
}

/** Todos los textos de una respuesta (valores, no claves). */
function strings(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value)
  else if (Array.isArray(value)) value.forEach(v => strings(v, out))
  else if (value && typeof value === 'object') Object.values(value).forEach(v => strings(v, out))
  return out
}
/** Comprobacion INDEPENDIENTE del modulo: ninguna ruta absoluta ni secreto en ningun texto de la respuesta. */
function assertClean(label: string, json: unknown, raw: string): void {
  for (const s of strings(json)) {
    assert.ok(!/(?<![A-Za-z])[A-Za-z]:[\\/]/.test(s), `${label}: ruta de Windows en ${JSON.stringify(s).slice(0, 160)}`)
    assert.ok(!s.includes('\\\\'), `${label}: ruta UNC en ${JSON.stringify(s).slice(0, 160)}`)
    assert.ok(!/(?<![\w.])\/(?:home|Users|root|tmp)\//.test(s), `${label}: ruta POSIX en ${JSON.stringify(s).slice(0, 160)}`)
    assert.ok(!s.toLowerCase().includes(workspace.toLowerCase()), `${label}: el workspace`)
    assert.ok(!s.toLowerCase().includes(home.toLowerCase()), `${label}: la carpeta del usuario`)
    if (user.length >= 3) assert.ok(!new RegExp(`[\\\\/]${user.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9])`, 'i').test(s), `${label}: el usuario como carpeta en ${JSON.stringify(s).slice(0, 160)}`)
    assert.ok(!s.includes(process.execPath), `${label}: la ruta de node`)
  }
  for (const secret of SECRETS) assert.ok(!raw.includes(secret), `${label}: el secreto ${secret.slice(0, 6)}…`)
  assert.ok(!raw.includes('authorizedResources'), `${label}: los recursos autorizados`)
}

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
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true })
  fs.writeFileSync(path.join(workspace, 'src', 'app.ts'), 'export const ok = true\n')
})
after(async () => {
  await stopRemoteAccess('fin de los tests')
  fs.rmSync(workspace, { recursive: true, force: true })
})

test('revisar (prueba del contrato): cambios, comprobaciones y resultados llegan, sin rutas locales ni secretos', async () => {
  const chatId = 'chat-revision'
  ensureChatSession({ id: chatId, title: 'Revisión', workspacePath: workspace, workspaceName: 'ws' })
  const failing = script('falla.js', [
    "const path = require('path'), os = require('os')",
    "console.log('Probando ' + path.join(process.cwd(), 'src', 'app.ts'))",
    "console.error('Error: el login fallo\\n    at login (' + path.join(process.cwd(), 'src', 'app.ts') + ':12:3)')",
    "console.error('    at ' + path.join(os.homedir(), 'AppData', 'Roaming', 'npm', 'node_modules', 'x', 'index.js') + ':5:9')",
    `console.error('config: password=${SECRET_PASSWORD} OPENAI_API_KEY=${SECRET_KEY}')`,
    "console.error('cache en ' + os.homedir())",
    'process.exit(1)'
  ].join('\n'))
  const task = createTask({
    title: 'Arreglar el login',
    contract: contract(`${NODE} ${failing} --token=${SECRET_TOKEN}`, {
      objective: `Arreglar ${path.join(workspace, 'src', 'app.ts')} sin tocar ${home}`,
      constraints: [`No leer ${path.join(home, '.ssh', 'id_rsa')}`],
      acceptance: [
        { id: 'c1', text: 'Las pruebas pasan', required: true, check: { kind: 'command', command: `${NODE} ${failing} --token=${SECRET_TOKEN}`, cwd: 'workspace', timeoutMs: 30_000, expectExitCode: 0 } },
        { id: 'c2', text: 'Sin errores de tipos', required: false, check: { kind: 'diagnostics', paths: ['src/app.ts'], maxErrors: 0 } },
        { id: 'c3', text: 'Se ve bien', required: false, check: { kind: 'manual', instructions: `Abrir ${path.join(workspace, 'index.html')} y mirar el formulario` } }
      ]
    })
  })

  // Ejecucion 1: cambios por herramienta (dentro y fuera del workspace), medicion del workspace, un error, una nota y consumo.
  const run1 = beginRun(chatId, engine(), task.id)
  setRunUsage(chatId, { inputTokens: 1200, outputTokens: 300, costSource: 'unknown', tokenSource: 'reported', sources: ['prueba'] })
  appendRunEvent(run1, 'file_change', { tool: 'write_file', paths: [path.join(workspace, 'src', 'app.ts')], added: 3, removed: 1 })
  // Dos archivos de afuera con el mismo nombre: en el telefono quedan iguales y se muestran una vez.
  appendRunEvent(run1, 'file_change', { tool: 'codex', paths: [path.join(home, 'notas-privadas.txt'), home, path.join(os.tmpdir(), 'otra-carpeta', 'notas-privadas.txt')] })
  appendRunEvent(run1, 'workspace_change', { measured: true, changed: true, paths: ['src/app.ts', 'README.md'], headMoved: true, commitPaths: ['src/login.ts'], partial: false, ambiguous: false })
  appendRunEvent(run1, 'error', { message: `ENOENT: no such file, open '${path.join(home, '.config', 'x.json')}' token=${SECRET_TOKEN}` })
  appendRunEvent(run1, 'human_note', { kind: 'plan-aprobado', text: `1. Editar ${path.join(workspace, 'src', 'app.ts')}\n2. Probar con API_KEY=${SECRET_KEY}` })
  endRun(run1, 'terminado')
  // Ejecucion 2: fallo clasificado con un extracto que trae un token y una ruta.
  const run2 = beginRun(chatId, engine(), task.id)
  endRun(run2, 'fallido', 'fallo', { kind: 'auth', provider: 'anthropic', httpStatus: 401, excerpt: `401 Unauthorized: Bearer ${SECRET_BEARER} leyendo ${path.join(home, 'AppData', 'Roaming', 'amatista', 'config.json')}` })
  // Comprobaciones reales: el comando falla e imprime rutas y secretos; la manual la marca el humano con una nota.
  const failed = await runCheck(task.id, 'c1')
  assert.equal(failed.status, 'failed')
  await runCheck(task.id, 'c3', { manual: { passed: true, note: `Lo mire en ${path.join(workspace, 'index.html')} y en ${home}` } })
  // Lo guardado en la PC SI tiene las rutas (la PC las muestra): la limpieza es solo hacia el telefono.
  assert.ok(getTaskDetail(task.id)!.checks.some(c => (c.outputExcerpt ?? '').includes(workspace)), 'la PC guarda la salida con sus rutas')
  // Encontrado en E5.4: en la tarjeta de la PC el mismo archivo aparecia dos veces (la herramienta lo informa con la
  // ruta absoluta y la medicion de Git con la relativa). Ahora una sola, relativa; la de afuera del workspace, entera.
  const pcPaths = getTaskDetail(task.id)!.runs[0].changedPaths
  assert.deepEqual(pcPaths.filter(p => p === 'src/app.ts'), ['src/app.ts'], pcPaths.join(', '))
  assert.ok(!pcPaths.some(p => p.toLowerCase().startsWith(workspace.toLowerCase())), `ninguna ruta absoluta del workspace: ${pcPaths.join(', ')}`)
  assert.equal(pcPaths.length, 5, pcPaths.join(', '))
  assert.ok(pcPaths.includes(path.join(home, 'notas-privadas.txt')), 'en la PC, la ruta de afuera se ve entera')

  const detail = await request('GET', `/api/v1/tasks/${task.id}`, bearer(phoneB))
  assert.equal(detail.status, 200, detail.body)
  assertClean('detalle', detail.json, detail.body)
  const list = await request('GET', '/api/v1/tasks', bearer(phoneB))
  assertClean('lista', list.json, list.body)

  type Run = { id: string; lifecycle: string; changedFiles: number; changedPaths: string[]; workspaceChange: { headMoved: boolean; commitPaths: string[] } | null
    usage: { inputTokens?: number; outputTokens?: number; tokenSource: string } | null; errors: number; errorMessages: string[]; errorKind?: string
    error?: { kind: string; httpStatus?: number; excerpt: string }; notes: Array<{ kind: string; text: string }>; chatTitle: string; engine: { sandbox: string } }
  const body = detail.json as {
    task: { objective: string; constraints: string[]; workspaceNames: string[]; acceptance: Array<{ id: string; procedure: Record<string, unknown> | null }> }
    runs: Run[]; checks: Array<{ criterionId: string; status: string; exitCode?: number; output?: string; runId?: string }>
  }
  // Pedido: lo del workspace relativo; la carpeta del usuario, marcada. Del workspace solo el nombre.
  assert.equal(body.task.objective, `Arreglar src${path.sep}app.ts sin tocar [ruta local]`)
  assert.equal(body.task.constraints[0], 'No leer [ruta local]/id_rsa')
  assert.deepEqual(body.task.workspaceNames, [path.basename(workspace)])
  const procedure = Object.fromEntries(body.task.acceptance.map(c => [c.id, c.procedure]))
  assert.match(String(procedure.c1!.command), /^"\[ruta local\]\/node(\.exe)?" falla\.js --token=\[secreto omitido\]$/)
  assert.equal(procedure.c1!.expectExitCode, 0)
  assert.equal(procedure.c1!.timeoutSeconds, 30)
  assert.deepEqual(procedure.c2, { kind: 'diagnostics', paths: ['src/app.ts'], maxErrors: 0 })
  assert.deepEqual(procedure.c3, { kind: 'manual', instructions: 'Abrir index.html y mirar el formulario' })

  // Cambios: los archivos, relativos; lo de afuera del workspace, solo con su nombre (la carpeta del usuario, ni eso).
  const [r1, r2] = body.runs
  assert.equal(r1.lifecycle, 'terminado')
  assert.deepEqual([...r1.changedPaths].sort(), ['README.md', '[fuera del workspace]', '[fuera del workspace] notas-privadas.txt', 'src/app.ts'].sort())
  assert.equal(r1.changedFiles, 4)
  assert.deepEqual(r1.workspaceChange?.commitPaths, ['src/login.ts'])
  assert.equal(r1.workspaceChange?.headMoved, true)
  // Resultados: consumo, errores, notas, ciclo y error clasificado.
  assert.equal(r1.usage?.inputTokens, 1200)
  assert.equal(r1.usage?.outputTokens, 300)
  assert.equal(r1.errors, 1)
  assert.equal(r1.errorMessages[0], "ENOENT: no such file, open '[ruta local]/x.json' token=[secreto omitido]")
  assert.equal(r1.notes[0].kind, 'plan-aprobado')
  assert.equal(r1.notes[0].text, `1. Editar src${path.sep}app.ts\n2. Probar con API_KEY=[secreto omitido]`)
  assert.equal(r1.chatTitle, 'Revisión')
  assert.equal(r1.engine.sandbox, 'workspace-write')
  assert.equal(r2.lifecycle, 'fallido')
  assert.equal(r2.errorKind, 'auth')
  assert.deepEqual(r2.error, { kind: 'auth', httpStatus: 401, excerpt: '401 Unauthorized: Bearer [secreto omitido] leyendo [ruta local]/config.json' })
  // Comprobaciones: el resultado, el codigo y la salida, con el stack relativo al workspace.
  const c1 = body.checks.find(c => c.criterionId === 'c1')!
  assert.equal(c1.status, 'failed')
  assert.equal(c1.exitCode, 1)
  assert.equal(c1.runId, run2.runId)
  assert.ok(c1.output!.includes(`at login (src${path.sep}app.ts:12:3)`), c1.output)
  assert.ok(c1.output!.includes('at [ruta local]/index.js:5:9'), c1.output)
  assert.ok(c1.output!.includes(`Probando src${path.sep}app.ts`), c1.output)
  assert.ok(c1.output!.includes('password=[secreto omitido]') && c1.output!.includes('OPENAI_API_KEY=[secreto omitido]'), c1.output)
  assert.ok(c1.output!.includes('cache en [ruta local]'), c1.output)
  const c3 = body.checks.find(c => c.criterionId === 'c3')!
  assert.equal(c3.status, 'passed')
  assert.equal(c3.output, 'Marcada por el humano.\nLo mire en index.html y en [ruta local]')
})

test('aceptar: sin control 403, sin firma 401; con control acepta lo que reviso; repetir no escribe otra; un cambio posterior da 409', async () => {
  const chatId = 'chat-aceptar'
  ensureChatSession({ id: chatId, title: 'Aceptar', workspacePath: workspace, workspaceName: 'ws' })
  const ok = script('pasa.js', "console.log('todo bien')")
  const task = createTask({ title: 'Tarea comprobada', contract: contract(`${NODE} ${ok}`) })
  changingRun(chatId, task.id)
  assert.equal((await runCheck(task.id, 'c1')).status, 'passed')
  const seen = await view(phoneA, task.id)
  assert.equal(seen.state, 'comprobado')
  assert.ok(seen.lastChangeAt)

  const readOnly = await accept(phoneB, task.id, { lastChangeAt: seen.lastChangeAt, evidenceState: seen.state })
  assert.equal(readOnly.status, 403)
  assert.equal(readOnly.json.error, 'scope_required')
  const unsigned = await accept(phoneA, task.id, { lastChangeAt: seen.lastChangeAt, evidenceState: seen.state }, { unsigned: true })
  assert.equal(unsigned.status, 401)
  assert.equal(unsigned.json.error, 'missing_signature')
  // Otra version del trabajo u otro estado: 409, con lo que hay ahora para volver a cargar.
  const otherVersion = await accept(phoneA, task.id, { lastChangeAt: '2000-01-01T00:00:00.000Z', evidenceState: seen.state })
  assert.equal(otherVersion.status, 409)
  assert.equal(otherVersion.json.error, 'task_changed')
  assert.deepEqual(otherVersion.json.current, { lastChangeAt: seen.lastChangeAt, evidenceState: 'comprobado' })
  const otherState = await accept(phoneA, task.id, { lastChangeAt: seen.lastChangeAt, evidenceState: 'implementado' })
  assert.equal(otherState.status, 409)
  assert.equal(otherState.json.error, 'task_changed')
  assert.equal(getTask(task.id)!.acceptedAt, undefined, 'nada se acepto')

  const done = await accept(phoneA, task.id, { lastChangeAt: seen.lastChangeAt, evidenceState: seen.state })
  assert.equal(done.status, 200, done.body)
  assert.equal(done.json.accepted, true)
  assert.equal(done.json.duplicate, false)
  assert.equal(done.json.acceptedSource, 'phone')
  assert.equal(done.json.evidenceState, 'aceptado')
  const stored = getTask(task.id)!
  assert.equal(stored.acceptedSource, 'phone')
  assert.equal(stored.evidenceState, 'aceptado')
  const notes = () => getTaskDetail(task.id)!.runs.flatMap(r => listRunEvents(r.id)).filter(e => e.kind === 'human_note' && e.payload.kind === 'tarea-aceptada')
  assert.equal(notes().length, 1)
  assert.equal(notes()[0].payload.text, 'Aceptada desde el telefono «Telefono A»')
  assert.ok(getRemoteAccessStatus().recentActions.some(a => a.deviceName === 'Telefono A' && a.text === 'aceptó la tarea «Tarea comprobada»'))

  // La respuesta se perdio y el telefono repite el MISMO pedido: devuelve la aceptacion que hay, sin escribir otra.
  const again = await accept(phoneA, task.id, { lastChangeAt: seen.lastChangeAt, evidenceState: seen.state })
  assert.equal(again.status, 200, again.body)
  assert.equal(again.json.duplicate, true)
  assert.equal(again.json.acceptedAt, stored.acceptedAt)
  assert.equal(notes().length, 1, 'una sola nota de aceptacion')
  assert.equal(getTask(task.id)!.acceptedAt, stored.acceptedAt)

  // Despues de aceptarla, el trabajo cambia: la aceptacion vieja ya no vale y aceptar lo que se reviso antes da 409.
  await new Promise(r => setTimeout(r, 5))
  changingRun(chatId, task.id, 'src/otro.ts')
  const after = await view(phoneA, task.id)
  assert.notEqual(after.state, 'aceptado')
  assert.equal((after.body.evidence as { acceptanceStale: boolean }).acceptanceStale, true)
  const stale = await accept(phoneA, task.id, { lastChangeAt: seen.lastChangeAt, evidenceState: 'comprobado' })
  assert.equal(stale.status, 409)
  assert.equal(stale.json.error, 'task_changed')
  assert.equal(notes().length, 1)

  // Pedido mal armado, JSON roto, cuerpo de mas, tarea que no existe o borrada.
  assert.equal((await accept(phoneA, task.id, { lastChangeAt: 5, evidenceState: 'comprobado' })).status, 400)
  assert.equal((await accept(phoneA, task.id, { lastChangeAt: after.lastChangeAt })).status, 400)
  assert.equal((await accept(phoneA, task.id, '{roto')).status, 400)
  assert.equal((await accept(phoneA, task.id, JSON.stringify({ lastChangeAt: after.lastChangeAt, evidenceState: after.state, relleno: 'x'.repeat(2000) }))).status, 413)
  assert.equal((await accept(phoneA, 'task_no-existe', { lastChangeAt: null, evidenceState: 'propuesto' })).status, 404)
  deleteTask(task.id)
  assert.equal((await accept(phoneA, task.id, { lastChangeAt: after.lastChangeAt, evidenceState: after.state })).status, 404)
  // Lista blanca: GET a la ruta de aceptar, o algo despues de /accept, 404 aunque el token sea valido.
  assert.equal((await request('GET', `/api/v1/tasks/${task.id}/accept`, bearer(phoneA))).status, 404)
  assert.equal((await request('POST', `/api/v1/tasks/${task.id}/accept/otra`, bearer(phoneA), '{}')).status, 404)
})

test('aceptar una tarea sin comprobar: sin confirmIncomplete 409 confirmation_required; con la confirmacion se acepta (como en la PC)', async () => {
  const chatId = 'chat-incompleta'
  ensureChatSession({ id: chatId, title: 'Incompleta', workspacePath: workspace, workspaceName: 'ws' })
  const fails = script('no-pasa.js', 'process.exit(2)')
  const task = createTask({ title: 'Tarea con una comprobacion que falla', contract: contract(`${NODE} ${fails}`) })
  changingRun(chatId, task.id)
  assert.equal((await runCheck(task.id, 'c1')).status, 'failed')
  const seen = await view(phoneD, task.id)
  assert.equal(seen.state, 'pendiente_de_comprobar')
  const ask = await accept(phoneD, task.id, { lastChangeAt: seen.lastChangeAt, evidenceState: seen.state })
  assert.equal(ask.status, 409)
  assert.equal(ask.json.error, 'confirmation_required')
  assert.equal(getTask(task.id)!.acceptedAt, undefined)
  const notTrue = await accept(phoneD, task.id, { lastChangeAt: seen.lastChangeAt, evidenceState: seen.state, confirmIncomplete: 'true' })
  assert.equal(notTrue.status, 409, 'solo true confirma')
  const done = await accept(phoneD, task.id, { lastChangeAt: seen.lastChangeAt, evidenceState: seen.state, confirmIncomplete: true })
  assert.equal(done.status, 200, done.body)
  assert.equal(done.json.evidenceState, 'aceptado')
  const notes = getTaskDetail(task.id)!.runs.flatMap(r => listRunEvents(r.id)).filter(e => e.kind === 'human_note' && e.payload.kind === 'tarea-aceptada')
  assert.equal(notes[0].payload.pendingGaps, 1, 'queda registrado que faltaba una comprobacion')
})

test('frecuencia: aceptar comparte el limite de 20 pedidos de control por minuto por telefono', async () => {
  for (let i = 0; i < 20; i++) assert.equal((await accept(phoneE, 'task_no-existe', { lastChangeAt: null, evidenceState: 'propuesto' })).status, 404, `pedido ${i + 1}`)
  const limited = await accept(phoneE, 'task_no-existe', { lastChangeAt: null, evidenceState: 'propuesto' })
  assert.equal(limited.status, 429)
  assert.equal(limited.json.error, 'rate_limited')
})

test('revocado: 401 y nada se acepta. Auditoria: cada pedido con su tarea y su resultado; nunca el token, la firma ni la clave', async () => {
  const chatId = 'chat-revocado'
  ensureChatSession({ id: chatId, title: 'Revocado', workspacePath: workspace, workspaceName: 'ws' })
  const ok = script('pasa2.js', "console.log('ok')")
  const task = createTask({ title: 'Tarea del revocado', contract: contract(`${NODE} ${ok}`) })
  changingRun(chatId, task.id)
  await runCheck(task.id, 'c1')
  const seen = await view(phoneC, task.id)
  assert.equal(revokeRemoteDevice(phoneC.deviceId), true)
  const r = await accept(phoneC, task.id, { lastChangeAt: seen.lastChangeAt, evidenceState: seen.state })
  assert.equal(r.status, 401)
  assert.equal(getTask(task.id)!.acceptedAt, undefined)

  const log = fs.readFileSync(path.join(configDir(), 'remote-access.log'), 'utf8')
  const entries = log.split('\n').filter(Boolean).map(l => JSON.parse(l) as Record<string, unknown>).filter(e => e.event === 'remote-task-accept')
  const results = new Set(entries.map(e => e.result))
  for (const expected of ['accepted', 'duplicate', 'task_changed', 'confirmation_required', 'bad_request', 'not_found']) assert.ok(results.has(expected), expected)
  assert.ok(entries.every(e => typeof e.taskId === 'string' && typeof e.deviceId === 'string'))
  assert.ok(entries.some(e => e.result === 'accepted' && e.confirmIncomplete === true))
  for (const secret of ['X-Amatista', 'Signature', phoneA.token, phoneA.spki, phoneD.token]) assert.ok(!log.includes(secret), `la auditoria no tiene: ${secret.slice(0, 20)}`)
})

test('limpieza (pura): rutas de Windows, UNC, POSIX y file://; secretos; idempotente; no toca URLs, fechas ni max_tokens', () => {
  const roots = ['D:\\Trabajo\\Mi Repo', 'C:/otro/ws/']
  const cases: Array<[string, string]> = [
    ['Error en D:\\Trabajo\\Mi Repo\\src\\app.ts:12:3 y en d:/trabajo/mi repo/lib/x.js', 'Error en src\\app.ts:12:3 y en lib/x.js'],
    ['No existe "D:\\Trabajo\\Mi Repo"', 'No existe "[Mi Repo]"'],
    ['at f (C:\\Users\\ana\\AppData\\npm\\x\\index.js:5:9)', 'at f ([ruta local]/index.js:5:9)'],
    ['spawn C:\\Program Files\\nodejs\\node.exe ENOENT', 'spawn [ruta local]/node.exe ENOENT'],
    ['home: C:\\Users\\ana y /home/ana y /Users/ana/', 'home: [ruta local] y [ruta local] y [ruta local]'],
    ['ver https://example.com/home/x y file:///C:/Users/x/y.txt', 'ver https://example.com/home/x y [ruta local]/y.txt'],
    ['abrir \\\\servidor\\compartido\\a.txt ahora', 'abrir [ruta local]/a.txt ahora'],
    ['leyendo /home/jorge/.ssh/id_rsa y /api/v1/tasks', 'leyendo [ruta local]/id_rsa y /api/v1/tasks'],
    ['JSON: {"p":"D:\\\\Trabajo\\\\Mi Repo\\\\src\\\\a.ts"}', 'JSON: {"p":"src\\\\a.ts"}'],
    ['OPENAI_API_KEY=sk-abcdefghijklmnopqrstuvwx password: "hunter2" max_tokens: 4096', 'OPENAI_API_KEY=[secreto omitido] password: [secreto omitido] max_tokens: 4096'],
    ['postgres://admin:s3cr3t@db.local:5432/x Authorization: Basic dXNlcjpwYXNz', 'postgres://[credenciales omitidas]@db.local:5432/x Authorization: Basic [secreto omitido]'],
    ['jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N fin', 'jwt [secreto omitido] fin'],
    ['-----BEGIN RSA PRIVATE KEY-----\nMIIabc\n-----END RSA PRIVATE KEY-----\nAKIAABCDEFGHIJKLMNOP', '[secreto omitido]\n[secreto omitido]'],
    ['la fecha 2026-11-23T10:00:00.000Z y la nota C: sola', 'la fecha 2026-11-23T10:00:00.000Z y la nota C: sola'],
    ['npm run build --prefix C:\\otro\\ws', 'npm run build --prefix [ws]']
  ]
  for (const [input, expected] of cases) {
    const once = sanitizeRemoteText(input, roots)
    assert.equal(once, expected, input)
    assert.equal(sanitizeRemoteText(once, roots), once, `idempotente: ${input}`)
    assert.deepEqual(findLocalPaths(once), [], `no quedan rutas: ${input}`)
  }
  for (const [input, expected] of [
    ['src/a.ts', 'src/a.ts'], ['D:\\Trabajo\\Mi Repo\\src\\b.ts', 'src/b.ts'], ['file:///D:/Trabajo/Mi Repo/q.ts', 'q.ts'],
    ['C:\\Users\\ana\\x.txt', '[fuera del workspace] x.txt'], ['C:\\Users\\ana', '[fuera del workspace]'], ['../../etc/passwd', '[fuera del workspace] passwd'],
    ['/home/u/w.txt', '[fuera del workspace] w.txt'], ['src/.env.token=abc123', 'src/.env.token=[secreto omitido]']
  ] as Array<[string, string]>) assert.equal(sanitizeRemotePath(input, roots), expected, input)
  assert.deepEqual(scrubDeep({ a: ['D:\\x\\y.txt', 3, null, true, { b: 'token=zz' }] }, roots), { a: ['[ruta local]/y.txt', 3, null, true, { b: 'token=[secreto omitido]' }] })
})
