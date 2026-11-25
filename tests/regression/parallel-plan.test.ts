// E3.2 (docs/_arch/evolucion/CONTRACT_E3_PARALELISMO_AISLADO.md §3.1): el plan de parallel_ask. Validacion de lo que
// pide el modelo (ids, dependencias, SIN CICLOS por Kahn, roles, tope de 12), el hash canonico (el mismo plan da el
// mismo hash; cualquier cambio, otro) y las transiciones de estado en la base (dos pedidos a la vez no pasan los dos).
//
// Codigo de produccion real (parallel-plan.ts) contra la base aislada de la prueba (_support/run.cjs).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  getStoredPlan,
  insertDraftPlan,
  MAX_PLAN_NODES,
  nodesInCycles,
  normalizePlanInput,
  planContentHash,
  transitionPlan,
  type ParallelPlan
} from '../../src/main/parallel-plan'

function errorOf(result: ReturnType<typeof normalizePlanInput>): string {
  assert.equal(result.ok, false, JSON.stringify(result))
  return result.ok ? '' : result.error
}

test('subtasks: cada texto es un nodo independiente, con id n1..n, rol implementacion y titulo del texto', () => {
  const result = normalizePlanInput({ subtasks: ['  Investiga el tema A  ', '', 'Investiga el tema B con un texto bastante mas largo que cincuenta caracteres'] })
  assert.ok(result.ok)
  assert.deepEqual(result.nodes.map(n => [n.id, n.instructions, n.dependsOn, n.role]), [
    ['n1', 'Investiga el tema A', [], 'implementacion'],
    ['n2', 'Investiga el tema B con un texto bastante mas largo que cincuenta caracteres', [], 'implementacion']
  ])
  assert.equal(result.nodes[0].title, 'Investiga el tema A')
  assert.equal(result.nodes[1].title.length, 50)
  assert.match(result.nodes[1].title, /…$/)
})

test('nodes: ids propios y asignados sin chocar, dependencias, roles y titulos', () => {
  const result = normalizePlanInput({ nodes: [
    { instructions: 'uno' },
    { id: 'n1', instructions: 'dos', role: 'analisis' },
    { id: 'rev', title: '  Revisar   todo ', instructions: 'tres', dependsOn: ['n1', 'n2', 'n1'], role: 'revision' }
  ] })
  assert.ok(result.ok, JSON.stringify(result))
  assert.deepEqual(result.nodes.map(n => [n.id, n.role, n.dependsOn, n.title]), [
    ['n2', 'implementacion', [], 'uno'],
    ['n1', 'analisis', [], 'dos'],
    ['rev', 'revision', ['n1', 'n2'], 'Revisar todo']
  ])
})

test('se rechaza: los dos campos o ninguno, vacio, mas de 12, ids invalidos o repetidos, dependencias que no existen o propias', () => {
  assert.match(errorOf(normalizePlanInput({ subtasks: ['a'], nodes: [{ instructions: 'b' }] })), /no los dos/)
  assert.match(errorOf(normalizePlanInput({})), /Falta "subtasks" o "nodes"/)
  assert.match(errorOf(normalizePlanInput({ subtasks: ['  ', ''] })), /ninguna sub-tarea/)
  assert.match(errorOf(normalizePlanInput({ subtasks: 'a' })), /lista de textos/)
  assert.match(errorOf(normalizePlanInput({ nodes: ['a'] })), /no es un objeto/)
  const many = Array.from({ length: MAX_PLAN_NODES + 1 }, (_, i) => `t${i}`)
  assert.match(errorOf(normalizePlanInput({ subtasks: many })), /Como mucho 12/)
  assert.ok(normalizePlanInput({ subtasks: many.slice(0, MAX_PLAN_NODES) }).ok)
  assert.match(errorOf(normalizePlanInput({ nodes: [{ id: 'con espacio', instructions: 'a' }] })), /id del nodo 1 no es valido/)
  assert.match(errorOf(normalizePlanInput({ nodes: [{ id: 'a', instructions: 'x' }, { id: 'a', instructions: 'y' }] })), /"a" esta repetido/)
  assert.match(errorOf(normalizePlanInput({ nodes: [{ id: 'a', instructions: 'x', dependsOn: ['z'] }] })), /depende de "z", que no esta/)
  assert.match(errorOf(normalizePlanInput({ nodes: [{ id: 'a', instructions: 'x', dependsOn: ['a'] }] })), /no puede depender de si misma/)
  assert.match(errorOf(normalizePlanInput({ nodes: [{ id: 'a', instructions: 'x', dependsOn: 'b' }, { id: 'b', instructions: 'y' }] })), /lista de ids/)
  assert.match(errorOf(normalizePlanInput({ nodes: [{ id: 'a', instructions: '   ' }] })), /"a" no tiene instrucciones/)
  assert.match(errorOf(normalizePlanInput({ nodes: [{ instructions: 'x'.repeat(20_001) }] })), /pasan de 20000/)
})

test('roles: "integracion" todavia no; cualquier otro desconocido, tampoco', () => {
  assert.match(errorOf(normalizePlanInput({ nodes: [{ id: 'i', instructions: 'x', role: 'integracion' }] })), /"integracion".*todavia no se admite/)
  assert.match(errorOf(normalizePlanInput({ nodes: [{ id: 'i', instructions: 'x', role: 'jefe' }] })), /"analisis", "implementacion" o "revision"/)
})

test('ciclos (Kahn): un ciclo directo, uno largo y lo que depende de un ciclo se rechazan con los nodos involucrados', () => {
  assert.match(errorOf(normalizePlanInput({ nodes: [
    { id: 'a', instructions: 'x', dependsOn: ['b'] },
    { id: 'b', instructions: 'y', dependsOn: ['a'] }
  ] })), /ciclo de dependencias entre: a, b\./)
  assert.match(errorOf(normalizePlanInput({ nodes: [
    { id: 'libre', instructions: 'w' },
    { id: 'a', instructions: 'x', dependsOn: ['c'] },
    { id: 'b', instructions: 'y', dependsOn: ['a'] },
    { id: 'c', instructions: 'z', dependsOn: ['b', 'libre'] },
    { id: 'cola', instructions: 'v', dependsOn: ['c'] }
  ] })), /ciclo de dependencias entre: a, b, c, cola\./)
  // Un diamante NO es un ciclo.
  assert.deepEqual(nodesInCycles([
    { id: 'a', dependsOn: [] },
    { id: 'b', dependsOn: ['a'] },
    { id: 'c', dependsOn: ['a'] },
    { id: 'd', dependsOn: ['b', 'c'] }
  ]), [])
})

function samplePlan(planId: string): ParallelPlan {
  return {
    planId,
    originChatId: 'chat-plan-origen',
    workspace: '/ws/uno',
    nodes: [
      { id: 'n1', index: 1, title: 'Uno', instructions: 'hace uno', dependsOn: [], role: 'implementacion', sandbox: 'workspace-write', target: { providerId: 'p', modelId: 'm' } },
      { id: 'n2', index: 2, title: 'Dos', instructions: 'revisa uno', dependsOn: ['n1'], role: 'revision', sandbox: 'read-only', target: { providerId: 'p', modelId: 'm' } }
    ]
  }
}

test('hash canonico: el mismo plan da el mismo hash; cambiar CUALQUIER campo da otro', () => {
  const base = samplePlan('plan-hash')
  const hash = planContentHash(base)
  assert.match(hash, /^[0-9a-f]{64}$/)
  assert.equal(planContentHash(JSON.parse(JSON.stringify(base)) as ParallelPlan), hash, 'estable')
  const variants: Array<[string, (p: ParallelPlan) => void]> = [
    ['planId', p => { p.planId = 'otro' }],
    ['origen', p => { p.originChatId = 'otro' }],
    ['carpeta', p => { p.workspace = '/ws/dos' }],
    ['instrucciones', p => { p.nodes[0].instructions = 'hace otra cosa' }],
    ['titulo', p => { p.nodes[0].title = 'Otro' }],
    ['dependencias', p => { p.nodes[1].dependsOn = [] }],
    ['rol', p => { p.nodes[1].role = 'analisis' }],
    ['permisos', p => { p.nodes[0].sandbox = 'read-only' }],
    ['proveedor', p => { p.nodes[1].target.providerId = 'p2' }],
    ['modelo', p => { p.nodes[1].target.modelId = 'm2' }],
    ['orden', p => { p.nodes.reverse() }]
  ]
  for (const [field, mutate] of variants) {
    const copy = JSON.parse(JSON.stringify(base)) as ParallelPlan
    mutate(copy)
    assert.notEqual(planContentHash(copy), hash, `cambiar ${field} cambia el hash`)
  }
})

test('estados en la base: borrador -> aprobado (con plan y hash) una sola vez; aprobado -> ejecutando una sola vez', () => {
  const plan = samplePlan(`plan-estados-${Date.now()}`)
  insertDraftPlan(plan)
  const draft = getStoredPlan(plan.planId)!
  assert.deepEqual([draft.status, draft.contentHash, draft.decidedAt], ['borrador', null, null])
  assert.deepEqual(draft.plan, plan)

  const approved = { ...plan, nodes: plan.nodes.map(n => ({ ...n, target: { providerId: 'p', modelId: 'elegido' } })) }
  const hash = planContentHash(approved)
  assert.equal(transitionPlan(plan.planId, 'borrador', 'aprobado', { plan: approved, contentHash: hash }), true)
  assert.equal(transitionPlan(plan.planId, 'borrador', 'aprobado', { plan, contentHash: 'x' }), false, 'ya no esta en borrador')
  const stored = getStoredPlan(plan.planId)!
  assert.equal(stored.status, 'aprobado')
  assert.equal(stored.contentHash, hash)
  assert.ok(stored.decidedAt)
  assert.equal(stored.plan.nodes[0].target.modelId, 'elegido', 'se guarda el plan final (con los modelos elegidos)')

  assert.equal(transitionPlan(plan.planId, 'aprobado', 'ejecutando'), true)
  assert.equal(transitionPlan(plan.planId, 'aprobado', 'ejecutando'), false, 'no corre dos veces')
  assert.equal(transitionPlan(plan.planId, 'ejecutando', 'terminado', { outcome: [{ nodeId: 'n1', ok: true }] }), true)
  assert.equal(getStoredPlan(plan.planId)!.status, 'terminado')
  assert.equal(getStoredPlan('no-existe'), null)
})
