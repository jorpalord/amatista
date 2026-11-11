// E2.7 (docs/_arch/evolucion/CONTRACT_E2_TAREAS_CON_EVIDENCIA.md §5, §6): la interfaz minima de tareas. Criterio de
// cierre: una tarea se audita sin leer el chat. Protege: (1) los canales IPC reales (ipc-tasks.ts) crean, activan,
// comprueban, aceptan y borran; (2) el detalle trae todo lo necesario -- pedido, estado, lo que falta, ejecuciones con
// sus cambios, aprobaciones, errores y notas, y TODAS las comprobaciones, marcando las obsoletas; (3) la aceptacion la
// escribe solo el humano, queda en el registro de la ejecucion, y un cambio posterior la deja obsoleta; (4) los errores
// llegan como mensaje (nunca un rechazo sin explicar) y un pedido invalido no guarda nada.
// Codigo real de punta a punta (runTurnForWindow, CheckRunner, la base SQLite) con el runtime falso en el borde.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ipcMain } from 'electron'
import { runTurnForWindow } from '../../src/main/ipc-agent'
import { registerTasksIpc } from '../../src/main/ipc-tasks'
import { getSession, sessionRegistry } from '../../src/main/runtime-state'
import { ensureChatSession, getChatDatabase } from '../../src/main/chat-store'
import { appendRunEvent, beginRun, endRun, listRunEvents, listRunsForChat, recordApprovalDecided, recordHumanNote } from '../../src/main/run-store'
import { getTask, listTasks } from '../../src/main/task-store'
import type { EngineIdentity, StoredTask, TaskContract, TaskDetail, TaskResult } from '../../src/shared/types'

const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'amatista-task-ui-'))
process.env.AMATISTA_DEEPSEEK_PWA_THERMOMETER_FILE = path.join(workspace, 'termometro.json')
after(() => fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }))
registerTasksIpc()

const invoke = async <T>(channel: string, payload?: unknown): Promise<TaskResult<T>> => {
  const handler = (ipcMain as unknown as { __handlers: Map<string, (...args: unknown[]) => unknown> }).__handlers.get(channel)
  assert.ok(handler, `canal ${channel} registrado`)
  return await handler({}, payload) as TaskResult<T>
}
const value = <T>(result: TaskResult<T>): T => {
  assert.ok(result.ok, result.ok ? '' : result.error)
  return result.value
}

const NODE = `"${process.execPath}"`
const marker = path.join(workspace, 'tests-arreglados.txt')
const contract = (): TaskContract => ({
  objective: 'Agregar la nota de version',
  constraints: ['No tocar package.json'],
  authorizedResources: { workspaces: [workspace] },
  acceptance: [
    { id: 'tests', text: 'Los tests pasan', required: true, check: { kind: 'command', command: `${NODE} -e "process.exit(require('fs').existsSync(String.raw\`${marker}\`) ? 0 : 1)"`, cwd: 'workspace', timeoutMs: 30_000, expectExitCode: 0 } },
    { id: 'lectura', text: 'La nota se entiende', required: true, check: { kind: 'manual', instructions: 'Leer version.txt' } },
    { id: 'gusto', text: 'Me gusta', required: false }
  ],
  evidenceRequired: ['diff', 'checks', 'human-review']
})

function connectPwa(chatId: string, script: string[]): void {
  ensureChatSession({ id: chatId, title: chatId, workspacePath: workspace, workspaceName: 'ws' })
  const session = getSession(chatId)
  session.activeChatId = chatId
  session.activeWorkspace = workspace
  session.sandbox = 'danger-full-access'
  session.eventLog = []
  session.activeRuntime = 'deepseek-pwa'
  session.provider = { id: 'pwa', name: 'pwa', type: 'deepseek-pwa', authMode: 'subscription', enabled: true, models: [] }
  session.model = { id: 'pwa-m', providerId: 'pwa', displayName: 'd', model: 'deepseek-web', runtime: 'deepseek-pwa', enabled: true, capabilities: { tools: true, reasoning: false, vision: false, web: false } }
  session.pwaRuntime = {
    hasRemoteConversation: () => true,
    async send(_t: string, options: { onResponse: (t: string) => void }) {
      const reply = script.shift() ?? 'Listo.'
      options.onResponse(reply)
      return { outcome: { httpStatus: 200, status: 'FINISHED', responseText: reply, thinkText: '', recognized: true, errors: [], networkError: null, cancelledByUser: false, inactivityTimeout: false, unrecognizedSamples: [] }, remoteSessionId: 'aaaaaaaa-0000-0000-0000-000000000027', title: null, thinkingEnabledConfirmed: null }
    },
    async cancelTurn() {}, stop() {}, setPlacement() {}
  } as unknown as typeof session.pwaRuntime
}

async function workTurn(chatId: string, file: string): Promise<void> {
  connectPwa(chatId, [`TOOL_CALL: write_file(path="${file}", content="1.0")`, 'Listo.'])
  await runTurnForWindow(chatId, { text: 'hacelo', providerId: 'pwa', modelId: 'pwa-m', sandbox: 'danger-full-access' })
}

// ---------------------------------------------------------------------------------------------------------------
test('de punta a punta por los canales: crear y activar -> trabajo -> comprobar -> aceptar; se audita sin el chat', async (t) => {
  const chatId = 'chat-e27-tarea'
  t.after(() => sessionRegistry.delete(chatId))
  const created = value(await invoke<TaskDetail>('tasks:create', { title: 'Nota de version', contract: contract(), chatId, activate: true }))
  assert.equal(created.task.activeChatId, chatId)
  assert.equal(created.evidence.state, 'propuesto')
  assert.deepEqual([created.runs.length, created.checks.length], [0, 0])

  await workTurn(chatId, 'version.txt')
  let detail = value(await invoke<TaskDetail | null>('tasks:activeForChat', chatId))!
  assert.equal(detail.task.id, created.task.id, 'el turno se unio a la tarea activa del chat')
  assert.equal(detail.evidence.state, 'implementado')
  assert.equal(detail.runs.length, 1)
  const [run] = detail.runs
  assert.equal(run.lifecycle, 'terminado')
  assert.equal(run.engine.modelString, 'deepseek-web')
  assert.equal(run.engine.sandbox, 'danger-full-access')
  assert.ok(run.toolCalls >= 1, 'cuenta las herramientas')
  assert.ok(run.changedPaths.some(file => /version\.txt$/.test(file)), `archivos cambiados: ${run.changedPaths.join(', ')}`)
  assert.ok(run.usage, 'el uso queda (conocido o desconocido explicito, nunca ausente)')
  assert.ok(detail.lastChangeAt, 'sabe cuando fue el ultimo cambio')
  assert.deepEqual(detail.evidence.gaps.map(gap => [gap.criterionId, gap.reason]), [['tests', 'sin_resultado'], ['lectura', 'sin_resultado']])

  // Comprobaciones: la automatica falla (queda a la vista) y despues pasa; la manual la marca el humano.
  detail = value(await invoke<TaskDetail>('tasks:runChecks', created.task.id))
  assert.equal(detail.evidence.state, 'pendiente_de_comprobar')
  assert.deepEqual(detail.checks.map(check => [check.criterionId, check.status, check.exitCode]), [['tests', 'failed', 1]])
  fs.writeFileSync(marker, 'ok')
  detail = value(await invoke<TaskDetail>('tasks:runCheck', { taskId: created.task.id, criterionId: 'tests' }))
  const manualWithout = await invoke<TaskDetail>('tasks:runCheck', { taskId: created.task.id, criterionId: 'lectura' })
  assert.equal(manualWithout.ok, false)
  assert.match(manualWithout.ok ? '' : manualWithout.error, /la marca el humano/, 'el error llega como mensaje')
  detail = value(await invoke<TaskDetail>('tasks:runCheck', { taskId: created.task.id, criterionId: 'lectura', manual: { passed: true, note: 'Se entiende.' } }))
  assert.equal(detail.evidence.state, 'comprobado')
  assert.deepEqual(detail.checks.map(check => check.status), ['failed', 'passed', 'passed'], 'la que fallo sigue en el historial')
  assert.deepEqual(detail.obsoleteCheckIds, [])
  assert.equal(detail.evidence.gaps.length, 0)

  // Un cambio posterior deja obsoletas las comprobaciones (siguen a la vista, marcadas).
  await workTurn(chatId, 'version.txt')
  detail = value(await invoke<TaskDetail>('tasks:detail', created.task.id))
  assert.equal(detail.evidence.state, 'implementado')
  assert.equal(detail.runs.length, 2)
  assert.deepEqual([...detail.obsoleteCheckIds].sort(), detail.checks.map(check => check.id).sort(), 'las 3 quedaron obsoletas')
  assert.equal(detail.evidence.obsoleteChecks, 3)

  // Aceptar sin comprobar de nuevo: la decision es del humano (la interfaz avisa); queda con lo que faltaba.
  const accepted = value(await invoke<TaskDetail>('tasks:accept', created.task.id))
  assert.equal(accepted.evidence.state, 'aceptado')
  assert.equal(accepted.task.acceptedSource, 'pc')
  assert.ok(accepted.task.acceptedAt)
  assert.equal(getTask(created.task.id)!.evidenceState, 'aceptado', 'tambien guardado')
  const latestRun = listRunsForChat(chatId).at(-1)!.id
  const note = listRunEvents(latestRun).find(event => event.kind === 'human_note')
  assert.deepEqual([note?.payload.kind, note?.payload.pendingGaps], ['tarea-aceptada', 2], 'la aceptacion queda en el registro de la ejecucion')
  assert.ok(accepted.runs[1].notes.some(item => item.kind === 'tarea-aceptada'), 'y se ve en la tarjeta')

  // Un cambio despues de aceptar deja la aceptacion obsoleta.
  await workTurn(chatId, 'otra.txt')
  detail = value(await invoke<TaskDetail>('tasks:detail', created.task.id))
  assert.equal(detail.evidence.acceptanceStale, true)
  assert.equal(detail.evidence.state, 'implementado')
})

test('el resumen de una ejecucion trae aprobaciones (y cuales fueron por confianza), errores, notas y la medicion del workspace', async () => {
  const chatId = 'chat-e27-registro'
  ensureChatSession({ id: chatId, title: chatId, workspacePath: workspace, workspaceName: 'ws' })
  const task = value(await invoke<TaskDetail>('tasks:create', { title: 'Registro', contract: contract(), chatId, activate: true })).task
  const engine: EngineIdentity = { providerId: 'p', providerType: 'openai-compatible', modelId: 'm', modelString: 'modelo-x', runtime: 'api', sandbox: 'workspace-write', planMode: { active: false, enforced: false } }
  const handle = beginRun(chatId, engine, task.id)
  const decided = (decision: 'aprobada' | 'rechazada' | 'cancelada', origin: 'pc' | 'confianza' | 'sistema'): void =>
    recordApprovalDecided(chatId, { approvalId: `a-${decision}-${origin}`, kind: 'session', title: 'write_file', decision, origin })
  decided('aprobada', 'pc')
  decided('aprobada', 'confianza')
  decided('rechazada', 'pc')
  decided('cancelada', 'sistema')
  recordHumanNote(chatId, { kind: 'plan-aprobado', text: '1. Leer\n2. Escribir' })
  appendRunEvent(handle, 'tool_call', { tool: 'write_file', ok: true, target: 'a.txt' })
  appendRunEvent(handle, 'tool_call', { tool: 'shell', ok: false, target: 'npm test' })
  appendRunEvent(handle, 'error', { message: 'El proveedor corto la conexion.' })
  appendRunEvent(handle, 'workspace_change', { measured: true, changed: true, paths: ['b.txt', 'a.txt'], headMoved: false, partial: false, ambiguous: false })
  endRun(handle, 'fallido', 'El proveedor corto la conexion.')

  const detail = value(await invoke<TaskDetail>('tasks:detail', task.id))
  const [run] = detail.runs
  assert.equal(run.lifecycle, 'fallido')
  assert.deepEqual(run.approvals, { aprobadas: 2, rechazadas: 1, canceladas: 1, porConfianza: 1 })
  assert.deepEqual([run.toolCalls, run.failedToolCalls], [2, 1])
  assert.ok(run.errors.includes('El proveedor corto la conexion.'))
  assert.deepEqual(run.notes, [{ kind: 'plan-aprobado', text: '1. Leer\n2. Escribir' }])
  assert.deepEqual(run.changedPaths, ['a.txt', 'b.txt'], 'de la medicion del workspace, sin repetir y ordenados')
  assert.equal(run.workspaceChange?.measured, true)
  assert.equal(run.engine.modelString, 'modelo-x')
})

test('activar, quitar, mover entre chats y borrar; los pedidos invalidos no guardan nada', async () => {
  const chatA = 'chat-e27-a'
  const chatB = 'chat-e27-b'
  const task = value(await invoke<TaskDetail>('tasks:create', { title: 'Movil', contract: contract(), chatId: chatA, activate: true })).task
  assert.equal(value(await invoke<TaskDetail | null>('tasks:activeForChat', chatA))?.task.id, task.id)
  value(await invoke<null>('tasks:setActive', { chatId: chatB, taskId: task.id }))
  assert.equal(value(await invoke<TaskDetail | null>('tasks:activeForChat', chatA)), null, 'una tarea, un chat como mucho')
  assert.equal(value(await invoke<TaskDetail | null>('tasks:activeForChat', chatB))?.task.id, task.id)
  value(await invoke<null>('tasks:setActive', { chatId: chatB, taskId: null }))
  assert.equal(value(await invoke<TaskDetail | null>('tasks:activeForChat', chatB)), null)

  const before = listTasks().length
  const invalid = await invoke<TaskDetail>('tasks:create', { title: '', contract: { ...contract(), objective: ' ' }, chatId: chatA, activate: true })
  assert.equal(invalid.ok, false)
  assert.match(invalid.ok ? '' : invalid.error, /Falta el titulo[\s\S]*Falta el objetivo/)
  assert.equal(listTasks().length, before, 'no guardo nada')
  assert.equal(value(await invoke<TaskDetail | null>('tasks:activeForChat', chatA)), null, 'ni activo nada')
  const missing = await invoke<TaskDetail>('tasks:accept', 'task_no-existe')
  assert.match(missing.ok ? '' : missing.error, /no existe/)

  value(await invoke<null>('tasks:setActive', { chatId: chatA, taskId: task.id }))
  value(await invoke<null>('tasks:delete', task.id))
  assert.equal(listTasks().some((item: StoredTask) => item.id === task.id), false, 'sale de la lista')
  assert.equal(value(await invoke<TaskDetail | null>('tasks:activeForChat', chatA)), null, 'y deja de estar activa')
  assert.ok(value(await invoke<TaskDetail>('tasks:detail', task.id)).task.deletedAt, 'su registro queda')
  const acceptDeleted = await invoke<TaskDetail>('tasks:accept', task.id)
  assert.equal(acceptDeleted.ok, false, 'una tarea borrada no se acepta')
  const row = getChatDatabase().prepare('SELECT accepted_at FROM tasks WHERE id = ?').get(task.id) as { accepted_at: string | null }
  assert.equal(row.accepted_at, null)
})
