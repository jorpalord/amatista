// Voz, VZ2 (docs/_experiments/cubic-interface/VZ2.md): modo conversacion.
// Protege:
// (1) la deteccion de frases: el ruido de fondo no arranca nada, un golpe corto tampoco, la frase termina con el
//     silencio y tiene tope; mientras se lee, el eco no interrumpe y una voz por encima del eco si;
// (2) los comandos de voz: solo la frase entera es un comando ("para manana..." no lo es) y ninguno aprueba;
// (3) el eco: lo que repite la lectura no se usa;
// (4) el envio automatico: nunca con una aprobacion pendiente, un borrador escrito o adjuntos;
// (5) el resumen hablado: al modelo barato le llega solo la prosa (nunca el codigo), el chat de Q no sale a otro
//     modelo, sin modelo elegido no se usa otra conexion, y el consumo queda registrado aparte (`voice-summary`);
// (6) el extracto local cuando no hay resumen.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import {
  autoSendDecision,
  DEFAULT_DETECTOR_OPTIONS,
  EXTRACT_LEAD,
  isLikelyEcho,
  needsSpokenSummary,
  parseVoiceCommand,
  speechExtract,
  spokenSummary,
  SUMMARY_LEAD,
  SUMMARY_TAIL,
  summaryRequestText,
  UtteranceDetector,
  type DetectorEvent,
  type VoiceSummaryResult
} from '../../src/shared/voice-conversation'
import { CODE_NOTICE, TRUNCATED_NOTICE } from '../../src/shared/voice'
import { summarizeForSpeech } from '../../src/main/voice-summary'
import { registerVoiceIpc } from '../../src/main/ipc-voice'
import { setMainWindow, setSettings } from '../../src/main/runtime-state'
import { ipcMain, type BrowserWindow } from 'electron'
import { ensureChatSession, getChatSummaryState, saveChatMessage } from '../../src/main/chat-store'
import { maybeCompactChatInBackground } from '../../src/main/compaction-engine'
import { beginRun, endRun, listRunEvents } from '../../src/main/run-store'
import { Q_CHAT_ID } from '../../src/shared/q-assistant'
import type { AppSettings, EngineIdentity, ModelProfile, ProviderProfile } from '../../src/shared/types'

const FRAME_MS = 40

/** Pasa una serie de niveles por el detector y devuelve los eventos con el indice del tramo. */
function feed(detector: UtteranceDetector, levels: number[], readingMsAt: (index: number) => number | null = () => null): Array<{ index: number; event: NonNullable<DetectorEvent> }> {
  const events: Array<{ index: number; event: NonNullable<DetectorEvent> }> = []
  levels.forEach((level, index) => {
    const event = detector.push(level, FRAME_MS, readingMsAt(index))
    if (event) events.push({ index, event })
  })
  return events
}

const repeat = (level: number, count: number): number[] => Array.from({ length: count }, () => level)

test('deteccion: el ruido de fondo no arranca nada y el umbral se adapta a ese ruido', () => {
  const detector = new UtteranceDetector()
  assert.deepEqual(feed(detector, repeat(0.006, 300)), [])
  assert.ok(Math.abs(detector.noiseFloor - 0.006) < 0.001, `piso aprendido: ${detector.noiseFloor}`)
  // Con mas ruido (un ventilador), el umbral sube con el: 0,012 sostenido no es voz.
  const noisy = new UtteranceDetector()
  assert.deepEqual(feed(noisy, repeat(0.011, 300)), [])
  assert.ok(noisy.threshold(false) > 0.03)
})

test('deteccion: una frase arranca con voz sostenida, termina con el silencio y un golpe corto no cuenta', () => {
  const detector = new UtteranceDetector()
  const levels = [...repeat(0.004, 50), ...repeat(0.08, 25), ...repeat(0.004, 30)]
  const events = feed(detector, levels)
  assert.equal(events.length, 2)
  // 150 ms con tramos de 40 ms: al cuarto tramo de voz.
  assert.deepEqual(events[0], { index: 53, event: { type: 'start', duringReading: false } })
  const end = events[1]
  assert.equal(end.event.type, 'end')
  if (end.event.type !== 'end') return
  assert.equal(end.event.reason, 'silence')
  // 900 ms de silencio: el tramo 23 despues de la voz.
  assert.equal(end.index, 50 + 25 + 22)
  assert.equal(end.event.voicedMs, 25 * FRAME_MS)
  // Un golpe de 2 tramos no arranca una frase.
  assert.deepEqual(feed(new UtteranceDetector(), [...repeat(0.004, 50), 0.2, 0.2, ...repeat(0.004, 40)]), [])
})

test('deteccion: las pausas cortas entre palabras no cortan la frase; el tope corta una frase eterna', () => {
  const detector = new UtteranceDetector()
  const words = [...repeat(0.004, 50), ...repeat(0.07, 10), ...repeat(0.004, 10), ...repeat(0.07, 10), ...repeat(0.004, 30)]
  const events = feed(detector, words)
  assert.deepEqual(events.map(item => item.event.type), ['start', 'end'], 'una pausa de 400 ms queda dentro de la frase')
  const endless = feed(new UtteranceDetector(), [...repeat(0.004, 20), ...repeat(0.07, Math.ceil(DEFAULT_DETECTOR_OPTIONS.maxUtteranceMs / FRAME_MS) + 10)])
  assert.deepEqual(endless.map(item => item.event.type), ['start', 'end', 'start'], 'cortada por el tope, si se sigue hablando empieza otra')
  const cut = endless[1].event
  if (cut.type === 'end') {
    assert.equal(cut.reason, 'max')
    assert.ok(cut.utteranceMs >= DEFAULT_DETECTOR_OPTIONS.maxUtteranceMs && cut.utteranceMs < DEFAULT_DETECTOR_OPTIONS.maxUtteranceMs + FRAME_MS)
  }
})

test('interrupcion: mientras se lee, el eco no interrumpe; una voz por encima del eco si, y se marca como durante la lectura', () => {
  const detector = new UtteranceDetector()
  // La lectura empieza en el tramo 20: el eco (0,05 con picos de 0,06) suena todo el tiempo.
  const echo = (index: number): number => (index % 5 === 0 ? 0.06 : 0.05)
  const levels = [...repeat(0.004, 20), ...Array.from({ length: 120 }, (_v, i) => echo(i + 20))]
  const readingMsAt = (index: number): number | null => (index < 20 ? null : (index - 20) * FRAME_MS)
  assert.deepEqual(feed(detector, levels, readingMsAt), [], 'el eco solo no interrumpe')
  assert.ok(detector.echoPeak >= 0.055 && detector.echoPeak <= 0.06, `pico de eco aprendido: ${detector.echoPeak}`)
  // La voz del usuario, por encima del eco: 300 ms la confirman.
  const barge = feed(detector, repeat(0.2, 10), index => (140 + index - 20) * FRAME_MS)
  assert.deepEqual(barge.map(item => item.event), [{ type: 'start', duringReading: true }])
  assert.equal(barge[0].index, 7, '300 ms: el octavo tramo')
})

test('deteccion: el arranque tolera el hueco corto entre silabas (no uno largo); tambien al interrumpir una lectura', () => {
  const syllables = [...repeat(0.004, 30), 0.08, 0.08, 0.004, 0.08, 0.08, ...repeat(0.004, 30)]
  const events = feed(new UtteranceDetector(), syllables)
  assert.deepEqual(events[0], { index: 34, event: { type: 'start', duringReading: false } }, '4 tramos de voz con un hueco de 40 ms')
  const apart = [...repeat(0.004, 30), 0.08, 0.08, 0.004, 0.004, 0.004, 0.08, 0.08, ...repeat(0.004, 30)]
  assert.deepEqual(feed(new UtteranceDetector(), apart), [], 'un hueco de 120 ms separa dos golpes: ninguno llega a 150 ms')
  // Mientras se lee (pasado el margen), una voz con huecos cortos igual interrumpe.
  const reading = new UtteranceDetector()
  const voice = [0.2, 0.2, 0.2, 0.01, 0.2, 0.2, 0.2, 0.01, 0.2, 0.2, 0.2]
  const barge = feed(reading, [...repeat(0.004, 30), ...voice], index => 1000 + index * FRAME_MS)
  assert.deepEqual(barge.map(item => item.event), [{ type: 'start', duringReading: true }])
})

test('interrupcion: al empezar a leer hay un margen para aprender el eco (un pico al principio no corta la lectura)', () => {
  const detector = new UtteranceDetector()
  const events = feed(detector, [...repeat(0.004, 10), ...repeat(0.09, 15), ...repeat(0.05, 40)], index => (index < 10 ? null : (index - 10) * FRAME_MS))
  assert.deepEqual(events, [], 'el pico de los primeros 600 ms es eco aprendido, no una interrupcion')
  assert.ok(detector.echoPeak > 0.05, `el pico aprendido decae despacio: ${detector.echoPeak}`)
  // Sin el margen, el mismo pico al principio de la lectura si la habria cortado.
  const noGrace = new UtteranceDetector({ readingGraceMs: 0 })
  const cut = feed(noGrace, [...repeat(0.004, 10), ...repeat(0.09, 15), ...repeat(0.05, 40)], index => (index < 10 ? null : (index - 10) * FRAME_MS))
  assert.deepEqual(cut.map(item => item.event), [{ type: 'start', duringReading: true }])
})

test('comandos: solo la frase entera es un comando; con el nombre adelante o un por favor tambien', () => {
  for (const text of ['detener', '¡Pará!', 'Detené.', 'Q, detener.', 'oye Q, para', 'Detener, por favor.', 'basta', 'Cancelá el turno.']) {
    assert.equal(parseVoiceCommand(text), 'stop', text)
  }
  for (const text of ['cancelar', 'Esperá.', 'No lo mandes.', 'Cancelalo']) assert.equal(parseVoiceCommand(text), 'cancel', text)
  for (const text of ['Salir.', 'Amatista, salir', 'Terminar la conversación.']) assert.equal(parseVoiceCommand(text), 'exit', text)
  for (const text of ['para mañana necesito el informe', 'detener el servidor de pruebas', 'cancelar la reunión del jueves', 'sí', 'aprobar', 'dale, aceptá', '', '...']) {
    assert.equal(parseVoiceCommand(text), null, text)
  }
})

test('eco: lo que repite la lectura no se usa; una frase nueva si', () => {
  const spoken = 'Listo, ya revisé el archivo. Te dejé código en pantalla. La función principal valida la entrada.'
  assert.equal(isLikelyEcho('Te dejé código en pantalla.', spoken), true)
  assert.equal(isLikelyEcho('la función principal valida', spoken), true)
  assert.equal(isLikelyEcho('Explicame por qué falla el test de integración', spoken), false)
  assert.equal(isLikelyEcho('detené todo ahora mismo', spoken), false)
  assert.equal(isLikelyEcho('hola', ''), false)
})

test('envio automatico: solo con el composer vacio, sin adjuntos y sin una aprobacion pendiente', () => {
  assert.equal(autoSendDecision({ draftBefore: '', attachments: 0, approvalPending: false }), 'countdown')
  assert.equal(autoSendDecision({ draftBefore: '  ', attachments: 0, approvalPending: false }), 'countdown')
  assert.equal(autoSendDecision({ draftBefore: 'algo que escribí', attachments: 0, approvalPending: false }), 'hold-draft')
  assert.equal(autoSendDecision({ draftBefore: '', attachments: 1, approvalPending: false }), 'hold-draft')
  assert.equal(autoSendDecision({ draftBefore: '', attachments: 0, approvalPending: true }), 'hold-approval')
  assert.equal(autoSendDecision({ draftBefore: 'x', attachments: 2, approvalPending: true }), 'hold-approval', 'la aprobacion manda')
})

const LONG_PROSE = Array.from({ length: 14 }, (_v, i) => `La parte ${i + 1} explica un paso del procedimiento con bastante detalle para que se entienda bien.`).join(' ')
const LONG_ANSWER = `## Instalación\n\n${LONG_PROSE}\n\n\`\`\`python\n# no es un titulo\nSECRETO = "clave-que-no-sale"\n\`\`\`\n\n## Uso\n\nDespués se usa así, con [la guía](https://ejemplo.test/guia).\n\n| a | b |\n|---|---|\n| 1 | 2 |\n`

test('resumen: que es largo se mide por la prosa; al modelo le llega solo la prosa, nunca el codigo', () => {
  assert.equal(needsSpokenSummary('Listo, hecho.'), false)
  assert.equal(needsSpokenSummary(LONG_ANSWER), true)
  assert.equal(needsSpokenSummary(`Hecho.\n\n\`\`\`ts\n${'const x = 1\n'.repeat(400)}\`\`\``), false, 'el codigo no cuenta como largo')
  const request = summaryRequestText(LONG_ANSWER)
  assert.ok(request.includes('La parte 1 explica'))
  assert.ok(request.includes(CODE_NOTICE))
  for (const leak of ['SECRETO', 'clave-que-no-sale', 'no es un titulo', 'https://', '| a |']) assert.ok(!request.includes(leak), leak)
})

test('resumen: el del modelo se limpia, se marca como resumen y tiene tope', () => {
  assert.equal(spokenSummary('Resumen: **Instala** y después configura.'), `${SUMMARY_LEAD} Instala y después configura. ${SUMMARY_TAIL}`)
  assert.equal(spokenSummary(''), null)
  assert.equal(spokenSummary('   \n '), null)
  const long = spokenSummary('Una frase larga del resumen. '.repeat(60)) ?? ''
  assert.ok(long.startsWith(SUMMARY_LEAD) && long.endsWith(SUMMARY_TAIL))
  assert.ok(long.length <= 600 + SUMMARY_LEAD.length + SUMMARY_TAIL.length + 2, `largo: ${long.length}`)
  assert.ok(!long.includes(TRUNCATED_NOTICE))
})

test('extracto local: el principio y los titulos (nunca los de adentro del codigo), sin salir de la PC', () => {
  const extract = speechExtract(LONG_ANSWER)
  assert.ok(extract.startsWith(EXTRACT_LEAD))
  assert.ok(extract.includes('La parte 1 explica un paso'))
  assert.ok(extract.includes('Tiene estas partes: Instalación y Uso.'))
  assert.ok(extract.endsWith(SUMMARY_TAIL))
  for (const leak of ['SECRETO', 'no es un titulo', 'https://']) assert.ok(!extract.includes(leak), leak)
  assert.ok(extract.length < 600)
})

// ---------------------------------------------------------------------------------------------------------------
// main: el resumen con el modelo barato

const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'amatista-vz2-'))
after(() => fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }))

type Reply = { status?: number; body: unknown }

async function fakeProvider(reply: Reply): Promise<{ endpoint: string; bodies: string[]; close: () => Promise<void> }> {
  const bodies: string[] = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', chunk => { body += chunk })
    req.on('end', () => {
      bodies.push(body)
      res.writeHead(reply.status ?? 200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(reply.body))
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  return { endpoint: `http://127.0.0.1:${port}`, bodies, close: () => new Promise<void>(resolve => server.close(() => resolve())) }
}

function cheapSettings(endpoint: string): { compactionProviderId: string; compactionModelId: string; providers: ProviderProfile[] } {
  const model: ModelProfile = { id: 'barato-m', providerId: 'barato', displayName: 'barato', model: 'modelo-barato', runtime: 'openai-chat', enabled: true, capabilities: { tools: true, reasoning: false, vision: false, web: false } }
  const provider: ProviderProfile = { id: 'barato', name: 'Modelo barato', type: 'openai-compatible', authMode: 'api-key', endpoint, apiKey: 'k', enabled: true, models: [model] }
  return { compactionProviderId: 'barato', compactionModelId: 'barato-m', providers: [provider] }
}

const engine: EngineIdentity = { providerId: 'principal', providerType: 'openai-compatible', modelId: 'm', modelString: 'modelo-principal', runtime: 'api', sandbox: 'workspace-write', planMode: { active: false, enforced: false } }

function chatWithRun(chatId: string): string {
  ensureChatSession({ id: chatId, title: chatId, workspacePath: workspace, workspaceName: 'ws' })
  const run = beginRun(chatId, engine, null)
  endRun(run, 'terminado')
  return run.runId
}

test('resumen en main: el modelo barato recibe solo la prosa; el consumo queda aparte en la ejecucion del chat', async (t) => {
  const fake = await fakeProvider({ body: { choices: [{ message: { content: 'Instala en dos pasos y después lo usás con la guía.' } }], usage: { prompt_tokens: 410, completion_tokens: 22 } } })
  t.after(() => fake.close())
  const runId = chatWithRun('chat-vz2-resumen')
  const result = await summarizeForSpeech({ chatId: 'chat-vz2-resumen', markdown: LONG_ANSWER, settings: cheapSettings(fake.endpoint) })
  assert.deepEqual(result, { ok: true, summary: 'Instala en dos pasos y después lo usás con la guía.', providerName: 'Modelo barato' })
  assert.equal(fake.bodies.length, 1)
  const sent = fake.bodies[0]
  assert.ok(sent.includes('La parte 1 explica'))
  for (const leak of ['SECRETO', 'clave-que-no-sale', 'https://ejemplo.test']) assert.ok(!sent.includes(leak), `no sale: ${leak}`)
  const aux = listRunEvents(runId).filter(event => event.kind === 'aux_usage').map(event => event.payload)
  assert.equal(aux.length, 1)
  assert.deepEqual([aux[0].purpose, aux[0].providerId, aux[0].modelId, aux[0].runtime, aux[0].responses], ['voice-summary', 'barato', 'barato-m', 'openai-chat', 1])
  assert.deepEqual([aux[0].usage.inputTokens, aux[0].usage.outputTokens, aux[0].usage.totalTokens], [410, 22, 432])
  assert.deepEqual(aux[0].usage.sources, ['voice-summary:openai-chat:usage'])
})

test('resumen en main: el chat de Q no sale a otro modelo, y sin modelo elegido no se usa otra conexion', async (t) => {
  const fake = await fakeProvider({ body: { choices: [{ message: { content: 'no deberia llamarse' } }] } })
  t.after(() => fake.close())
  const q = await summarizeForSpeech({ chatId: Q_CHAT_ID, markdown: LONG_ANSWER, settings: cheapSettings(fake.endpoint) })
  assert.equal(q.ok, false)
  if (!q.ok) assert.equal(q.code, 'private')
  const settings = cheapSettings(fake.endpoint)
  const none = await summarizeForSpeech({ chatId: 'chat-vz2-sin-modelo', markdown: LONG_ANSWER, settings: { ...settings, compactionProviderId: undefined as unknown as string } })
  assert.equal(none.ok, false)
  if (!none.ok) assert.equal(none.code, 'no-model', 'aunque haya otra conexion con API key, no se elige sola')
  const disabled = await summarizeForSpeech({ chatId: 'chat-vz2-apagado', markdown: LONG_ANSWER, settings: { ...settings, providers: settings.providers.map(p => ({ ...p, enabled: false })) } })
  assert.equal(disabled.ok, false)
  assert.equal(fake.bodies.length, 0, 'ningun pedido salio')
})

test('hallazgo sobre Q1: la compactacion del chat de Q usa solo la conexion de Q, nunca el modelo barato ni otra', async (t) => {
  const compactionReply = { body: { choices: [{ message: { content: JSON.stringify({ summary: 'Resumen de Q.', topics: {} }) } }], usage: { prompt_tokens: 10, completion_tokens: 2 } } }
  const cheap = await fakeProvider(compactionReply)
  const own = await fakeProvider(compactionReply)
  t.after(async () => { await cheap.close(); await own.close() })
  ensureChatSession({ id: Q_CHAT_ID, title: 'Q', workspacePath: workspace, workspaceName: 'q' })
  const seed = (prefix: string): void => {
    for (let i = 0; i < 3; i++) saveChatMessage({ id: `${prefix}_${i}`, chatId: Q_CHAT_ID, role: i % 2 === 0 ? 'user' : 'assistant', text: `${'mi cumpleaños y otras cosas personales '.repeat(400)} ${i}` })
  }
  seed('msg_vz2_q_a')
  const settings = cheapSettings(cheap.endpoint)
  const qModel: ModelProfile = { id: 'q-m', providerId: 'de-q', displayName: 'Q', model: 'modelo-de-q', runtime: 'openai-chat', enabled: true, capabilities: { tools: true, reasoning: false, vision: false, web: false } }
  const qProvider: ProviderProfile = { id: 'de-q', name: 'Conexion de Q', type: 'openai-compatible', authMode: 'api-key', endpoint: own.endpoint, apiKey: 'k', enabled: true, models: [qModel] }
  await maybeCompactChatInBackground({ chatId: Q_CHAT_ID, settings, fallbackProvider: qProvider, fallbackModel: qModel })
  assert.equal(cheap.bodies.length, 0, 'el modelo barato no recibio el chat de Q')
  assert.equal(own.bodies.length, 1, 'lo compacto la conexion de Q')
  assert.equal(getChatSummaryState(Q_CHAT_ID)?.summary, 'Resumen de Q.')
  // Q por suscripcion (sin API): no se compacta, aunque haya un modelo barato elegido.
  seed('msg_vz2_q_b')
  const subscription: ProviderProfile = { ...qProvider, authMode: 'subscription', apiKey: undefined }
  await maybeCompactChatInBackground({ chatId: Q_CHAT_ID, settings, fallbackProvider: subscription, fallbackModel: { ...qModel, runtime: 'claude-cli' } as ModelProfile })
  assert.equal(cheap.bodies.length, 0)
  assert.equal(own.bodies.length, 1)
  // Un chat del taller sigue usando el modelo barato elegido.
  ensureChatSession({ id: 'chat-vz2-taller', title: 'taller', workspacePath: workspace, workspaceName: 'ws' })
  for (let i = 0; i < 3; i++) saveChatMessage({ id: `msg_vz2_t_${i}`, chatId: 'chat-vz2-taller', role: i % 2 === 0 ? 'user' : 'assistant', text: `${'contexto largo '.repeat(700)} ${i}` })
  await maybeCompactChatInBackground({ chatId: 'chat-vz2-taller', settings, fallbackProvider: qProvider, fallbackModel: qModel })
  assert.equal(cheap.bodies.length, 1, 'el taller compacta con el modelo barato, como antes')
})

registerVoiceIpc()
const mainContents = { isDestroyed: () => false, send: () => undefined }
setMainWindow({ isDestroyed: () => false, webContents: mainContents } as unknown as BrowserWindow)
const handlers = (ipcMain as unknown as { __handlers: Map<string, (...args: unknown[]) => unknown> }).__handlers
const invoke = <T>(channel: string, sender: unknown, ...args: unknown[]): Promise<T> =>
  Promise.resolve().then(() => handlers.get(channel)!({ sender }, ...args) as T)

test('canal voice:summarize: solo la ventana principal; main recorta la prosa aunque le manden el Markdown entero', async (t) => {
  const fake = await fakeProvider({ body: { choices: [{ message: { content: 'Resumen del canal.' } }] } })
  t.after(() => fake.close())
  setSettings({ ...cheapSettings(fake.endpoint), projectRoots: [] } as AppSettings)
  await assert.rejects(invoke('voice:summarize', { isDestroyed: () => false }, { chatId: 'chat-vz2-canal', markdown: LONG_ANSWER }), /solo para la ventana principal/)
  assert.equal(fake.bodies.length, 0)
  const ok = await invoke<VoiceSummaryResult>('voice:summarize', mainContents, { chatId: 'chat-vz2-canal', markdown: LONG_ANSWER })
  assert.deepEqual(ok, { ok: true, summary: 'Resumen del canal.', providerName: 'Modelo barato' })
  assert.equal(fake.bodies.length, 1)
  for (const leak of ['SECRETO', 'clave-que-no-sale', 'https://ejemplo.test']) assert.ok(!fake.bodies[0].includes(leak), leak)
  const empty = await invoke<VoiceSummaryResult>('voice:summarize', mainContents, { chatId: '', markdown: LONG_ANSWER })
  assert.equal(empty.ok, false)
  const q = await invoke<VoiceSummaryResult>('voice:summarize', mainContents, { chatId: Q_CHAT_ID, markdown: LONG_ANSWER })
  assert.equal(q.ok, false)
  assert.equal(fake.bodies.length, 1, 'ni el pedido vacio ni el de Q salieron')
})

test('resumen en main: si el modelo falla, el error se explica y lo consumido queda marcado como fallido', async (t) => {
  const fake = await fakeProvider({ status: 500, body: { error: { message: 'caido' } } })
  t.after(() => fake.close())
  const runId = chatWithRun('chat-vz2-falla')
  const result = await summarizeForSpeech({ chatId: 'chat-vz2-falla', markdown: LONG_ANSWER, settings: cheapSettings(fake.endpoint) })
  assert.equal(result.ok, false)
  if (!result.ok) {
    assert.equal(result.code, 'failed')
    assert.match(result.error, /^El resumen falló: /)
  }
  const aux = listRunEvents(runId).filter(event => event.kind === 'aux_usage').map(event => event.payload)
  assert.equal(aux.length, 1)
  assert.equal(aux[0].failed, true)
  assert.equal(aux[0].purpose, 'voice-summary')
})
