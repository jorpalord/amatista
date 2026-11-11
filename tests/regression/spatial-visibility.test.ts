// Espacio cubico K2 (docs/_experiments/cubic-interface/DISENO_V2_PANELES_Y_XR.md, D3): solo la cara de frente del cubo
// cuenta como mirada. Un panel que deja de estar de frente sigue enganchado a su chat, pero main le aplica las mismas
// reglas que al desengancharlo: se apagan el control de escritorio (y se suelta su atajo de panico), el navegador
// integrado y la confianza de sesion, y se oculta la vista de DeepSeek. Ahi no se puede volver a prender nada, y un
// turno en curso cuenta como segundo plano.
//
// Invoca los handlers IPC reales registrados por registerAgentIpc() (stub de electron, _support/electron-stub.cjs) y
// las funciones reales de enganche -- nada de la logica esta mockeada. Solo son falsos la ventana (lo que main le
// manda a los paneles) y la vista de DeepSeek (registra donde la ubican).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { globalShortcut, ipcMain, type BrowserWindow } from 'electron'
import { registerAgentIpc } from '../../src/main/ipc-agent'
import {
  attachPanelToChat,
  COMPUTER_USE_PANIC_KEY_ACCELERATOR,
  detachPanelFromChat,
  getSession,
  sessionRegistry,
  setMainWindow,
  type SessionRuntimeState
} from '../../src/main/runtime-state'

registerAgentIpc()

// ---- ventana falsa: lo que main le manda a cada panel y a la barra de la app ----
const delivered: Array<{ channel: string; payload: Record<string, unknown> }> = []
setMainWindow({
  isDestroyed: () => false,
  webContents: {
    isDestroyed: () => false,
    send: (channel: string, payload: Record<string, unknown>) => { delivered.push({ channel, payload }) }
  }
} as unknown as BrowserWindow)

type Bounds = { x: number; y: number; width: number; height: number }

function invoke<T = { success: boolean }>(channel: string, payload: Record<string, unknown>): T {
  const handlers = (ipcMain as unknown as { __handlers: Map<string, (...args: unknown[]) => unknown> }).__handlers
  const handler = handlers.get(channel)
  assert.ok(handler, `registerAgentIpc() deberia registrar ${channel}`)
  return handler(undefined, payload) as T
}
const setVisible = (panelId: string, visible: boolean) => invoke('agent:spatialVisibility:set', { panelId, visible })
const armComputerUse = (panelId: string, active = true) => invoke('agent:computerUse:set', { panelId, active })
const armBrowser = (panelId: string, active = true) => invoke('agent:browserControl:set', { panelId, active })
const panicKeyRegistered = (): boolean =>
  (globalShortcut as unknown as { __registered: Map<string, unknown> }).__registered.has(COMPUTER_USE_PANIC_KEY_ACCELERATOR)

/** Vista de DeepSeek falsa: guarda cada ubicacion que main le pide (null = oculta). */
function fakePwa(session: SessionRuntimeState): Array<Bounds | null> {
  const placements: Array<Bounds | null> = []
  session.pwaRuntime = { setPlacement: (bounds: Bounds | null) => { placements.push(bounds) } } as unknown as SessionRuntimeState['pwaRuntime']
  return placements
}
function openChat(chatId: string, panelId: string): SessionRuntimeState {
  attachPanelToChat(panelId, chatId)
  return getSession(chatId)
}
function cleanup(chatId: string, panelId: string): void {
  const session = sessionRegistry.get(chatId)
  if (session) { session.turnInFlight = false; session.pwaRuntime = null }
  detachPanelFromChat(panelId)
  sessionRegistry.delete(chatId)
}
function lastBackgroundChats(): Record<string, unknown> {
  const last = delivered.filter(entry => entry.channel === 'background:activity').at(-1)
  assert.ok(last, 'main deberia avisar la actividad en segundo plano')
  return last.payload.chats as Record<string, unknown>
}

test('dejar de estar de frente desarma todo como un detach, pero el panel sigue enganchado y recibe en vivo', (t) => {
  const chatId = 'chat-k2-desarma'
  const panelId = 'panel-k2-desarma'
  t.after(() => cleanup(chatId, panelId))
  const session = openChat(chatId, panelId)
  assert.deepEqual(armComputerUse(panelId), { success: true })
  assert.equal(session.computerUseActive, true)
  assert.equal(panicKeyRegistered(), true, 'armar el control de escritorio registra el atajo de panico')
  session.browserControlActive = true // armado (crear la vista real necesita Electron; el desarme no)
  session.toolTrustSession = true
  const placements = fakePwa(session)
  delivered.length = 0

  assert.deepEqual(setVisible(panelId, false), { success: true })

  assert.equal(session.computerUseActive, false, 'control de escritorio apagado')
  assert.equal(panicKeyRegistered(), false, 'atajo de panico suelto (no queda ningun chat armado)')
  assert.equal(session.browserControlActive, false, 'navegador integrado apagado')
  assert.equal(session.toolTrustSession, false, 'confianza de sesion apagada')
  assert.deepEqual(placements, [null], 'vista de DeepSeek oculta')
  assert.equal(session.visiblePanelId, panelId, 'el panel sigue mostrando su chat')
  const toPanel = (channel: string) => delivered.find(entry => entry.channel === channel && entry.payload.panelId === panelId)
  assert.equal(toPanel('agent:computerUse')?.payload.active, false, 'el panel se entera en vivo (el interruptor se apaga)')
  assert.equal(toPanel('agent:browserControl')?.payload.active, false)
  assert.equal(toPanel('agent:toolTrust')?.payload.active, false)
  assert.equal(session.eventLog.length, 0, 'nada queda en el buffer de segundo plano: sigue enganchado')
})

test('en una cara de atras no se prende el control de escritorio ni el navegador; volver al frente no prende nada', (t) => {
  const chatId = 'chat-k2-rechaza'
  const panelId = 'panel-k2-rechaza'
  t.after(() => cleanup(chatId, panelId))
  const session = openChat(chatId, panelId)
  setVisible(panelId, false)

  assert.deepEqual(armComputerUse(panelId), { success: false })
  assert.equal(session.computerUseActive, false)
  assert.equal(panicKeyRegistered(), false)
  assert.deepEqual(armBrowser(panelId), { success: false })
  assert.equal(session.browserControlActive, false)
  assert.deepEqual(armComputerUse(panelId, false), { success: true }, 'apagar siempre se puede')

  assert.deepEqual(setVisible(panelId, true), { success: true })
  assert.equal(session.computerUseActive, false, 'volver al frente no vuelve a prender nada (lo prende el humano)')
  assert.deepEqual(armComputerUse(panelId), { success: true }, 'de frente se puede prender otra vez')
  assert.equal(session.computerUseActive, true)
})

test('solo el panel que muestra el chat lo cambia; un nuevo attach vuelve a "de frente"', (t) => {
  const chatA = 'chat-k2-a'
  const chatB = 'chat-k2-b'
  const panelId = 'panel-k2-attach'
  t.after(() => { cleanup(chatB, panelId); sessionRegistry.delete(chatA) })
  assert.deepEqual(setVisible('panel-k2-sin-chat', false), { success: false }, 'un panel sin chat no cambia nada')

  openChat(chatA, panelId)
  setVisible(panelId, false)
  assert.deepEqual(armComputerUse(panelId), { success: false })
  openChat(chatA, panelId) // el mismo chat otra vez (p. ej. despues de reescribir un mensaje)
  assert.deepEqual(armComputerUse(panelId), { success: true }, 'el attach lo deja de frente; si no lo esta, el renderer lo repite')
  armComputerUse(panelId, false)
  setVisible(panelId, false)

  const sessionB = openChat(chatB, panelId) // el mismo panel pasa a mostrar otro chat
  assert.deepEqual(armComputerUse(panelId), { success: true }, 'el attach deja el panel de frente hasta que el renderer diga otra cosa')
  assert.equal(sessionB.computerUseActive, true)
  assert.equal(getSession(chatA).computerUseActive, false)
  assert.equal(getSession(chatA).visiblePanelId, null, 'el chat anterior quedo desenganchado')
})

test('un panel que ya no muestra el chat no lo puede esconder', (t) => {
  const chatId = 'chat-k2-movido'
  const oldPanel = 'panel-k2-viejo'
  const newPanel = 'panel-k2-nuevo'
  t.after(() => { detachPanelFromChat(oldPanel); cleanup(chatId, newPanel) })
  openChat(chatId, oldPanel)
  const session = openChat(chatId, newPanel) // el chat pasa a mostrarse en otro panel
  assert.equal(session.visiblePanelId, newPanel)

  assert.deepEqual(setVisible(oldPanel, false), { success: false })
  assert.deepEqual(armComputerUse(newPanel), { success: true }, 'el panel que lo muestra sigue de frente')
})

test('un turno en curso en una cara de atras cuenta como segundo plano', (t) => {
  const chatId = 'chat-k2-fondo'
  const panelId = 'panel-k2-fondo'
  t.after(() => cleanup(chatId, panelId))
  const session = openChat(chatId, panelId)
  session.turnInFlight = true
  session.turnStartedAt = 1_000

  setVisible(panelId, false)
  assert.ok(chatId in lastBackgroundChats(), 'aparece en "en curso en 2do plano"')
  setVisible(panelId, true)
  assert.ok(!(chatId in lastBackgroundChats()), 'de frente deja de estarlo')
})

test('la vista de DeepSeek no se ubica en una cara de atras', (t) => {
  const chatId = 'chat-k2-pwa'
  const panelId = 'panel-k2-pwa'
  t.after(() => cleanup(chatId, panelId))
  const session = openChat(chatId, panelId)
  const placements = fakePwa(session)
  const bounds = { x: 10, y: 20, width: 300, height: 200 }

  setVisible(panelId, false)
  assert.deepEqual(invoke('deepseekPwa:setView', { panelId, bounds }), { success: false })
  assert.deepEqual(invoke('deepseekPwa:setView', { panelId, bounds: null }), { success: true }, 'ocultarla siempre se puede')
  setVisible(panelId, true)
  assert.deepEqual(invoke('deepseekPwa:setView', { panelId, bounds }), { success: true })
  assert.deepEqual(placements, [null, null, bounds])
})
