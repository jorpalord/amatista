// E3.0a (docs/_arch/evolucion/CONTRACT_E3_PARALELISMO_AISLADO.md, hallazgo H4): la descripcion MCP de parallel_ask
// decia que cancelar el turno de origen NO cancelaba las sub-tareas ya despachadas; el codigo ya las cancela (ambos
// caminos -- API nativo y pipe MCP de los CLI -- pasan el `turnAbortSignal` del origen a runParallelAsk()). Esta
// prueba respalda la descripcion corregida con el comportamiento real, que no tenia ninguna prueba (hallazgo H8).
//
// Codigo de produccion real (runParallelAsk -> runTurnForWindow -> cancelSessionTurn); solo es falsa la pagina de
// DeepSeek del destino, que se queda "pensando" hasta que la cancelan.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { runParallelAsk, type ParallelSubtaskAssignment } from '../../src/main/parallel-orchestrator'
import { getSession, sessionRegistry } from '../../src/main/runtime-state'
import { ensureChatSession } from '../../src/main/chat-store'
import type { DeepSeekTurnOutcome } from '../../src/main/deepseek-pwa-stream'
import type { ModelProfile, ProviderProfile } from '../../src/shared/types'

const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'amatista-parallel-cancel-'))
process.env.AMATISTA_DEEPSEEK_PWA_THERMOMETER_FILE = path.join(workspace, 'termometro-del-test.json')
after(() => fs.rmSync(workspace, { recursive: true, force: true }))

function outcome(partial: Partial<DeepSeekTurnOutcome>): DeepSeekTurnOutcome {
  return { httpStatus: 200, status: 'FINISHED', responseText: '', thinkText: '', recognized: true, errors: [], networkError: null, cancelledByUser: false, inactivityTimeout: false, unrecognizedSamples: [], ...partial }
}

/** Pagina de DeepSeek que no responde hasta que se toca "detener" (cancelTurn), como un turno largo real. */
function hangingPwa() {
  const sent: string[] = []
  let release: ((value: unknown) => void) | null = null
  return {
    sent,
    runtime: {
      hasRemoteConversation: () => true,
      send(text: string) {
        sent.push(text)
        return new Promise(resolve => { release = resolve })
      },
      async cancelTurn() {
        release?.({ outcome: outcome({ status: 'INCOMPLETE', cancelledByUser: true }), remoteSessionId: 'cccccccc-0000-0000-0000-000000000001', title: null, thinkingEnabledConfirmed: null })
      },
      stop() {},
      setPlacement() {}
    }
  }
}

const provider: ProviderProfile = { id: 'pwa', name: 'DeepSeek PWA (prueba)', type: 'deepseek-pwa', authMode: 'subscription', enabled: true, models: [] }
const model: ModelProfile = { id: 'pwa-m', providerId: 'pwa', displayName: 'DeepSeek (sesion web)', model: 'deepseek-web', runtime: 'deepseek-pwa', enabled: true, capabilities: { tools: true, reasoning: false, vision: false, web: false } }

async function until(condition: () => boolean, timeoutMs = 3000): Promise<void> {
  const started = Date.now()
  while (!condition()) {
    if (Date.now() - started > timeoutMs) throw new Error('la condicion no se cumplio a tiempo')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

test('cancelar el turno de origen cancela la sub-tarea en curso y marca cancelada la que estaba en cola', async (t) => {
  const chatId = 'chat-e30a-destino'
  t.after(() => sessionRegistry.delete(chatId))
  ensureChatSession({ id: chatId, title: 'Destino E3.0a', workspacePath: workspace, workspaceName: 'ws', providerId: 'pwa', modelId: 'pwa-m', runtime: 'deepseek-pwa' })
  const pwa = hangingPwa()
  const session = getSession(chatId)
  session.activeRuntime = 'deepseek-pwa'
  session.activeChatId = chatId
  session.activeWorkspace = workspace
  session.sandbox = 'danger-full-access'
  session.provider = provider
  session.model = model
  session.pwaRuntime = pwa.runtime as unknown as typeof session.pwaRuntime
  session.visiblePanelId = 'panel-e30a'

  const assignment = (subtask: string): ParallelSubtaskAssignment => ({
    subtask, panelId: chatId, panelLabel: 'Panel destino', providerId: 'pwa', modelId: 'pwa-m', modelLabel: 'DeepSeek',
    approvedChatId: chatId, approvedWorkspace: workspace
  })
  const origin = new AbortController()
  const running = runParallelAsk([assignment('primera'), assignment('segunda')], origin.signal)

  try {
    await until(() => pwa.sent.length === 1) // la primera sub-tarea ya esta corriendo en el destino
  } finally {
    origin.abort() // siempre: si no, la sub-tarea colgada mantendria vivo el proceso de la prueba
  }
  const outcomes = await running

  assert.equal(outcomes.length, 2)
  assert.equal(outcomes[0].ok, false)
  assert.match(outcomes[0].error ?? '', /^Cancelado/, 'la sub-tarea en curso se cancelo de verdad')
  assert.equal(outcomes[1].ok, false)
  assert.match(outcomes[1].error ?? '', /antes de que esta sub-tarea arrancara/, 'la de la cola no se ejecuto')
  assert.equal(pwa.sent.length, 1, 'la segunda nunca llego al destino')
  assert.equal(session.turnInFlight, false, 'el destino quedo libre')
})
