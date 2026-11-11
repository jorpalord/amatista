// E3.0 (docs/_arch/evolucion/CONTRACT_E3_PARALELISMO_AISLADO.md, hallazgo H5): con Codex, a los 120 s TOTALES el
// turno se daba por terminado con exito mientras el app-server seguia trabajando: el chat parecia libre. Ahora el
// reloj es de INACTIVIDAD (se reinicia con cada notificacion o pedido; un pedido de aprobacion esperando al humano no
// cuenta) y al vencer se corta el proceso de verdad y el turno termina fallido con el motivo. Si el proceso termina a
// mitad de turno, falla en el acto. Codigo de produccion real (runTurnForWindow, wireCodex, el registro de
// ejecuciones); solo el app-server de Codex es falso. La ventana se achica con AMATISTA_CODEX_IDLE_MS.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { runTurnForWindow } from '../../src/main/ipc-agent'
import { getSession, sessionRegistry, wireCodex } from '../../src/main/runtime-state'
import { ensureChatSession } from '../../src/main/chat-store'
import { listRunEvents, listRunsForChat } from '../../src/main/run-store'
import type { ModelProfile } from '../../src/shared/types'

process.env.AMATISTA_CODEX_IDLE_MS = '400'
const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'amatista-codex-idle-'))
after(() => fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }))
const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

/** App-server de Codex falso: `script` decide que emite despues de aceptar el turno. */
class FakeCodex extends EventEmitter {
  stopped = 0
  constructor(private readonly script: (codex: FakeCodex) => void) { super() }
  async sendTurn(): Promise<void> { setTimeout(() => this.script(this), 5) }
  respondToServerRequest(): void {}
  stop(): void { this.stopped++ }
  turnCompleted(text: string): void {
    const id = `turno-${++FakeCodex.turns}` // un id por turno: el mensaje se guarda con el
    this.emit('notification', { method: 'turn/completed', params: { turn: { id, items: [{ type: 'agentMessage', text }] } } })
  }
  static turns = 0
}

function connectCodex(chatId: string, client: FakeCodex) {
  ensureChatSession({ id: chatId, title: chatId, workspacePath: workspace, workspaceName: 'ws' })
  const session = getSession(chatId)
  session.activeChatId = chatId
  session.activeWorkspace = workspace
  session.eventLog = []
  session.activeRuntime = 'codex'
  session.provider = { id: 'codex', name: 'Codex', type: 'openai-codex', authMode: 'subscription', enabled: true, models: [] }
  session.model = { id: 'codex-m', providerId: 'codex', displayName: 'Codex', model: 'gpt-codex', runtime: 'codex', enabled: true, capabilities: { tools: true, reasoning: true, vision: false, web: false } } as ModelProfile
  session.codexClient = client as unknown as typeof session.codexClient
  session.activeThreadId = '00000000-0000-0000-0000-000000000030'
  wireCodex(chatId, client as unknown as Parameters<typeof wireCodex>[1])
  return session
}
const turn = (chatId: string) => runTurnForWindow(chatId, { text: 'hacelo', providerId: 'codex', modelId: 'codex-m', sandbox: 'workspace-write' })
const lastRun = (chatId: string) => listRunsForChat(chatId).at(-1)!

test('Codex en silencio: al vencer la ventana se corta el proceso y el turno falla con el motivo (no "termina bien")', { timeout: 10_000 }, async (t) => {
  const chatId = 'chat-e30-codex-mudo'
  t.after(() => sessionRegistry.delete(chatId))
  const codex = new FakeCodex(() => {}) // acepta el turno y no vuelve a decir nada
  const session = connectCodex(chatId, codex)
  const started = Date.now()
  await assert.rejects(turn(chatId), /Codex no dio noticias en \d+ s: se corto su proceso/)
  assert.ok(Date.now() - started < 3000, 'no espero los 120 s de antes')
  assert.equal(codex.stopped, 1, 'el proceso se corto de verdad')
  assert.equal(session.activeThreadId, null, 'el hilo murio con el proceso: el proximo turno pide reconectar')
  assert.equal(session.turnInFlight, false)
  const run = lastRun(chatId)
  assert.equal(run.lifecycle, 'fallido')
  assert.ok(listRunEvents(run.id).some(event => event.kind === 'error' && /no dio noticias/.test(String(event.payload.message))), 'el motivo queda en el registro')
  assert.equal(run.error?.kind, 'timeout', 'E4.2: clasificado como corte por tiempo')
})

test('Codex trabajando mas que la ventana, con noticias seguidas: no se corta y termina bien', { timeout: 10_000 }, async (t) => {
  const chatId = 'chat-e30-codex-activo'
  t.after(() => sessionRegistry.delete(chatId))
  const codex = new FakeCodex(async fake => {
    for (let i = 0; i < 8; i++) { // 8 x 150 ms = 1,2 s: tres veces la ventana, sin silencios largos
      fake.emit('notification', { method: 'item/agentMessage/delta', params: { delta: `paso ${i} ` } })
      await sleep(150)
    }
    fake.turnCompleted('Terminado.')
  })
  connectCodex(chatId, codex)
  const result = await turn(chatId)
  assert.equal(result.success, true)
  assert.equal(codex.stopped, 0)
  assert.equal(lastRun(chatId).lifecycle, 'terminado')
})

test('Codex esperando una aprobacion del humano: la espera no cuenta como silencio', { timeout: 10_000 }, async (t) => {
  const chatId = 'chat-e30-codex-aprobacion'
  t.after(() => sessionRegistry.delete(chatId))
  const codex = new FakeCodex(async fake => {
    fake.emit('serverRequest', { id: 7, method: 'item/commandExecution/requestApproval', params: { command: 'npm test' } })
    await sleep(1200) // el humano tarda tres veces la ventana en responder
    getSession(chatId).pendingServerRequests.delete('7') // lo que hace agent:reply al responder
    fake.turnCompleted('Listo con la aprobacion.')
  })
  connectCodex(chatId, codex)
  const result = await turn(chatId)
  assert.equal(result.success, true)
  assert.equal(codex.stopped, 0, 'no se corto mientras esperaba al humano')
})

test('el proceso de Codex termina a mitad del turno: falla en el acto, sin esperar la ventana', { timeout: 10_000 }, async (t) => {
  const chatId = 'chat-e30-codex-murio'
  t.after(() => sessionRegistry.delete(chatId))
  process.env.AMATISTA_CODEX_IDLE_MS = '5000'
  t.after(() => { process.env.AMATISTA_CODEX_IDLE_MS = '400' })
  const codex = new FakeCodex(fake => { fake.emit('exit', { code: 3, signal: null }) })
  connectCodex(chatId, codex)
  const started = Date.now()
  await assert.rejects(turn(chatId), /El proceso de Codex termino a mitad del turno \(codigo 3\)/)
  assert.ok(Date.now() - started < 2500, 'no espero la ventana de inactividad')
  assert.equal(lastRun(chatId).lifecycle, 'fallido')
  assert.equal(lastRun(chatId).error?.kind, 'unknown', 'E4.2: un proceso muerto no se disfraza de otro tipo')
})
