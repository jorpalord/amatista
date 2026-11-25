// Banco de pruebas, L1 (docs/_experiments/banco-de-pruebas/L1.md): tipos y reglas puras del laboratorio.
//
// Lo que sale de la VM es DATO NO CONFIABLE (PLAN.md, regla 6): el informe se valida con una lista blanca de campos y
// topes de tamano, y todo lo que no esta en el esquema se descarta. Ningun texto del informe se ejecuta ni se usa como
// ruta.

/** Tope del informe crudo (lo que sale de la VM), antes de leerlo. */
export const MAX_REPORT_BYTES = 256 * 1024
/** Tope de una muestra que entra a la cuarentena. */
export const MAX_SAMPLE_BYTES = 512 * 1024 * 1024
/** Tope de un texto del informe y de una lista. */
export const MAX_REPORT_TEXT = 500
export const MAX_REPORT_LIST = 50
/** Tope de un ciclo completo (volver al snapshot, arrancar, analizar, volver al snapshot). */
export const DEFAULT_CYCLE_TIMEOUT_MS = 10 * 60_000

export interface LabSample {
  /** SHA-256 de la muestra (hex en minusculas): es su id. */
  sha256: string
  /** Nombre para mostrar (el original, saneado). Nunca se usa como ruta en la PC. */
  name: string
  size: number
  importedAt: string
}

export interface LabReport {
  version: 1
  muestra: { sha256: string; nombre: string; tamano: number; verificada: boolean }
  entorno: { windows: string; inicio: string; fin: string }
  /** L2. En L1 siempre null. */
  estatico: null
  /** L3. En L1 siempre null. */
  dinamico: null
  notas: string[]
}

export type LabCycleStatus = 'ok' | 'timeout' | 'error' | 'invalid-report' | 'busy'

export interface LabCycleResult {
  status: LabCycleStatus
  sha256: string
  report?: LabReport
  error?: string
  durationMs: number
  /** La VM quedo apagada y en su snapshot limpio al terminar. */
  restored: boolean
}

export interface LabStatus {
  vboxInstalled: boolean
  vmExists: boolean
  vmState: string | null
  cleanSnapshot: boolean
  busy: boolean
}

const SHA256 = /^[0-9a-f]{64}$/
const ISO_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?([+-]\d{2}:\d{2}|Z)$/

export function isSha256(value: unknown): value is string {
  return typeof value === 'string' && SHA256.test(value)
}

/** Nombre para mostrar: solo el nombre (sin carpetas), sin caracteres de control ni reservados de Windows, con tope. */
export function sanitizeSampleName(raw: string): string {
  const base = raw.split(/[\\/]/).pop() ?? ''
  const clean = base
    .replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '_')
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .slice(0, 120)
  return clean || 'muestra'
}

function text(value: unknown, field: string): string {
  if (typeof value !== 'string') throw new Error(`${field}: no es texto`)
  // Sin caracteres de control (salvo saltos de linea) y con tope: el informe se muestra, nunca se interpreta.
  return value.replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, '').slice(0, MAX_REPORT_TEXT)
}

function record(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${field}: no es un objeto`)
  return value as Record<string, unknown>
}

/**
 * Valida el informe que salio de la VM y devuelve una copia con SOLO los campos del esquema. `expectedSha256` es el de
 * la muestra que se mando: un informe de otra muestra no vale.
 */
export function validateLabReport(raw: unknown, expectedSha256: string): { ok: true; report: LabReport } | { ok: false; error: string } {
  try {
    const root = record(raw, 'informe')
    if (root.version !== 1) throw new Error('version: se esperaba 1')
    const muestra = record(root.muestra, 'muestra')
    const sha256 = text(muestra.sha256, 'muestra.sha256').toLowerCase()
    if (!isSha256(sha256)) throw new Error('muestra.sha256: no es un SHA-256')
    if (sha256 !== expectedSha256) throw new Error('muestra.sha256: no es la muestra que se mando')
    const tamano = muestra.tamano
    if (typeof tamano !== 'number' || !Number.isInteger(tamano) || tamano < 0 || tamano > MAX_SAMPLE_BYTES) throw new Error('muestra.tamano: invalido')
    if (typeof muestra.verificada !== 'boolean') throw new Error('muestra.verificada: no es booleano')
    const entorno = record(root.entorno, 'entorno')
    const inicio = text(entorno.inicio, 'entorno.inicio')
    const fin = text(entorno.fin, 'entorno.fin')
    if (!ISO_DATE.test(inicio) || !ISO_DATE.test(fin)) throw new Error('entorno: fechas invalidas')
    if (root.estatico !== null && root.estatico !== undefined) throw new Error('estatico: no corresponde en L1')
    if (root.dinamico !== null && root.dinamico !== undefined) throw new Error('dinamico: no corresponde en L1')
    const notasRaw = root.notas ?? []
    if (!Array.isArray(notasRaw)) throw new Error('notas: no es una lista')
    const notas = notasRaw.slice(0, MAX_REPORT_LIST).map((nota, i) => text(nota, `notas[${i}]`))
    return {
      ok: true,
      report: {
        version: 1,
        muestra: { sha256, nombre: sanitizeSampleName(text(muestra.nombre, 'muestra.nombre')), tamano, verificada: muestra.verificada },
        entorno: { windows: text(entorno.windows, 'entorno.windows'), inicio, fin },
        estatico: null,
        dinamico: null,
        notas
      }
    }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

/** Lee el informe crudo (bytes) con su tope. El BOM que escribe PowerShell 5.1 lo saca TextDecoder (ignoreBOM: false). */
export function parseLabReportBytes(bytes: Uint8Array, expectedSha256: string): { ok: true; report: LabReport } | { ok: false; error: string } {
  if (bytes.length > MAX_REPORT_BYTES) return { ok: false, error: `el informe supera ${MAX_REPORT_BYTES} bytes` }
  let parsed: unknown
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  } catch {
    return { ok: false, error: 'el informe no es JSON en UTF-8' }
  }
  return validateLabReport(parsed, expectedSha256)
}
