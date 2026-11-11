// E1.1 (docs/_arch/evolucion/CONTRACT_E1_EJECUCION_CONFIABLE.md §2.5, §3.7): send_to_window hacia un chat que no
// esta abierto en ningun panel. Codigo de produccion real de punta a punta -- sendToWindowByTitle(), el handshake
// de auto-apertura (resolvePanelOpenAndConnectRequest), attachPanelToChat() y runTurnForWindow() -- con solo 2
// piezas falsas en el borde: la ventana (captura lo que main le pide al renderer y simula su respuesta) y la
// pagina de DeepSeek (mismo patron que deepseek-pwa-loop.test.ts).
//
// Protege: (1) tras la auto-apertura el turno va a la sesion del CHAT, no a una sesion vacia creada con el id del
// panel fisico ("Agente no conectado"); (2) un destino conectado en segundo plano con un turno en curso NO se
// reconecta (la conexion automatica empieza con disconnectSession() y cortaria ese turno); (3) un destino
// conectado en segundo plano y libre se abre sin reconectar; (4) si el panel se abre pero el agente no queda
// conectado, falla limpio y sin sesiones fantasma.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { BrowserWindow } from 'electron'
import {
  attachPanelToChat,
  detachPanelFromChat,
  getSession,
  sessionRegistry,
  setMainWindow
} from '../../src/main/runtime-state'
import { resolvePanelOpenAndConnectRequest, sendToWindowByTitle } from '../../src/main/cross-window-messaging'
import { ensureChatSession } from '../../src/main/chat-store'
import type { DeepSeekTurnOutcome } from '../../src/main/deepseek-pwa-stream'
import type { ModelProfile, ProviderProfile } from '../../src/shared/types'

const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'amatista-send-to-window-'))
process.env.AMATISTA_DEEPSEEK_PWA_THERMOMETER_FILE = path.join(workspace, 'termometro-del-test.json')
after(() => fs.rmSync(workspace, { recursive: true, force: true }))

// ---- ventana falsa: lo que main le manda al renderer ----
interface OpenRequest { requestId: string; chatId: string; connect?: boolean }
const openRequests: OpenRequest[] = []
let onOpenRequest: (request: OpenRequest) => void = () => {}
setMainWindow({
  isDestroyed: () => false,
  webContents: {
    isDestroyed: () => false,
    send: (channel: string, payload: unknown) => {
      if (channel !== 'panel:openAndConnectRequest') return
      const request = payload as OpenRequest
      openRequests.push(request)
      // El renderer real contesta de forma asincrona.
      setTimeout(() => onOpenRequest(request), 0)
    }
  }
} as unknown as BrowserWindow)

// ---- pagina de DeepSeek falsa ----
function outcome(responseText: string): DeepSeekTurnOutcome {
  return { httpStatus: 200, status: 'FINISHED', responseText, thinkText: '', recognized: true, errors: [], networkError: null, cancelledByUser: false, inactivityTimeout: false, unrecognizedSamples: [] }
}
function fakePwa(reply: string) {
  const sent: string[] = []
  return {
    sent,
    runtime: {
      hasRemoteConversation: () => true,
      async send(text: string, options: { onResponse: (t: string) => void }) {
        sent.push(text)
        options.onResponse(reply)
        return { outcome: outcome(reply), remoteSessionId: '11111111-2222-3333-4444-555555555555', title: null, thinkingEnabledConfirmed: null }
      },
      async cancelTurn() {},
      stop() {},
      setPlacement() {}
    }
  }
}

const provider: ProviderProfile = { id: 'pwa', name: 'DeepSeek PWA (prueba)', type: 'deepseek-pwa', authMode: 'subscription', enabled: true, models: [] }
const model: ModelProfile = { id: 'pwa-m', providerId: 'pwa', displayName: 'DeepSeek (sesion web)', model: 'deepseek-web', runtime: 'deepseek-pwa', enabled: true, capabilities: { tools: true, reasoning: false, vision: false, web: false } }

/** Lo que deja agent:connect en una sesion (mismo criterio que connectPwa de deepseek-pwa-loop.test.ts). */
function connectPwa(chatId: string, pwa: ReturnType<typeof fakePwa>['runtime']) {
  const session = getSession(chatId)
  session.activeRuntime = 'deepseek-pwa'
  session.activeChatId = chatId
  session.activeWorkspace = workspace
  session.sandbox = 'danger-full-access'
  session.provider = provider
  session.model = model
  session.pwaRuntime = pwa as unknown as typeof session.pwaRuntime
  session.eventLog = []
  return session
}

const ORIGIN = 'chat-e11-origen'
ensureChatSession({ id: ORIGIN, title: 'Origen E1.1', workspacePath: workspace, workspaceName: 'ws' })
getSession(ORIGIN).activeChatId = ORIGIN

function destination(chatId: string, title: string): void {
  ensureChatSession({ id: chatId, title, workspacePath: workspace, workspaceName: 'ws', providerId: 'pwa', modelId: 'pwa-m', runtime: 'deepseek-pwa' })
}

function cleanup(chatId: string, panelId: string): void {
  detachPanelFromChat(panelId)
  sessionRegistry.delete(chatId)
  sessionRegistry.delete(panelId)
  onOpenRequest = () => {}
}

test('autoapertura: el turno va a la sesion del chat, no a una sesion vacia con el id del panel fisico', async (t) => {
  const chatId = 'chat-e11-a'
  const panelId = 'panel-fisico-a'
  t.after(() => cleanup(chatId, panelId))
  destination(chatId, 'Destino A')
  const pwa = fakePwa('Respuesta del destino A.')
  // Renderer real: abre el panel, conecta el chat (agent:connect adjunta el panel) y contesta con el id del panel.
  onOpenRequest = request => {
    connectPwa(request.chatId, pwa.runtime)
    attachPanelToChat(panelId, request.chatId)
    resolvePanelOpenAndConnectRequest(request.requestId, { success: true, panelId })
  }
  const result = await sendToWindowByTitle({ originPanelId: ORIGIN, destinationTitle: 'Destino A', message: 'hola' })
  assert.deepEqual(result, { ok: true, text: 'Respuesta del destino A.' })
  assert.equal(pwa.sent.length, 1, 'el turno corrio en la sesion conectada del chat destino')
  assert.equal(sessionRegistry.has(panelId), false, 'no queda ninguna sesion fantasma con la clave del panel fisico')
})

test('destino en segundo plano con un turno en curso: no se reconecta ni se corta, responde "ocupado"', async (t) => {
  const chatId = 'chat-e11-b'
  const panelId = 'panel-fisico-b'
  t.after(() => cleanup(chatId, panelId))
  destination(chatId, 'Destino B')
  const pwa = fakePwa('no deberia correr')
  const session = connectPwa(chatId, pwa.runtime)
  session.turnInFlight = true
  const before = openRequests.length
  const result = await sendToWindowByTitle({ originPanelId: ORIGIN, destinationTitle: 'Destino B', message: 'hola' })
  assert.equal(result.ok, false)
  assert.match((result as { error: string }).error, /trabajando en segundo plano/)
  assert.equal(openRequests.length, before, 'no se le pidio al renderer abrir (ni reconectar) el chat')
  assert.equal(getSession(chatId).activeRuntime, 'deepseek-pwa', 'la sesion sigue conectada')
  assert.equal(getSession(chatId).turnInFlight, true, 'el turno en curso sigue en curso')
  assert.equal(pwa.sent.length, 0)
})

test('destino en segundo plano y libre: se abre sin reconectar y el turno corre en esa misma sesion', async (t) => {
  const chatId = 'chat-e11-c'
  const panelId = 'panel-fisico-c'
  t.after(() => cleanup(chatId, panelId))
  destination(chatId, 'Destino C')
  const pwa = fakePwa('Respuesta del destino C.')
  const sessionBefore = connectPwa(chatId, pwa.runtime)
  let requested: OpenRequest | null = null
  // Renderer real con connect:false: abre el panel y contesta enseguida; el agent:attach llega un poco despues.
  onOpenRequest = request => {
    requested = request
    resolvePanelOpenAndConnectRequest(request.requestId, { success: true, panelId })
    setTimeout(() => attachPanelToChat(panelId, request.chatId), 30)
  }
  const result = await sendToWindowByTitle({ originPanelId: ORIGIN, destinationTitle: 'Destino C', message: 'hola' })
  assert.deepEqual(result, { ok: true, text: 'Respuesta del destino C.' })
  assert.equal(requested?.connect, false, 'se pidio abrir el panel SIN conectar')
  assert.equal(getSession(chatId), sessionBefore, 'misma sesion, no se reconecto')
  assert.equal(getSession(chatId).visiblePanelId, panelId)
  assert.equal(pwa.sent.length, 1)
})

test('el panel se abre pero el agente no queda conectado: falla limpio, sin sesion fantasma', async (t) => {
  const chatId = 'chat-e11-d'
  const panelId = 'panel-fisico-d'
  t.after(() => cleanup(chatId, panelId))
  destination(chatId, 'Destino D')
  onOpenRequest = request => {
    attachPanelToChat(panelId, request.chatId)
    resolvePanelOpenAndConnectRequest(request.requestId, { success: true, panelId })
  }
  const result = await sendToWindowByTitle({ originPanelId: ORIGIN, destinationTitle: 'Destino D', message: 'hola' })
  assert.equal(result.ok, false)
  assert.match((result as { error: string }).error, /no quedo conectado/)
  assert.equal(sessionRegistry.has(panelId), false)
})
