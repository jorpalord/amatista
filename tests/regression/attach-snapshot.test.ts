// E1.5 (docs/_arch/evolucion/CONTRACT_E1_EJECUCION_CONFIABLE.md §3.3): al empezar a mostrar un chat, el panel ya no
// recibe una lista de eventos para reproducir sino una FOTO: los mensajes leidos de la base (main guarda la salida de
// los turnos, E1.4) y el estado vivo. Cada evento de sesion trae `chatId` y `eventSeq`; la interfaz descarta lo que ya
// esta reflejado y encola lo que llega mientras espera la foto (src/shared/session-event-gate.ts).
//
// Protege: (1) cambiar de chat mientras llega la respuesta del attach no pierde nada (antes main ya habia vaciado el
// eventLog y la interfaz descartaba los eventos -- App.tsx, attachToChat); (2) reconectar no duplica mensajes;
// (3) los avisos de sistema de un evento en segundo plano quedan guardados (antes solo los creaba la interfaz al
// reproducir el evento); (4) la foto trae el turno en curso con sus pasos, la herramienta corriendo y los pedidos
// pendientes. Codigo real de punta a punta (runTurnForWindow, sendToChatWindow, attachPanelToChat, la base SQLite)
// con piezas falsas solo en el borde: la ventana (captura lo que main manda) y los runtimes.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ipcMain, type BrowserWindow } from 'electron'
import { registerAgentIpc, runTurnForWindow } from '../../src/main/ipc-agent'
import {
  attachPanelToChat,
  cancelSessionTurn,
  detachPanelFromChat,
  getSession,
  requestSessionToolApproval,
  sendSessionEvent,
  sessionRegistry,
  setMainWindow,
  wireCodex
} from '../../src/main/runtime-state'
import { ensureChatSession, loadChatMessages } from '../../src/main/chat-store'
import { TurnCancelledError } from '../../src/main/api-agent-runtime'
import { SessionEventGate } from '../../src/shared/session-event-gate'
import type { DeepSeekTurnOutcome } from '../../src/main/deepseek-pwa-stream'
import type { ModelProfile, ProviderProfile, StoredChatMessage } from '../../src/shared/types'

const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'amatista-attach-snapshot-'))
process.env.AMATISTA_DEEPSEEK_PWA_THERMOMETER_FILE = path.join(workspace, 'termometro-del-test.json')
process.env.AMATISTA_TURN_OUTPUT_CHECKPOINT_MS = '40'
after(() => fs.rmSync(workspace, { recursive: true, force: true }))

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))
registerAgentIpc()
const ipcHandler = (channel: string) =>
  (ipcMain as unknown as { __handlers: Map<string, (...args: unknown[]) => unknown> }).__handlers.get(channel)!

// ---- ventana falsa: lo que main le manda en vivo a un panel ----
const delivered: Array<{ channel: string; payload: Record<string, unknown> }> = []
setMainWindow({
  isDestroyed: () => false,
  webContents: {
    isDestroyed: () => false,
    send: (channel: string, payload: Record<string, unknown>) => { delivered.push({ channel, payload }) }
  }
} as unknown as BrowserWindow)

// ---- runtimes falsos ----
const apiProvider: ProviderProfile = { id: 'api', name: 'API (prueba)', type: 'anthropic', authMode: 'api-key', enabled: true, models: [] }
const apiModel: ModelProfile = { id: 'api-m', providerId: 'api', displayName: 'Modelo API', model: 'modelo-api', runtime: 'anthropic-api', enabled: true, capabilities: { tools: true, reasoning: false, vision: false, web: false } }
const pwaProvider: ProviderProfile = { id: 'pwa', name: 'DeepSeek PWA (prueba)', type: 'deepseek-pwa', authMode: 'subscription', enabled: true, models: [] }
const pwaModel: ModelProfile = { id: 'pwa-m', providerId: 'pwa', displayName: 'DeepSeek (sesion web)', model: 'deepseek-web', runtime: 'deepseek-pwa', enabled: true, capabilities: { tools: true, reasoning: false, vision: false, web: false } }
const THINK = 'Pensamiento profundo (DeepThink)'

function outcome(responseText: string): DeepSeekTurnOutcome {
  return { httpStatus: 200, status: 'FINISHED', responseText, thinkText: '', recognized: true, errors: [], networkError: null, cancelledByUser: false, inactivityTimeout: false, unrecognizedSamples: [] }
}
function base(chatId: string) {
  ensureChatSession({ id: chatId, title: `Foto ${chatId}`, workspacePath: workspace, workspaceName: 'ws' })
  const session = getSession(chatId)
  session.activeChatId = chatId
  session.activeWorkspace = workspace
  session.sandbox = 'workspace-write'
  session.eventLog = []
  return session
}
interface PwaOptions { onThinkStart?: () => void; onResponseStart?: () => void; onResponse: (t: string) => void }
function connectPwa(chatId: string, send: (text: string, options: PwaOptions) => Promise<string>) {
  const session = base(chatId)
  session.activeRuntime = 'deepseek-pwa'
  session.provider = pwaProvider
  session.model = pwaModel
  session.pwaRuntime = {
    hasRemoteConversation: () => true,
    async send(text: string, options: PwaOptions) {
      const reply = await send(text, options)
      return { outcome: outcome(reply), remoteSessionId: 'aaaaaaaa-0000-0000-0000-000000000015', title: null, thinkingEnabledConfirmed: null }
    },
    async cancelTurn() {}, stop() {}, setPlacement() {}
  } as unknown as typeof session.pwaRuntime
  return session
}
function connectApi(chatId: string, send: (text: string, ctx: unknown, signal: AbortSignal) => Promise<{ text: string }>) {
  const session = base(chatId)
  session.activeRuntime = 'anthropic-api'
  session.provider = apiProvider
  session.model = apiModel
  session.apiRuntime = { send } as unknown as typeof session.apiRuntime
  return session
}
const pwa = { text: 'hola', providerId: 'pwa', modelId: 'pwa-m', sandbox: 'workspace-write' as const }
const api = { text: 'hola', providerId: 'api', modelId: 'api-m', sandbox: 'workspace-write' as const }

/** Modelo minimo de lo que hace la interfaz con los eventos de texto (App.tsx, handleAgentEvent). */
function applyToMessages(messages: Array<{ id: string; text: string }>, payload: Record<string, unknown>): void {
  const params = (payload.params ?? {}) as Record<string, unknown>
  const id = String(params.itemId ?? '')
  if (payload.method === 'item/agentMessage/delta') {
    const found = messages.find(m => m.id === id)
    if (found) found.text += String(params.delta)
    else messages.push({ id, text: String(params.delta).trim() })
  } else if (payload.method === 'item/completed') {
    const text = String(((params.item ?? {}) as Record<string, unknown>).text ?? '').trim()
    const found = messages.find(m => m.id === id)
    if (found) found.text = text
    else messages.push({ id, text })
  }
}

// ---------------------------------------------------------------------------------------------------------------
// La puerta de la interfaz (modulo puro)
// ---------------------------------------------------------------------------------------------------------------

test('puerta: reconectar no duplica -- lo ya reflejado en la foto se descarta y lo posterior se aplica una sola vez', () => {
  const gate = new SessionEventGate()
  const applied: number[] = []
  const offer = (seq: number) => gate.offer({ chatId: 'A', eventSeq: seq }, () => applied.push(seq))
  for (const seq of [1, 2, 3]) assert.equal(offer(seq), 'applied')

  const ticket = gate.beginAttach('A')
  // Eventos en vuelo de antes del attach (ya estan en la foto) y nuevos, mezclados y fuera de orden.
  for (const seq of [5, 2, 3, 4, 6]) assert.equal(offer(seq), 'queued')
  assert.equal(gate.completeAttach(ticket, 4), 2, 'solo los posteriores a la foto (5 y 6)')
  assert.deepEqual(applied, [1, 2, 3, 5, 6], 'en orden y sin repetir')

  assert.equal(offer(6), 'dropped', 'el mismo evento otra vez')
  assert.equal(offer(5), 'dropped')
  assert.equal(offer(7), 'applied')
})

test('puerta: cambiar de chat mientras llega la foto descarta lo del chat viejo sin tocar el attach nuevo', () => {
  const gate = new SessionEventGate()
  const applied: string[] = []
  const offer = (chatId: string, seq: number) => gate.offer({ chatId, eventSeq: seq }, () => applied.push(`${chatId}${seq}`))

  const ticketA = gate.beginAttach('A')
  assert.equal(offer('A', 10), 'queued')
  const ticketB = gate.beginAttach('B') // el usuario ya cambio a B
  assert.equal(offer('B', 11), 'queued')
  gate.abandonAttach(ticketA) // llega la foto de A: el panel ya muestra B
  assert.equal(offer('B', 12), 'queued', 'el attach de B sigue esperando su foto')
  gate.completeAttach(ticketB, 11)
  assert.deepEqual(applied, ['B12'], 'nada de A en el chat nuevo; de B, solo lo posterior a su foto')
})

test('puerta: un payload sin numero pasa directo, y si el attach falla lo encolado se aplica (mejor esfuerzo)', () => {
  const gate = new SessionEventGate()
  const applied: string[] = []
  assert.equal(gate.offer({ active: true }, () => applied.push('sin-numero')), 'applied')
  const ticket = gate.beginAttach('A')
  gate.offer({ chatId: 'A', eventSeq: 3 }, () => applied.push('A3'))
  gate.failAttach(ticket)
  assert.deepEqual(applied, ['sin-numero', 'A3'])
  assert.equal(gate.offer({ chatId: 'A', eventSeq: 3 }, () => applied.push('otra vez')), 'dropped')
})

// ---------------------------------------------------------------------------------------------------------------
// Main: la foto
// ---------------------------------------------------------------------------------------------------------------

test('turno en segundo plano: la foto trae el texto y los pasos desde la base, y cambiar de chat durante el attach no pierde nada', async (t) => {
  const chatId = 'chat-e15-fondo'
  const otherChatId = 'chat-e15-fondo-otro'
  const panelId = 'panel-e15-fondo'
  t.after(() => { detachPanelFromChat(panelId); sessionRegistry.delete(chatId); sessionRegistry.delete(otherChatId) })
  connectPwa(chatId, async (_text, options) => {
    options.onThinkStart?.()
    options.onResponseStart?.()
    options.onResponse('Respuesta hecha en segundo plano.')
    return 'Respuesta hecha en segundo plano.'
  })
  ensureChatSession({ id: otherChatId, title: 'Otro', workspacePath: workspace, workspaceName: 'ws' })
  await runTurnForWindow(chatId, pwa) // nadie muestra el chat: los eventos quedan en el eventLog

  const first = attachPanelToChat(panelId, chatId)
  assert.equal(getSession(chatId).eventLog.length, 0, 'el attach vacia el eventLog (igual que antes)')
  assert.deepEqual(first.messages.map(m => [m.role, m.text]), [['assistant', 'Respuesta hecha en segundo plano.']])
  assert.deepEqual(first.messages[0].toolSteps, [`${THINK} completado`], 'los pasos los guarda main con el mensaje')
  assert.equal(first.turn, null)

  // La interfaz descarta esa respuesta porque el usuario ya cambio de chat (App.tsx, attachToChat). Antes, los eventos
  // devueltos se perdian aca: main ya habia vaciado el eventLog.
  attachPanelToChat(panelId, otherChatId)
  const again = attachPanelToChat(panelId, chatId)
  assert.deepEqual(again.messages, first.messages, 'la proxima foto trae exactamente lo mismo: nada se perdio')
  assert.equal(new Set(again.messages.map(m => m.id)).size, again.messages.length, 'sin duplicados al reconectar')
})

test('attach a mitad de turno: la foto trae el parcial, los pasos y la herramienta en curso; lo posterior llega numerado y sin duplicar', async (t) => {
  const chatId = 'chat-e15-mitad'
  const panelId = 'panel-e15-mitad'
  t.after(() => { detachPanelFromChat(panelId); sessionRegistry.delete(chatId) })
  let releaseThink!: () => void
  let releaseEnd!: () => void
  const thinkGate = new Promise<void>(resolve => { releaseThink = resolve })
  const endGate = new Promise<void>(resolve => { releaseEnd = resolve })
  connectPwa(chatId, async (_text, options) => {
    options.onThinkStart?.()
    await thinkGate
    options.onResponseStart?.()
    options.onResponse('Primera parte ')
    await endGate
    options.onResponse('y final.')
    return 'Primera parte y final.'
  })
  const turn = runTurnForWindow(chatId, pwa)
  try {
    await sleep(30)
    const thinking = attachPanelToChat(panelId, chatId)
    assert.ok(thinking.turn, 'turno en curso')
    assert.equal(thinking.turn!.activeTool, `Ejecutando: ${THINK}`, 'herramienta corriendo: la interfaz pausa su vigilancia')
    assert.deepEqual(thinking.turn!.steps, [])
    assert.equal(thinking.turn!.outputMessageId, null, 'todavia sin texto')
    assert.equal(thinking.turn!.runId, getSession(chatId).currentRunId)
    detachPanelFromChat(panelId)

    releaseThink()
    await sleep(250) // coalescedor (120 ms) + guardado en streaming (40 ms en esta prueba)
    const partial = attachPanelToChat(panelId, chatId)
    assert.equal(partial.turn!.activeTool, null)
    assert.deepEqual(partial.turn!.steps, [`${THINK} completado`])
    assert.deepEqual(partial.messages.map(m => m.text), ['Primera parte '], 'el parcial sale de la base')
    assert.equal(partial.turn!.outputMessageId, partial.messages[0].id)
    assert.equal(partial.seq, getSession(chatId).eventSeq)

    // Desde aca el panel muestra el chat: los eventos le llegan en vivo.
    delivered.length = 0
    releaseEnd()
    await turn
    const live = delivered.filter(d => d.payload.chatId === chatId)
    assert.ok(live.length > 0)
    const seqs = live.map(d => Number(d.payload.eventSeq))
    assert.ok(seqs.every(seq => seq > partial.seq), 'todo lo posterior a la foto trae un numero mayor')
    assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b), 'en orden')
    assert.equal(new Set(seqs).size, seqs.length, 'numeros unicos')

    // Lo que hace la interfaz: parte de la foto, aplica los eventos por la puerta. Y una reconexion que reentrega
    // todo otra vez no cambia nada.
    const shown = partial.messages.map(m => ({ id: m.id, text: m.text }))
    const gate = new SessionEventGate()
    gate.completeAttach(gate.beginAttach(chatId), partial.seq)
    const deliverAll = () => live.forEach(d => gate.offer(d.payload, () => applyToMessages(shown, d.payload)))
    deliverAll()
    deliverAll()
    const stored = loadChatMessages(chatId)
    assert.deepEqual(shown, stored.map(m => ({ id: m.id, text: m.text })), 'la pantalla coincide con la base, sin duplicados')
    assert.equal(stored[0].text, 'Primera parte y final.')
    assert.deepEqual(stored[0].toolSteps, [`${THINK} completado`])
  } finally {
    releaseThink()
    releaseEnd()
    await turn.catch(() => {})
  }
})

test('todos los eventos de sesion llevan su chat y un numero creciente, tambien los que no son agent:event', async (t) => {
  const chatId = 'chat-e15-canales'
  t.after(() => sessionRegistry.delete(chatId))
  connectApi(chatId, async () => ({ text: 'ok' }))
  await runTurnForWindow(chatId, api)
  const decision = requestSessionToolApproval(chatId, 'Leer archivo', 'notas.txt') // canal agent:toolApproval
  for (const pending of getSession(chatId).pendingToolApprovals.values()) pending.resolve(false)
  getSession(chatId).pendingToolApprovals.clear()
  await decision
  const log = getSession(chatId).eventLog
  assert.ok(log.some(ev => ev.channel === 'agent:toolApproval'))
  for (const ev of log) assert.equal(ev.payload.chatId, chatId, `${ev.channel} lleva chatId`)
  const seqs = log.map(ev => Number(ev.payload.eventSeq))
  assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b))
  assert.equal(new Set(seqs).size, seqs.length)
  assert.equal(getSession(chatId).eventSeq, seqs.at(-1))
})

test('avisos de sistema de un turno en segundo plano: los guarda main con el id que viaja en el evento', async (t) => {
  const chatId = 'chat-e15-avisos'
  t.after(() => sessionRegistry.delete(chatId))
  connectApi(chatId, (_text, _ctx, signal) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(new TurnCancelledError('')))
  }))
  const turn = runTurnForWindow(chatId, api)
  try { await sleep(10) } finally { cancelSessionTurn(chatId) }
  await turn
  sendSessionEvent(chatId, { kind: 'notification', method: 'error', params: { error: { message: 'cuota agotada' } } })

  const byId = new Map(loadChatMessages(chatId).map(m => [m.id, m]))
  const noticeOf = (method: string) => getSession(chatId).eventLog.find(ev => ev.payload.method === method)?.payload.noticeIds as Record<string, string>
  const stopped = byId.get(noticeOf('turn/cancelled').stopped)
  assert.equal(stopped?.text, 'Turno detenido por el usuario.', 'mismo texto que muestra la interfaz')
  assert.equal(stopped?.role, 'system')
  const errors = noticeOf('error')
  assert.equal(byId.get(errors.codexError)?.text, 'ERROR CODEX: cuota agotada')
  assert.equal(byId.get(errors.agentError)?.text, 'ERROR AGENTE: cuota agotada')
  assert.equal(loadChatMessages(chatId).filter(m => m.role === 'system').length, 3, 'uno por aviso, sin duplicados')
})

test('Codex: un pedido de aprobacion sin responder sigue en la foto, con su aviso guardado; al responder se va', async (t) => {
  const chatId = 'chat-e15-codex'
  const panelId = 'panel-e15-codex'
  t.after(() => { detachPanelFromChat(panelId); sessionRegistry.delete(chatId) })
  const session = base(chatId)
  const replies: Array<[number | string, unknown]> = []
  class FakeCodex extends EventEmitter {
    respondToServerRequest(id: number | string, result: unknown): void { replies.push([id, result]) }
    stop(): void {}
  }
  const client = new FakeCodex()
  session.codexClient = client as unknown as typeof session.codexClient
  wireCodex(chatId, client as unknown as Parameters<typeof wireCodex>[1])
  client.emit('serverRequest', { id: 41, method: 'item/commandExecution/requestApproval', params: { command: 'npm test' } })

  // Antes el pedido solo vivia en el eventLog: si la interfaz descartaba esa reproduccion, la aprobacion desaparecia
  // y el turno de Codex quedaba esperando una respuesta que nadie podia dar.
  const snapshot = attachPanelToChat(panelId, chatId)
  assert.deepEqual(snapshot.pendingServerRequest, { requestId: 41, method: 'item/commandExecution/requestApproval', params: { command: 'npm test' } })
  assert.deepEqual(snapshot.messages.map(m => [m.role, m.text]), [['system', 'El agente requiere aprobacion: item/commandExecution/requestApproval']])
  assert.deepEqual(attachPanelToChat(panelId, chatId).pendingServerRequest?.requestId, 41, 'sigue ahi en cada reconexion')

  await ipcHandler('agent:reply')(undefined, { panelId, requestId: 41, result: { decision: 'accept' } })
  assert.deepEqual(replies, [[41, { decision: 'accept' }]])
  assert.equal(attachPanelToChat(panelId, chatId).pendingServerRequest, null, 'respondido: ya no esta pendiente')
})

test('una aprobacion de herramienta pedida en segundo plano esta en la foto con su detalle, hasta que se responde', async (t) => {
  const chatId = 'chat-e15-aprobacion'
  const panelId = 'panel-e15-aprobacion'
  t.after(() => { detachPanelFromChat(panelId); sessionRegistry.delete(chatId) })
  base(chatId)
  const decision = requestSessionToolApproval(chatId, 'Ejecutar comando', 'npm run build')
  const snapshot = attachPanelToChat(panelId, chatId)
  assert.equal(snapshot.pendingApprovals.length, 1)
  const [pending] = snapshot.pendingApprovals
  assert.deepEqual([pending.title, pending.detail, pending.kind, pending.allowTrust], ['Ejecutar comando', 'npm run build', 'session', true])

  await ipcHandler('agent:toolApproval:respond')(undefined, { panelId, id: pending.id, approved: true })
  assert.equal(await decision, true)
  assert.deepEqual(attachPanelToChat(panelId, chatId).pendingApprovals, [])
})
