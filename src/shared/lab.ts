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
/** Tope de un ciclo completo (volver al snapshot, arrancar, analizar, volver al snapshot). Con 1 nucleo, capa y FLOSS
 *  tardan minutos (L2.md). */
export const DEFAULT_CYCLE_TIMEOUT_MS = 25 * 60_000

/** Topes de la seccion `estatico` (L2): el informe entero tiene que entrar en MAX_REPORT_BYTES. */
export const STATIC_LIMITS = {
  herramientas: 10,
  detecciones: 20,
  secciones: 32,
  importaciones: 40,
  funcionesPorDll: 40,
  capacidades: 150,
  ataque: 10,
  destacadas: 100,
  decodificadas: 50,
  contenido: 200,
  nombre: 200,
  cadena: 300
} as const

export const HIGHLIGHT_KINDS = ['url', 'ip', 'registro', 'ruta', 'comando'] as const
export type HighlightKind = (typeof HIGHLIGHT_KINDS)[number]

export interface LabStaticTool {
  nombre: string
  version: string
  ok: boolean
  ms: number
  error: string | null
}

export interface LabStatic {
  herramientas: LabStaticTool[]
  /** Detect It Easy: formato (PE64, MSI, ZIP...) y lo que detecto (compilador, empaquetador, instalador). */
  tipo: { formato: string; detecciones: string[] } | null
  /** Sigcheck: la firma digital y los datos de version. */
  firma: { estado: string; editor: string; empresa: string; producto: string; version: string; descripcion: string; nombreOriginal: string } | null
  /** El PE, leido por el agente (sin herramientas): cabecera, secciones con entropia e importaciones. */
  pe: {
    maquina: string
    subsistema: string
    compilado: string | null
    dll: boolean
    dotnet: boolean
    secciones: Array<{ nombre: string; tamanoVirtual: number; tamanoCrudo: number; entropia: number; ejecutable: boolean }>
    importaciones: Array<{ dll: string; funciones: string[] }>
  } | null
  /** capa: capacidades con sus tecnicas de ATT&CK. */
  capacidades: Array<{ nombre: string; espacio: string; attack: string[] }> | null
  /** FLOSS: cuantas cadenas hay, las que parecen URL, IP, registro, ruta o comando, y las decodificadas. */
  cadenas: { total: number; destacadas: Array<{ tipo: HighlightKind; texto: string }>; decodificadas: string[] } | null
  /** 7-Zip o lessmsi: lo que trae adentro un instalador o un archivo comprimido. */
  contenido: Array<{ ruta: string; tamano: number }> | null
}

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
  /** L2: el analisis estatico (null si no se hizo). */
  estatico: LabStatic | null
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

function text(value: unknown, field: string, max: number = MAX_REPORT_TEXT): string {
  if (typeof value !== 'string') throw new Error(`${field}: no es texto`)
  // Sin caracteres de control (salvo saltos de linea) y con tope: el informe se muestra, nunca se interpreta.
  return value.replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, '').slice(0, max)
}

function nullableText(value: unknown, field: string, max: number = MAX_REPORT_TEXT): string {
  return value === null || value === undefined ? '' : text(value, field, max)
}

function int(value: unknown, field: string, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > max) throw new Error(`${field}: numero invalido`)
  return value
}

function bool(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') throw new Error(`${field}: no es booleano`)
  return value
}

/** Una lista con tope: lo que pasa del tope se corta (no es un error: la herramienta pudo encontrar mas). */
function list<T>(value: unknown, field: string, max: number, item: (v: unknown, f: string) => T): T[] {
  if (value === null || value === undefined) return []
  if (!Array.isArray(value)) throw new Error(`${field}: no es una lista`)
  return value.slice(0, max).map((v, i) => item(v, `${field}[${i}]`))
}

function optional<T>(value: unknown, read: (v: unknown) => T): T | null {
  return value === null || value === undefined ? null : read(value)
}

function validateStatic(raw: unknown): LabStatic {
  const s = record(raw, 'estatico')
  const L = STATIC_LIMITS
  const name = (v: unknown, f: string): string => text(v, f, L.nombre)
  return {
    herramientas: list(s.herramientas, 'estatico.herramientas', L.herramientas, (v, f) => {
      const h = record(v, f)
      return {
        nombre: name(h.nombre, `${f}.nombre`),
        version: nullableText(h.version, `${f}.version`, L.nombre),
        ok: bool(h.ok, `${f}.ok`),
        ms: int(h.ms, `${f}.ms`),
        error: h.error === null || h.error === undefined ? null : text(h.error, `${f}.error`)
      }
    }),
    tipo: optional(s.tipo, v => {
      const t = record(v, 'estatico.tipo')
      return { formato: name(t.formato, 'estatico.tipo.formato'), detecciones: list(t.detecciones, 'estatico.tipo.detecciones', L.detecciones, (d, f) => name(d, f)) }
    }),
    firma: optional(s.firma, v => {
      const g = record(v, 'estatico.firma')
      const f = (k: string): string => nullableText(g[k], `estatico.firma.${k}`, L.nombre)
      return { estado: f('estado'), editor: f('editor'), empresa: f('empresa'), producto: f('producto'), version: f('version'), descripcion: f('descripcion'), nombreOriginal: f('nombreOriginal') }
    }),
    pe: optional(s.pe, v => {
      const p = record(v, 'estatico.pe')
      const compilado = p.compilado === null || p.compilado === undefined ? null : text(p.compilado, 'estatico.pe.compilado', 40)
      if (compilado !== null && !ISO_DATE.test(compilado)) throw new Error('estatico.pe.compilado: fecha invalida')
      return {
        maquina: name(p.maquina, 'estatico.pe.maquina'),
        subsistema: name(p.subsistema, 'estatico.pe.subsistema'),
        compilado,
        dll: bool(p.dll, 'estatico.pe.dll'),
        dotnet: bool(p.dotnet, 'estatico.pe.dotnet'),
        secciones: list(p.secciones, 'estatico.pe.secciones', L.secciones, (sv, f) => {
          const x = record(sv, f)
          const entropia = x.entropia
          if (typeof entropia !== 'number' || !(entropia >= 0 && entropia <= 8)) throw new Error(`${f}.entropia: fuera de 0 a 8`)
          return {
            nombre: text(x.nombre, `${f}.nombre`, 16),
            tamanoVirtual: int(x.tamanoVirtual, `${f}.tamanoVirtual`),
            tamanoCrudo: int(x.tamanoCrudo, `${f}.tamanoCrudo`),
            entropia: Math.round(entropia * 1000) / 1000,
            ejecutable: bool(x.ejecutable, `${f}.ejecutable`)
          }
        }),
        importaciones: list(p.importaciones, 'estatico.pe.importaciones', L.importaciones, (iv, f) => {
          const x = record(iv, f)
          return { dll: name(x.dll, `${f}.dll`), funciones: list(x.funciones, `${f}.funciones`, L.funcionesPorDll, (fn, ff) => text(fn, ff, 120)) }
        })
      }
    }),
    capacidades: optional(s.capacidades, v => list(v, 'estatico.capacidades', L.capacidades, (cv, f) => {
      const c = record(cv, f)
      return { nombre: name(c.nombre, `${f}.nombre`), espacio: nullableText(c.espacio, `${f}.espacio`, L.nombre), attack: list(c.attack, `${f}.attack`, L.ataque, (a, af) => text(a, af, 120)) }
    })),
    cadenas: optional(s.cadenas, v => {
      const c = record(v, 'estatico.cadenas')
      return {
        total: int(c.total, 'estatico.cadenas.total'),
        destacadas: list(c.destacadas, 'estatico.cadenas.destacadas', L.destacadas, (dv, f) => {
          const d = record(dv, f)
          if (!HIGHLIGHT_KINDS.includes(d.tipo as HighlightKind)) throw new Error(`${f}.tipo: desconocido`)
          return { tipo: d.tipo as HighlightKind, texto: text(d.texto, `${f}.texto`, L.cadena) }
        }),
        decodificadas: list(c.decodificadas, 'estatico.cadenas.decodificadas', L.decodificadas, (dv, f) => text(dv, f, L.cadena))
      }
    }),
    contenido: optional(s.contenido, v => list(v, 'estatico.contenido', L.contenido, (cv, f) => {
      const c = record(cv, f)
      return { ruta: text(c.ruta, `${f}.ruta`, L.nombre), tamano: int(c.tamano, `${f}.tamano`) }
    }))
  }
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
    const estatico = root.estatico === null || root.estatico === undefined ? null : validateStatic(root.estatico)
    if (root.dinamico !== null && root.dinamico !== undefined) throw new Error('dinamico: no corresponde todavia (L3)')
    const notasRaw = root.notas ?? []
    if (!Array.isArray(notasRaw)) throw new Error('notas: no es una lista')
    const notas = notasRaw.slice(0, MAX_REPORT_LIST).map((nota, i) => text(nota, `notas[${i}]`))
    return {
      ok: true,
      report: {
        version: 1,
        muestra: { sha256, nombre: sanitizeSampleName(text(muestra.nombre, 'muestra.nombre')), tamano, verificada: muestra.verificada },
        entorno: { windows: text(entorno.windows, 'entorno.windows'), inicio, fin },
        estatico,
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
