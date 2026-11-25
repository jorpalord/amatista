// E3.1 + E3.2 (docs/_arch/evolucion/CONTRACT_E3_PARALELISMO_AISLADO.md §3.1 y §3.2): parallel_ask arma un PLAN que
// main guarda y el humano aprueba entero (eligiendo el modelo de cada sub-tarea), y corre cada nodo en un CHAT HIJO del
// chat de origen, en una sesion en segundo plano SIN panel, respetando las dependencias. Esta prueba cubre lo que el
// usuario ve y lo que no se puede romper sin que nadie lo note:
//  - el plan: su aprobacion (tipo 'plan', sin "confiar", con el rol, los permisos, las dependencias y las opciones de
//    modelo de cada nodo); rechazarlo no corre nada; el modelo elegido por el humano es el que corre; un modelo que no
//    estaba entre las opciones (o un nodo que no existe) rechaza el plan; "confiar" nunca lo cubre;
//  - las dependencias: un nodo espera a los suyos y recibe sus respuestas; si uno falla, los que dependen de el quedan
//    bloqueados sin correr; los independientes terminan igual;
//  - la sub-tarea corre sin panel; su pedido y su respuesta quedan guardados en el chat hijo (parent_chat_id = origen);
//    nunca en "Acceso completo"; no cambia lo sugerido en la configuracion;
//  - sus aprobaciones aparecen en el panel de ORIGEN con su etiqueta y se contestan desde ahi; otro panel no puede;
//  - como mucho MAX_CONCURRENT_SUBTASKS (4) a la vez, sin contar en el tope de las sesiones del usuario;
//  - cancelar el origen cancela las que corren y las que esperan no arrancan; un plan corre una sola vez.
//
// Codigo de produccion real de punta a punta (orquestador, plan, connectSessionForWindow, runTurnForWindow,
// ApiAgentRuntime, tool-registry, chat-store); el unico falso es el modelo, un servidor HTTP local
// (_support/fake-subtask-model.ts), y la ventana principal, que solo anota lo que se le manda.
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
import {
  approveParallelPlan,
  draftParallelPlan,
  PLAN_IDENTITY_CHANGED,
  runApprovedPlan,
  subtaskSlotsInUse,
  type RunPlanResult
} from '../../src/main/parallel-orchestrator'
import { getStoredPlan, planContentHash } from '../../src/main/parallel-plan'
import type { ModelProfile, PlanApprovalView, PlanTarget, ProviderProfile } from '../../src/shared/types'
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
const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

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
    // Una aprobacion de plan todavia pendiente en el origen (sin turno que cancelar): se rechaza.
    for (const id of getSession(ORIGIN).pendingToolApprovals.keys()) respond({ panelId: ORIGIN_PANEL, id, approved: false })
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

function respond(payload: { panelId: string; id: string; approved: boolean; trust?: boolean; planTargets?: unknown }): { success: boolean; trustIgnored?: boolean } {
  const handlers = (ipcMain as unknown as { __handlers: Map<string, (...args: unknown[]) => unknown> }).__handlers
  return handlers.get('agent:toolApproval:respond')!(undefined, payload) as { success: boolean; trustIgnored?: boolean }
}

/** La aprobacion del plan `planId`, tal como le llega al panel de origen. */
async function shownPlan(planId: string): Promise<Record<string, unknown>> {
  const find = (): Record<string, unknown> | undefined => sent.find(e =>
    e.channel === 'agent:toolApproval' && e.payload.panelId === ORIGIN_PANEL && (e.payload.plan as PlanApprovalView | undefined)?.planId === planId
  )?.payload
  await until(() => Boolean(find()))
  return find()!
}

/** El humano contesta la aprobacion del plan en el panel de origen (con `planTargets` si eligio otros modelos). */
async function decidePlan(planId: string, options: { approved?: boolean; planTargets?: Record<string, PlanTarget>; trust?: boolean } = {}) {
  const decision = approveParallelPlan(ORIGIN, planId)
  const shown = await shownPlan(planId)
  const reply = respond({ panelId: ORIGIN_PANEL, id: String(shown.id), approved: options.approved ?? true, trust: options.trust, planTargets: options.planTargets })
  return { decision: await decision, shown, reply }
}

/** Arma el plan, lo aprueba como el humano y lo corre. */
async function draftApproveRun(
  input: { subtasks?: unknown; nodes?: unknown },
  options: { planTargets?: Record<string, PlanTarget>; signal?: AbortSignal } = {}
): Promise<{ planId: string; result: Extract<RunPlanResult, { ok: true }> }> {
  const draft = draftParallelPlan(ORIGIN, input)
  assert.ok(draft.ok, JSON.stringify(draft))
  const { decision } = await decidePlan(draft.planId, { planTargets: options.planTargets })
  assert.ok(decision.approved, JSON.stringify(decision))
  const result = await runApprovedPlan(ORIGIN, draft.planId, options.signal)
  assert.ok(result.ok, JSON.stringify(result))
  return { planId: draft.planId, result }
}

function childRow(chatId: string): { parent_chat_id: string | null; title: string; model_id: string | null } | undefined {
  return getChatDatabase().prepare('SELECT parent_chat_id, title, model_id FROM chat_sessions WHERE id = ?').get(chatId) as { parent_chat_id: string | null; title: string; model_id: string | null } | undefined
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

const capabilities = { tools: true, reasoning: false, vision: false, web: false }

before(async () => {
  fake = await startFakeSubtaskModel()
  const model: ModelProfile = { id: 'm-e31', providerId: 'p-e31', displayName: 'Modelo E3.1', model: 'gpt-e31', runtime: 'openai-chat', enabled: true, capabilities }
  const provider = {
    id: 'p-e31', name: 'API de prueba', type: 'openrouter', authMode: 'api-key', apiKey: 'clave-de-prueba', endpoint: fake.endpoint, enabled: true,
    models: [
      model,
      { id: 'm-e31b', providerId: 'p-e31', displayName: 'Modelo B', model: 'gpt-e31b', runtime: 'openai-chat', enabled: true, capabilities },
      { id: 'm-apagado', providerId: 'p-e31', displayName: 'Apagado', model: 'gpt-apagado', runtime: 'openai-chat', enabled: false, capabilities },
      { id: 'm-imagen', providerId: 'p-e31', displayName: 'Imagenes', model: 'gpt-image-1', runtime: 'openai-chat', enabled: true, capabilities }
    ]
  } as unknown as ProviderProfile
  // Ni Codex (sus aprobaciones todavia no llegan al origen) ni DeepSeek PWA (necesita su vista) se ofrecen para un nodo.
  const codex = { id: 'p-codex', name: 'Codex', type: 'openai-codex', authMode: 'api-key', apiKey: 'x', enabled: true, models: [{ id: 'm-codex', providerId: 'p-codex', displayName: 'Codex', model: 'gpt-codex', runtime: 'codex-api', enabled: true, capabilities }] } as unknown as ProviderProfile
  const pwa = { id: 'p-pwa', name: 'DeepSeek', type: 'deepseek-pwa', authMode: 'subscription', enabled: true, models: [{ id: 'm-pwa', providerId: 'p-pwa', displayName: 'DeepSeek', model: 'deepseek-web', runtime: 'deepseek-pwa', enabled: true, capabilities }] } as unknown as ProviderProfile
  setSettings({ providers: [provider, codex, pwa], projectRoots: [] })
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

test('el plan: se guarda como borrador; su aprobacion (sin confiar) muestra rol, permisos, dependencias y modelos; rechazarlo no corre nada', async () => {
  sent.length = 0
  const chatsBefore = childCount()
  const draft = draftParallelPlan(ORIGIN, { nodes: [
    { id: 'a', title: 'Mirar', instructions: 'uno', role: 'analisis' },
    { id: 'b', instructions: 'dos', dependsOn: ['a'] }
  ] })
  assert.ok(draft.ok, JSON.stringify(draft))
  assert.equal(getStoredPlan(draft.planId)!.status, 'borrador')

  const { decision, shown } = await decidePlan(draft.planId, { approved: false })
  assert.equal(shown.kind, 'plan')
  assert.equal(shown.allowTrust, false, 'sin "confiar": cada reparto se aprueba')
  assert.match(String(shown.title), /^Repartir 2 sub-tarea\(s\) en paralelo, en chats nuevos/)
  assert.match(String(shown.detail), /Acceso completo; las sub-tareas no/)
  assert.match(String(shown.detail), /2\. dos — implementación, depende de 1 — Modelo E3\.1\ndos$/)
  const view = shown.plan as PlanApprovalView
  assert.deepEqual(view.nodes.map(n => [n.id, n.index, n.title, n.role, n.sandbox, n.dependsOn, n.target.modelId]), [
    ['a', 1, 'Mirar', 'analisis', 'read-only', [], 'm-e31'],
    ['b', 2, 'dos', 'implementacion', 'workspace-write', ['a'], 'm-e31']
  ])
  assert.deepEqual(view.modelOptions, [
    { providerId: 'p-e31', modelId: 'm-e31', label: 'Modelo E3.1 · API de prueba' },
    { providerId: 'p-e31', modelId: 'm-e31b', label: 'Modelo B · API de prueba' }
  ], 'ni el apagado, ni el de imagenes, ni Codex, ni DeepSeek PWA')
  assert.deepEqual(decision, { approved: false })
  assert.equal(getStoredPlan(draft.planId)!.status, 'rechazado')
  assert.equal(childCount(), chatsBefore)
  const again = await runApprovedPlan(ORIGIN, draft.planId)
  assert.equal(again.ok, false, 'un plan rechazado no corre')
})

test('una sub-tarea corre sin panel en un chat hijo: pedido y respuesta guardados, sesion desconectada al final', async () => {
  const userSessions = countConnectedSessions()
  sent.length = 0
  const { planId, result } = await draftApproveRun({ subtasks: ['Investiga tema-A', 'Investiga tema-B'] })
  const outcomes = result.outcomes
  assert.deepEqual(outcomes.map(o => [o.label, o.nodeId, o.ok, o.text]), [
    ['Sub-tarea 1', 'n1', true, 'RESPUESTA: Investiga tema-A'],
    ['Sub-tarea 2', 'n2', true, 'RESPUESTA: Investiga tema-B']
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
  assert.equal(getStoredPlan(planId)!.status, 'terminado')
  assert.equal(subtaskSlotsInUse(), 0)
  assert.equal(countConnectedSessions(), userSessions)
  assert.equal(settings.activeProviderId, 'marca-proveedor', 'una sub-tarea no cambia el proveedor sugerido')
  assert.equal(settings.activeModelId, 'marca-modelo', 'ni el modelo sugerido')
  assert.ok(isPrincipalChat(ORIGIN), 'el origen sigue siendo principal')
  const twice = await runApprovedPlan(ORIGIN, planId)
  assert.equal(twice.ok, false, 'un plan corre una sola vez')
  if (!twice.ok) assert.match(twice.error, /no está aprobado para correr \(está terminado\)/)
})

test('el modelo que el humano elige para cada nodo es el que corre, y queda dentro del plan aprobado y de su hash', async () => {
  const { planId, result } = await draftApproveRun(
    { nodes: [{ id: 'x', instructions: 'modelo-x' }, { id: 'y', instructions: 'modelo-y' }] },
    { planTargets: { x: { providerId: 'p-e31', modelId: 'm-e31b' } } }
  )
  assert.equal(fake.calls.find(c => c.text === 'modelo-x')?.model, 'gpt-e31b', 'x corrio con el modelo elegido')
  assert.equal(fake.calls.find(c => c.text === 'modelo-y')?.model, 'gpt-e31', 'y, con el propuesto')
  assert.deepEqual(result.outcomes.map(o => [o.nodeId, o.modelLabel]), [['x', 'Modelo B'], ['y', 'Modelo E3.1']])
  assert.equal(childRow(result.outcomes[0].chatId!)?.model_id, 'm-e31b')
  const stored = getStoredPlan(planId)!
  assert.deepEqual(stored.plan.nodes.map(n => n.target.modelId), ['m-e31b', 'm-e31'])
  assert.equal(stored.contentHash, planContentHash(stored.plan))
})

test('un modelo que no estaba entre las opciones, o un nodo que no esta en el plan, rechaza el plan entero', async () => {
  const chatsBefore = childCount()
  const codexPick = draftParallelPlan(ORIGIN, { subtasks: ['no deberia correr'] })
  assert.ok(codexPick.ok)
  const viaCodex = await decidePlan(codexPick.planId, { planTargets: { n1: { providerId: 'p-codex', modelId: 'm-codex' } } })
  assert.equal(viaCodex.decision.approved, false)
  assert.match(viaCodex.decision.approved ? '' : viaCodex.decision.error ?? '', /no está disponible/)
  assert.equal(getStoredPlan(codexPick.planId)!.status, 'rechazado')

  const ghost = draftParallelPlan(ORIGIN, { subtasks: ['tampoco'] })
  assert.ok(ghost.ok)
  const viaGhost = await decidePlan(ghost.planId, { planTargets: { zz: { providerId: 'p-e31', modelId: 'm-e31' } } })
  assert.match(viaGhost.decision.approved ? '' : viaGhost.decision.error ?? '', /no están en el plan \(zz\)/)
  assert.equal(childCount(), chatsBefore)
})

test('"confiar" nunca cubre un plan: con la confianza activa igual se pregunta, y el tilde se ignora', async () => {
  const session = getSession(ORIGIN)
  session.toolTrustSession = true
  try {
    const draft = draftParallelPlan(ORIGIN, { subtasks: ['con confianza'] })
    assert.ok(draft.ok)
    const { decision, reply } = await decidePlan(draft.planId, { trust: true })
    assert.equal(decision.approved, true, 'se aprobo por el humano, mostrandolo')
    assert.deepEqual(reply, { success: true, trustIgnored: true })
    const result = await runApprovedPlan(ORIGIN, draft.planId)
    assert.ok(result.ok)
  } finally {
    session.toolTrustSession = false
  }
})

test('dependencias: un nodo espera a los suyos y recibe sus respuestas; los independientes corren a la vez', async () => {
  fake.setHolding(true)
  const running = draftApproveRun({ nodes: [
    { id: 'd1', title: 'Primera', instructions: 'COLGAR dep-1' },
    { id: 'd2', title: 'Segunda', instructions: 'dep-2' },
    { id: 'd3', title: 'Final', instructions: 'final-dep', dependsOn: ['d1', 'd2'], role: 'revision' }
  ] })
  await guarded(running, async () => {
    await until(() => fake.held() === 1 && fake.requests.includes('dep-2'))
    await sleep(150)
    assert.equal(fake.requests.some(text => text.startsWith('final-dep')), false, 'd3 no arranca mientras d1 sigue')
  })
  fake.setHolding(false)
  fake.release()
  const { planId, result } = await settleWithin(running)
  assert.deepEqual(result.outcomes.map(o => [o.nodeId, o.ok]), [['d1', true], ['d2', true], ['d3', true]])
  const finalRequest = fake.requests.find(text => text.startsWith('final-dep'))!
  assert.match(finalRequest, /Respuestas de las sub-tareas de las que depende esta/)
  assert.ok(finalRequest.includes('## Sub-tarea 1 · Primera\nRESPUESTA: COLGAR dep-1'), finalRequest)
  assert.ok(finalRequest.includes('## Sub-tarea 2 · Segunda\nRESPUESTA: dep-2'), finalRequest)
  assert.ok(fake.requests.indexOf(finalRequest) > fake.requests.indexOf('COLGAR dep-1'))
  assert.equal(getStoredPlan(planId)!.plan.nodes[2].sandbox, 'read-only', 'una revision corre en solo lectura')
})

test('dependencias: si un nodo falla, los que dependen de el quedan bloqueados sin correr; los independientes terminan', async () => {
  const before = childCount()
  const { result } = await draftApproveRun({ nodes: [
    { id: 'f1', instructions: 'FALLAR primero' },
    { id: 'f2', instructions: 'depende-de-falla', dependsOn: ['f1'] },
    { id: 'f3', instructions: 'independiente-ok' }
  ] })
  const [failed, blocked, independent] = result.outcomes
  assert.equal(failed.ok, false)
  assert.equal(blocked.ok, false)
  assert.equal(blocked.blocked, true)
  assert.match(blocked.error ?? '', /^Bloqueada: depende de Sub-tarea 1, que no terminó bien/)
  assert.equal(blocked.chatId, undefined, 'la bloqueada no crea chat')
  assert.equal(independent.ok, true)
  assert.equal(fake.requests.includes('depende-de-falla'), false, 'nunca llego al modelo')
  assert.equal(childCount(), before + 2)
  assert.match(result.output, /## Sub-tarea 2 \(f2\) -- BLOQUEADA/)
})

test('la aprobacion de una sub-tarea aparece en el panel de origen, etiquetada, y se contesta desde ahi', async () => {
  sent.length = 0
  const running = draftApproveRun({ subtasks: ['ESCRIBIR salida-e31.txt'] })
  const CHILD_PANEL = 'panel-e31-hijo'
  const childApproval = (): Record<string, unknown> | undefined =>
    sent.find(e => e.channel === 'agent:toolApproval' && e.payload.panelId === ORIGIN_PANEL && e.payload.subtask)?.payload
  const { id, subtask } = await guarded(running, async () => {
    await until(() => Boolean(childApproval()))
    const shown = childApproval()!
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
  const { result } = await settleWithin(running)
  const [outcome] = result.outcomes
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
  const running = draftApproveRun({ subtasks: Array.from({ length: 6 }, (_, i) => `COLGAR tarea-${i + 1}`) })
  try {
    await guarded(running, async () => {
      await until(() => fake.held() === MAX_CONCURRENT_SUBTASKS)
      await sleep(150)
      assert.equal(fake.held(), MAX_CONCURRENT_SUBTASKS, 'la quinta y la sexta no arrancan')
      assert.equal(subtaskSlotsInUse(), MAX_CONCURRENT_SUBTASKS)
      assert.equal(countConnectedSessions(), userSessions, 'las sub-tareas no ocupan lugares de las sesiones del usuario')
    })
  } finally {
    fake.setHolding(false)
    fake.release()
  }
  const { result } = await settleWithin(running)
  assert.deepEqual(result.outcomes.map(o => o.ok), [true, true, true, true, true, true])
  assert.equal(fake.maxHeld(), MAX_CONCURRENT_SUBTASKS)
  assert.equal(subtaskSlotsInUse(), 0)
})

test('cancelar el turno de origen cancela las que corren y las que esperan no arrancan', async () => {
  fake.setHolding(true)
  const before = childCount()
  const origin = new AbortController()
  const running = draftApproveRun({ subtasks: Array.from({ length: 5 }, (_, i) => `COLGAR cancelable-${i + 1}`) }, { signal: origin.signal })
  try {
    await guarded(running, () => until(() => fake.held() === MAX_CONCURRENT_SUBTASKS))
  } finally {
    origin.abort() // siempre: si no, las sub-tareas colgadas mantendrian vivo el proceso de la prueba
    fake.setHolding(false)
  }
  const { planId, result } = await settleWithin(running)
  const outcomes = result.outcomes
  assert.deepEqual(outcomes.slice(0, 4).map(o => [o.ok, /^Cancelado/.test(o.error ?? '')]), [[false, true], [false, true], [false, true], [false, true]])
  assert.equal(outcomes[4].ok, false)
  assert.match(outcomes[4].error ?? '', /antes de que esta sub-tarea arrancara/)
  assert.equal(outcomes[4].chatId, undefined, 'la que no arranco no creo chat')
  assert.equal(childCount(), before + 4)
  assert.equal(getStoredPlan(planId)!.status, 'cancelado')
  await until(() => fake.held() === 0)
  assert.equal(subtaskSlotsInUse(), 0)
})

test('camino API real: el turno del origen llama a parallel_ask, aprueba el plan en su panel y recibe el texto de main', async () => {
  sent.length = 0
  const turn = runTurnForWindow(ORIGIN, { text: 'REPARTIR tema-X | tema-Y', chatId: ORIGIN, providerId: 'p-e31', modelId: 'm-e31', sandbox: 'danger-full-access' })
  await guarded(turn, async () => {
    await until(() => sent.some(e => e.channel === 'agent:toolApproval' && e.payload.panelId === ORIGIN_PANEL))
    const shown = sent.find(e => e.channel === 'agent:toolApproval' && e.payload.panelId === ORIGIN_PANEL)!.payload
    assert.equal(shown.kind, 'plan')
    assert.match(String(shown.title), /^Repartir 2 sub-tarea\(s\) en paralelo, en chats nuevos/)
    assert.match(String(shown.detail), /1\. tema-X — implementación — Modelo E3\.1\ntema-X\n2\. tema-Y/)
    assert.equal(shown.subtask, undefined, 'es una aprobacion del origen, no de una sub-tarea')
    assert.deepEqual(respond({ panelId: ORIGIN_PANEL, id: String(shown.id), approved: true }), { success: true, trustIgnored: false })
  })
  const result = await settleWithin(turn, 8000)
  assert.equal(result.success, true)
  assert.match(result.text ?? '', /^REPARTIDO: Resultados de 2 sub-tarea\(s\) en paralelo/)
  assert.match(result.text ?? '', /## Sub-tarea 1 \(n1\) -- resuelta \(Modelo E3\.1\) · chat «Sub-tarea 1 · tema-X»\nRESPUESTA: tema-X/)
  assert.match(result.text ?? '', /## Sub-tarea 2 \(n2\) -- resuelta \(Modelo E3\.1\) · chat «Sub-tarea 2 · tema-Y»\nRESPUESTA: tema-Y/)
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

test('camino API real: rechazar el plan no corre nada y el modelo recibe el rechazo', async () => {
  sent.length = 0
  const chatsBefore = childCount()
  const requestsBefore = fake.requests.length
  const turn = runTurnForWindow(ORIGIN, { text: 'REPARTIR tema-rechazado', chatId: ORIGIN, providerId: 'p-e31', modelId: 'm-e31', sandbox: 'danger-full-access' })
  await guarded(turn, () => until(() => sent.some(e => e.channel === 'agent:toolApproval' && e.payload.panelId === ORIGIN_PANEL)))
  const shown = sent.find(e => e.channel === 'agent:toolApproval' && e.payload.panelId === ORIGIN_PANEL)!.payload
  respond({ panelId: ORIGIN_PANEL, id: String(shown.id), approved: false })
  const result = await settleWithin(turn, 8000)
  assert.equal(result.success, true)
  assert.match(result.text ?? '', /^REPARTIDO: El usuario rechazo repartir las sub-tareas en paralelo\./)
  assert.equal(childCount(), chatsBefore, 'ningun chat hijo')
  assert.deepEqual(fake.requests.slice(requestsBefore).filter(text => text === 'tema-rechazado'), [], 'ninguna sub-tarea llego al modelo')
  assert.equal(getStoredPlan((shown.plan as PlanApprovalView).planId)!.status, 'rechazado')
})
