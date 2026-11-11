// E4.3 (docs/_arch/evolucion/CONTRACT_E4_EFICIENCIA_MEDIBLE.md §3.1): costo calculado con la tabla de precios
// versionada (price-table-data.ts). Pura: recibe el consumo, la conexion y la tabla, y devuelve el consumo con
// `costUsd` + `costSource: 'price-table'` -- o el mismo consumo sin tocar cuando no corresponde o no se puede saber:
// - una conexion por suscripcion (o sin modo conocido) nunca recibe precio;
// - un costo que ya informo el proveedor u observado no se pisa;
// - sin tokens informados, o con tokens que no cierran contra el total, no se calcula;
// - solo los runtimes cuya forma de contar esta confirmada: en `anthropic-api` la entrada NO incluye el cache (lectura
//   `cache_read_input_tokens` y escritura `cache_creation_input_tokens` van aparte); en Foundry/Responses, Chat
//   Completions, Gemini y Codex la entrada SI incluye los tokens leidos del cache;
// - si hubo cache y la entrada de la tabla no tiene ese precio, no se calcula.
import { readFileSync } from 'node:fs'
import type { AuthMode, ProviderType, UsageRecord } from '../shared/types'
import { PRICE_TABLE } from './price-table-data'

export interface PriceEntry {
  /** Identificador de la entrada (queda en la fuente del costo). */
  id: string
  providerTypes: ProviderType[]
  /** Ids exactos del modelo, como se configuran en la conexion. */
  models: string[]
  inputPerMTok: number
  outputPerMTok: number
  /** Tokens leidos del cache. */
  cachedInputPerMTok?: number
  /** Tokens escritos al cache (Anthropic). */
  cacheWritePerMTok?: number
  /** Cuando se comprobo el precio (AAAA-MM-DD) y de donde. */
  checkedAt: string
  source: string
}

export interface PriceTable {
  version: string
  currency: 'USD'
  entries: PriceEntry[]
}

export interface PricedConnection {
  authMode?: AuthMode
  providerType: ProviderType | string
  runtime: string
  /** Id del modelo tal como lo manda la conexion (ModelProfile.model / EngineIdentity.modelString). */
  model: string
}

const CACHE_SEPARATE = new Set(['anthropic-api'])
const CACHE_INCLUDED = new Set(['foundry', 'openai-chat', 'gemini-api', 'codex'])

/** La tabla vigente: la del repo. AMATISTA_PRICE_TABLE_FILE (un JSON con la misma forma) la reemplaza, solo para
 *  pruebas -- mismo patron que AMATISTA_MAIN_BACKSTOP_MS. Un archivo ilegible se ignora (queda la del repo). */
export function activePriceTable(): PriceTable {
  const file = process.env.AMATISTA_PRICE_TABLE_FILE?.trim()
  if (!file) return PRICE_TABLE
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as PriceTable
    return Array.isArray(parsed.entries) && typeof parsed.version === 'string' ? parsed : PRICE_TABLE
  } catch {
    return PRICE_TABLE
  }
}

export function findPriceEntry(connection: PricedConnection, table: PriceTable = activePriceTable()): PriceEntry | null {
  const model = connection.model.trim().toLowerCase()
  if (!model) return null
  return table.entries.find(entry =>
    entry.providerTypes.includes(connection.providerType as ProviderType) && entry.models.some(id => id.trim().toLowerCase() === model)) ?? null
}

const perToken = (pricePerMTok: number): number => pricePerMTok / 1_000_000

/** El consumo con su costo calculado por la tabla, o el mismo consumo sin tocar (ver la cabecera). */
export function priceUsage(usage: UsageRecord, connection: PricedConnection, table: PriceTable = activePriceTable()): UsageRecord {
  if (connection.authMode !== 'api-key') return usage
  if (usage.costSource !== 'unknown' || usage.costUsd !== undefined) return usage
  if (usage.tokenSource !== 'reported') return usage
  const separate = CACHE_SEPARATE.has(connection.runtime)
  if (!separate && !CACHE_INCLUDED.has(connection.runtime)) return usage
  const entry = findPriceEntry(connection, table)
  if (!entry) return usage

  const input = usage.inputTokens
  const output = usage.outputTokens
  if (input === undefined || output === undefined) return usage
  const cached = usage.cachedTokens ?? 0
  const cacheWrite = usage.cacheWriteTokens ?? 0
  if (cached > 0 && entry.cachedInputPerMTok === undefined) return usage
  if (cacheWrite > 0 && entry.cacheWritePerMTok === undefined) return usage
  if (!separate && cached > input) return usage
  // Los tokens tienen que cerrar: un total mayor que lo desglosado son tokens sin precio conocido (no se calcula).
  if (usage.totalTokens !== undefined && usage.totalTokens !== input + output) return usage

  const uncachedInput = separate ? input : input - cached
  const cost =
    uncachedInput * perToken(entry.inputPerMTok) +
    cached * perToken(entry.cachedInputPerMTok ?? 0) +
    cacheWrite * perToken(entry.cacheWritePerMTok ?? 0) +
    output * perToken(entry.outputPerMTok)
  return {
    ...usage,
    costUsd: Math.round(cost * 1_000_000) / 1_000_000,
    costSource: 'price-table',
    sources: [...usage.sources, `price-table:${table.version}:${entry.id} (${entry.checkedAt})`]
  }
}
