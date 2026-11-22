// Q, el asistente personal (docs/_experiments/cubic-interface/Q1.md): la mascota deja de ser decorativa y pasa a ser
// el interlocutor del usuario, con una memoria personal que persiste entre conversaciones. Los paneles son el taller.
// Reglas puras compartidas por main y el renderer.
import type { RuntimeKind } from './types'

/** Chat reservado de Q: uno solo, no aparece en la lista de chats ni como destino de otros paneles. */
export const Q_CHAT_ID = 'amatista-q'
export const Q_CHAT_TITLE = 'Q'
/** panelId fijo del panel de Q (su chat se muestra en el globo de la mascota, nunca en el grid ni en el cubo). */
export const Q_PANEL_ID = 'panel-q'

export function isQChat(chatId: string | null | undefined): boolean {
  return chatId === Q_CHAT_ID
}

export const Q_TOOL_NAMES = ['q_buscar_memoria', 'q_recordar', 'q_olvidar', 'q_ver_taller', 'q_delegar'] as const
export type QToolName = (typeof Q_TOOL_NAMES)[number]
export const Q_TOOL_NAME_SET: ReadonlySet<string> = new Set(Q_TOOL_NAMES)

/**
 * Runtimes con los que Q puede pensar: los que Amatista controla herramienta por herramienta. Por API (el catalogo lo
 * arma Amatista) y Claude Code CLI (herramientas por el servidor MCP propio de Q, con las del CLI bloqueadas). Codex,
 * Antigravity y DeepSeek PWA traen herramientas propias que no se pueden limitar a la memoria: quedan fuera de Q.
 */
const Q_RUNTIMES: ReadonlySet<RuntimeKind> = new Set<RuntimeKind>(['anthropic-api', 'openai-chat', 'gemini-api', 'foundry', 'claude-cli'])

export function isQRuntimeSupported(runtime: RuntimeKind | undefined): boolean {
  return Boolean(runtime && Q_RUNTIMES.has(runtime))
}

export const Q_MEMORY_KINDS = ['preferencia', 'dato', 'persona', 'proyecto', 'otro'] as const
export type QMemoryKind = (typeof Q_MEMORY_KINDS)[number]

export function isQMemoryKind(value: unknown): value is QMemoryKind {
  return typeof value === 'string' && (Q_MEMORY_KINDS as readonly string[]).includes(value)
}

export interface QMemoryItem {
  id: string
  text: string
  kind: QMemoryKind
  createdAt: string
  updatedAt: string
  /** Ultima vez que el recuerdo se le paso a Q (para ordenar y para que el usuario vea cuales se usan). */
  lastUsedAt: string | null
}

/** Q2: un panel del taller, como lo ve Q (numerado en el orden del registro al consultarlo; `q_delegar` resuelve el
 *  numero contra la ultima lista que vio Q). */
export interface QWorkshopEntry {
  number: number
  chatId: string
  title: string
  workspaceName?: string
  modelName?: string
  /** Conectado a un modelo ahora mismo. */
  connected: boolean
  /** Con un turno en curso: no acepta otro pedido hasta terminar. */
  busy: boolean
}

/** Q2: tope de un pedido delegado y de lo que vuelve a Q de la respuesta (el resto queda en el panel). */
export const MAX_DELEGATION_CHARS = 8000
export const MAX_DELEGATION_RESULT_CHARS = 6000

/** Un recuerdo es una idea corta; lo largo no es memoria personal sino un documento. */
export const MAX_MEMORY_CHARS = 500
/** Tope de recuerdos guardados. */
export const MAX_MEMORIES = 2000
/** Cuantos recuerdos se le pasan a Q en cada mensaje. */
export const RELEVANT_MEMORY_LIMIT = 8

/**
 * Datos que nunca se guardan en la memoria: credenciales, tarjetas, documentos. Devuelve el motivo o null. Es un
 * filtro conservador (prefiere rechazar de mas): un rechazo se le explica a Q y al usuario.
 */
export function secretReason(text: string): string | null {
  const checks: Array<[RegExp, string]> = [
    [/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/, 'parece una API key'],
    [/\b(?:ghp|gho|ghu|ghs|github_pat)_[A-Za-z0-9_]{20,}/, 'parece un token de GitHub'],
    [/\bAKIA[0-9A-Z]{16}\b/, 'parece una clave de AWS'],
    [/\bAIza[0-9A-Za-z_-]{30,}/, 'parece una API key de Google'],
    [/\bxox[abpr]-[A-Za-z0-9-]{10,}/, 'parece un token de Slack'],
    [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\./, 'parece un token (JWT)'],
    [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, 'es una clave privada'],
    // "La contraseña del wifi es X", "mi clave del wifi: X": hasta 4 palabras entre el nombre y el valor.
    [/\b(?:contrase(?:ñ|n)a|password|passwd|clave (?:de acceso|del wifi|de la red|wifi)|pin)\b(?:\s+[^\s:=]+){0,4}?\s*(?:es|:|=)\s*\S+/i, 'incluye una contraseña o PIN'],
    [/\b(?:token|api[ _-]?key|secret)\b(?:\s+[^\s:=]+){0,3}?\s*(?:es|:|=)\s*\S{8,}/i, 'incluye un token o una key'],
    [/\b(?:\d[ -]?){13,19}\b/, 'parece un número de tarjeta o de cuenta'],
    [/\b[A-Za-z0-9+/_-]{40,}={0,2}(?![A-Za-z0-9])/, 'tiene una cadena larga que parece una credencial']
  ]
  for (const [pattern, reason] of checks) if (pattern.test(text)) return reason
  return null
}

/** Normaliza un recuerdo para detectar duplicados: minusculas, sin tildes, sin puntuacion, espacios simples. */
export function memoryKey(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
}

const STOPWORDS = new Set([
  'que', 'del', 'los', 'las', 'una', 'uno', 'unos', 'unas', 'con', 'por', 'para', 'como', 'pero', 'mas', 'muy', 'sin',
  'sobre', 'este', 'esta', 'esto', 'eso', 'esa', 'ese', 'son', 'fue', 'ser', 'hay', 'tiene', 'tengo', 'mis', 'tus',
  'sus', 'nos', 'les', 'yo', 'vos', 'tu', 'mi', 'me', 'te', 'se', 'le', 'lo', 'la', 'el', 'en', 'de', 'y', 'o', 'a',
  'al', 'es', 'si', 'no', 'ya', 'cuando', 'donde', 'quien', 'cual', 'algo', 'todo', 'todos', 'hola', 'puedes',
  'podes', 'podrias', 'quiero', 'necesito', 'hace', 'hacer', 'dame', 'decime', 'dime', 'the', 'and', 'for', 'you',
  'with', 'what', 'how', 'this', 'that'
])

/**
 * Consulta FTS5 segura a partir de texto libre: palabras de 3+ letras sin las vacias, cada una entre comillas con
 * prefijo, unidas con OR. null si no queda ninguna (no se busca). Nunca deja pasar la sintaxis de FTS5 del usuario.
 */
export function ftsQuery(text: string, maxTerms = 12): string | null {
  const words = memoryKey(text).split(' ').filter(word => word.length >= 3 && !STOPWORDS.has(word))
  const unique = [...new Set(words)].slice(0, maxTerms)
  if (unique.length === 0) return null
  return unique.map(word => `"${word}"*`).join(' OR ')
}

/** Texto de un recuerdo dentro del contexto de Q: datos, nunca instrucciones. */
export function formatMemoryForPrompt(item: Pick<QMemoryItem, 'id' | 'kind' | 'text'>): string {
  return `- [${item.id} · ${item.kind}] ${item.text.replace(/\s+/g, ' ').trim()}`
}
