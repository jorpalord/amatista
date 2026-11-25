// E3.0 (hallazgo H8) en la forma de E3.2 (docs/_arch/evolucion/CONTRACT_E3_PARALELISMO_AISLADO.md §3.1, H2):
// parallel_ask por el pipe de los CLI (el camino de Claude CLI y Antigravity). El proceso MCP solo ve un `planId`:
//  - planParallelAsk: main valida lo que pidio el modelo y guarda el plan; devuelve su id;
//  - approveParallelPlan: el dialogo lo arma main desde el plan guardado (nunca desde un texto del proceso MCP);
//  - runParallelAsk: SOLO el id; lo que no esta aprobado, es de otro chat o ya corrio, no corre; un `confirm` con
//    toolName 'parallel_ask' no aprueba nada; las `assignments` de antes ya no se leen.
// Ademas: main vuelve a comprobar que el origen es el chat principal, y cancelar el turno de origen cancela las
// sub-tareas tambien por este camino.
//
// Pipe real (startMcpApprovalPipeServer, un socket de verdad), orquestador real, sesiones y turnos reales; solo es
// falso el modelo (_support/fake-subtask-model.ts). El origen se arma a mano con un runtime por API: con un CLI de
// verdad la sub-tarea abriria ese CLI (y en una prueba llegaria a las cuentas reales del usuario).
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { connect } from 'node:net'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { startMcpApprovalPipeServer, stopMcpApprovalPipeServer } from '../../src/main/mcp-approval-pipe'
import { MCP_APPROVAL_PIPE_PATH } from '../../src/main/mcp-pipe-name'
import { getSession, resolveToolApproval, sessionRegistry, setSettings } from '../../src/main/runtime-state'
import { ensureChatSession } from '../../src/main/chat-store'
import { getStoredPlan } from '../../src/main/parallel-plan'
import type { ModelProfile, ProviderProfile } from '../../src/shared/types'
import { startFakeSubtaskModel, until, type FakeSubtaskModel } from './_support/fake-subtask-model'

const workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'amatista-parallel-pipe-')))
const ORIGIN = 'chat-e32-pipe-origen'
const ORIGIN_2 = 'chat-e32-pipe-otro-principal'
const SECONDARY = 'chat-e32-pipe-secundario'
let fake: FakeSubtaskModel
let provider: ProviderProfile
let model: ModelProfile

function pipe<T>(request: Record<string, unknown>): Promise<T> {
  return new Promise((resolve, reject) => {
    const socket = connect(MCP_APPROVAL_PIPE_PATH)
    let buffer = ''
    socket.on('connect', () => socket.write(JSON.stringify(request) + '\n'))
    socket.on('data', chunk => {
      buffer += chunk.toString('utf8')
      const newline = buffer.indexOf('\n')
      if (newline === -1) return
      socket.end()
      resolve(JSON.parse(buffer.slice(0, newline)) as T)
    })
    socket.on('error', reject)
  })
}

type PlanResponse = { ok: boolean; planId?: string; nodes?: number; error?: string }
type ApproveResponse = { approved: boolean; error?: string }
type RunResponse = { ok: boolean; output?: string; error?: string }

/** Origen con un turno en curso (su turnAbortSignal es lo que cascadea la cancelacion). */
function pipeOrigin(chatId: string): AbortController {
  const controller = new AbortController()
  const session = getSession(chatId)
  session.activeRuntime = 'openai-chat'
  session.activeChatId = chatId
  session.activeWorkspace = workspace
  session.sandbox = 'workspace-write'
  session.provider = provider
  session.model = model
  session.turnAbortSignal = controller
  return controller
}

async function planViaPipe(input: Record<string, unknown>, chatId = ORIGIN): Promise<string> {
  const plan = await pipe<PlanResponse>({ panelId: chatId, action: 'planParallelAsk', ...input })
  assert.equal(plan.ok, true, plan.error)
  return plan.planId!
}

/** Por el pipe se pide la aprobacion; el humano la contesta en el panel (aca, como el handler: resolveToolApproval). */
async function approveViaPipe(planId: string, approved = true): Promise<{ response: ApproveResponse; title: string; detail: string }> {
  const response = pipe<ApproveResponse>({ panelId: ORIGIN, action: 'approveParallelPlan', planId })
  const pendingOf = () => [...getSession(ORIGIN).pendingToolApprovals.entries()].find(([, p]) => p.plan?.planId === planId)
  await until(() => Boolean(pendingOf()))
  const [id, pending] = pendingOf()!
  resolveToolApproval(ORIGIN, id, approved, false, 'pc')
  return { response: await response, title: pending.title, detail: pending.detail }
}

before(async () => {
  fake = await startFakeSubtaskModel()
  model = { id: 'm-pipe', providerId: 'p-pipe', displayName: 'Modelo pipe', model: 'gpt-pipe', runtime: 'openai-chat', enabled: true, capabilities: { tools: true, reasoning: false, vision: false, web: false } }
  provider = { id: 'p-pipe', name: 'API de prueba', type: 'openrouter', authMode: 'api-key', apiKey: 'clave-de-prueba', endpoint: fake.endpoint, enabled: true, models: [model] } as unknown as ProviderProfile
  setSettings({ providers: [provider], projectRoots: [] })
  ensureChatSession({ id: ORIGIN, title: 'Pipe E3.2', workspacePath: workspace, workspaceName: 'ws' })
  ensureChatSession({ id: ORIGIN_2, title: 'Otro proyecto E3.2', workspacePath: workspace, workspaceName: 'ws' })
  ensureChatSession({ id: SECONDARY, title: 'Pipe E3.2 — Panel 2', workspacePath: workspace, workspaceName: 'ws' })
  startMcpApprovalPipeServer()
})

after(async () => {
  stopMcpApprovalPipeServer()
  for (const id of [ORIGIN, ORIGIN_2, SECONDARY]) sessionRegistry.delete(id)
  await fake.close()
  fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})

test('por el pipe: un origen que no es el chat principal no arma, no aprueba ni corre nada (lo comprueba main)', async () => {
  pipeOrigin(SECONDARY)
  const requestsBefore = fake.requests.length
  const plan = await pipe<PlanResponse>({ panelId: SECONDARY, action: 'planParallelAsk', subtasks: ['a'] })
  const approve = await pipe<ApproveResponse>({ panelId: SECONDARY, action: 'approveParallelPlan', planId: 'cualquiera' })
  const run = await pipe<RunResponse>({ panelId: SECONDARY, action: 'runParallelAsk', planId: 'cualquiera' })
  for (const error of [plan.error, approve.error, run.error]) assert.match(error ?? '', /no es el chat principal/)
  assert.equal(fake.requests.length, requestsBefore, 'ningun pedido al modelo')
})

test('por el pipe: el plan lo guarda main, el dialogo lo arma main y lo que corre es el plan aprobado', async () => {
  pipeOrigin(ORIGIN)
  const planId = await planViaPipe({ subtasks: ['uno', 'dos'] })
  assert.equal(getStoredPlan(planId)!.status, 'borrador')
  const { response, title, detail } = await approveViaPipe(planId)
  assert.deepEqual(response, { approved: true })
  assert.match(title, /^Repartir 2 sub-tarea\(s\)/)
  assert.match(detail, /1\. uno — implementación — Modelo pipe\nuno\n2\. dos — implementación — Modelo pipe\ndos$/)
  const run = await pipe<RunResponse>({ panelId: ORIGIN, action: 'runParallelAsk', planId })
  assert.equal(run.ok, true, run.error)
  assert.match(run.output ?? '', /## Sub-tarea 1 \(n1\) -- resuelta \(Modelo pipe\) · chat «Sub-tarea 1 · uno»\nRESPUESTA: uno/)
  assert.match(run.output ?? '', /## Sub-tarea 2 \(n2\) -- resuelta \(Modelo pipe\) · chat «Sub-tarea 2 · dos»\nRESPUESTA: dos/)
  assert.equal(getStoredPlan(planId)!.status, 'terminado')

  const again = await pipe<RunResponse>({ panelId: ORIGIN, action: 'runParallelAsk', planId })
  assert.equal(again.ok, false, 'un plan corre una sola vez')
})

test('por el pipe: un plan con dependencias se valida en main (un ciclo se rechaza)', async () => {
  pipeOrigin(ORIGIN)
  const cycle = await pipe<PlanResponse>({ panelId: ORIGIN, action: 'planParallelAsk', nodes: [
    { id: 'a', instructions: 'x', dependsOn: ['b'] },
    { id: 'b', instructions: 'y', dependsOn: ['a'] }
  ] })
  assert.deepEqual(cycle, { ok: false, error: 'El plan tiene un ciclo de dependencias entre: a, b.' })
  const planId = await planViaPipe({ nodes: [{ id: 'a', instructions: 'x' }, { id: 'b', instructions: 'y', dependsOn: ['a'], role: 'revision' }] })
  assert.deepEqual(getStoredPlan(planId)!.plan.nodes.map(n => [n.id, n.dependsOn, n.sandbox]), [['a', [], 'workspace-write'], ['b', ['a'], 'read-only']])
})

test('por el pipe: lo que manda el proceso MCP no puede correr nada que no se haya aprobado', async () => {
  pipeOrigin(ORIGIN)
  pipeOrigin(ORIGIN_2)
  const requestsBefore = fake.requests.length
  // Las `assignments` de antes (con lo que el proceso quisiera) ya no se leen: sin planId, el pedido es invalido.
  const legacy = await pipe<RunResponse>({ panelId: ORIGIN, action: 'runParallelAsk', assignments: [{ subtask: 'colado', sandbox: 'danger-full-access' }] })
  assert.equal(legacy.ok, false)
  assert.match(legacy.error ?? '', /malformado/)
  // Un id que no existe, uno sin aprobar, uno de otro chat.
  assert.match((await pipe<RunResponse>({ panelId: ORIGIN, action: 'runParallelAsk', planId: 'no-existe' })).error ?? '', /no existe o no es de este chat/)
  const draft = await planViaPipe({ subtasks: ['sin aprobar'] })
  assert.match((await pipe<RunResponse>({ panelId: ORIGIN, action: 'runParallelAsk', planId: draft })).error ?? '', /no está aprobado para correr \(está borrador\)/)
  const { response } = await approveViaPipe(draft)
  assert.equal(response.approved, true)
  assert.match((await pipe<RunResponse>({ panelId: ORIGIN_2, action: 'runParallelAsk', planId: draft })).error ?? '', /no existe o no es de este chat/)
  // Un confirm con un texto del proceso no aprueba un parallel_ask.
  const confirm = await pipe<ApproveResponse>({ panelId: ORIGIN, action: 'confirm', toolName: 'parallel_ask', title: 'Repartir', detail: 'lo que el proceso quiera' })
  assert.deepEqual(confirm, { approved: false, error: 'parallel_ask se aprueba por su plan (approveParallelPlan), no con un texto.' })
  assert.equal(fake.requests.length, requestsBefore, 'ningun pedido al modelo')
  // El que si se aprobo, corre (una vez).
  const run = await pipe<RunResponse>({ panelId: ORIGIN, action: 'runParallelAsk', planId: draft })
  assert.equal(run.ok, true, run.error)
})

test('por el pipe: rechazar el plan no corre nada', async () => {
  pipeOrigin(ORIGIN)
  const planId = await planViaPipe({ subtasks: ['rechazado'] })
  const { response } = await approveViaPipe(planId, false)
  assert.deepEqual(response, { approved: false })
  assert.equal(getStoredPlan(planId)!.status, 'rechazado')
  assert.equal((await pipe<RunResponse>({ panelId: ORIGIN, action: 'runParallelAsk', planId })).ok, false)
})

test('por el pipe: cancelar el turno de origen cancela las sub-tareas en curso y la de la cola no arranca', async () => {
  const origin = pipeOrigin(ORIGIN)
  const planId = await planViaPipe({ subtasks: Array.from({ length: 5 }, (_, i) => `COLGAR pipe-${i + 1}`) })
  assert.equal((await approveViaPipe(planId)).response.approved, true)
  fake.setHolding(true)
  const running = pipe<RunResponse>({ panelId: ORIGIN, action: 'runParallelAsk', planId })
  try {
    await until(() => fake.held() === 4)
  } finally {
    origin.abort() // siempre: si no, las sub-tareas colgadas mantendrian vivo el proceso de la prueba
    fake.setHolding(false)
  }
  const response = await running
  assert.equal(response.ok, true, response.error)
  assert.equal((response.output?.match(/-- FALLO \(Modelo pipe\)[^\n]*\nCancelado/g) ?? []).length, 5, response.output)
  assert.match(response.output ?? '', /## Sub-tarea 5 \(n5\) -- FALLO \(Modelo pipe\)\nCancelado -- el turno que llamo a parallel_ask se cancelo antes de que esta sub-tarea arrancara\./)
  assert.equal(getStoredPlan(planId)!.status, 'cancelado')
  await until(() => fake.held() === 0)
})
