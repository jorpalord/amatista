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
  /** L3: el analisis dinamico (null si no se ejecuto la muestra). */
  dinamico: LabDynamic | null
  notas: string[]
}

export type LabCycleStatus = 'ok' | 'timeout' | 'error' | 'invalid-report' | 'busy'

export interface LabCycleResult {
  status: LabCycleStatus
  sha256: string
  report?: LabReport
  /** L3: capturas de la pantalla de la VM durante la ejecucion, tomadas desde la PC (rutas de PNG en la PC). */
  capturas?: string[]
  error?: string
  durationMs: number
  /** La VM quedo apagada y en su snapshot limpio al terminar. */
  restored: boolean
  /** L4: con red simulada, lo que la PC vio salir de la placa de la VM. */
  red?: LabNetTrace
}

/** L6: un informe guardado (lab/informes), con su fecha, si se ejecuto la muestra y sus capturas. */
export interface LabReportRecord {
  version: 1
  sha256: string
  fecha: string
  durationMs: number
  ejecutado: boolean
  /** Nombres de archivo en la carpeta de capturas (lab/capturas). */
  capturas: string[]
  report: LabReport
  /** L4: lo que la PC vio salir de la placa de la VM con la red simulada (null o ausente: sin red). Lo mide la PC. */
  red?: LabNetTrace | null
}

/** L4: resumen de la captura de la placa de la VM (main/lab-net.ts). `fuera` tiene que dar 0. */
export interface LabNetTrace {
  total: number
  arp: number
  interna: number
  difusion: number
  fuera: number
  otros: number
  destinosFuera: string[]
  ilegible: boolean
}

/** L4: un resumen de red guardado, revalidado al leerlo (numeros enteros, destinos con tope, sin campos extra). */
export function validateNetTrace(raw: unknown): LabNetTrace | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const n = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 10_000_000 ? v : null)
  const fields = ['total', 'arp', 'interna', 'difusion', 'fuera', 'otros'] as const
  const nums = fields.map(f => n(r[f]))
  if (nums.some(v => v === null) || typeof r.ilegible !== 'boolean' || !Array.isArray(r.destinosFuera)) return null
  const destinos = r.destinosFuera.filter((d): d is string => typeof d === 'string').slice(0, 20).map(d => d.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 80))
  const [total, arp, interna, difusion, fuera, otros] = nums as number[]
  return { total, arp, interna, difusion, fuera, otros, destinosFuera: destinos, ilegible: r.ilegible }
}

export interface LabReportSummary {
  id: string
  sha256: string
  fecha: string
  ejecutado: boolean
  capturas: number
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

/** Topes de la seccion `dinamico` (L3). */
export const DYNAMIC_LIMITS = {
  procesos: 50,
  archivos: 200,
  borrados: 100,
  registro: 200,
  red: 100,
  dns: 100,
  persistencia: 50,
  herramientas: 10,
  texto: 300,
  /** L4: FakeNet. */
  simDns: 100,
  simHttp: 100,
  simConexiones: 100
} as const

/** Cuanto se deja correr una muestra (L3) por defecto y como maximo. */
export const DEFAULT_RUN_SECONDS = 60
export const MAX_RUN_SECONDS = 600

export const PERSISTENCE_KINDS = ['run', 'servicio', 'tarea', 'inicio'] as const
export type PersistenceKind = (typeof PERSISTENCE_KINDS)[number]

export interface LabDynamic {
  /** La muestra se lanzo (si no, `error` dice por que). */
  ejecutado: boolean
  /** Con que permisos corrio: 'estandar' (runas /trustlevel) o 'administrador' (si runas no estuvo disponible). */
  comoUsuario: 'estandar' | 'administrador'
  segundos: number
  /** Termino sola antes del tope (si no, se corto el arbol de procesos). */
  terminoSolo: boolean
  error: string | null
  herramientas: LabStaticTool[]
  /** El arbol de procesos de la muestra (Sysmon, evento 1). */
  procesos: Array<{ imagen: string; lineaComando: string; padre: string }>
  /** Archivos creados y borrados por el arbol (Sysmon 11 y 23). */
  archivos: { creados: string[]; borrados: string[] }
  /** Cambios en el registro por el arbol (Sysmon 12, 13 y 14). */
  registro: Array<{ clave: string; detalle: string }>
  /** Conexiones (Sysmon 3) y consultas DNS (Sysmon 22) del arbol. */
  red: Array<{ destino: string; puerto: number; protocolo: string }>
  dns: string[]
  /** Lo que aparecio en lugares de arranque automatico (comparando antes y despues). */
  persistencia: Array<{ tipo: PersistenceKind; detalle: string }>
  /** Process Monitor: cuantas operaciones hizo el arbol de procesos, por clase (null si no se pudo capturar). */
  procmon: { total: number; archivo: number; registro: number; red: number; proceso: number } | null
  /** L4: lo que la muestra intento en la red simulada, segun FakeNet-NG (null o ausente: se ejecuto sin red). */
  simulada?: LabSimulatedNet | null
}

/** L4: los intentos de red que contesto FakeNet-NG adentro de la VM. Todo es texto de la muestra: dato no confiable. */
export interface LabSimulatedNet {
  /** FakeNet arranco y se pudo leer su registro. */
  ok: boolean
  error: string | null
  /** Consultas DNS ("A ejemplo.invalid"). */
  dns: string[]
  /**
   * Pedidos HTTP/HTTPS que llegaron a sus servidores falsos, solo los del arbol de la muestra si se conoce. `proceso`
   * ("nombre (pid)") sale del resumen de FakeNet; null = sin proceso (FakeNet no dio con que cruzarlo, o informes de antes).
   */
  http: Array<{ metodo: string; host: string; ruta: string; puerto: number; proceso: string | null }>
  /** Conexiones que el Diverter redirigio, con el proceso que las hizo (destino ip:puerto). */
  conexiones: Array<{ destino: string; proceso: string }>
}

function validateDynamic(raw: unknown): LabDynamic {
  const d = record(raw, 'dinamico')
  const L = DYNAMIC_LIMITS
  const t = (v: unknown, f: string): string => text(v, f, L.texto)
  const comoUsuario = d.comoUsuario
  if (comoUsuario !== 'estandar' && comoUsuario !== 'administrador') throw new Error('dinamico.comoUsuario: invalido')
  const archivos = record(d.archivos, 'dinamico.archivos')
  return {
    ejecutado: bool(d.ejecutado, 'dinamico.ejecutado'),
    comoUsuario,
    segundos: int(d.segundos, 'dinamico.segundos', MAX_RUN_SECONDS + 60),
    terminoSolo: bool(d.terminoSolo, 'dinamico.terminoSolo'),
    error: d.error === null || d.error === undefined ? null : t(d.error, 'dinamico.error'),
    herramientas: list(d.herramientas, 'dinamico.herramientas', L.herramientas, (v, f) => {
      const h = record(v, f)
      return { nombre: t(h.nombre, `${f}.nombre`), version: nullableText(h.version, `${f}.version`, L.texto), ok: bool(h.ok, `${f}.ok`), ms: int(h.ms, `${f}.ms`), error: h.error === null || h.error === undefined ? null : t(h.error, `${f}.error`) }
    }),
    procesos: list(d.procesos, 'dinamico.procesos', L.procesos, (v, f) => {
      const p = record(v, f)
      return { imagen: t(p.imagen, `${f}.imagen`), lineaComando: nullableText(p.lineaComando, `${f}.lineaComando`, L.texto), padre: nullableText(p.padre, `${f}.padre`, L.texto) }
    }),
    archivos: {
      creados: list(archivos.creados, 'dinamico.archivos.creados', L.archivos, (v, f) => t(v, f)),
      borrados: list(archivos.borrados, 'dinamico.archivos.borrados', L.borrados, (v, f) => t(v, f))
    },
    registro: list(d.registro, 'dinamico.registro', L.registro, (v, f) => {
      const r = record(v, f)
      return { clave: t(r.clave, `${f}.clave`), detalle: nullableText(r.detalle, `${f}.detalle`, L.texto) }
    }),
    red: list(d.red, 'dinamico.red', L.red, (v, f) => {
      const r = record(v, f)
      return { destino: t(r.destino, `${f}.destino`), puerto: int(r.puerto, `${f}.puerto`, 65535), protocolo: t(r.protocolo, `${f}.protocolo`) }
    }),
    dns: list(d.dns, 'dinamico.dns', L.dns, (v, f) => t(v, f)),
    persistencia: list(d.persistencia, 'dinamico.persistencia', L.persistencia, (v, f) => {
      const p = record(v, f)
      if (!PERSISTENCE_KINDS.includes(p.tipo as PersistenceKind)) throw new Error(`${f}.tipo: desconocido`)
      return { tipo: p.tipo as PersistenceKind, detalle: t(p.detalle, `${f}.detalle`) }
    }),
    procmon: optional(d.procmon, v => {
      const m = record(v, 'dinamico.procmon')
      return { total: int(m.total, 'dinamico.procmon.total'), archivo: int(m.archivo, 'dinamico.procmon.archivo'), registro: int(m.registro, 'dinamico.procmon.registro'), red: int(m.red, 'dinamico.procmon.red'), proceso: int(m.proceso, 'dinamico.procmon.proceso') }
    }),
    simulada: optional(d.simulada, v => {
      const s = record(v, 'dinamico.simulada')
      if (typeof s.ok !== 'boolean') throw new Error('dinamico.simulada.ok: no es booleano')
      for (const campo of ['dns', 'http', 'conexiones'] as const) {
        if (!Array.isArray(s[campo])) throw new Error(`dinamico.simulada.${campo}: no es una lista`)
      }
      return {
        ok: s.ok,
        error: nullableText(s.error, 'dinamico.simulada.error', L.texto),
        dns: list(s.dns, 'dinamico.simulada.dns', L.simDns, (x, f) => t(x, f)),
        http: list(s.http, 'dinamico.simulada.http', L.simHttp, (x, f) => {
          const h = record(x, f)
          return { metodo: t(h.metodo, `${f}.metodo`), host: nullableText(h.host, `${f}.host`, L.texto) ?? '', ruta: t(h.ruta, `${f}.ruta`), puerto: int(h.puerto, `${f}.puerto`, 65535), proceso: nullableText(h.proceso, `${f}.proceso`, L.texto) || null }
        }),
        conexiones: list(s.conexiones, 'dinamico.simulada.conexiones', L.simConexiones, (x, f) => {
          const c = record(x, f)
          return { destino: t(c.destino, `${f}.destino`), proceso: nullableText(c.proceso, `${f}.proceso`, L.texto) ?? '' }
        })
      }
    })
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
    const dinamico = root.dinamico === null || root.dinamico === undefined ? null : validateDynamic(root.dinamico)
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
        dinamico,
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
