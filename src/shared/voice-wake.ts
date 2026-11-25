// Voz, VZ5 (docs/_experiments/cubic-interface/VZ5.md): "oye Q". Logica pura, compartida y probada sola.
//
// El detector es Vosk (modelo chico en espanol, local) en reconocimiento LIBRE: con una gramatica cerrada todo lo que
// empieza con "oye" sale como "oye q" ("oye Carlos", "oye, ¿como estas?", "oye, cuidado": falsos positivos medidos).
// Libre, el modelo escribe lo que oye: "oye Q" sale como "oye q", "oye co" u "oye ceu", y lo demas con otras palabras
// ("oye carlos", "oye que paso", "hoy es lunes"). Pero una Q corta al final se pierde a menudo y queda "oye" solo
// (medido con 3 voces de Windows por el mismo camino que la app). Entonces se pide una SEGUNDA OPINION: la misma
// frase, a un reconocedor con la gramatica WAKE_GRAMMAR, que elige entre "oye q" y "oye" (un "¡oye!" suelto sale
// "oye"). Ver confirmsWake().
import { rms, SILENCE_RMS } from './voice'

/** Lo que el modelo escribe despues de "oye" al oir "Q" (sin tildes, en minusculas). */
export const WAKE_TOKENS: readonly string[] = ['q', 'qu', 'cu', 'ku', 'kiu', 'co', 'ceu']
/** Despues de despertar, cuanto se ignora otra deteccion (la misma frase puede llegar parcial y final). */
export const WAKE_COOLDOWN_MS = 4000
/** Una conversacion que empezo con "oye Q" termina sola despues de este tiempo sin actividad. */
export const WAKE_IDLE_END_MS = 45_000
/** La gramatica de la segunda opinion: solo para una frase que el reconocimiento libre escribio "oye". */
export const WAKE_GRAMMAR: readonly string[] = ['oye q', 'oye', '[unk]']
/** Cuanto se espera la segunda opinion antes de darla por negativa. */
export const WAKE_CHECK_MS = 2000
/** Cuanto audio de una frase se guarda para la segunda opinion (una frase de "oye Q" dura menos de 2 s). */
export const MAX_UTTERANCE_MS = 6000

function normalize(text: string): string[] {
  return text
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9ñ\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
}

/**
 * "oye" seguido de la Q. En un resultado FINAL alcanza con eso. En uno PARCIAL (mientras se habla) la palabra despues
 * de "oye" todavia puede cambiar ("oye co" -> "oye cosa"): cuenta solo si ya hay otra palabra despues de la Q (quedo
 * fija). Si la frase termina en la Q ("oye Q" y una pausa), la decide el resultado final, un instante despues.
 */
export function matchesWake(text: string, kind: 'final' | 'partial'): boolean {
  const words = normalize(text)
  for (let i = 0; i + 1 < words.length; i++) {
    if (words[i] !== 'oye' || !WAKE_TOKENS.includes(words[i + 1])) continue
    if (kind === 'final' || i + 2 < words.length) return true
  }
  return false
}

/** Un resultado FINAL que es "oye" y nada mas: la Q pudo perderse. Es la unica frase que pide segunda opinion. */
export function isLoneOye(text: string): boolean {
  const words = normalize(text)
  return words.length === 1 && words[0] === 'oye'
}

/** La segunda opinion (gramatica WAKE_GRAMMAR) confirma: eligio "oye q" y no "oye". */
export function confirmsWake(text: string): boolean {
  const words = normalize(text)
  return words[0] === 'oye' && words[1] === 'q'
}

/**
 * El audio de la ultima frase (lo que la compuerta dejo pasar desde que se abrio), para la segunda opinion. Una frase
 * nueva reemplaza a la anterior; se guarda hasta MAX_UTTERANCE_MS (lo que sigue no se guarda).
 */
export class UtteranceBuffer {
  private readonly maxSamples: number
  private frames: Float32Array[] = []
  private length = 0

  constructor(sampleRate: number, maxMs = MAX_UTTERANCE_MS) {
    this.maxSamples = Math.round((maxMs / 1000) * sampleRate)
  }

  /** `output` es lo que devolvio la compuerta para un tramo. */
  push(output: GateOutput): void {
    if (output.opened) {
      this.frames = []
      this.length = 0
    }
    for (const frame of output.frames) {
      if (this.length >= this.maxSamples) return
      this.frames.push(frame)
      this.length += frame.length
    }
  }

  /** Los tramos de la ultima frase (una copia de la lista; los tramos no se modifican). */
  snapshot(): Float32Array[] {
    return [...this.frames]
  }
}

export interface SpeechGateOptions {
  /** Nivel (RMS) desde el que se considera voz. */
  threshold?: number
  /** Cuanto audio de antes de la voz se manda (el comienzo de "oye" puede estar por debajo del umbral). */
  prerollMs?: number
  /** Cuanto se sigue mandando despues de que baja el nivel (el detector necesita ese silencio para cerrar la frase). */
  hangoverMs?: number
}

export interface GateOutput {
  /** Los tramos a mandar al detector (vacio si no hay voz). */
  frames: Float32Array[]
  /** La compuerta se acaba de abrir: empieza una frase nueva (sus primeros tramos son el margen de antes). */
  opened: boolean
  /** La compuerta se acaba de cerrar: la frase termino. El detector necesita entre 0,5 y 2 s de silencio para cerrarla
   *  solo (model.conf), y con la compuerta cerrada no le llega mas audio: hay que pedirle el resultado final. */
  closed: boolean
}

/**
 * Compuerta por nivel: al detector solo le llega audio cuando hay voz (con un margen antes y despues). En una
 * habitacion en silencio no procesa nada. Trabaja con los tramos tal como llegan, a una frecuencia fija.
 */
export class SpeechGate {
  private readonly threshold: number
  private readonly prerollSamples: number
  private readonly hangoverSamples: number
  private preroll: Float32Array[] = []
  private prerollLength = 0
  private open = false
  private quietSamples = 0

  constructor(sampleRate: number, options: SpeechGateOptions = {}) {
    this.threshold = options.threshold ?? SILENCE_RMS
    this.prerollSamples = Math.round(((options.prerollMs ?? 400) / 1000) * sampleRate)
    this.hangoverSamples = Math.round(((options.hangoverMs ?? 900) / 1000) * sampleRate)
  }

  get isOpen(): boolean {
    return this.open
  }

  /** Al abrirse avisa (`opened`) y primero va el margen de antes. Al cerrarse avisa (`closed`) una sola vez. */
  push(frame: Float32Array): GateOutput {
    const loud = rms(frame) >= this.threshold
    if (!this.open) {
      if (!loud) {
        this.preroll.push(frame)
        this.prerollLength += frame.length
        while (this.preroll.length > 1 && this.prerollLength - this.preroll[0].length >= this.prerollSamples) {
          this.prerollLength -= this.preroll.shift()!.length
        }
        return { frames: [], opened: false, closed: false }
      }
      this.open = true
      this.quietSamples = 0
      const out = [...this.preroll, frame]
      this.preroll = []
      this.prerollLength = 0
      return { frames: out, opened: true, closed: false }
    }
    if (loud) {
      this.quietSamples = 0
    } else {
      this.quietSamples += frame.length
      if (this.quietSamples > this.hangoverSamples) {
        this.open = false
        this.preroll = [frame]
        this.prerollLength = frame.length
        return { frames: [], opened: false, closed: true }
      }
    }
    return { frames: [frame], opened: false, closed: false }
  }

  reset(): void {
    this.open = false
    this.quietSamples = 0
    this.preroll = []
    this.prerollLength = 0
  }
}
