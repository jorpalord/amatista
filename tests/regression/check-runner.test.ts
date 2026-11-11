// E2.6 (docs/_arch/evolucion/CONTRACT_E2_TAREAS_CON_EVIDENCIA.md §4.4, §5, §6): las comprobaciones las corre Amatista.
// Criterio de cierre: codigo de salida estructurado; nada se oculta. Comandos reales (node), el language server real de
// TypeScript (el que viene con la app) y la tarea de punta a punta (turno real -> comprobaciones -> evidencia).
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { runTurnForWindow } from '../../src/main/ipc-agent'
import { getSession, sessionRegistry } from '../../src/main/runtime-state'
import { ensureChatSession } from '../../src/main/chat-store'
import { listRunEvents, listRunsForChat } from '../../src/main/run-store'
import { createTask, getTask, getTaskEvidence, listTaskChecks, setActiveTaskForChat } from '../../src/main/task-store'
import { OUTPUT_EXCERPT_CHARS, redactSecrets, runAutomaticChecks, runCheck, runCommandCheck, runDiagnosticsCheck } from '../../src/main/check-runner'
import type { AcceptanceCriterion, TaskContract } from '../../src/shared/types'

const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'amatista-check-runner-'))
process.env.AMATISTA_DEEPSEEK_PWA_THERMOMETER_FILE = path.join(workspace, 'termometro.json')
after(() => fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }))
const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))
const NODE = `"${process.execPath}"`
const nodeCommand = (code: string): string => `${NODE} -e "${code}"`

// ---------------------------------------------------------------------------------------------------------------
test('comando: pasa con el codigo esperado, falla con otro, y el codigo de salida queda estructurado', async () => {
  const passed = await runCommandCheck(nodeCommand("console.log('todo bien'); process.exit(0)"), workspace, 30_000, 0)
  assert.deepEqual([passed.status, passed.exitCode], ['passed', 0])
  assert.match(passed.outputExcerpt, /todo bien/)

  const failed = await runCommandCheck(nodeCommand("console.error('3 tests fallaron'); process.exit(3)"), workspace, 30_000, 0)
  assert.deepEqual([failed.status, failed.exitCode], ['failed', 3], 'el codigo real, no un texto')
  assert.match(failed.outputExcerpt, /3 tests fallaron/, 'stderr tambien queda')

  const expectedFailure = await runCommandCheck(nodeCommand('process.exit(2)'), workspace, 30_000, 2)
  assert.equal(expectedFailure.status, 'passed', 'se compara contra el codigo esperado del criterio')
})

test('comando que excede el tiempo: no concluyente, sin codigo, y el proceso se corta de verdad (con su arbol)', async () => {
  const marker = path.join(workspace, 'no-deberia-existir.txt')
  const started = Date.now()
  const outcome = await runCommandCheck(nodeCommand(`setTimeout(() => require('fs').writeFileSync(String.raw\`${marker}\`, 'x'), 2000)`), workspace, 400, 0)
  assert.ok(Date.now() - started < 1800, 'no espero al comando')
  assert.equal(outcome.status, 'inconclusive')
  assert.equal(outcome.exitCode, undefined)
  assert.match(outcome.outputExcerpt, /Tiempo agotado.*400 ms/)
  await sleep(2600)
  assert.equal(fs.existsSync(marker), false, 'el proceso cortado nunca llego a escribir')
})

test('extracto: el final de la salida, recortado, y sin secretos reconocibles', async () => {
  const outcome = await runCommandCheck(nodeCommand("console.log('x'.repeat(9000)); console.log('API_KEY=sk-abcdefghijklmnopqrstuvwx fin')"), workspace, 30_000, 0)
  assert.ok(outcome.outputExcerpt.startsWith('…[recortado:'), 'avisa que se recorto')
  assert.ok(outcome.outputExcerpt.length < OUTPUT_EXCERPT_CHARS + 100)
  assert.match(outcome.outputExcerpt, /API_KEY=\[secreto omitido\] fin/, 'queda el final, sin la clave')
  assert.equal(redactSecrets('Authorization: Bearer abcdefghijklmnopqrstuvwxyz123456'), 'Authorization: Bearer [secreto omitido]')
  assert.equal(redactSecrets('ghp_abcdefghijklmnopqrstuvwxyz0123456789 y tvly-abcdefghijklmnop12'), '[secreto omitido] y [secreto omitido]')
})

test('diagnosticos: el language server real de TypeScript cuenta los errores de los archivos', { timeout: 60_000 }, async () => {
  const project = path.join(workspace, 'diagnosticos')
  fs.mkdirSync(project, { recursive: true })
  fs.writeFileSync(path.join(project, 'bien.ts'), 'export const total: number = 1 + 2\n')
  fs.writeFileSync(path.join(project, 'mal.ts'), "export const total: number = 'texto'\n")
  const clean = await runDiagnosticsCheck(['bien.ts'], project, 0)
  assert.equal(clean.status, 'passed', clean.outputExcerpt)
  assert.match(clean.outputExcerpt, /^0 error/)
  const broken = await runDiagnosticsCheck(['mal.ts'], project, 0)
  assert.equal(broken.status, 'failed', broken.outputExcerpt)
  assert.match(broken.outputExcerpt, /1 error[\s\S]*mal\.ts:1:\d+ .*number/)
  assert.equal((await runDiagnosticsCheck(['mal.ts'], project, 1)).status, 'passed', 'dentro del maximo permitido')
  assert.equal((await runDiagnosticsCheck(['no-existe.ts'], project, 0)).status, 'inconclusive')
  assert.equal((await runDiagnosticsCheck(['../fuera.ts'], project, 0)).status, 'inconclusive', 'nunca fuera del workspace')
})

// ---------------------------------------------------------------------------------------------------------------
const commandCriterion = (id: string, code: string, required = true): AcceptanceCriterion =>
  ({ id, text: id, required, check: { kind: 'command', command: nodeCommand(code), cwd: 'workspace', timeoutMs: 30_000, expectExitCode: 0 } })
const contractWith = (acceptance: AcceptanceCriterion[]): TaskContract => ({
  objective: 'Agregar la nota de version', constraints: [], authorizedResources: { workspaces: [workspace] }, acceptance, evidenceRequired: ['checks']
})

function connectPwa(chatId: string, script: string[]) {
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
      return { outcome: { httpStatus: 200, status: 'FINISHED', responseText: reply, thinkText: '', recognized: true, errors: [], networkError: null, cancelledByUser: false, inactivityTimeout: false, unrecognizedSamples: [] }, remoteSessionId: 'aaaaaaaa-0000-0000-0000-000000000026', title: null, thinkingEnabledConfirmed: null }
    },
    async cancelTurn() {}, stop() {}, setPlacement() {}
  } as unknown as typeof session.pwaRuntime
}

test('de punta a punta: trabajo -> comprobacion que falla -> otra que pasa -> comprobado; nada se borra ni se reemplaza', async (t) => {
  const chatId = 'chat-e26-tarea'
  t.after(() => sessionRegistry.delete(chatId))
  const marker = path.join(workspace, 'tests-arreglados.txt')
  const task = createTask({ title: 'Nota', contract: contractWith([
    commandCriterion('tests', `process.exit(require('fs').existsSync(String.raw\`${marker}\`) ? 0 : 1)`),
    commandCriterion('lint-opcional', 'process.exit(5)', false)
  ]) })
  setActiveTaskForChat(chatId, task.id)
  connectPwa(chatId, ['TOOL_CALL: write_file(path="version.txt", content="1.0")', 'Listo.'])
  await runTurnForWindow(chatId, { text: 'hacelo', providerId: 'pwa', modelId: 'pwa-m', sandbox: 'danger-full-access' })
  assert.equal(getTask(task.id)!.evidenceState, 'implementado')

  const first = await runCheck(task.id, 'tests')
  assert.deepEqual([first.status, first.exitCode], ['failed', 1])
  assert.equal(getTask(task.id)!.evidenceState, 'pendiente_de_comprobar')
  assert.equal(first.runId, listRunsForChat(chatId)[0].id, 'comprueba la ultima ejecucion de la tarea')

  fs.writeFileSync(marker, 'ok')
  const all = await runAutomaticChecks(task.id)
  assert.deepEqual(all.map(check => [check.criterionId, check.status, check.exitCode]), [['tests', 'passed', 0], ['lint-opcional', 'failed', 5]])
  assert.equal(getTask(task.id)!.evidenceState, 'comprobado', 'el obligatorio paso; el opcional que falla no bloquea')

  const history = listTaskChecks(task.id)
  assert.deepEqual(history.map(check => [check.criterionId, check.status]), [['tests', 'failed'], ['tests', 'passed'], ['lint-opcional', 'failed']], 'la que fallo sigue a la vista')
  assert.ok(history.every(check => check.startedAt && check.endedAt && check.outputExcerpt !== undefined))
  const runChecks = listRunEvents(first.runId!).filter(event => event.kind === 'check').map(event => [event.payload.criterionId, event.payload.status])
  assert.deepEqual(runChecks, [['tests', 'failed'], ['tests', 'passed'], ['lint-opcional', 'failed']], 'tambien en el registro de la ejecucion')
  assert.equal(getTaskEvidence(task.id)!.evidence.gaps.length, 0)
})

test('sandbox de solo lectura: un comando no corre (queda omitido y a la vista); la manual la marca el humano', async () => {
  const task = createTask({ title: 'Solo lectura', contract: contractWith([
    commandCriterion('tests', 'process.exit(0)'),
    { id: 'revision', text: 'Leer el texto', required: true, check: { kind: 'manual', instructions: 'Leer el README' } }
  ]) })
  const skipped = await runCheck(task.id, 'tests', { sandbox: 'read-only' })
  assert.equal(skipped.status, 'skipped')
  assert.match(skipped.outputExcerpt!, /read-only.*falta acceso/)

  await assert.rejects(runCheck(task.id, 'revision'), /la marca el humano/)
  const manual = await runCheck(task.id, 'revision', { manual: { passed: true, note: 'Se lee bien.' } })
  assert.equal(manual.status, 'passed')
  assert.match(manual.outputExcerpt!, /Marcada por el humano[\s\S]*Se lee bien/)

  await assert.rejects(runCheck(task.id, 'no-existe'), /no tiene el criterio/)
  const noCheck = createTask({ title: 'Sin comprobacion', contract: { ...contractWith([{ id: 'gusto', text: 'Me gusta', required: true }]), evidenceRequired: [] } })
  await assert.rejects(runCheck(noCheck.id, 'gusto'), /solo por revision humana/)
  assert.deepEqual(listTaskChecks(task.id).map(check => check.status), ['skipped', 'passed'], 'los pedidos invalidos no guardan nada')
})
