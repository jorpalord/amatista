// E5.0 (docs/_arch/evolucion/CONTRACT_E5_ASISTENTE_REMOTO.md §3.4): cada aprobacion pendiente guarda su tipo, y la
// regla "solo una aprobacion de tipo 'session' puede activar la confianza de sesion" la aplica MAIN. Antes el
// handler real 'agent:toolApproval:respond' activaba la confianza con cualquier `trust: true`, y lo unico que lo
// impedia en una aprobacion dura era que el renderer escondia el checkbox.
//
// Invoca el handler IPC real registrado por registerAgentIpc() (stub de electron, _support/electron-stub.cjs) y las
// funciones reales de pedido de aprobacion -- nada de la logica esta mockeada. Ademas: los pedidos de Codex
// (`serverRequest`) ya no llegan al telefono con su id ni sus parametros.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ipcMain } from 'electron'
import { registerAgentIpc } from '../../src/main/ipc-agent'
import {
  attachPanelToChat,
  detachPanelFromChat,
  getSession,
  requestHardToolApproval,
  requestRecipeRunApproval,
  requestSessionToolApproval,
  sessionRegistry
} from '../../src/main/runtime-state'
import { projectForRemote } from '../../src/main/remote-observers'

registerAgentIpc()

function respond(payload: { panelId: string; id: string; approved: boolean; trust?: boolean }): { success: boolean; trustIgnored?: boolean } {
  const handlers = (ipcMain as unknown as { __handlers: Map<string, (...args: unknown[]) => unknown> }).__handlers
  const handler = handlers.get('agent:toolApproval:respond')
  assert.ok(handler, 'registerAgentIpc() deberia registrar agent:toolApproval:respond')
  return handler(undefined, payload) as { success: boolean; trustIgnored?: boolean }
}

/** Abre un chat en un panel (como agent:attach), pide una aprobacion y devuelve su id pendiente. */
function openChat(chatId: string, panelId: string) {
  attachPanelToChat(panelId, chatId)
  return getSession(chatId)
}
function pendingIds(chatId: string): string[] {
  return [...getSession(chatId).pendingToolApprovals.keys()]
}
function cleanup(chatId: string, panelId: string): void {
  detachPanelFromChat(panelId)
  sessionRegistry.delete(chatId)
}

test('aprobacion dura + "confiar": se aprueba esta llamada, pero main NO activa la confianza de sesion', async (t) => {
  const chatId = 'chat-e50-hard'
  const panelId = 'panel-e50-hard'
  t.after(() => cleanup(chatId, panelId))
  const session = openChat(chatId, panelId)
  const decision = requestHardToolApproval(chatId, 'Cerrar Bloc de notas', 'close_app: notepad.exe')
  const [id] = pendingIds(chatId)
  const response = respond({ panelId, id, approved: true, trust: true })
  assert.equal(await decision, true, 'la llamada en si queda aprobada')
  assert.equal(session.toolTrustSession, false, 'la confianza de sesion NO se activo')
  assert.deepEqual(response, { success: true, trustIgnored: true })
})

test('aprobacion de una corrida de receta + "confiar": tampoco activa la confianza', async (t) => {
  const chatId = 'chat-e50-recipe'
  const panelId = 'panel-e50-recipe'
  t.after(() => cleanup(chatId, panelId))
  const session = openChat(chatId, panelId)
  const decision = requestRecipeRunApproval(chatId, 'Correr receta "ordenar"', '3 acciones cubiertas')
  const [id] = pendingIds(chatId)
  respond({ panelId, id, approved: true, trust: true })
  assert.equal(await decision, true)
  assert.equal(session.toolTrustSession, false)
})

test('control: aprobacion de sesion + "confiar" sigue activando la confianza (comportamiento de siempre)', async (t) => {
  const chatId = 'chat-e50-session'
  const panelId = 'panel-e50-session'
  t.after(() => cleanup(chatId, panelId))
  const session = openChat(chatId, panelId)
  const decision = requestSessionToolApproval(chatId, 'Escribir notas.txt', 'write_file')
  const [id] = pendingIds(chatId)
  const response = respond({ panelId, id, approved: true, trust: true })
  assert.equal(await decision, true)
  assert.equal(session.toolTrustSession, true)
  assert.equal(response.success, true)
  // Ya con confianza activa, la proxima aprobacion de sesion se auto-aprueba...
  assert.equal(await requestSessionToolApproval(chatId, 'Otra escritura', 'write_file'), true)
  // ...pero una dura sigue preguntando siempre.
  void requestHardToolApproval(chatId, 'Bloquear pantalla', 'lock_screen')
  assert.equal(pendingIds(chatId).length, 1, 'la aprobacion dura quedo pendiente pese a la confianza activa')
  respond({ panelId, id: pendingIds(chatId)[0], approved: false })
})

test('rechazar con "confiar" no activa nada y la llamada queda rechazada', async (t) => {
  const chatId = 'chat-e50-reject'
  const panelId = 'panel-e50-reject'
  t.after(() => cleanup(chatId, panelId))
  const session = openChat(chatId, panelId)
  const decision = requestSessionToolApproval(chatId, 'Ejecutar comando', 'run_command')
  respond({ panelId, id: pendingIds(chatId)[0], approved: false, trust: true })
  assert.equal(await decision, false)
  assert.equal(session.toolTrustSession, false)
})

test('cada aprobacion lleva su tipo en el pedido pendiente y en el evento', async (t) => {
  const chatId = 'chat-e50-kinds' // sin panel: los eventos quedan en el eventLog
  t.after(() => sessionRegistry.delete(chatId))
  const session = getSession(chatId)
  void requestSessionToolApproval(chatId, 'sesion', 'd')
  void requestRecipeRunApproval(chatId, 'receta', 'd')
  void requestHardToolApproval(chatId, 'dura', 'd')
  const events = session.eventLog.filter(ev => ev.channel === 'agent:toolApproval').map(ev => ev.payload)
  assert.deepEqual(events.map(ev => [ev.title, ev.kind, ev.allowTrust]), [
    ['sesion', 'session', true],
    ['receta', 'recipe-run', false],
    ['dura', 'hard', false]
  ])
  const kinds = [...session.pendingToolApprovals.values()].map(pending => [pending.kind, pending.allowTrust])
  assert.deepEqual(kinds, [['session', true], ['recipe-run', false], ['hard', false]])
  for (const pending of session.pendingToolApprovals.values()) pending.resolve(false)
  session.pendingToolApprovals.clear()
})

test('acceso remoto: un pedido de Codex llega al telefono sin id ni parametros, solo que hay una aprobacion pendiente', () => {
  const projected = projectForRemote('agent:event', {
    kind: 'serverRequest',
    id: 42,
    method: 'item/commandExecution/requestApproval',
    params: { command: 'Remove-Item -Recurse proyecto', reason: 'limpiar' },
    chatId: 'chat-codex'
  })
  assert.deepEqual(projected, {
    kind: 'serverRequest',
    method: 'item/commandExecution/requestApproval',
    approvalKind: 'codex-server-request',
    title: 'Codex pide aprobacion en la PC (item/commandExecution/requestApproval)',
    chatId: 'chat-codex'
  })
  assert.doesNotMatch(JSON.stringify(projected), /Remove-Item|"id"/)
})
