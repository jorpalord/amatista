// E2.4 (docs/_arch/evolucion/CONTRACT_E2_TAREAS_CON_EVIDENCIA.md §4.2, §4.5, §6): decisiones humanas. Protege: aprobar,
// rechazar y cancelar dejan un `approval_decided` con id, tipo, titulo, decision, hora y origen; la confianza de sesion
// queda como origen propio (no es una decision del momento) y se distingue si se activo o se ignoro; los pedidos de
// Codex tambien (respuesta de la PC y anulados al terminar el turno); el plan aprobado de exit_plan_mode queda como
// nota de la ejecucion (antes se perdia). Codigo real (runtime-state, IPC, tool-registry, run-store).
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ipcMain } from 'electron'
import { registerAgentIpc, buildSessionToolContext } from '../../src/main/ipc-agent'
import {
  attachPanelToChat,
  cancelPendingServerRequests,
  cancelSessionTurn,
  enablePlanMode,
  getSession,
  requestHardToolApproval,
  requestSessionToolApproval,
  setSessionToolTrust,
  toolRegistry,
  wireCodex
} from '../../src/main/runtime-state'
import { ensureChatSession } from '../../src/main/chat-store'
import { beginRun, codexApprovalDecision, endRun, listRunEvents, unfinishedActions } from '../../src/main/run-store'
import type { EngineIdentity } from '../../src/shared/types'

const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'amatista-approval-decisions-'))
after(() => fs.rmSync(workspace, { recursive: true, force: true }))
registerAgentIpc()
const ipcHandler = (channel: string) =>
  (ipcMain as unknown as { __handlers: Map<string, (...args: unknown[]) => unknown> }).__handlers.get(channel)!
const engine: EngineIdentity = { providerId: 'p', providerType: 'anthropic', modelId: 'm', modelString: 'm', runtime: 'claude', sandbox: 'workspace-write', planMode: { active: false, enforced: false } }

/** Un chat abierto en un panel, con una ejecucion en curso (como dentro de un turno). */
function openRun(chatId: string) {
  ensureChatSession({ id: chatId, title: chatId, workspacePath: workspace, workspaceName: 'ws' })
  const session = getSession(chatId)
  session.activeChatId = chatId
  session.activeWorkspace = workspace
  session.sandbox = 'workspace-write'
  attachPanelToChat(`panel-${chatId}`, chatId)
  return { session, run: beginRun(chatId, engine), panelId: `panel-${chatId}` }
}
const decided = (runId: string) => listRunEvents(runId).filter(event => event.kind === 'approval_decided').map(event => event.payload)
const pendingId = (chatId: string): string => [...getSession(chatId).pendingToolApprovals.keys()].at(-1)!
const respond = (panelId: string, id: string, approved: boolean, trust = false) =>
  ipcHandler('agent:toolApproval:respond')(undefined, { panelId, id, approved, trust })

// ---------------------------------------------------------------------------------------------------------------
test('aprobar, rechazar y cancelar dejan approval_decided con id, tipo, titulo, decision, origen y espera', async () => {
  const { run, panelId } = openRun('chat-e24-decisiones')
  const chatId = 'chat-e24-decisiones'

  const approved = requestSessionToolApproval(chatId, 'Ejecutar comando', 'npm test')
  await new Promise(resolve => setTimeout(resolve, 15))
  const approvedId = pendingId(chatId)
  respond(panelId, approvedId, true)
  assert.equal(await approved, true)

  const rejected = requestHardToolApproval(chatId, 'Cerrar la app', 'notepad.exe')
  const rejectedId = pendingId(chatId)
  respond(panelId, rejectedId, false)
  assert.equal(await rejected, false)

  const cancelled = requestSessionToolApproval(chatId, 'Escribir archivo', 'nota.txt')
  const cancelledId = pendingId(chatId)
  getSession(chatId).currentTurnAbort = new AbortController() // hay algo que cancelar
  cancelSessionTurn(chatId)
  assert.equal(await cancelled, false)

  const events = decided(run.runId)
  assert.deepEqual(events.map(event => [event.approvalId, event.kind, event.title, event.decision, event.origin]), [
    [approvedId, 'session', 'Ejecutar comando', 'aprobada', 'pc'],
    [rejectedId, 'hard', 'Cerrar la app', 'rechazada', 'pc'],
    [cancelledId, 'session', 'Escribir archivo', 'cancelada', 'sistema']
  ])
  assert.equal(events[2].reason, 'turno cancelado', 'nadie la decidio: se anulo con el turno')
  assert.ok((events[0].waitedMs as number) >= 10, 'cuanto espero la respuesta humana')
  const at = listRunEvents(run.runId).filter(event => event.kind === 'approval_decided').map(event => event.at)
  assert.ok(at.every(Boolean), 'con hora')
  const requested = listRunEvents(run.runId).filter(event => event.kind === 'approval_requested').map(event => event.payload.kind)
  assert.deepEqual(requested, ['session', 'hard', 'session'], 'el pedido tambien lleva su tipo')
  endRun(run, 'cancelado')
})

test('confianza de sesion: se registra si se activo o se ignoro, y lo que aprueba despues sola queda con origen confianza', async () => {
  const { run, panelId } = openRun('chat-e24-confianza')
  const chatId = 'chat-e24-confianza'
  try {
    const hard = requestHardToolApproval(chatId, 'Bloquear la pantalla', '')
    respond(panelId, pendingId(chatId), true, true)
    await hard
    assert.equal(getSession(chatId).toolTrustSession, false, 'una dura no activa la confianza (E5.0)')

    const soft = requestSessionToolApproval(chatId, 'Buscar en la web', 'amatista')
    respond(panelId, pendingId(chatId), true, true)
    await soft
    assert.equal(getSession(chatId).toolTrustSession, true)

    assert.equal(await requestSessionToolApproval(chatId, 'Buscar otra vez', 'x'), true, 'aprobada sola')
    assert.deepEqual(decided(run.runId).map(event => [event.title, event.decision, event.origin, event.trust ?? null]), [
      ['Bloquear la pantalla', 'aprobada', 'pc', 'ignorada'],
      ['Buscar en la web', 'aprobada', 'pc', 'activada'],
      ['Buscar otra vez', 'aprobada', 'confianza', null]
    ])
  } finally {
    setSessionToolTrust(chatId, false)
    endRun(run, 'terminado')
  }
})

test('Codex: la respuesta de la PC queda como decision, y un pedido sin responder se anula al terminar el turno', async () => {
  const { session, run, panelId } = openRun('chat-e24-codex')
  const chatId = 'chat-e24-codex'
  class FakeCodex extends EventEmitter { respondToServerRequest(): void {} stop(): void {} }
  const client = new FakeCodex()
  session.codexClient = client as unknown as typeof session.codexClient
  wireCodex(chatId, client as unknown as Parameters<typeof wireCodex>[1])
  client.emit('serverRequest', { id: 7, method: 'item/commandExecution/requestApproval', params: { command: 'npm test' } })
  client.emit('serverRequest', { id: 8, method: 'item/fileChange/requestApproval', params: {} })
  client.emit('serverRequest', { id: 9, method: 'item/commandExecution/requestApproval', params: {} })

  await ipcHandler('agent:reply')(undefined, { panelId, requestId: 7, result: { decision: 'acceptForSession' } })
  await ipcHandler('agent:reply')(undefined, { panelId, requestId: 8, result: { decision: 'decline' } })
  cancelPendingServerRequests(chatId, 'fin del turno') // lo que hace el finally de runTurnForWindow

  assert.deepEqual(decided(run.runId).map(event => [event.approvalId, event.kind, event.title, event.decision, event.origin, event.trust ?? event.reason ?? null]), [
    ['7', 'codex-server-request', 'item/commandExecution/requestApproval', 'aprobada', 'pc', 'activada'],
    ['8', 'codex-server-request', 'item/fileChange/requestApproval', 'rechazada', 'pc', null],
    ['9', 'codex-server-request', 'item/commandExecution/requestApproval', 'cancelada', 'sistema', 'fin del turno']
  ])
  assert.equal(listRunEvents(run.runId).filter(event => event.kind === 'approval_requested').length, 3, 'los 3 pedidos quedaron registrados')
  endRun(run, 'terminado')
})

test('respuestas de Codex: todas las del protocolo (0.157.1) se traducen, y una desconocida queda como otra con su valor', () => {
  assert.deepEqual(codexApprovalDecision({ decision: 'accept' }), { decision: 'aprobada' })
  assert.deepEqual(codexApprovalDecision({ decision: 'acceptForSession' }), { decision: 'aprobada', trust: 'activada' })
  assert.deepEqual(codexApprovalDecision({ decision: { acceptWithExecpolicyAmendment: { execpolicy_amendment: [] } } }), { decision: 'aprobada', rawDecision: 'acceptWithExecpolicyAmendment' })
  assert.deepEqual(codexApprovalDecision({ decision: { applyNetworkPolicyAmendment: {} } }), { decision: 'aprobada', rawDecision: 'applyNetworkPolicyAmendment' })
  assert.deepEqual(codexApprovalDecision({ decision: 'decline' }), { decision: 'rechazada' })
  assert.deepEqual(codexApprovalDecision({ decision: 'cancel' }), { decision: 'cancelada' })
  assert.deepEqual(codexApprovalDecision({ action: 'accept' }), { decision: 'aprobada' }, 'elicitaciones')
  assert.deepEqual(codexApprovalDecision({ decision: 'algo-nuevo' }), { decision: 'otra', rawDecision: 'algo-nuevo' })
})

test('el plan aprobado de exit_plan_mode queda como nota de la ejecucion, despues de la decision humana', async () => {
  const { session, run, panelId } = openRun('chat-e24-plan')
  const chatId = 'chat-e24-plan'
  enablePlanMode(chatId, false)
  const plan = '1. Leer el modulo\n2. Agregar la prueba\n3. Corregir'
  const result = toolRegistry.execute('exit_plan_mode', { plan }, buildSessionToolContext(chatId, session))
  await new Promise(resolve => setTimeout(resolve, 10))
  respond(panelId, pendingId(chatId), true)
  assert.equal((await result).ok, true)
  const events = listRunEvents(run.runId).filter(event => event.kind === 'approval_decided' || event.kind === 'human_note')
  assert.deepEqual(events.map(event => event.kind), ['approval_decided', 'human_note'])
  assert.deepEqual(events[1].payload, { kind: 'plan-aprobado', text: plan })
  assert.equal(events[0].payload.origin, 'pc')

  // Rechazado: no hay nota.
  enablePlanMode(chatId, false)
  const rejected = toolRegistry.execute('exit_plan_mode', { plan: 'otro plan' }, buildSessionToolContext(chatId, session))
  await new Promise(resolve => setTimeout(resolve, 10))
  respond(panelId, pendingId(chatId), false)
  assert.equal((await rejected).ok, false)
  assert.equal(listRunEvents(run.runId).filter(event => event.kind === 'human_note').length, 1)
  endRun(run, 'terminado')
})

test('la recuperacion de E1.6 reconoce approval_decided: una accion con su aprobacion ya decidida no figura como esperandola', async () => {
  const { run, panelId } = openRun('chat-e24-recuperacion')
  const chatId = 'chat-e24-recuperacion'
  const pending = requestSessionToolApproval(chatId, 'Ejecutar comando', 'npm run build')
  respond(panelId, pendingId(chatId), true)
  await pending
  // Una accion que empezo y quedo sin terminar (como si la app se hubiera cortado durante el comando).
  const { appendRunEvent } = await import('../../src/main/run-store')
  appendRunEvent(run, 'action_started', { actionId: 'act_1', tool: 'run_command', target: 'npm run build' })
  const list = unfinishedActions(run.runId)
  assert.equal(list.length, 1)
  assert.equal(list[0].awaitingApproval, false)
  endRun(run, 'terminado')
})
