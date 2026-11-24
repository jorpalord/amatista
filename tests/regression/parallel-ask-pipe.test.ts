// E3.0 (docs/_arch/evolucion/CONTRACT_E3_PARALELISMO_AISLADO.md, hallazgo H8), en la forma de E3.1: parallel_ask por
// el pipe de los CLI (el camino de Claude CLI y Antigravity). Main vuelve a comprobar que el origen es el chat
// principal (el proceso MCP solo decide si DECLARA la herramienta); del pedido toma solo los textos, rearma el resto
// y lo compara con lo aprobado; las sub-tareas corren en sus chats hijos y vuelven con el texto armado por main; y
// cancelar el turno de origen las cancela tambien por este camino.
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
import { getSession, sessionRegistry, setSettings } from '../../src/main/runtime-state'
import { ensureChatSession } from '../../src/main/chat-store'
import { PLAN_IDENTITY_CHANGED, type ParallelAskOutcome, type ParallelSubtaskAssignment } from '../../src/main/parallel-orchestrator'
import type { ModelProfile, ProviderProfile } from '../../src/shared/types'
import { startFakeSubtaskModel, until, type FakeSubtaskModel } from './_support/fake-subtask-model'

const workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'amatista-parallel-pipe-')))
const ORIGIN = 'chat-e31-pipe-origen'
const SECONDARY = 'chat-e31-pipe-secundario'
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

type PlanResponse = { ok: boolean; assignments?: ParallelSubtaskAssignment[]; approvalTitle?: string; approvalDetail?: string; error?: string }
type RunResponse = { ok: boolean; outcomes?: ParallelAskOutcome[]; output?: string; error?: string }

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

async function planViaPipe(subtasks: string[]): Promise<ParallelSubtaskAssignment[]> {
  const plan = await pipe<PlanResponse>({ panelId: ORIGIN, action: 'planParallelAsk', subtasks })
  assert.equal(plan.ok, true, plan.error)
  return plan.assignments!
}

before(async () => {
  fake = await startFakeSubtaskModel()
  model = { id: 'm-pipe', providerId: 'p-pipe', displayName: 'Modelo pipe', model: 'gpt-pipe', runtime: 'openai-chat', enabled: true, capabilities: { tools: true, reasoning: false, vision: false, web: false } }
  provider = { id: 'p-pipe', name: 'API de prueba', type: 'openrouter', authMode: 'api-key', apiKey: 'clave-de-prueba', endpoint: fake.endpoint, enabled: true, models: [model] } as unknown as ProviderProfile
  setSettings({ providers: [provider], projectRoots: [] })
  ensureChatSession({ id: ORIGIN, title: 'Pipe E3.1', workspacePath: workspace, workspaceName: 'ws' })
  ensureChatSession({ id: SECONDARY, title: 'Pipe E3.1 — Panel 2', workspacePath: workspace, workspaceName: 'ws' })
  startMcpApprovalPipeServer()
})

after(async () => {
  stopMcpApprovalPipeServer()
  for (const id of [ORIGIN, SECONDARY]) sessionRegistry.delete(id)
  await fake.close()
  fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})

test('por el pipe: un origen que no es el chat principal no reparte nada (lo comprueba main)', async () => {
  pipeOrigin(SECONDARY)
  const requestsBefore = fake.requests.length
  for (const action of ['planParallelAsk', 'runParallelAsk']) {
    const response = await pipe<RunResponse>({ panelId: SECONDARY, action, subtasks: ['a'], assignments: [{ subtask: 'a' }] })
    assert.equal(response.ok, false, action)
    assert.match(response.error ?? '', /no es el chat principal/)
  }
  assert.equal(fake.requests.length, requestsBefore, 'ningun pedido al modelo')
})

test('por el pipe: el plan trae el dialogo armado por main; las sub-tareas corren en chats hijos y vuelven con el texto de main', async () => {
  pipeOrigin(ORIGIN)
  const plan = await pipe<PlanResponse>({ panelId: ORIGIN, action: 'planParallelAsk', subtasks: ['uno', 'dos'] })
  assert.equal(plan.ok, true, plan.error)
  assert.match(plan.approvalTitle ?? '', /2 sub-tarea\(s\)/)
  assert.match(plan.approvalDetail ?? '', /1\. uno\n2\. dos$/)
  const response = await pipe<RunResponse>({ panelId: ORIGIN, action: 'runParallelAsk', assignments: plan.assignments })
  assert.equal(response.ok, true, response.error)
  assert.deepEqual(response.outcomes!.map(o => [o.label, o.ok, o.text]), [['Sub-tarea 1', true, 'RESPUESTA: uno'], ['Sub-tarea 2', true, 'RESPUESTA: dos']])
  assert.match(response.output ?? '', /## Sub-tarea 1 -- resuelta \(Modelo pipe\) · chat «Sub-tarea 1 · uno»\nRESPUESTA: uno/)
})

test('por el pipe: lo aprobado que vuelve con otros permisos no corre (main rearma y compara)', async () => {
  pipeOrigin(ORIGIN)
  const [assignment] = await planViaPipe(['no deberia correr'])
  const requestsBefore = fake.requests.length
  const response = await pipe<RunResponse>({ panelId: ORIGIN, action: 'runParallelAsk', assignments: [{ ...assignment, sandbox: 'danger-full-access' }] })
  assert.equal(response.ok, false)
  assert.equal(response.error, PLAN_IDENTITY_CHANGED)
  assert.equal(fake.requests.length, requestsBefore, 'ningun pedido al modelo')
})

test('por el pipe: cancelar el turno de origen cancela las sub-tareas en curso y la de la cola no arranca', async () => {
  const origin = pipeOrigin(ORIGIN)
  const assignments = await planViaPipe(Array.from({ length: 5 }, (_, i) => `COLGAR pipe-${i + 1}`))
  fake.setHolding(true)
  const running = pipe<RunResponse>({ panelId: ORIGIN, action: 'runParallelAsk', assignments })
  try {
    await until(() => fake.held() === 4)
  } finally {
    origin.abort() // siempre: si no, las sub-tareas colgadas mantendrian vivo el proceso de la prueba
    fake.setHolding(false)
  }
  const response = await running
  assert.equal(response.ok, true, response.error)
  assert.deepEqual(response.outcomes!.slice(0, 4).map(o => /^Cancelado/.test(o.error ?? '')), [true, true, true, true])
  assert.match(response.outcomes![4].error ?? '', /antes de que esta sub-tarea arrancara/)
  await until(() => fake.held() === 0)
})
