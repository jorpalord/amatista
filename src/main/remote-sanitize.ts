// E5.4 (docs/_arch/evolucion/CONTRACT_E5_ASISTENTE_REMOTO.md §4): lo que sale de la PC hacia el telefono al revisar
// una tarea (cambios, comprobaciones y resultados) va sin rutas locales ni secretos reconocibles.
//
// - Rutas: lo que esta dentro de un workspace de la tarea queda RELATIVO (es lo que hace falta para revisar: que
//   archivo cambio, en que linea fallo); cualquier otra ruta absoluta (unidad de Windows, UNC, carpetas de usuario o del
//   sistema en POSIX, file://) se reemplaza por "[ruta local]", conservando solo el nombre del archivo.
// - Secretos: los patrones de redact-secrets.ts (los mismos que ya limpian lo guardado) mas los que solo importan al
//   salir de la PC: asignaciones tipo `PASSWORD=...`, credenciales dentro de una URL, JWT, claves privadas en PEM,
//   claves de acceso de AWS y `Authorization: Basic`.
// - Defensa en profundidad: la proyeccion arma cada campo a mano (lista blanca) y ADEMAS `scrubDeep` pasa estas reglas
//   por todos los textos de la respuesta, por si un campo nuevo se escapara.
import path from 'node:path'
import { redactSecrets } from './redact-secrets'

export const LOCAL_PATH_MARK = '[ruta local]'
export const OUTSIDE_MARK = '[fuera del workspace]'
const SECRET_MARK = '[secreto omitido]'

const EXTRA_SECRET_RULES: Array<[RegExp, string | ((...groups: string[]) => string)]> = [
  // Bloques PEM de clave privada (hasta el final del texto si el bloque quedo cortado).
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, SECRET_MARK],
  // Credenciales dentro de una URL: esquema://usuario:clave@host
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/:@'"]+:[^\s/@'"]+@/gi, (_m, scheme: string) => `${scheme}[credenciales omitidas]@`],
  // (?!\[secreto omitido\]): la regla vuelve a pasar sobre un texto ya limpio (scrubDeep) y no debe repetir la marca.
  [/\b(Authorization\s*:\s*(?:Basic|Token|Digest)\s+)(?!\[secreto omitido\])\S+/gi, (_m, head: string) => `${head}${SECRET_MARK}`],
  // JWT: tres partes base64url, las dos primeras empiezan con {" codificado.
  [/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, SECRET_MARK],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, SECRET_MARK],
  // NOMBRE_QUE_TERMINA_EN_SECRETO = valor   (password, token, api_key, client_secret, ...). El nombre tiene que TERMINAR
  // en la palabra, justo antes del = o los dos puntos: "max_tokens: 4096" no es un secreto.
  [/\b([A-Za-z0-9_.-]*(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|auth[_-]?key|credentials?))(\s*[=:]\s*)(?!\[secreto omitido\])("[^"\r\n]*"|'[^'\r\n]*'|[^\s,;'"]+)/gi,
    (_m, name: string, sep: string) => `${name}${sep}${SECRET_MARK}`]
]

export function redactForRemote(text: string): string {
  let out = redactSecrets(text)
  for (const [pattern, replacement] of EXTRA_SECRET_RULES) {
    out = typeof replacement === 'string' ? out.replace(pattern, replacement) : out.replace(pattern, replacement as (...args: string[]) => string)
  }
  return out
}

const escapeRx = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Raices normalizadas (absolutas, sin separador final), de la mas larga a la mas corta: una raiz anidada gana. */
function normalizeRoots(roots: string[]): string[] {
  const out = new Set<string>()
  for (const root of roots) {
    if (typeof root !== 'string' || !root.trim()) continue
    const trimmed = root.trim().replace(/[\\/]+$/, '')
    if (trimmed.length < 3) continue // "C:" o "/" no son un workspace: no se relativiza contra eso
    out.add(trimmed)
  }
  return [...out].sort((a, b) => b.length - a.length)
}

/** Patron de una raiz que acepta cualquier separador (\, /, \\ escapado) y mayusculas o minusculas. */
function rootPattern(root: string): string {
  return root.split(/[\\/]+/).map(escapeRx).join('[\\\\/]+')
}

// Rutas absolutas que quedan despues de relativizar. Una unidad de Windows no puede venir despues de una letra
// ("https://" no es la unidad S:). Los segmentos intermedios pueden tener espacios ("Program Files") pero no empezar
// ni terminar con uno (Windows no los admite): asi "C:\Users\ana y /home/ana" son dos rutas y no una. El ultimo
// segmento no tiene espacios, para no tragarse el resto de la frase.
const SEGMENT_MID = `[^\\\\/\\s"'<>|*?:](?:[^\\\\/\\r\\n\\t"'<>|*?:]*[^\\\\/\\s"'<>|*?:])?[\\\\/]+`
const SEGMENT_LAST = `[^\\\\/\\s"'<>|*?:,;()\\[\\]{}]*`
const DRIVE_PATH = new RegExp(`(?<![A-Za-z0-9])(?:file:\\/{2,3})?[A-Za-z]:[\\\\/]+(?:${SEGMENT_MID})*${SEGMENT_LAST}`, 'g')
const UNC_PATH = new RegExp(`(?<![A-Za-z0-9\\\\])\\\\\\\\[A-Za-z0-9._$-]+[\\\\/]+(?:${SEGMENT_MID})*${SEGMENT_LAST}`, 'g')
const POSIX_PATH = new RegExp(`(?<![A-Za-z0-9._~/-])(?:file:\\/\\/)?\\/(?:home|Users|root|tmp|mnt|var|opt|etc|private|Volumes|media|srv|usr)\\/(?:[^\\s"'<>|*?:,;()\\[\\]{}]*)`, 'g')

/** La carpeta de un usuario, sin nada despues: su ultimo segmento es el nombre del usuario. */
const USER_HOME = /^(?:file:\/+)?(?:[A-Za-z]:[\\/]+(?:Users|Documents and Settings)|\/(?:home|Users))[\\/]+[^\\/]+[\\/]*$/i

function markLocal(match: string): string {
  if (USER_HOME.test(match)) return LOCAL_PATH_MARK
  const name = match.split(/[\\/]+/).filter(Boolean).pop() ?? ''
  // Una ruta que termina en separador (una carpeta) o en la unidad sola no deja nombre.
  return name && !/^[A-Za-z]:$/.test(name) && !/[\\/]$/.test(match) ? `${LOCAL_PATH_MARK}/${name}` : LOCAL_PATH_MARK
}

/** Un texto para el telefono: secretos fuera, lo de los workspaces relativo, cualquier otra ruta local marcada. */
export function sanitizeRemoteText(text: string, roots: string[]): string {
  if (!text) return text
  let out = redactForRemote(text)
  for (const root of normalizeRoots(roots)) {
    const name = path.win32.basename(root.replace(/\//g, '\\')) || 'workspace'
    const rx = new RegExp(`(?<![A-Za-z0-9])(?:file:\\/{2,3})?${rootPattern(root)}(?![A-Za-z0-9._-])([\\\\/]+)?`, 'gi')
    out = out.replace(rx, (_m, sep?: string) => (sep ? '' : `[${name}]`))
  }
  return out.replace(DRIVE_PATH, markLocal).replace(UNC_PATH, markLocal).replace(POSIX_PATH, markLocal)
}

/** Una ruta de archivo cambiado: relativa al workspace si esta adentro; si no, solo el nombre con su marca. */
export function sanitizeRemotePath(file: string, roots: string[]): string {
  if (typeof file !== 'string' || !file) return ''
  const value = file.trim()
  const absolute = path.win32.isAbsolute(value) || path.posix.isAbsolute(value) || /^file:/i.test(value)
  if (absolute) {
    const plain = value.replace(/^file:\/{2,3}/i, '')
    for (const root of normalizeRoots(roots)) {
      const match = new RegExp(`^${rootPattern(root)}[\\\\/]+(.+)$`, 'i').exec(plain)
      if (match) return redactForRemote(match[1].replace(/\\/g, '/'))
    }
    const name = USER_HOME.test(plain) ? '' : plain.split(/[\\/]+/).filter(Boolean).pop() ?? ''
    return `${OUTSIDE_MARK} ${redactForRemote(name)}`.trim()
  }
  const relative = value.replace(/\\/g, '/')
  // Una relativa que sale del workspace ("../../x") tampoco se muestra entera.
  if (relative.split('/').includes('..')) return `${OUTSIDE_MARK} ${redactForRemote(relative.split('/').filter(Boolean).pop() ?? '')}`.trim()
  return redactForRemote(relative)
}

/** Ultima pasada sobre TODA la respuesta: cada texto, a sanitizeRemoteText. Las claves no se tocan. */
export function scrubDeep<T>(value: T, roots: string[]): T {
  if (typeof value === 'string') return sanitizeRemoteText(value, roots) as unknown as T
  if (Array.isArray(value)) return value.map(item => scrubDeep(item, roots)) as unknown as T
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) out[key] = scrubDeep(item, roots)
    return out as T
  }
  return value
}

/** Para las pruebas y para fallar cerrado: rutas locales que todavia quedan en un texto. */
export function findLocalPaths(text: string): string[] {
  return [...text.matchAll(DRIVE_PATH), ...text.matchAll(UNC_PATH), ...text.matchAll(POSIX_PATH)].map(m => m[0])
}
