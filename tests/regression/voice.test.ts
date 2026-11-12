// Voz, VZ1 (docs/_experiments/cubic-interface/VZ1.md): dictado local y lectura en voz alta.
// Protege:
// (1) lo que se lee: sin codigo, diffs ni tablas (y lo omitido nunca llega a la voz), con tope;
// (2) el audio: WAV PCM 16 kHz mono en memoria, ida y vuelta exacta, y main rechaza cualquier otra cosa;
// (3) el motor: el WAV le llega por stdin intacto, la salida se limpia, abortar mata el proceso;
// (4) la instalacion: tamano y SHA-256 fijados, un archivo distinto se descarta y nada queda a medias;
// (5) ElevenLabs: la key sale de lo guardado en main (nunca del pedido) y los errores se explican sin repetir el texto;
// (6) los canales: solo la ventana principal, un dictado a la vez (la final corta a la parcial);
// (7) el permiso de medios: solo audio y solo la ventana principal;
// (8) la key de ElevenLabs se guarda cifrada y las preferencias de voz sobreviven al reinicio.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { ipcMain, safeStorage, session, type BrowserWindow } from 'electron'
import {
  cleanTranscript,
  CODE_NOTICE,
  encodeWav,
  insertDictation,
  isAudioOnlyMediaRequest,
  isDictationShortcut,
  parseWav,
  resampleTo16k,
  rms,
  speakableText,
  splitForSpeech,
  TABLE_NOTICE,
  TRUNCATED_NOTICE
} from '../../src/shared/voice'
import {
  downloadVerified,
  installWhisper,
  transcribeWav,
  TranscribeError,
  whisperCommand,
  whisperInstallState,
  type VoiceDownload
} from '../../src/main/voice-whisper'
import { elevenlabsBaseUrl, listElevenLabsVoices, synthesizeElevenLabs } from '../../src/main/voice-elevenlabs'
import { installMediaPermissionGuard, registerVoiceIpc } from '../../src/main/ipc-voice'
import { setMainWindow, setSettings } from '../../src/main/runtime-state'
import { loadSettings, saveSettings } from '../../src/main/settings-store'
import { getAppDataSubdir } from '../../src/main/app-paths'
import type { AppSettings, VoiceTranscribeResult } from '../../src/shared/types'

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'amatista-voice-'))
after(() => fs.rmSync(temp, { recursive: true, force: true }))

const sha256 = (data: Buffer | Uint8Array): string => createHash('sha256').update(data).digest('hex')

/** Un tono de 440 Hz (voz falsa) a la frecuencia dada. */
function tone(ms: number, rate: number, amplitude = 0.3): Float32Array {
  const out = new Float32Array(Math.round((ms / 1000) * rate))
  for (let i = 0; i < out.length; i++) out[i] = amplitude * Math.sin((2 * Math.PI * 440 * i) / rate)
  return out
}

// ---- motor falso: mismo contrato que whisper-cli (WAV por stdin, texto por stdout) ----
const fakeEngine = path.join(temp, 'fake-whisper.cjs')
fs.writeFileSync(fakeEngine, `
const { createHash } = require('node:crypto')
const chunks = []
process.stdin.on('data', c => chunks.push(c))
process.stdin.on('end', () => {
  const wav = Buffer.concat(chunks)
  const delay = Number(process.env.FAKE_WHISPER_DELAY_MS || 0)
  setTimeout(() => {
    if (process.env.FAKE_WHISPER_MODE === 'fail') { process.stderr.write('linea 1\\nerror: modelo roto\\n'); process.exit(3) }
    const hash = createHash('sha256').update(wav).digest('hex')
    process.stdout.write('\\n [BLANK_AUDIO]\\n hola desde el motor\\n sha=' + hash + ' args=' + process.argv.slice(2).join(' ') + '\\n')
  }, delay)
})
`)

// ---------------------------------------------------------------------------------------------------------------
test('lectura: el codigo, los diffs y las tablas no se leen (se avisa una vez) y el texto queda sin Markdown', () => {
  const markdown = [
    '## Resumen',
    'Cambié **el redondeo** y la función `total` (ver [el PR](https://example.com/pr/1)) 🎉',
    '',
    '```ts',
    'const API_KEY = "sk-secreto-123"',
    '```',
    '',
    '- primer paso',
    '- segundo paso',
    '',
    '```diff',
    '- viejo',
    '+ nuevo',
    '```',
    '',
    '| col | valor |',
    '|-----|-------|',
    '| a | 1 |',
    '',
    'Mirá https://example.com/doc para más.'
  ].join('\n')
  const result = speakableText(markdown)
  assert.equal(result.omittedCode, 2)
  assert.equal(result.omittedTables, 1)
  assert.equal(result.truncated, false)
  assert.equal(result.text.split(CODE_NOTICE).length - 1, 1, 'el aviso de codigo se dice una sola vez')
  assert.ok(result.text.includes(TABLE_NOTICE))
  for (const leaked of ['sk-secreto', 'API_KEY', 'viejo', 'nuevo', 'col', '```', '**', '##', '](', 'https://', '🎉', '|']) {
    assert.ok(!result.text.includes(leaked), `no se lee "${leaked}": ${result.text}`)
  }
  assert.ok(result.text.startsWith('Resumen. Cambié el redondeo y la función total (ver el PR)'), result.text)
  assert.ok(result.text.includes('primer paso. segundo paso.'), result.text)
  assert.ok(result.text.includes('Mirá un enlace para más.'), result.text)
})

test('lectura: un bloque sin cerrar (respuesta a medias) tampoco se lee; solo codigo = solo el aviso; tope con aviso', () => {
  const open = speakableText('Arranco:\n\n```python\nprint("secreto")\nx = 1')
  assert.equal(open.text, `Arranco: ${CODE_NOTICE}`)
  assert.ok(!open.text.includes('secreto'))
  assert.equal(speakableText('```\nsolo codigo\n```').text, CODE_NOTICE)
  assert.equal(speakableText('').text, '')
  const long = speakableText(Array.from({ length: 200 }, (_, i) => `Oración número ${i} de la respuesta.`).join(' '), 500)
  assert.equal(long.truncated, true)
  assert.ok(long.text.endsWith(TRUNCATED_NOTICE))
  assert.ok(long.text.length <= 500 + TRUNCATED_NOTICE.length + 1, `${long.text.length}`)
  assert.ok(/\.\s+La respuesta sigue/.test(long.text), 'corta en un final de oracion')
})

test('lectura: los tramos no pasan el tope, juntan oraciones y parten una oracion larga', () => {
  const text = 'Uno dos. Tres cuatro. ' + 'palabra '.repeat(120) + 'fin.'
  const chunks = splitForSpeech(text, 100)
  assert.ok(chunks.length > 3)
  for (const chunk of chunks) assert.ok(chunk.length <= 100, `${chunk.length}`)
  assert.equal(chunks[0], 'Uno dos. Tres cuatro.')
  assert.equal(chunks.join(' ').replace(/\s+/g, ' '), text.replace(/\s+/g, ' ').trim())
  assert.deepEqual(splitForSpeech('   '), [])
})

test('audio: WAV PCM 16 kHz mono en memoria, ida y vuelta; la reduccion a 16 kHz conserva duracion y nivel', () => {
  const at48 = tone(1000, 48000)
  const reduced = resampleTo16k(at48, 48000)
  assert.equal(reduced.length, 16000)
  assert.ok(Math.abs(rms(reduced) - rms(at48)) < 0.02, `${rms(reduced)} vs ${rms(at48)}`)
  assert.equal(resampleTo16k(tone(1000, 44100), 44100).length, 16000)
  assert.equal(resampleTo16k(new Float32Array(16), 16000).length, 16)
  assert.throws(() => resampleTo16k(new Float32Array(8), 8000))

  const wav = encodeWav(reduced)
  assert.equal(wav.length, 44 + 16000 * 2)
  const info = parseWav(wav)
  assert.deepEqual(info, { sampleRate: 16000, channels: 1, bitsPerSample: 16, dataBytes: 32000, durationMs: 1000 })
  const view = new DataView(wav.buffer)
  assert.equal(view.getInt16(44 + 2 * 4, true), Math.round(reduced[4] * 0x7fff) || Math.trunc(reduced[4] * 0x7fff))

  assert.equal(parseWav(new Uint8Array(100)), null, 'basura')
  const float = new Uint8Array(wav)
  new DataView(float.buffer).setUint16(20, 3, true) // IEEE float: no es PCM
  assert.equal(parseWav(float), null)
  assert.equal(rms(new Float32Array(0)), 0)
})

test('dictado: limpieza de la salida, insercion en el borrador y atajo', () => {
  assert.equal(cleanTranscript('\n [BLANK_AUDIO]\n Hola,\n ¿cómo va? (música)\n'), 'Hola, ¿cómo va?')
  assert.equal(cleanTranscript('Subtítulos realizados por la comunidad de Amara.org'), '')
  assert.equal(cleanTranscript('*música* Listo.'), 'Listo.')

  assert.deepEqual(insertDictation('', 0, 0, ' Hola mundo. '), { value: 'Hola mundo.', caret: 11 })
  assert.deepEqual(insertDictation('Dijo que', 8, 8, 'mañana'), { value: 'Dijo que mañana', caret: 15 })
  assert.deepEqual(insertDictation('Antes  después', 6, 6, 'medio'), { value: 'Antes medio después', caret: 11 })
  assert.deepEqual(insertDictation('Hola XXX.', 5, 8, 'mundo'), { value: 'Hola mundo.', caret: 10 }, 'reemplaza la seleccion, sin espacio antes del punto')
  assert.deepEqual(insertDictation('abc', 1, 1, '   '), { value: 'abc', caret: 1 }, 'nada dictado: nada cambia')

  const key = (patch: Partial<{ code: string; ctrlKey: boolean; shiftKey: boolean; altKey: boolean; metaKey: boolean }>) =>
    isDictationShortcut({ code: 'Space', ctrlKey: true, shiftKey: true, altKey: false, metaKey: false, ...patch })
  assert.equal(key({}), true)
  assert.equal(key({ shiftKey: false }), false)
  assert.equal(key({ altKey: true }), false)
  assert.equal(key({ code: 'KeyM' }), false)

  assert.equal(isAudioOnlyMediaRequest('media', ['audio']), true)
  assert.equal(isAudioOnlyMediaRequest('media', ['video']), false)
  assert.equal(isAudioOnlyMediaRequest('media', ['audio', 'video']), false)
  assert.equal(isAudioOnlyMediaRequest('media', []), false)
  assert.equal(isAudioOnlyMediaRequest('media', undefined), false)
  assert.equal(isAudioOnlyMediaRequest('notifications', ['audio']), false)
})

// ---------------------------------------------------------------------------------------------------------------
const fakeCommand = (extra: string[] = []) => ({
  file: process.execPath,
  args: [fakeEngine, '-l', 'es', '-np', '-nt', '-f', '-', ...extra],
  env: { ...process.env }
})

test('motor: el WAV llega por stdin intacto, la salida se limpia; un fallo explica; abortar mata el proceso', async () => {
  const wav = encodeWav(resampleTo16k(tone(700, 48000), 48000))
  const text = await transcribeWav(wav, { language: 'es', command: fakeCommand() })
  assert.equal(text, `hola desde el motor sha=${sha256(wav)} args=-l es -np -nt -f -`)

  process.env.FAKE_WHISPER_MODE = 'fail'
  try {
    await assert.rejects(transcribeWav(wav, { language: 'es', command: fakeCommand() }), (error: unknown) => {
      assert.ok(error instanceof TranscribeError)
      assert.equal(error.code, 'failed')
      assert.match(error.message, /código 3/)
      assert.match(error.message, /modelo roto/)
      return true
    })
  } finally {
    delete process.env.FAKE_WHISPER_MODE
  }

  process.env.FAKE_WHISPER_DELAY_MS = '5000'
  try {
    const controller = new AbortController()
    const started = Date.now()
    const pending = transcribeWav(wav, { language: 'es', command: fakeCommand(), signal: controller.signal })
    setTimeout(() => controller.abort(), 150)
    await assert.rejects(pending, (error: unknown) => error instanceof TranscribeError && error.code === 'cancelled')
    assert.ok(Date.now() - started < 3000, 'el proceso se mato, no termino solo')
    await assert.rejects(transcribeWav(wav, { language: 'es', command: fakeCommand(), timeoutMs: 200 }), /no respondió a tiempo/)
  } finally {
    delete process.env.FAKE_WHISPER_DELAY_MS
  }
  await assert.rejects(transcribeWav(wav, { language: 'es' }), /no está instalado/)
})

test('motor: sin instalar no hay comando; el motor de prueba solo con la variable', () => {
  const dir = path.join(temp, 'vacio')
  assert.equal(whisperCommand('small-q5_1', 'es', dir), null)
  process.env.AMATISTA_VOICE_TEST_ENGINE = fakeEngine
  try {
    const command = whisperCommand('base', 'en', dir)
    assert.equal(command?.file, process.execPath)
    assert.deepEqual(command?.args.slice(0, 3), [fakeEngine, '-m', 'test:base'])
    assert.ok(command?.args.join(' ').includes('-l en'))
    assert.ok(command?.args.join(' ').endsWith('-np -nt -f -'))
  } finally {
    delete process.env.AMATISTA_VOICE_TEST_ENGINE
  }
})

// ---------------------------------------------------------------------------------------------------------------
async function serve(routes: Record<string, (req: http.IncomingMessage, res: http.ServerResponse) => void>): Promise<{ url: string; hits: string[]; close: () => Promise<void> }> {
  const hits: string[] = []
  const server = http.createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`)
    const route = routes[(req.url ?? '').split('?')[0]]
    if (route) route(req, res)
    else {
      res.statusCode = 404
      res.end()
    }
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    hits,
    close: () => new Promise(resolve => server.close(() => resolve()))
  }
}

test('instalacion: tamano y SHA-256 fijados; extrae el motor; uno distinto o mas grande se descarta; no repite', async () => {
  // Paquete falso con la forma del release (el ejecutable en una subcarpeta).
  const src = path.join(temp, 'paquete')
  fs.mkdirSync(path.join(src, 'Release'), { recursive: true })
  fs.writeFileSync(path.join(src, 'Release', 'whisper-cli.exe'), 'MZ motor falso')
  fs.writeFileSync(path.join(src, 'Release', 'whisper.dll'), 'dll falsa')
  const zipFile = path.join(temp, 'motor.zip')
  const tar = process.platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar'
  execFileSync(tar, ['-a', '-c', '-f', zipFile, '-C', src, 'Release'])
  const zip = fs.readFileSync(zipFile)
  const model = Buffer.alloc(300_000, 7)
  const tampered = Buffer.alloc(300_000, 8)

  const server = await serve({
    '/motor.zip': (_req, res) => res.end(zip),
    '/modelo.bin': (_req, res) => res.end(model),
    '/redirige': (_req, res) => { res.statusCode = 302; res.setHeader('location', '/modelo.bin'); res.end() },
    '/alterado.bin': (_req, res) => res.end(tampered)
  })
  try {
    const dir = path.join(temp, 'whisper')
    const engine: VoiceDownload = { name: 'motor.zip', url: `${server.url}/motor.zip`, sha256: sha256(zip), sizeBytes: zip.length }
    const good: VoiceDownload = { name: 'modelo.bin', url: `${server.url}/redirige`, sha256: sha256(model), sizeBytes: model.length }
    const models = { 'small-q5_1': { ...good, name: 'small.bin', url: `${server.url}/alterado.bin` }, base: good }

    const progress: Array<{ file: string; receivedBytes: number; totalBytes: number }> = []
    await installWhisper({ model: 'base', dir, engine, models, onProgress: p => progress.push(p) })
    const state = whisperInstallState(dir)
    // whisperInstallState compara con los hashes reales fijados: con los falsos, el motor no cuenta como instalado.
    assert.equal(state.engineInstalled, false)
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'installed.json'), 'utf8'))
    assert.equal(manifest.engine.sha256, sha256(zip))
    assert.ok(fs.existsSync(path.join(dir, manifest.engine.cli)), manifest.engine.cli)
    assert.match(manifest.engine.cli, /engine[\\/]Release[\\/]whisper-cli\.exe$/)
    assert.equal(fs.readFileSync(path.join(dir, 'models', 'modelo.bin')).equals(model), true)
    assert.equal(fs.existsSync(path.join(dir, 'motor.zip')), false, 'el zip se borra despues de extraer')
    assert.deepEqual(progress.at(-1), { file: 'modelo.bin', receivedBytes: model.length, totalBytes: model.length, index: 2, count: 2 })
    assert.ok(server.hits.includes('GET /redirige') && server.hits.includes('GET /modelo.bin'), 'sigue la redireccion')

    // Ya instalado: no se vuelve a descargar nada.
    const before = server.hits.length
    await installWhisper({ model: 'base', dir, engine, models })
    assert.equal(server.hits.length, before)

    // Archivo distinto del esperado: se descarta, sin restos, y no queda registrado.
    await assert.rejects(installWhisper({ model: 'small-q5_1', dir, engine, models }), /no coincide/)
    assert.equal(fs.existsSync(path.join(dir, 'models', 'small.bin')), false)
    assert.equal(fs.existsSync(path.join(dir, 'models', 'small.bin.part')), false)
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'installed.json'), 'utf8')).models['small-q5_1'], undefined)

    // Mas grande que lo esperado: se corta la descarga.
    const dest = path.join(temp, 'grande.bin')
    await assert.rejects(downloadVerified({ ...good, sizeBytes: 1000 }, dest), /más grande/)
    assert.equal(fs.existsSync(dest) || fs.existsSync(`${dest}.part`), false)
    await assert.rejects(downloadVerified({ ...good, url: `${server.url}/no-existe` }, dest), /HTTP 404/)
  } finally {
    await server.close()
  }
})

test('instalacion: los archivos reales fijados (motor v1.9.5 y modelos) apuntan a URLs con commit o build fijo', async () => {
  const { WHISPER_ENGINE, WHISPER_MODELS } = await import('../../src/main/voice-whisper')
  assert.match(WHISPER_ENGINE.url, /^https:\/\/github\.com\/ggml-org\/whisper\.cpp\/releases\/download\/b5454\/whisper-bin-x64\.zip$/)
  for (const item of [WHISPER_ENGINE, ...Object.values(WHISPER_MODELS)]) {
    assert.match(item.sha256, /^[0-9a-f]{64}$/)
    assert.ok(item.sizeBytes > 1_000_000)
  }
  for (const item of Object.values(WHISPER_MODELS)) {
    assert.match(item.url, /^https:\/\/huggingface\.co\/ggerganov\/whisper\.cpp\/resolve\/[0-9a-f]{40}\/ggml-[a-z0-9_.-]+\.bin$/)
  }
})

// ---------------------------------------------------------------------------------------------------------------
test('ElevenLabs: pedido, key en el encabezado, modelo por defecto; errores explicados; voces', async () => {
  const requests: Array<{ url: string; key: string | undefined; body: string }> = []
  let status = 200
  const server = await serve({
    '/v1/text-to-speech/voz%20uno': (req, res) => {
      let body = ''
      req.on('data', chunk => { body += chunk })
      req.on('end', () => {
        requests.push({ url: req.url ?? '', key: req.headers['xi-api-key'] as string | undefined, body })
        res.statusCode = status
        if (status === 200) res.end(Buffer.from('ID3 audio falso'))
        else res.end(JSON.stringify({ detail: { status: 'quota_exceeded', message: 'You have 0 credits remaining' } }))
      })
    },
    '/v2/voices': (req, res) => {
      requests.push({ url: req.url ?? '', key: req.headers['xi-api-key'] as string | undefined, body: '' })
      res.end(JSON.stringify({ voices: [{ voice_id: 'a1', name: 'Ana', category: 'premade' }, { voice_id: 2, name: 'mala' }, { voice_id: 'b2', name: 'Beto' }] }))
    }
  })
  try {
    const audio = await synthesizeElevenLabs({ apiKey: 'clave-prueba', voiceId: 'voz uno', text: '  Hola.  ', baseUrl: server.url })
    assert.equal(Buffer.from(audio).toString(), 'ID3 audio falso')
    assert.equal(requests[0].url, '/v1/text-to-speech/voz%20uno?output_format=mp3_44100_128')
    assert.equal(requests[0].key, 'clave-prueba')
    assert.deepEqual(JSON.parse(requests[0].body), { text: 'Hola.', model_id: 'eleven_flash_v2_5' })

    status = 401
    await assert.rejects(synthesizeElevenLabs({ apiKey: 'x', voiceId: 'voz uno', text: 'Hola.', baseUrl: server.url }), /no es válida/)
    status = 429
    await assert.rejects(synthesizeElevenLabs({ apiKey: 'x', voiceId: 'voz uno', text: 'texto privado', baseUrl: server.url }), (error: unknown) => {
      assert.match(String(error), /sin créditos o demasiados pedidos\): You have 0 credits remaining/)
      assert.ok(!String(error).includes('texto privado'), 'el error no repite el texto')
      return true
    })
    await assert.rejects(synthesizeElevenLabs({ apiKey: 'x', voiceId: 'otra', text: 'Hola.', baseUrl: server.url }), /no existe en tu cuenta/)

    const count = requests.length
    await assert.rejects(synthesizeElevenLabs({ apiKey: '', voiceId: 'v', text: 'Hola', baseUrl: server.url }), /Falta la API key/)
    await assert.rejects(synthesizeElevenLabs({ apiKey: 'x', voiceId: '', text: 'Hola', baseUrl: server.url }), /Elegí una voz/)
    await assert.rejects(synthesizeElevenLabs({ apiKey: 'x', voiceId: 'v', text: '   ', baseUrl: server.url }), /No hay texto/)
    await assert.rejects(synthesizeElevenLabs({ apiKey: 'x', voiceId: 'v', text: 'a'.repeat(2001), baseUrl: server.url }), /demasiado largo/)
    assert.equal(requests.length, count, 'sin key, voz o texto no sale ningun pedido')

    const voices = await listElevenLabsVoices({ apiKey: 'clave-prueba', baseUrl: server.url })
    assert.deepEqual(voices, [{ voiceId: 'a1', name: 'Ana', category: 'premade' }, { voiceId: 'b2', name: 'Beto' }])
    assert.equal(requests.at(-1)?.url, '/v2/voices?page_size=100')
  } finally {
    await server.close()
  }

  // La direccion de prueba solo se acepta en 127.0.0.1 por http.
  const original = process.env.AMATISTA_VOICE_TEST_ELEVENLABS_URL
  try {
    process.env.AMATISTA_VOICE_TEST_ELEVENLABS_URL = 'http://127.0.0.1:4321'
    assert.equal(elevenlabsBaseUrl(), 'http://127.0.0.1:4321')
    for (const value of ['https://evil.example', 'http://localhost:4321', 'http://127.0.0.1:4321/x', 'http://10.0.0.1:80']) {
      process.env.AMATISTA_VOICE_TEST_ELEVENLABS_URL = value
      assert.equal(elevenlabsBaseUrl(), 'https://api.elevenlabs.io', value)
    }
  } finally {
    if (original === undefined) delete process.env.AMATISTA_VOICE_TEST_ELEVENLABS_URL
    else process.env.AMATISTA_VOICE_TEST_ELEVENLABS_URL = original
  }
})

// ---------------------------------------------------------------------------------------------------------------
registerVoiceIpc()
const mainContents = { isDestroyed: () => false, send: () => undefined }
setMainWindow({ isDestroyed: () => false, webContents: mainContents } as unknown as BrowserWindow)
const otherContents = { isDestroyed: () => false }
const handlers = (ipcMain as unknown as { __handlers: Map<string, (...args: unknown[]) => unknown> }).__handlers
const invoke = <T>(channel: string, sender: unknown, ...args: unknown[]): Promise<T> =>
  Promise.resolve().then(() => handlers.get(channel)!({ sender }, ...args) as T)

const baseSettings: AppSettings = { providers: [], projectRoots: [] }

test('canales: solo la ventana principal; audio invalido rechazado; sin instalar lo dice; un dictado a la vez', async () => {
  setSettings({ ...baseSettings })
  const wav = encodeWav(resampleTo16k(tone(800, 48000), 48000))
  await assert.rejects(invoke('voice:transcribe', otherContents, { wav, partial: false }), /solo para la ventana principal/)
  await assert.rejects(invoke('voice:status', otherContents), /solo para la ventana principal/)

  const invalid = async (payload: unknown): Promise<void> => {
    const result = await invoke<VoiceTranscribeResult>('voice:transcribe', mainContents, payload)
    assert.equal(result.ok, false)
    assert.equal(!result.ok && result.code, 'invalid-audio')
  }
  await invalid({ wav: new Uint8Array(200), partial: false })
  await invalid({ wav: encodeWav(tone(500, 44100), 44100), partial: false }) // no es 16 kHz
  await invalid({ wav: 'texto', partial: false })
  await invalid({ wav: encodeWav(new Float32Array(16000 * 61)), partial: false }) // mas de 60 s

  const missing = await invoke<VoiceTranscribeResult>('voice:transcribe', mainContents, { wav, partial: false })
  assert.deepEqual(missing.ok ? null : missing.code, 'not-installed')
  const status = await invoke<{ ready: boolean; engineInstalled: boolean; model: string }>('voice:status', mainContents)
  assert.equal(status.ready, false)
  assert.equal(status.model, 'small-q5_1')

  process.env.AMATISTA_VOICE_TEST_ENGINE = fakeEngine
  try {
    setSettings({ ...baseSettings, voice: { dictationModel: 'base', dictationLanguage: 'en' } })
    assert.equal((await invoke<{ ready: boolean; testEngine?: boolean }>('voice:status', mainContents)).ready, true)
    const ok = await invoke<VoiceTranscribeResult>('voice:transcribe', mainContents, { wav, partial: false })
    assert.ok(ok.ok, JSON.stringify(ok))
    assert.ok(ok.ok && ok.text.startsWith(`hola desde el motor sha=${sha256(wav)} args=-m test:base -l en`), ok.ok ? ok.text : '')

    // Una parcial en curso: otra parcial espera (busy); la final la corta y sigue.
    process.env.FAKE_WHISPER_DELAY_MS = '1500'
    const partial = invoke<VoiceTranscribeResult>('voice:transcribe', mainContents, { wav, partial: true })
    await new Promise(resolve => setTimeout(resolve, 100))
    const second = await invoke<VoiceTranscribeResult>('voice:transcribe', mainContents, { wav, partial: true })
    assert.equal(!second.ok && second.code, 'busy')
    delete process.env.FAKE_WHISPER_DELAY_MS
    const final = await invoke<VoiceTranscribeResult>('voice:transcribe', mainContents, { wav, partial: false })
    assert.ok(final.ok, JSON.stringify(final))
    const cut = await partial
    assert.equal(!cut.ok && cut.code, 'cancelled')

    // Una final en curso: nada la corta (otra final o una parcial esperan).
    process.env.FAKE_WHISPER_DELAY_MS = '800'
    const running = invoke<VoiceTranscribeResult>('voice:transcribe', mainContents, { wav, partial: false })
    await new Promise(resolve => setTimeout(resolve, 100))
    const blocked = await invoke<VoiceTranscribeResult>('voice:transcribe', mainContents, { wav, partial: false })
    assert.equal(!blocked.ok && blocked.code, 'busy')
    assert.ok((await running).ok)

    // Cancelar (Escape en el renderer) corta la que este en curso.
    process.env.FAKE_WHISPER_DELAY_MS = '3000'
    const toCancel = invoke<VoiceTranscribeResult>('voice:transcribe', mainContents, { wav, partial: false })
    await new Promise(resolve => setTimeout(resolve, 100))
    await invoke('voice:cancelTranscription', mainContents)
    const cancelled = await toCancel
    assert.equal(!cancelled.ok && cancelled.code, 'cancelled')
  } finally {
    delete process.env.FAKE_WHISPER_DELAY_MS
    delete process.env.AMATISTA_VOICE_TEST_ENGINE
  }
})

test('canales: la lectura usa la key guardada en main, nunca una del pedido', async () => {
  const keys: Array<string | undefined> = []
  const bodies: string[] = []
  const server = await serve({
    '/v1/text-to-speech/voz-guardada': (req, res) => {
      let body = ''
      req.on('data', chunk => { body += chunk })
      req.on('end', () => {
        keys.push(req.headers['xi-api-key'] as string | undefined)
        bodies.push(body)
        res.end(Buffer.from('mp3'))
      })
    }
  })
  process.env.AMATISTA_VOICE_TEST_ELEVENLABS_URL = server.url
  try {
    setSettings({
      ...baseSettings,
      integrations: { elevenlabs: { apiKey: 'key-de-main' } },
      voice: { readEngine: 'elevenlabs', elevenlabsVoiceId: 'voz-guardada', elevenlabsModelId: 'eleven_multilingual_v2' }
    })
    const ok = await invoke<{ ok: boolean; audio?: Uint8Array; mime?: string }>('voice:speak', mainContents, 'Hola desde la prueba.')
    assert.equal(ok.ok, true)
    assert.equal(Buffer.from(ok.audio!).toString(), 'mp3')
    assert.equal(ok.mime, 'audio/mpeg')
    const tricky = await invoke<{ ok: boolean; error?: string }>('voice:speak', mainContents, { text: 'x', apiKey: 'key-del-renderer' })
    assert.equal(tricky.ok, false, 'un pedido que no es texto no se lee')
    assert.deepEqual(keys, ['key-de-main'])
    assert.deepEqual(JSON.parse(bodies[0]), { text: 'Hola desde la prueba.', model_id: 'eleven_multilingual_v2' })
    await assert.rejects(invoke('voice:speak', otherContents, 'Hola'), /solo para la ventana principal/)
    const status = await invoke<{ elevenlabsConfigured: boolean }>('voice:status', mainContents)
    assert.equal(status.elevenlabsConfigured, true)
  } finally {
    delete process.env.AMATISTA_VOICE_TEST_ELEVENLABS_URL
    await server.close()
  }
})

test('permiso de medios: solo audio y solo la ventana principal; los demas permisos quedan como estaban', () => {
  installMediaPermissionGuard()
  const defaults = (session as unknown as { defaultSession: { __request: Function; __check: Function } }).defaultSession
  const ask = (contents: unknown, permission: string, details: Record<string, unknown>): boolean => {
    let answer: boolean | undefined
    defaults.__request(contents, permission, (value: boolean) => { answer = value }, details)
    return answer as boolean
  }
  assert.equal(ask(mainContents, 'media', { mediaTypes: ['audio'] }), true)
  assert.equal(ask(mainContents, 'media', { mediaTypes: ['video'] }), false)
  assert.equal(ask(mainContents, 'media', { mediaTypes: ['audio', 'video'] }), false)
  assert.equal(ask(mainContents, 'media', {}), false)
  assert.equal(ask(otherContents, 'media', { mediaTypes: ['audio'] }), false)
  assert.equal(ask(mainContents, 'notifications', {}), true, 'lo que no es media no cambia')
  assert.equal(defaults.__check(mainContents, 'media', '', { mediaType: 'audio' }), true)
  assert.equal(defaults.__check(mainContents, 'media', '', { mediaType: 'video' }), false)
  assert.equal(defaults.__check(otherContents, 'media', '', { mediaType: 'audio' }), false)
  assert.equal(defaults.__check(null, 'media', '', { mediaType: 'audio' }), false)
  assert.equal(defaults.__check(mainContents, 'clipboard-sanitized-write', '', {}), true)
})

test('configuracion: la key de ElevenLabs se guarda cifrada (junto a Tavily) y las preferencias de voz vuelven', () => {
  const fake = safeStorage as unknown as Record<string, unknown>
  fake.isEncryptionAvailable = () => true
  fake.encryptString = (plain: string) => Buffer.from(`cifrado:${plain}`)
  fake.decryptString = (cipher: Buffer) => cipher.toString().replace(/^cifrado:/, '')
  saveSettings({
    ...baseSettings,
    integrations: { tavily: { apiKey: 'tvly-uno' }, elevenlabs: { apiKey: 'el-secreta' } },
    voice: { dictationModel: 'base', readEngine: 'elevenlabs', elevenlabsVoiceId: 'v1', autoRead: true, readRate: 1.2 }
  })
  const raw = fs.readFileSync(path.join(getAppDataSubdir('config'), 'settings.json'), 'utf8')
  assert.ok(!raw.includes('el-secreta'), 'la key no queda en texto plano')
  const stored = JSON.parse(raw)
  assert.equal(Buffer.from(stored.integrations.elevenlabs.encryptedApiKey, 'base64').toString(), 'cifrado:el-secreta')
  assert.ok(stored.integrations.tavily.encryptedApiKey)
  assert.deepEqual(stored.voice, { dictationModel: 'base', readEngine: 'elevenlabs', elevenlabsVoiceId: 'v1', autoRead: true, readRate: 1.2 })
  const loaded = loadSettings()
  assert.equal(loaded.integrations?.elevenlabs?.apiKey, 'el-secreta')
  assert.equal(loaded.integrations?.tavily?.apiKey, 'tvly-uno')
  assert.deepEqual(loaded.voice, stored.voice)

  // Vaciar la key de ElevenLabs la borra sin tocar la de Tavily.
  saveSettings({ ...loaded, integrations: { ...loaded.integrations, elevenlabs: undefined } })
  const again = loadSettings()
  assert.equal(again.integrations?.elevenlabs, undefined)
  assert.equal(again.integrations?.tavily?.apiKey, 'tvly-uno')
})
