// Voz, VZ1 (docs/_experiments/cubic-interface/VZ1.md): dictado local con whisper.cpp.
//
// - El motor es `whisper-cli.exe` del release oficial de ggml-org/whisper.cpp y corre una vez por dictado: el WAV le
//   llega por la entrada estandar (`-f -`) y el texto vuelve por la salida estandar. El audio vive solo en memoria:
//   nunca se escribe a disco y no se abre ningun puerto (el `whisper-server` de whisper.cpp contesta a cualquier
//   pagina web, con CORS abierto: por eso no se usa).
// - La instalacion la pide el usuario con un boton. Cada archivo tiene la URL, el tamano y el SHA-256 fijados aca:
//   uno distinto se borra y no se usa. Todo queda bajo el storage root (D:), nunca en C:.
// - Solo para pruebas: AMATISTA_VOICE_TEST_ENGINE apunta a un script de Node que hace de motor (mismo contrato:
//   WAV por stdin, texto por stdout).
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import type { ReadableStream as WebReadableStream } from 'node:stream/web'
import { getAppDataSubdir } from './app-paths'
import { cleanTranscript } from '../shared/voice'
import type { VoiceInstallProgress, WhisperModelId } from '../shared/types'

export interface VoiceDownload {
  name: string
  url: string
  sha256: string
  sizeBytes: number
}

/** Motor: whisper.cpp v1.9.5 (build b5454), version CPU x64. SHA-256 publicado por GitHub para el asset. */
export const WHISPER_ENGINE: VoiceDownload = {
  name: 'whisper-bin-x64.zip',
  url: 'https://github.com/ggml-org/whisper.cpp/releases/download/b5454/whisper-bin-x64.zip',
  sha256: '6ba69e3482d7826214f90a6a9c84ca07782aec1e1d0c6a7c30c994fd5d816ccb',
  sizeBytes: 8928640
}

/** Modelos multilingues, fijados a un commit del repositorio de modelos (el SHA-256 es el oid de LFS). */
export const WHISPER_MODELS: Record<WhisperModelId, VoiceDownload> = {
  'small-q5_1': {
    name: 'ggml-small-q5_1.bin',
    url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-small-q5_1.bin',
    sha256: 'ae85e4a935d7a567bd102fe55afc16bb595bdb618e11b2fc7591bc08120411bb',
    sizeBytes: 190085487
  },
  base: {
    name: 'ggml-base.bin',
    url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-base.bin',
    sha256: '60ed5bc3dd14eea856493d334349b405782ddcaf0028d4b5df4088345fba2efe',
    sizeBytes: 147951465
  }
}

export const DEFAULT_WHISPER_MODEL: WhisperModelId = 'small-q5_1'
export const WHISPER_MODEL_IDS = Object.keys(WHISPER_MODELS) as WhisperModelId[]
const CLI_NAME = process.platform === 'win32' ? 'whisper-cli.exe' : 'whisper-cli'
/** Tope de un dictado en el motor (el renderer corta a los 60 s de audio; esto cubre un motor colgado). */
const TRANSCRIBE_TIMEOUT_MS = 90_000
const MAX_STDOUT_BYTES = 1_000_000

export function isWhisperModelId(value: unknown): value is WhisperModelId {
  return typeof value === 'string' && value in WHISPER_MODELS
}

export function whisperDir(): string {
  return getAppDataSubdir('voice', 'whisper')
}

interface InstalledManifest {
  engine?: { sha256: string; cli: string }
  models?: Partial<Record<WhisperModelId, { sha256: string; file: string }>>
}

function manifestPath(dir: string): string {
  return path.join(dir, 'installed.json')
}

function readManifest(dir: string): InstalledManifest {
  try {
    return JSON.parse(readFileSync(manifestPath(dir), 'utf8')) as InstalledManifest
  } catch {
    return {}
  }
}

function writeManifest(dir: string, manifest: InstalledManifest): void {
  writeFileSync(manifestPath(dir), JSON.stringify(manifest, null, 2), 'utf8')
}

function sizeOf(file: string): number {
  try {
    return statSync(file).size
  } catch {
    return -1
  }
}

/** Busca whisper-cli dentro de lo extraido (el zip puede traerlo en una subcarpeta). */
export function findCli(root: string, depth = 3): string | null {
  if (!existsSync(root)) return null
  const queue: Array<{ dir: string; level: number }> = [{ dir: root, level: 0 }]
  while (queue.length > 0) {
    const { dir, level } = queue.shift()!
    let entries: import('node:fs').Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    const hit = entries.find(entry => entry.isFile() && entry.name.toLowerCase() === CLI_NAME)
    if (hit) return path.join(dir, hit.name)
    if (level < depth) for (const entry of entries) if (entry.isDirectory()) queue.push({ dir: path.join(dir, entry.name), level: level + 1 })
  }
  return null
}

export interface WhisperInstallState {
  engineInstalled: boolean
  cliPath: string | null
  models: Array<{ id: WhisperModelId; installed: boolean; sizeBytes: number; file: string }>
}

/** Que hay instalado. Un archivo cuenta solo si lo registro una instalacion verificada y conserva su tamano. */
export function whisperInstallState(dir = whisperDir()): WhisperInstallState {
  const manifest = readManifest(dir)
  const cliPath = manifest.engine?.sha256 === WHISPER_ENGINE.sha256 ? path.join(dir, manifest.engine.cli) : null
  const engineInstalled = Boolean(cliPath && existsSync(cliPath))
  const models = WHISPER_MODEL_IDS.map(id => {
    const item = WHISPER_MODELS[id]
    const file = path.join(dir, 'models', item.name)
    const installed = manifest.models?.[id]?.sha256 === item.sha256 && sizeOf(file) === item.sizeBytes
    return { id, installed, sizeBytes: item.sizeBytes, file }
  })
  return { engineInstalled, cliPath: engineInstalled ? cliPath : null, models }
}

export interface DownloadOptions {
  onProgress?: (receivedBytes: number) => void
  signal?: AbortSignal
}

/** Descarga a `<destino>.part` mientras calcula el SHA-256; solo si coinciden tamano y hash queda con su nombre. */
export async function downloadVerified(item: VoiceDownload, destFile: string, options: DownloadOptions = {}): Promise<void> {
  mkdirSync(path.dirname(destFile), { recursive: true })
  const part = `${destFile}.part`
  rmSync(part, { force: true })
  const response = await fetch(item.url, { redirect: 'follow', signal: options.signal })
  if (!response.ok || !response.body) throw new Error(`No se pudo descargar ${item.name}: HTTP ${response.status}`)
  const hash = createHash('sha256')
  const out = createWriteStream(part)
  let received = 0
  try {
    for await (const chunk of Readable.fromWeb(response.body as unknown as WebReadableStream<Uint8Array>)) {
      const bytes = chunk as Buffer
      received += bytes.length
      if (received > item.sizeBytes) throw new Error(`${item.name} es más grande que lo esperado: se descartó`)
      hash.update(bytes)
      if (!out.write(bytes)) await once(out, 'drain')
      options.onProgress?.(received)
    }
    out.end()
    await once(out, 'finish')
  } catch (error) {
    out.destroy()
    rmSync(part, { force: true })
    throw error
  }
  const digest = hash.digest('hex')
  if (received !== item.sizeBytes || digest !== item.sha256) {
    rmSync(part, { force: true })
    throw new Error(`${item.name} no coincide con el archivo esperado (tamaño o SHA-256): se descartó`)
  }
  rmSync(destFile, { force: true })
  renameSync(part, destFile)
}

/** Extrae un zip con el tar.exe de Windows (bsdtar: rechaza rutas absolutas y `..`). */
export async function extractZip(zipFile: string, destDir: string): Promise<void> {
  rmSync(destDir, { recursive: true, force: true })
  mkdirSync(destDir, { recursive: true })
  const tar = process.platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar'
  const child = spawn(tar, ['-xf', zipFile, '-C', destDir], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] })
  let stderr = ''
  child.stderr?.on('data', chunk => { stderr = (stderr + String(chunk)).slice(-2000) })
  const [code] = (await once(child, 'close')) as [number | null]
  if (code !== 0) throw new Error(`No se pudo extraer ${path.basename(zipFile)} (tar ${code}): ${stderr.trim()}`)
}

export interface InstallOptions {
  model: WhisperModelId
  dir?: string
  engine?: VoiceDownload
  models?: Record<WhisperModelId, VoiceDownload>
  onProgress?: (progress: VoiceInstallProgress) => void
  signal?: AbortSignal
}

/** Instala lo que falte (motor y modelo elegido), verificando cada archivo. Los parametros extra son para pruebas. */
export async function installWhisper(options: InstallOptions): Promise<void> {
  const dir = options.dir ?? whisperDir()
  const engine = options.engine ?? WHISPER_ENGINE
  const models = options.models ?? WHISPER_MODELS
  const model = models[options.model]
  if (!model) throw new Error(`Modelo desconocido: ${options.model}`)
  const manifest = readManifest(dir)
  const engineOk = manifest.engine?.sha256 === engine.sha256 && existsSync(path.join(dir, manifest.engine.cli))
  const modelFile = path.join(dir, 'models', model.name)
  const modelOk = manifest.models?.[options.model]?.sha256 === model.sha256 && sizeOf(modelFile) === model.sizeBytes
  const pending = [...(engineOk ? [] : [engine]), ...(modelOk ? [] : [model])]
  let index = 0
  for (const item of pending) {
    index++
    const report = (receivedBytes: number): void =>
      options.onProgress?.({ file: item.name, receivedBytes, totalBytes: item.sizeBytes, index, count: pending.length })
    report(0)
    if (item === engine) {
      const zip = path.join(dir, item.name)
      await downloadVerified(item, zip, { onProgress: report, signal: options.signal })
      const engineDir = path.join(dir, 'engine')
      try {
        await extractZip(zip, engineDir)
      } finally {
        rmSync(zip, { force: true })
      }
      const cli = findCli(engineDir)
      if (!cli) {
        rmSync(engineDir, { recursive: true, force: true })
        throw new Error(`El paquete ${item.name} no trae ${CLI_NAME}`)
      }
      manifest.engine = { sha256: item.sha256, cli: path.relative(dir, cli) }
      writeManifest(dir, manifest)
    } else {
      await downloadVerified(item, modelFile, { onProgress: report, signal: options.signal })
      manifest.models = { ...manifest.models, [options.model]: { sha256: item.sha256, file: path.relative(dir, modelFile) } }
      writeManifest(dir, manifest)
    }
  }
}

/** Borra el motor y los modelos (solo la carpeta del dictado local). */
export function uninstallWhisper(dir = whisperDir()): void {
  rmSync(dir, { recursive: true, force: true })
}

/** Motor de prueba (solo pruebas): script de Node con el mismo contrato que whisper-cli. */
export function testEngineScript(): string | null {
  const script = process.env.AMATISTA_VOICE_TEST_ENGINE?.trim()
  return script && existsSync(script) ? script : null
}

export interface TranscribeOptions {
  language: string
  /** Comando a ejecutar; por defecto, el motor instalado (o el de prueba). */
  command?: { file: string; args: string[]; env?: NodeJS.ProcessEnv }
  modelFile?: string
  signal?: AbortSignal
  timeoutMs?: number
}

export function whisperThreads(): number {
  return Math.max(2, Math.min(6, Math.floor(os.cpus().length / 2)))
}

/** Arma el comando del motor instalado para el modelo dado. null si falta algo. */
export function whisperCommand(model: WhisperModelId, language: string, dir = whisperDir()): TranscribeOptions['command'] | null {
  const args = ['-l', language, '-t', String(whisperThreads()), '-np', '-nt', '-f', '-']
  const testScript = testEngineScript()
  if (testScript) {
    return { file: process.execPath, args: [testScript, '-m', `test:${model}`, ...args], env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } }
  }
  const state = whisperInstallState(dir)
  const modelState = state.models.find(entry => entry.id === model)
  if (!state.cliPath || !modelState?.installed) return null
  return { file: state.cliPath, args: ['-m', modelState.file, ...args] }
}

export class TranscribeError extends Error {
  constructor(message: string, readonly code: 'cancelled' | 'failed') {
    super(message)
  }
}

/** Corre el motor con el WAV por stdin y devuelve el texto limpio. Abortar mata el proceso. */
export async function transcribeWav(wav: Uint8Array, options: TranscribeOptions): Promise<string> {
  const command = options.command
  if (!command) throw new TranscribeError('El dictado local no está instalado', 'failed')
  if (options.signal?.aborted) throw new TranscribeError('Cancelado', 'cancelled')
  const child = spawn(command.file, command.args, {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: command.env ?? process.env,
    cwd: path.dirname(command.file)
  })
  const stdout: Buffer[] = []
  let stdoutBytes = 0
  let stderr = ''
  let killedFor: 'cancelled' | 'timeout' | null = null
  const kill = (reason: 'cancelled' | 'timeout'): void => {
    if (killedFor) return
    killedFor = reason
    child.kill()
  }
  const onAbort = (): void => kill('cancelled')
  options.signal?.addEventListener('abort', onAbort, { once: true })
  const timer = setTimeout(() => kill('timeout'), options.timeoutMs ?? TRANSCRIBE_TIMEOUT_MS)
  child.stdout.on('data', (chunk: Buffer) => {
    stdoutBytes += chunk.length
    if (stdoutBytes <= MAX_STDOUT_BYTES) stdout.push(chunk)
  })
  child.stderr.on('data', chunk => { stderr = (stderr + String(chunk)).slice(-4000) })
  child.stdin.on('error', () => undefined) // el motor puede cerrar stdin antes (por ejemplo, al matarlo)
  child.stdin.end(Buffer.from(wav.buffer, wav.byteOffset, wav.byteLength))
  try {
    const [code] = (await once(child, 'close')) as [number | null]
    if (killedFor === 'cancelled') throw new TranscribeError('Cancelado', 'cancelled')
    if (killedFor === 'timeout') throw new TranscribeError('El motor de dictado no respondió a tiempo', 'failed')
    if (code !== 0) {
      const detail = stderr.trim().split('\n').slice(-2).join(' ').slice(0, 300)
      throw new TranscribeError(`El motor de dictado falló (código ${code})${detail ? `: ${detail}` : ''}`, 'failed')
    }
    return cleanTranscript(Buffer.concat(stdout).toString('utf8'))
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', onAbort)
  }
}
