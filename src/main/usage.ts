// E2.3 (docs/_arch/evolucion/CONTRACT_E2_TAREAS_CON_EVIDENCIA.md §6; detalle en CONTRACT_E4_EFICIENCIA_MEDIBLE.md
// §3.1): consumo de cada ejecucion, CON PROCEDENCIA. Un lector puro por runtime, sobre lo que el runtime realmente
// informa (formas confirmadas con salidas reales: tests/regression/_fixtures/usage/ y _fixtures/deepseek-pwa/).
//
// Regla: lo que no se informa queda `undefined` con `...Source: 'unknown'`. NUNCA 0. Un 0 que el runtime manda en un
// turno sin respuesta del proveedor (capturado real: Claude CLI con la sesion vencida manda todo en 0) tampoco es un
// consumo de 0: es desconocido. Un costo 0 de una suscripcion tampoco se registra.
import { asRecord } from '../shared/agent-event-text'
import type { UsageRecord } from '../shared/types'

/** El desglose que leen los runtimes API (api-agent-runtime.ts, UsageBreakdown), sin importar ese modulo. */
type ApiUsageBreakdown = { total: number; input?: number; output?: number; cached?: number; reasoning?: number; cacheWrite?: number }

export function unknownUsage(): UsageRecord {
  return { tokenSource: 'unknown', costSource: 'unknown', sources: [] }
}

/** Un conteo valido (numero finito >= 0), o undefined. */
const count = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined)
const sum = (...values: Array<number | undefined>): number | undefined => {
  const present = values.filter((value): value is number => value !== undefined)
  return present.length > 0 ? present.reduce((a, b) => a + b, 0) : undefined
}
/** Saca las claves undefined (el registro guardado queda limpio). */
function compact(record: UsageRecord): UsageRecord {
  return Object.fromEntries(Object.entries(record).filter(([, value]) => value !== undefined)) as unknown as UsageRecord
}

/**
 * Claude Code CLI: el resultado final (`--output-format json`, y la linea `type: 'result'` de stream-json).
 * Campos confirmados con la salida real de 2.1.275: `usage.{input_tokens, cache_creation_input_tokens,
 * cache_read_input_tokens, output_tokens, output_tokens_details.thinking_tokens}`, `total_cost_usd`,
 * `duration_api_ms`, `is_error`. Semantica de la API de Anthropic: `input_tokens` NO incluye lo cacheado, asi que
 * `inputTokens` = input + escritura + lectura de cache (todo lo que entro), y `cachedTokens` = lectura de cache.
 * `total_cost_usd` queda como `provider-estimate` (contrato E4 §3.1: con suscripcion no se sabe si es un cargo real).
 */
export function usageFromClaudeResult(raw: unknown): UsageRecord {
  const result = asRecord(raw)
  const usage = asRecord(result.usage)
  const providerMs = count(result.duration_api_ms)
  if (result.is_error === true && !providerMs) return unknownUsage() // sin respuesta del proveedor: nada se consumio que se sepa
  const input = count(usage.input_tokens)
  const cacheWrite = count(usage.cache_creation_input_tokens)
  const cacheRead = count(usage.cache_read_input_tokens)
  const output = count(usage.output_tokens)
  const tokensReported = input !== undefined || output !== undefined
  const cost = count(result.total_cost_usd)
  const inputTokens = tokensReported ? sum(input, cacheWrite, cacheRead) : undefined
  return compact({
    inputTokens,
    outputTokens: tokensReported ? output : undefined,
    cachedTokens: tokensReported ? cacheRead : undefined,
    reasoningTokens: tokensReported ? count(asRecord(usage.output_tokens_details).thinking_tokens) : undefined,
    totalTokens: tokensReported ? sum(inputTokens, output) : undefined,
    providerDurationMs: providerMs || undefined,
    costUsd: cost ? cost : undefined,
    tokenSource: tokensReported ? 'reported' : 'unknown',
    costSource: cost ? 'provider-estimate' : 'unknown',
    sources: [
      ...(tokensReported ? ['claude-cli:result.usage'] : []),
      ...(cost ? ['claude-cli:result.total_cost_usd'] : []),
      ...(providerMs ? ['claude-cli:result.duration_api_ms'] : [])
    ]
  })
}

/**
 * Antigravity CLI: el sobre final de `agy -p … --output-format json`. Confirmado con la salida real de agy 1.3.3:
 * `usage.{input_tokens, output_tokens, thinking_tokens, cache_read_tokens, total_tokens}` y `duration_seconds`. En la
 * captura real total = input + output, asi que el razonamiento (`thinking_tokens`) ya esta dentro de output. No
 * informa costo. `duration_seconds` es la duracion que informa el CLI.
 */
export function usageFromAntigravityEnvelope(raw: unknown): UsageRecord {
  const envelope = asRecord(raw)
  if (envelope.status === 'ERROR') return unknownUsage()
  const usage = asRecord(envelope.usage)
  const input = count(usage.input_tokens)
  const output = count(usage.output_tokens)
  const tokensReported = input !== undefined || output !== undefined
  const seconds = count(envelope.duration_seconds)
  return compact({
    inputTokens: tokensReported ? input : undefined,
    outputTokens: tokensReported ? output : undefined,
    cachedTokens: tokensReported ? count(usage.cache_read_tokens) : undefined,
    reasoningTokens: tokensReported ? count(usage.thinking_tokens) : undefined,
    totalTokens: tokensReported ? count(usage.total_tokens) ?? sum(input, output) : undefined,
    providerDurationMs: seconds ? Math.round(seconds * 1000) : undefined,
    tokenSource: tokensReported ? 'reported' : 'unknown',
    costSource: 'unknown',
    sources: [...(tokensReported ? ['antigravity:usage'] : []), ...(seconds ? ['antigravity:duration_seconds'] : [])]
  })
}

interface CodexBreakdown { totalTokens?: number; inputTokens?: number; cachedInputTokens?: number; outputTokens?: number; reasoningOutputTokens?: number }
const CODEX_FIELDS = ['totalTokens', 'inputTokens', 'cachedInputTokens', 'outputTokens', 'reasoningOutputTokens'] as const

/**
 * Codex app-server: las notificaciones `thread/tokenUsage/updated` de UN turno (sus `params`, en orden) y el
 * `turn/completed`. Forma confirmada con los tipos generados de codex 0.157.1 y con un turno real:
 * `tokenUsage.total` es lo acumulado del HILO y `tokenUsage.last` lo del ultimo pedido. El consumo del turno es el
 * total al final menos lo que el hilo ya tenia antes (total - last de la primera notificacion del turno): asi no se
 * cuenta dos veces si el app-server repite una notificacion. Semantica de OpenAI: `inputTokens` incluye lo cacheado.
 * La duracion sale de `turn.durationMs`. No informa costo.
 */
export function usageFromCodexTurn(tokenUpdates: unknown[], turnCompleted?: unknown): UsageRecord {
  const breakdown = (value: unknown): CodexBreakdown => asRecord(value) as CodexBreakdown
  const usages = tokenUpdates.map(update => asRecord(asRecord(update).tokenUsage)).filter(usage => Object.keys(usage).length > 0)
  const durationMs = count(asRecord(asRecord(turnCompleted).turn).durationMs)
  let turn: Partial<Record<(typeof CODEX_FIELDS)[number], number>> | null = null
  if (usages.length > 0) {
    const first = usages[0]
    const final = breakdown(usages[usages.length - 1].total)
    turn = {}
    for (const field of CODEX_FIELDS) {
      const finalValue = count(final[field])
      const before = (count(breakdown(first.total)[field]) ?? 0) - (count(breakdown(first.last)[field]) ?? 0)
      if (finalValue !== undefined) turn[field] = Math.max(0, finalValue - Math.max(0, before))
    }
  }
  const tokensReported = turn !== null && (turn.inputTokens !== undefined || turn.outputTokens !== undefined)
  return compact({
    inputTokens: tokensReported ? turn!.inputTokens : undefined,
    outputTokens: tokensReported ? turn!.outputTokens : undefined,
    cachedTokens: tokensReported ? turn!.cachedInputTokens : undefined,
    reasoningTokens: tokensReported ? turn!.reasoningOutputTokens : undefined,
    totalTokens: tokensReported ? turn!.totalTokens : undefined,
    providerDurationMs: durationMs || undefined,
    tokenSource: tokensReported ? 'reported' : 'unknown',
    costSource: 'unknown',
    sources: [...(tokensReported ? ['codex:thread/tokenUsage/updated'] : []), ...(durationMs ? ['codex:turn/completed.turn.durationMs'] : [])]
  })
}

/**
 * DeepSeek PWA: `accumulated_token_usage` de cada respuesta (una por ronda del bucle TOOL_CALL), tal como lo manda la
 * pagina. En las salidas reales arranca en 0 en el objeto inicial de la respuesta y termina en el total (76 y 273):
 * parece contar los tokens de ESA respuesta, pero la pagina no lo documenta -- se guarda como `totalTokens` (sin
 * repartir entrada/salida) y la procedencia lo dice. Rondas que no lo informaron no suman nada.
 */
export function usageFromDeepSeekRounds(roundTokens: Array<number | null | undefined>): UsageRecord {
  const reported = roundTokens.map(count).filter((value): value is number => value !== undefined)
  if (reported.length === 0) return unknownUsage()
  return {
    totalTokens: reported.reduce((a, b) => a + b, 0),
    tokenSource: 'reported',
    costSource: 'unknown',
    sources: [`deepseek-pwa:response.accumulated_token_usage (${reported.length} de ${roundTokens.length} respuestas; por respuesta, sin documentar)`]
  }
}

/** E4.1: el consumo de las llamadas al modelo barato (explore, compactacion): la suma de lo que informo cada
 *  respuesta. Si alguna respuesta no informo, la fuente lo dice ("N de M respuestas"); si ninguna, desconocido. */
export function usageFromAuxiliaryCalls(purpose: string, kind: string, responses: Array<ApiUsageBreakdown | undefined>): UsageRecord {
  const reported = responses.filter((item): item is ApiUsageBreakdown => Boolean(item))
  if (reported.length === 0) return unknownUsage()
  const field = (pick: (item: (typeof reported)[number]) => number | undefined): number | undefined => {
    const values = reported.map(pick).map(count).filter((value): value is number => value !== undefined)
    return values.length > 0 ? values.reduce((a, b) => a + b, 0) : undefined
  }
  const input = field(item => item.input)
  const output = field(item => item.output)
  const total = field(item => (item.total > 0 ? item.total : undefined))
  const partial = reported.length < responses.length ? ` (${reported.length} de ${responses.length} respuestas)` : ''
  return compact({
    inputTokens: input,
    outputTokens: output,
    cachedTokens: field(item => item.cached),
    cacheWriteTokens: field(item => item.cacheWrite),
    reasoningTokens: field(item => item.reasoning),
    totalTokens: total ?? sum(input, output),
    tokenSource: 'reported',
    costSource: 'unknown',
    sources: [`${purpose}:${kind}:usage${partial}`]
  })
}

/** Runtimes API: el desglose que ya acumula ApiAgentRuntime en todas las vueltas del turno (ApiAgentResult.usage). */
export function usageFromApiResult(runtime: string, usage?: ApiUsageBreakdown): UsageRecord {
  if (!usage) return unknownUsage()
  const input = count(usage.input)
  const output = count(usage.output)
  const total = usage.total > 0 ? usage.total : undefined
  if (input === undefined && output === undefined && total === undefined) return unknownUsage()
  return compact({
    inputTokens: input,
    outputTokens: output,
    cachedTokens: count(usage.cached),
    cacheWriteTokens: count(usage.cacheWrite),
    reasoningTokens: count(usage.reasoning),
    totalTokens: total ?? sum(input, output),
    tokenSource: 'reported',
    costSource: 'unknown',
    sources: [`api:${runtime}:usage`]
  })
}
