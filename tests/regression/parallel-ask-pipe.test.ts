// E3.0 (docs/_arch/evolucion/CONTRACT_E3_PARALELISMO_AISLADO.md, hallazgo H8): faltaba probar parallel_ask por el
// pipe de los CLI (el camino de Claude CLI y Antigravity): que main vuelve a comprobar que el origen es el chat
// principal (el proceso MCP solo decide si DECLARA la herramienta), que las sub-tareas corren y vuelven, y que
// cancelar el turno de origen las cancela tambien por este camino. Pipe real (startMcpApprovalPipeServer, un socket
// de verdad), orquestador real y turnos reales; solo es falsa la pagina de DeepSeek de los destinos.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { connect } from 'node:net'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { startMcpApprovalPipeServer, stopMcpApprovalPipeServer } from '../../src/main/mcp-approval-pipe'
import { MCP_APPROVAL_PIPE_PATH } from '../../src/main/mcp-pipe-name'
import { getSession, sessionRegistry } from '../../src/main/runtime-state'
import { ensureChatSession } from '../../src/main/chat-store'
import type { ParallelAskOutcome, ParallelSubtaskAssignment } from '../../src/main/parallel-orchestrator'
import type { DeepSeekTurnOutcome } from '../../src/main/deepseek-pwa-stream'
import type { ModelProfile, ProviderProfile } from '../../src/shared/types'

const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'amatista-parallel-pipe-'))
process.env.AMATISTA_DEEPSEEK_PWA_THERMOMETER_FILE = path.join(workspace, 'termometro.json')
startMcpApprovalPipeServer()
after(() => {
  stopMcpApprovalPipeServer()
  fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})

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

function outcome(partial: Partial<DeepSeekTurnOutcome>): DeepSeekTurnOutcome {
  return { httpStatus: 200, status: 'FINISHED', responseText: '', thinkText: '', recognized: true, errors: [], networkError: null, cancelledByUser: false, inactivityTimeout: false, unrecognizedSamples: [], ...partial }
}

/** Pagina de DeepSeek: responde `reply`, o se queda pensando hasta que la detienen (reply = null). */
function fakePwa(reply: string | null) {
  const state = { sent: 0 }
  let release: ((value: unknown) => void) | null = null
  const runtime = {
    hasRemoteConversation: () => true,
    send(_text: string, options: { onResponse: (t: string) => void }) {
      state.sent++
      if (reply !== null) {
        options.onResponse(reply)
        return Promise.resolve({ outcome: outcome({ responseText: reply }), remoteSessionId: 'dddddddd-0000-0000-0000-000000000030', title: null, thinkingEnabledConfirmed: null })
      }
      return new Promise(resolve => { release = resolve })
    },
    async cancelTurn() {
      release?.({ outcome: outcome({ status: 'INCOMPLETE', cancelledByUser: true }), remoteSessionId: 'dddddddd-0000-0000-0000-000000000030', title: null, thinkingEnabledConfirmed: null })
    },
    stop() {},
    setPlacement() {}
  }
  return { state, runtime }
}

const provider: ProviderProfile = { id: 'pwa', name: 'DeepSeek PWA (prueba)', type: 'deepseek-pwa', authMode: 'subscription', enabled: true, models: [] }
const model: ModelProfile = { id: 'pwa-m', providerId: 'pwa', displayName: 'DeepSeek', model: 'deepseek-web', runtime: 'deepseek-pwa', enabled: true, capabilities: { tools: true, reasoning: false, vision: false, web: false } }

const ORIGIN = 'chat-e30-pipe-origen'
const SECONDARY = 'chat-e30-pipe-secundario'
ensureChatSession({ id: ORIGIN, title: 'Pipe E3.0', workspacePath: workspace, workspaceName: 'ws' })
ensureChatSession({ id: SECONDARY, title: 'Pipe E3.0 — Panel 2', workspacePath: workspace, workspaceName: 'ws' })

/** Origen: una sesion CLI (Claude) con un turno en curso. */
function cliOrigin(chatId: string): AbortController {
  const controller = new AbortController()
  const session = getSession(chatId)
  session.activeRuntime = 'claude'
  session.activeChatId = chatId
  session.activeWorkspace = workspace
  session.turnAbortSignal = controller
  return controller
}

function destination(chatId: string, reply: string | null) {
  ensureChatSession({ id: chatId, title: chatId, workspacePath: workspace, workspaceName: 'ws', providerId: 'pwa', modelId: 'pwa-m', runtime: 'deepseek-pwa' })
  const pwa = fakePwa(reply)
  const session = getSession(chatId)
  session.activeRuntime = 'deepseek-pwa'
  session.activeChatId = chatId
  session.activeWorkspace = workspace
  session.sandbox = 'workspace-write'
  session.provider = provider
  session.model = model
  session.eventLog = []
  session.pwaRuntime = pwa.runtime as unknown as typeof session.pwaRuntime
  session.visiblePanelId = `panel-${chatId}`
  return { session, pwa }
}

const assignment = (chatId: string, subtask: string): ParallelSubtaskAssignment => ({
  subtask, panelId: chatId, panelLabel: chatId, providerId: 'pwa', modelId: 'pwa-m', modelLabel: 'DeepSeek', approvedChatId: chatId, approvedWorkspace: workspace
})
type RunResponse = { ok: boolean; outcomes?: ParallelAskOutcome[]; error?: string }

async function until(condition: () => boolean, timeoutMs = 3000): Promise<void> {
  const started = Date.now()
  while (!condition()) {
    if (Date.now() - started > timeoutMs) throw new Error('la condicion no se cumplio a tiempo')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}
after(() => { for (const id of [ORIGIN, SECONDARY]) sessionRegistry.delete(id) })

test('por el pipe: un origen que no es el chat principal no reparte nada (lo comprueba main)', async (t) => {
  t.after(() => sessionRegistry.delete('chat-e30-pipe-d0'))
  cliOrigin(SECONDARY)
  const { pwa } = destination('chat-e30-pipe-d0', 'no deberia correr')
  for (const action of ['planParallelAsk', 'runParallelAsk']) {
    const response = await pipe<RunResponse>({ panelId: SECONDARY, action, subtasks: ['a'], assignments: [assignment('chat-e30-pipe-d0', 'a')] })
    assert.equal(response.ok, false, action)
    assert.match(response.error ?? '', /no es el chat principal/)
  }
  assert.equal(pwa.state.sent, 0)
})

test('por el pipe: las sub-tareas corren en sus paneles y vuelven etiquetadas', async (t) => {
  t.after(() => { sessionRegistry.delete('chat-e30-pipe-d1'); sessionRegistry.delete('chat-e30-pipe-d2') })
  cliOrigin(ORIGIN)
  destination('chat-e30-pipe-d1', 'Resultado uno.')
  destination('chat-e30-pipe-d2', 'Resultado dos.')
  const response = await pipe<RunResponse>({ panelId: ORIGIN, action: 'runParallelAsk', assignments: [assignment('chat-e30-pipe-d1', 'uno'), assignment('chat-e30-pipe-d2', 'dos')] })
  assert.equal(response.ok, true, response.error)
  assert.deepEqual(response.outcomes!.map(item => [item.subtask, item.ok, item.text]), [['uno', true, 'Resultado uno.'], ['dos', true, 'Resultado dos.']])
})

test('por el pipe: cancelar el turno CLI de origen cancela la sub-tarea en curso', async (t) => {
  t.after(() => sessionRegistry.delete('chat-e30-pipe-d3'))
  const origin = cliOrigin(ORIGIN)
  const { session, pwa } = destination('chat-e30-pipe-d3', null)
  const running = pipe<RunResponse>({ panelId: ORIGIN, action: 'runParallelAsk', assignments: [assignment('chat-e30-pipe-d3', 'larga'), assignment('chat-e30-pipe-d3', 'en cola')] })
  try {
    await until(() => pwa.state.sent === 1)
  } finally {
    origin.abort() // siempre: si no, la sub-tarea colgada mantendria vivo el proceso de la prueba
  }
  const response = await running
  assert.equal(response.ok, true, response.error)
  assert.match(response.outcomes![0].error ?? '', /^Cancelado/, 'la sub-tarea en curso se cancelo')
  assert.match(response.outcomes![1].error ?? '', /antes de que esta sub-tarea arrancara/, 'la de la cola no se ejecuto')
  assert.equal(pwa.state.sent, 1)
  assert.equal(session.turnInFlight, false, 'el destino quedo libre')
})
