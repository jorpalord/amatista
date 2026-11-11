// E4.2 (docs/_arch/evolucion/CONTRACT_E4_EFICIENCIA_MEDIBLE.md §3.3): errores y limites clasificados (`RunError`).
// Un fixture por tipo (frecuencia/429, longitud, tope de rondas, tiempo, cancelacion; tambien autenticacion, red y
// HTTP generico), y de punta a punta: el runtime API REAL contra un proveedor HTTP local, DeepSeek PWA con la captura
// real de su limite de frecuencia y Codex con la forma de su protocolo. Cada ejecucion que no termina bien guarda su
// RunError (task_runs.error_json); el texto que ve el usuario no cambia.
//
// Origen de los fixtures: _fixtures/errors/ (cada archivo dice si es captura real, formato confirmado o documentado).
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { runTurnForWindow } from '../../src/main/ipc-agent'
import { ApiAgentRuntime, TurnCancelledError } from '../../src/main/api-agent-runtime'
import { claudeFailure } from '../../src/main/cli-agent-runtime'
import { cancelSessionTurn, getSession, sessionRegistry, wireCodex } from '../../src/main/runtime-state'
import { ensureChatSession } from '../../src/main/chat-store'
import { listRunsForChat } from '../../src/main/run-store'
import { createTask, getTaskDetail, setActiveTaskForChat } from '../../src/main/task-store'
import { DeepSeekStreamParser, type DeepSeekTurnOutcome } from '../../src/main/deepseek-pwa-stream'
import {
  classifyClaudeResult,
  classifyCodexTurnError,
  classifyDeepSeekVerdict,
  classifyFailureText,
  isRejectedRateLimitEvent,
  kindFromHttpStatus,
  RunFailure,
  runErrorFrom,
  RUN_ERROR_EXCERPT_CHARS
} from '../../src/main/run-error'
import { describeStreamOutcome } from '../../src/main/deepseek-pwa-stream'
import type { ModelProfile, ProviderProfile, RunErrorKind, StoredRun } from '../../src/shared/types'

const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'amatista-run-errors-'))
process.env.AMATISTA_DEEPSEEK_PWA_THERMOMETER_FILE = path.join(workspace, 'termometro.json')
after(() => fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }))

const fixturesDir = path.join('tests', 'regression', '_fixtures')
const json = (relative: string): any => JSON.parse(fs.readFileSync(path.join(fixturesDir, relative), 'utf8')) // eslint-disable-line @typescript-eslint/no-explicit-any
const httpCases = json('errors/http-respuestas.json').casos as Array<{ caso: string; tipoEsperado: RunErrorKind; status: number; body: unknown }>
const claudeFixtures = json('errors/claude-cli-resultados.json')
const codexCases = json('errors/codex-0.157.1-turnos-fallidos.json').casos as Array<{ tipoEsperado: RunErrorKind; httpStatus?: number; error: unknown }>
const claudeAuthReal = json('usage/claude-cli-2.1.275-error-auth.json') as Record<string, unknown>

function deepSeekOutcome(sseName: string): DeepSeekTurnOutcome {
  const parser = new DeepSeekStreamParser()
  const errors: Array<{ code: unknown; msg: string }> = []
  let status: string | null = null
  for (const event of parser.feed(fs.readFileSync(path.join(fixturesDir, 'deepseek-pwa', sseName), 'utf8'))) {
    if (event.kind === 'error') errors.push({ code: event.code, msg: event.msg })
    if (event.kind === 'status') status = event.status
  }
  return { httpStatus: 200, status, responseText: '', thinkText: '', recognized: parser.recognized, errors, networkError: null, cancelledByUser: false, inactivityTimeout: false, unrecognizedSamples: parser.unrecognizedSamples }
}

// ---------------------------------------------------------------------------------------------------------------
// Clasificadores, un fixture por tipo

test('HTTP de los proveedores API: el estado manda (429 frecuencia, 401 autenticacion) y un 400 de longitud se distingue', () => {
  for (const item of httpCases) {
    const body = JSON.stringify(item.body)
    assert.equal(kindFromHttpStatus(item.status, body), item.tipoEsperado, item.caso)
  }
})

test('Claude CLI: tope de turnos, rate_limit_event rechazado, autenticacion (captura real) y error de API con su estado', () => {
  assert.deepEqual(classifyClaudeResult(claudeFixtures.maxTurns), { kind: 'max_turns' })
  assert.equal(isRejectedRateLimitEvent(claudeFixtures.rateLimitPermitido), false, 'los avisos normales no cuentan')
  assert.equal(isRejectedRateLimitEvent(claudeFixtures.rateLimitRechazado), true)
  assert.deepEqual(classifyClaudeResult(claudeFixtures.resultadoTrasRechazo, true), { kind: 'rate_limit' })
  assert.deepEqual(classifyClaudeResult(claudeFixtures.resultadoTrasRechazo, false), { kind: 'unknown' }, 'sin el evento no se adivina')
  assert.deepEqual(classifyClaudeResult(claudeAuthReal), { kind: 'auth' }, 'la salida REAL de una sesion OAuth vencida')
  assert.deepEqual(classifyClaudeResult(claudeFixtures.api500), { kind: 'http', httpStatus: 500 })
  const failure = claudeFailure('Claude terminó con código 1.', claudeFixtures.maxTurns)
  assert.ok(failure instanceof RunFailure)
  assert.equal(failure.kind, 'max_turns')
  assert.equal(failure.message, 'Claude terminó con código 1.', 'el texto que ve el usuario no cambia')
})

test('Codex (forma del protocolo de codex 0.157.1): codexErrorInfo de texto y de objeto con estado HTTP', () => {
  for (const item of codexCases) {
    const result = classifyCodexTurnError(item.error)
    assert.equal(result.kind, item.tipoEsperado, JSON.stringify(item.error))
    if (item.httpStatus) assert.equal(result.httpStatus, item.httpStatus)
  }
})

test('DeepSeek PWA: la captura REAL del limite de frecuencia y la de longitud', () => {
  const rate = deepSeekOutcome('rate-limit-real.sse')
  const rateVerdict = describeStreamOutcome(rate) as { limit?: string }
  assert.deepEqual(classifyDeepSeekVerdict(rateVerdict.limit, rate), { kind: 'rate_limit' })
  const length = deepSeekOutcome('context-length-SINTETICO.sse')
  const lengthVerdict = describeStreamOutcome(length) as { limit?: string }
  assert.deepEqual(classifyDeepSeekVerdict(lengthVerdict.limit, length), { kind: 'context_length' })
  assert.deepEqual(classifyDeepSeekVerdict(undefined, { httpStatus: 200, networkError: 'ECONNRESET', inactivityTimeout: false }), { kind: 'network' })
  assert.deepEqual(classifyDeepSeekVerdict(undefined, { httpStatus: 200, networkError: null, inactivityTimeout: true }), { kind: 'timeout' })
  assert.deepEqual(classifyDeepSeekVerdict(undefined, { httpStatus: 429, networkError: null, inactivityTimeout: false }), { kind: 'rate_limit', httpStatus: 429 })
})

test('runErrorFrom: el tipo del origen a traves de un reenvoltorio, codigos de red de Node, cancelacion y texto sin tipo', () => {
  const origin = new RunFailure('Claude API /messages fallo 429: lento', 'rate_limit', { httpStatus: 429 })
  const wrapped = new Error('Error al procesar la respuesta del modelo: Claude API /messages fallo 429: lento', { cause: origin })
  assert.deepEqual(runErrorFrom(wrapped, 'anthropic'), { kind: 'rate_limit', provider: 'anthropic', httpStatus: 429, excerpt: wrapped.message })
  const refused = Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:9'), { code: 'ECONNREFUSED' }) })
  assert.equal(runErrorFrom(refused, 'openai').kind, 'network')
  assert.equal(runErrorFrom(new TurnCancelledError(''), 'openai').kind, 'cancelled')
  assert.equal(runErrorFrom(new Error('algo que nadie clasifico'), 'x').kind, 'unknown', 'nunca se adivina')
  assert.equal(classifyFailureText('Tiempo de espera agotado (120s) esperando al proveedor.'), 'timeout')
  const long = runErrorFrom(new Error(`clave sk-abcdefghijklmnopqrstuv ${'x'.repeat(2000)}`), 'x').excerpt
  assert.ok(long.length <= RUN_ERROR_EXCERPT_CHARS)
  assert.doesNotMatch(long, /sk-abcdefghijklmnopqrstuv/, 'sin secretos')
})

// ---------------------------------------------------------------------------------------------------------------
// De punta a punta: el runtime API real contra un proveedor HTTP local

type Reply = { status: number; body: unknown } | 'tool-call' | 'hang'

async function fakeProvider(reply: Reply): Promise<{ endpoint: string; close: () => Promise<void>; requests: () => number }> {
  let count = 0
  const sockets = new Set<import('node:net').Socket>()
  const server = http.createServer((req, res) => {
    req.on('data', () => {})
    req.on('end', () => {
      count++
      if (reply === 'hang') return // no responde nunca
      if (reply === 'tool-call') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: `call_${count}`, type: 'function', function: { name: 'list_files', arguments: '{}' } }] } }] }))
        return
      }
      res.writeHead(reply.status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(reply.body))
    })
  })
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)) })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  return {
    endpoint: `http://127.0.0.1:${port}`,
    requests: () => count,
    close: () => new Promise<void>(resolve => { for (const socket of sockets) socket.destroy(); server.close(() => resolve()) })
  }
}

const apiProvider = (endpoint: string): ProviderProfile => ({ id: 'api', name: 'Proveedor local', type: 'openai-compatible', authMode: 'api-key', endpoint, apiKey: 'k', enabled: true, models: [] })
const apiModel: ModelProfile = { id: 'm', providerId: 'api', displayName: 'm', model: 'modelo-local', runtime: 'openai-chat', enabled: true, capabilities: { tools: true, reasoning: false, vision: false, web: false } }

function connectApi(chatId: string, endpoint: string, maxToolLoop?: number) {
  ensureChatSession({ id: chatId, title: chatId, workspacePath: workspace, workspaceName: 'ws' })
  const session = getSession(chatId)
  session.activeChatId = chatId
  session.activeWorkspace = workspace
  session.sandbox = 'workspace-write'
  session.eventLog = []
  session.activeRuntime = 'openai-chat'
  session.provider = apiProvider(endpoint)
  session.model = apiModel
  const runtime = new ApiAgentRuntime()
  runtime.configure({
    kind: 'openai-chat', provider: session.provider, model: apiModel.model, workspace, sandbox: 'workspace-write', toolsEnabled: true,
    toolExecutor: async () => ({ ok: true, output: 'a.txt' }), ...(maxToolLoop ? { maxToolLoop } : {})
  })
  session.apiRuntime = runtime
  return session
}
const turn = (chatId: string) => runTurnForWindow(chatId, { text: 'hola', providerId: 'api', modelId: 'm', sandbox: 'workspace-write' })
const lastRun = (chatId: string): StoredRun => listRunsForChat(chatId).at(-1)!

for (const item of httpCases.filter(c => ['openai-429', 'openai-longitud', 'openai-401'].includes(c.caso))) {
  test(`de punta a punta, API: ${item.caso} queda como ${item.tipoEsperado} con su estado; el mensaje es el de siempre`, async (t) => {
    const chatId = `chat-e42-${item.caso}`
    const fake = await fakeProvider({ status: item.status, body: item.body })
    t.after(async () => { sessionRegistry.delete(chatId); await fake.close() })
    connectApi(chatId, fake.endpoint)
    await assert.rejects(turn(chatId), new RegExp(`/chat/completions fallo ${item.status}: `))
    const run = lastRun(chatId)
    assert.equal(run.lifecycle, 'fallido')
    assert.equal(run.error?.kind, item.tipoEsperado)
    assert.equal(run.error?.httpStatus, item.status)
    assert.equal(run.error?.provider, 'openai-compatible')
    assert.match(run.error?.excerpt ?? '', new RegExp(`fallo ${item.status}`))
  })
}

test('de punta a punta, API: el tope de rondas de herramientas queda como max_tool_loop', async (t) => {
  const chatId = 'chat-e42-tope'
  const fake = await fakeProvider('tool-call') // el modelo pide herramientas para siempre
  t.after(async () => { sessionRegistry.delete(chatId); await fake.close() })
  connectApi(chatId, fake.endpoint, 2)
  await assert.rejects(turn(chatId), /Se alcanzo el limite de 2 iteraciones/)
  assert.equal(fake.requests(), 2)
  assert.equal(lastRun(chatId).error?.kind, 'max_tool_loop')
})

test('de punta a punta, API: sin conexion con el proveedor queda como network', async (t) => {
  const chatId = 'chat-e42-red'
  const fake = await fakeProvider('hang')
  const endpoint = fake.endpoint
  await fake.close() // el puerto queda cerrado: conexion rechazada de verdad
  t.after(() => sessionRegistry.delete(chatId))
  connectApi(chatId, endpoint)
  await assert.rejects(turn(chatId))
  assert.equal(lastRun(chatId).error?.kind, 'network')
})

test('de punta a punta, API: un proveedor que no responde corta por el respaldo de tiempo (timeout)', { timeout: 20_000 }, async (t) => {
  const chatId = 'chat-e42-tiempo'
  const fake = await fakeProvider('hang')
  process.env.AMATISTA_MAIN_BACKSTOP_MS = '600'
  t.after(async () => { delete process.env.AMATISTA_MAIN_BACKSTOP_MS; sessionRegistry.delete(chatId); await fake.close() })
  connectApi(chatId, fake.endpoint)
  await turn(chatId).catch(() => {})
  const run = lastRun(chatId)
  assert.equal(run.lifecycle, 'fallido')
  assert.equal(run.error?.kind, 'timeout')
  assert.match(run.error?.excerpt ?? '', /backstop de main/)
})

test('de punta a punta, API: cancelar queda como cancelled', async (t) => {
  const chatId = 'chat-e42-cancelar'
  const fake = await fakeProvider('hang')
  t.after(async () => { sessionRegistry.delete(chatId); await fake.close() })
  connectApi(chatId, fake.endpoint)
  const running = turn(chatId)
  const started = Date.now()
  while (fake.requests() === 0 && Date.now() - started < 3000) await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(cancelSessionTurn(chatId), true)
  const result = await running
  assert.equal(result.cancelled, true)
  const run = lastRun(chatId)
  assert.equal(run.lifecycle, 'cancelado')
  assert.equal(run.error?.kind, 'cancelled')
})

test('una ejecucion que termina bien no tiene error', async (t) => {
  const chatId = 'chat-e42-bien'
  const fake = await fakeProvider({ status: 200, body: { choices: [{ message: { role: 'assistant', content: 'Listo.' } }] } })
  t.after(async () => { sessionRegistry.delete(chatId); await fake.close() })
  connectApi(chatId, fake.endpoint)
  const result = await turn(chatId)
  assert.equal(result.success, true)
  assert.equal(lastRun(chatId).error, undefined)
})

// ---------------------------------------------------------------------------------------------------------------
// De punta a punta: DeepSeek PWA (captura real) y Codex (forma del protocolo)

test('de punta a punta, DeepSeek PWA: el limite de frecuencia REAL queda como rate_limit, y se ve en la tarjeta de la tarea', async (t) => {
  const chatId = 'chat-e42-pwa'
  t.after(() => sessionRegistry.delete(chatId))
  ensureChatSession({ id: chatId, title: chatId, workspacePath: workspace, workspaceName: 'ws' })
  const task = createTask({ title: 'Con limite', contract: { objective: 'x', constraints: [], authorizedResources: { workspaces: [workspace] }, acceptance: [], evidenceRequired: [] } })
  setActiveTaskForChat(chatId, task.id)
  const session = getSession(chatId)
  session.activeChatId = chatId
  session.activeWorkspace = workspace
  session.sandbox = 'workspace-write'
  session.eventLog = []
  session.activeRuntime = 'deepseek-pwa'
  session.provider = { id: 'pwa', name: 'pwa', type: 'deepseek-pwa', authMode: 'subscription', enabled: true, models: [] }
  session.model = { id: 'pwa-m', providerId: 'pwa', displayName: 'd', model: 'deepseek-web', runtime: 'deepseek-pwa', enabled: true, capabilities: { tools: true, reasoning: false, vision: false, web: false } }
  session.pwaRuntime = {
    hasRemoteConversation: () => true,
    async send() { return { outcome: deepSeekOutcome('rate-limit-real.sse'), remoteSessionId: 'eeeeeeee-0000-0000-0000-000000000042', title: null, thinkingEnabledConfirmed: null } },
    async cancelTurn() {}, stop() {}, setPlacement() {}
  } as unknown as typeof session.pwaRuntime
  await assert.rejects(runTurnForWindow(chatId, { text: 'hola', providerId: 'pwa', modelId: 'pwa-m', sandbox: 'workspace-write' }), /limito la frecuencia/)
  assert.deepEqual([lastRun(chatId).error?.kind, lastRun(chatId).error?.provider], ['rate_limit', 'deepseek-pwa'])
  assert.equal(getTaskDetail(task.id)!.runs[0].error?.kind, 'rate_limit', 'la tarjeta de la tarea lo muestra sin leer el chat')
})

class FakeCodex extends EventEmitter {
  constructor(private readonly onTurn: (codex: FakeCodex) => void) { super() }
  async sendTurn(): Promise<void> { setTimeout(() => this.onTurn(this), 5) }
  respondToServerRequest(): void {}
  stop(): void {}
}

test('de punta a punta, Codex: un turno informado como fallido (usageLimitExceeded) ya no queda como terminado', async (t) => {
  const chatId = 'chat-e42-codex'
  t.after(() => sessionRegistry.delete(chatId))
  ensureChatSession({ id: chatId, title: chatId, workspacePath: workspace, workspaceName: 'ws' })
  const failed = codexCases[0].error
  const codex = new FakeCodex(fake => {
    fake.emit('notification', { method: 'error', params: { error: failed, willRetry: false, threadId: 't', turnId: 'turno-e42' } })
    fake.emit('notification', { method: 'turn/completed', params: { threadId: 't', turn: { id: 'turno-e42', items: [], status: 'failed', error: failed } } })
  })
  const session = getSession(chatId)
  session.activeChatId = chatId
  session.activeWorkspace = workspace
  session.eventLog = []
  session.activeRuntime = 'codex'
  session.provider = { id: 'codex', name: 'Codex', type: 'openai-codex', authMode: 'subscription', enabled: true, models: [] }
  session.model = { id: 'codex-m', providerId: 'codex', displayName: 'Codex', model: 'gpt-codex', runtime: 'codex', enabled: true, capabilities: { tools: true, reasoning: true, vision: false, web: false } } as ModelProfile
  session.codexClient = codex as unknown as typeof session.codexClient
  session.activeThreadId = '00000000-0000-0000-0000-000000000042'
  wireCodex(chatId, codex as unknown as Parameters<typeof wireCodex>[1])
  const result = await runTurnForWindow(chatId, { text: 'hacelo', providerId: 'codex', modelId: 'codex-m', sandbox: 'workspace-write' })
  assert.equal(result.success, false)
  const run = lastRun(chatId)
  assert.equal(run.lifecycle, 'fallido')
  assert.deepEqual([run.error?.kind, run.error?.provider], ['rate_limit', 'openai-codex'])
  assert.match(run.error?.excerpt ?? '', /usage limit/)
})
