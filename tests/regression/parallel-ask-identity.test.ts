// Guard de identidad de parallel_ask (Hallazgo 2 de la 4ta revision externa), en la forma de E3.1
// (docs/_arch/evolucion/CONTRACT_E3_PARALELISMO_AISLADO.md §3.2).
//
// Antes de E3.1 las sub-tareas se prestaban a OTROS chats visibles, y el guard comprobaba que el destino siguiera
// siendo el aprobado. Desde E3.1 cada sub-tarea corre en un chat hijo NUEVO con el proveedor, el modelo, la carpeta y
// los permisos (topados) del chat de ORIGEN; lo que puede cambiar entre la aprobacion y el arranque es el origen (se
// reconecta con otra configuracion mientras el dialogo esta abierto). confirmApprovedPlan() vuelve a planificar con
// los mismos textos y corre solo si TODO coincide con lo aprobado: cada campo se prueba AISLADO (un guard degradado a
// comparar un solo campo no pasa), y un rechazo no crea ningun chat.
//
// Tambien: lo que planParallelAsk() rechaza antes de pedir la aprobacion.
//
// AMATISTA_STORAGE_ROOT llega ya seteado, real y aislado, por _support/run.cjs.
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { getSession, sessionRegistry } from '../../src/main/runtime-state'
import { getChatDatabase } from '../../src/main/chat-store'
import {
  confirmApprovedPlan,
  MAX_SUBTASKS_PER_CALL,
  PLAN_IDENTITY_CHANGED,
  planParallelAsk,
  subtaskSandbox
} from '../../src/main/parallel-orchestrator'
import { Q_CHAT_ID } from '../../src/shared/q-assistant'
import type { ModelProfile, ProviderProfile, SandboxMode } from '../../src/shared/types'

const ORIGIN = 'chat-identidad-origen'

function fakeProvider(id: string): ProviderProfile {
  return { id, name: `Proveedor ${id}`, type: 'anthropic', authMode: 'api-key', enabled: true, models: [] }
}
function fakeModel(id: string, providerId: string, runtime: ModelProfile['runtime'] = 'anthropic-api'): ModelProfile {
  return { id, providerId, displayName: `Modelo ${id}`, model: id, runtime, enabled: true, capabilities: { tools: true, reasoning: true, vision: false, web: false } }
}

/** Origen conectado (a mano, sin red: planificar no llama a nadie). Se limpia solo. */
function connectedOrigin(t: TestContext, chatId = ORIGIN, sandbox: SandboxMode = 'workspace-write') {
  t.after(() => sessionRegistry.delete(chatId))
  const session = getSession(chatId)
  session.activeRuntime = 'anthropic-api'
  session.activeChatId = chatId
  session.activeWorkspace = '/workspace/original'
  session.sandbox = sandbox
  session.provider = fakeProvider('prov-original')
  session.model = fakeModel('model-original', 'prov-original')
  return session
}

function childChats(): number {
  return (getChatDatabase().prepare('SELECT COUNT(*) AS n FROM chat_sessions WHERE parent_chat_id = ?').get(ORIGIN) as { n: number }).n
}

test('sin cambios entre la aprobacion y el arranque, se corre lo aprobado', (t) => {
  connectedOrigin(t)
  const plan = planParallelAsk(ORIGIN, ['uno', 'dos'])
  assert.ok(plan.ok, JSON.stringify(plan))
  const checked = confirmApprovedPlan(ORIGIN, plan.assignments)
  assert.ok(checked.ok, JSON.stringify(checked))
  assert.deepEqual(checked.assignments, plan.assignments)
})

const SINGLE_FIELD_MUTATIONS: Array<{ campo: string; mutate: (s: ReturnType<typeof getSession>) => void }> = [
  { campo: 'proveedor', mutate: s => { s.provider = fakeProvider('prov-nuevo') } },
  { campo: 'modelo', mutate: s => { s.model = fakeModel('model-nuevo', 'prov-original') } },
  { campo: 'carpeta (workspace)', mutate: s => { s.activeWorkspace = '/workspace/nuevo' } },
  { campo: 'permisos (sandbox)', mutate: s => { s.sandbox = 'read-only' } }
]
for (const { campo, mutate } of SINGLE_FIELD_MUTATIONS) {
  test(`cambio de SOLO ${campo} del origen durante la aprobacion: no corre nada`, (t) => {
    const session = connectedOrigin(t)
    const plan = planParallelAsk(ORIGIN, ['hace algo real'])
    assert.ok(plan.ok)
    const chatsBefore = childChats()
    mutate(session)
    const checked = confirmApprovedPlan(ORIGIN, plan.assignments)
    assert.equal(checked.ok, false, `deberia rechazar al cambiar solo ${campo}`)
    if (!checked.ok) assert.equal(checked.error, PLAN_IDENTITY_CHANGED)
    assert.equal(childChats(), chatsBefore, 'ningun chat hijo creado')
  })
}

test('lo aprobado que vuelve alterado (el pipe de los CLI lo manda de vuelta) tampoco corre', (t) => {
  connectedOrigin(t)
  const plan = planParallelAsk(ORIGIN, ['hace algo real'])
  assert.ok(plan.ok)
  for (const tampered of [
    { ...plan.assignments[0], sandbox: 'danger-full-access' as SandboxMode },
    { ...plan.assignments[0], workspace: 'C:/otra' },
    { ...plan.assignments[0], originChatId: 'chat-ajeno' }
  ]) {
    const checked = confirmApprovedPlan(ORIGIN, [tampered])
    assert.equal(checked.ok, false, JSON.stringify(tampered))
  }
  const empty = confirmApprovedPlan(ORIGIN, [{ ...plan.assignments[0], subtask: '  ' }])
  assert.equal(empty.ok, false)
  assert.equal(confirmApprovedPlan(ORIGIN, []).ok, false)
})

test('"Acceso completo" del origen se topa en las sub-tareas; pasar de Acceso completo a escribir-pidiendo no cambia lo aprobado', (t) => {
  const session = connectedOrigin(t, ORIGIN, 'danger-full-access')
  assert.equal(subtaskSandbox('danger-full-access'), 'workspace-write')
  assert.equal(subtaskSandbox('read-only'), 'read-only')
  const plan = planParallelAsk(ORIGIN, ['uno'])
  assert.ok(plan.ok)
  assert.equal(plan.assignments[0].sandbox, 'workspace-write')
  session.sandbox = 'workspace-write'
  assert.equal(confirmApprovedPlan(ORIGIN, plan.assignments).ok, true, 'las sub-tareas iban a correr igual')
})

test('planificar rechaza: Q, un chat sin conectar, Codex/DeepSeek PWA y mas de 12 sub-tareas', (t) => {
  assert.match(String((planParallelAsk(Q_CHAT_ID, ['a']) as { error?: string }).error), /Q no reparte/)
  assert.match(String((planParallelAsk('chat-sin-conectar', ['a']) as { error?: string }).error), /no está conectado/)

  const session = connectedOrigin(t)
  for (const runtime of ['codex', 'deepseek-pwa']) {
    session.activeRuntime = runtime
    assert.match(String((planParallelAsk(ORIGIN, ['a']) as { error?: string }).error), /Codex ni con DeepSeek PWA/, runtime)
  }
  session.activeRuntime = 'anthropic-api'
  const many = Array.from({ length: MAX_SUBTASKS_PER_CALL + 1 }, (_, i) => `t${i}`)
  assert.match(String((planParallelAsk(ORIGIN, many) as { error?: string }).error), /Como mucho 12/)
  assert.equal(planParallelAsk(ORIGIN, many.slice(0, MAX_SUBTASKS_PER_CALL)).ok, true)
})
