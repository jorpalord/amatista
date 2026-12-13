// Proceso vivo de Claude (fix 2026-12-13, "Claude super lenta"): claude-live-session.ts + cli-agent-runtime.ts con un
// binario falso que habla el protocolo real (_support/fake-claude.cjs). Lo que se cuida: que reusar el proceso nunca
// deje permisos viejos, ni memoria que no es la del chat, ni trabajo sin un mensaje del usuario, ni consumo contado dos
// veces; y que Detener, los errores y las tareas en segundo plano terminen igual que con un proceso por mensaje.
import { test, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CliAgentRuntime, MAX_IDLE_CLAUDE, setClaudeSpawnerForTests } from '../../src/main/cli-agent-runtime'
import { BACKGROUND_TASK_STEP, claudeToolStep } from '../../src/main/claude-live-session'
import { formatContinuation, unseenMessages } from '../../src/main/context-envelope'
import { listComposedToolDefinitions, saveRecipe, type ComposedRecipe } from '../../src/main/composed-tools'
import { TurnCancelledError } from '../../src/main/api-agent-runtime'
import { RunFailure } from '../../src/main/run-error'
import { FORMAT_CORRECTION_STEP, runTurnForWindow } from '../../src/main/ipc-agent'
import { formatToolDoneStep, summarizeToolSteps } from '../../src/shared/agent-event-text'
import { getSession, sessionRegistry, wireCli } from '../../src/main/runtime-state'
import { ensureChatSession, loadChatMessages } from '../../src/main/chat-store'
import { listRunsForChat } from '../../src/main/run-store'
import type { ConversationMessage, ModelProfile, ProviderProfile, RuntimeContextEnvelope, SandboxMode } from '../../src/shared/types'

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'amatista-claude-vivo-'))
const workspace = path.join(temp, 'ws')
fs.mkdirSync(workspace)
const fake = path.resolve('tests/regression/_support/fake-claude.cjs')
const runtimes: CliAgentRuntime[] = []
let logFile = ''
let logs = 0

beforeEach(() => {
  logFile = path.join(temp, `log-${++logs}.jsonl`)
  fs.writeFileSync(logFile, '')
  setClaudeSpawnerForTests((args, options) =>
    spawn(process.execPath, [fake, ...args], { ...options, env: { ...options.env, FAKE_CLAUDE_LOG: logFile } }))
})
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true } catch { return false } }
const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))
async function until(check: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 200; i++) { if (check()) return; await sleep(25) }
  assert.fail(`no paso a tiempo: ${what}`)
}
after(async () => {
  for (const runtime of runtimes) runtime.stop()
  setClaudeSpawnerForTests()
  await sleep(600)
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

interface LogEntry { pid: number; start?: string[]; text?: string; blocks?: string[]; unattended?: boolean }
const entries = (): LogEntry[] => fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as LogEntry)
const starts = (): LogEntry[] => entries().filter(entry => entry.start)
const sent = (): LogEntry[] => entries().filter(entry => entry.text !== undefined)

const provider: ProviderProfile = { id: 'claude', name: 'Claude', type: 'anthropic', authMode: 'subscription', enabled: true, models: [] }
function connect(sandbox: SandboxMode = 'workspace-write'): CliAgentRuntime {
  const runtime = new CliAgentRuntime()
  runtimes.push(runtime)
  runtime.configure({ kind: 'claude', provider, model: 'sonnet', workspace, sandbox, panelId: 'chat', isPrincipalChat: false, computerUseActive: false, browserControlActive: false })
  return runtime
}
const envelope = (text: string, history: ConversationMessage[] = [], extra: Partial<RuntimeContextEnvelope> = {}): RuntimeContextEnvelope =>
  ({ workspace, providerName: 'Claude', modelName: 'Sonnet', history, current: { role: 'user', text }, ...extra })

/** Un chat: lleva el historial como lo lleva Amatista y manda el sobre completo en cada turno. */
function chat(runtime: CliAgentRuntime) {
  const history: ConversationMessage[] = []
  return {
    history,
    async say(text: string, extra: Partial<RuntimeContextEnvelope> = {}, effort?: string) {
      const live: string[] = []
      const steps: Array<Record<string, unknown>> = []
      const result = await runtime.send(text, envelope(text, [...history], extra), effort, { onText: delta => { live.push(delta) }, onToolStatus: step => { steps.push(step) } })
      history.push({ role: 'user', text }, { role: 'assistant', text: result.text })
      return { ...result, live: live.join(''), steps }
    }
  }
}

test('segundo mensaje: mismo proceso, sin repetir el contexto, y el texto llega en vivo', async () => {
  const c = chat(connect())
  const first = await c.say('hola')
  const second = await c.say('segui')
  assert.equal(starts().length, 1, 'un solo arranque')
  assert.match(sent()[0].text!, /^Contexto comun de AMATISTA:[\s\S]*Mensaje actual del usuario:\nhola$/)
  assert.equal(sent()[1].text, 'segui', 'solo lo nuevo')
  assert.match(second.text, /^Respuesta 2 de/)
  assert.equal(first.live, first.text)
  assert.ok(starts()[0].start!.includes('--include-partial-messages') && starts()[0].start!.includes('--no-session-persistence'))
})

test('consumo: costo y tiempo son los de ESTE turno, no los acumulados del proceso', async () => {
  const c = chat(connect())
  for (let i = 0; i < 3; i++) {
    const raw = (await c.say(`turno ${i}`)).raw as Record<string, unknown>
    assert.equal(raw.total_cost_usd, 0.25)
    assert.equal(raw.duration_api_ms, 1000)
  }
  assert.equal(starts().length, 1)
})

test('permisos: cambiar el sandbox, el control de escritorio, el esfuerzo o el limite reemplaza el proceso', async () => {
  const runtime = connect('workspace-write')
  const c = chat(runtime)
  await c.say('uno')
  runtime.updateSandbox('read-only')
  await c.say('dos')
  assert.deepEqual(starts().map(entry => entry.start![entry.start!.indexOf('--permission-mode') + 1]), ['acceptEdits', 'plan'])
  assert.match(sent()[1].text!, /Historial reciente:\n\[user\] uno\n\[assistant\] Respuesta 1/, 'el nuevo recibe el contexto completo')
  await until(() => !alive(starts()[0].pid), 'el proceso con los permisos viejos muere')
  runtime.updateComputerUseActive(true)
  await c.say('tres')
  runtime.updateMaxTurns(7)
  await c.say('cuatro')
  await c.say('cinco', {}, 'high')
  assert.equal(starts().length, 5)
  await c.say('seis', {}, 'high')
  assert.equal(starts().length, 5, 'sin cambios se reusa')
})

test('permisos: si algo cambio el modo en el camino, ese proceso no se vuelve a usar', async () => {
  const c = chat(connect())
  await c.say('CAMBIARMODO')
  await c.say('otro')
  assert.equal(starts().length, 2)
})

test('historial: editado, limpiado o sin la respuesta -> proceso nuevo con el contexto completo', async () => {
  const c = chat(connect())
  await c.say('uno')
  await c.say('dos')
  c.history[0] = { role: 'user', text: 'uno editado' }
  await c.say('tres')
  assert.equal(starts().length, 2, 'un mensaje viejo cambio')
  c.history.length = 0
  await c.say('cuatro')
  assert.equal(starts().length, 3, 'se limpio el chat')
  c.history.pop()
  await c.say('cinco')
  assert.equal(starts().length, 4, 'falta su ultima respuesta')
})

test('continuacion: solo viaja lo que cambio y lo que el proceso no vio', () => {
  const history: ConversationMessage[] = [{ role: 'system', text: 'AVISO viejo' }, { role: 'user', text: 'a' }, { role: 'assistant', text: 'b' }]
  const seen = { envelope: envelope('c', history, { personaText: 'P', agentsMd: 'REGLAS', planModeActive: true }), reply: 'd' }
  const next: ConversationMessage[] = [...history, { role: 'user', text: 'c' }, { role: 'assistant', text: 'd' }]
  assert.deepEqual(unseenMessages(seen, next), [])
  assert.equal(formatContinuation(seen, envelope('e', next, { personaText: 'P', agentsMd: 'REGLAS' })), 'El modo plan termino: ya podes escribir archivos y ejecutar comandos.\n\ne')

  const extra: ConversationMessage[] = [...next, { role: 'system', text: 'AVISO nuevo' }, { role: 'user', text: 'mensaje de otro chat' }]
  const text = formatContinuation({ ...seen, envelope: { ...seen.envelope, planModeActive: false } }, envelope('e', extra, { personaText: 'P2', agentsMd: 'REGLAS', compactSummary: 'RESUMEN' }))!
  assert.match(text, /P2/)
  assert.match(text, /Mensajes del chat desde tu ultima respuesta:\n\[system\] AVISO nuevo\n\[user\] mensaje de otro chat\n\nMensaje actual del usuario:\ne$/)
  assert.doesNotMatch(text, /REGLAS|RESUMEN|AVISO viejo|Contexto comun/)

  // El presupuesto recorto los mas viejos: sigue siendo la misma conversacion.
  assert.deepEqual(unseenMessages(seen, next.slice(2)), [])
  // Apareceria historial que el proceso nunca tuvo: no es la misma.
  assert.equal(unseenMessages(seen, [{ role: 'user', text: 'z' }, { role: 'assistant', text: 'y' }, ...next]), null)
})

test('mensaje largo: entero en los dos caminos (antes se cortaba a 5000 caracteres)', async () => {
  const c = chat(connect())
  const long = 'x'.repeat(20_000)
  await c.say(long)
  await c.say(`${long}fin`)
  assert.ok(sent()[0].text!.endsWith(long))
  assert.equal(sent()[1].text, `${long}fin`)
})

test('imagenes: viajan como bloque en el mismo proceso', async () => {
  const c = chat(connect())
  await c.say('hola')
  await c.say('mira', { attachments: [{ id: 'i', name: 'a.png', path: 'a.png', kind: 'image', mimeType: 'image/png', size: 3, preview: 'data:image/png;base64,AAAA' }] })
  assert.equal(starts().length, 1)
  assert.deepEqual(sent()[1].blocks, ['text', 'image'])
})

test('pasos: cada herramienta de Claude se ve, con su resultado; el subagente y lo que ya avisa el pipe no se repiten', async () => {
  const { text, live, steps } = await chat(connect()).say('HERRAMIENTAS')
  assert.equal(text, 'Voy a leer.\n\nListo.')
  assert.equal(live, text)
  const relative = path.join('docs', 'a.md')
  assert.deepEqual(steps, [
    { name: 'read_file', path: relative, phase: 'start' },
    { name: 'run_command', command: 'npm test', phase: 'start' },
    { name: 'read_file', path: relative, phase: 'done', ok: true },
    { name: 'run_command', command: 'npm test', phase: 'start' },
    { name: 'run_command', command: 'npm test', phase: 'done', ok: false, detail: 'Exit code 1' },
    { name: 'Task', phase: 'start' },
    { name: 'Task', phase: 'done', ok: true }
  ])
  assert.deepEqual(claudeToolStep('Edit', { file_path: path.join(temp, 'afuera.txt') }, workspace), { name: 'write_file', path: path.join(temp, 'afuera.txt') })
  assert.deepEqual(claudeToolStep('Grep', { pattern: 'x' }, workspace), { name: 'search_files', pattern: 'x' })
  assert.deepEqual(claudeToolStep('mcp__amatista-lsp__read_image', { path: 'a.png' }, workspace), { name: 'read_image', path: 'a.png' })
  assert.equal(claudeToolStep('mcp__amatista-q__q_recordar', {}, workspace), null)
  assert.deepEqual(claudeToolStep('mcp__claude_ai__buscar', {}, workspace), { name: 'claude_ai:buscar' })
})

test('tarea en segundo plano: el turno espera y trae su resultado (como un proceso por mensaje); el siguiente arranca limpio', async () => {
  const c = chat(connect())
  const { text, live, steps, raw } = await c.say('FONDO')
  assert.equal(text, 'Lanzado.\n\nLa tarea termino bien.')
  assert.equal(live, text)
  assert.deepEqual(steps, [{ name: BACKGROUND_TASK_STEP, phase: 'start' }, { name: BACKGROUND_TASK_STEP, phase: 'done', ok: true }])
  assert.equal(summarizeToolSteps([formatToolDoneStep(steps[1]), formatToolDoneStep({ name: FORMAT_CORRECTION_STEP })]), 'Esperó 1 tarea en segundo plano, repitió 1 llamada ilegible')
  const record = raw as { total_cost_usd: number; usage: { input_tokens: number; output_tokens_details: { thinking_tokens: number } } }
  assert.equal(record.total_cost_usd, 0.5)
  assert.equal(record.usage.input_tokens, 20)
  assert.equal(record.usage.output_tokens_details.thinking_tokens, 2)
  await c.say('otro')
  assert.equal(starts().length, 2)
})

test('Detener mientras espera una tarea en segundo plano: queda detenido, no "terminado"', async () => {
  const runtime = connect()
  const turn = chat(runtime).say('FONDO ETERNO')
  const rejected = assert.rejects(turn, (error: unknown) => error instanceof TurnCancelledError && error.partialText === 'Lanzado.')
  await until(() => sent().length === 1, 'llego el mensaje')
  await sleep(200)
  assert.equal(runtime.cancelTurn(), true)
  await rejected
  await until(() => !alive(starts()[0].pid), 'el proceso muere')
})

test('Detener: corta, conserva lo escrito, y el turno siguiente sigue con el contexto completo', async () => {
  const runtime = connect()
  const c = chat(runtime)
  await c.say('uno')
  const rejected = assert.rejects(c.say('COLGAR'), (error: unknown) => error instanceof TurnCancelledError && error.partialText === 'Parcial')
  await until(() => sent().length === 2, 'llego el mensaje')
  await sleep(200)
  assert.equal(runtime.cancelTurn(), true)
  await rejected
  assert.equal(runtime.cancelTurn(), false, 'sin turno no hay nada que cortar')
  await c.say('tres')
  assert.equal(starts().length, 2)
  assert.match(sent()[2].text!, /Historial reciente:/)
})

test('despertar sin turno: el proceso que se pone a trabajar solo se corta', async () => {
  for (const signal of ['DESPERTARINIT', 'DESPERTARMODELO']) {
    const c = chat(connect())
    await c.say(signal)
    const { pid } = starts().at(-1)!
    await until(() => !alive(pid), `el proceso muere (${signal})`)
    await c.say('otro')
    assert.notEqual(starts().at(-1)!.pid, pid)
  }
})

test('el proceso guardado se murio: se reintenta una vez, con otro y el contexto completo; un arranque que falla no', async () => {
  const c = chat(connect())
  await c.say('CAER')
  const second = await c.say('segui')
  assert.match(second.text, /^Respuesta 1 de/)
  assert.equal(starts().length, 2)
  assert.deepEqual(sent().map(entry => entry.text!.includes('Contexto comun')), [true, false, true])

  const failed = chat(connect())
  await assert.rejects(failed.say('MUERE'), (error: unknown) => error instanceof RunFailure && error.message === 'credenciales vencidas')
  assert.equal(starts().length, 3)
})

test('el proceso guardado muere DESPUES de usar una herramienta: no se reintenta (la correria dos veces)', async () => {
  const c = chat(connect())
  await c.say('uno')
  await assert.rejects(c.say('TRABAJARYMORIR'), (error: unknown) => error instanceof RunFailure && /terminó con código 1/.test(error.message))
  assert.equal(starts().length, 1)
  assert.equal(sent().length, 2)
})

test('receta aprobada en "Acceso completo": no viaja en los flags, pero igual hace falta un proceso que la vea', async () => {
  const c = chat(connect('danger-full-access'))
  await c.say('uno')
  saveRecipe(workspace, { version: 1, name: 'mi_receta', description: 'Prueba', inputs: [], discover: [], apply: [], createdAt: '2026-12-13', approvedAt: '2026-12-13' } satisfies ComposedRecipe)
  assert.equal(listComposedToolDefinitions(workspace).length, 1, 'la receta quedo aprobada y firmada')
  await c.say('dos')
  assert.equal(starts().length, 2)
  assert.deepEqual(starts()[0].start, starts()[1].start, 'los flags son los mismos')
})

test('errores de Claude: mismo mensaje y tipo de antes, sin mostrarlos como respuesta, y proceso nuevo despues', async () => {
  const c = chat(connect())
  const live: string[] = []
  await assert.rejects(
    connect().send('INEXISTENTE', envelope('INEXISTENTE'), undefined, { onText: delta => { live.push(delta) } }),
    (error: unknown) => error instanceof RunFailure && error.message === 'Claude devolvió un error (api_error_status: 404):\nAPI Error: modelo inexistente'
  )
  assert.deepEqual(live, [])
  await assert.rejects(c.say('AGOTAR'), /Se alcanzó el límite de 60 turnos configurado/)
  await until(() => !starts().some(entry => alive(entry.pid)), 'un turno fallido no deja el proceso abierto')
  await c.say('otro')
  assert.equal(starts().length, 3)
})

test('topes: se sueltan por tiempo sin uso, por cantidad en toda la app, y al desconectar', async (t) => {
  const idle = []
  for (let i = 0; i < MAX_IDLE_CLAUDE + 1; i++) { const runtime = connect(); idle.push(runtime); await chat(runtime).say(`chat ${i}`) }
  const pids = starts().map(entry => entry.pid)
  await until(() => !alive(pids[0]), 'el que hace mas que no se usa se suelta')
  assert.ok(pids.slice(1).every(alive), 'los demas siguen')
  for (const runtime of idle) runtime.stop()
  await until(() => !pids.some(alive), 'desconectar los mata')

  process.env.AMATISTA_CLAUDE_IDLE_MS = '150'
  t.after(() => { delete process.env.AMATISTA_CLAUDE_IDLE_MS })
  await chat(connect()).say('corto')
  await until(() => !alive(starts().at(-1)!.pid), 'se suelta por tiempo')
})

test('turno real de Amatista: deltas en vivo, un solo mensaje final, pasos y consumo guardados', async (t) => {
  const chatId = 'chat-claude-vivo'
  t.after(() => sessionRegistry.delete(chatId))
  ensureChatSession({ id: chatId, title: chatId, workspacePath: workspace, workspaceName: 'ws' })
  const session = getSession(chatId)
  const runtime = connect()
  wireCli(chatId, runtime)
  Object.assign(session, { activeChatId: chatId, activeWorkspace: workspace, sandbox: 'workspace-write', eventLog: [], activeRuntime: 'claude', cliRuntime: runtime, provider, model: { id: 'm', providerId: 'claude', displayName: 'Sonnet', model: 'sonnet', runtime: 'claude-cli', enabled: true, capabilities: { tools: true, reasoning: false, vision: false, web: false } } as ModelProfile })
  const turn = (text: string, history: ConversationMessage[]) => runTurnForWindow(chatId, { text, history, providerId: 'claude', modelId: 'm', sandbox: 'workspace-write' })
  const events = (): Array<{ method: string; params: Record<string, unknown> }> =>
    (session.eventLog as unknown as Array<{ payload?: Record<string, unknown> }>).map(entry => (entry.payload ?? entry) as never)

  const first = await turn('HERRAMIENTAS', [])
  assert.equal(first.text, 'Voy a leer.\n\nListo.')
  const methods = events().map(event => event.method).filter(method => method && !method.startsWith('run/'))
  assert.ok(methods.indexOf('item/agentMessage/delta') < methods.indexOf('item/toolCall/status'), 'el texto se ve antes de la herramienta')
  assert.ok(methods.indexOf('item/toolCall/status') < methods.lastIndexOf('item/agentMessage/delta'))
  assert.deepEqual(methods.slice(-2), ['item/completed', 'turn/completed'])
  const saved = loadChatMessages(chatId).filter(message => message.role === 'assistant')
  assert.equal(saved.length, 1)
  assert.equal(saved[0].text, first.text)
  assert.ok(saved[0].toolSteps?.some(step => step.startsWith('run_command fallo: Exit code 1')), JSON.stringify(saved[0].toolSteps))

  await turn('segui', [{ role: 'user', text: 'HERRAMIENTAS' }, { role: 'assistant', text: first.text! }])
  assert.equal(starts().length, 1)
  assert.equal(listRunsForChat(chatId).at(-1)?.usage?.costUsd, 0.25)
})
