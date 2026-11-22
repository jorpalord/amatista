// Voz, VZ2 (docs/_experiments/cubic-interface/VZ2.md): modo conversacion (manos libres) de un panel, tambien en Q.
//
// - Un boton lo prende y lo apaga; el microfono queda abierto mientras esta prendido (indicador siempre visible) y se
//   cierra al apagarlo, si el panel deja de estar de frente o si otro panel abre el microfono.
// - Cada frase se detecta por nivel, se transcribe local (el mismo motor de VZ1) y entra al composer. Con el composer
//   vacio, sin adjuntos y sin una aprobacion pendiente, se manda sola a los 2 s con el MISMO envio que el boton Enviar
//   (si hay un turno, se encola). Esc, el boton "Frenar", escribir o decir "cancelar" la frenan: el texto queda.
// - "detener" cancela el turno con el MISMO mecanismo que el boton Detener y corta la lectura. "salir" apaga el modo.
//   La voz no aprueba nada: con una aprobacion pendiente, nada se manda solo.
// - La respuesta se lee sola; empezar a hablar corta la lectura. Una respuesta larga se lee resumida (modelo barato) o,
//   sin modelo, con un extracto local. Lo que suena a la propia lectura (eco) no se usa.
// - El audio vive en memoria y se descarta: nunca se guarda.
import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactElement } from 'react'
import type { VoiceSettings } from '../../shared/types'
import { encodeWav, joinChunks, PARTIAL_INTERVAL_MS, resampleTo16k, rms } from '../../shared/voice'
import {
  AUTO_SEND_DELAY_MS,
  autoSendDecision,
  ECHO_TAIL_MS,
  isLikelyEcho,
  MIN_UTTERANCE_MS,
  needsSpokenSummary,
  parseVoiceCommand,
  PREROLL_MS,
  speechExtract,
  spokenSummary,
  SUMMARY_TIMEOUT_MS,
  UtteranceDetector,
  type VoiceSummaryResult
} from '../../shared/voice-conversation'
import { claimMic, micErrorText, onMicClaimed, openMicrophone, readAloud, readingSnapshot, stopReading, useReader, type OpenMicrophone } from './Voice'

const api = (): Window['universalAgent'] => window.universalAgent

export type ConversationPhase = 'off' | 'starting' | 'listening' | 'hearing' | 'transcribing' | 'countdown'

export interface ConversationView {
  phase: ConversationPhase
  level: number
  partial: string
  /** Lo que se va a mandar y cuanto falta (solo en 'countdown'). */
  pending: string
  countdownMs: number
  /** La cuenta espera: se volvio a hablar durante ella. */
  paused: boolean
  notice: string | null
  error: boolean
}

const OFF_VIEW: ConversationView = { phase: 'off', level: 0, partial: '', pending: '', countdownMs: 0, paused: false, notice: null, error: false }

export interface ConversationHost {
  chatId: string
  /** El panel no esta de frente (cubo) o se cierra: la conversacion se apaga. */
  blocked: boolean
  turnActive: boolean
  approvalPending: boolean
  voice?: VoiceSettings
  readComposer: () => { text: string; attachments: number }
  /** Inserta lo dicho en el composer, como el dictado de VZ1. */
  insertText: (text: string) => void
  /** El mismo envio que el boton Enviar (con un turno en curso, encola). */
  submit: () => void
  /** El mismo mecanismo que el boton Detener. */
  cancelTurn: () => Promise<void>
}

export interface Conversation {
  view: ConversationView
  active: boolean
  toggle: () => void
  stop: (notice?: string) => void
  /** Frena el envio automatico: el texto queda en el composer. */
  hold: (notice: string) => void
  /** Lee la respuesta que acaba de terminar (resumida si es larga). */
  speakAnswer: (messageId: string, markdown: string) => void
  /** Escape: frena el envio, si no corta la lectura, si no apaga el modo. true si hizo algo. */
  escape: () => boolean
}

interface Utterance {
  wav: Uint8Array
  /** Empezo mientras se leia (o justo despues): puede ser el eco de la lectura. */
  echoCandidate: boolean
  spokenText: string
}

function wait(ms: number): Promise<null> {
  return new Promise(resolve => window.setTimeout(() => resolve(null), ms))
}

export function useConversation(host: ConversationHost): Conversation {
  const [view, setView] = useState<ConversationView>(OFF_VIEW)
  const hostRef = useRef(host)
  hostRef.current = host
  const owner = useRef({})
  const session = useRef(0)
  const activeRef = useRef(false)
  const mic = useRef<OpenMicrophone | null>(null)
  const detector = useRef(new UtteranceDetector())
  const preroll = useRef<Float32Array[]>([])
  const utterance = useRef<Float32Array[]>([])
  const utteranceEcho = useRef<{ echoCandidate: boolean; spokenText: string }>({ echoCandidate: false, spokenText: '' })
  const level = useRef(0)
  const timers = useRef<number[]>([])
  const queue = useRef<Promise<void>>(Promise.resolve())
  const finalInFlight = useRef(false)
  const partialInFlight = useRef(false)
  /** Hay una cuenta: corriendo (`countdownTimer`) o en pausa porque se volvio a hablar. */
  const countdownActive = useRef(false)
  const countdownTimer = useRef<number | null>(null)
  const countdownDeadline = useRef(0)
  const pendingText = useRef('')
  const speakToken = useRef(0)

  const patch = useCallback((next: Partial<ConversationView>): void => {
    setView(previous => ({ ...previous, ...next }))
  }, [])

  const clearCountdown = useCallback((): void => {
    if (countdownTimer.current !== null) window.clearTimeout(countdownTimer.current)
    countdownTimer.current = null
    countdownActive.current = false
    pendingText.current = ''
  }, [])

  const stop = useCallback((notice?: string): void => {
    if (!activeRef.current) return
    activeRef.current = false
    session.current++
    speakToken.current++
    timers.current.forEach(timer => window.clearInterval(timer))
    timers.current = []
    clearCountdown()
    mic.current?.stop()
    mic.current = null
    detector.current.reset()
    preroll.current = []
    utterance.current = []
    if (finalInFlight.current || partialInFlight.current) void api().voiceCancelTranscription()
    stopReading()
    setView({ ...OFF_VIEW, notice: notice ?? null })
  }, [clearCountdown])

  const hold = useCallback((notice: string): void => {
    if (!countdownActive.current) return
    clearCountdown()
    patch({ phase: 'listening', pending: '', countdownMs: 0, paused: false, notice, error: false })
  }, [clearCountdown, patch])

  const runCountdown = useCallback((id: number): void => {
    countdownDeadline.current = performance.now() + AUTO_SEND_DELAY_MS
    patch({ phase: 'countdown', pending: pendingText.current, countdownMs: AUTO_SEND_DELAY_MS, paused: false, notice: null, error: false })
    countdownTimer.current = window.setTimeout(() => {
      countdownTimer.current = null
      countdownActive.current = false
      pendingText.current = ''
      if (id !== session.current) return
      // Una aprobacion que aparecio durante la cuenta tambien frena el envio.
      if (hostRef.current.approvalPending) {
        patch({ phase: 'listening', pending: '', countdownMs: 0, notice: 'Hay una aprobación pendiente: la voz no aprueba. Lo dicho quedó en el composer.' })
        return
      }
      hostRef.current.submit()
      patch({ phase: 'listening', pending: '', countdownMs: 0, notice: null })
    }, AUTO_SEND_DELAY_MS)
  }, [patch])

  const startCountdown = useCallback((text: string, id: number): void => {
    clearCountdown()
    countdownActive.current = true
    pendingText.current = text
    runCountdown(id)
  }, [clearCountdown, runCountdown])

  /** Se volvio a hablar durante la cuenta: nada se manda hasta saber que se dijo (puede ser "cancelar" o mas texto). */
  const pauseCountdown = useCallback((): void => {
    if (countdownTimer.current === null) return
    window.clearTimeout(countdownTimer.current)
    countdownTimer.current = null
    patch({ paused: true })
  }, [patch])

  /** Lo que se dijo no cambio nada (vacio, muy corto o eco): la cuenta en pausa vuelve a empezar. */
  const resumeCountdown = useCallback((id: number): void => {
    if (countdownActive.current && countdownTimer.current === null && id === session.current) runCountdown(id)
  }, [runCountdown])

  const handleText = useCallback(async (item: Utterance, text: string, id: number): Promise<void> => {
    const command = parseVoiceCommand(text)
    if (command === 'stop') {
      speakToken.current++
      stopReading()
      if (countdownActive.current) hold('Envío frenado: el texto quedó en el composer.')
      if (hostRef.current.turnActive) {
        await hostRef.current.cancelTurn()
        if (id === session.current) patch({ notice: 'Turno detenido por voz.', error: false })
      } else {
        patch({ notice: 'No había un turno en curso.', error: false })
      }
      return
    }
    if (command === 'cancel') {
      if (countdownActive.current) hold('Envío frenado: el texto quedó en el composer.')
      else patch({ notice: 'No había nada por mandar.', error: false })
      return
    }
    if (command === 'exit') {
      stop('Conversación terminada.')
      return
    }
    // Lo que se escucho mientras se leia y se parece a lo leido es la voz de Amatista: no se usa.
    if (item.echoCandidate && isLikelyEcho(text, item.spokenText)) {
      patch({ notice: 'Parecía la lectura de Amatista: no se usó.', error: false })
      return
    }
    const counting = countdownActive.current
    const composer = hostRef.current.readComposer()
    const decision = autoSendDecision({
      // Durante la cuenta, lo que hay en el composer es lo dicho antes: se suma y la cuenta vuelve a empezar.
      draftBefore: counting ? '' : composer.text,
      attachments: composer.attachments,
      approvalPending: hostRef.current.approvalPending
    })
    hostRef.current.insertText(text)
    if (decision === 'countdown') {
      startCountdown(counting ? `${pendingText.current} ${text}`.trim() : text, id)
    } else {
      clearCountdown()
      patch({
        phase: 'listening',
        pending: '',
        countdownMs: 0,
        error: false,
        notice: decision === 'hold-approval'
          ? 'Hay una aprobación pendiente: la voz no aprueba. Lo dicho quedó en el composer.'
          : 'Quedó en el composer, junto a lo que ya había: mandalo con Enviar.'
      })
    }
  }, [clearCountdown, hold, patch, startCountdown, stop])

  const transcribe = useCallback((item: Utterance): void => {
    const id = session.current
    queue.current = queue.current.then(async () => {
      if (id !== session.current) return
      finalInFlight.current = true
      patch({ phase: countdownActive.current ? 'countdown' : 'transcribing' })
      let result: Awaited<ReturnType<Window['universalAgent']['voiceTranscribe']>>
      try {
        result = await api().voiceTranscribe(item.wav, false)
      } finally {
        finalInFlight.current = false
      }
      if (id !== session.current) return
      if (!countdownActive.current) patch({ phase: detector.current.inSpeech ? 'hearing' : 'listening', partial: '' })
      if (!result.ok) {
        if (result.code !== 'cancelled') patch({ notice: result.error, error: true })
      } else if (result.text.trim()) {
        await handleText(item, result.text.trim(), id)
      }
      resumeCountdown(id)
    }).catch(() => undefined)
  }, [handleText, patch, resumeCountdown])

  const onFrame = useCallback((data: Float32Array, sampleRate: number): void => {
    if (!activeRef.current) return
    const frameLevel = rms(data)
    level.current = frameLevel
    const frameMs = (data.length / sampleRate) * 1000
    const reading = readingSnapshot()
    const event = detector.current.push(frameLevel, frameMs, reading.speakingMs)
    if (event?.type === 'start') {
      utterance.current = [...preroll.current, data]
      preroll.current = []
      utteranceEcho.current = {
        echoCandidate: event.duringReading || reading.msSinceEnd < ECHO_TAIL_MS,
        spokenText: reading.lastSpokenText
      }
      if (event.duringReading) {
        // Interrupcion: empezar a hablar corta la lectura (y un resumen que se estaba pidiendo).
        speakToken.current++
        stopReading()
      }
      pauseCountdown()
      patch({ phase: countdownActive.current ? 'countdown' : 'hearing', partial: '' })
      return
    }
    if (event?.type === 'end') {
      utterance.current.push(data)
      const chunks = utterance.current
      utterance.current = []
      if (event.voicedMs < MIN_UTTERANCE_MS) {
        if (!countdownActive.current) patch({ phase: 'listening', partial: '' })
        resumeCountdown(session.current)
        return
      }
      transcribe({ wav: encodeWav(resampleTo16k(joinChunks(chunks), sampleRate)), ...utteranceEcho.current })
      return
    }
    if (detector.current.inSpeech) {
      utterance.current.push(data)
      return
    }
    preroll.current.push(data)
    let samples = preroll.current.reduce((sum, chunk) => sum + chunk.length, 0)
    const keep = (PREROLL_MS / 1000) * sampleRate
    while (preroll.current.length > 1 && samples - preroll.current[0].length >= keep) {
      samples -= preroll.current[0].length
      preroll.current.shift()
    }
  }, [patch, pauseCountdown, resumeCountdown, transcribe])
  const onFrameRef = useRef(onFrame)
  onFrameRef.current = onFrame

  const start = useCallback(async (): Promise<void> => {
    if (activeRef.current || hostRef.current.blocked) return
    activeRef.current = true
    const id = ++session.current
    claimMic(owner.current) // un dictado u otra conversacion abiertos se cierran
    setView({ ...OFF_VIEW, phase: 'starting' })
    const status = await api().voiceStatus().catch(() => null)
    if (id !== session.current) return
    if (!status?.ready) {
      activeRef.current = false
      setView({ ...OFF_VIEW, notice: 'El dictado local no está instalado: Configuración > Voz.', error: true })
      return
    }
    let opened: OpenMicrophone
    try {
      // Los tramos se procesan recien cuando el microfono quedo registrado (con su frecuencia real).
      opened = await openMicrophone(data => {
        if (mic.current) onFrameRef.current(data, mic.current.sampleRate)
      })
    } catch (error) {
      if (id === session.current) {
        activeRef.current = false
        setView({ ...OFF_VIEW, notice: micErrorText(error), error: true })
      }
      return
    }
    const rate = opened.sampleRate
    if (id !== session.current) {
      opened.stop()
      return
    }
    mic.current = opened
    detector.current = new UtteranceDetector()
    preroll.current = []
    utterance.current = []
    patch({ phase: 'listening' })
    timers.current.push(window.setInterval(() => {
      const remaining = countdownTimer.current !== null ? Math.max(0, countdownDeadline.current - performance.now()) : 0
      patch({ level: level.current, countdownMs: remaining })
    }, 150))
    // Transcripcion parcial mientras se habla (si no hay otra en curso): se ve lo que se va entendiendo.
    timers.current.push(window.setInterval(() => {
      if (!detector.current.inSpeech || partialInFlight.current || finalInFlight.current) return
      const chunks = utterance.current
      const samples = chunks.reduce((sum, chunk) => sum + chunk.length, 0)
      if (samples < rate) return
      partialInFlight.current = true
      void api().voiceTranscribe(encodeWav(resampleTo16k(joinChunks(chunks), rate)), true)
        .then(result => {
          if (id === session.current && detector.current.inSpeech && result.ok) patch({ partial: result.text })
        })
        .catch(() => undefined)
        .finally(() => { partialInFlight.current = false })
    }, PARTIAL_INTERVAL_MS))
  }, [patch])

  const toggle = useCallback((): void => {
    if (activeRef.current) stop('Conversación terminada.')
    else void start()
  }, [start, stop])

  const speakAnswer = useCallback((messageId: string, markdown: string): void => {
    if (!activeRef.current) return
    const token = ++speakToken.current
    const voice = hostRef.current.voice
    if (!needsSpokenSummary(markdown)) {
      void readAloud(messageId, markdown, voice)
      return
    }
    patch({ notice: 'Respuesta larga: preparo un resumen para leer…', error: false })
    void (async () => {
      const summary: VoiceSummaryResult | null = await Promise.race([
        api().voiceSummarize(hostRef.current.chatId, markdown).catch(() => null),
        wait(SUMMARY_TIMEOUT_MS)
      ])
      if (token !== speakToken.current || !activeRef.current) return
      const spoken = summary?.ok ? spokenSummary(summary.summary) : null
      patch({ notice: spoken ? null : 'Sin resumen del modelo: leo el principio.', error: false })
      void readAloud(messageId, spoken ?? speechExtract(markdown), voice)
    })()
  }, [patch])

  const reader = useReader()
  const escape = useCallback((): boolean => {
    if (countdownActive.current) {
      hold('Envío frenado: el texto quedó en el composer.')
      return true
    }
    if (reader.status !== 'idle') {
      speakToken.current++
      stopReading()
      return true
    }
    if (activeRef.current) {
      stop('Conversación terminada.')
      return true
    }
    return false
  }, [hold, reader.status, stop])

  // Fuera del frente (o al cerrar el panel) el microfono no queda abierto.
  useEffect(() => {
    if (host.blocked) stop('El panel dejó de estar de frente: conversación terminada.')
  }, [host.blocked, stop])
  useEffect(() => () => stop(), [stop])
  // Otro uso del microfono (un dictado o una conversacion, en este panel o en otro): esta se apaga.
  useEffect(() => onMicClaimed(claimer => {
    if (claimer !== owner.current) stop('Conversación terminada: el micrófono pasó al dictado o a otro chat.')
  }), [stop])
  // Un aviso se borra solo.
  useEffect(() => {
    if (!view.notice) return
    const timer = window.setTimeout(() => setView(previous => ({ ...previous, notice: null, error: false })), 6000)
    return () => window.clearTimeout(timer)
  }, [view.notice])

  return { view, active: view.phase !== 'off', toggle, stop, hold, speakAnswer, escape }
}

/** Boton del modo conversacion, al lado del microfono. */
export function ConversationButton({ conversation, disabled }: { conversation: Conversation; disabled?: boolean }): ReactElement {
  const on = conversation.active
  return (
    <button
      type="button"
      className={on ? 'mic-btn conversation-btn conversation-btn-live' : 'mic-btn conversation-btn'}
      disabled={disabled && !on}
      aria-pressed={on}
      aria-label={on ? 'Terminar la conversación por voz' : 'Conversar por voz (manos libres)'}
      title={on
        ? 'Terminar la conversación (Esc frena el envío, corta la lectura o termina)'
        : 'Conversar por voz: cada frase se manda sola a los 2 s; "detener" corta el turno; hablar corta la lectura'}
      onMouseDown={event => event.preventDefault()} // el foco se queda en el composer
      onClick={() => conversation.toggle()}
    >
      <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
        <path fill="currentColor" d="M4 4h16a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H9l-5 4v-4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Zm3 6v3h2v-3H7Zm4-2v7h2V8h-2Zm4 2v3h2v-3h-2Z" />
      </svg>
    </button>
  )
}

/** Indicador del modo conversacion: siempre visible mientras el microfono esta abierto. */
export function ConversationStatus({ conversation }: { conversation: Conversation }): ReactElement | null {
  const { view } = conversation
  if (view.phase === 'off' && !view.notice) return null
  const levelStyle = { '--mic-level': String(Math.min(1, view.level * 8)) } as CSSProperties
  const seconds = Math.max(1, Math.ceil(view.countdownMs / 1000))
  return (
    <div className={view.phase === 'off' ? 'dictation-status conversation-status' : 'dictation-status dictation-live conversation-status'} role="status" aria-live="polite">
      {view.phase === 'starting' && <span>Abriendo el micrófono…</span>}
      {view.phase !== 'off' && view.phase !== 'starting' && (
        <>
          <span className="mic-live-dot" style={levelStyle} aria-hidden="true" />
          <strong>Conversación · micrófono abierto</strong>
          {view.phase === 'listening' && <span className="dictation-hint">Te escucho · "detener" corta el turno · Esc termina</span>}
          {view.phase === 'hearing' && <span className="dictation-hint">Hablando…</span>}
          {view.phase === 'transcribing' && <span className="dictation-hint">Transcribiendo…</span>}
        </>
      )}
      {view.phase === 'countdown' && (
        <span className="conversation-countdown">
          {view.paused ? 'Te escucho: el envío espera' : `Se manda en ${seconds} s`}
          <button type="button" className="conversation-hold" onMouseDown={event => event.preventDefault()} onClick={() => conversation.hold('Envío frenado: el texto quedó en el composer.')}>
            Frenar (Esc)
          </button>
        </span>
      )}
      {view.partial && (view.phase === 'hearing' || view.phase === 'transcribing') && <span className="dictation-partial">{view.partial}</span>}
      {view.notice && <span className={view.error ? 'dictation-notice dictation-error' : 'dictation-notice'}>{view.notice}</span>}
    </div>
  )
}
