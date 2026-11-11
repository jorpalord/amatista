// E1.3 (docs/_arch/evolucion/CONTRACT_E1_EJECUCION_CONFIABLE.md §3.2): cada turno es una ejecucion registrada.
// runTurnForWindow() real abre la ejecucion (task_runs + run_events) despues de los guards y la cierra en su finally
// con el ciclo real: terminado, cancelado o fallido. Ademas emite `run/started`/`run/finished` para todos los runtimes,
// sin tocar los `turn/*` propios de cada runtime.
//
// Runtimes falsos en el borde (DeepSeek PWA y API), base SQLite real del storage aislado de este archivo.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { runTurnForWindow } from '../../src/main/ipc-agent'
import { cancelSessionTurn, getSession, sessionRegistry } from '../../src/main/runtime-state'
import { listRunEvents, listRunsForChat } from '../../src/main/run-store'
import { ensureChatSession, purgeChatSession } from '../../src/main/chat-store'
import type { DeepSeekTurnOutcome } from '../../src/main/deepseek-pwa-stream'
import type { ModelProfile, ProviderProfile } from '../../src/shared/types'

const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'amatista-run-lifecycle-'))
process.env.AMATISTA_DEEPSEEK_PWA_THERMOMETER_FILE = path.join(workspace, 'termometro-del-test.json')
after(() => fs.rmSync(workspace, { recursive: true, force: true }))

function outcome(partial: Partial<DeepSeekTurnOutcome>): DeepSeekTurnOutcome {
  return { httpStatus: 200, status: 'FINISHED', responseText: '', thinkText: '', recognized: true, errors: [], networkError: null, cancelledByUser: false, inactivityTimeout: false, unrecognizedSamples: [], ...partial }
}

const pwaProvider: ProviderProfile = { id: 'pwa', name: 'DeepSeek PWA (prueba)', type: 'deepseek-pwa', authMode: 'subscription', enabled: true, models: [] }
const pwaModel: ModelProfile = { id: 'pwa-m', providerId: 'pwa', displayName: 'DeepSeek (sesion web)', model: 'deepseek-web', runtime: 'deepseek-pwa', enabled: true, capabilities: { tools: true, reasoning: false, vision: false, web: false } }
const apiProvider: ProviderProfile = { id: 'api', name: 'API (prueba)', type: 'anthropic', authMode: 'api-key', enabled: true, models: [] }
const apiModel: ModelProfile = { id: 'api-m', providerId: 'api', displayName: 'Modelo API', model: 'modelo-api', runtime: 'anthropic-api', enabled: true, capabilities: { tools: true, reasoning: false, vision: false, web: false } }

/** Pagina de DeepSeek falsa: responde `reply`, o se queda esperando hasta que la cancelan si reply es null. */
function fakePwa(reply: string | null) {
  let release: ((value: unknown) => void) | null = null
  return {
    hasRemoteConversation: () => true,
    send(_text: string, options: { onResponse: (t: string) => void }) {
      if (reply !== null) {
        options.onResponse(reply)
        return Promise.resolve({ outcome: outcome({ responseText: reply }), remoteSessionId: 'dddddddd-0000-0000-0000-000000000001', title: null, thinkingEnabledConfirmed: null })
      }
      return new Promise(resolve => { release = resolve })
    },
    async cancelTurn() {
      release?.({ outcome: outcome({ status: 'INCOMPLETE', cancelledByUser: true }), remoteSessionId: 'dddddddd-0000-0000-0000-000000000001', title: null, thinkingEnabledConfirmed: null })
    },
    stop() {},
    setPlacement() {}
  }
}

function connect(chatId: string, kind: 'pwa' | 'api', runtime: unknown) {
  ensureChatSession({ id: chatId, title: `Ejecuciones ${chatId}`, workspacePath: workspace, workspaceName: 'ws' })
  const session = getSession(chatId)
  session.activeRuntime = kind === 'pwa' ? 'deepseek-pwa' : 'anthropic-api'
  session.activeChatId = chatId
  session.activeWorkspace = workspace
  session.sandbox = 'workspace-write'
  session.provider = kind === 'pwa' ? pwaProvider : apiProvider
  session.model = kind === 'pwa' ? pwaModel : apiModel
  if (kind === 'pwa') session.pwaRuntime = runtime as typeof session.pwaRuntime
  else session.apiRuntime = runtime as typeof session.apiRuntime
  session.eventLog = []
  return session
}

const methods = (chatId: string): string[] => getSession(chatId).eventLog.map(ev => String(ev.payload.method ?? ev.payload.kind))

test('turno exitoso: una ejecucion "terminado" con la identidad del motor de la sesion, y sus eventos en orden', async (t) => {
  const chatId = 'chat-run-ok'
  t.after(() => sessionRegistry.delete(chatId))
  const session = connect(chatId, 'pwa', fakePwa('Respuesta.'))
  await runTurnForWindow(chatId, { text: 'hola', providerId: 'pwa', modelId: 'pwa-m', sandbox: 'workspace-write', effort: 'high' })

  const runs = listRunsForChat(chatId)
  assert.equal(runs.length, 1)
  const [run] = runs
  assert.match(run.id, /^run_[0-9a-f-]{36}$/)
  assert.equal(run.lifecycle, 'terminado')
  assert.ok(run.endedAt, 'tiene hora de cierre')
  assert.deepEqual(run.engine, {
    providerId: 'pwa', providerType: 'deepseek-pwa', modelId: 'pwa-m', modelString: 'deepseek-web',
    runtime: 'deepseek-pwa', sandbox: 'workspace-write', effort: 'high', planMode: { active: false, enforced: false },
    authMode: 'subscription' // E4.3: el modo de la conexion (solo una por API key recibe precio de la tabla)
  })
  assert.deepEqual(listRunEvents(run.id).map(ev => [ev.seq, ev.kind]), [[1, 'run_started'], [2, 'run_finished']])

  const seen = methods(chatId)
  assert.equal(seen[0], 'run/started', 'run/started es lo primero que ve el panel')
  assert.equal(seen[seen.length - 1], 'run/finished', 'run/finished es lo ultimo')
  assert.ok(seen.indexOf('turn/completed') < seen.indexOf('run/finished'), 'los turn/* del runtime siguen intactos')
  const finished = getSession(chatId).eventLog.at(-1)!.payload.params as { runId: string; lifecycle: string }
  assert.deepEqual([finished.runId, finished.lifecycle], [run.id, 'terminado'])
  assert.equal(session.currentRunId, null, 'la sesion ya no tiene ejecucion en curso')
})

test('turno que falla: la ejecucion se cierra "fallido" con el motivo', async (t) => {
  const chatId = 'chat-run-error'
  t.after(() => sessionRegistry.delete(chatId))
  connect(chatId, 'api', { send: async () => { throw new Error('el proveedor devolvio 500') } })
  await assert.rejects(runTurnForWindow(chatId, { text: 'hola', providerId: 'api', modelId: 'api-m', sandbox: 'workspace-write' }), /500/)

  const [run] = listRunsForChat(chatId)
  assert.equal(run.lifecycle, 'fallido')
  const last = listRunEvents(run.id).at(-1)!.payload as { lifecycle: string; failure: string }
  assert.equal(last.lifecycle, 'fallido')
  assert.match(last.failure, /el proveedor devolvio 500/, 'el motivo real del error (el camino API le agrega su prefijo)')
  const finished = getSession(chatId).eventLog.at(-1)!.payload
  assert.equal(finished.method, 'run/finished')
  assert.equal((finished.params as { lifecycle: string }).lifecycle, 'fallido')
})

test('turno cancelado: la ejecucion se cierra "cancelado" y la sesion conoce el id de la ejecucion mientras corre', async (t) => {
  const chatId = 'chat-run-cancel'
  t.after(() => sessionRegistry.delete(chatId))
  const session = connect(chatId, 'pwa', fakePwa(null))
  const turn = runTurnForWindow(chatId, { text: 'hola', providerId: 'pwa', modelId: 'pwa-m', sandbox: 'workspace-write' })
  let runningId: string | null = null
  let cancelled = false
  try {
    await new Promise(resolve => setTimeout(resolve, 10))
    runningId = session.currentRunId
    assert.match(String(runningId), /^run_/)
    assert.equal(listRunsForChat(chatId)[0].lifecycle, 'ejecutando', 'mientras corre figura "ejecutando"')
    cancelled = cancelSessionTurn(chatId)
    assert.equal(cancelled, true)
  } finally {
    if (!cancelled) cancelSessionTurn(chatId) // siempre: un turno colgado mantendria vivo el proceso de la prueba
  }
  await turn

  const [run] = listRunsForChat(chatId)
  assert.equal(run.id, runningId)
  assert.equal(run.lifecycle, 'cancelado')
})

test('un turno rechazado por "ya hay un turno en vuelo" no abre ninguna ejecucion', async (t) => {
  const chatId = 'chat-run-busy'
  t.after(() => sessionRegistry.delete(chatId))
  const session = connect(chatId, 'pwa', fakePwa('x'))
  session.turnInFlight = true
  await assert.rejects(runTurnForWindow(chatId, { text: 'hola', providerId: 'pwa', modelId: 'pwa-m', sandbox: 'workspace-write' }), /turno en vuelo/)
  assert.deepEqual(listRunsForChat(chatId), [])
  session.turnInFlight = false
})

test('purgar un chat borra sus ejecuciones y sus eventos', async (t) => {
  const chatId = 'chat-run-purge'
  t.after(() => sessionRegistry.delete(chatId))
  connect(chatId, 'pwa', fakePwa('Respuesta.'))
  await runTurnForWindow(chatId, { text: 'hola', providerId: 'pwa', modelId: 'pwa-m', sandbox: 'workspace-write' })
  const [run] = listRunsForChat(chatId)
  purgeChatSession(chatId)
  assert.deepEqual(listRunsForChat(chatId), [])
  assert.deepEqual(listRunEvents(run.id), [])
})
