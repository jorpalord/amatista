// Guard de identidad de parallel_ask (Hallazgo 2 de la 4ta revision externa), en la forma de E3.2
// (docs/_arch/evolucion/CONTRACT_E3_PARALELISMO_AISLADO.md §3.1, invariantes 3 y 4).
//
// Desde E3.2 la aprobacion cubre un PLAN guardado en main, con su hash. Antes de correrlo, runApprovedPlan comprueba
// que lo que va a correr sea exactamente lo aprobado y que nada de lo que lo rodea haya cambiado: cada comprobacion se
// prueba AISLADA (un guard degradado a comparar menos cosas no pasa), y ninguna crea un chat ni llama a un modelo.
//  - estado: solo un plan "aprobado" corre, y una sola vez; un borrador o uno ya corriendo no;
//  - dueño: el plan de otro chat no se aprueba ni corre;
//  - hash: un plan guardado que no coincide con el aprobado no corre;
//  - origen: otra carpeta, u otros permisos que cambien los de algun nodo, no corre;
//  - modelos: uno elegido que ya no esta disponible no corre;
//  - vencimiento: una aprobacion vieja no corre.
// Ademas: lo que se rechaza al armar el borrador y los permisos de cada nodo segun su rol.
//
// Sin red: el origen se arma a mano y la aprobacion se contesta con resolveToolApproval (lo mismo que hace el handler
// IPC del panel). AMATISTA_STORAGE_ROOT llega ya seteado, real y aislado, por _support/run.cjs.
import { test, before, after, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { getSession, resolveToolApproval, sessionRegistry, setSettings, settings } from '../../src/main/runtime-state'
import { getChatDatabase } from '../../src/main/chat-store'
import {
  approveParallelPlan,
  draftParallelPlan,
  nodeSandbox,
  PLAN_IDENTITY_CHANGED,
  runApprovedPlan,
  subtaskSandbox
} from '../../src/main/parallel-orchestrator'
import { APPROVED_PLAN_TTL_MS, getStoredPlan, planContentHash, transitionPlan } from '../../src/main/parallel-plan'
import { Q_CHAT_ID } from '../../src/shared/q-assistant'
import type { ModelProfile, PlanTarget, ProviderProfile, SandboxMode } from '../../src/shared/types'

const ORIGIN = 'chat-identidad-origen'
const OTHER = 'chat-identidad-otro'
const capabilities = { tools: true, reasoning: true, vision: false, web: false }

function model(id: string, runtime: ModelProfile['runtime'] = 'openai-chat'): ModelProfile {
  return { id, providerId: 'prov', displayName: `Modelo ${id}`, model: id, runtime, enabled: true, capabilities }
}
// Endpoint en un puerto local cerrado: estas pruebas nunca deberian correr un plan; si un guard roto lo dejara correr,
// el pedido falla al instante sin salir de la maquina (nunca a un proveedor real).
const provider = { id: 'prov', name: 'Proveedor', type: 'openrouter', authMode: 'api-key', apiKey: 'k', endpoint: 'http://127.1:9/v1', enabled: true, models: [model('m1'), model('m2')] } as unknown as ProviderProfile

before(() => setSettings({ providers: [provider], projectRoots: [] }))
after(() => { sessionRegistry.delete(ORIGIN); sessionRegistry.delete(OTHER) })

/** Origen conectado (a mano, sin red: planificar y aprobar no llaman a nadie). Se limpia solo. */
function connectedOrigin(t: TestContext, chatId = ORIGIN, sandbox: SandboxMode = 'workspace-write') {
  t.after(() => {
    sessionRegistry.delete(chatId)
    setSettings({ providers: [provider], projectRoots: [] })
  })
  const session = getSession(chatId)
  session.activeRuntime = 'openai-chat'
  session.activeChatId = chatId
  session.activeWorkspace = '/workspace/original'
  session.sandbox = sandbox
  session.provider = provider
  session.model = provider.models[0]
  return session
}

/** El humano aprueba el plan (lo mismo que hace el handler del panel), con `targets` si eligio otros modelos. */
async function approve(planId: string, targets?: Record<string, PlanTarget>) {
  const decision = approveParallelPlan(ORIGIN, planId)
  const pending = [...getSession(ORIGIN).pendingToolApprovals.entries()].find(([, p]) => p.plan?.planId === planId)
  assert.ok(pending, 'la aprobacion del plan quedo pendiente en el origen')
  assert.equal(pending[1].kind, 'plan')
  resolveToolApproval(ORIGIN, pending[0], true, false, 'pc', targets)
  return decision
}

async function approvedPlan(t: TestContext, input: { subtasks?: unknown; nodes?: unknown } = { subtasks: ['hace algo real'] }, sandbox: SandboxMode = 'workspace-write') {
  const session = connectedOrigin(t, ORIGIN, sandbox)
  const draft = draftParallelPlan(ORIGIN, input)
  assert.ok(draft.ok, JSON.stringify(draft))
  const decision = await approve(draft.planId)
  assert.ok(decision.approved, JSON.stringify(decision))
  return { session, planId: draft.planId }
}

function childChats(): number {
  return (getChatDatabase().prepare('SELECT COUNT(*) AS n FROM chat_sessions WHERE parent_chat_id = ?').get(ORIGIN) as { n: number }).n
}

async function refused(planId: string, pattern: RegExp | string, now?: Date) {
  const before = childChats()
  const run = await runApprovedPlan(ORIGIN, planId, undefined, now)
  assert.equal(run.ok, false, JSON.stringify(run))
  if (!run.ok) {
    if (typeof pattern === 'string') assert.equal(run.error, pattern)
    else assert.match(run.error, pattern)
  }
  assert.equal(childChats(), before, 'ningun chat hijo creado')
}

test('aprobar guarda el plan final con su hash; aprobarlo de nuevo no se puede', async (t) => {
  const { planId } = await approvedPlan(t, { nodes: [{ id: 'a', instructions: 'uno' }, { id: 'b', instructions: 'dos' }] })
  const stored = getStoredPlan(planId)!
  assert.equal(stored.status, 'aprobado')
  assert.equal(stored.contentHash, planContentHash(stored.plan))
  const again = await approveParallelPlan(ORIGIN, planId)
  assert.deepEqual(again, { approved: false, error: 'Ese plan ya no se puede aprobar (está aprobado).' })
})

test('estado: un borrador no corre; uno que ya esta corriendo, tampoco (corre una sola vez)', async (t) => {
  connectedOrigin(t)
  const draft = draftParallelPlan(ORIGIN, { subtasks: ['sin aprobar'] })
  assert.ok(draft.ok)
  await refused(draft.planId, /no está aprobado para correr \(está borrador\)/)

  const { planId } = await approvedPlan(t)
  assert.ok(transitionPlan(planId, 'aprobado', 'ejecutando'))
  await refused(planId, /no está aprobado para correr \(está ejecutando\)/)
})

test('dueño: el plan de un chat no lo aprueba ni lo corre otro', async (t) => {
  const { planId } = await approvedPlan(t)
  connectedOrigin(t, OTHER)
  assert.deepEqual(await approveParallelPlan(OTHER, planId), { approved: false, error: 'Ese plan no existe o no es de este chat.' })
  const run = await runApprovedPlan(OTHER, planId)
  assert.deepEqual(run, { ok: false, error: 'Ese plan no existe o no es de este chat.' })
  assert.equal(getStoredPlan(planId)!.status, 'aprobado', 'sigue aprobado para su dueño')
})

test('hash: un plan guardado que no coincide con el aprobado no corre (y queda cancelado)', async (t) => {
  const { planId } = await approvedPlan(t)
  const stored = getStoredPlan(planId)!
  const tampered = { ...stored.plan, nodes: stored.plan.nodes.map(n => ({ ...n, instructions: 'otra cosa que nadie aprobo' })) }
  getChatDatabase().prepare('UPDATE parallel_plans SET plan_json = ? WHERE plan_id = ?').run(JSON.stringify(tampered), planId)
  await refused(planId, /no coincide con el que se aprobó/)
  assert.equal(getStoredPlan(planId)!.status, 'cancelado')
})

const ORIGIN_CHANGES: Array<{ campo: string; mutate: (s: ReturnType<typeof getSession>) => void }> = [
  { campo: 'carpeta', mutate: s => { s.activeWorkspace = '/workspace/nueva' } },
  { campo: 'permisos que cambian los de un nodo (escribir -> solo lectura)', mutate: s => { s.sandbox = 'read-only' } }
]
for (const { campo, mutate } of ORIGIN_CHANGES) {
  test(`origen: cambio de SOLO ${campo} entre la aprobacion y el arranque: no corre`, async (t) => {
    const { session, planId } = await approvedPlan(t)
    mutate(session)
    await refused(planId, PLAN_IDENTITY_CHANGED)
  })
}

test('origen desconectado, o que ahora es Codex: no corre', async (t) => {
  const { session, planId } = await approvedPlan(t)
  session.activeRuntime = 'codex'
  await refused(planId, /Codex ni desde DeepSeek PWA/)
  const second = await approvedPlan(t)
  second.session.activeRuntime = null
  await refused(second.planId, /no está conectado/)
})

test('modelos: uno elegido que se deshabilito despues de aprobar no corre', async (t) => {
  connectedOrigin(t)
  const draft = draftParallelPlan(ORIGIN, { subtasks: ['con el modelo dos'] })
  assert.ok(draft.ok)
  assert.ok((await approve(draft.planId, { n1: { providerId: 'prov', modelId: 'm2' } })).approved)
  setSettings({ ...settings, providers: [{ ...provider, models: [model('m1'), { ...model('m2'), enabled: false }] }] })
  await refused(draft.planId, /El modelo elegido para "con el modelo dos" ya no está disponible/)
})

test('vencimiento: una aprobacion de hace mas de 10 minutos no corre (y queda vencida)', async (t) => {
  const { planId } = await approvedPlan(t)
  const decidedAt = Date.parse(getStoredPlan(planId)!.decidedAt!)
  await refused(planId, /venció/, new Date(decidedAt + APPROVED_PLAN_TTL_MS + 1000))
  assert.equal(getStoredPlan(planId)!.status, 'vencido')
})

test('armar el borrador rechaza: Q, un chat sin conectar, Codex y DeepSeek PWA como origen, sin modelos disponibles, un plan invalido', async (t) => {
  assert.match(String((draftParallelPlan(Q_CHAT_ID, { subtasks: ['a'] }) as { error?: string }).error), /Q no reparte/)
  assert.match(String((draftParallelPlan('chat-sin-conectar', { subtasks: ['a'] }) as { error?: string }).error), /no está conectado/)
  const session = connectedOrigin(t)
  for (const runtime of ['codex', 'deepseek-pwa']) {
    session.activeRuntime = runtime
    assert.match(String((draftParallelPlan(ORIGIN, { subtasks: ['a'] }) as { error?: string }).error), /Codex ni desde DeepSeek PWA/, runtime)
  }
  session.activeRuntime = 'openai-chat'
  assert.match(String((draftParallelPlan(ORIGIN, { nodes: [{ id: 'a', instructions: 'x', dependsOn: ['a'] }] }) as { error?: string }).error), /no puede depender de si misma/)
  setSettings({ ...settings, providers: [{ ...provider, enabled: false }] })
  assert.match(String((draftParallelPlan(ORIGIN, { subtasks: ['a'] }) as { error?: string }).error), /No hay ningún modelo habilitado/)
})

test('permisos de cada nodo: analisis y revision, solo lectura; implementacion, los del origen pero nunca "Acceso completo"', async (t) => {
  assert.equal(subtaskSandbox('danger-full-access'), 'workspace-write')
  assert.equal(subtaskSandbox('read-only'), 'read-only')
  assert.equal(nodeSandbox('analisis', 'danger-full-access'), 'read-only')
  assert.equal(nodeSandbox('revision', 'workspace-write'), 'read-only')
  assert.equal(nodeSandbox('implementacion', 'danger-full-access'), 'workspace-write')
  assert.equal(nodeSandbox('implementacion', 'read-only'), 'read-only')
  connectedOrigin(t, ORIGIN, 'danger-full-access')
  const draft = draftParallelPlan(ORIGIN, { nodes: [{ id: 'a', instructions: 'mira', role: 'analisis' }, { id: 'b', instructions: 'hace' }] })
  assert.ok(draft.ok)
  assert.deepEqual(getStoredPlan(draft.planId)!.plan.nodes.map(n => n.sandbox), ['read-only', 'workspace-write'])
})
