// Voz, VZ1 (docs/_experiments/cubic-interface/VZ1.md): canales del dictado local y de la lectura en voz alta.
//
// - Solo la ventana principal puede usarlos (los demas webContents de la app son vistas aisladas de terceros).
// - Un solo dictado a la vez: una transcripcion parcial nunca frena a la final (la final corta la parcial).
// - El audio llega en memoria, se valida (WAV PCM de 16 bits) y se descarta al terminar: nunca se guarda.
// - El permiso de microfono de la ventana principal se limita a audio (nunca camara ni pantalla).
import { ipcMain, powerMonitor, session, type IpcMainInvokeEvent, type WebContents } from 'electron'
import { getMainWindow, settings } from './runtime-state'
import {
  DEFAULT_WHISPER_MODEL,
  installWhisper,
  isWhisperModelId,
  testEngineScript,
  TranscribeError,
  transcribeWav,
  uninstallWhisper,
  WHISPER_ENGINE,
  whisperCommand,
  whisperInstallState
} from './voice-whisper'
import { listElevenLabsVoices, synthesizeElevenLabs } from './voice-elevenlabs'
import { installWakeModel, uninstallWakeModel, VOSK_MODEL, wakeInstallState } from './voice-wake'
import { summarizeForSpeech } from './voice-summary'
import type { VoiceSummaryResult } from '../shared/voice-conversation'
import { isAudioOnlyMediaRequest, MAX_DICTATION_MS, parseWav } from '../shared/voice'
import type {
  ElevenLabsVoice,
  VoiceInstallProgress,
  VoiceSpeakResult,
  VoiceStatus,
  VoiceTranscribeResult,
  WhisperModelId
} from '../shared/types'

/** 60 s a 16 kHz mono 16 bits, mas la cabecera y un margen. */
const MAX_WAV_BYTES = Math.ceil((MAX_DICTATION_MS / 1000) * 16000 * 2) + 64 * 1024

let installing: VoiceInstallProgress | null = null
let installController: AbortController | null = null
let current: { controller: AbortController; partial: boolean } | null = null
let speakController: AbortController | null = null

function isMainWindowSender(sender: WebContents): boolean {
  const main = getMainWindow()
  return Boolean(main && !main.isDestroyed() && main.webContents === sender)
}

function assertMainWindow(event: IpcMainInvokeEvent): void {
  if (!isMainWindowSender(event.sender)) throw new Error('Canal de voz disponible solo para la ventana principal')
}

function selectedModel(): WhisperModelId {
  const model = settings.voice?.dictationModel
  return isWhisperModelId(model) ? model : DEFAULT_WHISPER_MODEL
}

function dictationLanguage(): string {
  const language = settings.voice?.dictationLanguage
  return language === 'en' || language === 'auto' ? language : 'es'
}

export function voiceStatus(): VoiceStatus {
  const state = whisperInstallState()
  const model = selectedModel()
  const testEngine = Boolean(testEngineScript())
  const modelInstalled = state.models.find(entry => entry.id === model)?.installed ?? false
  return {
    engineInstalled: state.engineInstalled,
    engineSizeBytes: WHISPER_ENGINE.sizeBytes,
    models: state.models.map(({ id, installed, sizeBytes }) => ({ id, installed, sizeBytes })),
    model,
    ready: testEngine || (state.engineInstalled && modelInstalled),
    installing,
    ...(testEngine ? { testEngine: true } : {}),
    elevenlabsConfigured: Boolean(settings.integrations?.elevenlabs?.apiKey?.trim()),
    wakeInstalled: wakeInstallState().installed,
    wakeSizeBytes: VOSK_MODEL.sizeBytes
  }
}

/** VZ5: con la PC bloqueada, "oye Q" no escucha. La ventana se entera por aca (y al preguntar). */
let screenLocked = false
export function isScreenLocked(): boolean {
  return screenLocked
}

function sendToMain(channel: string, payload: unknown): void {
  const main = getMainWindow()
  if (main && !main.isDestroyed()) main.webContents.send(channel, payload)
}

/** VZ5: avisa a la ventana cuando se bloquea o desbloquea la sesion de Windows (despues de "ready"). */
export function watchScreenLock(): void {
  powerMonitor.on('lock-screen', () => {
    screenLocked = true
    sendToMain('voice:screenLock', { locked: true })
  })
  powerMonitor.on('unlock-screen', () => {
    screenLocked = false
    sendToMain('voice:screenLock', { locked: false })
  })
}

/** Corta lo que este en curso (al cerrar la app). */
export function stopVoice(): void {
  current?.controller.abort()
  current = null
  installController?.abort()
  speakController?.abort()
}

/** Microfono de la ventana principal: solo audio. Lo demas queda como estaba (Electron lo concede por defecto). */
export function installMediaPermissionGuard(): void {
  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
    if (permission !== 'media') return callback(true)
    const mediaTypes = (details as { mediaTypes?: string[] }).mediaTypes
    const allowed = isMainWindowSender(webContents) && isAudioOnlyMediaRequest(permission, mediaTypes)
    if (!allowed) console.warn(`[voz] permiso de medios rechazado (${(mediaTypes ?? []).join(',') || 'sin tipo'})`)
    callback(allowed)
  })
  session.defaultSession.setPermissionCheckHandler((webContents, permission, _origin, details) => {
    if (permission !== 'media') return true
    return Boolean(webContents && isMainWindowSender(webContents)) && (details as { mediaType?: string }).mediaType === 'audio'
  })
}

function toBytes(value: unknown): Uint8Array | null {
  if (value instanceof Uint8Array) return value
  if (value instanceof ArrayBuffer) return new Uint8Array(value)
  return null
}

export function registerVoiceIpc(): void {
  ipcMain.handle('voice:status', event => {
    assertMainWindow(event)
    return voiceStatus()
  })

  ipcMain.handle('voice:install', async (event, rawModel: unknown): Promise<{ ok: boolean; error?: string }> => {
    assertMainWindow(event)
    if (installing) return { ok: false, error: 'Ya hay una instalación en curso.' }
    const model = isWhisperModelId(rawModel) ? rawModel : selectedModel()
    installController = new AbortController()
    installing = { file: '', receivedBytes: 0, totalBytes: 0, index: 0, count: 0 }
    let lastSent = 0
    try {
      await installWhisper({
        model,
        signal: installController.signal,
        onProgress: progress => {
          installing = progress
          const now = Date.now()
          if (now - lastSent > 200 || progress.receivedBytes === progress.totalBytes) {
            lastSent = now
            sendToMain('voice:installProgress', progress)
          }
        }
      })
      console.log(`[voz] dictado local instalado (modelo ${model})`)
      return { ok: true }
    } catch (error) {
      const cancelled = installController.signal.aborted
      console.error('[voz] la instalacion del dictado local fallo', cancelled ? '(cancelada)' : error)
      return { ok: false, error: cancelled ? 'Instalación cancelada.' : error instanceof Error ? error.message : String(error) }
    } finally {
      installing = null
      installController = null
      sendToMain('voice:installProgress', null)
    }
  })

  // VZ5: el detector de "oye Q". Comparte el lugar de "una instalacion a la vez" y el aviso de progreso del dictado.
  ipcMain.handle('voice:wakeInstall', async (event): Promise<{ ok: boolean; error?: string }> => {
    assertMainWindow(event)
    if (installing) return { ok: false, error: 'Ya hay una instalación en curso.' }
    installController = new AbortController()
    installing = { file: VOSK_MODEL.name, receivedBytes: 0, totalBytes: VOSK_MODEL.sizeBytes, index: 1, count: 1 }
    let lastSent = 0
    try {
      await installWakeModel({
        signal: installController.signal,
        onProgress: progress => {
          installing = progress
          const now = Date.now()
          if (now - lastSent > 200 || progress.receivedBytes === progress.totalBytes) {
            lastSent = now
            sendToMain('voice:installProgress', progress)
          }
        }
      })
      console.log('[voz] detector de "oye Q" instalado')
      return { ok: true }
    } catch (error) {
      const cancelled = installController.signal.aborted
      console.error('[voz] la instalacion del detector de "oye Q" fallo', cancelled ? '(cancelada)' : error)
      return { ok: false, error: cancelled ? 'Instalación cancelada.' : error instanceof Error ? error.message : String(error) }
    } finally {
      installing = null
      installController = null
      sendToMain('voice:installProgress', null)
    }
  })

  ipcMain.handle('voice:wakeUninstall', event => {
    assertMainWindow(event)
    if (installing) return { ok: false, error: 'Hay una instalación en curso.' }
    uninstallWakeModel()
    return { ok: true }
  })

  ipcMain.handle('voice:screenLocked', event => {
    assertMainWindow(event)
    return screenLocked
  })

  // Mientras "oye Q" esta prendido, la ventana minimizada no frena sus temporizadores: Chromium los limita a uno por
  // segundo en una pagina oculta y, despues de 5 minutos, a uno por minuto; la cuenta de 2 s de la conversacion
  // tardaria hasta un minuto. Apagado "oye Q", vuelve el freno de siempre.
  ipcMain.handle('voice:wakeBackground', (event, active: unknown) => {
    assertMainWindow(event)
    event.sender.setBackgroundThrottling(active !== true)
    return true
  })

  ipcMain.handle('voice:cancelInstall', event => {
    assertMainWindow(event)
    installController?.abort()
    return { ok: true }
  })

  ipcMain.handle('voice:uninstall', event => {
    assertMainWindow(event)
    if (installing) return { ok: false, error: 'Hay una instalación en curso.' }
    current?.controller.abort()
    uninstallWhisper()
    return { ok: true }
  })

  ipcMain.handle('voice:transcribe', async (event, payload: { wav?: unknown; partial?: unknown }): Promise<VoiceTranscribeResult> => {
    assertMainWindow(event)
    const partial = payload?.partial === true
    const wav = toBytes(payload?.wav)
    const info = wav && wav.length <= MAX_WAV_BYTES ? parseWav(wav) : null
    // El renderer corta a los 60 s (lo revisa cada 150 ms): medio segundo de margen, no mas.
    if (!wav || !info || info.sampleRate !== 16000 || info.channels !== 1 || info.durationMs > MAX_DICTATION_MS + 500) {
      return { ok: false, code: 'invalid-audio', error: 'Audio inválido (se espera WAV PCM mono de 16 kHz y hasta 60 s).' }
    }
    if (current) {
      if (partial || !current.partial) return { ok: false, code: 'busy', error: 'Hay una transcripción en curso.' }
      current.controller.abort() // la final reemplaza a la parcial
    }
    const command = whisperCommand(selectedModel(), dictationLanguage())
    if (!command) return { ok: false, code: 'not-installed', error: 'El dictado local no está instalado (Configuración > Voz).' }
    const mine = { controller: new AbortController(), partial }
    current = mine
    const started = Date.now()
    try {
      const text = await transcribeWav(wav, { language: dictationLanguage(), command, signal: mine.controller.signal })
      return { ok: true, text, ms: Date.now() - started }
    } catch (error) {
      if (error instanceof TranscribeError) return { ok: false, code: error.code, error: error.message }
      return { ok: false, code: 'failed', error: `No se pudo iniciar el motor de dictado: ${error instanceof Error ? error.message : String(error)}` }
    } finally {
      if (current === mine) current = null
    }
  })

  ipcMain.handle('voice:cancelTranscription', event => {
    assertMainWindow(event)
    current?.controller.abort()
    return { ok: true }
  })

  ipcMain.handle('voice:speak', async (event, rawText: unknown): Promise<VoiceSpeakResult> => {
    assertMainWindow(event)
    const text = typeof rawText === 'string' ? rawText : ''
    const apiKey = settings.integrations?.elevenlabs?.apiKey ?? ''
    speakController?.abort()
    const controller = new AbortController()
    speakController = controller
    try {
      const audio = await synthesizeElevenLabs({
        apiKey,
        voiceId: settings.voice?.elevenlabsVoiceId ?? '',
        modelId: settings.voice?.elevenlabsModelId,
        text,
        signal: controller.signal
      })
      return { ok: true, audio, mime: 'audio/mpeg' }
    } catch (error) {
      return { ok: false, error: controller.signal.aborted ? 'Lectura cancelada.' : error instanceof Error ? error.message : String(error) }
    } finally {
      if (speakController === controller) speakController = null
    }
  })

  ipcMain.handle('voice:cancelSpeak', event => {
    assertMainWindow(event)
    speakController?.abort()
    return { ok: true }
  })

  // VZ2: resumen hablado de una respuesta larga. main recorta la prosa (el codigo nunca sale) y elige solo el modelo
  // barato de Configuracion; el chat de Q no sale (voice-summary.ts).
  ipcMain.handle('voice:summarize', async (event, payload: { chatId?: unknown; markdown?: unknown }): Promise<VoiceSummaryResult> => {
    assertMainWindow(event)
    const chatId = typeof payload?.chatId === 'string' ? payload.chatId : ''
    const markdown = typeof payload?.markdown === 'string' ? payload.markdown : ''
    if (!chatId || !markdown.trim()) return { ok: false, code: 'empty', error: 'No hay texto para resumir.' }
    return summarizeForSpeech({ chatId, markdown, settings })
  })

  ipcMain.handle('voice:elevenlabsVoices', async (event): Promise<{ ok: true; voices: ElevenLabsVoice[] } | { ok: false; error: string }> => {
    assertMainWindow(event)
    try {
      return { ok: true, voices: await listElevenLabsVoices({ apiKey: settings.integrations?.elevenlabs?.apiKey ?? '' }) }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  })
}
