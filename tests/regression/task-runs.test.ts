// E2.2 (docs/_arch/evolucion/CONTRACT_E2_TAREAS_CON_EVIDENCIA.md §4.2, §6, §7.3): las ejecuciones se unen a su tarea y
// su registro se amplia. Protege: (1) los turnos de una tarea quedan unidos a ella con la identidad del motor de la
// SESION, y cambiar despues el modelo del panel no altera una ejecucion pasada (criterio de cierre); (2) el registro
// guarda llamadas a herramientas, cambios de archivos y errores, sin contenido ni secretos; (3) el estado de evidencia
// se recalcula al terminar cada ejecucion de la tarea, y un cambio posterior invalida lo comprobado; (4) la retencion
// del registro de turnos sin tarea (30 dias + purga manual, decision del usuario); (5) la tarea activa de cada chat.
// Codigo real de punta a punta (runTurnForWindow, sendToChatWindow, la base SQLite) con runtimes falsos en el borde.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ipcMain } from 'electron'
import { runTurnForWindow } from '../../src/main/ipc-agent'
import { registerChatsIpc } from '../../src/main/ipc-chats'
import { getSession, sessionRegistry, wireCodex } from '../../src/main/runtime-state'
import { ensureChatSession, getChatDatabase } from '../../src/main/chat-store'
import { listRunEvents, listRunsForChat, projectRunEvents, purgeTasklessRunEvents } from '../../src/main/run-store'
import {
  activeTaskForChat,
  createTask,
  getTask,
  getTaskEvidence,
  refreshTaskEvidence,
  resolveTaskForRun,
  setActiveTaskForChat
} from '../../src/main/task-store'
import type { DeepSeekTurnOutcome } from '../../src/main/deepseek-pwa-stream'
import type { ModelProfile, ProviderProfile, TaskContract } from '../../src/shared/types'

const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'amatista-task-runs-'))
process.env.AMATISTA_DEEPSEEK_PWA_THERMOMETER_FILE = path.join(workspace, 'termometro.json')
after(() => fs.rmSync(workspace, { recursive: true, force: true }))
registerChatsIpc()
const ipcHandler = (channel: string) =>
  (ipcMain as unknown as { __handlers: Map<string, (...args: unknown[]) => unknown> }).__handlers.get(channel)!

const contract = (): TaskContract => ({
  objective: 'Agregar la nota de version',
  constraints: [],
  authorizedResources: { workspaces: [workspace] },
  acceptance: [{ id: 'tests', text: 'Los tests pasan', required: true, check: { kind: 'command', command: 'npm test', cwd: 'workspace', timeoutMs: 60_000, expectExitCode: 0 } }],
  evidenceRequired: ['diff', 'checks']
})

function base(chatId: string, sandbox: 'workspace-write' | 'danger-full-access' = 'workspace-write') {
  ensureChatSession({ id: chatId, title: chatId, workspacePath: workspace, workspaceName: 'ws' })
  const session = getSession(chatId)
  session.activeChatId = chatId
  session.activeWorkspace = workspace
  session.sandbox = sandbox
  session.eventLog = []
  return session
}
const apiProvider: ProviderProfile = { id: 'api', name: 'API (prueba)', type: 'anthropic', authMode: 'api-key', enabled: true, models: [] }
const apiModel = (id: string, model: string): ModelProfile => ({ id, providerId: 'api', displayName: id, model, runtime: 'anthropic-api', enabled: true, capabilities: { tools: true, reasoning: false, vision: false, web: false } })
/** Lo que deja agent:connect para un modelo de la API (cambiar de modelo en el panel = reconectar con otro). */
function connectApi(chatId: string, model: ModelProfile, send: () => Promise<{ text: string }>) {
  const session = base(chatId)
  session.activeRuntime = 'anthropic-api'
  session.provider = apiProvider
  session.model = model
  session.apiRuntime = { send } as unknown as typeof session.apiRuntime
}
function outcome(responseText: string): DeepSeekTurnOutcome {
  return { httpStatus: 200, status: 'FINISHED', responseText, thinkText: '', recognized: true, errors: [], networkError: null, cancelledByUser: false, inactivityTimeout: false, unrecognizedSamples: [] }
}
function connectPwa(chatId: string, script: string[]) {
  const session = base(chatId, 'danger-full-access')
  session.activeRuntime = 'deepseek-pwa'
  session.provider = { id: 'pwa', name: 'DeepSeek PWA (prueba)', type: 'deepseek-pwa', authMode: 'subscription', enabled: true, models: [] }
  session.model = { id: 'pwa-m', providerId: 'pwa', displayName: 'DeepSeek', model: 'deepseek-web', runtime: 'deepseek-pwa', enabled: true, capabilities: { tools: true, reasoning: false, vision: false, web: false } }
  session.pwaRuntime = {
    hasRemoteConversation: () => true,
    async send(_text: string, options: { onResponse: (t: string) => void }) {
      const reply = script.shift() ?? 'Listo.'
      options.onResponse(reply)
      return { outcome: outcome(reply), remoteSessionId: 'dddddddd-0000-0000-0000-000000000022', title: null, thinkingEnabledConfirmed: null }
    },
    async cancelTurn() {}, stop() {}, setPlacement() {}
  } as unknown as typeof session.pwaRuntime
}
const pwa = { text: 'hola', providerId: 'pwa', modelId: 'pwa-m', sandbox: 'danger-full-access' as const }
const kindsOf = (runId: string) => listRunEvents(runId).map(event => event.kind)

// ---------------------------------------------------------------------------------------------------------------
test('los turnos de una tarea quedan unidos a ella con la identidad de la sesion; cambiar despues el modelo del panel no altera una ejecucion pasada', async (t) => {
  const chatId = 'chat-e22-identidad'
  t.after(() => sessionRegistry.delete(chatId))
  const task = createTask({ title: 'Nota de version', contract: contract(), originChatId: chatId })
  setActiveTaskForChat(chatId, task.id)

  connectApi(chatId, apiModel('modelo-a', 'modelo-a-2026'), async () => ({ text: 'Primera respuesta.' }))
  await runTurnForWindow(chatId, { text: 'hola', providerId: 'api', modelId: 'modelo-a', sandbox: 'workspace-write' })
  const runA = listRunsForChat(chatId)[0]

  // El usuario cambia de modelo en el panel (desconectar + conectar con otro).
  connectApi(chatId, apiModel('modelo-b', 'modelo-b-2026'), async () => ({ text: 'Segunda respuesta.' }))
  await runTurnForWindow(chatId, { text: 'sigue', providerId: 'api', modelId: 'modelo-b', sandbox: 'workspace-write' })

  const runs = listRunsForChat(chatId)
  assert.deepEqual(runs.map(run => run.taskId), [task.id, task.id], 'las dos ejecuciones son de la tarea')
  assert.deepEqual(runs.map(run => [run.engine.modelId, run.engine.modelString]), [['modelo-a', 'modelo-a-2026'], ['modelo-b', 'modelo-b-2026']])
  assert.deepEqual(runs[0], runA, 'la ejecucion pasada no cambio en nada')
  assert.equal(listRunEvents(runA.id)[0].payload.taskId, task.id, 'run_started dice de que tarea es')
})

test('una tarea explicita del turno manda sobre la activa; una que no existe deja el turno sin tarea (nunca en otra)', async (t) => {
  const chatId = 'chat-e22-explicita'
  t.after(() => sessionRegistry.delete(chatId))
  const active = createTask({ title: 'Activa', contract: contract() })
  const explicit = createTask({ title: 'Explicita', contract: contract() })
  setActiveTaskForChat(chatId, active.id)
  connectPwa(chatId, ['Hecho.', 'Hecho otra vez.'])
  await runTurnForWindow(chatId, { ...pwa, taskId: explicit.id } as Parameters<typeof runTurnForWindow>[1])
  await runTurnForWindow(chatId, { ...pwa, taskId: 'task_que-no-existe' } as Parameters<typeof runTurnForWindow>[1])
  assert.deepEqual(listRunsForChat(chatId).map(run => run.taskId), [explicit.id, undefined])
  assert.equal(resolveTaskForRun(chatId), active.id, 'sin explicita, la activa')
})

test('registro ampliado: herramientas, cambios de archivos y errores, sin el contenido escrito', async (t) => {
  const chatId = 'chat-e22-registro'
  t.after(() => sessionRegistry.delete(chatId))
  connectPwa(chatId, [
    'TOOL_CALL: write_file(path="nota-e22.txt", content="contenido-que-no-va-al-registro")',
    'TOOL_CALL: read_file(path="nota-e22.txt")',
    'Listo.'
  ])
  await runTurnForWindow(chatId, pwa)
  const [run] = listRunsForChat(chatId)
  const events = listRunEvents(run.id)
  const toolCalls = events.filter(event => event.kind === 'tool_call').map(event => event.payload)
  assert.deepEqual(toolCalls.map(call => [call.tool, call.ok, call.target]), [['write_file', true, 'nota-e22.txt'], ['read_file', true, 'nota-e22.txt']])
  const change = events.find(event => event.kind === 'file_change')?.payload
  assert.deepEqual(change, { tool: 'write_file', paths: ['nota-e22.txt'], added: 1, removed: 0 })
  assert.ok(kindsOf(run.id).includes('action_started'), 'el diario de acciones de E1.6 sigue')
  assert.ok(!JSON.stringify(events).includes('contenido-que-no-va-al-registro'), 'el contenido escrito no se guarda')

  // Error del runtime.
  const errorChat = 'chat-e22-error'
  t.after(() => sessionRegistry.delete(errorChat))
  connectApi(errorChat, apiModel('modelo-a', 'modelo-a-2026'), async () => { throw new Error('limite de uso alcanzado') })
  await runTurnForWindow(errorChat, { text: 'hola', providerId: 'api', modelId: 'modelo-a', sandbox: 'workspace-write' }).catch(() => {})
  const errorEvent = listRunEvents(listRunsForChat(errorChat)[0].id).find(event => event.kind === 'error')
  assert.match(String(errorEvent?.payload.message), /limite de uso alcanzado/)
})

test('Codex: comandos y cambios de archivos que informa el app-server tambien quedan en el registro', async (t) => {
  const chatId = 'chat-e22-codex'
  t.after(() => sessionRegistry.delete(chatId))
  const session = base(chatId)
  class FakeCodex extends EventEmitter {
    async sendTurn(): Promise<void> {
      setTimeout(() => {
        this.emit('notification', { method: 'item/completed', params: { turnId: 'turn-e22', item: { type: 'commandExecution', id: 'i1', command: 'npm test', exitCode: 1 } } })
        this.emit('notification', { method: 'item/completed', params: { turnId: 'turn-e22', item: { type: 'fileChange', id: 'i2', changes: [{ path: 'src/a.ts', kind: { type: 'modify' } }, { path: 'src/b.ts', kind: { type: 'add' } }] } } })
        this.emit('notification', { method: 'turn/completed', params: { turn: { id: 'turn-e22', items: [{ type: 'agentMessage', text: 'Listo.' }] } } })
      }, 5)
    }
    respondToServerRequest(): void {}
    stop(): void {}
  }
  const client = new FakeCodex()
  session.activeRuntime = 'codex'
  session.provider = { id: 'codex', name: 'Codex', type: 'openai-codex', authMode: 'subscription', enabled: true, models: [] }
  session.model = { id: 'codex-m', providerId: 'codex', displayName: 'Codex', model: 'gpt-codex', runtime: 'codex', enabled: true, capabilities: { tools: true, reasoning: true, vision: false, web: false } } as ModelProfile
  session.codexClient = client as unknown as typeof session.codexClient
  session.activeThreadId = 'thread-e22'
  wireCodex(chatId, client as unknown as Parameters<typeof wireCodex>[1])
  await runTurnForWindow(chatId, { text: 'hola', providerId: 'codex', modelId: 'codex-m', sandbox: 'workspace-write' })
  const events = listRunEvents(listRunsForChat(chatId)[0].id)
  assert.deepEqual(events.filter(event => event.kind === 'tool_call').map(event => event.payload), [{ tool: 'command', ok: false, target: 'npm test', exitCode: 1 }])
  assert.deepEqual(events.filter(event => event.kind === 'file_change').map(event => event.payload), [{ tool: 'codex', paths: ['src/a.ts', 'src/b.ts'] }])
})

test('el estado de evidencia se recalcula al terminar cada ejecucion de la tarea, y un cambio posterior invalida lo comprobado', async (t) => {
  const chatId = 'chat-e22-evidencia'
  t.after(() => sessionRegistry.delete(chatId))
  const task = createTask({ title: 'Nota', contract: contract() })
  setActiveTaskForChat(chatId, task.id)
  assert.equal(getTask(task.id)!.evidenceState, 'propuesto')

  connectPwa(chatId, ['Solo charla, sin tocar nada.'])
  await runTurnForWindow(chatId, pwa)
  assert.equal(getTask(task.id)!.evidenceState, 'propuesto', 'un turno sin cambios ni acciones no la implementa')

  connectPwa(chatId, ['TOOL_CALL: write_file(path="version.txt", content="1.0")', 'Listo.'])
  await runTurnForWindow(chatId, pwa)
  assert.equal(getTask(task.id)!.evidenceState, 'implementado')

  // Lo que va a escribir el CheckRunner (E2.6): una comprobacion que pasa despues del cambio.
  getChatDatabase().prepare(`INSERT INTO task_checks (id, task_id, run_id, criterion_id, procedure_json, status, exit_code, output_excerpt, started_at, ended_at)
    VALUES ('chk_1', ?, NULL, 'tests', '{}', 'passed', 0, '', ?, ?)`).run(task.id, new Date().toISOString(), new Date().toISOString())
  assert.equal(refreshTaskEvidence(task.id)!.state, 'comprobado')
  assert.equal(getTask(task.id)!.evidenceState, 'comprobado', 'guardado en la tarea')

  await new Promise(resolve => setTimeout(resolve, 5))
  connectPwa(chatId, ['TOOL_CALL: write_file(path="version.txt", content="1.1")', 'Listo.'])
  await runTurnForWindow(chatId, pwa)
  const evidence = getTaskEvidence(task.id)!
  assert.equal(getTask(task.id)!.evidenceState, 'implementado', 'el cambio posterior dejo obsoleta la comprobacion')
  assert.equal(evidence.evidence.obsoleteChecks, 1)
  assert.equal(evidence.facts.runs.length, 3)
})

test('retencion: a los 30 dias se borra el registro de los turnos sin tarea ya cerrados; la purga manual borra todos los cerrados; nunca el de una tarea ni el de uno en curso', async () => {
  const database = getChatDatabase()
  const now = Date.parse('2026-11-11T12:00:00.000Z')
  const daysAgo = (days: number): string => new Date(now - days * 86_400_000).toISOString()
  const insertRun = (id: string, taskId: string | null, endedDaysAgo: number | null, events: number): void => {
    database.prepare(`INSERT INTO task_runs (id, chat_id, engine_json, lifecycle, started_at, ended_at, task_id) VALUES (?, 'chat-e22-retencion', '{}', ?, ?, ?, ?)`)
      .run(id, endedDaysAgo === null ? 'ejecutando' : 'terminado', daysAgo(45), endedDaysAgo === null ? null : daysAgo(endedDaysAgo), taskId)
    for (let seq = 1; seq <= events; seq++) database.prepare(`INSERT INTO run_events (run_id, seq, at, kind, payload_json) VALUES (?, ?, ?, 'tool_call', '{}')`).run(id, seq, daysAgo(45))
  }
  const task = createTask({ title: 'Con registro', contract: contract() })
  insertRun('run_e22_vieja', null, 40, 2)
  insertRun('run_e22_reciente', null, 5, 1)
  insertRun('run_e22_tarea', task.id, 40, 1)
  insertRun('run_e22_en_curso', null, null, 1)
  const eventsOf = (id: string) => listRunEvents(id).length

  assert.deepEqual(purgeTasklessRunEvents(30, now), { runs: 1, events: 2 })
  assert.deepEqual(['run_e22_vieja', 'run_e22_reciente', 'run_e22_tarea', 'run_e22_en_curso'].map(eventsOf), [0, 1, 1, 1])
  assert.equal((database.prepare("SELECT count(*) AS n FROM task_runs WHERE id LIKE 'run_e22_%'").get() as { n: number }).n, 4, 'las filas de las ejecuciones quedan')

  const manual = await ipcHandler('runs:purgeTaskless')(undefined) as { runs: number; events: number }
  assert.equal(eventsOf('run_e22_reciente'), 0, 'la purga manual borra tambien las recientes')
  assert.ok(manual.events >= 1)
  assert.deepEqual(['run_e22_tarea', 'run_e22_en_curso'].map(eventsOf), [1, 1], 'nunca la evidencia de una tarea ni un turno en curso')
})

test('tarea activa: una por chat y un chat por tarea; quitarla, una inexistente o una borrada no se usan', () => {
  const first = createTask({ title: 'Primera', contract: contract() })
  const second = createTask({ title: 'Segunda', contract: contract() })
  setActiveTaskForChat('chat-e22-a', first.id)
  setActiveTaskForChat('chat-e22-a', second.id)
  assert.equal(activeTaskForChat('chat-e22-a'), second.id, 'una por chat')
  assert.equal(getTask(first.id)!.activeChatId, undefined)
  setActiveTaskForChat('chat-e22-b', second.id)
  assert.equal(activeTaskForChat('chat-e22-a'), null, 'un chat por tarea: se mudo')
  assert.equal(activeTaskForChat('chat-e22-b'), second.id)
  assert.throws(() => setActiveTaskForChat('chat-e22-b', 'task_inexistente'), /no existe/)
  assert.equal(activeTaskForChat('chat-e22-b'), second.id, 'un pedido invalido no cambia nada')
  getChatDatabase().prepare('UPDATE tasks SET deleted_at = ? WHERE id = ?').run(new Date().toISOString(), second.id)
  assert.equal(activeTaskForChat('chat-e22-b'), null, 'una tarea borrada no recibe turnos')
  setActiveTaskForChat('chat-e22-b', null)
  assert.equal(activeTaskForChat('chat-e22-b'), null)
})

test('proyeccion del registro (pura): que se guarda de cada evento', () => {
  const status = (params: Record<string, unknown>) => projectRunEvents('agent:event', { kind: 'notification', method: 'item/toolCall/status', params })
  assert.deepEqual(status({ name: 'write_file', phase: 'start', path: 'a.txt' }), [], 'el inicio ya lo cubre el diario de acciones')
  assert.deepEqual(status({ name: 'keyboard_type', phase: 'done', ok: true, text: 'mi-contrasena' }), [{ kind: 'tool_call', payload: { tool: 'keyboard_type', ok: true } }], 'el texto tipeado nunca')
  const failed = status({ name: 'run_command', phase: 'done', ok: false, command: 'npm test', detail: 'x'.repeat(900) })
  assert.equal((failed[0].payload.detail as string).length, 500, 'el detalle de un fallo, recortado')
  assert.deepEqual(projectRunEvents('agent:toolApproval', { title: 'x' }), [], 'otros canales no')
  assert.deepEqual(projectRunEvents('agent:event', { kind: 'notification', method: 'item/agentMessage/delta', params: { delta: 'hola' } }), [], 'el texto del asistente ya esta en el chat')
})
