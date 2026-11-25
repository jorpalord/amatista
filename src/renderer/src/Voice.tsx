// Voz, VZ1 (docs/_experiments/cubic-interface/VZ1.md): dictado al chat de frente y lectura de respuestas.
//
// Dictado:
// - El microfono esta apagado por defecto y solo se abre mientras se dicta: pulsar y mantener el boton (se suelta
//   para terminar), o un toque para abrirlo y otro para cerrarlo; Ctrl+Shift+Espacio hace lo mismo con el teclado.
//   Escape descarta. Al terminar se cortan las pistas del microfono (se apaga el indicador del sistema).
// - El audio vive en memoria: se reduce a 16 kHz, se manda a main como WAV y se descarta. Nunca se guarda.
// - Mientras se habla se ve una transcripcion parcial. La final se inserta en el composer, editable: nunca se envia.
// - Si el panel deja de estar de frente (o se cierra), el dictado se descarta.
// Lectura:
// - Lee una respuesta sin codigo, diffs ni tablas (speakableText). Con las voces del sistema todo queda en la PC;
//   con ElevenLabs sale solo el texto que se lee. Una sola lectura a la vez en toda la ventana.
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactElement } from 'react'
import type { AppSettings, ElevenLabsVoice, VoiceInstallProgress, VoiceSettings, VoiceStatus, WhisperModelId } from '../../shared/types'
import {
  DEFAULT_ELEVENLABS_MODEL,
  ELEVENLABS_MODELS,
  encodeWav,
  formatDictationClock,
  HOLD_THRESHOLD_MS,
  joinChunks,
  MAX_DICTATION_MS,
  PARTIAL_INTERVAL_MS,
  resampleTo16k,
  rms,
  SILENCE_RMS,
  speakableText,
  splitForSpeech
} from '../../shared/voice'

const api = (): Window['universalAgent'] => window.universalAgent

// ---------------------------------------------------------------------------------------------------------------
// Captura del microfono

const WORKLET_SOURCE = `
class AmatistaPcmCapture extends AudioWorkletProcessor {
  constructor() { super(); this.buffer = new Float32Array(2048); this.length = 0 }
  process(inputs) {
    const channel = inputs[0] && inputs[0][0]
    if (channel) {
      for (let i = 0; i < channel.length; i++) {
        this.buffer[this.length++] = channel[i]
        if (this.length === this.buffer.length) { this.port.postMessage(this.buffer.slice(0)); this.length = 0 }
      }
    }
    return true
  }
}
registerProcessor('amatista-pcm-capture', AmatistaPcmCapture)
`

export interface OpenMicrophone {
  sampleRate: number
  /** Corta las pistas (se apaga el indicador del sistema) y suelta el grafo de audio. */
  stop: () => void
}

/** Abre el microfono (solo audio) y entrega cada tramo a la frecuencia del sistema. Lo usan el dictado y VZ2. */
export async function openMicrophone(onFrame: (data: Float32Array) => void): Promise<OpenMicrophone> {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    video: false
  })
  let context: AudioContext | null = null
  try {
    context = new AudioContext()
    const source = context.createMediaStreamSource(stream)
    const sink = context.createGain()
    sink.gain.value = 0
    sink.connect(context.destination)
    let capture: AudioNode
    try {
      const url = URL.createObjectURL(new Blob([WORKLET_SOURCE], { type: 'application/javascript' }))
      try {
        await context.audioWorklet.addModule(url)
      } finally {
        URL.revokeObjectURL(url)
      }
      const worklet = new AudioWorkletNode(context, 'amatista-pcm-capture', { channelCount: 1, channelCountMode: 'explicit' })
      worklet.port.onmessage = event => onFrame(event.data as Float32Array)
      capture = worklet
    } catch {
      // Sin AudioWorklet: el procesador clasico (mismo resultado, en el hilo principal).
      const processor = context.createScriptProcessor(4096, 1, 1)
      processor.onaudioprocess = event => onFrame(event.inputBuffer.getChannelData(0).slice(0))
      capture = processor
    }
    source.connect(capture)
    capture.connect(sink)
    if (context.state === 'suspended') await context.resume()
    const opened = context
    const nodes = [source, capture, sink]
    return {
      sampleRate: opened.sampleRate,
      stop: () => {
        stream.getTracks().forEach(track => track.stop())
        for (const node of nodes) {
          try {
            node.disconnect()
          } catch {
            // ya desconectado
          }
        }
        void opened.close().catch(() => undefined)
      }
    }
  } catch (error) {
    stream.getTracks().forEach(track => track.stop())
    void context?.close()
    throw error
  }
}

/** Graba el microfono a la frecuencia del sistema; `snapshot()` lo entrega como WAV de 16 kHz (solo en memoria). */
export class DictationRecorder {
  private chunks: Float32Array[] = []
  private samples = 0
  /** Nivel del ultimo tramo y el mayor visto (0 a 1). */
  level = 0
  peak = 0

  private constructor(private readonly mic: OpenMicrophone) {}

  get durationMs(): number {
    return (this.samples / this.mic.sampleRate) * 1000
  }

  static async start(): Promise<DictationRecorder> {
    let recorder: DictationRecorder | null = null
    const mic = await openMicrophone(data => recorder?.push(data))
    recorder = new DictationRecorder(mic)
    return recorder
  }

  private push(data: Float32Array): void {
    this.chunks.push(data)
    this.samples += data.length
    this.level = rms(data)
    if (this.level > this.peak) this.peak = this.level
  }

  snapshot(): Uint8Array {
    return encodeWav(resampleTo16k(joinChunks(this.chunks), this.mic.sampleRate))
  }

  /** Corta el microfono y suelta el audio. */
  stop(): void {
    this.mic.stop()
    this.chunks = []
  }
}

// VZ2: un solo uso del microfono a la vez en toda la ventana. Quien lo abre (un dictado o una conversacion) avisa, y
// los demas se cierran: una conversacion abierta en otro panel no puede escuchar (ni mandar) lo que se dicta aca.
const micClaimListeners = new Set<(owner: object) => void>()

export function onMicClaimed(listener: (owner: object) => void): () => void {
  micClaimListeners.add(listener)
  return () => micClaimListeners.delete(listener)
}

export function claimMic(owner: object): void {
  micClaimListeners.forEach(listener => listener(owner))
}

// VZ5: cuantos dictados hay en curso. Mientras haya alguno, el microfono de "oye Q" se cierra (WakeWord.tsx).
let dictationsInCourse = 0
const dictationListeners = new Set<() => void>()

function markDictation(delta: number): void {
  dictationsInCourse = Math.max(0, dictationsInCourse + delta)
  dictationListeners.forEach(listener => listener())
}

export function useAnyDictationActive(): boolean {
  return useSyncExternalStore(
    listener => {
      dictationListeners.add(listener)
      return () => dictationListeners.delete(listener)
    },
    () => dictationsInCourse > 0
  )
}

export function micErrorText(error: unknown): string {
  const name = error instanceof DOMException ? error.name : ''
  if (name === 'NotAllowedError' || name === 'SecurityError') return 'Sin permiso para usar el micrófono (Windows: Configuración > Privacidad > Micrófono).'
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return 'No se encontró ningún micrófono.'
  if (name === 'NotReadableError') return 'El micrófono está en uso por otra aplicación o bloqueado.'
  return `No se pudo abrir el micrófono: ${error instanceof Error ? error.message : String(error)}`
}

// ---------------------------------------------------------------------------------------------------------------
// Dictado

export type DictationPhase = 'idle' | 'starting' | 'recording' | 'transcribing'

export interface DictationView {
  phase: DictationPhase
  elapsedMs: number
  level: number
  partial: string
  notice: string | null
  error: boolean
}

const IDLE_VIEW: DictationView = { phase: 'idle', elapsedMs: 0, level: 0, partial: '', notice: null, error: false }

export interface Dictation {
  view: DictationView
  start: () => Promise<void>
  finish: () => Promise<void>
  cancel: () => void
  toggle: () => void
}

/** Estado y acciones del dictado de un panel. `blocked` (el panel no esta de frente) descarta lo que este en curso. */
export function useDictation(onText: (text: string) => void, blocked: boolean): Dictation {
  const [view, setView] = useState<DictationView>(IDLE_VIEW)
  const phase = useRef<DictationPhase>('idle')
  const recorder = useRef<DictationRecorder | null>(null)
  const session = useRef(0)
  const timers = useRef<number[]>([])
  const partialInFlight = useRef(false)
  const pendingFinish = useRef(false)
  const hitMax = useRef(false)
  const micOwner = useRef({})
  const onTextRef = useRef(onText)
  onTextRef.current = onText
  const blockedRef = useRef(blocked)
  blockedRef.current = blocked
  // VZ5: un dictado en curso pone en pausa "oye Q".
  const dictating = view.phase !== 'idle'
  useEffect(() => {
    if (!dictating) return
    markDictation(1)
    return () => markDictation(-1)
  }, [dictating])

  const release = useCallback((): void => {
    timers.current.forEach(timer => window.clearInterval(timer))
    timers.current = []
    recorder.current?.stop()
    recorder.current = null
  }, [])

  const settle = useCallback((patch: Partial<DictationView>): void => {
    phase.current = 'idle'
    setView({ ...IDLE_VIEW, ...patch })
  }, [])

  const cancel = useCallback((): void => {
    if (phase.current === 'idle') return
    session.current++
    release()
    void api().voiceCancelTranscription()
    settle({ notice: 'Dictado descartado: no se insertó nada.' })
  }, [release, settle])

  const finish = useCallback(async (): Promise<void> => {
    if (phase.current === 'starting') {
      pendingFinish.current = true
      return
    }
    const current = recorder.current
    if (phase.current !== 'recording' || !current) return
    const id = session.current
    const duration = current.durationMs
    const peak = current.peak
    const wav = current.snapshot()
    release()
    if (duration < 300 || peak < SILENCE_RMS) {
      settle({ notice: 'No se escuchó nada: no se transcribió.' })
      return
    }
    phase.current = 'transcribing'
    setView(previous => ({ ...previous, phase: 'transcribing', level: 0 }))
    const result = await api().voiceTranscribe(wav, false)
    if (id !== session.current) return
    const maxNote = hitMax.current ? ` Se cortó a los ${MAX_DICTATION_MS / 1000} s.` : ''
    if (result.ok && result.text) {
      onTextRef.current(result.text)
      settle({ notice: maxNote ? maxNote.trim() : null })
    } else if (result.ok) {
      settle({ notice: `No se entendió nada.${maxNote}` })
    } else if (result.code === 'cancelled') {
      settle({})
    } else {
      settle({ notice: result.error, error: true })
    }
  }, [release, settle])

  const start = useCallback(async (): Promise<void> => {
    if (phase.current !== 'idle' || blockedRef.current) return
    const id = ++session.current
    pendingFinish.current = false
    hitMax.current = false
    claimMic(micOwner.current) // VZ2: una conversacion abierta en otro panel se cierra
    stopReading()
    phase.current = 'starting'
    setView({ ...IDLE_VIEW, phase: 'starting' })
    const status = await api().voiceStatus().catch(() => null)
    if (id !== session.current) return
    if (!status?.ready) {
      settle({ notice: 'El dictado local no está instalado: Configuración > Voz.', error: true })
      return
    }
    let opened: DictationRecorder
    try {
      opened = await DictationRecorder.start()
    } catch (error) {
      if (id === session.current) settle({ notice: micErrorText(error), error: true })
      return
    }
    if (id !== session.current) {
      opened.stop()
      return
    }
    recorder.current = opened
    phase.current = 'recording'
    setView(previous => ({ ...previous, phase: 'recording' }))
    timers.current.push(window.setInterval(() => {
      const live = recorder.current
      if (!live) return
      setView(previous => ({ ...previous, elapsedMs: live.durationMs, level: live.level }))
      if (live.durationMs >= MAX_DICTATION_MS) {
        hitMax.current = true
        void finish()
      }
    }, 150))
    timers.current.push(window.setInterval(() => {
      const live = recorder.current
      if (!live || partialInFlight.current || live.durationMs < 1000) return
      partialInFlight.current = true
      void api().voiceTranscribe(live.snapshot(), true)
        .then(result => {
          if (id === session.current && phase.current === 'recording' && result.ok) setView(previous => ({ ...previous, partial: result.text }))
        })
        .catch(() => undefined)
        .finally(() => { partialInFlight.current = false })
    }, PARTIAL_INTERVAL_MS))
    if (pendingFinish.current) void finish()
  }, [finish, settle])

  const toggle = useCallback((): void => {
    if (phase.current === 'idle') void start()
    else if (phase.current === 'recording' || phase.current === 'starting') void finish()
  }, [finish, start])

  // Fuera del frente (o al cerrar el panel) el microfono no queda abierto.
  useEffect(() => {
    if (blocked) cancel()
  }, [blocked, cancel])
  // VZ2: si otro panel abre el microfono (dictado o conversacion), este dictado se descarta.
  useEffect(() => onMicClaimed(owner => {
    if (owner !== micOwner.current) cancel()
  }), [cancel])
  useEffect(() => () => {
    session.current++
    release()
    if (phase.current !== 'idle') void api().voiceCancelTranscription()
  }, [release])

  // Un aviso se borra solo.
  useEffect(() => {
    if (view.phase !== 'idle' || !view.notice) return
    const timer = window.setTimeout(() => setView(previous => (previous.phase === 'idle' ? { ...previous, notice: null, error: false } : previous)), 6000)
    return () => window.clearTimeout(timer)
  }, [view.phase, view.notice])

  return { view, start, finish, cancel, toggle }
}

/** Boton del microfono: pulsar y mantener para hablar; un toque lo deja abierto hasta el proximo toque. */
export function MicButton({ dictation, disabled }: { dictation: Dictation; disabled?: boolean }): ReactElement {
  const press = useRef<{ at: number; consumed: boolean } | null>(null)
  const { phase } = dictation.view
  const open = phase === 'recording' || phase === 'starting'
  const release = (): void => {
    const current = press.current
    press.current = null
    if (!current || current.consumed) return
    if (performance.now() - current.at >= HOLD_THRESHOLD_MS) void dictation.finish()
  }
  return (
    <button
      type="button"
      className={open ? 'mic-btn mic-btn-live' : phase === 'transcribing' ? 'mic-btn mic-btn-busy' : 'mic-btn'}
      disabled={disabled || phase === 'transcribing'}
      aria-pressed={open}
      aria-label={open ? 'Terminar el dictado' : 'Dictar (mantener para hablar)'}
      title={open ? 'Terminar el dictado (Esc lo descarta)' : 'Dictar: mantener para hablar, o un toque para abrir y otro para cerrar (Ctrl+Shift+Espacio)'}
      onPointerDown={event => {
        if (event.button !== 0) return
        event.preventDefault() // el foco se queda en el composer
        event.currentTarget.setPointerCapture(event.pointerId)
        if (open) {
          press.current = { at: performance.now(), consumed: true }
          void dictation.finish()
          return
        }
        press.current = { at: performance.now(), consumed: false }
        void dictation.start()
      }}
      onPointerUp={release}
      onPointerCancel={release}
      // Si el boton pierde el puntero sin un pointerup (la ventana pierde el foco mientras se mantiene, por ejemplo),
      // cuenta como soltar: un dictado "mantenido" nunca queda abierto sin nadie manteniendolo.
      onLostPointerCapture={release}
      onKeyDown={event => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          if (!event.repeat) dictation.toggle()
        }
      }}
    >
      <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
        <path fill="currentColor" d="M12 14a3 3 0 0 0 3-3V5a3 3 0 0 0-6 0v6a3 3 0 0 0 3 3Zm5-3a5 5 0 0 1-10 0H5a7 7 0 0 0 6 6.92V21h2v-3.08A7 7 0 0 0 19 11h-2Z" />
      </svg>
    </button>
  )
}

/** Indicador del dictado: siempre visible mientras el microfono esta abierto. */
export function DictationStatus({ view }: { view: DictationView }): ReactElement | null {
  if (view.phase === 'idle' && !view.notice) return null
  const levelStyle = { '--mic-level': String(Math.min(1, view.level * 8)) } as CSSProperties
  return (
    <div className={view.phase === 'recording' ? 'dictation-status dictation-live' : 'dictation-status'} role="status" aria-live="polite">
      {view.phase === 'starting' && <span>Abriendo el micrófono…</span>}
      {view.phase === 'recording' && (
        <>
          <span className="mic-live-dot" style={levelStyle} aria-hidden="true" />
          <strong>Micrófono abierto</strong>
          <span className="dictation-clock">{formatDictationClock(view.elapsedMs)}</span>
          <span className="dictation-hint">Soltar o tocar el micrófono termina · Esc descarta</span>
        </>
      )}
      {view.phase === 'transcribing' && <span>Transcribiendo…</span>}
      {view.partial && view.phase !== 'idle' && <span className="dictation-partial">{view.partial}</span>}
      {view.notice && <span className={view.error ? 'dictation-notice dictation-error' : 'dictation-notice'}>{view.notice}</span>}
    </div>
  )
}

// ---------------------------------------------------------------------------------------------------------------
// Lectura en voz alta (una sola a la vez en toda la ventana)

export interface ReaderState {
  messageId: string | null
  status: 'idle' | 'loading' | 'speaking'
  error: { messageId: string; text: string } | null
}

let readerState: ReaderState = { messageId: null, status: 'idle', error: null }
const readerListeners = new Set<() => void>()
let readToken = 0
let currentAudio: HTMLAudioElement | null = null

// VZ2: lo que se leyo ultimo y desde cuando suena, para interrumpir la lectura y reconocer su eco en el microfono.
let lastSpokenText = ''
let speakingSince: number | null = null
let readingEndedAt = Number.NEGATIVE_INFINITY

function setReader(next: ReaderState): void {
  if (next.status === 'speaking' && readerState.status !== 'speaking') speakingSince = performance.now()
  if (next.status !== 'speaking' && readerState.status === 'speaking') {
    speakingSince = null
    readingEndedAt = performance.now()
  }
  readerState = next
  readerListeners.forEach(listener => listener())
}

/** VZ2: si suena una lectura (y hace cuanto), cuanto hace que termino la ultima y que texto era. */
export function readingSnapshot(): { speakingMs: number | null; msSinceEnd: number; lastSpokenText: string } {
  const now = performance.now()
  return { speakingMs: speakingSince === null ? null : now - speakingSince, msSinceEnd: now - readingEndedAt, lastSpokenText }
}

export function useReader(): ReaderState {
  return useSyncExternalStore(
    listener => {
      readerListeners.add(listener)
      return () => readerListeners.delete(listener)
    },
    () => readerState
  )
}

/** Corta la lectura en curso (y el pedido a ElevenLabs, si hay uno). */
export function stopReading(): void {
  readToken++
  window.speechSynthesis?.cancel()
  if (currentAudio) {
    currentAudio.pause()
    currentAudio.removeAttribute('src')
    currentAudio = null
  }
  void api().voiceCancelSpeak?.()
  if (readerState.status !== 'idle') setReader({ messageId: null, status: 'idle', error: null })
}

function loadSystemVoices(): Promise<SpeechSynthesisVoice[]> {
  const synth = window.speechSynthesis
  if (!synth) return Promise.resolve([])
  const voices = synth.getVoices()
  if (voices.length > 0) return Promise.resolve(voices)
  return new Promise(resolve => {
    const done = (): void => {
      synth.removeEventListener('voiceschanged', done)
      resolve(synth.getVoices())
    }
    synth.addEventListener('voiceschanged', done)
    window.setTimeout(done, 1500)
  })
}

export function pickSystemVoice(voices: SpeechSynthesisVoice[], name?: string): SpeechSynthesisVoice | null {
  return voices.find(voice => voice.name === name) ?? voices.find(voice => voice.lang.toLowerCase().startsWith('es')) ?? voices.find(voice => voice.default) ?? voices[0] ?? null
}

function readRate(voice?: VoiceSettings): number {
  const rate = voice?.readRate
  return typeof rate === 'number' && Number.isFinite(rate) ? Math.max(0.7, Math.min(1.6, rate)) : 1
}

async function readWithSystem(chunks: string[], token: number, messageId: string, voice?: VoiceSettings): Promise<void> {
  const synth = window.speechSynthesis
  if (!synth) throw new Error('Este equipo no tiene voces del sistema.')
  const chosen = pickSystemVoice(await loadSystemVoices(), voice?.systemVoiceName)
  for (const chunk of chunks) {
    if (token !== readToken) return
    await new Promise<void>((resolve, reject) => {
      const utterance = new SpeechSynthesisUtterance(chunk)
      if (chosen) {
        utterance.voice = chosen
        utterance.lang = chosen.lang
      } else {
        utterance.lang = 'es-ES'
      }
      utterance.rate = readRate(voice)
      utterance.onstart = () => {
        if (token === readToken) setReader({ messageId, status: 'speaking', error: null })
      }
      utterance.onend = () => resolve()
      utterance.onerror = event => (event.error === 'canceled' || event.error === 'interrupted' ? resolve() : reject(new Error(`La voz del sistema falló (${event.error}).`)))
      synth.speak(utterance)
    })
  }
}

function playAudio(audio: Uint8Array, mime: string, token: number, messageId: string): Promise<void> {
  const url = URL.createObjectURL(new Blob([new Uint8Array(audio)], { type: mime }))
  const element = new Audio(url)
  currentAudio = element
  return new Promise<void>((resolve, reject) => {
    element.onended = () => resolve()
    element.onpause = () => {
      if (token !== readToken) resolve()
    }
    element.onerror = () => (token !== readToken ? resolve() : reject(new Error('No se pudo reproducir el audio de ElevenLabs.')))
    element.onplaying = () => {
      if (token === readToken) setReader({ messageId, status: 'speaking', error: null })
    }
    element.play().catch(error => (token !== readToken ? resolve() : reject(error instanceof Error ? error : new Error(String(error)))))
  }).finally(() => {
    URL.revokeObjectURL(url)
    if (currentAudio === element) currentAudio = null
  })
}

async function readWithElevenLabs(chunks: string[], token: number, messageId: string): Promise<void> {
  let next: ReturnType<Window['universalAgent']['voiceSpeak']> | null = api().voiceSpeak(chunks[0])
  for (let i = 0; i < chunks.length && next; i++) {
    const result = await next
    if (token !== readToken) return
    if (!result.ok) throw new Error(result.error)
    next = i + 1 < chunks.length ? api().voiceSpeak(chunks[i + 1]) : null // el tramo siguiente se pide mientras suena este
    await playAudio(result.audio, result.mime, token, messageId)
  }
}

/** Lee una respuesta en voz alta (sin codigo, diffs ni tablas). Reemplaza a la lectura anterior. */
export async function readAloud(messageId: string, markdown: string, voice?: VoiceSettings): Promise<void> {
  stopReading()
  const token = ++readToken
  const chunks = splitForSpeech(speakableText(markdown).text)
  if (chunks.length === 0) return
  lastSpokenText = chunks.join(' ')
  setReader({ messageId, status: 'loading', error: null })
  try {
    if (voice?.readEngine === 'elevenlabs') await readWithElevenLabs(chunks, token, messageId)
    else await readWithSystem(chunks, token, messageId, voice)
    if (token === readToken) setReader({ messageId: null, status: 'idle', error: null })
  } catch (error) {
    if (token === readToken) setReader({ messageId: null, status: 'idle', error: { messageId, text: error instanceof Error ? error.message : String(error) } })
  }
}

/** Boton "Leer" de una respuesta: la lee o corta su lectura. */
export function SpeakButton({ messageId, text, voice }: { messageId: string; text: string; voice?: VoiceSettings }): ReactElement {
  const reader = useReader()
  const mine = reader.messageId === messageId
  const error = reader.error?.messageId === messageId ? reader.error.text : null
  return (
    <>
      <button
        type="button"
        className={mine ? 'message-action-btn speak-btn speak-btn-live' : 'message-action-btn speak-btn'}
        title={mine ? 'Detener la lectura' : 'Leer en voz alta (sin el código)'}
        aria-label={mine ? 'Detener la lectura' : 'Leer en voz alta'}
        aria-pressed={mine}
        onClick={() => (mine ? stopReading() : void readAloud(messageId, text, voice))}
      >
        {mine ? (reader.status === 'loading' ? '…' : '■') : '🔊'}
      </button>
      {error && <span className="voice-read-error" role="alert">{error}</span>}
    </>
  )
}

// ---------------------------------------------------------------------------------------------------------------
// Configuracion > Voz

export function useVoiceStatus(): { status: VoiceStatus | null; progress: VoiceInstallProgress | null; refresh: () => void } {
  const [status, setStatus] = useState<VoiceStatus | null>(null)
  const [progress, setProgress] = useState<VoiceInstallProgress | null>(null)
  const refresh = useCallback((): void => {
    void api().voiceStatus().then(next => {
      setStatus(next)
      setProgress(next.installing)
    }).catch(() => undefined)
  }, [])
  useEffect(() => {
    refresh()
    return api().onVoiceInstallProgress(next => {
      setProgress(next)
      if (!next) refresh()
    })
  }, [refresh])
  return { status, progress, refresh }
}

function megabytes(bytes: number): string {
  return `${(bytes / 1_000_000).toLocaleString('es-CR', { maximumFractionDigits: bytes < 10_000_000 ? 1 : 0 })} MB`
}

const MODEL_LABEL: Record<WhisperModelId, string> = {
  'small-q5_1': 'small (recomendado)',
  base: 'base (más rápido, más errores)'
}

export function VoiceSettingsSection({
  settings,
  mutateSettings,
  setNotice
}: {
  settings: AppSettings
  mutateSettings: (updater: (current: AppSettings) => AppSettings, save?: boolean) => void
  setNotice: (text: string) => void
}): ReactElement {
  const { status, progress, refresh } = useVoiceStatus()
  const voice = settings.voice ?? {}
  const model: WhisperModelId = voice.dictationModel ?? 'small-q5_1'
  const [keyDraft, setKeyDraft] = useState(settings.integrations?.elevenlabs?.apiKey ?? '')
  const [voices, setVoices] = useState<ElevenLabsVoice[]>([])
  const [systemVoices, setSystemVoices] = useState<SpeechSynthesisVoice[]>([])
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    void loadSystemVoices().then(setSystemVoices)
  }, [])

  const setVoice = (patch: Partial<VoiceSettings>): void => {
    mutateSettings(current => ({ ...current, voice: { ...current.voice, ...patch } }), true)
  }

  const modelState = status?.models.find(entry => entry.id === model)
  const pending: Array<{ name: string; host: string; size: number }> = []
  if (status && !status.engineInstalled) pending.push({ name: 'whisper-bin-x64.zip (motor, v1.9.5)', host: 'github.com/ggml-org/whisper.cpp', size: status.engineSizeBytes })
  if (modelState && !modelState.installed) pending.push({ name: `modelo ${model}`, host: 'huggingface.co/ggerganov/whisper.cpp', size: modelState.sizeBytes })

  async function install(): Promise<void> {
    if (pending.length === 0) return
    const total = pending.reduce((sum, item) => sum + item.size, 0)
    const lines = pending.map(item => `- ${item.name}: ${megabytes(item.size)}, de ${item.host}`).join('\n')
    if (!window.confirm(`Se van a descargar (${megabytes(total)} en total), dentro de la carpeta de datos de Amatista:\n\n${lines}\n\nCada archivo se verifica con su SHA-256; uno distinto se descarta. ¿Descargar?`)) return
    setBusy(true)
    const result = await api().voiceInstall(model)
    setBusy(false)
    refresh()
    setNotice(result.ok ? 'Dictado local instalado.' : `No se pudo instalar el dictado local: ${result.error ?? 'error desconocido'}`)
  }

  // VZ5: el detector de "oye Q".
  async function installWake(): Promise<void> {
    if (!status) return
    const confirmText =
      `Se va a descargar (${megabytes(status.wakeSizeBytes)}), dentro de la carpeta de datos de Amatista:\n\n` +
      '- vosk-model-small-es-0.42.zip (detector de «oye Q», Vosk, licencia Apache-2.0), de alphacephei.com\n\n' +
      'Se verifica con su SHA-256; uno distinto se descarta. ¿Descargar?'
    if (!window.confirm(confirmText)) return
    setBusy(true)
    const result = await api().voiceWakeInstall()
    setBusy(false)
    refresh()
    setNotice(result.ok ? 'Detector de «oye Q» instalado: prendelo con la casilla.' : `No se pudo instalar el detector de «oye Q»: ${result.error ?? 'error desconocido'}`)
  }

  async function uninstallWake(): Promise<void> {
    if (!window.confirm('Se borra el detector de «oye Q» y se apaga. ¿Seguir?')) return
    setVoice({ wakeWord: false })
    const result = await api().voiceWakeUninstall()
    refresh()
    setNotice(result.ok ? 'Detector de «oye Q» quitado.' : `No se pudo quitar: ${result.error ?? ''}`)
  }

  async function uninstall(): Promise<void> {
    if (!window.confirm('Se borran el motor y los modelos del dictado local. ¿Seguir?')) return
    const result = await api().voiceUninstall()
    refresh()
    setNotice(result.ok ? 'Dictado local quitado.' : `No se pudo quitar: ${result.error ?? ''}`)
  }

  function saveKey(): void {
    const trimmed = keyDraft.trim()
    mutateSettings(current => ({
      ...current,
      integrations: { ...current.integrations, elevenlabs: trimmed ? { apiKey: trimmed } : undefined }
    }), true)
    setNotice(trimmed ? 'API key de ElevenLabs guardada.' : 'API key de ElevenLabs eliminada.')
    window.setTimeout(refresh, 300)
  }

  async function loadVoices(): Promise<void> {
    const result = await api().voiceElevenLabsVoices()
    if (!result.ok) {
      setNotice(`ElevenLabs: ${result.error}`)
      return
    }
    setVoices(result.voices)
    if (!voice.elevenlabsVoiceId && result.voices[0]) setVoice({ elevenlabsVoiceId: result.voices[0].voiceId, elevenlabsVoiceName: result.voices[0].name })
    setNotice(`${result.voices.length} voces de ElevenLabs disponibles.`)
  }

  const keySaved = Boolean(settings.integrations?.elevenlabs?.apiKey)
  const keyUnreadable = Boolean(settings.integrations?.elevenlabs?.apiKeyUnreadable && !keySaved)
  const percent = progress && progress.totalBytes > 0 ? Math.floor((progress.receivedBytes / progress.totalBytes) * 100) : 0

  return (
    <div className="voice-settings">
      <h4>Dictado (voz a texto)</h4>
      <p className="settings-hint">
        Botón del micrófono en el composer, o Ctrl+Shift+Espacio: mantener para hablar, o un toque para abrir y otro para
        cerrar. Se transcribe en esta PC con Whisper: el audio no sale de la PC ni se guarda. El texto queda en el composer
        para corregirlo; nunca se envía solo.
      </p>
      <p className="settings-hint voice-install-state" data-voice-ready={status?.ready ? 'true' : 'false'}>
        {progress && progress.count > 0
          ? `Descargando ${progress.file}: ${percent} % (${progress.index} de ${progress.count})`
          : status?.testEngine
            ? 'Motor de prueba activo (solo pruebas).'
            : status?.ready
              ? `Instalado, modelo ${model}.`
              : status
                ? `No instalado${status.engineInstalled ? ': falta el modelo elegido' : ''}.`
                : 'Consultando…'}
      </p>
      <div className="settings-actions-row">
        <label className="voice-field">
          Modelo
          <select value={model} onChange={event => setVoice({ dictationModel: event.target.value as WhisperModelId })}>
            {(status?.models ?? []).map(entry => (
              <option key={entry.id} value={entry.id}>
                {MODEL_LABEL[entry.id]} · {megabytes(entry.sizeBytes)}{entry.installed ? ' · instalado' : ''}
              </option>
            ))}
          </select>
        </label>
        <label className="voice-field">
          Idioma
          <select value={voice.dictationLanguage ?? 'es'} onChange={event => setVoice({ dictationLanguage: event.target.value as VoiceSettings['dictationLanguage'] })}>
            <option value="es">Español</option>
            <option value="en">Inglés</option>
            <option value="auto">Detectar</option>
          </select>
        </label>
      </div>
      <div className="settings-actions-row">
        {progress && progress.count > 0 ? (
          <button onClick={() => void api().voiceCancelInstall()}>Cancelar la descarga</button>
        ) : (
          <>
            {pending.length > 0 && (
              <button disabled={busy} onClick={() => void install()}>
                Instalar dictado local ({megabytes(pending.reduce((sum, item) => sum + item.size, 0))})
              </button>
            )}
            {status && (status.engineInstalled || status.models.some(entry => entry.installed)) && (
              <button disabled={busy} onClick={() => void uninstall()}>Quitar dictado local</button>
            )}
          </>
        )}
      </div>

      <h4>«Oye Q»</h4>
      <p className="settings-hint">
        Q escucha siempre mientras Amatista está abierta (también minimizada) y se despierta al oír «oye Q»: suena un aviso,
        se abre su globo y le hablás como en el modo conversación (decí «salir» para terminar; si te quedás callado un rato,
        vuelve a esperar «oye Q»). Lo detecta un modelo local (Vosk) en esta PC: el audio no sale de la PC ni se guarda. Con
        la PC bloqueada no escucha. Para entender el pedido usa el dictado local de arriba.
      </p>
      <p className="settings-hint voice-wake-state" data-wake-installed={status?.wakeInstalled ? 'true' : 'false'}>
        {status ? (status.wakeInstalled ? 'Detector instalado.' : 'Detector no instalado.') : 'Consultando…'}
      </p>
      <div className="settings-actions-row">
        <label className="voice-check">
          <input
            type="checkbox"
            className="voice-wake-toggle"
            checked={voice.wakeWord === true}
            disabled={!status?.wakeInstalled}
            onChange={event => setVoice({ wakeWord: event.target.checked })}
          />
          Escuchar «oye Q» mientras Amatista está abierta
        </label>
        {!(progress && progress.count > 0) && status && !status.wakeInstalled && (
          <button disabled={busy} onClick={() => void installWake()}>
            Instalar detector de «oye Q» ({megabytes(status.wakeSizeBytes)})
          </button>
        )}
        {status?.wakeInstalled && (
          <button disabled={busy} onClick={() => void uninstallWake()}>Quitar detector de «oye Q»</button>
        )}
      </div>

      <h4>Lectura en voz alta</h4>
      <p className="settings-hint">
        El botón 🔊 de cada respuesta la lee sin el código, los diffs ni las tablas (avisa que quedaron en pantalla), con un
        tope de unos 2500 caracteres.
      </p>
      <div className="settings-actions-row">
        <label className="voice-field">
          Voz
          <select value={voice.readEngine ?? 'system'} onChange={event => setVoice({ readEngine: event.target.value as VoiceSettings['readEngine'] })}>
            <option value="system">Voces de Windows (en esta PC)</option>
            <option value="elevenlabs">ElevenLabs (nube)</option>
          </select>
        </label>
        {(voice.readEngine ?? 'system') === 'system' && (
          <label className="voice-field">
            Voz del sistema
            <select value={voice.systemVoiceName ?? ''} onChange={event => setVoice({ systemVoiceName: event.target.value || undefined })}>
              <option value="">Automática (la primera en español)</option>
              {systemVoices.map(entry => (
                <option key={entry.voiceURI} value={entry.name}>{entry.name} ({entry.lang})</option>
              ))}
            </select>
          </label>
        )}
        <label className="voice-field">
          Velocidad {readRate(voice).toFixed(1)}x
          <input type="range" min="0.7" max="1.6" step="0.1" value={readRate(voice)} onChange={event => setVoice({ readRate: Number(event.target.value) })} />
        </label>
      </div>
      {voice.readEngine === 'elevenlabs' && (
        <>
          <p className="settings-hint">
            A ElevenLabs le llega solo el texto que se lee (nunca el código) y cada lectura consume caracteres de tu plan.
            {keySaved ? ' API key guardada.' : keyUnreadable ? ' La API key guardada no se pudo descifrar: volvé a cargarla.' : ' Falta la API key.'}
          </p>
          <div className="settings-actions-row">
            <input type="password" placeholder="API key de ElevenLabs" value={keyDraft} onChange={event => setKeyDraft(event.target.value)} />
            <button onClick={saveKey}>Guardar</button>
          </div>
          <div className="settings-actions-row">
            <button disabled={!keySaved} onClick={() => void loadVoices()}>Cargar voces</button>
            <label className="voice-field">
              Voz de ElevenLabs
              <select
                value={voice.elevenlabsVoiceId ?? ''}
                onChange={event => {
                  const chosen = voices.find(entry => entry.voiceId === event.target.value)
                  setVoice({ elevenlabsVoiceId: event.target.value || undefined, elevenlabsVoiceName: chosen?.name })
                }}
              >
                <option value="">{voices.length ? 'Elegir…' : 'Cargar voces primero'}</option>
                {voice.elevenlabsVoiceId && !voices.some(entry => entry.voiceId === voice.elevenlabsVoiceId) && (
                  <option value={voice.elevenlabsVoiceId}>{voice.elevenlabsVoiceName ?? voice.elevenlabsVoiceId}</option>
                )}
                {voices.map(entry => (
                  <option key={entry.voiceId} value={entry.voiceId}>{entry.name}{entry.category ? ` (${entry.category})` : ''}</option>
                ))}
              </select>
            </label>
            <label className="voice-field">
              Modelo
              <select value={voice.elevenlabsModelId ?? DEFAULT_ELEVENLABS_MODEL} onChange={event => setVoice({ elevenlabsModelId: event.target.value })}>
                {ELEVENLABS_MODELS.map(entry => <option key={entry.id} value={entry.id}>{entry.label}</option>)}
              </select>
            </label>
          </div>
        </>
      )}
      <div className="settings-actions-row">
        <label className="voice-check">
          <input type="checkbox" checked={Boolean(voice.autoRead)} onChange={event => setVoice({ autoRead: event.target.checked })} />
          Leer en voz alta cada respuesta nueva del chat de frente
        </label>
        <button onClick={() => void readAloud('voice-settings-test', 'Hola, así suena la lectura de las respuestas.\n\n```ts\nconst prueba = 1\n```', settings.voice)}>
          Probar la lectura
        </button>
        <button onClick={() => stopReading()}>Detener</button>
      </div>
    </div>
  )
}
