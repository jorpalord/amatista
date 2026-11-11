// E3.0 (docs/_arch/evolucion/CONTRACT_E3_PARALELISMO_AISLADO.md, hallazgo H3): "solo el chat principal puede
// orquestar" se cumplia ESCONDIENDO list_windows/send_to_window/parallel_ask del catalogo; el ejecutor no lo volvia a
// comprobar. Un modelo puede llamar una herramienta que no se le ofrecio (en DeepSeek PWA basta con escribirla como
// TOOL_CALL). Ahora el ejecutor (toolRegistry.execute, comun a API y PWA) lo comprueba al ejecutar, antes de pedir
// aprobacion, y sin la comprobacion en el contexto falla cerrado. Codigo de produccion real; solo es falsa la pagina
// de DeepSeek.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildSessionToolContext, runTurnForWindow } from '../../src/main/ipc-agent'
import { getSession, sessionRegistry, toolRegistry } from '../../src/main/runtime-state'
import { ensureChatSession } from '../../src/main/chat-store'
import type { ExecuteContext } from '../../src/main/tool-registry'
import type { ModelProfile, ProviderProfile } from '../../src/shared/types'

const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'amatista-principal-guard-'))
process.env.AMATISTA_DEEPSEEK_PWA_THERMOMETER_FILE = path.join(workspace, 'termometro.json')
after(() => fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }))

const NOT_PRINCIPAL = /no es el principal de su grupo/
const PRINCIPAL = 'chat-e30-principal'
const SECONDARY = 'chat-e30-secundario'
ensureChatSession({ id: PRINCIPAL, title: 'Proyecto E3.0', workspacePath: workspace, workspaceName: 'ws' })
ensureChatSession({ id: SECONDARY, title: 'Proyecto E3.0 — Panel 2', workspacePath: workspace, workspaceName: 'ws' })

const provider: ProviderProfile = { id: 'pwa', name: 'pwa', type: 'deepseek-pwa', authMode: 'subscription', enabled: true, models: [] }
const model: ModelProfile = { id: 'pwa-m', providerId: 'pwa', displayName: 'd', model: 'deepseek-web', runtime: 'deepseek-pwa', enabled: true, capabilities: { tools: true, reasoning: false, vision: false, web: false } }

function connect(chatId: string, replies: string[] = []) {
  const sent: string[] = []
  const session = getSession(chatId)
  session.activeChatId = chatId
  session.activeWorkspace = workspace
  session.sandbox = 'workspace-write'
  session.activeRuntime = 'deepseek-pwa'
  session.provider = provider
  session.model = model
  session.eventLog = []
  session.pwaRuntime = {
    hasRemoteConversation: () => true,
    async send(text: string, options: { onResponse: (t: string) => void }) {
      sent.push(text)
      const reply = replies.shift() ?? 'Listo.'
      options.onResponse(reply)
      return { outcome: { httpStatus: 200, status: 'FINISHED', responseText: reply, thinkText: '', recognized: true, errors: [], networkError: null, cancelledByUser: false, inactivityTimeout: false, unrecognizedSamples: [] }, remoteSessionId: 'aaaaaaaa-0000-0000-0000-000000000030', title: null, thinkingEnabledConfirmed: null }
    },
    async cancelTurn() {}, stop() {}, setPlacement() {}
  } as unknown as typeof session.pwaRuntime
  return { session, sent }
}
after(() => { sessionRegistry.delete(PRINCIPAL); sessionRegistry.delete(SECONDARY) })

test('el ejecutor rechaza orquestar sin la comprobacion (falla cerrado) y no llega a pedir aprobacion', async () => {
  let confirms = 0
  let sends = 0
  const base = {
    workspace,
    sandbox: 'workspace-write',
    confirm: async () => { confirms++; return true },
    sendToWindowByTitle: async () => { sends++; return { ok: true as const, text: 'hecho' } },
    listWindows: () => [{ title: 'Otro', status: 'libre' }]
  } as unknown as ExecuteContext

  for (const [name, args] of [['send_to_window', { destino: 'Otro', mensaje: 'hola' }], ['list_windows', {}]] as const) {
    const refused = await toolRegistry.execute(name, args, base)
    assert.equal(refused.ok, false, `${name} sin comprobacion`)
    assert.match(refused.output, NOT_PRINCIPAL)
  }
  const refusedParallel = await toolRegistry.execute('parallel_ask', { subtasks: ['a'] }, { ...base, canOrchestrate: () => false } as ExecuteContext)
  assert.match(refusedParallel.output, NOT_PRINCIPAL)
  assert.deepEqual([confirms, sends], [0, 0], 'ni aprobacion ni envio')

  const allowed = await toolRegistry.execute('send_to_window', { destino: 'Otro', mensaje: 'hola' }, { ...base, canOrchestrate: () => true } as ExecuteContext)
  assert.equal(allowed.ok, true, allowed.output)
  assert.deepEqual([confirms, sends], [1, 1], 'el principal si orquesta')
})

test('contexto real de una sesion: el chat secundario no lista ventanas; el principal si (comprobado al ejecutar)', async () => {
  connect(PRINCIPAL)
  connect(SECONDARY)
  const secondary = await toolRegistry.execute('list_windows', {}, buildSessionToolContext(SECONDARY, getSession(SECONDARY)))
  assert.equal(secondary.ok, false)
  assert.match(secondary.output, NOT_PRINCIPAL)
  const principal = await toolRegistry.execute('list_windows', {}, buildSessionToolContext(PRINCIPAL, getSession(PRINCIPAL)))
  assert.equal(principal.ok, true, principal.output)
})

test('de punta a punta: un modelo en el chat secundario escribe TOOL_CALL list_windows y el ejecutor lo rechaza', async () => {
  const { sent } = connect(SECONDARY, ['TOOL_CALL: list_windows()', 'Entendido.'])
  const result = await runTurnForWindow(SECONDARY, { text: 'que otros chats hay?', providerId: 'pwa', modelId: 'pwa-m', sandbox: 'workspace-write' })
  assert.equal(result.success, true)
  assert.equal(sent.length, 2, 'el resultado de la herramienta volvio al modelo')
  assert.match(sent[1], NOT_PRINCIPAL, 'el modelo recibio el rechazo, no la lista')
  assert.doesNotMatch(sent[1], /Proyecto E3\.0"/, 'ningun titulo de otro chat se filtro')
})
