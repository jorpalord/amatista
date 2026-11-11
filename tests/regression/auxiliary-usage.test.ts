// E4.1, resto (docs/_arch/evolucion/CONTRACT_E4_EFICIENCIA_MEDIBLE.md §2.1, §3.1): el consumo del modelo barato --
// la herramienta `explore` y la compactacion -- no se contaba en ningun lado. Ahora cada uso queda en la ejecucion
// (evento `aux_usage`): explore en la ejecucion del turno que la llamo; la compactacion (que corre despues del turno,
// en segundo plano) en la ejecucion que la disparo. Con procedencia: la suma de lo que informo cada respuesta,
// "desconocido" si ninguna informo (nunca 0), y lo consumido cuenta aunque la llamada falle.
//
// De punta a punta con codigo de produccion (ToolRegistry.execute('explore'), runExploreLoop, maybeCompactChat-
// InBackground, el registro de ejecuciones) contra un proveedor HTTP local que responde con los formatos de uso de
// cada API (Messages, Responses, generateContent, Chat Completions -- los mismos que lee el runtime API).
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { toolRegistry } from '../../src/main/runtime-state'
import { ensureChatSession, getChatSummaryState, saveChatMessage } from '../../src/main/chat-store'
import { beginRun, endRun, listRunEvents } from '../../src/main/run-store'
import { maybeCompactChatInBackground } from '../../src/main/compaction-engine'
import { createTask, getTaskDetail } from '../../src/main/task-store'
import type { ExecuteContext } from '../../src/main/tool-registry'
import type { EngineIdentity, ModelProfile, ProviderProfile } from '../../src/shared/types'

const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'amatista-aux-usage-'))
fs.writeFileSync(path.join(workspace, 'notas.txt'), 'hola\n')
after(() => fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }))

type Reply = { status?: number; body: unknown }

/** Proveedor local: devuelve, en orden, las respuestas del guion (la ultima se repite). */
async function fakeProvider(script: Reply[]): Promise<{ endpoint: string; urls: string[]; close: () => Promise<void> }> {
  const urls: string[] = []
  const server = http.createServer((req, res) => {
    req.on('data', () => {})
    req.on('end', () => {
      urls.push(req.url ?? '')
      const reply = script[Math.min(urls.length - 1, script.length - 1)]
      res.writeHead(reply.status ?? 200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(reply.body))
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  return { endpoint: `http://127.0.0.1:${port}`, urls, close: () => new Promise<void>(resolve => server.close(() => resolve())) }
}

const cheapProvider = (endpoint: string, type: ProviderProfile['type']): ProviderProfile =>
  ({ id: 'barato', name: 'Modelo barato', type, authMode: 'api-key', endpoint, apiKey: 'k', enabled: true, models: [] })
const cheapModel = (runtime: ModelProfile['runtime'], model: string): ModelProfile =>
  ({ id: 'barato-m', providerId: 'barato', displayName: 'barato', model, runtime, enabled: true, capabilities: { tools: true, reasoning: false, vision: false, web: false } })

const engine: EngineIdentity = { providerId: 'principal', providerType: 'openai-compatible', modelId: 'm', modelString: 'modelo-principal', runtime: 'api', sandbox: 'workspace-write', planMode: { active: false, enforced: false } }

/** Corre explore dentro de una ejecucion en curso del chat y devuelve el resultado y sus eventos aux_usage. */
async function exploreInRun(chatId: string, provider: ProviderProfile, model: ModelProfile, taskId: string | null = null) {
  ensureChatSession({ id: chatId, title: chatId, workspacePath: workspace, workspaceName: 'ws' })
  const run = beginRun(chatId, engine, taskId)
  const ctx = { workspace, sandbox: 'workspace-write', sessionId: chatId, confirm: async () => true, resolveExploreModel: () => ({ provider, model }) } as unknown as ExecuteContext
  const result = await toolRegistry.execute('explore', { task: 'decime que hay en el workspace' }, ctx)
  endRun(run, 'terminado')
  const aux = listRunEvents(run.runId).filter(event => event.kind === 'aux_usage').map(event => event.payload)
  return { result, aux, runId: run.runId }
}

// ---------------------------------------------------------------------------------------------------------------

test('explore (Messages API): dos vueltas con herramienta; el consumo suma las dos respuestas y queda en la ejecucion', async (t) => {
  const fake = await fakeProvider([
    { body: { content: [{ type: 'tool_use', id: 'toolu_1', name: 'list_dir', input: { path: '.' } }], usage: { input_tokens: 120, output_tokens: 30, cache_read_input_tokens: 40 } } },
    { body: { content: [{ type: 'text', text: 'Hay un notas.txt.' }], usage: { input_tokens: 300, output_tokens: 80 } } }
  ])
  t.after(() => fake.close())
  const { result, aux } = await exploreInRun('chat-e41-messages', cheapProvider(fake.endpoint, 'anthropic'), cheapModel('anthropic-api', 'modelo-barato'))
  assert.equal(result.ok, true, result.output)
  assert.equal(fake.urls.length, 2)
  assert.equal(aux.length, 1, 'un registro por uso de explore')
  const [entry] = aux
  assert.deepEqual([entry.purpose, entry.providerId, entry.modelId, entry.runtime, entry.responses], ['explore', 'barato', 'barato-m', 'anthropic-api', 2])
  assert.ok(typeof entry.durationMs === 'number' && entry.durationMs >= 0)
  assert.equal(entry.failed, undefined)
  assert.deepEqual(entry.usage, {
    inputTokens: 420, outputTokens: 110, cachedTokens: 40, totalTokens: 530,
    tokenSource: 'reported', costSource: 'unknown', sources: ['explore:anthropic-api:usage']
  })
})

test('explore (Responses y generateContent): el formato de uso de cada API', async (t) => {
  const foundry = await fakeProvider([{ body: { output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Listo.' }] }], usage: { input_tokens: 50, output_tokens: 10, total_tokens: 60, input_tokens_details: { cached_tokens: 5 } } } }])
  const gemini = await fakeProvider([{ body: { candidates: [{ content: { role: 'model', parts: [{ text: 'Listo.' }] } }], usageMetadata: { promptTokenCount: 70, candidatesTokenCount: 15, totalTokenCount: 85 } } }])
  t.after(async () => { await foundry.close(); await gemini.close() })
  const f = await exploreInRun('chat-e41-responses', cheapProvider(foundry.endpoint, 'foundry'), cheapModel('foundry', 'deployment-barato'))
  assert.deepEqual([f.aux[0].usage.inputTokens, f.aux[0].usage.outputTokens, f.aux[0].usage.cachedTokens, f.aux[0].usage.totalTokens], [50, 10, 5, 60])
  assert.deepEqual(f.aux[0].usage.sources, ['explore:foundry:usage'])
  const g = await exploreInRun('chat-e41-gemini', cheapProvider(gemini.endpoint, 'google'), cheapModel('gemini-api', 'gemini-3-flash-preview'))
  assert.deepEqual([g.aux[0].usage.inputTokens, g.aux[0].usage.outputTokens, g.aux[0].usage.totalTokens], [70, 15, 85])
})

test('explore: un proveedor que no informa consumo queda desconocido explicito (nunca 0); uno que informa a medias lo dice', async (t) => {
  const silent = await fakeProvider([{ body: { content: [{ type: 'text', text: 'Listo.' }] } }])
  const half = await fakeProvider([
    { body: { content: [{ type: 'tool_use', id: 'toolu_1', name: 'list_dir', input: { path: '.' } }] } },
    { body: { content: [{ type: 'text', text: 'Listo.' }], usage: { input_tokens: 10, output_tokens: 2 } } }
  ])
  t.after(async () => { await silent.close(); await half.close() })
  const s = await exploreInRun('chat-e41-mudo', cheapProvider(silent.endpoint, 'anthropic'), cheapModel('anthropic-api', 'm'))
  assert.deepEqual(s.aux[0].usage, { tokenSource: 'unknown', costSource: 'unknown', sources: [] })
  assert.equal(s.aux[0].responses, 1)
  const h = await exploreInRun('chat-e41-medias', cheapProvider(half.endpoint, 'anthropic'), cheapModel('anthropic-api', 'm'))
  assert.deepEqual(h.aux[0].usage.sources, ['explore:anthropic-api:usage (1 de 2 respuestas)'])
  assert.equal(h.aux[0].usage.totalTokens, 12)
})

test('explore que falla a mitad de camino: lo consumido hasta ahi igual queda, marcado como fallido', async (t) => {
  const fake = await fakeProvider([
    { body: { content: [{ type: 'tool_use', id: 'toolu_1', name: 'list_dir', input: { path: '.' } }], usage: { input_tokens: 90, output_tokens: 20 } } },
    { status: 500, body: { type: 'error', error: { type: 'api_error', message: 'Internal server error' } } }
  ])
  t.after(() => fake.close())
  const { result, aux } = await exploreInRun('chat-e41-falla', cheapProvider(fake.endpoint, 'anthropic'), cheapModel('anthropic-api', 'm'))
  assert.equal(result.ok, false, 'el turno principal recibe el error de explore, no se corta')
  assert.deepEqual([aux[0].failed, aux[0].responses, aux[0].usage.totalTokens], [true, 1, 110])
})

test('explore fuera de una ejecucion (sin turno en curso): no rompe y no registra nada', async (t) => {
  const fake = await fakeProvider([{ body: { content: [{ type: 'text', text: 'Listo.' }], usage: { input_tokens: 1, output_tokens: 1 } } }])
  t.after(() => fake.close())
  const ctx = { workspace, sandbox: 'workspace-write', sessionId: 'chat-e41-sin-turno', confirm: async () => true, resolveExploreModel: () => ({ provider: cheapProvider(fake.endpoint, 'anthropic'), model: cheapModel('anthropic-api', 'm') }) } as unknown as ExecuteContext
  const result = await toolRegistry.execute('explore', { task: 'x' }, ctx)
  assert.equal(result.ok, true)
})

test('compactacion (Chat Completions): corre despues del turno y su consumo queda en la ejecucion que la disparo', async (t) => {
  const chatId = 'chat-e41-compactacion'
  ensureChatSession({ id: chatId, title: chatId, workspacePath: workspace, workspaceName: 'ws' })
  for (let i = 0; i < 3; i++) {
    saveChatMessage({ id: `msg_e41_${i}`, chatId, role: i % 2 === 0 ? 'user' : 'assistant', text: `${'contexto largo '.repeat(700)} ${i}` })
  }
  const fake = await fakeProvider([{ body: {
    choices: [{ message: { role: 'assistant', content: JSON.stringify({ summary: 'Resumen de prueba.', topics: {} }) } }],
    usage: { prompt_tokens: 2100, completion_tokens: 90, total_tokens: 2190 }
  } }])
  t.after(() => fake.close())
  const run = beginRun(chatId, engine)
  endRun(run, 'terminado') // la compactacion corre en segundo plano, con el turno ya cerrado
  const provider = cheapProvider(fake.endpoint, 'openai-compatible')
  await maybeCompactChatInBackground({ chatId, settings: { providers: [] }, fallbackProvider: provider, fallbackModel: cheapModel('openai-chat', 'modelo-barato'), runId: run.runId })
  assert.equal(fake.urls.length, 1, 'una llamada de compactacion')
  assert.equal(getChatSummaryState(chatId)?.summary, 'Resumen de prueba.', 'la compactacion funciono igual que antes')
  const aux = listRunEvents(run.runId).filter(event => event.kind === 'aux_usage').map(event => event.payload)
  assert.equal(aux.length, 1)
  assert.deepEqual([aux[0].purpose, aux[0].runtime, aux[0].responses], ['compaction', 'openai-chat', 1])
  assert.deepEqual([aux[0].usage.inputTokens, aux[0].usage.outputTokens, aux[0].usage.totalTokens, aux[0].usage.sources[0]], [2100, 90, 2190, 'compaction:openai-chat:usage'])
})

test('la tarjeta de la tarea muestra el consumo del modelo barato de cada ejecucion, aparte del principal', async (t) => {
  const fake = await fakeProvider([{ body: { content: [{ type: 'text', text: 'Listo.' }], usage: { input_tokens: 7, output_tokens: 3 } } }])
  t.after(() => fake.close())
  const task = createTask({ title: 'Con explore', contract: { objective: 'x', constraints: [], authorizedResources: { workspaces: [workspace] }, acceptance: [], evidenceRequired: [] } })
  await exploreInRun('chat-e41-tarea', cheapProvider(fake.endpoint, 'anthropic'), cheapModel('anthropic-api', 'm'), task.id)
  const [run] = getTaskDetail(task.id)!.runs
  assert.equal(run.auxiliaryUsage.length, 1)
  assert.deepEqual([run.auxiliaryUsage[0].purpose, run.auxiliaryUsage[0].usage.totalTokens], ['explore', 10])
})
