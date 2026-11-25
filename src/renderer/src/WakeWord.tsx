// Voz, VZ5 (docs/_experiments/cubic-interface/VZ5.md): "oye Q".
//
// - Apagado por defecto: se prende en Configuracion > Voz, con el detector instalado. Mientras Amatista esta abierta
//   (tambien minimizada) el microfono queda abierto y un indicador lo dice; un clic en el indicador lo apaga.
// - El detector es Vosk en la ventana (vendor/vosk-browser, WebAssembly): el audio se reduce a 16 kHz, pasa por una
//   compuerta de nivel (en silencio no se procesa nada) y nunca sale de la PC ni se guarda. Reconoce libre; si una
//   frase sale "oye" solo (la Q se pudo perder), esa misma frase pasa por un reconocedor con gramatica (segunda
//   opinion, voice-wake.ts). La frase se guarda solo en memoria y la reemplaza la siguiente.
// - Al oir "oye Q" llama a `onWake` (App: abre Q y prende la conversacion por voz). Mientras hay una conversacion o un
//   dictado (`paused`), o la PC esta bloqueada, el microfono de "oye Q" se cierra; el modelo queda cargado.
import { useEffect, useRef, useState, type ReactElement } from 'react'
import { resampleTo16k } from '../../shared/voice'
import {
  confirmsWake,
  isLoneOye,
  matchesWake,
  SpeechGate,
  UtteranceBuffer,
  WAKE_CHECK_MS,
  WAKE_COOLDOWN_MS,
  WAKE_GRAMMAR
} from '../../shared/voice-wake'
import { micErrorText, openMicrophone, type OpenMicrophone } from './Voice'
import type { VoskApi } from './vendor/vosk-browser/vosk.js'

/** La URL estable del modelo (la sirve main, voice-wake.ts). */
export const WAKE_MODEL_URL = 'amatista-voice://wake/model/vosk-model-small-es-0.42.tar.gz'

export type WakePhase = 'off' | 'loading' | 'listening' | 'paused' | 'error'

export interface WakeView {
  phase: WakePhase
  notice: string | null
}

const OFF: WakeView = { phase: 'off', notice: null }

let modelPromise: Promise<VoskModel> | null = null

/** El modelo se carga una vez (unos segundos) y queda en memoria mientras "oye Q" este prendido. */
function loadModel(): Promise<VoskModel> {
  if (!modelPromise) {
    const loading = (async () => {
      // El build envuelve el UMD como CommonJS (export por defecto); como ESM (dev) deja `Vosk` en globalThis.
      const loaded = (await import('./vendor/vosk-browser/vosk.js')) as { default?: VoskApi; createModel?: VoskApi['createModel'] }
      const vosk: VoskApi | undefined = loaded.default?.createModel
        ? loaded.default
        : loaded.createModel
          ? { createModel: loaded.createModel }
          : globalThis.Vosk
      if (!vosk) throw new Error('No se pudo cargar el detector (vosk-browser).')
      return vosk.createModel(WAKE_MODEL_URL)
    })()
    modelPromise = loading
    loading.catch(() => {
      if (modelPromise === loading) modelPromise = null
    })
  }
  return modelPromise
}

function unloadModel(): void {
  const loading = modelPromise
  modelPromise = null
  void loading?.then(model => model.terminate()).catch(() => undefined)
}

export interface WakeWordOptions {
  /** La preferencia prendida y el detector instalado. */
  enabled: boolean
  /** Una conversacion o un dictado usan el microfono, o la PC esta bloqueada. */
  paused: boolean
  onWake: () => void
}

export function useWakeWord({ enabled, paused, onWake }: WakeWordOptions): WakeView {
  const [view, setView] = useState<WakeView>(OFF)
  const onWakeRef = useRef(onWake)
  onWakeRef.current = onWake
  const lastWakeRef = useRef(0)

  // Prendido, la ventana minimizada no frena sus temporizadores (la cuenta de 2 s de la conversacion, el fin por
  // inactividad). Apagado, vuelve el freno de siempre.
  useEffect(() => {
    if (!enabled) return
    void window.universalAgent.voiceWakeBackground(true).catch(() => undefined)
    return () => void window.universalAgent.voiceWakeBackground(false).catch(() => undefined)
  }, [enabled])

  useEffect(() => {
    if (!enabled) {
      unloadModel()
      setView(OFF)
      return
    }
    if (paused) {
      setView({ phase: 'paused', notice: null })
      return
    }
    let cancelled = false
    let mic: OpenMicrophone | null = null
    let recognizer: VoskKaldiRecognizer | null = null
    let finishCheck: ((confirmed: boolean) => void) | null = null
    const utterance = new UtteranceBuffer(16000)
    setView({ phase: 'loading', notice: null })

    // Solo pruebas: si la pagina definio este arreglo (la app nunca lo hace), se anota lo reconocido.
    const trace = (kind: string, text: string): void => {
      ;(window as unknown as { __amatistaWakeTrace?: Array<{ kind: string; text: string }> }).__amatistaWakeTrace?.push({ kind, text })
    }

    const wake = (): void => {
      if (cancelled) return
      const now = Date.now()
      if (now - lastWakeRef.current < WAKE_COOLDOWN_MS) return
      lastWakeRef.current = now
      onWakeRef.current()
    }

    // La segunda opinion: la ultima frase, a un reconocedor NUEVO con la gramatica WAKE_GRAMMAR (asi sus resultados
    // son solo de esa frase). Una a la vez; si no confirma en WAKE_CHECK_MS, no despierta.
    const secondOpinion = (model: VoskModel): void => {
      if (finishCheck) return
      const audio = utterance.snapshot()
      if (audio.length === 0) return
      const check = new model.KaldiRecognizer(16000, JSON.stringify(WAKE_GRAMMAR))
      const timer = window.setTimeout(() => finishCheck?.(false), WAKE_CHECK_MS)
      finishCheck = confirmed => {
        finishCheck = null
        window.clearTimeout(timer)
        try {
          check.remove()
        } catch {
          // el worker ya no esta
        }
        if (confirmed) wake()
      }
      check.on('result', message => {
        if (message.event !== 'result') return
        trace('check', message.result.text)
        if (confirmsWake(message.result.text)) finishCheck?.(true)
      })
      for (const chunk of audio) check.acceptWaveformFloat(chunk, 16000)
      check.retrieveFinalResult()
    }

    void (async () => {
      const model = await loadModel()
      if (cancelled) return
      const active = new model.KaldiRecognizer(16000)
      recognizer = active
      active.on('partialresult', message => {
        if (message.event !== 'partialresult') return
        trace('partial', message.result.partial)
        if (matchesWake(message.result.partial, 'partial')) wake()
      })
      active.on('result', message => {
        if (message.event !== 'result') return
        trace('final', message.result.text)
        if (matchesWake(message.result.text, 'final')) wake()
        else if (isLoneOye(message.result.text) && !cancelled) secondOpinion(model)
      })
      const gate = new SpeechGate(16000)
      let rate = 0
      const opened = await openMicrophone(frame => {
        if (cancelled || rate === 0) return
        const output = gate.push(resampleTo16k(frame, rate))
        utterance.push(output)
        for (const chunk of output.frames) active.acceptWaveformFloat(chunk, 16000)
        // Termino la frase: el resultado final ahora (si no, el detector espera mas silencio que nunca le llega).
        if (output.closed) active.retrieveFinalResult()
      })
      rate = opened.sampleRate
      if (cancelled) {
        opened.stop()
        return
      }
      mic = opened
      setView({ phase: 'listening', notice: null })
    })().catch(error => {
      if (cancelled) return
      const name = error instanceof DOMException ? error.name : ''
      const text = name ? micErrorText(error) : `No se pudo prender «oye Q»: ${error instanceof Error ? error.message : String(error)}`
      setView({ phase: 'error', notice: text })
    })

    return () => {
      cancelled = true
      finishCheck?.(false)
      mic?.stop()
      mic = null
      try {
        recognizer?.remove()
      } catch {
        // el worker ya no esta
      }
      recognizer = null
    }
  }, [enabled, paused])

  return view
}

/** Un aviso corto de dos notas: Q escucho "oye Q" y ahora escucha el pedido. */
export function playWakeChime(): void {
  try {
    const context = new AudioContext()
    const gain = context.createGain()
    gain.gain.value = 0.08
    gain.connect(context.destination)
    const start = context.currentTime
    ;[880, 1320].forEach((frequency, i) => {
      const tone = context.createOscillator()
      tone.type = 'sine'
      tone.frequency.value = frequency
      tone.connect(gain)
      tone.start(start + i * 0.13)
      tone.stop(start + i * 0.13 + 0.11)
    })
    window.setTimeout(() => void context.close().catch(() => undefined), 600)
  } catch {
    // sin audio: el globo de Q que se abre ya lo dice
  }
}

/** El indicador de "oye Q": visible mientras esta prendido. Un clic lo apaga (la preferencia). */
export function WakeIndicator({ view, onMute }: { view: WakeView; onMute: () => void }): ReactElement | null {
  if (view.phase === 'off') return null
  const label =
    view.phase === 'listening' ? 'Escuchando «oye Q»'
      : view.phase === 'loading' ? 'Preparando «oye Q»…'
        : view.phase === 'paused' ? '«oye Q» en pausa'
          : '«oye Q» no funciona'
  const title = view.phase === 'error'
    ? `${view.notice ?? 'Error'}. Clic para apagar «oye Q».`
    : view.phase === 'paused'
      ? 'En pausa mientras hablás con Q, dictás o la PC está bloqueada. Clic para apagar «oye Q».'
      : 'Q escucha «oye Q» (el audio no sale de la PC ni se guarda). Clic para apagarlo.'
  return (
    <button type="button" className={`wake-indicator wake-${view.phase}`} title={title} aria-label={title} onClick={onMute}>
      <span className="wake-dot" aria-hidden="true" />
      {label}
    </button>
  )
}
