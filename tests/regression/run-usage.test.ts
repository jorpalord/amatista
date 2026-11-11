// E2.3 (docs/_arch/evolucion/CONTRACT_E2_TAREAS_CON_EVIDENCIA.md §6; detalle en CONTRACT_E4_EFICIENCIA_MEDIBLE.md §3.1):
// consumo de cada ejecucion con su procedencia. Criterio de cierre: lo no informado queda `unknown`, NUNCA 0.
//
// Salidas REALES (tests/regression/_fixtures/usage/, sin identificadores ni datos de la cuenta):
// - Claude Code CLI 2.1.275: un turno que fallo al autenticar (sesion vencida) -- informa todo en 0;
// - Antigravity (agy 1.3.3): un turno exitoso;
// - Codex app-server 0.157.1: las notificaciones de un turno exitoso;
// - DeepSeek PWA: los streams reales que ya estaban en _fixtures/deepseek-pwa/, por el parser real.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { runTurnForWindow } from '../../src/main/ipc-agent'
import { getSession, sessionRegistry, wireCodex } from '../../src/main/runtime-state'
import { ensureChatSession } from '../../src/main/chat-store'
import { listRunsForChat } from '../../src/main/run-store'
import { DeepSeekStreamParser, type DeepSeekTurnOutcome } from '../../src/main/deepseek-pwa-stream'
import {
  unknownUsage,
  usageFromAntigravityEnvelope,
  usageFromApiResult,
  usageFromClaudeResult,
  usageFromCodexTurn,
  usageFromDeepSeekRounds
} from '../../src/main/usage'
import type { ModelProfile, UsageRecord } from '../../src/shared/types'

const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'amatista-run-usage-'))
process.env.AMATISTA_DEEPSEEK_PWA_THERMOMETER_FILE = path.join(workspace, 'termometro.json')
after(() => fs.rmSync(workspace, { recursive: true, force: true }))

const fixture = (name: string): unknown => JSON.parse(fs.readFileSync(path.join('tests', 'regression', '_fixtures', 'usage', name), 'utf8'))
const claudeError = fixture('claude-cli-2.1.275-error-auth.json') as Record<string, unknown>
const antigravity = fixture('antigravity-1.3.3-success.json') as Record<string, unknown>
const codexTurn = fixture('codex-0.157.1-turn.json') as Array<{ method: string; params: unknown }>
const codexUpdates = codexTurn.filter(n => n.method === 'thread/tokenUsage/updated').map(n => n.params)
const codexCompleted = codexTurn.find(n => n.method === 'turn/completed')!.params

/** Tokens que informo un stream real de DeepSeek, por el parser real (mismo camino que el runtime). */
function deepseekTokens(name: string): number | null {
  let tokens: number | null = null
  for (const event of new DeepSeekStreamParser().feed(fs.readFileSync(path.join('tests', 'regression', '_fixtures', 'deepseek-pwa', name), 'utf8'))) {
    if (event.kind === 'usage') tokens = event.tokens
  }
  return tokens
}

/** Criterio de cierre: ningun numero inventado. Si no se informo, no hay numero; un costo nunca es 0. */
function assertNeverFakeZero(usage: UsageRecord, label: string): void {
  if (usage.tokenSource === 'unknown') {
    for (const key of ['inputTokens', 'outputTokens', 'cachedTokens', 'reasoningTokens', 'totalTokens'] as const) {
      assert.equal(usage[key], undefined, `${label}: ${key} sin informar queda vacio, no 0`)
    }
  }
  if (usage.costSource === 'unknown') assert.equal(usage.costUsd, undefined, `${label}: costo desconocido sin numero`)
  assert.notEqual(usage.costUsd, 0, `${label}: un costo nunca es 0`)
}

// ---------------------------------------------------------------------------------------------------------------
test('Claude CLI real: un turno sin respuesta del proveedor informa todo en 0 -- se registra desconocido, nunca 0', () => {
  assert.equal(claudeError.is_error, true)
  assert.equal(claudeError.duration_api_ms, 0)
  assert.equal((claudeError.usage as Record<string, unknown>).output_tokens, 0, 'la salida real trae ceros')
  const usage = usageFromClaudeResult(claudeError)
  assert.deepEqual(usage, unknownUsage())
  assertNeverFakeZero(usage, 'claude error')
})

test('Claude CLI: con respuesta, normaliza la entrada (sin cache + escritura + lectura) y el costo es una estimacion del proveedor', () => {
  // Forma REAL (la del resultado capturado); valores puestos a mano: falta capturar un turno exitoso (sesion vencida).
  const success = {
    ...claudeError,
    is_error: false,
    terminal_reason: 'completed',
    duration_api_ms: 2345,
    total_cost_usd: 0.0123,
    usage: { ...(claudeError.usage as object), input_tokens: 10, cache_creation_input_tokens: 200, cache_read_input_tokens: 3000, output_tokens: 40, output_tokens_details: { thinking_tokens: 12 } }
  }
  assert.deepEqual(usageFromClaudeResult(success), {
    inputTokens: 3210, outputTokens: 40, cachedTokens: 3000, reasoningTokens: 12, totalTokens: 3250,
    providerDurationMs: 2345, costUsd: 0.0123,
    tokenSource: 'reported', costSource: 'provider-estimate',
    sources: ['claude-cli:result.usage', 'claude-cli:result.total_cost_usd', 'claude-cli:result.duration_api_ms']
  })
  const freeOfCost = usageFromClaudeResult({ ...success, total_cost_usd: 0 })
  assert.equal(freeOfCost.costSource, 'unknown', 'un costo 0 no se registra')
  assertNeverFakeZero(freeOfCost, 'claude sin costo')
})

test('Antigravity real: tokens (el razonamiento va dentro de la salida) y duracion del CLI; sin costo', () => {
  const usage = usageFromAntigravityEnvelope(antigravity)
  assert.deepEqual(usage, {
    inputTokens: 12041, outputTokens: 58, cachedTokens: 0, reasoningTokens: 57, totalTokens: 12099,
    providerDurationMs: 4170,
    tokenSource: 'reported', costSource: 'unknown',
    sources: ['antigravity:usage', 'antigravity:duration_seconds']
  })
  assert.equal(usage.totalTokens, usage.inputTokens! + usage.outputTokens!, 'en la salida real total = entrada + salida')
  assert.deepEqual(usageFromAntigravityEnvelope({ ...antigravity, status: 'ERROR' }), unknownUsage())
  assertNeverFakeZero(usageFromAntigravityEnvelope({ status: 'SUCCESS', response: 'ok' }), 'antigravity sin usage')
})

test('Codex real: el consumo del turno sale de thread/tokenUsage/updated y la duracion de turn/completed', () => {
  assert.deepEqual(usageFromCodexTurn(codexUpdates, codexCompleted), {
    inputTokens: 25592, outputTokens: 5, cachedTokens: 0, reasoningTokens: 0, totalTokens: 25597,
    providerDurationMs: 7683,
    tokenSource: 'reported', costSource: 'unknown',
    sources: ['codex:thread/tokenUsage/updated', 'codex:turn/completed.turn.durationMs']
  })
  // Segundo turno del mismo hilo (total = acumulado del hilo): cuenta solo lo de este turno, y una notificacion
  // repetida no suma dos veces.
  const usage = (codexUpdates[0] as { tokenUsage: { total: Record<string, number> } }).tokenUsage
  const second = (inputTokens: number, outputTokens: number, previous: Record<string, number>) => ({
    tokenUsage: {
      total: { ...previous, inputTokens: previous.inputTokens + inputTokens, outputTokens: previous.outputTokens + outputTokens, totalTokens: previous.totalTokens + inputTokens + outputTokens },
      last: { totalTokens: inputTokens + outputTokens, inputTokens, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens, reasoningOutputTokens: 0 },
      modelContextWindow: 258400
    }
  })
  const update = second(30000, 7, usage.total)
  const turn2 = usageFromCodexTurn([update, update])
  assert.deepEqual([turn2.inputTokens, turn2.outputTokens, turn2.totalTokens], [30000, 7, 30007])
  assert.deepEqual(usageFromCodexTurn([]), unknownUsage(), 'sin notificaciones: desconocido')
})

test('DeepSeek real: accumulated_token_usage de cada respuesta, por el parser real; las rondas que no lo informan no suman', () => {
  assert.equal(deepseekTokens('think-short.sse'), 76)
  assert.equal(deepseekTokens('think-long-response.sse'), 273)
  const usage = usageFromDeepSeekRounds([76, 273, null])
  assert.equal(usage.totalTokens, 349)
  assert.equal(usage.tokenSource, 'reported')
  assert.match(usage.sources[0], /2 de 3 respuestas/)
  assert.equal(usage.inputTokens, undefined, 'la pagina no separa entrada y salida: no se inventa')
  assert.deepEqual(usageFromDeepSeekRounds([null, undefined]), unknownUsage())
})

test('API: el desglose del turno tal cual; sin informe, desconocido', () => {
  assert.deepEqual(usageFromApiResult('anthropic-api', { total: 120, input: 100, output: 20, cached: 30 }), {
    inputTokens: 100, outputTokens: 20, cachedTokens: 30, totalTokens: 120, tokenSource: 'reported', costSource: 'unknown', sources: ['api:anthropic-api:usage']
  })
  assert.deepEqual(usageFromApiResult('openai-chat', undefined), unknownUsage())
  assert.deepEqual(usageFromApiResult('openai-chat', { total: 0 }), unknownUsage())
})

// ---------------------------------------------------------------------------------------------------------------
// De punta a punta: cada runtime deja el consumo en la ejecucion (task_runs.usage_json).

function base(chatId: string) {
  ensureChatSession({ id: chatId, title: chatId, workspacePath: workspace, workspaceName: 'ws' })
  const session = getSession(chatId)
  session.activeChatId = chatId
  session.activeWorkspace = workspace
  session.sandbox = 'workspace-write'
  session.eventLog = []
  return session
}
const lastRunUsage = (chatId: string): UsageRecord | undefined => listRunsForChat(chatId).at(-1)?.usage

test('cada runtime deja su consumo en la ejecucion; el que no informa queda desconocido explicito', async (t) => {
  const chats = ['chat-e23-api', 'chat-e23-api-sin', 'chat-e23-agy', 'chat-e23-claude', 'chat-e23-pwa', 'chat-e23-codex']
  t.after(() => { for (const chatId of chats) sessionRegistry.delete(chatId) })

  // API con y sin informe.
  for (const [chatId, usage] of [['chat-e23-api', { total: 120, input: 100, output: 20 }], ['chat-e23-api-sin', undefined]] as const) {
    const session = base(chatId)
    session.activeRuntime = 'anthropic-api'
    session.provider = { id: 'api', name: 'API', type: 'anthropic', authMode: 'api-key', enabled: true, models: [] }
    session.model = { id: 'm', providerId: 'api', displayName: 'm', model: 'm', runtime: 'anthropic-api', enabled: true, capabilities: { tools: true, reasoning: false, vision: false, web: false } }
    session.apiRuntime = { send: async () => ({ text: 'ok', usage }) } as unknown as typeof session.apiRuntime
    await runTurnForWindow(chatId, { text: 'hola', providerId: 'api', modelId: 'm', sandbox: 'workspace-write' })
  }
  assert.equal(lastRunUsage('chat-e23-api')!.totalTokens, 120)
  assert.deepEqual(lastRunUsage('chat-e23-api-sin'), unknownUsage(), 'sin informe: desconocido explicito, no ausente ni 0')

  // CLI: Antigravity (salida real) y Claude (la salida real del error de autenticacion viaja como resultado).
  for (const [chatId, runtime, raw] of [['chat-e23-agy', 'antigravity', antigravity], ['chat-e23-claude', 'claude', claudeError]] as const) {
    const session = base(chatId)
    session.activeRuntime = runtime
    session.provider = { id: runtime, name: runtime, type: runtime === 'claude' ? 'anthropic' : 'antigravity', authMode: 'subscription', enabled: true, models: [] }
    session.model = { id: runtime, providerId: runtime, displayName: runtime, model: runtime, runtime: runtime === 'claude' ? 'claude-cli' : 'antigravity-cli', enabled: true, capabilities: { tools: true, reasoning: false, vision: false, web: false } } as ModelProfile
    session.cliRuntime = { send: async () => ({ text: 'ok', raw }), updateMaxTurns() {}, cancelTurn() {}, stop() {} } as unknown as typeof session.cliRuntime
    await runTurnForWindow(chatId, { text: 'hola', providerId: runtime, modelId: runtime, sandbox: 'workspace-write' })
  }
  assert.equal(lastRunUsage('chat-e23-agy')!.totalTokens, 12099)
  assert.deepEqual(lastRunUsage('chat-e23-claude'), unknownUsage())

  // DeepSeek: dos rondas (TOOL_CALL + respuesta), con los tokens de los streams reales.
  const pwaSession = base('chat-e23-pwa')
  pwaSession.sandbox = 'danger-full-access'
  pwaSession.activeRuntime = 'deepseek-pwa'
  pwaSession.provider = { id: 'pwa', name: 'pwa', type: 'deepseek-pwa', authMode: 'subscription', enabled: true, models: [] }
  pwaSession.model = { id: 'pwa-m', providerId: 'pwa', displayName: 'd', model: 'deepseek-web', runtime: 'deepseek-pwa', enabled: true, capabilities: { tools: true, reasoning: false, vision: false, web: false } }
  const rounds = [{ text: 'TOOL_CALL: list_dir(path=".")', tokens: deepseekTokens('think-short.sse') }, { text: 'Listo.', tokens: deepseekTokens('think-long-response.sse') }]
  pwaSession.pwaRuntime = {
    hasRemoteConversation: () => true,
    async send(_text: string, options: { onResponse: (t: string) => void }) {
      const round = rounds.shift()!
      options.onResponse(round.text)
      const outcome: DeepSeekTurnOutcome = { httpStatus: 200, status: 'FINISHED', responseText: round.text, thinkText: '', recognized: true, errors: [], networkError: null, cancelledByUser: false, inactivityTimeout: false, unrecognizedSamples: [], tokenUsage: round.tokens }
      return { outcome, remoteSessionId: 'ffffffff-0000-0000-0000-000000000023', title: null, thinkingEnabledConfirmed: null }
    },
    async cancelTurn() {}, stop() {}, setPlacement() {}
  } as unknown as typeof pwaSession.pwaRuntime
  await runTurnForWindow('chat-e23-pwa', { text: 'hola', providerId: 'pwa', modelId: 'pwa-m', sandbox: 'danger-full-access' })
  assert.equal(lastRunUsage('chat-e23-pwa')!.totalTokens, 349)

  // Codex: el turno real reproducido notificacion por notificacion.
  const codexSession = base('chat-e23-codex')
  class FakeCodex extends EventEmitter {
    async sendTurn(): Promise<void> { setTimeout(() => { for (const notification of codexTurn) this.emit('notification', notification) }, 5) }
    respondToServerRequest(): void {}
    stop(): void {}
  }
  const client = new FakeCodex()
  codexSession.activeRuntime = 'codex'
  codexSession.provider = { id: 'codex', name: 'Codex', type: 'openai-codex', authMode: 'subscription', enabled: true, models: [] }
  codexSession.model = { id: 'codex-m', providerId: 'codex', displayName: 'Codex', model: 'gpt-codex', runtime: 'codex', enabled: true, capabilities: { tools: true, reasoning: true, vision: false, web: false } } as ModelProfile
  codexSession.codexClient = client as unknown as typeof codexSession.codexClient
  codexSession.activeThreadId = '00000000-0000-0000-0000-000000000001'
  wireCodex('chat-e23-codex', client as unknown as Parameters<typeof wireCodex>[1])
  await runTurnForWindow('chat-e23-codex', { text: 'hola', providerId: 'codex', modelId: 'codex-m', sandbox: 'workspace-write' })
  assert.deepEqual(lastRunUsage('chat-e23-codex'), usageFromCodexTurn(codexUpdates, codexCompleted))

  for (const chatId of chats) assertNeverFakeZero(lastRunUsage(chatId)!, chatId)
})
