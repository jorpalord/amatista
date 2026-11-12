// Voz, VZ1 (docs/_experiments/cubic-interface/VZ1.md): reglas puras del dictado y de la lectura en voz alta. Sin DOM
// ni Electron: las usan el renderer y main, y despues un cliente XR (VZ4) con el mismo criterio.

/** Whisper trabaja a 16 kHz mono: el audio se reduce a eso antes de salir del renderer. */
export const DICTATION_SAMPLE_RATE = 16000
/** Tope de un dictado: al llegar, se corta y se transcribe lo grabado. */
export const MAX_DICTATION_MS = 60_000
/** Cada cuanto se pide una transcripcion parcial mientras se habla (si no hay otra en curso). */
export const PARTIAL_INTERVAL_MS = 2000
/** Un toque mas corto que esto deja el microfono abierto (modo toque); mas largo, es pulsar para hablar. */
export const HOLD_THRESHOLD_MS = 350
/** Nivel (RMS) por debajo del cual una grabacion completa se considera silencio y no se transcribe. */
export const SILENCE_RMS = 0.004
/** Tope de lo que se lee de una respuesta (costo y paciencia): el resto queda en pantalla. */
export const MAX_READ_CHARS = 2500
/** Tamano de cada tramo que se manda a la voz (ElevenLabs y las voces del sistema cortan textos largos). */
export const SPEECH_CHUNK_CHARS = 400

/** Modelos de ElevenLabs que se ofrecen; el primero es el predeterminado (rapido y multilingue). */
export const ELEVENLABS_MODELS: ReadonlyArray<{ id: string; label: string }> = [
  { id: 'eleven_flash_v2_5', label: 'Flash v2.5 (rápido)' },
  { id: 'eleven_multilingual_v2', label: 'Multilingual v2 (más natural)' },
  { id: 'eleven_v3', label: 'v3 (expresivo)' }
]
export const DEFAULT_ELEVENLABS_MODEL = ELEVENLABS_MODELS[0].id

export const CODE_NOTICE = 'Te dejé código en pantalla.'
export const TABLE_NOTICE = 'Te dejé una tabla en pantalla.'
export const TRUNCATED_NOTICE = 'La respuesta sigue en pantalla.'

/** Une los bloques de audio capturados en uno solo. */
export function joinChunks(chunks: Float32Array[]): Float32Array {
  let length = 0
  for (const chunk of chunks) length += chunk.length
  const out = new Float32Array(length)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.length
  }
  return out
}

/** Reduce el audio a 16 kHz promediando cada tramo (filtro de caja: suficiente para voz y evita el aliasing grueso). */
export function resampleTo16k(input: Float32Array, fromRate: number): Float32Array {
  if (!Number.isFinite(fromRate) || fromRate <= 0) throw new Error(`frecuencia invalida: ${fromRate}`)
  if (fromRate === DICTATION_SAMPLE_RATE) return input.slice()
  if (fromRate < DICTATION_SAMPLE_RATE) throw new Error(`frecuencia menor a 16 kHz: ${fromRate}`)
  const ratio = fromRate / DICTATION_SAMPLE_RATE
  const outLength = Math.floor(input.length / ratio)
  const out = new Float32Array(outLength)
  for (let i = 0; i < outLength; i++) {
    const start = Math.floor(i * ratio)
    const end = Math.min(input.length, Math.max(start + 1, Math.floor((i + 1) * ratio)))
    let sum = 0
    for (let j = start; j < end; j++) sum += input[j]
    out[i] = sum / (end - start)
  }
  return out
}

/** Nivel RMS de un tramo (0 a 1). */
export function rms(samples: Float32Array): number {
  if (samples.length === 0) return 0
  let sum = 0
  for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i]
  return Math.sqrt(sum / samples.length)
}

/** WAV PCM de 16 bits, mono. Vive solo en memoria: nunca se escribe a disco. */
export function encodeWav(samples: Float32Array, sampleRate = DICTATION_SAMPLE_RATE): Uint8Array {
  const dataBytes = samples.length * 2
  const buffer = new ArrayBuffer(44 + dataBytes)
  const view = new DataView(buffer)
  const ascii = (offset: number, text: string): void => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i))
  }
  ascii(0, 'RIFF')
  view.setUint32(4, 36 + dataBytes, true)
  ascii(8, 'WAVE')
  ascii(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true) // PCM
  view.setUint16(22, 1, true) // mono
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  ascii(36, 'data')
  view.setUint32(40, dataBytes, true)
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]))
    view.setInt16(44 + i * 2, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true)
  }
  return new Uint8Array(buffer)
}

export interface WavInfo {
  sampleRate: number
  channels: number
  bitsPerSample: number
  dataBytes: number
  durationMs: number
}

/** Lee la cabecera de un WAV PCM. null si no es un WAV PCM valido (main no le pasa otra cosa al motor). */
export function parseWav(bytes: Uint8Array): WavInfo | null {
  if (bytes.length < 44) return null
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const tag = (offset: number): string => String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3])
  if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE') return null
  let offset = 12
  let format: { audioFormat: number; channels: number; sampleRate: number; bitsPerSample: number } | null = null
  while (offset + 8 <= bytes.length) {
    const id = tag(offset)
    const size = view.getUint32(offset + 4, true)
    const body = offset + 8
    if (id === 'fmt ') {
      if (size < 16 || body + 16 > bytes.length) return null
      format = {
        audioFormat: view.getUint16(body, true),
        channels: view.getUint16(body + 2, true),
        sampleRate: view.getUint32(body + 4, true),
        bitsPerSample: view.getUint16(body + 14, true)
      }
    } else if (id === 'data') {
      if (!format || format.audioFormat !== 1 || format.channels < 1 || format.sampleRate <= 0 || format.bitsPerSample !== 16) return null
      const dataBytes = Math.min(size, bytes.length - body)
      const bytesPerSecond = format.sampleRate * format.channels * 2
      return {
        sampleRate: format.sampleRate,
        channels: format.channels,
        bitsPerSample: format.bitsPerSample,
        dataBytes,
        durationMs: Math.round((dataBytes / bytesPerSecond) * 1000)
      }
    }
    offset = body + size + (size % 2)
  }
  return null
}

/** Frases que Whisper inventa sobre silencio o ruido, y marcas que no son habla. */
const NON_SPEECH = [
  /\[[^\]\n]{0,40}\]/g, // [BLANK_AUDIO], [Música], [ Silencio ]
  /\((?:m[uú]sica|music|aplausos|risas|silencio|ruido|inaudible)[^)\n]{0,20}\)/gi,
  /\*\s*(?:m[uú]sica|music|risas|aplausos)\s*\*/gi,
  /subt[ií]tulos (?:realizados )?por la comunidad de amara\.org\.?/gi
]

/** Limpia la salida de Whisper: une los segmentos y saca lo que no es habla. */
export function cleanTranscript(raw: string): string {
  let text = raw.replace(/\r/g, '')
  for (const pattern of NON_SPEECH) text = text.replace(pattern, ' ')
  return text.replace(/\s+/g, ' ').trim()
}

/** Inserta lo dictado en el borrador, en la seleccion actual, con los espacios justos. Nunca envia nada. */
export function insertDictation(draft: string, start: number, end: number, text: string): { value: string; caret: number } {
  const from = Math.max(0, Math.min(start, draft.length))
  const to = Math.max(from, Math.min(end, draft.length))
  const clean = text.trim()
  if (!clean) return { value: draft, caret: to }
  const before = draft.slice(0, from)
  const after = draft.slice(to)
  const lead = before && !/\s$/.test(before) ? ' ' : ''
  const trail = after && !/^[\s.,;:!?)\]]/.test(after) ? ' ' : ''
  const inserted = lead + clean + trail
  return { value: before + inserted + after, caret: before.length + lead.length + clean.length }
}

/** Ctrl+Shift+Espacio: abre o cierra el microfono del panel con el foco. */
export function isDictationShortcut(event: { code?: string; key?: string; ctrlKey: boolean; shiftKey: boolean; altKey: boolean; metaKey: boolean }): boolean {
  return event.ctrlKey && event.shiftKey && !event.altKey && !event.metaKey && (event.code === 'Space' || event.key === ' ')
}

/** 0:07 */
export function formatDictationClock(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

/** El pedido de permiso de medios solo se acepta si es de audio y nada mas (nunca camara ni pantalla). */
export function isAudioOnlyMediaRequest(permission: string, mediaTypes: readonly string[] | undefined): boolean {
  return permission === 'media' && Array.isArray(mediaTypes) && mediaTypes.length > 0 && mediaTypes.every(type => type === 'audio')
}

const SENTENCE_END = /[.!?…:;]$/

function endSentence(line: string): string {
  const trimmed = line.trim()
  if (!trimmed) return ''
  return SENTENCE_END.test(trimmed) ? trimmed : `${trimmed}.`
}

const CODE_TOKEN = '\u0000CODE\u0000'
const TABLE_TOKEN = '\u0000TABLE\u0000'

function isTableSeparator(line: string): boolean {
  return /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/.test(line)
}

function replaceTables(text: string): { text: string; count: number } {
  const lines = text.split('\n')
  const out: string[] = []
  let count = 0
  let i = 0
  while (i < lines.length) {
    const isRow = (line: string | undefined): boolean => line !== undefined && /^\s*\|.*\|/.test(line)
    if (isRow(lines[i]) && lines[i + 1] !== undefined && isTableSeparator(lines[i + 1])) {
      let j = i + 2
      while (isRow(lines[j])) j++
      out.push('', TABLE_TOKEN, '')
      count++
      i = j
      continue
    }
    out.push(lines[i])
    i++
  }
  return { text: out.join('\n'), count }
}

function cutAtSentence(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  const slice = text.slice(0, maxChars)
  const lastEnd = Math.max(slice.lastIndexOf('. '), slice.lastIndexOf('! '), slice.lastIndexOf('? '), slice.lastIndexOf('… '))
  if (lastEnd > maxChars * 0.4) return slice.slice(0, lastEnd + 1)
  const lastSpace = slice.lastIndexOf(' ')
  return `${(lastSpace > 0 ? slice.slice(0, lastSpace) : slice).replace(/[,;:]$/, '')}…`
}

export interface SpeakableText {
  text: string
  omittedCode: number
  omittedTables: number
  truncated: boolean
}

/**
 * El texto que se lee de una respuesta: sin bloques de codigo, diffs ni tablas (se avisa una vez que quedaron en
 * pantalla), sin la sintaxis de Markdown, sin URLs ni emojis, y con un tope. Lo que no se lee nunca se manda a la voz
 * (con ElevenLabs, el codigo no sale de la PC).
 */
export function speakableText(markdown: string, maxChars = MAX_READ_CHARS): SpeakableText {
  let text = markdown.replace(/\r\n?/g, '\n')
  let omittedCode = 0
  // Bloques de codigo (``` o ~~~); uno sin cerrar llega hasta el final del texto: `(?![\s\S])` y no `$`, que con
  // la bandera m es el final de la linea (el resto del bloque se leeria).
  text = text.replace(/^[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n[ \t]*\1[ \t]*(?=\n|$)|(?![\s\S]))/gm, () => {
    omittedCode++
    return `\n\n${CODE_TOKEN}\n\n`
  })
  const tables = replaceTables(text)
  text = tables.text
  text = text
    .replace(/<[^>\n]+>/g, ' ') // etiquetas HTML
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ') // imagenes
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1') // enlaces: el texto
    .replace(/\bhttps?:\/\/\S+/gi, 'un enlace')
    .replace(/`([^`\n]+)`/g, (_match, code: string) => (code.length <= 40 ? code : 'código'))
    .replace(/\p{Extended_Pictographic}(️|‍\p{Extended_Pictographic})*/gu, ' ')

  const sentences: string[] = []
  let saidCode = false
  let saidTable = false
  for (const rawLine of text.split('\n')) {
    let line = rawLine.trim()
    if (!line) continue
    if (line === CODE_TOKEN) {
      if (!saidCode) sentences.push(CODE_NOTICE)
      saidCode = true
      continue
    }
    if (line === TABLE_TOKEN) {
      if (!saidTable) sentences.push(TABLE_NOTICE)
      saidTable = true
      continue
    }
    if (/^([-*_])(\s*\1){2,}$/.test(line)) continue // separador horizontal
    line = line
      .replace(/^#{1,6}\s+/, '')
      .replace(/^>\s?/, '')
      .replace(/^(?:[-*+]|\d{1,3}[.)])\s+/, '')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/__([^_]+)__/g, '$1')
      .replace(/~~([^~]+)~~/g, '$1')
      .replace(/(^|[\s(])\*([^*\s][^*]*)\*(?=[\s).,;:!?]|$)/g, '$1$2')
      .replace(/(^|[\s(])_([^_\s][^_]*)_(?=[\s).,;:!?]|$)/g, '$1$2')
      .replace(/\s+/g, ' ')
    const sentence = endSentence(line)
    if (sentence && /[\p{L}\p{N}]/u.test(sentence)) sentences.push(sentence)
  }

  let joined = sentences.join(' ').replace(/\s+([.,;:!?])/g, '$1').trim()
  let truncated = false
  if (joined.length > maxChars) {
    joined = `${cutAtSentence(joined, maxChars)} ${TRUNCATED_NOTICE}`
    truncated = true
  }
  return { text: joined, omittedCode, omittedTables: tables.count, truncated }
}

/** Parte un texto en tramos de hasta `maxChars`, por oraciones; una oracion larga se parte por comas o espacios. */
export function splitForSpeech(text: string, maxChars = SPEECH_CHUNK_CHARS): string[] {
  const clean = text.replace(/\s+/g, ' ').trim()
  if (!clean) return []
  const sentences = clean.match(/[^.!?…]+(?:[.!?…]+|$)/g)?.map(part => part.trim()).filter(Boolean) ?? [clean]
  const pieces: string[] = []
  for (const sentence of sentences) {
    if (sentence.length <= maxChars) {
      pieces.push(sentence)
      continue
    }
    let rest = sentence
    while (rest.length > maxChars) {
      const window = rest.slice(0, maxChars)
      const cut = Math.max(window.lastIndexOf(', '), window.lastIndexOf('; '))
      const at = cut > maxChars * 0.4 ? cut + 1 : window.lastIndexOf(' ') > 0 ? window.lastIndexOf(' ') : maxChars
      pieces.push(rest.slice(0, at).trim())
      rest = rest.slice(at).trim()
    }
    if (rest) pieces.push(rest)
  }
  const chunks: string[] = []
  let current = ''
  for (const piece of pieces) {
    if (!current) current = piece
    else if (current.length + 1 + piece.length <= maxChars) current = `${current} ${piece}`
    else {
      chunks.push(current)
      current = piece
    }
  }
  if (current) chunks.push(current)
  return chunks
}
