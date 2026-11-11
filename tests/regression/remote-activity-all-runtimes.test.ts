// E1.3 (docs/_arch/evolucion/CONTRACT_E1_EJECUCION_CONFIABLE.md §2.3; CONTRACT_E5_ASISTENTE_REMOTO.md hallazgo R4): la
// actividad que ve el telefono ("este chat esta trabajando") dependia de `turn/started`, que solo emitia Codex. Un
// turno de un runtime API (o CLI, o DeepSeek PWA) nunca aparecia como activo, y un turno que terminaba con error
// tampoco emitia `turn/completed`. Esta prueba usa SOLO modulos que ya existian, a proposito: compila y corre igual
// contra el codigo anterior (donde falla) y contra el nuevo.
//
// runTurnForWindow() real con un runtime API falso en el borde; grabacion remota real (fanOutToRemote) encendida.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { runTurnForWindow } from '../../src/main/ipc-agent'
import { getSession, sessionRegistry } from '../../src/main/runtime-state'
import { activitySnapshot, startRemoteRecording, stopRemoteRecording } from '../../src/main/remote-observers'
import type { ModelProfile, ProviderProfile } from '../../src/shared/types'

const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'amatista-remote-activity-'))
after(() => fs.rmSync(workspace, { recursive: true, force: true }))

const provider: ProviderProfile = { id: 'api', name: 'API (prueba)', type: 'anthropic', authMode: 'api-key', enabled: true, models: [] }
const model: ModelProfile = { id: 'api-m', providerId: 'api', displayName: 'Modelo API', model: 'modelo-api', runtime: 'anthropic-api', enabled: true, capabilities: { tools: true, reasoning: false, vision: false, web: false } }

function connectApi(chatId: string, send: () => Promise<{ text: string }>) {
  const session = getSession(chatId)
  session.activeRuntime = 'anthropic-api'
  session.activeChatId = chatId
  session.activeWorkspace = workspace
  session.provider = provider
  session.model = model
  session.apiRuntime = { send } as unknown as typeof session.apiRuntime
  session.eventLog = []
  return session
}

test('un turno de un runtime API aparece como actividad mientras corre y desaparece al terminar', async (t) => {
  const chatId = 'chat-actividad-ok'
  t.after(() => { sessionRegistry.delete(chatId); stopRemoteRecording() })
  startRemoteRecording([])
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  connectApi(chatId, async () => { await gate; return { text: 'listo' } })

  const turn = runTurnForWindow(chatId, { text: 'hola', providerId: 'api', modelId: 'api-m', sandbox: 'danger-full-access' })
  try {
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.ok(activitySnapshot()[chatId], 'mientras corre, el telefono ve el chat trabajando')
  } finally {
    release() // siempre: si no, el respaldo de tiempo del turno (15 min) mantiene vivo el proceso de la prueba
  }
  await turn
  assert.equal(activitySnapshot()[chatId], undefined, 'al terminar, deja de figurar')
})

test('un turno que termina con error tambien deja de figurar como actividad', async (t) => {
  const chatId = 'chat-actividad-error'
  t.after(() => { sessionRegistry.delete(chatId); stopRemoteRecording() })
  startRemoteRecording([])
  connectApi(chatId, async () => { throw new Error('el proveedor devolvio 500') })

  await assert.rejects(runTurnForWindow(chatId, { text: 'hola', providerId: 'api', modelId: 'api-m', sandbox: 'danger-full-access' }), /500/)
  assert.equal(activitySnapshot()[chatId], undefined, 'no queda "trabajando" para siempre')
})
