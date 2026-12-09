// Reiniciar configuracion local (fix 2026-12-08, pedido del usuario tras perder la aceptacion de DeepSeek PWA).
//
// Antes, settings:resetLocalState reemplazaba la configuracion entera por 5 campos: el aviso decia "conexiones,
// modelos y carpetas raiz", pero tambien se perdian las aceptaciones de riesgo, las claves de Tavily/ElevenLabs, la
// voz, los presets, la vista y los limites. Ahora el reinicio vacia SOLO lo que dice el aviso y conserva el resto.
//
// Funcion pura (sin electron ni disco) para probarla en Node.
import type { AppSettings } from '../shared/types'

/**
 * Que hace el reinicio con cada campo. `Record<keyof AppSettings, ...>` obliga a clasificar cada campo nuevo de
 * AppSettings (si falta, no compila), mismo patron que SETTINGS_FIELD_OWNER en ipc-settings.ts.
 *
 * Las elecciones de modelo de Q, compactacion, imagenes y laboratorio se CONSERVAN: si su conexion ya no existe,
 * sus lectores ya la descartan con find() y piden elegir otra; si es una conexion de fabrica (Claude Pro,
 * Antigravity), vuelve con el mismo id y la eleccion sigue funcionando.
 */
export const RESET_FIELD: Record<keyof AppSettings, 'reset' | 'keep'> = {
  providers: 'reset',
  projectRoots: 'reset',
  activeProviderId: 'reset',
  activeModelId: 'reset',
  activeProjectPath: 'reset',
  compactionProviderId: 'keep',
  compactionModelId: 'keep',
  turnWatchdogSeconds: 'keep',
  maxToolLoop: 'keep',
  maxTurnsCli: 'keep',
  imageGenerationProviderId: 'keep',
  imageGenerationModelId: 'keep',
  integrations: 'keep',
  presets: 'keep',
  computerUseAcknowledged: 'keep',
  browserControlAcknowledged: 'keep',
  deepseekPwaAcknowledged: 'keep',
  layoutMode: 'keep',
  voice: 'keep',
  qProviderId: 'keep',
  qModelId: 'keep',
  labProviderId: 'keep',
  labModelId: 'keep'
}

/** La configuracion tras el reinicio: conexiones y carpetas raiz vacias, sin conexion/modelo/carpeta activos; el
 *  resto igual. No muta `current`. */
export function resetLocalSettings(current: AppSettings): AppSettings {
  const next: AppSettings = { ...current, providers: [], projectRoots: [] }
  const optional: Partial<AppSettings> = next
  for (const key of Object.keys(RESET_FIELD) as Array<keyof AppSettings>) {
    if (RESET_FIELD[key] === 'reset' && key !== 'providers' && key !== 'projectRoots') optional[key] = undefined
  }
  return next
}
