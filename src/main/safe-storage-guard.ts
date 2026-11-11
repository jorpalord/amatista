// E1.8 (docs/_arch/evolucion/CONTRACT_E1_EJECUCION_CONFIABLE.md §3.8, decision de E1.7): guardia del primer cifrado.
//
// Medido en E1.7 (docs/_arch/evolucion/experimentos/e17-safestorage/): Chromium crea la clave maestra de safeStorage
// al ARRANCAR y la escribe sola en `Local State` unos 10 s despues (9,94-10,07 s en 4/4). Si el proceso muere antes,
// el proximo arranque crea OTRA clave y lo cifrado con la primera ya no se puede descifrar. Pasada esa ventana, la
// clave queda en disco para siempre. Solo pasa en el PRIMER arranque de un perfil nuevo.
//
// Esta guardia, antes de cifrar algo nuevo, espera a que la clave este en disco -- pero solo dentro de esa ventana
// (los primeros SAFE_STORAGE_WINDOW_MS de vida del proceso) y solo en Windows (en otros sistemas la clave no vive en Local State).
// Nunca bloquea: si el archivo no se puede leer, si la ventana ya paso o si la clave no aparece a tiempo, devuelve y
// se cifra igual (lo que quede ilegible lo cubre la deteccion de settings-store.ts).
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { app, safeStorage } from 'electron'

/** Fin de la ventana de riesgo, en ms de vida del proceso (la clave aparece a los ~10 s; margen incluido). */
export const SAFE_STORAGE_WINDOW_MS = 15_000

export type SafeStorageGuardOutcome =
  | 'no-aplica'        // no es Windows, o no hay cifrado disponible (no se va a cifrar nada)
  | 'fuera-de-ventana' // el proceso ya lleva mas de la ventana: la clave, si se creo en este arranque, ya se escribio
  | 'ya-estaba'        // la clave ya estaba en disco
  | 'aparecio'         // se espero y aparecio
  | 'vencio'           // no aparecio antes del fin de la ventana: se cifra igual
  | 'desconocido'      // Local State existe pero no se pudo leer: no se espera

function localStatePath(): string {
  return process.env.AMATISTA_LOCAL_STATE_FILE?.trim() || path.join(app.getPath('userData'), 'Local State')
}

/** true = la clave esta en disco; false = todavia no (o el archivo no existe aun); null = no se puede saber. */
export function safeStorageKeyOnDisk(file: string = localStatePath()): boolean | null {
  if (!existsSync(file)) return false // perfil nuevo: Chromium todavia no escribio Local State
  try {
    const state = JSON.parse(readFileSync(file, 'utf8')) as { os_crypt?: { encrypted_key?: unknown } }
    return typeof state.os_crypt?.encrypted_key === 'string' && state.os_crypt.encrypted_key.length > 0
  } catch {
    return null
  }
}

/** Espera (como mucho hasta el fin de la ventana) a que la clave maestra este en disco. Ver el encabezado. */
export async function waitForSafeStorageKeyOnDisk(options: {
  /** Fin de la ventana en ms de vida del proceso (pruebas). */
  windowEndsAtMs?: number
  pollMs?: number
  file?: string
  platform?: NodeJS.Platform
} = {}): Promise<SafeStorageGuardOutcome> {
  if ((options.platform ?? process.platform) !== 'win32') return 'no-aplica'
  if (!safeStorage.isEncryptionAvailable()) return 'no-aplica'
  // AMATISTA_SAFE_STORAGE_WINDOW_MS: opt-in para pruebas (mismo patron que AMATISTA_MAIN_BACKSTOP_MS).
  const envWindow = Number(process.env.AMATISTA_SAFE_STORAGE_WINDOW_MS)
  const windowEndsAtMs = options.windowEndsAtMs ?? (Number.isFinite(envWindow) && envWindow > 0 ? envWindow : SAFE_STORAGE_WINDOW_MS)
  const remainingMs = windowEndsAtMs - process.uptime() * 1000
  if (remainingMs <= 0) return 'fuera-de-ventana'
  const file = options.file ?? localStatePath()
  const first = safeStorageKeyOnDisk(file)
  if (first === true) return 'ya-estaba'
  if (first === null) return 'desconocido'
  const pollMs = options.pollMs ?? 100
  const deadline = Date.now() + remainingMs
  while (Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, pollMs))
    const now = safeStorageKeyOnDisk(file)
    if (now === true) return 'aparecio'
    if (now === null) return 'desconocido'
  }
  return 'vencio'
}
