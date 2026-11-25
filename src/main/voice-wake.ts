// Voz, VZ5 (docs/_experiments/cubic-interface/VZ5.md): el detector local de "oye Q".
//
// - El detector es Vosk (WebAssembly, en la ventana; ver renderer/src/WakeWord.tsx) con el modelo chico en espanol
//   vosk-model-small-es-0.42 (39 MB, Apache-2.0, alphacephei.com). Se descarga solo cuando el usuario lo instala
//   (Configuracion > Voz), verificado con su SHA-256 y su tamano, y queda en D:\AMATISTA\data\voice\vosk.
// - vosk-browser carga los modelos como un .tar.gz con una carpeta adentro: el zip oficial se convierte con el tar.exe
//   de Windows (bsdtar: rechaza rutas absolutas y "..").
// - La ventana lo pide por un protocolo propio con URL ESTABLE (amatista-voice://wake/model/...): sirve solo ese
//   archivo, y solo si esta instalado. Nunca se manda audio a ningun lado: el detector corre en la PC.
import { createReadStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import path from 'node:path'
import { Readable } from 'node:stream'
import { protocol } from 'electron'
import { getAppDataSubdir } from './app-paths'
import { downloadVerified, extractZip, type VoiceDownload } from './voice-whisper'
import type { VoiceInstallProgress } from '../shared/types'

/** Modelo chico de Vosk en espanol. SHA-256 medido del zip publicado (alphacephei.com no publica uno). */
export const VOSK_MODEL: VoiceDownload = {
  name: 'vosk-model-small-es-0.42.zip',
  url: 'https://alphacephei.com/vosk/models/vosk-model-small-es-0.42.zip',
  sha256: '09b239888f633ef2f0b4e09736e3d9936acfd810bc65d53fad45261762c6511f',
  sizeBytes: 39817833
}
/** La carpeta que trae el zip (y que el .tar.gz conserva: vosk-browser la quita al extraer). */
export const VOSK_MODEL_FOLDER = 'vosk-model-small-es-0.42'
export const WAKE_ARCHIVE = 'vosk-model-small-es-0.42.tar.gz'
export const WAKE_PROTOCOL_SCHEME = 'amatista-voice'
/** URL estable del modelo: vosk-browser la usa como clave. */
export const WAKE_MODEL_URL = `${WAKE_PROTOCOL_SCHEME}://wake/model/${WAKE_ARCHIVE}`

interface WakeManifest {
  model?: { sha256: string; archive: string; archiveBytes: number }
}

export function wakeDir(): string {
  return getAppDataSubdir('voice', 'vosk')
}

function manifestPath(dir: string): string {
  return path.join(dir, 'installed.json')
}

function readManifest(dir: string): WakeManifest {
  try {
    return JSON.parse(readFileSync(manifestPath(dir), 'utf8')) as WakeManifest
  } catch {
    return {}
  }
}

export interface WakeInstallState {
  installed: boolean
  /** El .tar.gz que sirve el protocolo (solo si esta instalado). */
  archive: string | null
  sizeBytes: number
}

/** Instalado = lo registro una instalacion verificada de ESTE modelo y el archivo conserva su tamano. */
export function wakeInstallState(dir = wakeDir(), model: VoiceDownload = VOSK_MODEL): WakeInstallState {
  const entry = readManifest(dir).model
  const archive = entry ? path.join(dir, path.basename(entry.archive)) : null
  let installed = false
  if (entry && archive && entry.sha256 === model.sha256) {
    try {
      installed = statSync(archive).size === entry.archiveBytes
    } catch {
      installed = false
    }
  }
  return { installed, archive: installed ? archive : null, sizeBytes: model.sizeBytes }
}

/** Crea `<outFile>` (.tar.gz) con `folder` (relativa a `cwd`), con sus entradas de carpeta (vosk-browser las necesita). */
export async function createTarGz(cwd: string, folder: string, outFile: string): Promise<void> {
  const tar = process.platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar'
  rmSync(outFile, { force: true })
  const child = spawn(tar, ['-czf', outFile, '-C', cwd, folder], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] })
  let stderr = ''
  child.stderr?.on('data', chunk => { stderr = (stderr + String(chunk)).slice(-2000) })
  const [code] = (await once(child, 'close')) as [number | null]
  if (code !== 0) throw new Error(`No se pudo armar el modelo (tar ${code}): ${stderr.trim()}`)
}

export interface WakeInstallOptions {
  dir?: string
  /** Solo pruebas: otro origen o archivo esperado. */
  model?: VoiceDownload
  folder?: string
  onProgress?: (progress: VoiceInstallProgress) => void
  signal?: AbortSignal
}

/** Descarga el zip (verificado), lo convierte a .tar.gz y deja registrado lo instalado. Lo temporal se borra siempre. */
export async function installWakeModel(options: WakeInstallOptions = {}): Promise<void> {
  const dir = options.dir ?? wakeDir()
  const model = options.model ?? VOSK_MODEL
  const folder = options.folder ?? VOSK_MODEL_FOLDER
  mkdirSync(dir, { recursive: true })
  const downloads = path.join(dir, 'downloads')
  const work = path.join(dir, 'tmp')
  const zip = path.join(downloads, model.name)
  try {
    await downloadVerified(model, zip, {
      signal: options.signal,
      onProgress: receivedBytes => options.onProgress?.({ file: model.name, receivedBytes, totalBytes: model.sizeBytes, index: 1, count: 1 })
    })
    options.signal?.throwIfAborted()
    await extractZip(zip, work)
    const root = path.join(work, folder)
    if (!existsSync(path.join(root, 'am', 'final.mdl')) || !existsSync(path.join(root, 'conf', 'model.conf'))) {
      throw new Error('El modelo descargado no tiene la forma esperada (am/final.mdl y conf/model.conf): se descartó.')
    }
    const partial = path.join(dir, `${WAKE_ARCHIVE}.part`)
    await createTarGz(work, folder, partial)
    const archive = path.join(dir, WAKE_ARCHIVE)
    rmSync(archive, { force: true })
    renameSync(partial, archive)
    const manifest: WakeManifest = { model: { sha256: model.sha256, archive: WAKE_ARCHIVE, archiveBytes: statSync(archive).size } }
    writeFileSync(manifestPath(dir), JSON.stringify(manifest, null, 2), 'utf8')
  } finally {
    rmSync(work, { recursive: true, force: true })
    rmSync(downloads, { recursive: true, force: true })
    rmSync(path.join(dir, `${WAKE_ARCHIVE}.part`), { force: true })
  }
}

export function uninstallWakeModel(dir = wakeDir()): void {
  rmSync(manifestPath(dir), { force: true })
  rmSync(path.join(dir, WAKE_ARCHIVE), { force: true })
}

/** La respuesta del protocolo: SOLO el modelo instalado, en su URL estable; cualquier otra cosa, 404. */
export function wakeProtocolResponse(requestUrl: string, method = 'GET', dir = wakeDir()): Response {
  const cors = { 'Access-Control-Allow-Origin': '*' }
  let url: URL
  try {
    url = new URL(requestUrl)
  } catch {
    return new Response('no', { status: 400, headers: cors })
  }
  if (method !== 'GET' || url.host !== 'wake' || url.pathname !== `/model/${WAKE_ARCHIVE}`) return new Response('no', { status: 404, headers: cors })
  const state = wakeInstallState(dir)
  if (!state.installed || !state.archive) return new Response('El detector de «oye Q» no está instalado.', { status: 404, headers: cors })
  const body = Readable.toWeb(createReadStream(state.archive)) as unknown as ReadableStream<Uint8Array>
  return new Response(body, { status: 200, headers: { ...cors, 'Content-Type': 'application/gzip', 'Content-Length': String(statSync(state.archive).size) } })
}

let schemeRegistered = false
/** DEBE correr antes de que la app este "ready" (requisito de Electron), como los otros protocolos (index.ts). */
export function registerWakeProtocolScheme(): void {
  if (schemeRegistered) return
  schemeRegistered = true
  protocol.registerSchemesAsPrivileged([
    { scheme: WAKE_PROTOCOL_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } }
  ])
}

/** Despues de "ready": la ventana principal (sesion por defecto) pide el modelo por aca. */
export function serveWakeModel(): void {
  protocol.handle(WAKE_PROTOCOL_SCHEME, request => wakeProtocolResponse(request.url, request.method))
}
