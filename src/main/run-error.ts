// E4.2 (docs/_arch/evolucion/CONTRACT_E4_EFICIENCIA_MEDIBLE.md §3.3): errores y limites CLASIFICADOS. Antes, cada
// runtime lanzaba un texto ("<X> fallo 429: ...", "Se alcanzo el limite de 60 iteraciones...", "Claude termino con
// codigo 1...") y nada distinguia un limite de frecuencia de uno de longitud o de un corte por tiempo: para medir
// "limites alcanzados" habia que leer mensajes. Ahora:
// - donde el dato es estructurado (estado HTTP, `subtype`/`api_error_status` de Claude CLI, `rate_limit_event`,
//   `codexErrorInfo` de Codex, el veredicto del stream de DeepSeek, el tope de rondas, los relojes de tiempo), el
//   origen lanza un `RunFailure` con su `kind`, sin cambiar el texto que ve el usuario;
// - lo demas se clasifica por el texto (`classifyFailureText`), y lo que no se reconoce queda `unknown` (nunca se
//   adivina un tipo).
// runTurnForWindow guarda el `RunError` de cada ejecucion que no termina bien (task_runs.error_json).
import { redactSecrets } from './redact-secrets'
import type { RunError, RunErrorKind } from '../shared/types'

/** Cuanto del mensaje se guarda (sin secretos reconocibles). */
export const RUN_ERROR_EXCERPT_CHARS = 500

/** Un error de un turno con su tipo ya decidido en el origen (el texto es el mismo que antes). */
export class RunFailure extends Error {
  readonly kind: RunErrorKind
  readonly httpStatus?: number
  constructor(message: string, kind: RunErrorKind, extra: { httpStatus?: number; cause?: unknown } = {}) {
    super(message, extra.cause !== undefined ? { cause: extra.cause } : undefined)
    this.name = 'RunFailure'
    this.kind = kind
    if (extra.httpStatus !== undefined) this.httpStatus = extra.httpStatus
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Clasificadores puros

const CONTEXT_LENGTH = /context[_ ]length|context window|maximum context|prompt is too long|too many tokens|input token count|exceeds the maximum number of tokens|reduce the length|conversation is too long|limite de longitud|长度上限|对话长度/i
const RATE_LIMIT = /rate[_ ]?limit|too many requests|too frequent|usage limit|hit your (usage )?limit|quota|resource[_ ]exhausted|limito la frecuencia/i
const AUTH = /unauthori[sz]ed|failed to authenticate|authentication|invalid (x-)?api[ _-]?key|incorrect api key|oauth|not logged in|\/login|permission[_ ]denied|forbidden/i
const TIMEOUT = /tiempo de espera agotado|timed? ?out|no dio noticias|dejo de responder|sin completarse|backstop/i
const NETWORK = /fetch failed|socket hang up|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ENETUNREACH|la conexion con .* fallo|network error/i
const NETWORK_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EPIPE', 'UND_ERR_SOCKET'])
const TIMEOUT_CODES = new Set(['ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'])

/** Tipo de una respuesta HTTP no exitosa. El estado manda; el cuerpo solo distingue longitud dentro de un 400. */
export function kindFromHttpStatus(status: number, body = ''): RunErrorKind {
  if (status === 429) return 'rate_limit'
  if (status === 401 || status === 403) return 'auth'
  if (status === 408 || status === 504) return 'timeout'
  if ((status === 400 || status === 413 || status === 422) && CONTEXT_LENGTH.test(body)) return 'context_length'
  return 'http'
}

/** Tipo por el texto de un error que no trae estructura. Lo que no se reconoce queda `unknown`. */
export function classifyFailureText(text: string): RunErrorKind {
  if (CONTEXT_LENGTH.test(text)) return 'context_length'
  if (RATE_LIMIT.test(text)) return 'rate_limit'
  if (AUTH.test(text)) return 'auth'
  if (TIMEOUT.test(text)) return 'timeout'
  if (NETWORK.test(text)) return 'network'
  return 'unknown'
}

/** Claude CLI: la linea de resultado (`is_error`) y si en el turno llego un `rate_limit_event` rechazado. */
export function classifyClaudeResult(record: Record<string, unknown> | null, rateLimitRejected = false): { kind: RunErrorKind; httpStatus?: number } {
  if (record?.subtype === 'error_max_turns') return { kind: 'max_turns' }
  const status = Number(record?.api_error_status)
  if (Number.isInteger(status) && status >= 400) {
    return { kind: kindFromHttpStatus(status, String(record?.result ?? '')), httpStatus: status }
  }
  const text = [record?.result, record?.terminal_reason].filter(value => typeof value === 'string').join(' ')
  const byText = text ? classifyFailureText(text) : 'unknown'
  if (byText !== 'unknown') return { kind: byText }
  return { kind: rateLimitRejected ? 'rate_limit' : 'unknown' }
}

/** Claude CLI: `rate_limit_event` dice si el pedido quedo rechazado por el limite de la suscripcion. */
export function isRejectedRateLimitEvent(record: Record<string, unknown>): boolean {
  if (record.type !== 'rate_limit_event') return false
  const info = (typeof record.rate_limit_info === 'object' && record.rate_limit_info !== null ? record.rate_limit_info : record) as Record<string, unknown>
  return info.status === 'rejected'
}

/** Codex app-server (protocolo v2 de codex 0.157.1, `TurnError.codexErrorInfo`). */
export function classifyCodexTurnError(error: unknown): { kind: RunErrorKind; httpStatus?: number } {
  const record = (typeof error === 'object' && error !== null ? error : {}) as Record<string, unknown>
  const info = record.codexErrorInfo
  if (typeof info === 'string') {
    switch (info) {
      case 'contextWindowExceeded': return { kind: 'context_length' }
      case 'usageLimitExceeded':
      case 'rateLimitExceeded':
      case 'sessionBudgetExceeded': return { kind: 'rate_limit' }
      case 'unauthorized': return { kind: 'auth' }
      case 'badRequest': return { kind: 'http', httpStatus: 400 }
      case 'internalServerError':
      case 'serverOverloaded': return { kind: 'http' }
      default: break
    }
  } else if (typeof info === 'object' && info !== null) {
    const [variant, detail] = Object.entries(info as Record<string, unknown>)[0] ?? []
    const status = Number((detail as Record<string, unknown> | undefined)?.httpStatusCode)
    if (Number.isInteger(status) && status >= 400) return { kind: kindFromHttpStatus(status, String(record.message ?? '')), httpStatus: status }
    if (variant === 'httpConnectionFailed' || variant === 'responseStreamConnectionFailed' || variant === 'responseStreamDisconnected') return { kind: 'network' }
  }
  const message = typeof record.message === 'string' ? record.message : ''
  return { kind: message ? classifyFailureText(message) : 'unknown' }
}

/** DeepSeek PWA: el veredicto del stream (deepseek-pwa-stream.ts, describeStreamOutcome). */
export function classifyDeepSeekVerdict(limit: string | undefined, outcome: { httpStatus: number | null; networkError: string | null; inactivityTimeout: boolean }): { kind: RunErrorKind; httpStatus?: number } {
  if (limit === 'rate-limit') return { kind: 'rate_limit' }
  if (limit === 'context-length') return { kind: 'context_length' }
  if (outcome.networkError) return { kind: 'network' }
  if (outcome.inactivityTimeout) return { kind: 'timeout' }
  if (typeof outcome.httpStatus === 'number' && outcome.httpStatus >= 400) return { kind: kindFromHttpStatus(outcome.httpStatus), httpStatus: outcome.httpStatus }
  return { kind: 'unknown' }
}

// ---------------------------------------------------------------------------------------------------------------

export function runErrorExcerpt(text: string): string {
  const clean = redactSecrets(text.trim())
  return clean.length > RUN_ERROR_EXCERPT_CHARS ? `${clean.slice(0, RUN_ERROR_EXCERPT_CHARS - 1)}…` : clean
}

function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' ? code : ''
}

/** El `RunError` de un error que corto un turno: el tipo decidido en el origen si lo hay (recorriendo `cause`, que es
 *  como un runtime reenvuelve un error sin perderlo), el codigo de red de Node, o el texto. */
export function runErrorFrom(error: unknown, provider: string): RunError {
  const message = error instanceof Error ? error.message : String(error)
  let current: unknown = error
  for (let depth = 0; current && depth < 5; depth++) {
    if (current instanceof RunFailure) {
      return { kind: current.kind, provider, ...(current.httpStatus !== undefined ? { httpStatus: current.httpStatus } : {}), excerpt: runErrorExcerpt(message) }
    }
    if (current instanceof Error && current.name === 'TurnCancelledError') return { kind: 'cancelled', provider, excerpt: runErrorExcerpt(message) }
    const code = errorCode(current)
    if (NETWORK_CODES.has(code)) return { kind: 'network', provider, excerpt: runErrorExcerpt(`${message} (${code})`) }
    if (TIMEOUT_CODES.has(code)) return { kind: 'timeout', provider, excerpt: runErrorExcerpt(`${message} (${code})`) }
    current = (current as { cause?: unknown }).cause
  }
  return { kind: classifyFailureText(message), provider, excerpt: runErrorExcerpt(message) }
}
