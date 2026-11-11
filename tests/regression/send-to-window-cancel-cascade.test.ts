// E3.0 (docs/_arch/evolucion/CONTRACT_E3_PARALELISMO_AISLADO.md, hallazgo H6): send_to_window no cancelaba el turno
// destino si se cancelaba el turno de origen (parallel_ask si lo hacia): el destino seguia trabajando huerfano.
// Ahora la senal del turno de origen cancela el turno despachado, tambien en sus primeros instantes (cuando el
// runtime destino todavia no instalo su forma de cortar), y una cancelacion previa no despacha nada. Codigo de
// produccion real (sendToWindowByTitle -> runTurnForWindow -> cancelSessionTurn); solo es falsa la pagina de
// DeepSeek del destino, que se queda "pensando" hasta que la detienen.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { sendToWindowByTitle } from '../../src/main/cross-window-messaging'
import { cancelSessionTurn, getSession, sessionRegistry } from '../../src/main/runtime-state'
import { ensureChatSession } from '../../src/main/chat-store'
import { listRunsForChat } from '../../src/main/run-store'
import type { DeepSeekTurnOutcome } from '../../src/main/deepseek-pwa-stream'
import type { ModelProfile, ProviderProfile } from '../../src/shared/types'

const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'amatista-send-cancel-'))
process.env.AMATISTA_DEEPSEEK_PWA_THERMOMETER_FILE = path.join(workspace, 'termometro.json')
after(() => fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }))

function outcome(partial: Partial<DeepSeekTurnOutcome>): DeepSeekTurnOutcome {
  return { httpStatus: 200, status: 'FINISHED', responseText: '', thinkText: '', recognized: true, errors: [], networkError: null, cancelledByUser: false, inactivityTimeout: false, unrecognizedSamples: [], ...partial }
}

/** Pagina de DeepSeek que no responde hasta que se toca "detener" (como un turno largo real). */
function hangingPwa() {
  const state = { sent: 0, cancels: 0 }
  let release: ((value: unknown) => void) | null = null
  const runtime = {
    hasRemoteConversation: () => true,
    send() {
      state.sent++
      return new Promise(resolve => { release = resolve })
    },
    async cancelTurn() {
      state.cancels++
      release?.({ outcome: outcome({ status: 'INCOMPLETE', cancelledByUser: true }), remoteSessionId: 'cccccccc-0000-0000-0000-000000000030', title: null, thinkingEnabledConfirmed: null })
    },
    stop() {},
    setPlacement() {}
  }
  return { state, runtime }
}

const provider: ProviderProfile = { id: 'pwa', name: 'DeepSeek PWA (prueba)', type: 'deepseek-pwa', authMode: 'subscription', enabled: true, models: [] }
const model: ModelProfile = { id: 'pwa-m', providerId: 'pwa', displayName: 'DeepSeek', model: 'deepseek-web', runtime: 'deepseek-pwa', enabled: true, capabilities: { tools: true, reasoning: false, vision: false, web: false } }

const ORIGIN = 'chat-e30-origen'
ensureChatSession({ id: ORIGIN, title: 'Origen E3.0', workspacePath: workspace, workspaceName: 'ws' })

/** El origen tiene un turno en curso (su senal de cancelacion, como la crea runTurnForWindow). */
function originTurn(): AbortController {
  const controller = new AbortController()
  const session = getSession(ORIGIN)
  session.activeChatId = ORIGIN
  session.turnAbortSignal = controller
  return controller
}

/** Destino conectado y visible en un panel (camino feliz de send_to_window, sin autoapertura). */
function destination(chatId: string, title: string) {
  ensureChatSession({ id: chatId, title, workspacePath: workspace, workspaceName: 'ws', providerId: 'pwa', modelId: 'pwa-m', runtime: 'deepseek-pwa' })
  const pwa = hangingPwa()
  const session = getSession(chatId)
  session.activeRuntime = 'deepseek-pwa'
  session.activeChatId = chatId
  session.activeWorkspace = workspace
  session.sandbox = 'workspace-write'
  session.provider = provider
  session.model = model
  session.eventLog = []
  session.pwaRuntime = pwa.runtime as unknown as typeof session.pwaRuntime
  session.visiblePanelId = `panel-${chatId}`
  return { session, pwa }
}

async function until(condition: () => boolean, timeoutMs = 3000): Promise<void> {
  const started = Date.now()
  while (!condition()) {
    if (Date.now() - started > timeoutMs) throw new Error('la condicion no se cumplio a tiempo')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

/** Si la cascada no funciona, el destino quedaria colgado para siempre: se lo libera a los 2 s (y la prueba falla). */
function safetyRelease(chatId: string): () => void {
  const timer = setTimeout(() => cancelSessionTurn(chatId), 2000)
  return () => clearTimeout(timer)
}
after(() => sessionRegistry.delete(ORIGIN))

test('cancelar el turno de origen cancela el turno que send_to_window despacho en el destino', async (t) => {
  const chatId = 'chat-e30-destino-a'
  t.after(() => sessionRegistry.delete(chatId))
  const { session, pwa } = destination(chatId, 'Destino A E3.0')
  const origin = originTurn()
  const sending = sendToWindowByTitle({ originPanelId: ORIGIN, destinationTitle: 'Destino A E3.0', message: 'investiga esto' })
  const clearSafety = safetyRelease(chatId)
  try {
    await until(() => pwa.state.sent === 1) // el destino ya esta trabajando
    const abortedAt = Date.now()
    origin.abort()
    const result = await sending
    assert.ok(Date.now() - abortedAt < 1500, 'la cascada corto el destino (no el seguro de la prueba)')
    assert.equal(result.ok, false)
    assert.match(result.ok ? '' : result.error, /^Cancelado: se cancelo el turno que mando el mensaje, y con el el turno en "Destino A E3\.0"/)
  } finally {
    clearSafety()
  }
  assert.equal(pwa.state.cancels, 1, 'se detuvo el turno del destino')
  assert.equal(session.turnInFlight, false, 'el destino quedo libre')
  assert.equal(listRunsForChat(chatId).at(-1)!.lifecycle, 'cancelado')
})

test('cancelar el origen en los primeros instantes (el destino todavia no puede cortar) tambien lo cancela', async (t) => {
  const chatId = 'chat-e30-destino-b'
  t.after(() => sessionRegistry.delete(chatId))
  const { session } = destination(chatId, 'Destino B E3.0')
  const origin = originTurn()
  const sending = sendToWindowByTitle({ originPanelId: ORIGIN, destinationTitle: 'Destino B E3.0', message: 'investiga esto' })
  origin.abort() // enseguida: el turno destino recien empezo
  const clearSafety = safetyRelease(chatId)
  try {
    const result = await sending
    assert.equal(result.ok, false)
    assert.match(result.ok ? '' : result.error, /^Cancelado/)
  } finally {
    clearSafety()
  }
  assert.equal(session.turnInFlight, false)
  assert.equal(listRunsForChat(chatId).at(-1)!.lifecycle, 'cancelado', 'el turno destino termino cancelado, no huerfano')
})

test('un origen ya cancelado no despacha nada', async (t) => {
  const chatId = 'chat-e30-destino-c'
  t.after(() => sessionRegistry.delete(chatId))
  const { pwa } = destination(chatId, 'Destino C E3.0')
  const origin = originTurn()
  origin.abort()
  const clearSafety = safetyRelease(chatId)
  const result = await sendToWindowByTitle({ originPanelId: ORIGIN, destinationTitle: 'Destino C E3.0', message: 'investiga esto' })
  clearSafety()
  assert.equal(result.ok, false)
  assert.match(result.ok ? '' : result.error, /no se mando nada/)
  assert.equal(pwa.state.sent, 0)
  assert.equal(listRunsForChat(chatId).length, 0, 'ni siquiera empezo un turno en el destino')
})
