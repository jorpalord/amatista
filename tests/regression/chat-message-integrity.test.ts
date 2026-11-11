// E1.2 (docs/_arch/evolucion/CONTRACT_E1_EJECUCION_CONFIABLE.md §2.2, §3.1): integridad de los mensajes guardados.
// (1) chat_messages.id es clave GLOBAL y el upsert pisaba el texto aunque el id fuera de otro chat; (2) las
// escrituras de un mensaje (mensaje, adjuntos, updated_at) no iban en una transaccion; (3) main armaba los ids del
// asistente con `${runtime}-${Date.now()}`, que choca entre 2 turnos que terminan en el mismo milisegundo.
//
// saveChatMessage() real contra la base SQLite real del storage aislado de este archivo (_support/run.cjs), y
// runTurnForWindow() real con 2 runtimes API falsos que terminan a la vez.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ensureChatSession, loadChatSnapshot, saveChatMessage } from '../../src/main/chat-store'
import { runTurnForWindow } from '../../src/main/ipc-agent'
import { getSession, sessionRegistry } from '../../src/main/runtime-state'
import type { ChatAttachment, ModelProfile, ProviderProfile } from '../../src/shared/types'

const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'amatista-e12-'))
after(() => fs.rmSync(workspace, { recursive: true, force: true }))

function messagesOf(chatId: string) {
  return loadChatSnapshot().messages[chatId] ?? []
}

function attachment(id: string): ChatAttachment {
  return { id, name: `${id}.txt`, path: `C:/tmp/${id}.txt`, mimeType: 'text/plain', size: 3, kind: 'text' } as ChatAttachment
}

test('un id que ya es de otro chat se rechaza en vez de pisar el mensaje de ese chat', () => {
  ensureChatSession({ id: 'chat-e12-a', title: 'E1.2 A' })
  ensureChatSession({ id: 'chat-e12-b', title: 'E1.2 B' })
  saveChatMessage({ id: 'msg-compartido', chatId: 'chat-e12-a', role: 'assistant', text: 'respuesta del chat A' })
  assert.throws(
    () => saveChatMessage({ id: 'msg-compartido', chatId: 'chat-e12-b', role: 'assistant', text: 'respuesta del chat B' }),
    /ya pertenece a otro chat/
  )
  assert.deepEqual(messagesOf('chat-e12-a').map(m => m.text), ['respuesta del chat A'], 'el chat A conserva su texto')
  assert.deepEqual(messagesOf('chat-e12-b'), [], 'el chat B no recibe una fila ajena')
})

test('control: el mismo id en el MISMO chat se sigue actualizando (los deltas del streaming)', () => {
  ensureChatSession({ id: 'chat-e12-c', title: 'E1.2 C' })
  saveChatMessage({ id: 'msg-stream', chatId: 'chat-e12-c', role: 'assistant', text: 'Hola' })
  saveChatMessage({ id: 'msg-stream', chatId: 'chat-e12-c', role: 'assistant', text: 'Hola, mundo' })
  assert.deepEqual(messagesOf('chat-e12-c').map(m => m.text), ['Hola, mundo'])
})

test('un adjunto rechazado deshace todo el guardado: no queda un mensaje a medias', () => {
  ensureChatSession({ id: 'chat-e12-d', title: 'E1.2 D' })
  saveChatMessage({ id: 'msg-con-adjunto', chatId: 'chat-e12-d', role: 'user', text: 'con adjunto', attachments: [attachment('adj-1')] })
  // Otro mensaje intenta guardar un adjunto con el MISMO id (clave primaria): la insercion del adjunto falla.
  assert.throws(() => saveChatMessage({ id: 'msg-roto', chatId: 'chat-e12-d', role: 'user', text: 'no deberia quedar', attachments: [attachment('adj-1')] }))
  const messages = messagesOf('chat-e12-d')
  assert.deepEqual(messages.map(m => m.id), ['msg-con-adjunto'], 'el mensaje fallido no quedo guardado a medias')
  assert.deepEqual(messages[0].attachments?.map(a => a.id), ['adj-1'], 'el adjunto original sigue intacto')
})

test('2 turnos del mismo runtime que terminan en el mismo instante generan ids de mensaje distintos', async (t) => {
  const provider: ProviderProfile = { id: 'api', name: 'API (prueba)', type: 'anthropic', authMode: 'api-key', enabled: true, models: [] }
  const model: ModelProfile = { id: 'api-m', providerId: 'api', displayName: 'Modelo API', model: 'modelo-api', runtime: 'anthropic-api', enabled: true, capabilities: { tools: true, reasoning: false, vision: false, web: false } }
  // Los 2 runtimes falsos responden en el MISMO tick: los 2 turnos arman su id de mensaje casi en el mismo instante.
  let releaseBoth!: () => void
  const gate = new Promise<void>(resolve => { releaseBoth = resolve })
  const chats = ['chat-e12-p1', 'chat-e12-p2']
  t.after(() => { for (const chatId of chats) sessionRegistry.delete(chatId) })
  for (const chatId of chats) {
    const session = getSession(chatId)
    session.activeRuntime = 'anthropic-api'
    session.activeChatId = chatId
    session.activeWorkspace = workspace
    session.provider = provider
    session.model = model
    session.apiRuntime = { send: async () => { await gate; return { text: `respuesta de ${chatId}` } } } as unknown as typeof session.apiRuntime
    session.eventLog = []
  }
  const turns = chats.map(chatId => runTurnForWindow(chatId, { text: 'hola', providerId: 'api', modelId: 'api-m', sandbox: 'danger-full-access' }))
  releaseBoth()
  await Promise.all(turns)
  const ids = chats.map(chatId => {
    const delta = getSession(chatId).eventLog.find(ev => ev.payload.method === 'item/agentMessage/delta')
    return String((delta?.payload.params as { itemId?: string } | undefined)?.itemId)
  })
  for (const id of ids) assert.match(id, /^msg_[0-9a-f-]{36}$/)
  assert.notEqual(ids[0], ids[1], 'cada turno tiene su propio id de mensaje')
})
