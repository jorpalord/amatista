// Espacio cubico K3 (docs/_experiments/cubic-interface/DISENO_V2_PANELES_Y_XR.md, D2): el adaptador de las caras de
// arriba y abajo (chat:overview, src/main/chat-overview.ts). Lee lo que ya existe -- la lista de todo_write, el resumen
// y los temas de la compactacion, la conexion y los permisos de la sesion -- sin crear sesiones y sin exponer secretos.
//
// Invoca el handler IPC real registrado por registerAgentIpc() (stub de electron) sobre la base real (storage aislado
// por archivo, _support/run.cjs). Ademas, las reglas puras de presentacion (src/shared/chat-overview.ts).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ipcMain } from 'electron'
import { registerAgentIpc } from '../../src/main/ipc-agent'
import { ensureChatSession, saveChatMessage, setChatSummaryState, setTodos } from '../../src/main/chat-store'
import { attachPanelToChat, detachPanelFromChat, getSession, sessionRegistry } from '../../src/main/runtime-state'
import { authModeLabel, sandboxLabel, todoProgress } from '../../src/shared/chat-overview'
import type { ChatOverview, ModelProfile, ProviderProfile, TodoList } from '../../src/shared/types'

registerAgentIpc()

function overview(chatId: unknown): ChatOverview | null {
  const handlers = (ipcMain as unknown as { __handlers: Map<string, (...args: unknown[]) => unknown> }).__handlers
  const handler = handlers.get('chat:overview')
  assert.ok(handler, 'registerAgentIpc() deberia registrar chat:overview')
  return handler(undefined, chatId) as ChatOverview | null
}

const TODOS: TodoList = [
  { id: 't1', content: 'Leer el modulo de pagos', status: 'completed' },
  { id: 't2', content: 'Escribir la prueba que falla', status: 'in_progress', priority: 'high' },
  { content: 'Arreglar el redondeo', status: 'pending' }
]
const TOPICS = {
  pagos: { decisions: ['Redondear al centavo al final'], constraints: ['No tocar la API publica'], nextSteps: ['Correr la suite'] }
}

/** Un chat con lista de pasos y memoria compactada (el watermark apunta a un mensaje real del chat). */
function seedChat(chatId: string): void {
  ensureChatSession({ id: chatId, title: `Chat ${chatId}` })
  const message = saveChatMessage({ id: `${chatId}-m1`, chatId, role: 'user', text: 'Arreglemos el redondeo de pagos' })
  setTodos(chatId, TODOS)
  setChatSummaryState(chatId, 'Se trabaja en el redondeo de pagos.', message.id, TOPICS)
}

test('chat con lista y memoria, sin sesion: trae todo lo guardado, el sistema apagado, y no le crea una sesion', () => {
  const chatId = 'chat-k3-datos'
  seedChat(chatId)
  const result = overview(chatId)
  assert.ok(result)
  assert.equal(result.chatId, chatId)
  assert.deepEqual(result.todos, TODOS)
  assert.deepEqual(result.memory, { summary: 'Se trabaja en el redondeo de pagos.', topics: TOPICS })
  assert.deepEqual(result.system, {
    hasSession: false, connected: false, runtime: null, providerName: null, modelName: null, authMode: null,
    workspace: null, sandbox: null, planMode: { active: false, enforced: false },
    toolTrust: false, computerUse: false, browserControl: false, turnInFlight: false
  })
  assert.equal(sessionRegistry.has(chatId), false, 'mirar un chat no le crea una sesion (el registro esta acotado)')
})

test('chat sin compactar ni lista: memoria null y lista vacia (nada inventado)', () => {
  const chatId = 'chat-k3-vacio'
  ensureChatSession({ id: chatId, title: 'Vacio' })
  const result = overview(chatId)
  assert.ok(result)
  assert.equal(result.memory, null)
  assert.deepEqual(result.todos, [])
})

test('sesion conectada: conexion y permisos reales, y nunca la API key ni el endpoint', (t) => {
  const chatId = 'chat-k3-conectado'
  const panelId = 'panel-k3-conectado'
  seedChat(chatId)
  attachPanelToChat(panelId, chatId)
  t.after(() => { const s = getSession(chatId); s.turnInFlight = false; detachPanelFromChat(panelId); sessionRegistry.delete(chatId) })
  const session = getSession(chatId)
  session.activeRuntime = 'anthropic-api'
  session.provider = { id: 'p', name: 'Proveedor de prueba', type: 'anthropic', authMode: 'api-key', apiKey: 'sk-SECRETO-K3', endpoint: 'https://endpoint-secreto.example/v1?token=abc', enabled: true, models: [] } as ProviderProfile
  session.model = { id: 'm', providerId: 'p', displayName: 'Modelo de prueba', model: 'modelo-x', runtime: 'anthropic-api', enabled: true } as ModelProfile
  session.activeWorkspace = 'D:/proyecto-de-prueba'
  session.sandbox = 'read-only'
  session.planModeActive = true
  session.planModeEnforced = true
  session.toolTrustSession = true
  session.turnInFlight = true

  const result = overview(chatId)
  assert.ok(result)
  assert.deepEqual(result.system, {
    hasSession: true, connected: true, runtime: 'anthropic-api', providerName: 'Proveedor de prueba', modelName: 'Modelo de prueba',
    authMode: 'api-key', workspace: 'D:/proyecto-de-prueba', sandbox: 'read-only', planMode: { active: true, enforced: true },
    toolTrust: true, computerUse: false, browserControl: false, turnInFlight: true
  })
  const serialized = JSON.stringify(result)
  assert.ok(!serialized.includes('sk-SECRETO-K3'), 'la API key nunca sale')
  assert.ok(!serialized.includes('endpoint-secreto'), 'el endpoint tampoco')
})

test('sesion sin conectar: hay permisos, pero ni proveedor ni modelo', (t) => {
  const chatId = 'chat-k3-sin-conectar'
  const panelId = 'panel-k3-sin-conectar'
  ensureChatSession({ id: chatId, title: 'Sin conectar' })
  attachPanelToChat(panelId, chatId)
  t.after(() => { detachPanelFromChat(panelId); sessionRegistry.delete(chatId) })
  const session = getSession(chatId)
  session.provider = { id: 'p', name: 'Quedo de antes', type: 'anthropic', authMode: 'subscription', enabled: true, models: [] } as ProviderProfile
  session.sandbox = 'workspace-write'

  const result = overview(chatId)
  assert.ok(result)
  assert.equal(result.system.hasSession, true)
  assert.equal(result.system.connected, false)
  assert.equal(result.system.providerName, null, 'sin conexion no se muestra un proveedor viejo')
  assert.equal(result.system.sandbox, 'workspace-write')
})

test('un pedido sin chat valido no lee nada', () => {
  assert.equal(overview(''), null)
  assert.equal(overview(42), null)
  assert.equal(overview(undefined), null)
})

test('reglas puras: progreso de la lista, nombres de permisos y de autenticacion', () => {
  assert.deepEqual(todoProgress(TODOS), { total: 3, done: 1, inProgress: 1, pending: 1 })
  assert.deepEqual(todoProgress([]), { total: 0, done: 0, inProgress: 0, pending: 0 })
  assert.equal(sandboxLabel('read-only'), 'Solo lectura')
  assert.equal(sandboxLabel('workspace-write'), 'Workspace')
  assert.equal(sandboxLabel('danger-full-access'), 'Acceso completo')
  assert.equal(sandboxLabel(null), 'sin sesión')
  assert.equal(authModeLabel('subscription'), 'suscripción')
  assert.equal(authModeLabel('api-key'), 'API key')
  assert.equal(authModeLabel(null), '—')
})
