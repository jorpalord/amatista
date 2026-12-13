import { safeStorage } from 'electron'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { getAppDataSubdir } from './app-paths'
import { runtimeFor } from '../shared/runtime-for'
import type {
  AppSettings,
  AuthMode,
  ModelProfile,
  ProviderProfile
} from '../shared/types'

interface StoredProvider extends Omit<ProviderProfile, 'apiKey'> {
  encryptedApiKey?: string
}

/** Feature "busqueda web" (docs/_arch/verify_web_search_design.md): mismo
 *  criterio real de StoredProvider de arriba -- `apiKey` nunca se persiste
 *  en texto plano, solo su forma cifrada. */
interface StoredIntegrations {
  tavily?: {
    encryptedApiKey?: string
  }
  /** Voz, VZ1: lectura con ElevenLabs. Mismo cifrado. */
  elevenlabs?: {
    encryptedApiKey?: string
  }
}

interface StoredSettings {
  providers?: StoredProvider[]
  projectRoots?: AppSettings['projectRoots']
  activeProviderId?: string
  activeModelId?: string
  activeProjectPath?: string
  turnWatchdogSeconds?: number
  maxToolLoop?: number
  maxTurnsCli?: number
  compactionProviderId?: string
  compactionModelId?: string
  imageGenerationProviderId?: string
  imageGenerationModelId?: string
  integrations?: StoredIntegrations
  /** Presets simples (docs/_arch/verify_external_review_2_findings.md,
   *  Hallazgo 2): serializacion PLANA directa, sin cifrado -- a diferencia
   *  de StoredProvider/StoredIntegrations, un Preset ({id, name, personaText,
   *  providerId?, modelId?}) no tiene ninguna credencial que proteger. Se
   *  persiste tal cual (mismo criterio que projectRoots). Ausencia en un
   *  settings.json viejo = array vacio al leer (ver loadSettings), sin
   *  romper. */
  presets?: AppSettings['presets']
  /** Familia A (computer use): mismo criterio que presets -- serializacion
   *  plana directa, sin cifrado (no es un secreto). */
  computerUseAcknowledged?: boolean
  /** Navegador embebido: mismo criterio exacto que computerUseAcknowledged. */
  browserControlAcknowledged?: boolean
  /** EXPERIMENTAL DeepSeek PWA: mismo criterio (plano, no es secreto). */
  deepseekPwaAcknowledged?: boolean
  /** Espacio cubico (K1): grilla o cubo (plano, no es secreto). */
  layoutMode?: 'grid' | 'cube'
  /** Voz, VZ1: preferencias de dictado y lectura (plano, no es secreto; la key de ElevenLabs va cifrada aparte). */
  voice?: AppSettings['voice']
  /** Q1: modelo de Q (plano, no es secreto). */
  qProviderId?: string
  qModelId?: string
  /** Banco de pruebas L5: modelo del analista (plano, no es secreto). Fix 2026-12-08: antes no se guardaba. */
  labProviderId?: string
  labModelId?: string
}

/** Fase 14: descarta cualquier valor invalido (no numerico, 0, negativo,
 *  no finito) devolviendo undefined -- nunca deja que el watchdog quede
 *  configurado para disparar casi instantaneo. Se aplica tanto al leer
 *  (settings.json pudo haber sido editado a mano con un valor raro) como
 *  al guardar (ver saveSettings), doble guardia. */
function validTurnWatchdogSeconds(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

/** Mismo criterio exacto que validTurnWatchdogSeconds() de arriba, aplicado
 *  a maxToolLoop -- ademas exige entero (es un conteo de iteraciones real,
 *  no una duracion). undefined/0/negativo/fraccionario/no numerico = usar
 *  el default (MAX_TOOL_LOOP, api-agent-runtime.ts). */
function validMaxToolLoop(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined
}

/** Mismo criterio exacto que validMaxToolLoop() de arriba, aplicado a
 *  maxTurnsCli (limite `--max-turns` de Claude Code CLI). undefined/0/
 *  negativo/fraccionario/no numerico = usar el default (DEFAULT_MAX_TURNS_CLI,
 *  cli-agent-runtime.ts). Sin "sin limite": siempre un entero positivo real. */
function validMaxTurnsCli(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined
}

function settingsPath(): string {
  return path.join(getAppDataSubdir('config'), 'settings.json')
}

function encryptSecret(value?: string): string | undefined {
  if (!value) return undefined
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error('El cifrado local de Electron no está disponible.')
  }
  return safeStorage.encryptString(value).toString('base64')
}

function decryptSecret(value?: string): string | undefined {
  if (!value || !safeStorage.isEncryptionAvailable()) return undefined
  try {
    return safeStorage.decryptString(Buffer.from(value, 'base64'))
  } catch {
    return undefined
  }
}

/**
 * E1.8 (docs/_arch/evolucion/CONTRACT_E1_EJECUCION_CONFIABLE.md §3.8, decision de E1.7): cifrados leidos del disco
 * que NO se pudieron descifrar, por clave (`provider:<id>`, `tavily`). Antes, decryptSecret() devolvia undefined en
 * silencio y el saveSettings() del arranque (index.ts) escribia el proveedor sin `encryptedApiKey`: el cifrado
 * original desaparecia del settings.json y el usuario solo veia "Falta la API key". Ahora se conserva tal cual en
 * cada guardado (podria volver a leerse, por ejemplo si se recupera el `Local State`) hasta que el usuario cargue una
 * clave nueva o borre la conexion, y la interfaz avisa (apiKeyUnreadable).
 */
const unreadableSecrets = new Map<string, string>()

/** Descifra un secreto guardado. Si existe y no se puede leer, lo registra como ilegible (se conserva al guardar). */
function readStoredSecret(key: string, encrypted?: string): { value?: string; unreadable: boolean } {
  if (!encrypted) {
    unreadableSecrets.delete(key)
    return { unreadable: false }
  }
  const value = decryptSecret(encrypted)
  if (value === undefined) {
    unreadableSecrets.set(key, encrypted)
    console.error(`[amatista] no se pudo descifrar el secreto guardado "${key}": se conserva sin tocar y se avisa en la interfaz`)
    return { unreadable: true }
  }
  unreadableSecrets.delete(key)
  return { value, unreadable: false }
}

/** Cifrado a escribir para un secreto: el valor nuevo si hay uno; si no, el cifrado ilegible conservado (si hay). */
function secretToStore(key: string, value?: string): string | undefined {
  if (value) {
    unreadableSecrets.delete(key) // el usuario cargo una clave nueva: reemplaza a la ilegible
    return encryptSecret(value)
  }
  return unreadableSecrets.get(key)
}

/** Endpoint fijo que pone newDeepSeekProvider() (App.tsx) — unico dato
 *  estable para identificar una conexion DeepSeek preexistente, ver
 *  backfillDeepSeekAllowSubscription() mas abajo. */
const DEEPSEEK_ENDPOINT = 'https://api.deepseek.com/anthropic'

/** DeepSeek PWA aceptado por defecto (decision del usuario, 2026-12-08): la opcion aparece siempre en "+ Agregar
 *  conexion" y main deja conectar. El riesgo sobre la cuenta de DeepSeek sigue avisado en Configuracion. */
export const DEEPSEEK_PWA_ACKNOWLEDGED_BY_DEFAULT = true

/**
 * Migracion liviana (backfill): una conexion DeepSeek creada ANTES de que
 * newDeepSeekProvider() empezara a setear allowSubscription: false queda
 * sin el campo en settings.json — el selector de Autenticacion la seguia
 * ofreciendo "Suscripcion" (el bug real que origino este fix). Se
 * identifica SOLO por endpoint + type, sin importar authMode actual: el
 * caso real reportado es justo una conexion que el usuario ya habia
 * cambiado a authMode:'subscription' para reproducir el bug — exigir
 * authMode==='api-key' en el match (criterio descartado antes de
 * implementar) hubiera dejado ese caso especifico sin migrar.
 *
 * Sin write innecesario: si no matchea, o ya tiene allowSubscription
 * === false (ya migrada antes, o creada despues de este fix), devuelve
 * el mismo objeto tal cual, no crea uno nuevo.
 */
function backfillDeepSeekAllowSubscription(provider: StoredProvider): StoredProvider {
  const isDeepSeekConnection = provider.type === 'anthropic' && provider.endpoint === DEEPSEEK_ENDPOINT
  if (!isDeepSeekConnection || provider.allowSubscription === false) return provider
  return { ...provider, allowSubscription: false }
}

/**
 * Limpieza de claude-cli, Tarea 6: mismo patron exacto que
 * backfillDeepSeekAllowSubscription() de arriba, aplicado al edge case
 * real que la investigacion previa encontro (no inventado): una conexion
 * Claude API key/Azure creada ANTES de que newProvider() (Fase 21,
 * App.tsx) empezara a setear allowSubscription:false para
 * type:'anthropic'+authMode:'api-key' puede no tener el campo en
 * settings.json — el selector de Autenticacion la seguiria ofreciendo
 * "Suscripcion", justo el runtime que ya no existe. Sin write innecesario
 * si ya esta seteado.
 */
function backfillAnthropicApiKeyAllowSubscription(provider: StoredProvider): StoredProvider {
  const isAnthropicApiKey = provider.type === 'anthropic' && provider.authMode === 'api-key'
  if (!isAnthropicApiKey || provider.allowSubscription === false) return provider
  return { ...provider, allowSubscription: false }
}

/** Id fijo del builtin real de sanitizeSettings()/claudeSubscriptionProvider()
 *  (settings-provisioning.ts) -- MISMO string literal, duplicado a proposito
 *  (settings-store.ts/settings-provisioning.ts no comparten un modulo de
 *  constantes hoy). */
const CLAUDE_SUBSCRIPTION_BUILTIN_ID = 'qcfg-claude-subscription'
/** MISMO string literal que el marcador viejo de la limpieza de claude-cli
 *  (retirado junto con migrateClaudeSubscriptionProviders(), ya no existe
 *  como export). Se conserva SOLO como texto a detectar/limpiar aca -- ver
 *  comentario de unmigrateClaudeSubscriptionBuiltin() abajo. */
const CLAUDE_CLI_REMOVED_MARKER = ' — ya no soportado (claude-cli retirado)'

/**
 * Reintegracion de claude-cli, hallazgo real de la propia verificacion en
 * vivo (no anticipado en el diseno): una instalacion real que ya paso por
 * el retiro (dec378c) y sus builds posteriores tiene el builtin
 * `qcfg-claude-subscription` en disco DESHABILITADO y con el marcador viejo
 * en el nombre (`migrateClaudeSubscriptionProviders()`, ya retirada, lo dejo
 * asi en cada carga durante ese periodo). sanitizeSettings() restaurado
 * (settings-provisioning.ts) reordena ese builtin al frente si ya existe,
 * pero NO le toca name/enabled -- mismo comportamiento pre-dec378c, correcto
 * para no pisar una decision real del usuario (deshabilitarlo a mano) pero
 * incorrecto aca, porque el estado en disco no es una decision del usuario:
 * lo dejo el propio mecanismo de retiro. "Un-migracion" simetrica, acotada
 * SOLO al id builtin fijo (nunca a las conexiones con id aleatorio que el
 * usuario haya creado a mano clickeando "Claude Pro" antes del retiro -- esas
 * quedan deshabilitadas+marcadas tal cual, el usuario decide reactivarlas
 * una por una desde la UI ya restaurada si las quiere de vuelta).
 */
function unmigrateClaudeSubscriptionBuiltin(provider: StoredProvider): StoredProvider {
  if (provider.id !== CLAUDE_SUBSCRIPTION_BUILTIN_ID) return provider
  if (!provider.name.includes(CLAUDE_CLI_REMOVED_MARKER)) return provider
  return {
    ...provider,
    enabled: true,
    name: provider.name.replace(CLAUDE_CLI_REMOVED_MARKER, '')
  }
}

function migrateProvider(rawProvider: StoredProvider): ProviderProfile {
  const provider = unmigrateClaudeSubscriptionBuiltin(
    backfillAnthropicApiKeyAllowSubscription(
      backfillDeepSeekAllowSubscription(rawProvider)
    )
  )
  const authMode: AuthMode = provider.authMode === 'subscription' ? 'subscription' : 'api-key'
  const secret = readStoredSecret(`provider:${provider.id}`, provider.encryptedApiKey)
  const base = {
    ...provider,
    authMode,
    apiKey: secret.value,
    // E1.8: calculado en cada carga (un valor viejo que hubiera quedado en disco se pisa aca).
    apiKeyUnreadable: secret.unreadable || undefined
  }
  const runtime = runtimeFor(base.type, base.authMode)
  return {
    ...base,
    models: (provider.models ?? []).map((model): ModelProfile => ({
      ...model,
      runtime
    }))
  }
}

export function loadSettings(): AppSettings {
  const file = settingsPath()
  if (!existsSync(file)) return { providers: [], projectRoots: [] }

  const stored = JSON.parse(readFileSync(file, 'utf8')) as StoredSettings
  return {
    providers: (stored.providers ?? []).map(migrateProvider),
    projectRoots: stored.projectRoots ?? [],
    activeProviderId: stored.activeProviderId,
    activeModelId: stored.activeModelId,
    activeProjectPath: stored.activeProjectPath,
    turnWatchdogSeconds: validTurnWatchdogSeconds(stored.turnWatchdogSeconds),
    maxToolLoop: validMaxToolLoop(stored.maxToolLoop),
    maxTurnsCli: validMaxTurnsCli(stored.maxTurnsCli),
    // Bug real confirmado (docs/_arch/verify_compaction_settings.md): estos
    // dos campos existian en AppSettings desde Fase 3 pero nunca se habian
    // agregado aca — se perdian en cada reinicio de la app (dentro de la
    // misma sesion andaban bien: sanitizeSettings() los preserva via
    // spread, el bug era solo en el roundtrip a disco). Strings simples,
    // sin guard de validez equivalente al de turnWatchdogSeconds —
    // resolveConfiguredCompactionModel() (compaction-engine.ts) ya
    // descarta con find() cualquier id que no matchee un provider/model
    // real, sin necesitar que este archivo prevalide nada.
    compactionProviderId: stored.compactionProviderId,
    compactionModelId: stored.compactionModelId,
    // Feature "generacion de imagenes": mismos 2 campos, mismo string
    // simple sin guard de validez -- resolveConfiguredImageGenerationModel()
    // (image-generation.ts) ya descarta con find() cualquier id que no
    // matchee un provider/model real, igual que hace su equivalente de
    // compactacion. Agregados aca desde el dia 1 (a diferencia de
    // compactionProviderId/compactionModelId, que se perdian en cada
    // reinicio hasta el fix de Fase 14) -- ver ese fix en CONTRACT.md antes
    // de tocar este archivo para cualquier campo nuevo similar.
    imageGenerationProviderId: stored.imageGenerationProviderId,
    imageGenerationModelId: stored.imageGenerationModelId,
    // Feature "busqueda web" (docs/_arch/verify_web_search_design.md):
    // mismo mecanismo real de cifrado que provider.apiKey (encryptSecret/
    // decryptSecret), aplicado a una credencial que NO es de un provider de
    // modelo -- Tavily no tiene ningun LLM, no encaja en providers[].
    integrations: loadIntegrations(stored.integrations),
    // Presets simples (docs/_arch/verify_external_review_2_findings.md,
    // Hallazgo 2): default a [] si el archivo es viejo y no tiene el campo --
    // mismo criterio de compatibilidad hacia atras que projectRoots (:180).
    // Serializacion plana, sin descifrado (un Preset no tiene secretos).
    presets: stored.presets ?? [],
    // Familia A (computer use): default false si el archivo es viejo y no
    // tiene el campo -- mismo criterio de compatibilidad hacia atras que
    // presets/projectRoots.
    computerUseAcknowledged: stored.computerUseAcknowledged ?? false,
    browserControlAcknowledged: stored.browserControlAcknowledged ?? false,
    // DeepSeek PWA aceptado por defecto (decision del usuario, 2026-12-08): siempre true, tambien si el archivo
    // tiene un false escrito (el default viejo o un reinicio anterior; no hay forma de volver a ponerlo en false).
    deepseekPwaAcknowledged: DEEPSEEK_PWA_ACKNOWLEDGED_BY_DEFAULT,
    layoutMode: stored.layoutMode === 'cube' ? 'cube' : 'grid',
    voice: stored.voice && typeof stored.voice === 'object' ? stored.voice : undefined,
    qProviderId: typeof stored.qProviderId === 'string' ? stored.qProviderId : undefined,
    qModelId: typeof stored.qModelId === 'string' ? stored.qModelId : undefined,
    // Fix 2026-12-08: el modelo del laboratorio se perdia al cerrar la app (settings:save lo aceptaba, pero este
    // archivo no lo leia ni lo escribia). Mismo criterio que el de Q.
    labProviderId: typeof stored.labProviderId === 'string' ? stored.labProviderId : undefined,
    labModelId: typeof stored.labModelId === 'string' ? stored.labModelId : undefined
  }
}

/** Una integracion con API key cifrada (Tavily, ElevenLabs): ilegible se marca, nunca se pierde (E1.8). */
function loadIntegrationKey(key: 'tavily' | 'elevenlabs', encrypted?: string): { apiKey?: string; apiKeyUnreadable?: boolean } | undefined {
  if (!encrypted) {
    unreadableSecrets.delete(key)
    return undefined
  }
  const secret = readStoredSecret(key, encrypted)
  return secret.unreadable ? { apiKeyUnreadable: true } : { apiKey: secret.value }
}

function loadIntegrations(stored?: StoredIntegrations): AppSettings['integrations'] {
  const tavily = loadIntegrationKey('tavily', stored?.tavily?.encryptedApiKey)
  const elevenlabs = loadIntegrationKey('elevenlabs', stored?.elevenlabs?.encryptedApiKey)
  if (!tavily && !elevenlabs) return undefined
  return { ...(tavily ? { tavily } : {}), ...(elevenlabs ? { elevenlabs } : {}) }
}

/** E1.8: la clave de Tavily a guardar. Una ilegible se conserva mientras la seccion siga presente (si el usuario la
 *  vacia y guarda, `tavily` llega undefined: eso la descarta a proposito). */
function storeIntegrationKey(key: 'tavily' | 'elevenlabs', integration?: { apiKey?: string }): { encryptedApiKey: string } | undefined {
  if (!integration) {
    unreadableSecrets.delete(key)
    return undefined
  }
  const encryptedApiKey = secretToStore(key, integration.apiKey?.trim() ? integration.apiKey : undefined)
  return encryptedApiKey ? { encryptedApiKey } : undefined
}

function storeIntegrations(integrations: AppSettings['integrations']): StoredIntegrations | undefined {
  const tavily = storeIntegrationKey('tavily', integrations?.tavily)
  const elevenlabs = storeIntegrationKey('elevenlabs', integrations?.elevenlabs)
  if (!tavily && !elevenlabs) return undefined
  return { ...(tavily ? { tavily } : {}), ...(elevenlabs ? { elevenlabs } : {}) }
}

/** E1.8, solo para pruebas: olvida los secretos ilegibles registrados. */
export function resetUnreadableSecretsForTests(): void {
  unreadableSecrets.clear()
}

export function saveSettings(settings: AppSettings): void {
  const stored: StoredSettings = {
    providers: settings.providers.map(provider => {
      // apiKeyUnreadable se calcula al cargar: nunca va al disco.
      const { apiKey, apiKeyUnreadable: _computed, ...rest } = provider
      return {
        ...rest,
        encryptedApiKey: secretToStore(`provider:${provider.id}`, apiKey)
      }
    }),
    projectRoots: settings.projectRoots,
    activeProviderId: settings.activeProviderId,
    activeModelId: settings.activeModelId,
    activeProjectPath: settings.activeProjectPath,
    turnWatchdogSeconds: validTurnWatchdogSeconds(settings.turnWatchdogSeconds),
    maxToolLoop: validMaxToolLoop(settings.maxToolLoop),
    maxTurnsCli: validMaxTurnsCli(settings.maxTurnsCli),
    compactionProviderId: settings.compactionProviderId,
    compactionModelId: settings.compactionModelId,
    imageGenerationProviderId: settings.imageGenerationProviderId,
    imageGenerationModelId: settings.imageGenerationModelId,
    integrations: storeIntegrations(settings.integrations),
    // Presets simples (docs/_arch/verify_external_review_2_findings.md,
    // Hallazgo 2): serializacion plana directa -- sin cifrado (un Preset no
    // tiene credenciales), sin transformacion (mismo criterio que
    // projectRoots). Siempre se escribe un array (?? []) para que el archivo
    // quede consistente con el default de lectura.
    presets: settings.presets ?? [],
    computerUseAcknowledged: settings.computerUseAcknowledged ?? false,
    browserControlAcknowledged: settings.browserControlAcknowledged ?? false,
    deepseekPwaAcknowledged: DEEPSEEK_PWA_ACKNOWLEDGED_BY_DEFAULT,
    layoutMode: settings.layoutMode === 'cube' ? 'cube' : 'grid',
    voice: settings.voice,
    qProviderId: settings.qProviderId,
    qModelId: settings.qModelId,
    labProviderId: settings.labProviderId,
    labModelId: settings.labModelId
  }

  writeFileSync(settingsPath(), JSON.stringify(stored, null, 2), 'utf8')
}
