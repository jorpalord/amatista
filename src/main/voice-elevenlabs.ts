// Voz, VZ1 (docs/_experiments/cubic-interface/VZ1.md): lectura de respuestas con ElevenLabs.
//
// - Corre en main: la API key nunca viaja en un pedido del renderer (se usa la guardada, cifrada, en settings).
// - Solo recibe el texto que se lee (speakableText: sin codigo, diffs ni tablas). Nunca se registra el texto.
// - Solo para pruebas: AMATISTA_VOICE_TEST_ELEVENLABS_URL apunta a un servidor falso en 127.0.0.1.
import type { ElevenLabsVoice } from '../shared/types'
import { DEFAULT_ELEVENLABS_MODEL } from '../shared/voice'

export const ELEVENLABS_URL = 'https://api.elevenlabs.io'
/** Un tramo de lectura nunca supera esto (el renderer manda tramos de ~400). */
export const MAX_SPEAK_CHARS = 2000
const REQUEST_TIMEOUT_MS = 30_000

export function elevenlabsBaseUrl(): string {
  const test = process.env.AMATISTA_VOICE_TEST_ELEVENLABS_URL?.trim()
  return test && /^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(test) ? test : ELEVENLABS_URL
}

async function errorFor(response: Response): Promise<string> {
  let detail = ''
  try {
    const body = (await response.json()) as { detail?: { message?: string; status?: string } | string }
    detail = typeof body.detail === 'string' ? body.detail : body.detail?.message ?? body.detail?.status ?? ''
  } catch {
    // sin cuerpo JSON
  }
  detail = detail.replace(/\s+/g, ' ').slice(0, 200)
  if (response.status === 401) return 'La API key de ElevenLabs no es válida.'
  if (response.status === 404) return 'La voz elegida de ElevenLabs no existe en tu cuenta.'
  if (response.status === 402 || response.status === 429) {
    return `ElevenLabs no aceptó la lectura (sin créditos o demasiados pedidos)${detail ? `: ${detail}` : ''}.`
  }
  return `ElevenLabs respondió ${response.status}${detail ? `: ${detail}` : ''}.`
}

export interface SynthesizeOptions {
  apiKey: string
  voiceId: string
  modelId?: string
  text: string
  baseUrl?: string
  signal?: AbortSignal
}

/** Convierte un tramo de texto en MP3. */
export async function synthesizeElevenLabs(options: SynthesizeOptions): Promise<Uint8Array> {
  const text = options.text.trim()
  if (!text) throw new Error('No hay texto para leer.')
  if (text.length > MAX_SPEAK_CHARS) throw new Error('El tramo a leer es demasiado largo.')
  if (!options.apiKey.trim()) throw new Error('Falta la API key de ElevenLabs.')
  if (!options.voiceId.trim()) throw new Error('Elegí una voz de ElevenLabs en Configuración > Voz.')
  const url = `${options.baseUrl ?? elevenlabsBaseUrl()}/v1/text-to-speech/${encodeURIComponent(options.voiceId)}?output_format=mp3_44100_128`
  const signals = [AbortSignal.timeout(REQUEST_TIMEOUT_MS), ...(options.signal ? [options.signal] : [])]
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'xi-api-key': options.apiKey, 'content-type': 'application/json', accept: 'audio/mpeg' },
    body: JSON.stringify({ text, model_id: options.modelId || DEFAULT_ELEVENLABS_MODEL }),
    signal: AbortSignal.any(signals)
  })
  if (!response.ok) throw new Error(await errorFor(response))
  const audio = new Uint8Array(await response.arrayBuffer())
  if (audio.length === 0) throw new Error('ElevenLabs devolvió un audio vacío.')
  return audio
}

export interface ListVoicesOptions {
  apiKey: string
  baseUrl?: string
  signal?: AbortSignal
}

/** Voces disponibles en la cuenta (las predeterminadas y las propias). */
export async function listElevenLabsVoices(options: ListVoicesOptions): Promise<ElevenLabsVoice[]> {
  if (!options.apiKey.trim()) throw new Error('Falta la API key de ElevenLabs.')
  const signals = [AbortSignal.timeout(REQUEST_TIMEOUT_MS), ...(options.signal ? [options.signal] : [])]
  const response = await fetch(`${options.baseUrl ?? elevenlabsBaseUrl()}/v2/voices?page_size=100`, {
    headers: { 'xi-api-key': options.apiKey, accept: 'application/json' },
    signal: AbortSignal.any(signals)
  })
  if (!response.ok) throw new Error(await errorFor(response))
  const body = (await response.json()) as { voices?: Array<{ voice_id?: unknown; name?: unknown; category?: unknown }> }
  return (body.voices ?? [])
    .filter(voice => typeof voice.voice_id === 'string' && typeof voice.name === 'string')
    .map(voice => ({
      voiceId: voice.voice_id as string,
      name: voice.name as string,
      ...(typeof voice.category === 'string' ? { category: voice.category } : {})
    }))
}
