// E1.4 (docs/_arch/evolucion/CONTRACT_E1_EJECUCION_CONFIABLE.md §3.2): main guarda lo que produce un turno, aunque
// ningun panel muestre el chat. Antes, el texto del asistente lo guardaba SOLO el renderer al recibir los eventos: un
// turno en segundo plano vivia en el eventLog (en memoria) y se perdia si la app se cerraba antes de mostrarlo.
//
// Todo con un turno SIN panel (los eventos quedan en el eventLog y nadie los guarda salvo main). Runtimes falsos en el
// borde (API, DeepSeek PWA, Codex); runTurnForWindow() y la base SQLite reales. Solo importa modulos que ya existian:
// corre igual contra el codigo anterior (donde falla) y contra el nuevo.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { runTurnForWindow } from '../../src/main/ipc-agent'
import { cancelSessionTurn, getSession, sessionRegistry } from '../../src/main/runtime-state'
import { ensureChatSession, loadChatSnapshot, saveChatMessage } from '../../src/main/chat-store'
import { TurnCancelledError } from '../../src/main/api-agent-runtime'
import type { DeepSeekTurnOutcome } from '../../src/main/deepseek-pwa-stream'
import type { ChatAttachment, ModelProfile, ProviderProfile, StoredChatMessage } from '../../src/shared/types'

const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'amatista-turn-output-'))
process.env.AMATISTA_DEEPSEEK_PWA_THERMOMETER_FILE = path.join(workspace, 'termometro-del-test.json')
process.env.AMATISTA_TURN_OUTPUT_CHECKPOINT_MS = '40'
after(() => fs.rmSync(workspace, { recursive: true, force: true }))

const stored = (chatId: string): StoredChatMessage[] => loadChatSnapshot().messages[chatId] ?? []
const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))
const lastEvent = (chatId: string, method: string) =>
  [...getSession(chatId).eventLog].reverse().find(ev => ev.payload.method === method)?.payload.params as Record<string, unknown> | undefined

const apiProvider: ProviderProfile = { id: 'api', name: 'API (prueba)', type: 'anthropic', authMode: 'api-key', enabled: true, models: [] }
const apiModel: ModelProfile = { id: 'api-m', providerId: 'api', displayName: 'Modelo API', model: 'modelo-api', runtime: 'anthropic-api', enabled: true, capabilities: { tools: true, reasoning: false, vision: false, web: false } }
const pwaProvider: ProviderProfile = { id: 'pwa', name: 'DeepSeek PWA (prueba)', type: 'deepseek-pwa', authMode: 'subscription', enabled: true, models: [] }
const pwaModel: ModelProfile = { id: 'pwa-m', providerId: 'pwa', displayName: 'DeepSeek (sesion web)', model: 'deepseek-web', runtime: 'deepseek-pwa', enabled: true, capabilities: { tools: true, reasoning: false, vision: false, web: false } }
const codexProvider: ProviderProfile = { id: 'codex', name: 'Codex (prueba)', type: 'openai-codex', authMode: 'subscription', enabled: true, models: [] }
const codexModel: ModelProfile = { id: 'codex-m', providerId: 'codex', displayName: 'Codex', model: 'gpt-codex', runtime: 'codex', enabled: true, capabilities: { tools: true, reasoning: true, vision: false, web: false } } as ModelProfile

function base(chatId: string) {
  ensureChatSession({ id: chatId, title: `Salida ${chatId}`, workspacePath: workspace, workspaceName: 'ws' })
  const session = getSession(chatId)
  session.activeChatId = chatId
  session.activeWorkspace = workspace
  session.sandbox = 'workspace-write'
  session.eventLog = []
  return session
}
function connectApi(chatId: string, send: (text: string, ctx: unknown, signal: AbortSignal) => Promise<{ text: string; attachments?: ChatAttachment[] }>) {
  const session = base(chatId)
  session.activeRuntime = 'anthropic-api'
  session.provider = apiProvider
  session.model = apiModel
  session.apiRuntime = { send } as unknown as typeof session.apiRuntime
  return session
}
function outcome(partial: Partial<DeepSeekTurnOutcome>): DeepSeekTurnOutcome {
  return { httpStatus: 200, status: 'FINISHED', responseText: '', thinkText: '', recognized: true, errors: [], networkError: null, cancelledByUser: false, inactivityTimeout: false, unrecognizedSamples: [], ...partial }
}
function connectPwa(chatId: string, pwa: unknown) {
  const session = base(chatId)
  session.activeRuntime = 'deepseek-pwa'
  session.provider = pwaProvider
  session.model = pwaModel
  session.pwaRuntime = pwa as typeof session.pwaRuntime
  return session
}
const api = { text: 'hola', providerId: 'api', modelId: 'api-m', sandbox: 'workspace-write' as const }
const pwa = { text: 'hola', providerId: 'pwa', modelId: 'pwa-m', sandbox: 'workspace-write' as const }

test('turno API sin panel: el texto queda en la base con el mismo id que viaja en el evento, y el guardado del renderer no duplica', async (t) => {
  const chatId = 'chat-e14-api'
  t.after(() => sessionRegistry.delete(chatId))
  connectApi(chatId, async () => ({ text: '  Respuesta completa.  ' }))
  await runTurnForWindow(chatId, api)

  const itemId = String(lastEvent(chatId, 'item/agentMessage/delta')?.itemId)
  const messages = stored(chatId)
  assert.deepEqual(messages.map(m => [m.id, m.role, m.text]), [[itemId, 'assistant', 'Respuesta completa.']])
  assert.deepEqual([messages[0].providerId, messages[0].modelId, messages[0].runtime], ['api', 'api-m', 'anthropic-api'], 'motor de la sesion')
  // Lo que hace el renderer al mostrar ese evento: mismo id -> mismo mensaje.
  saveChatMessage({ id: itemId, chatId, role: 'assistant', text: 'Respuesta completa.' })
  assert.equal(stored(chatId).length, 1, 'doble escritura sin duplicados')
})

test('turno API con imagenes generadas: los adjuntos quedan guardados con el mensaje', async (t) => {
  const chatId = 'chat-e14-adjuntos'
  t.after(() => sessionRegistry.delete(chatId))
  const image = { id: 'adj-e14', name: 'imagen.png', path: path.join(workspace, 'imagen.png'), mimeType: 'image/png', size: 10, kind: 'image', origin: 'generated' } as ChatAttachment
  connectApi(chatId, async () => ({ text: 'Aca esta la imagen.', attachments: [image] }))
  await runTurnForWindow(chatId, api)
  assert.deepEqual(stored(chatId)[0].attachments?.map(a => a.id), ['adj-e14'])
})

test('turno API cancelado: el parcial queda guardado con la marca, bajo el id que main manda en turn/cancelled', async (t) => {
  const chatId = 'chat-e14-api-cancel'
  t.after(() => sessionRegistry.delete(chatId))
  connectApi(chatId, (_text, _ctx, signal) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(new TurnCancelledError('Iba por la mitad')))
  }))
  const turn = runTurnForWindow(chatId, api)
  try { await sleep(10) } finally { cancelSessionTurn(chatId) }
  await turn

  const cancelled = lastEvent(chatId, 'turn/cancelled')
  const messages = stored(chatId)
  assert.equal(messages.length, 1)
  assert.equal(messages[0].text, 'Iba por la mitad\n\n_[Detenido por el usuario]_')
  assert.equal(messages[0].id, cancelled?.itemId, 'el renderer usa el mismo id para el parcial')
})

test('DeepSeek PWA en streaming: lo recibido se guarda mientras el turno sigue, y el final lo reemplaza', async (t) => {
  const chatId = 'chat-e14-stream'
  t.after(() => sessionRegistry.delete(chatId))
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  connectPwa(chatId, {
    hasRemoteConversation: () => true,
    async send(_text: string, options: { onResponse: (t: string) => void }) {
      options.onResponse('Primera parte ')
      await gate
      options.onResponse('y segunda parte.')
      return { outcome: outcome({ responseText: 'Primera parte y segunda parte.' }), remoteSessionId: 'eeeeeeee-0000-0000-0000-000000000001', title: null, thinkingEnabledConfirmed: null }
    },
    async cancelTurn() {}, stop() {}, setPlacement() {}
  })
  const turn = runTurnForWindow(chatId, pwa)
  try {
    await sleep(300) // el coalescedor (120 ms) + el guardado en streaming (40 ms en esta prueba)
    assert.deepEqual(stored(chatId).map(m => m.text), ['Primera parte '], 'el parcial ya esta en la base con el turno en curso')
  } finally {
    release()
  }
  await turn
  assert.deepEqual(stored(chatId).map(m => m.text), ['Primera parte y segunda parte.'], 'un solo mensaje, con el texto final')
})

test('DeepSeek PWA con error a mitad de respuesta: lo recibido hasta ahi no se pierde', async (t) => {
  const chatId = 'chat-e14-stream-error'
  t.after(() => sessionRegistry.delete(chatId))
  connectPwa(chatId, {
    hasRemoteConversation: () => true,
    async send(_text: string, options: { onResponse: (t: string) => void }) {
      options.onResponse('Lo que alcanzo a escribir')
      await sleep(200)
      return { outcome: outcome({ responseText: 'Lo que alcanzo a escribir', networkError: 'conexion cortada' }), remoteSessionId: 'eeeeeeee-0000-0000-0000-000000000002', title: null, thinkingEnabledConfirmed: null }
    },
    async cancelTurn() {}, stop() {}, setPlacement() {}
  })
  await assert.rejects(runTurnForWindow(chatId, pwa), /conexion cortada/)
  assert.deepEqual(stored(chatId).map(m => m.text), ['Lo que alcanzo a escribir'])
})

test('Codex: el texto se guarda con el id de turno del protocolo (el mismo que usa el renderer)', async (t) => {
  const chatId = 'chat-e14-codex'
  t.after(() => sessionRegistry.delete(chatId))
  const session = base(chatId)
  class FakeCodex extends EventEmitter {
    async sendTurn(): Promise<void> {
      setTimeout(() => {
        this.emit('notification', { method: 'item/agentMessage/delta', params: { turnId: 'turn-codex-1', itemId: 'item-1', delta: 'Hecho ' } })
        this.emit('notification', { method: 'item/agentMessage/delta', params: { turnId: 'turn-codex-1', itemId: 'item-1', delta: 'en Codex.' } })
        this.emit('notification', { method: 'turn/completed', params: { turn: { id: 'turn-codex-1' } } })
      }, 5)
    }
    stop(): void {}
  }
  session.activeRuntime = 'codex'
  session.provider = codexProvider
  session.model = codexModel
  session.codexClient = new FakeCodex() as unknown as typeof session.codexClient
  session.activeThreadId = 'thread-1'
  await runTurnForWindow(chatId, { text: 'hola', providerId: 'codex', modelId: 'codex-m', sandbox: 'workspace-write' })
  assert.deepEqual(stored(chatId).map(m => [m.id, m.text]), [['turn-codex-1', 'Hecho en Codex.']])
})

test('turno que inicia main (send_to_window, parallel_ask): el pedido queda como mensaje de usuario del chat destino, antes de la respuesta', async (t) => {
  const chatId = 'chat-e14-injected'
  t.after(() => sessionRegistry.delete(chatId))
  connectApi(chatId, async () => ({ text: 'Respuesta al pedido.' }))
  await runTurnForWindow(chatId, { ...api, text: 'Revisa el archivo X', injectedBy: { fromLabel: 'Chat de origen' } } as Parameters<typeof runTurnForWindow>[1])
  const messages = stored(chatId)
  assert.deepEqual(messages.map(m => [m.role, m.text]), [['user', 'Revisa el archivo X'], ['assistant', 'Respuesta al pedido.']])
  assert.equal(messages[0].crossWindow?.direction, 'received')
  assert.equal(messages[0].crossWindow?.windowLabel, 'Chat de origen')
})

test('aviso del respaldo de tiempo de main: queda guardado con el id que viaja en el evento', async (t) => {
  const chatId = 'chat-e14-backstop'
  process.env.AMATISTA_MAIN_BACKSTOP_MS = '60'
  t.after(() => { delete process.env.AMATISTA_MAIN_BACKSTOP_MS; sessionRegistry.delete(chatId) })
  connectApi(chatId, (_text, _ctx, signal) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(new TurnCancelledError('')))
  }))
  await runTurnForWindow(chatId, api) // el respaldo (60 ms) cancela el turno colgado
  const error = lastEvent(chatId, 'error')
  const notice = stored(chatId).find(m => m.role === 'system')
  assert.ok(notice, 'el aviso quedo en la base')
  assert.equal(notice!.id, error?.messageId, 'el renderer reutiliza ese id')
  assert.equal(notice!.text, `ERROR AGENTE: ${String(error?.error)}`, 'mismo texto que muestra el renderer')
})
