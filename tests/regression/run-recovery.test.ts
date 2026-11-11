// E1.6 (docs/_arch/evolucion/CONTRACT_E1_EJECUCION_CONFIABLE.md §3.2 regla 6, §3.4, §3.5, §3.6): recuperacion y
// cierre. Protege: (1) un proceso matado a la fuerza con turnos en curso deja, al arrancar, sus ejecuciones como
// `interrumpido` con su aviso, y la accion a medias PENDIENTE DE REVISAR (nunca repetida, nunca "terminada"); una
// accion que esperaba aprobacion se informa como no ejecutada; (2) cada herramienta con efectos queda en el diario
// de la ejecucion, sin contenido sensible, y las de solo lectura no; (3) cerrar la ventana con turnos trabajando
// pregunta, y al confirmar los detiene guardando el parcial antes de cerrar; (4) editar o regenerar con un turno en
// curso no deja reaparecer su parcial; (5) la base fija busy_timeout/synchronous y se cierra al salir.
//
// La prueba (1) usa un proceso hijo REAL: este mismo archivo, ejecutado con AMATISTA_E16_CHILD=1, arranca los turnos
// con el codigo de produccion y avisa "READY"; el padre lo mata con todo su arbol (taskkill /T /F) y recien despues
// abre la base y recupera, como el proximo arranque de la app.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ipcMain, type BrowserWindow } from 'electron'
import { runTurnForWindow } from '../../src/main/ipc-agent'
import { registerChatsIpc } from '../../src/main/ipc-chats'
import { getSession, sessionRegistry } from '../../src/main/runtime-state'
import { closeChatDatabase, ensureChatSession, getChatDatabase, loadChatMessages, saveChatMessage } from '../../src/main/chat-store'
import { activeRunFor, INTERRUPTED_RUN_NOTICE, listRunEvents, listRunsForChat, recoverInterruptedRuns } from '../../src/main/run-store'
import { closeQuestion, guardWindowClose } from '../../src/main/app-shutdown'
import { TurnCancelledError } from '../../src/main/api-agent-runtime'
import type { DeepSeekTurnOutcome } from '../../src/main/deepseek-pwa-stream'
import type { ModelProfile, ProviderProfile, SandboxMode } from '../../src/shared/types'

const CHILD = process.env.AMATISTA_E16_CHILD === '1'
const workspace = CHILD
  ? String(process.env.AMATISTA_E16_WORKSPACE)
  : fs.mkdtempSync(path.join(os.tmpdir(), 'amatista-run-recovery-'))
process.env.AMATISTA_DEEPSEEK_PWA_THERMOMETER_FILE = path.join(workspace, CHILD ? 'termometro-hijo.json' : 'termometro.json')
if (!CHILD) after(() => fs.rmSync(workspace, { recursive: true, force: true }))

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))
const LONG_COMMAND = process.platform === 'win32' ? 'ping -n 60 127.0.0.1' : 'sleep 60'
const CMD_CHAT = 'chat-e16-hijo-comando'
const APPROVAL_CHAT = 'chat-e16-hijo-aprobacion'

// ---- runtimes falsos ----
function outcome(responseText: string): DeepSeekTurnOutcome {
  return { httpStatus: 200, status: 'FINISHED', responseText, thinkText: '', recognized: true, errors: [], networkError: null, cancelledByUser: false, inactivityTimeout: false, unrecognizedSamples: [] }
}
function base(chatId: string, sandbox: SandboxMode = 'workspace-write') {
  ensureChatSession({ id: chatId, title: chatId, workspacePath: workspace, workspaceName: 'ws' })
  const session = getSession(chatId)
  session.activeChatId = chatId
  session.activeWorkspace = workspace
  session.sandbox = sandbox
  session.eventLog = []
  return session
}
const pwaProvider: ProviderProfile = { id: 'pwa', name: 'DeepSeek PWA (prueba)', type: 'deepseek-pwa', authMode: 'subscription', enabled: true, models: [] }
const pwaModel: ModelProfile = { id: 'pwa-m', providerId: 'pwa', displayName: 'DeepSeek (sesion web)', model: 'deepseek-web', runtime: 'deepseek-pwa', enabled: true, capabilities: { tools: true, reasoning: false, vision: false, web: false } }
/** DeepSeek falso que contesta, ronda por ronda, el guion dado (un TOOL_CALL se ejecuta de verdad). */
function connectPwa(chatId: string, script: string[], sandbox: SandboxMode) {
  const session = base(chatId, sandbox)
  session.activeRuntime = 'deepseek-pwa'
  session.provider = pwaProvider
  session.model = pwaModel
  session.pwaRuntime = {
    hasRemoteConversation: () => true,
    async send(_text: string, options: { onResponse: (t: string) => void }) {
      const reply = script.shift() ?? 'Listo.'
      options.onResponse(reply)
      return { outcome: outcome(reply), remoteSessionId: 'bbbbbbbb-0000-0000-0000-000000000016', title: null, thinkingEnabledConfirmed: null }
    },
    async cancelTurn() {}, stop() {}, setPlacement() {}
  } as unknown as typeof session.pwaRuntime
}
const pwa = { text: 'hola', providerId: 'pwa', modelId: 'pwa-m', sandbox: 'workspace-write' as const }

const apiProvider: ProviderProfile = { id: 'api', name: 'API (prueba)', type: 'anthropic', authMode: 'api-key', enabled: true, models: [] }
const apiModel: ModelProfile = { id: 'api-m', providerId: 'api', displayName: 'Modelo API', model: 'modelo-api', runtime: 'anthropic-api', enabled: true, capabilities: { tools: true, reasoning: false, vision: false, web: false } }
/** API falsa que se queda trabajando hasta que la cancelan; al cancelar tarda `cancelDelayMs` y devuelve `partial`. */
function connectSlowApi(chatId: string, partial: string, cancelDelayMs: number) {
  const session = base(chatId)
  session.activeRuntime = 'anthropic-api'
  session.provider = apiProvider
  session.model = apiModel
  session.apiRuntime = {
    send: (_text: string, _ctx: unknown, signal: AbortSignal) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => setTimeout(() => reject(new TurnCancelledError(partial)), cancelDelayMs))
    })
  } as unknown as typeof session.apiRuntime
}
const api = { text: 'hola', providerId: 'api', modelId: 'api-m', sandbox: 'workspace-write' as const }

// ---------------------------------------------------------------------------------------------------------------
// Proceso hijo: arranca 2 turnos reales y avisa cuando estan a mitad. Nunca termina solo.
async function childMain(): Promise<void> {
  const call = `TOOL_CALL: run_command(command="${LONG_COMMAND}")`
  connectPwa(CMD_CHAT, [call], 'danger-full-access') // se ejecuta sin preguntar
  connectPwa(APPROVAL_CHAT, [call], 'workspace-write') // pide aprobacion y nadie contesta
  void runTurnForWindow(CMD_CHAT, pwa).catch(() => {})
  void runTurnForWindow(APPROVAL_CHAT, pwa).catch(() => {})
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline) {
    const running = activeRunFor(CMD_CHAT)
    const asking = activeRunFor(APPROVAL_CHAT)
    const started = running && listRunEvents(running.runId).some(ev => ev.kind === 'action_started')
    const waiting = asking && listRunEvents(asking.runId).some(ev => ev.kind === 'approval_requested')
    if (started && waiting) {
      process.stdout.write('READY\n')
      break
    }
    await sleep(50)
  }
  setInterval(() => {}, 1000) // vivo hasta que lo maten
}

/** Descendientes de `pid` (Windows), leidos ANTES de matar a nadie. */
function descendantsOf(pid: number): number[] {
  const listed = spawnSync('powershell.exe', ['-NoProfile', '-Command',
    'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId | ConvertTo-Json -Compress'], { encoding: 'utf8' })
  const rows = JSON.parse(listed.stdout || '[]') as Array<{ ProcessId: number; ParentProcessId: number }>
  const found: number[] = []
  const pending = [pid]
  while (pending.length > 0) {
    const parent = pending.shift()!
    for (const row of rows) {
      if (row.ParentProcessId === parent && !found.includes(row.ProcessId)) {
        found.push(row.ProcessId)
        pending.push(row.ProcessId)
      }
    }
  }
  return found
}

/** Cierre abrupto como un corte: muere PRIMERO el proceso de la app (no alcanza a escribir nada mas) y recien despues
 *  sus descendientes. Con `taskkill /T` el orden no esta garantizado: si moria antes el comando (nieto), la app
 *  alcanzaba a registrar su `action_finished` -- un registro correcto, pero no el caso de un corte que se prueba aca. */
async function killLikeACrash(child: ChildProcess, exited: Promise<void>): Promise<void> {
  if (!child.pid) return
  if (process.platform !== 'win32') {
    child.kill('SIGKILL')
    await exited
    return
  }
  const descendants = descendantsOf(child.pid)
  spawnSync('taskkill', ['/PID', String(child.pid), '/F']) // solo el proceso de la app
  await exited
  for (const pid of descendants) spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'])
}

function waitForReady(child: ChildProcess, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    let output = ''
    const timer = setTimeout(() => reject(new Error(`el proceso hijo no llego a READY:\n${output}`)), timeoutMs)
    const onData = (chunk: Buffer): void => {
      output += chunk.toString()
      if (output.includes('READY')) {
        clearTimeout(timer)
        resolve()
      }
    }
    child.stdout?.on('data', onData)
    child.stderr?.on('data', (chunk: Buffer) => { output += chunk.toString() })
    child.on('exit', code => {
      clearTimeout(timer)
      reject(new Error(`el proceso hijo termino antes de READY (codigo ${code}):\n${output}`))
    })
  })
}

if (CHILD) {
  void childMain()
} else {
  registerChatsIpc()
  const ipcHandler = (channel: string) =>
    (ipcMain as unknown as { __handlers: Map<string, (...args: unknown[]) => unknown> }).__handlers.get(channel)!

  test('proceso matado a la fuerza con turnos en curso: al arrancar, interrumpidos con su aviso, la accion a medias pendiente y la que esperaba aprobacion, no ejecutada', async () => {
    const child = spawn(process.execPath, [__filename], {
      env: { ...process.env, AMATISTA_E16_CHILD: '1', AMATISTA_E16_WORKSPACE: workspace },
      stdio: ['ignore', 'pipe', 'pipe']
    })
    const exited = new Promise<void>(resolve => child.on('exit', () => resolve()))
    try {
      await waitForReady(child, 60_000)
    } finally {
      await killLikeACrash(child, exited) // cierre abrupto: ni finally, ni will-quit, ni nada
    }

    // Lo que dejo el proceso muerto: dos ejecuciones abiertas.
    const [commandRun] = listRunsForChat(CMD_CHAT)
    const [approvalRun] = listRunsForChat(APPROVAL_CHAT)
    assert.equal(commandRun.lifecycle, 'ejecutando')
    assert.equal(commandRun.endedAt, undefined)
    assert.equal(approvalRun.lifecycle, 'ejecutando')

    // El proximo arranque.
    const recovered = recoverInterruptedRuns()
    assert.deepEqual(recovered.map(r => r.runId).sort(), [commandRun.id, approvalRun.id].sort())
    const after = (chatId: string) => listRunsForChat(chatId)[0]
    assert.equal(after(CMD_CHAT).lifecycle, 'interrumpido', 'nunca se muestra como terminado')
    assert.ok(after(CMD_CHAT).endedAt)
    assert.equal(after(APPROVAL_CHAT).lifecycle, 'interrumpido')

    const texts = (chatId: string) => loadChatMessages(chatId).filter(m => m.role === 'system').map(m => m.text)
    assert.deepEqual(texts(CMD_CHAT), [
      INTERRUPTED_RUN_NOTICE,
      `Pendiente de revisar: \`run_command\` (${LONG_COMMAND}) empezó y la app se cerró antes de saber el resultado. Puede haberse aplicado del todo, en parte o nada. No se repite sola: revisá su efecto antes de seguir.`
    ])
    assert.deepEqual(texts(APPROVAL_CHAT), [
      INTERRUPTED_RUN_NOTICE,
      `No se ejecutó \`run_command\` (${LONG_COMMAND}): esperaba tu aprobación cuando se cerró la app.`
    ])
    const kinds = listRunEvents(commandRun.id).map(ev => ev.kind)
    assert.deepEqual(kinds.slice(-2), ['action_unreconciled', 'run_interrupted'], 'queda en el registro de la ejecucion')
    assert.ok(!kinds.includes('action_finished'), 'nada se repitio ni se dio por terminado')

    assert.deepEqual(recoverInterruptedRuns(), [], 'idempotente: un segundo arranque no repite los avisos')
    assert.equal(texts(CMD_CHAT).length, 2)
  })

  test('diario de acciones: una herramienta con efectos queda registrada (sin su contenido) y una de solo lectura no', async (t) => {
    const chatId = 'chat-e16-diario'
    t.after(() => sessionRegistry.delete(chatId))
    connectPwa(chatId, [
      'TOOL_CALL: write_file(path="nota-e16.txt", content="contenido-que-no-se-registra")',
      'TOOL_CALL: read_file(path="nota-e16.txt")',
      'Listo.'
    ], 'danger-full-access')
    await runTurnForWindow(chatId, pwa)
    const [run] = listRunsForChat(chatId)
    const actions = listRunEvents(run.id).filter(ev => ev.kind.startsWith('action_'))
    assert.deepEqual(actions.map(ev => [ev.kind, ev.payload.tool ?? null, ev.payload.target ?? null, ev.payload.ok ?? null]), [
      ['action_started', 'write_file', 'nota-e16.txt', null],
      ['action_finished', null, null, true]
    ], 'solo write_file; read_file no tiene efectos')
    assert.equal(actions[0].payload.actionId, actions[1].payload.actionId)
    assert.ok(!JSON.stringify(listRunEvents(run.id)).includes('contenido-que-no-se-registra'), 'el contenido escrito no se guarda en el diario')
    assert.equal(run.lifecycle, 'terminado')
    assert.deepEqual(recoverInterruptedRuns(), [], 'una ejecucion cerrada no se toca')
  })

  test('cerrar la ventana con un turno trabajando: pregunta; "Seguir trabajando" no toca nada; "Cerrar igual" lo detiene guardando el parcial y recien despues cierra', async (t) => {
    const chatId = 'chat-e16-cierre'
    t.after(() => sessionRegistry.delete(chatId))
    class FakeWindow extends EventEmitter {
      closed = false
      prevented = 0
      isDestroyed(): boolean { return this.closed }
      close(): void {
        let defaultPrevented = false
        this.emit('close', { preventDefault: () => { defaultPrevented = true; this.prevented++ } })
        if (!defaultPrevented) this.closed = true
      }
    }
    const answers = [false, true]
    const questions: number[] = []
    const window = new FakeWindow()
    guardWindowClose(window as unknown as BrowserWindow, async (_w, count) => {
      questions.push(count)
      return answers.shift() ?? false
    })

    connectSlowApi(chatId, 'Lo que alcanzo a escribir', 30)
    const turn = runTurnForWindow(chatId, api)
    try {
      await sleep(20)
      window.close()
      await sleep(20)
      assert.equal(window.closed, false, 'con un turno trabajando no se cierra sin preguntar')
      assert.deepEqual(questions, [1])
      assert.equal(closeQuestion(1), 'Hay 1 turno trabajando. ¿Cerrar igual?')
      assert.equal(closeQuestion(3), 'Hay 3 turnos trabajando. ¿Cerrar igual?')
      assert.equal(getSession(chatId).turnInFlight, true, '"Seguir trabajando": el turno sigue')

      window.close()
      const deadline = Date.now() + 5000
      while (!window.closed && Date.now() < deadline) await sleep(20)
      assert.equal(window.closed, true, '"Cerrar igual": se cierra')
      assert.equal(getSession(chatId).turnInFlight, false, 'cuando se cierra, el turno ya termino')
      const [run] = listRunsForChat(chatId)
      assert.equal(run.lifecycle, 'cancelado')
      assert.deepEqual(loadChatMessages(chatId).map(m => m.text), ['Lo que alcanzo a escribir\n\n_[Detenido por el usuario]_'], 'el parcial quedo guardado antes de cerrar')
    } finally {
      getSession(chatId).currentTurnAbort?.abort()
      await turn.catch(() => {})
    }

    const quiet = new FakeWindow()
    guardWindowClose(quiet as unknown as BrowserWindow, async () => { throw new Error('no deberia preguntar') })
    quiet.close()
    assert.equal(quiet.closed, true, 'sin turnos trabajando, cierra sin preguntar')
  })

  /** Chat con: pedido 1, respuesta 1, pedido 2 (con un turno en curso respondiendolo). */
  function seedConversation(chatId: string): void {
    base(chatId)
    saveChatMessage({ id: `${chatId}-u1`, chatId, role: 'user', text: 'pedido 1' })
    saveChatMessage({ id: `${chatId}-a1`, chatId, role: 'assistant', text: 'respuesta 1' })
    saveChatMessage({ id: `${chatId}-u2`, chatId, role: 'user', text: 'pedido 2' })
  }

  test('editar con un turno en curso: se detiene y se espera antes de borrar, asi su parcial no reaparece despues del punto de edicion', async (t) => {
    const chatId = 'chat-e16-editar'
    t.after(() => sessionRegistry.delete(chatId))
    seedConversation(chatId)
    connectSlowApi(chatId, 'Parcial que llega tarde', 150) // el parcial se guarda 150 ms despues de cancelar
    const turn = runTurnForWindow(chatId, api)
    try {
      await sleep(20)
      await ipcHandler('chats:deleteMessagesFrom')(undefined, { chatId, fromMessageId: `${chatId}-u2` })
      await turn
      await sleep(200)
      assert.deepEqual(loadChatMessages(chatId).map(m => m.text), ['pedido 1', 'respuesta 1'], 'nada del turno cancelado despues del punto de edicion')
      const [run] = listRunsForChat(chatId)
      assert.equal(run.lifecycle, 'cancelado')
      assert.ok(listRunEvents(run.id).some(ev => ev.kind === 'run_discarded' && ev.payload.fromMessageId === `${chatId}-u2`), 'la ejecucion queda descartada')
    } finally {
      getSession(chatId).currentTurnAbort?.abort()
      await turn.catch(() => {})
    }
  })

  test('editar con un turno que no se detiene a tiempo: se borra igual y lo que ese turno intente guardar despues se ignora', async (t) => {
    const chatId = 'chat-e16-editar-lento'
    t.after(() => sessionRegistry.delete(chatId))
    seedConversation(chatId)
    connectSlowApi(chatId, 'Parcial de un turno descartado', 400)
    const { deleteMessagesFromStoppingTurn } = await import('../../src/main/ipc-chats')
    const turn = runTurnForWindow(chatId, api)
    try {
      await sleep(20)
      const result = await deleteMessagesFromStoppingTurn(chatId, `${chatId}-u2`, 50)
      assert.equal(result.turnStillRunning, true)
      await turn
      await sleep(50)
      assert.deepEqual(loadChatMessages(chatId).map(m => m.text), ['pedido 1', 'respuesta 1'], 'ni el parcial ni un aviso del turno descartado')
    } finally {
      getSession(chatId).currentTurnAbort?.abort()
      await turn.catch(() => {})
    }
    // El proximo turno vuelve a guardar normalmente.
    connectSlowApi(chatId, 'Parcial del turno siguiente', 0)
    const next = runTurnForWindow(chatId, api)
    await sleep(20)
    getSession(chatId).currentTurnAbort?.abort()
    await next
    assert.equal(loadChatMessages(chatId).at(-1)?.text, 'Parcial del turno siguiente\n\n_[Detenido por el usuario]_')
  })

  test('base: busy_timeout y synchronous fijados; al cerrarla (salida de la app) una escritura tardia falla claro en vez de reabrirla', () => {
    const database = getChatDatabase()
    assert.equal(Number((database.prepare('PRAGMA busy_timeout').get() as Record<string, unknown>).timeout), 5000)
    assert.equal(Number((database.prepare('PRAGMA synchronous').get() as Record<string, unknown>).synchronous), 2, 'FULL')
    closeChatDatabase()
    assert.throws(() => saveChatMessage({ id: 'tarde', chatId: 'chat-e16-editar', role: 'system', text: 'tarde' }), /ya se cerro/)
  })
}
