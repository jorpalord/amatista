// VZ5 (docs/_experiments/cubic-interface/VZ5.md): "oye Q".
//  - matchesWake: lo que el modelo chico de Vosk en espanol escribe de verdad (medido con 3 voces de Windows por el
//    mismo camino que la app: 48 kHz, tramos de 2048, compuerta), y la regla de los resultados parciales.
//  - La segunda opinion: solo un final "oye" la pide (isLoneOye), y la confirma solo "oye q" de la gramatica
//    (confirmsWake); un "¡oye!" suelto sale "oye" en la gramatica. UtteranceBuffer guarda la ultima frase.
//  - SpeechGate: al detector solo le llega audio con voz (con margen antes y despues); en silencio, nada.
//  - El instalador del detector: descarga verificada (SHA-256 y tamano), conversion a .tar.gz con sus carpetas, lo
//    temporal se borra siempre, y lo que no cumple se descarta. Contra un servidor HTTP local con un zip armado aca.
//  - El protocolo: sirve solo el modelo instalado, en su URL estable.
// AMATISTA_STORAGE_ROOT llega ya seteado, real y aislado, por _support/run.cjs.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { zipSync } from 'fflate'
import { confirmsWake, isLoneOye, matchesWake, SpeechGate, UtteranceBuffer, WAKE_GRAMMAR, WAKE_TOKENS } from '../../src/shared/voice-wake'
import {
  installWakeModel,
  uninstallWakeModel,
  VOSK_MODEL,
  VOSK_MODEL_FOLDER,
  WAKE_ARCHIVE,
  WAKE_MODEL_URL,
  wakeInstallState,
  wakeProtocolResponse
} from '../../src/main/voice-wake'
import { voiceStatus } from '../../src/main/ipc-voice'

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'amatista-vz5-'))
after(() => fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }))

test('"oye Q": lo que escribe el modelo al oirlo cuenta; lo parecido no (textos medidos)', () => {
  for (const text of ['oye q', 'oye co', 'oye ceu', 'oye q pone música', 'oye q qué hora es', 'Oye, Q.', 'OYE CÚ', 'bueno oye q']) {
    assert.equal(matchesWake(text, 'final'), true, text)
  }
  for (const text of [
    'oye carlos', 'oye cómo estás', 'oye qué pasó', 'oye qué tal', 'oye cuidado', 'oye cuánto cuesta', 'oye y cuánto cuesta',
    'oye quienes', 'oye cocina vos hoy', 'hoy es lunes', 'qué hora es', 'qué sé yo', 'okay sé yo', 'la cola del súper',
    'oye', 'q', 'co oye', 'oye cosa', 'oiga q', ''
  ]) {
    assert.equal(matchesWake(text, 'final'), false, text)
  }
  assert.ok(WAKE_TOKENS.includes('q') && WAKE_TOKENS.includes('co') && WAKE_TOKENS.includes('ceu'))
})

test('"oye Q" en un resultado parcial: cuenta solo si ya hay otra palabra despues de la Q (la Q quedo fija)', () => {
  assert.equal(matchesWake('oye co', 'partial'), false, '"oye co" todavia puede ser "oye cosa"')
  assert.equal(matchesWake('oye q', 'partial'), false)
  assert.equal(matchesWake('oye co agua', 'partial'), true)
  assert.equal(matchesWake('oye q que hora es', 'partial'), true)
  assert.equal(matchesWake('oye cosa rara', 'partial'), false)
})

test('segunda opinion: la pide solo un final "oye" y la confirma solo "oye q" de la gramatica', () => {
  for (const text of ['oye', 'Oye.', '¡OYE!', ' oye ']) assert.equal(isLoneOye(text), true, text)
  for (const text of ['oye q', 'oye co', 'oye carlos', 'hoy', 'oiga', '', 'oye oye']) assert.equal(isLoneOye(text), false, text)
  for (const text of ['oye q', 'oye q q', 'oye q [unk]']) assert.equal(confirmsWake(text), true, text)
  for (const text of ['oye', '', '[unk]', 'q oye', 'oye [unk]', 'oye co']) assert.equal(confirmsWake(text), false, text)
  assert.deepEqual([...WAKE_GRAMMAR], ['oye q', 'oye', '[unk]'], 'con "oye" en la gramatica, un "¡oye!" suelto no se fuerza a "oye q"')
})

test('la ultima frase para la segunda opinion: empieza de nuevo al abrirse la compuerta y tiene tope', () => {
  const tramo = (value: number): Float32Array => new Float32Array(1600).fill(value) // 100 ms a 16 kHz
  const buffer = new UtteranceBuffer(16000, 300)
  buffer.push({ frames: [tramo(1), tramo(2)], opened: true, closed: false })
  buffer.push({ frames: [tramo(3)], opened: false, closed: false })
  buffer.push({ frames: [tramo(4)], opened: false, closed: false })
  assert.deepEqual(buffer.snapshot().map(f => f[0]), [1, 2, 3], 'hasta el tope (300 ms)')
  buffer.push({ frames: [], opened: false, closed: true })
  assert.deepEqual(buffer.snapshot().map(f => f[0]), [1, 2, 3], 'al cerrarse queda la frase')
  buffer.push({ frames: [tramo(7)], opened: true, closed: false })
  assert.deepEqual(buffer.snapshot().map(f => f[0]), [7], 'una frase nueva reemplaza a la anterior')
  const copy = buffer.snapshot()
  copy.push(tramo(9))
  assert.equal(buffer.snapshot().length, 1, 'la lista que devuelve es una copia')
})

test('compuerta por nivel: en silencio no pasa nada; con voz pasa el margen de antes y la voz; cierra (y avisa una vez) despues del margen de despues', () => {
  const rate = 16000
  const frame = (level: number): Float32Array => new Float32Array(1600).fill(level) // 100 ms
  const gate = new SpeechGate(rate, { threshold: 0.01, prerollMs: 250, hangoverMs: 300 })
  for (let i = 0; i < 10; i++) assert.deepEqual(gate.push(frame(0)), { frames: [], opened: false, closed: false }, 'silencio')
  const opened = gate.push(frame(0.2))
  assert.equal(gate.isOpen, true)
  assert.equal(opened.opened, true, 'avisa que empieza una frase')
  assert.equal(opened.frames.length, 4, 'el margen de antes cubre AL MENOS 250 ms (3 tramos de 100 ms) + la voz')
  assert.ok(Math.abs(opened.frames.at(-1)![0] - 0.2) < 1e-6, 'el ultimo tramo es la voz')
  assert.deepEqual(gate.push(frame(0.2)), { frames: [frame(0.2)], opened: false, closed: false }, 'el aviso de apertura sale una sola vez')
  for (let i = 0; i < 3; i++) assert.deepEqual(gate.push(frame(0)).frames.length, 1, 'silencio dentro del margen de despues: pasa')
  assert.deepEqual(gate.push(frame(0)), { frames: [], opened: false, closed: true }, 'pasado el margen: cierra y lo avisa')
  assert.equal(gate.isOpen, false)
  assert.deepEqual(gate.push(frame(0)), { frames: [], opened: false, closed: false }, 'el aviso de cierre sale una sola vez')
  gate.reset()
  assert.deepEqual(gate.push(frame(0)), { frames: [], opened: false, closed: false })
})

/** Un zip con la forma del modelo de Vosk (o sin ella), armado en memoria. */
function fakeModelZip(withModelFiles = true): Buffer {
  const files: Record<string, Uint8Array> = {
    [`${VOSK_MODEL_FOLDER}/README`]: Buffer.from('modelo de prueba'),
    [`${VOSK_MODEL_FOLDER}/graph/phones/word_boundary.int`]: Buffer.from('1 nonword')
  }
  if (withModelFiles) {
    files[`${VOSK_MODEL_FOLDER}/am/final.mdl`] = Buffer.from('am')
    files[`${VOSK_MODEL_FOLDER}/conf/model.conf`] = Buffer.from('--min-active=200')
  }
  return Buffer.from(zipSync(files))
}

async function serve(body: Buffer): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': String(body.length) })
    res.end(body)
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  return { url: `http://127.0.0.1:${port}/${VOSK_MODEL.name}`, close: () => new Promise(resolve => server.close(() => resolve())) }
}

const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex')
const tarList = (file: string): string[] => {
  const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
  return spawnSync(tar, ['-tzf', file], { encoding: 'utf8' }).stdout.split(/\r?\n/).filter(Boolean)
}

test('instalar: descarga verificada, .tar.gz con la carpeta y sus subcarpetas, registro; quitar lo borra', async () => {
  const zip = fakeModelZip()
  const server = await serve(zip)
  const dir = path.join(temp, 'ok')
  const model = { ...VOSK_MODEL, url: server.url, sha256: sha256(zip), sizeBytes: zip.length }
  try {
    const progress: number[] = []
    await installWakeModel({ dir, model, onProgress: p => progress.push(p.receivedBytes) })
    assert.equal(progress.at(-1), zip.length)
  } finally {
    await server.close()
  }
  const state = wakeInstallState(dir, model)
  assert.equal(state.installed, true)
  assert.equal(state.archive, path.join(dir, WAKE_ARCHIVE))
  const entries = tarList(state.archive!)
  for (const expected of [`${VOSK_MODEL_FOLDER}/`, `${VOSK_MODEL_FOLDER}/am/`, `${VOSK_MODEL_FOLDER}/am/final.mdl`, `${VOSK_MODEL_FOLDER}/conf/model.conf`]) {
    assert.ok(entries.includes(expected), `${expected} en ${entries.join(', ')}`)
  }
  assert.deepEqual(fs.readdirSync(dir).sort(), ['installed.json', WAKE_ARCHIVE].sort(), 'lo temporal (zip, extraido) se borro')
  assert.equal(wakeInstallState(dir).installed, false, 'con OTRO modelo esperado (el real), no cuenta como instalado')
  uninstallWakeModel(dir)
  assert.equal(wakeInstallState(dir, model).installed, false)
  assert.deepEqual(fs.readdirSync(dir), [])
})

test('instalar: un archivo distinto (hash), mas grande, o sin la forma de un modelo se descarta y no queda nada', async () => {
  const zip = fakeModelZip()
  // Un solo zip por caso: zipSync guarda la hora (resolucion de 2 s), y armarlo de nuevo puede dar otros bytes.
  const shapeless = fakeModelZip(false)
  const cases: Array<{ name: string; body: Buffer; model: (url: string) => typeof VOSK_MODEL; error: RegExp }> = [
    { name: 'hash', body: zip, model: url => ({ ...VOSK_MODEL, url, sha256: 'f'.repeat(64), sizeBytes: zip.length }), error: /no coincide con el archivo esperado/ },
    { name: 'tamano', body: zip, model: url => ({ ...VOSK_MODEL, url, sha256: sha256(zip), sizeBytes: zip.length - 10 }), error: /más grande que lo esperado/ },
    { name: 'forma', body: shapeless, model: url => ({ ...VOSK_MODEL, url, sha256: sha256(shapeless), sizeBytes: shapeless.length }), error: /no tiene la forma esperada/ }
  ]
  for (const item of cases) {
    const server = await serve(item.body)
    const dir = path.join(temp, `mal-${item.name}`)
    const model = item.model(server.url)
    try {
      await assert.rejects(installWakeModel({ dir, model }), item.error, item.name)
    } finally {
      await server.close()
    }
    assert.equal(wakeInstallState(dir, model).installed, false, item.name)
    assert.deepEqual(fs.readdirSync(dir), [], `${item.name}: nada a medias`)
  }
})

test('protocolo: solo el modelo instalado, en su URL estable; lo demas, 404', async () => {
  const dir = path.join(temp, 'protocolo')
  fs.mkdirSync(dir, { recursive: true })
  assert.equal(wakeProtocolResponse(WAKE_MODEL_URL, 'GET', dir).status, 404, 'sin instalar')
  const archive = Buffer.from('contenido del modelo')
  fs.writeFileSync(path.join(dir, WAKE_ARCHIVE), archive)
  fs.writeFileSync(path.join(dir, 'installed.json'), JSON.stringify({ model: { sha256: VOSK_MODEL.sha256, archive: WAKE_ARCHIVE, archiveBytes: archive.length } }))
  const ok = wakeProtocolResponse(WAKE_MODEL_URL, 'GET', dir)
  assert.equal(ok.status, 200)
  assert.equal(ok.headers.get('Access-Control-Allow-Origin'), '*')
  assert.deepEqual(Buffer.from(await ok.arrayBuffer()), archive)
  for (const [url, method] of [
    [WAKE_MODEL_URL, 'POST'],
    ['amatista-voice://wake/model/otro.tar.gz', 'GET'],
    ['amatista-voice://otro/model/' + WAKE_ARCHIVE, 'GET'],
    ['amatista-voice://wake/../installed.json', 'GET']
  ]) {
    assert.equal(wakeProtocolResponse(url, method, dir).status, 404, `${method} ${url}`)
  }
  fs.writeFileSync(path.join(dir, WAKE_ARCHIVE), 'cambiado')
  assert.equal(wakeProtocolResponse(WAKE_MODEL_URL, 'GET', dir).status, 404, 'si el archivo cambio de tamano, no se sirve')
})

test('estado de la voz: dice si el detector esta instalado y cuanto pesa su descarga', () => {
  const status = voiceStatus()
  assert.equal(status.wakeInstalled, false)
  assert.equal(status.wakeSizeBytes, VOSK_MODEL.sizeBytes)
})
