// E3.1 (docs/_arch/evolucion/CONTRACT_E3_PARALELISMO_AISLADO.md §3.2, decisiones 5 y 7 del plan): parallel_ask corre
// cada sub-tarea en un CHAT HIJO del chat de origen, en una sesion en segundo plano SIN panel. Esta prueba cubre lo que
// el usuario ve y lo que no se puede romper sin que nadie lo note:
//  - la sub-tarea corre sin panel; su pedido y su respuesta quedan guardados en el chat hijo (parent_chat_id = origen);
//  - corre con el modelo del origen pero nunca en "Acceso completo"; no cambia lo sugerido en la configuracion;
//  - sus aprobaciones aparecen en el panel de ORIGEN con su etiqueta, se contestan desde ahi (handler IPC real), y un
//    "confiar" desde ahi nunca activa la confianza de nadie; otro panel no las puede contestar;
//  - como mucho MAX_CONCURRENT_SUBTASKS (4) a la vez, sin contar en el tope de las sesiones del usuario;
//  - al terminar la sesion de la sub-tarea se desconecta y el chat queda; el chat hijo nunca es "principal".
//
// Codigo de produccion real de punta a punta (orquestador, connectSessionForWindow, runTurnForWindow, ApiAgentRuntime,
// tool-registry, chat-store); el unico falso es el modelo, un servidor HTTP local (_support/fake-subtask-model.ts), y la
// ventana principal, que solo anota lo que se le manda.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ipcMain, safeStorage, type BrowserWindow } from 'electron'
import { connectSessionForWindow, registerAgentIpc, runTurnForWindow } from '../../src/main/ipc-agent'
import {
  attachPanelToChat,
  cancelSessionTurn,
  countConnectedSessions,
  detachPanelFromChat,
  disconnectSession,
  getSession,
  MAX_CONCURRENT_SUBTASKS,
  sessionRegistry,
  setMainWindow,
  setSettings,
  settings
} from '../../src/main/runtime-state'
import { ensureChatSession, getChatDatabase, isPrincipalChat, loadChatMessages } from '../../src/main/chat-store'
import { PLAN_IDENTITY_CHANGED, planParallelAsk, runParallelAsk, subtaskSlotsInUse } from '../../src/main/parallel-orchestrator'
import type { ModelProfile, ProviderProfile } from '../../src/shared/types'
import { startFakeSubtaskModel, until, type FakeSubtaskModel } from './_support/fake-subtask-model'

const workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'amatista-e31-')))
const ORIGIN = 'chat-e31-origen'
const ORIGIN_PANEL = 'panel-e31-origen'
const OTHER = 'chat-e31-otro'
const OTHER_PANEL = 'panel-e31-otro'

/** Lo que main le manda a la ventana (paneles y shell). */
const sent: Array<{ channel: string; payload: Record<string, unknown> }> = []
setMainWindow({
  isDestroyed: () => false,
  webContents: { isDestroyed: () => false, send: (channel: string, payload: Record<string, unknown>) => { sent.push({ channel, payload }) } }
} as unknown as BrowserWindow)
registerAgentIpc()

let fake: FakeSubtaskModel

/** Corre `body`; si falla con algo en curso, cancela el turno del origen y sus sub-tareas (anula sus aprobaciones) y
 *  espera que terminen: una prueba que falla a mitad no deja la corrida colgada. */
async function guarded<T>(running: Promise<unknown>, body: () => Promise<T>): Promise<T> {
  try {
    return await body()
  } catch (error) {
    // Por el id (sub_...) y no por el enlace: si lo que fallo es justamente el enlace, igual se cancelan.
    for (const chatId of sessionRegistry.keys()) {
      if (chatId.startsWith('sub_')) cancelSessionTurn(chatId)
    }
    cancelSessionTurn(ORIGIN)
    await settleWithin(running).catch(() => {})
    throw error
  }
}

/** Espera `running` hasta `ms`; si no termina, suelta el modelo falso (para no colgar la corrida) y falla. */
async function settleWithin<T>(running: Promise<T>, ms = 5000): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      fake.setHolding(false)
      fake.release()
      reject(new Error(`no termino en ${ms} ms`))
    }, ms)
  })
  try {
    return await Promise.race([running, timeout])
  } finally {
    clearTimeout(timer)
  }
}

function respond(payload: { panelId: string; id: string; approved: boolean; trust?: boolean }): { success: boolean; trustIgnored?: boolean } {
  const handlers = (ipcMain as unknown as { __handlers: Map<string, (...args: unknown[]) => unknown> }).__handlers
  return handlers.get('agent:toolApproval:respond')!(undefined, payload) as { success: boolean; trustIgnored?: boolean }
}

function childRow(chatId: string): { parent_chat_id: string | null; title: string } | undefined {
  return getChatDatabase().prepare('SELECT parent_chat_id, title FROM chat_sessions WHERE id = ?').get(chatId) as { parent_chat_id: string | null; title: string } | undefined
}
function childCount(): number {
  return (getChatDatabase().prepare('SELECT COUNT(*) AS n FROM chat_sessions WHERE parent_chat_id = ?').get(ORIGIN) as { n: number }).n
}

function connectedByHand(chatId: string, provider: ProviderProfile, model: ModelProfile, sandbox: 'danger-full-access' | 'workspace-write'): void {
  const session = getSession(chatId)
  session.activeRuntime = 'openai-chat'
  session.activeChatId = chatId
  session.activeWorkspace = workspace
  session.sandbox = sandbox
  session.turnInFlight = false
  session.provider = provider
  session.model = model
}

before(async () => {
  fake = await startFakeSubtaskModel()
  const model: ModelProfile = { id: 'm-e31', providerId: 'p-e31', displayName: 'Modelo E3.1', model: 'gpt-e31', runtime: 'openai-chat', enabled: true, capabilities: { tools: true, reasoning: false, vision: false, web: false } }
  const provider = { id: 'p-e31', name: 'API de prueba', type: 'openrouter', authMode: 'api-key', apiKey: 'clave-de-prueba', endpoint: fake.endpoint, enabled: true, models: [model] } as unknown as ProviderProfile
  setSettings({ providers: [provider], projectRoots: [] })
  ensureChatSession({ id: ORIGIN, title: 'Origen E3.1', workspacePath: workspace, workspaceName: 'ws', providerId: 'p-e31', modelId: 'm-e31' })
  ensureChatSession({ id: OTHER, title: 'Otro E3.1', workspacePath: workspace, workspaceName: 'ws', providerId: 'p-e31', modelId: 'm-e31' })
  // El origen se conecta DE VERDAD (su contexto de herramientas por API es el que llama a parallel_ask); conectar guarda
  // la configuracion, asi que el cifrado local del stub se habilita solo para esta prueba (storage aislado).
  // El origen en "Acceso completo": las sub-tareas igual tienen que pedir cada escritura.
  const stubStorage = safeStorage as unknown as { isEncryptionAvailable: () => boolean }
  stubStorage.isEncryptionAvailable = () => true
  await connectSessionForWindow(ORIGIN, { providerId: 'p-e31', modelId: 'm-e31', workspace, chatId: ORIGIN, sandbox: 'danger-full-access' })
  connectedByHand(OTHER, provider, model, 'workspace-write')
  attachPanelToChat(ORIGIN_PANEL, ORIGIN)
  attachPanelToChat(OTHER_PANEL, OTHER)
  // Lo "sugerido" (la ultima conexion del usuario): una sub-tarea no lo puede cambiar.
  setSettings({ ...settings, activeProviderId: 'marca-proveedor', activeModelId: 'marca-modelo' })
})

after(async () => {
  for (const [chatId, panelId] of [[ORIGIN, ORIGIN_PANEL], [OTHER, OTHER_PANEL]]) {
    detachPanelFromChat(panelId)
    disconnectSession(chatId)
    sessionRegistry.delete(chatId)
  }
  await fake.close()
  fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})

test('planificar: el modelo y la carpeta del origen, nunca "Acceso completo", y el dialogo lo dice', () => {
  const plan = planParallelAsk(ORIGIN, ['uno', 'dos'])
  assert.equal(plan.ok, true, JSON.stringify(plan))
  if (!plan.ok) return
  assert.deepEqual(plan.assignments.map(a => [a.index, a.label, a.providerId, a.modelId, a.workspace, a.sandbox]), [
    [1, 'Sub-tarea 1', 'p-e31', 'm-e31', workspace, 'workspace-write'],
    [2, 'Sub-tarea 2', 'p-e31', 'm-e31', workspace, 'workspace-write']
  ])
  assert.match(plan.approvalTitle, /2 sub-tarea\(s\)/)
  assert.match(plan.approvalDetail, /Acceso completo; las sub-tareas no/)
  assert.match(plan.approvalDetail, /1\. uno\n2\. dos$/)
})

test('una sub-tarea corre sin panel en un chat hijo: pedido y respuesta guardados, sesion desconectada al final', async () => {
  const userSessions = countConnectedSessions()
  sent.length = 0
  const plan = planParallelAsk(ORIGIN, ['Investiga tema-A', 'Investiga tema-B'])
  assert.ok(plan.ok)
  const outcomes = await runParallelAsk(plan.assignments)

  assert.deepEqual(outcomes.map(o => [o.label, o.ok, o.text]), [
    ['Sub-tarea 1', true, 'RESPUESTA: Investiga tema-A'],
    ['Sub-tarea 2', true, 'RESPUESTA: Investiga tema-B']
  ])
  for (const [i, outcome] of outcomes.entries()) {
    const chatId = outcome.chatId!
    assert.match(chatId, /^sub_/)
    const row = childRow(chatId)
    assert.equal(row?.parent_chat_id, ORIGIN, 'el chat hijo queda colgado del origen')
    assert.equal(row?.title, outcome.chatTitle)
    assert.match(row!.title, new RegExp(`^Sub-tarea ${i + 1} · Investiga tema-`))
    const stored = loadChatMessages(chatId)
    assert.deepEqual(stored.map(m => m.role), ['user', 'assistant'], 'main guardo el pedido y la respuesta')
    assert.match(stored[0].text, /Investiga tema-/)
    assert.equal(stored[1].text, outcome.text)
    assert.equal(isPrincipalChat(chatId), false, 'un chat hijo nunca orquesta')
    assert.equal(sessionRegistry.has(chatId), false, 'nadie lo mira: su sesion se desconecto y su estado vivo no queda')
    assert.equal(sent.filter(e => e.channel === 'chats:changed' && e.payload.chatId === chatId && e.payload.parentChatId === ORIGIN).length, 2, 'la barra lateral se entera al crearse y al terminar')
  }
  assert.equal(subtaskSlotsInUse(), 0)
  assert.equal(countConnectedSessions(), userSessions)
  assert.equal(settings.activeProviderId, 'marca-proveedor', 'una sub-tarea no cambia el proveedor sugerido')
  assert.equal(settings.activeModelId, 'marca-modelo', 'ni el modelo sugerido')
  assert.ok(isPrincipalChat(ORIGIN), 'el origen sigue siendo principal')
})

test('la aprobacion de una sub-tarea aparece en el panel de origen, etiquetada, y se contesta desde ahi', async () => {
  sent.length = 0
  const plan = planParallelAsk(ORIGIN, ['ESCRIBIR salida-e31.txt'])
  assert.ok(plan.ok)
  const running = runParallelAsk(plan.assignments)
  const CHILD_PANEL = 'panel-e31-hijo'
  const { id, subtask } = await guarded(running, async () => {
    await until(() => sent.some(e => e.channel === 'agent:toolApproval' && e.payload.panelId === ORIGIN_PANEL))
    const shown = sent.find(e => e.channel === 'agent:toolApproval' && e.payload.panelId === ORIGIN_PANEL)!.payload
    assert.equal(shown.chatId, ORIGIN, 'llega como evento del chat de origen')
    assert.match(String(shown.title), /^Sub-tarea 1: /)
    assert.equal(shown.allowTrust, false, 'sin "confiar" en el panel de origen')
    const link = shown.subtask as { chatId: string; index: number; label: string }
    assert.deepEqual([link.index, link.label], [1, 'Sub-tarea 1'])
    assert.match(link.chatId, /^sub_/)
    assert.ok(sent.some(e => e.channel === 'chats:changed' && e.payload.chatId === link.chatId), 'la barra lateral se entera mientras corre')
    const approvalId = String(shown.id)
    // El usuario abre el chat hijo mientras corre: ve su propia aprobacion (sin etiqueta: es la suya).
    const childSnapshot = attachPanelToChat(CHILD_PANEL, link.chatId)
    assert.deepEqual(childSnapshot.pendingApprovals.map(a => [a.id, a.subtask ?? null]), [[approvalId, null]])

    // Reabrir el panel de origen trae tambien las pendientes de sus sub-tareas.
    const snapshot = attachPanelToChat(ORIGIN_PANEL, ORIGIN)
    assert.deepEqual(snapshot.pendingApprovals.map(a => [a.id, a.allowTrust, a.subtask?.label]), [[approvalId, false, 'Sub-tarea 1']])

    // Otro panel (otro chat) no la puede contestar.
    assert.deepEqual(respond({ panelId: OTHER_PANEL, id: approvalId, approved: true }), { success: false })
    assert.equal(fs.existsSync(path.join(workspace, 'salida-e31.txt')), false)

    assert.deepEqual(respond({ panelId: ORIGIN_PANEL, id: approvalId, approved: true, trust: true }), { success: true, trustIgnored: true })
    assert.equal(getSession(link.chatId).toolTrustSession, false, 'ni la confianza de la sub-tarea')
    return { id: approvalId, subtask: link }
  })
  const [outcome] = await settleWithin(running)
  assert.equal(outcome.ok, true, JSON.stringify(outcome))
  assert.equal(outcome.text, 'LISTO salida-e31.txt')
  assert.equal(fs.readFileSync(path.join(workspace, 'salida-e31.txt'), 'utf8'), 'hola')
  assert.equal(getSession(ORIGIN).toolTrustSession, false, 'el "confiar" no activo la confianza del origen')
  assert.ok(sent.some(e => e.channel === 'agent:toolApprovalResolved' && e.payload.panelId === ORIGIN_PANEL && e.payload.id === id), 'el dialogo del origen se cierra')
  // Con un panel mirandolo, el chat hijo conserva su estado, pero desconectado y ya sin enlace al origen.
  const child = sessionRegistry.get(subtask.chatId)
  assert.equal(child?.activeRuntime ?? null, null, 'la sesion de la sub-tarea se desconecto')
  assert.equal(child?.subtaskOf ?? null, null)
  detachPanelFromChat(CHILD_PANEL)
  sessionRegistry.delete(subtask.chatId)
})

test('como mucho 4 sub-tareas a la vez; las demas esperan su lugar y corren despues', async () => {
  const userSessions = countConnectedSessions()
  fake.setHolding(true)
  const plan = planParallelAsk(ORIGIN, Array.from({ length: 6 }, (_, i) => `COLGAR tarea-${i + 1}`))
  assert.ok(plan.ok)
  const running = runParallelAsk(plan.assignments)
  try {
    await until(() => fake.held() === MAX_CONCURRENT_SUBTASKS)
    await new Promise(resolve => setTimeout(resolve, 150))
    assert.equal(fake.held(), MAX_CONCURRENT_SUBTASKS, 'la quinta y la sexta no arrancan')
    assert.equal(subtaskSlotsInUse(), MAX_CONCURRENT_SUBTASKS)
    assert.equal(countConnectedSessions(), userSessions, 'las sub-tareas no ocupan lugares de las sesiones del usuario')
  } finally {
    fake.setHolding(false)
    fake.release()
  }
  const outcomes = await settleWithin(running)
  assert.deepEqual(outcomes.map(o => o.ok), [true, true, true, true, true, true])
  assert.equal(fake.maxHeld(), MAX_CONCURRENT_SUBTASKS)
  assert.equal(subtaskSlotsInUse(), 0)
})

test('cancelar el turno de origen cancela las que corren y las que esperan no arrancan', async () => {
  fake.setHolding(true)
  const before = childCount()
  const plan = planParallelAsk(ORIGIN, Array.from({ length: 5 }, (_, i) => `COLGAR cancelable-${i + 1}`))
  assert.ok(plan.ok)
  const origin = new AbortController()
  const running = runParallelAsk(plan.assignments, origin.signal)
  try {
    await until(() => fake.held() === MAX_CONCURRENT_SUBTASKS)
  } finally {
    origin.abort() // siempre: si no, las sub-tareas colgadas mantendrian vivo el proceso de la prueba
    fake.setHolding(false)
  }
  const outcomes = await settleWithin(running)
  assert.deepEqual(outcomes.slice(0, 4).map(o => [o.ok, /^Cancelado/.test(o.error ?? '')]), [[false, true], [false, true], [false, true], [false, true]])
  assert.equal(outcomes[4].ok, false)
  assert.match(outcomes[4].error ?? '', /antes de que esta sub-tarea arrancara/)
  assert.equal(outcomes[4].chatId, undefined, 'la que no arranco no creo chat')
  assert.equal(childCount(), before + 4)
  await until(() => fake.held() === 0)
  assert.equal(subtaskSlotsInUse(), 0)
})

test('camino API real: el turno del origen llama a parallel_ask, se aprueba en su panel y recibe el texto de main', async () => {
  sent.length = 0
  const turn = runTurnForWindow(ORIGIN, { text: 'REPARTIR tema-X | tema-Y', chatId: ORIGIN, providerId: 'p-e31', modelId: 'm-e31', sandbox: 'danger-full-access' })
  await guarded(turn, async () => {
    await until(() => sent.some(e => e.channel === 'agent:toolApproval' && e.payload.panelId === ORIGIN_PANEL))
    const shown = sent.find(e => e.channel === 'agent:toolApproval' && e.payload.panelId === ORIGIN_PANEL)!.payload
    assert.match(String(shown.title), /^Repartir 2 sub-tarea\(s\) en paralelo, en chats nuevos/)
    assert.match(String(shown.detail), /1\. tema-X\n2\. tema-Y$/)
    assert.equal(shown.subtask, undefined, 'es una aprobacion del origen, no de una sub-tarea')
    assert.deepEqual(respond({ panelId: ORIGIN_PANEL, id: String(shown.id), approved: true }), { success: true, trustIgnored: false })
  })
  const result = await settleWithin(turn, 8000)
  assert.equal(result.success, true)
  assert.match(result.text ?? '', /^REPARTIDO: Resultados de 2 sub-tarea\(s\) en paralelo/)
  assert.match(result.text ?? '', /## Sub-tarea 1 -- resuelta \(Modelo E3\.1\) · chat «Sub-tarea 1 · tema-X»\nRESPUESTA: tema-X/)
  assert.match(result.text ?? '', /## Sub-tarea 2 -- resuelta \(Modelo E3\.1\) · chat «Sub-tarea 2 · tema-Y»\nRESPUESTA: tema-Y/)
})

test('camino API real: si el origen cambia de permisos mientras se aprueba, no corre ninguna', async () => {
  sent.length = 0
  const chatsBefore = childCount()
  const requestsBefore = fake.requests.length
  const turn = runTurnForWindow(ORIGIN, { text: 'REPARTIR tema-Z', chatId: ORIGIN, providerId: 'p-e31', modelId: 'm-e31', sandbox: 'danger-full-access' })
  try {
    await guarded(turn, () => until(() => sent.some(e => e.channel === 'agent:toolApproval' && e.payload.panelId === ORIGIN_PANEL)))
    const shown = sent.find(e => e.channel === 'agent:toolApproval' && e.payload.panelId === ORIGIN_PANEL)!.payload
    getSession(ORIGIN).sandbox = 'read-only' // se "reconecto" con otros permisos mientras el dialogo estaba abierto
    respond({ panelId: ORIGIN_PANEL, id: String(shown.id), approved: true })
    const result = await settleWithin(turn, 8000)
    assert.equal(result.success, true)
    assert.ok((result.text ?? '').includes(PLAN_IDENTITY_CHANGED), result.text)
  } finally {
    getSession(ORIGIN).sandbox = 'danger-full-access'
  }
  assert.equal(childCount(), chatsBefore, 'ningun chat hijo')
  assert.deepEqual(fake.requests.slice(requestsBefore).filter(text => text === 'tema-Z'), [], 'ninguna sub-tarea llego al modelo')
})
