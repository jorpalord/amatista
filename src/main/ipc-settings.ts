// Canales IPC de configuracion: reset de estado local y get/save de
// AppSettings.
//
// Retiro real del flujo de importacion de q_config.yaml (usuario, en vivo:
// "eliminá el flujo de q_config.yaml por completo") -- ver el comentario de
// cabecera de settings-provisioning.ts para el detalle completo. Este
// archivo perdio el handler 'settings:importQConfig' entero (dialog de
// seleccion de archivo YAML, parseo, merge de proveedores importados) y con
// el la unica razon real para importar `dialog`/`readFileSync`/`parseYaml`
// aca -- ninguno de los 3 tiene otro uso en este archivo.
import { ipcMain } from 'electron'
import { unlinkSync } from 'node:fs'
import path from 'node:path'
import { getAppDataSubdir } from './app-paths'
import { saveSettings } from './settings-store'
import { waitForSafeStorageKeyOnDisk } from './safe-storage-guard'
import { sanitizeSettings } from './settings-provisioning'
import { resetLocalSettings } from './settings-reset'
import { disconnectAllSessions, sessionRegistry, settings, setSettings } from './runtime-state'
import type { AppSettings } from '../shared/types'

/** E1.8: el guardado lleva alguna clave para cifrar (API key de una conexion o de Tavily). */
function hasSecretsToEncrypt(next: AppSettings): boolean {
  return next.providers.some(provider => Boolean(provider.apiKey?.trim())) ||
    Boolean(next.integrations?.tavily?.apiKey?.trim()) ||
    Boolean(next.integrations?.elevenlabs?.apiKey?.trim())
}

export function registerSettingsIpc(): void {
  ipcMain.handle('settings:resetLocalState', () => {
    // Fase 22b: reset total de estado local -- generaliza el mismo par de
    // pasos que ya hacia (desconectar + limpiar workspace activo) de 1
    // sesion global a TODAS las sesiones reales, misma condicion de
    // siempre ("borrar todo"), no una clasificacion nueva.
    disconnectAllSessions()
    for (const session of sessionRegistry.values()) session.activeWorkspace = null

    // Fix 2026-12-08: vacia solo conexiones, modelos y carpetas raiz (settings-reset.ts); antes reemplazaba la
    // configuracion entera y se perdian aceptaciones, claves de integraciones, voz, presets y vista. Las conexiones
    // de fabrica vuelven en el acto (sanitizeSettings con el mismo criterio del arranque), sin reiniciar la app.
    setSettings(sanitizeSettings(resetLocalSettings(settings), true))

    try {
      unlinkSync(path.join(getAppDataSubdir('config'), 'settings.json'))
    } catch {
      // settings.json puede no existir
    }

    saveSettings(settings)
    return settings
  })

  ipcMain.handle('settings:get', () => settings)

  /**
   * Sentinel real (docs/_arch/verify_settings_allowlist_safety_design.md):
   * reemplaza el objeto literal anterior (10 de las 14 claves reales de
   * AppSettings, copiadas a mano una por una en cada `setSettings({...})`)
   * -- ese patron ya fallo 4 veces en silencio (maxToolLoop/Tavily(`integrations`)/
   * presets/computerUseAcknowledged, ver docs/_arch/HISTORY.md): agregar un
   * campo nuevo a `AppSettings` sin acordarse de sumarlo tambien aca no
   * rompia nada visible -- el handler seguia devolviendo `success:true`,
   * el campo simplemente nunca sobrevivia el guardado real.
   *
   * `Record<keyof AppSettings, ...>` obliga a TypeScript a exigir las 14
   * claves reales de la interfaz -- agregar un campo nuevo a `AppSettings`
   * (shared/types.ts) SIN clasificarlo aca es, desde este cambio, un ERROR
   * DE COMPILACION real (`tsc`/`npm run build`/`npm run dist` fallan), no
   * un bug silencioso que recien se nota cuando alguien reporta que su
   * configuracion "no se guarda". Verificado real agregando un campo
   * ficticio de prueba a AppSettings sin clasificarlo aca -- confirmado que
   * `tsc` lo rechaza con un error claro, revertido despues (ver
   * verify_settings_allowlist_safety_design.md).
   *
   * `'renderer'`: el usuario lo edita genuinamente desde Configuracion,
   * main nunca lo toca de forma autonoma en vivo -- toma el valor del
   * payload (via sanitizeSettings(), misma validacion/migracion de
   * siempre). `'main'`: escrito de forma autonoma por MAIN (via
   * withSettingsLock() en connectSessionForWindow()/workspace:open(), o
   * por projects:addRoot()/removeRoot() de este mismo archivo) como efecto
   * secundario de acciones del usuario que NO pasan por Configuracion -- el
   * renderer nunca vuelve a pedir `settings:get` despues del arranque
   * (confirmado real, docs/_arch/verify_settings_race.md), asi que
   * CUALQUIER copia que mande en su payload para estos 4 campos puede
   * estar arbitrariamente vieja. Se IGNORAN por completo del payload
   * entrante -- ni se comparan, main siempre gana con su propio valor VIVO.
   *
   * Confirmado con reproduccion real (docs/_arch/verify_settings_race.md)
   * que sin esta distincion, cualquiera de los sitios de App.tsx que
   * disparan settings:save podia revertir en silencio una conexion real de
   * OTRO panel -- no una carrera de milisegundos, una perdida garantizada
   * bajo el orden de eventos mas comun (main escribe, despues el renderer
   * guarda con su copia nunca refrescada). Invertir el criterio a blacklist
   * (aceptar todo salvo estos 4) reabriria esa misma carrera, mas grave
   * todavia -- un campo `'main'` nuevo olvidado se ACEPTARIA del payload
   * stale en vez de perderse, corrompiendo estado en vivo real, no solo un
   * setting que no persiste.
   */
  const SETTINGS_FIELD_OWNER: Record<keyof AppSettings, 'renderer' | 'main'> = {
    providers: 'renderer',
    projectRoots: 'main',
    activeProviderId: 'main',
    activeModelId: 'main',
    activeProjectPath: 'main',
    compactionProviderId: 'renderer',
    compactionModelId: 'renderer',
    turnWatchdogSeconds: 'renderer',
    maxToolLoop: 'renderer',
    maxTurnsCli: 'renderer',
    imageGenerationProviderId: 'renderer',
    imageGenerationModelId: 'renderer',
    integrations: 'renderer',
    presets: 'renderer',
    computerUseAcknowledged: 'renderer',
    // Navegador embebido: mismo criterio exacto que computerUseAcknowledged.
    browserControlAcknowledged: 'renderer',
    // EXPERIMENTAL DeepSeek PWA: lo escribe solo el boton de aceptacion de riesgo (App.tsx). main NO confia solo
    // en esto para permitir conectar -- connectSessionForWindow() lo vuelve a chequear (guard doble).
    deepseekPwaAcknowledged: 'renderer',
    // Espacio cubico (K1): preferencia de vista, la escribe solo el interruptor de la barra superior.
    layoutMode: 'renderer',
    // Voz, VZ1: preferencias de dictado y lectura, las escribe solo Configuracion > Voz.
    voice: 'renderer',
    // Q1: el modelo de Q lo elige solo Configuracion > Q.
    qProviderId: 'renderer',
    qModelId: 'renderer',
    // L5: el modelo del analista lo elige solo la pantalla Laboratorio.
    labProviderId: 'renderer',
    labModelId: 'renderer'
  }

  /** Asignacion generica campo por campo -- una funcion aparte (en vez de
   *  `merged[key] = sanitized[key]` inline dentro del loop de abajo) porque
   *  TypeScript no infiere correctamente que ambos lados de la asignacion
   *  comparten el mismo `K` cuando `key` viene de iterar `Object.keys()` de
   *  un `Record` con `keyof AppSettings` como tipo de clave -- con `K`
   *  ligado explicito en la firma de esta funcion, si compila limpio. */
  function copyOwnedField<K extends keyof AppSettings>(target: AppSettings, source: AppSettings, key: K): void {
    target[key] = source[key]
  }

  ipcMain.handle('settings:save', async (_event, nextSettings: AppSettings) => {
    // E1.8 (contrato E1 §3.8): una clave nueva cifrada antes de que la clave maestra este en `Local State` se pierde
    // si la app muere en los primeros ~10 s de un perfil nuevo. Dentro de esa ventana se espera; fuera, no espera.
    if (hasSecretsToEncrypt(nextSettings)) await waitForSafeStorageKeyOnDisk()
    const sanitized = sanitizeSettings(nextSettings)
    const merged: AppSettings = { ...settings }
    for (const key of Object.keys(SETTINGS_FIELD_OWNER) as Array<keyof AppSettings>) {
      if (SETTINGS_FIELD_OWNER[key] === 'renderer') copyOwnedField(merged, sanitized, key)
    }
    setSettings(merged)
    saveSettings(settings)
    return { success: true }
  })
}
