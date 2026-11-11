// E4.3 (docs/_arch/evolucion/CONTRACT_E4_EFICIENCIA_MEDIBLE.md §3.1): costo por una tabla de precios versionada, solo
// para conexiones por API key. Prueba del contrato: "calculo con una tabla de prueba; una conexion por suscripcion
// nunca recibe precio". Ademas: nunca se pisa un costo del proveedor, nunca se adivina (modelo no listado, cache sin
// precio, tokens que no cierran, runtimes cuya forma de contar no esta confirmada), y la extraccion trae lo que faltaba
// para no subestimar (escrituras a cache de Anthropic, razonamiento de Gemini). De punta a punta con el runtime API
// real, explore y la compactacion contra un proveedor local, con la tabla de prueba (AMATISTA_PRICE_TABLE_FILE).
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { activePriceTable, priceUsage, type PriceTable } from '../../src/main/price-table'
import { PRICE_TABLE } from '../../src/main/price-table-data'
import { ApiAgentRuntime, extractUsageTokens } from '../../src/main/api-agent-runtime'
import { runTurnForWindow } from '../../src/main/ipc-agent'
import { getSession, sessionRegistry, toolRegistry } from '../../src/main/runtime-state'
import { ensureChatSession, saveChatMessage } from '../../src/main/chat-store'
import { beginRun, endRun, listRunEvents, listRunsForChat } from '../../src/main/run-store'
import { maybeCompactChatInBackground } from '../../src/main/compaction-engine'
import type { ExecuteContext } from '../../src/main/tool-registry'
import type { EngineIdentity, ModelProfile, ProviderProfile, UsageRecord } from '../../src/shared/types'

const TABLE_FILE = path.join('tests', 'regression', '_fixtures', 'prices', 'tabla-de-prueba.json')
const table = JSON.parse(fs.readFileSync(TABLE_FILE, 'utf8')) as PriceTable
const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'amatista-prices-'))
after(() => fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }))

const reported = (fields: Partial<UsageRecord>): UsageRecord => ({ tokenSource: 'reported', costSource: 'unknown', sources: ['prueba'], ...fields })
const apiKey = (providerType: string, runtime: string, model: string) => ({ authMode: 'api-key' as const, providerType, runtime, model })

// ---------------------------------------------------------------------------------------------------------------
// Calculo puro con la tabla de prueba

test('Anthropic: entrada sin cache + lecturas + escrituras al cache + salida, cada una a su precio', () => {
  const priced = priceUsage(reported({ inputTokens: 1000, outputTokens: 200, cachedTokens: 400, cacheWriteTokens: 100, totalTokens: 1200 }), apiKey('anthropic', 'anthropic-api', 'modelo-a'), table)
  // 1000*3 + 400*0.3 + 100*3.75 + 200*15 = 3000 + 120 + 375 + 3000 = 6495 por millon
  assert.equal(priced.costUsd, 0.006495)
  assert.equal(priced.costSource, 'price-table')
  assert.deepEqual(priced.sources, ['prueba', 'price-table:prueba-1:prueba-anthropic (2026-11-11)'], 'queda con que version se calculo')
})

test('Chat Completions/Responses/Gemini/Codex: la entrada ya incluye las lecturas del cache', () => {
  const priced = priceUsage(reported({ inputTokens: 1000, outputTokens: 100, cachedTokens: 400, totalTokens: 1100 }), apiKey('openai-compatible', 'openai-chat', 'modelo-b'), table)
  // (1000-400)*1 + 400*0.5 + 100*4 = 600 + 200 + 400 = 1200 por millon
  assert.equal(priced.costUsd, 0.0012)
  assert.equal(priceUsage(reported({ inputTokens: 10, outputTokens: 5, totalTokens: 15 }), apiKey('openai-compatible', 'openai-chat', '  MODELO-B '), table).costUsd, 0.00003, 'el id se compara sin mayusculas ni espacios')
})

test('una conexion por suscripcion NUNCA recibe precio, aunque el modelo este en la tabla', () => {
  const usage = reported({ inputTokens: 1000, outputTokens: 200, totalTokens: 1200 })
  for (const authMode of ['subscription', undefined] as const) {
    const priced = priceUsage(usage, { authMode, providerType: 'anthropic', runtime: 'anthropic-api', model: 'modelo-a' }, table)
    assert.equal(priced.costUsd, undefined, String(authMode))
    assert.equal(priced.costSource, 'unknown')
  }
})

test('nunca se adivina: costo del proveedor, modelo o tipo no listado, cache sin precio, tokens que no cierran, runtime no confirmado', () => {
  const base = reported({ inputTokens: 1000, outputTokens: 200, totalTokens: 1200 })
  const unchanged = (usage: UsageRecord, connection: Parameters<typeof priceUsage>[1], why: string): void =>
    assert.deepEqual(priceUsage(usage, connection, table), usage, why)
  unchanged({ ...base, costUsd: 0.5, costSource: 'provider-estimate' }, apiKey('anthropic', 'anthropic-api', 'modelo-a'), 'el costo que informo el proveedor no se pisa')
  unchanged(base, apiKey('anthropic', 'anthropic-api', 'modelo-a-parecido'), 'modelo no listado')
  unchanged(base, apiKey('openrouter', 'openai-chat', 'modelo-b'), 'mismo id con otro tipo de conexion')
  unchanged({ ...base, cachedTokens: 100 }, apiKey('google', 'gemini-api', 'gemini-prueba'), 'hubo cache y la entrada no tiene ese precio')
  unchanged({ ...base, totalTokens: 1500 }, apiKey('anthropic', 'anthropic-api', 'modelo-a'), 'el total no cierra: tokens sin precio conocido')
  unchanged(reported({ outputTokens: 200 }), apiKey('anthropic', 'anthropic-api', 'modelo-a'), 'sin entrada informada')
  unchanged({ tokenSource: 'unknown', costSource: 'unknown', sources: [] }, apiKey('anthropic', 'anthropic-api', 'modelo-a'), 'consumo desconocido')
  for (const runtime of ['claude', 'antigravity', 'deepseek-pwa']) unchanged(base, apiKey('anthropic', runtime, 'modelo-a'), `runtime ${runtime}: forma de contar no confirmada`)
})

test('la tabla del repo: version, y cada entrada (cuando las haya) con precios, ids, fecha y fuente', () => {
  assert.match(PRICE_TABLE.version, /^\d{4}-\d{2}-\d{2}\.\d+$/)
  assert.equal(PRICE_TABLE.currency, 'USD')
  const ids = new Set<string>()
  for (const entry of PRICE_TABLE.entries) {
    assert.ok(!ids.has(entry.id), `id repetido: ${entry.id}`)
    ids.add(entry.id)
    assert.ok(entry.providerTypes.length > 0 && entry.models.length > 0 && entry.models.every(model => model.trim()), entry.id)
    for (const price of [entry.inputPerMTok, entry.outputPerMTok, entry.cachedInputPerMTok, entry.cacheWritePerMTok]) {
      if (price !== undefined) assert.ok(Number.isFinite(price) && price >= 0, `${entry.id}: precio invalido`)
    }
    assert.match(entry.checkedAt, /^\d{4}-\d{2}-\d{2}$/, `${entry.id}: fecha`)
    assert.match(entry.source, /^https:\/\//, `${entry.id}: fuente oficial`)
  }
  delete process.env.AMATISTA_PRICE_TABLE_FILE
  assert.equal(activePriceTable(), PRICE_TABLE)
})

// ---------------------------------------------------------------------------------------------------------------
// Extraccion: lo que faltaba para no subestimar

test('extraccion: escrituras al cache de Anthropic, razonamiento de Gemini (sumado a la salida), de Responses y de Chat Completions', () => {
  assert.deepEqual(extractUsageTokens('anthropic-api', { usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 50, cache_creation_input_tokens: 30 } }),
    { total: 120, input: 100, output: 20, cached: 50, cacheWrite: 30 })
  const gemini = extractUsageTokens('gemini-api', { usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 50, thoughtsTokenCount: 30, totalTokenCount: 180 } })
  assert.deepEqual(gemini, { total: 180, input: 100, output: 80, cached: undefined, reasoning: 30 }, 'el razonamiento se cobra como salida y estaba en el total')
  const gem = priceUsage(reported({ inputTokens: gemini!.input, outputTokens: gemini!.output, totalTokens: gemini!.total, reasoningTokens: 30 }), apiKey('google', 'gemini-api', 'gemini-prueba'), table)
  assert.equal(gem.costUsd, 0.00029, 'ahora cierra y se calcula: 100*0.5 + 80*3 por millon')
  assert.equal(extractUsageTokens('foundry', { usage: { input_tokens: 10, output_tokens: 8, total_tokens: 18, output_tokens_details: { reasoning_tokens: 5 } } })?.reasoning, 5)
  assert.equal(extractUsageTokens('openai-chat', { usage: { prompt_tokens: 10, completion_tokens: 8, total_tokens: 18, completion_tokens_details: { reasoning_tokens: 6 } } })?.reasoning, 6)
})

// ---------------------------------------------------------------------------------------------------------------
// De punta a punta con la tabla de prueba

async function fakeProvider(body: unknown): Promise<{ endpoint: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    req.on('data', () => {})
    req.on('end', () => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)) })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  return { endpoint: `http://127.0.0.1:${(server.address() as { port: number }).port}`, close: () => new Promise<void>(resolve => server.close(() => resolve())) }
}
const anthropicReply = { content: [{ type: 'text', text: 'Listo.' }], usage: { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 400, cache_creation_input_tokens: 100 } }
const model = (runtime: ModelProfile['runtime'], id: string): ModelProfile => ({ id: `${id}-perfil`, providerId: 'p', displayName: id, model: id, runtime, enabled: true, capabilities: { tools: true, reasoning: false, vision: false, web: false } })

async function apiTurn(chatId: string, authMode: 'api-key' | 'subscription', endpoint: string): Promise<UsageRecord | undefined> {
  ensureChatSession({ id: chatId, title: chatId, workspacePath: workspace, workspaceName: 'ws' })
  const session = getSession(chatId)
  session.activeChatId = chatId
  session.activeWorkspace = workspace
  session.sandbox = 'workspace-write'
  session.eventLog = []
  session.activeRuntime = 'anthropic-api'
  session.provider = { id: 'p', name: 'p', type: 'anthropic', authMode, endpoint, apiKey: 'k', enabled: true, models: [] }
  session.model = model('anthropic-api', 'modelo-a')
  const runtime = new ApiAgentRuntime()
  runtime.configure({ kind: 'anthropic-api', provider: session.provider, model: 'modelo-a', workspace, sandbox: 'workspace-write', toolsEnabled: false })
  session.apiRuntime = runtime
  await runTurnForWindow(chatId, { text: 'hola', providerId: 'p', modelId: 'modelo-a-perfil', sandbox: 'workspace-write' })
  return listRunsForChat(chatId).at(-1)!.usage
}

test('de punta a punta: un turno por API key queda con su costo por la tabla; el mismo por suscripcion, sin costo', async (t) => {
  process.env.AMATISTA_PRICE_TABLE_FILE = TABLE_FILE
  const fake = await fakeProvider(anthropicReply)
  t.after(async () => { delete process.env.AMATISTA_PRICE_TABLE_FILE; sessionRegistry.delete('chat-e43-api'); sessionRegistry.delete('chat-e43-sub'); await fake.close() })
  const paid = await apiTurn('chat-e43-api', 'api-key', fake.endpoint)
  assert.deepEqual([paid?.costUsd, paid?.costSource, paid?.cacheWriteTokens], [0.006495, 'price-table', 100])
  assert.equal(listRunsForChat('chat-e43-api').at(-1)!.engine.authMode, 'api-key', 'la identidad del motor guarda el modo de la conexion')
  const subscription = await apiTurn('chat-e43-sub', 'subscription', fake.endpoint)
  assert.deepEqual([subscription?.costUsd, subscription?.costSource], [undefined, 'unknown'])
})

test('de punta a punta: el modelo barato (explore y compactacion) tambien recibe su costo, aparte del principal', async (t) => {
  process.env.AMATISTA_PRICE_TABLE_FILE = TABLE_FILE
  const explore = await fakeProvider(anthropicReply)
  const compaction = await fakeProvider({ choices: [{ message: { role: 'assistant', content: JSON.stringify({ summary: 'Resumen.', topics: {} }) } }], usage: { prompt_tokens: 1000, completion_tokens: 100, total_tokens: 1100, prompt_tokens_details: { cached_tokens: 400 } } })
  t.after(async () => { delete process.env.AMATISTA_PRICE_TABLE_FILE; await explore.close(); await compaction.close() })
  const engine: EngineIdentity = { providerId: 'p', providerType: 'anthropic', modelId: 'm', modelString: 'modelo-principal', runtime: 'claude', sandbox: 'workspace-write', planMode: { active: false, enforced: false }, authMode: 'subscription' }

  const chatId = 'chat-e43-barato'
  ensureChatSession({ id: chatId, title: chatId, workspacePath: workspace, workspaceName: 'ws' })
  const run = beginRun(chatId, engine)
  const cheap: ProviderProfile = { id: 'barato', name: 'barato', type: 'anthropic', authMode: 'api-key', endpoint: explore.endpoint, apiKey: 'k', enabled: true, models: [] }
  const ctx = { workspace, sandbox: 'workspace-write', sessionId: chatId, confirm: async () => true, resolveExploreModel: () => ({ provider: cheap, model: model('anthropic-api', 'modelo-a') }) } as unknown as ExecuteContext
  assert.equal((await toolRegistry.execute('explore', { task: 'x' }, ctx)).ok, true)
  endRun(run, 'terminado')

  for (let i = 0; i < 3; i++) saveChatMessage({ id: `msg_e43_${i}`, chatId, role: i % 2 ? 'assistant' : 'user', text: `${'texto largo '.repeat(900)} ${i}` })
  const chatProvider: ProviderProfile = { id: 'chat', name: 'chat', type: 'openai-compatible', authMode: 'api-key', endpoint: compaction.endpoint, apiKey: 'k', enabled: true, models: [] }
  await maybeCompactChatInBackground({ chatId, settings: { providers: [] }, fallbackProvider: chatProvider, fallbackModel: model('openai-chat', 'modelo-b'), runId: run.runId })

  const aux = listRunEvents(run.runId).filter(event => event.kind === 'aux_usage').map(event => event.payload as { purpose: string; usage: UsageRecord })
  assert.deepEqual(aux.map(item => [item.purpose, item.usage.costUsd, item.usage.costSource]), [['explore', 0.006495, 'price-table'], ['compaction', 0.0012, 'price-table']])
  assert.equal(listRunsForChat(chatId).at(-1)!.usage?.costUsd, undefined, 'el turno principal (suscripcion) sigue sin costo')
})
