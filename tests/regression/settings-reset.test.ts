// Fix 2026-12-08 (pedido del usuario): "Reiniciar configuracion local" borraba mas de lo que decia y estaba pegado a
// "+ Agregar raiz"; y DeepSeek PWA queda aceptado por defecto. Protege:
//   (1) resetLocalSettings vacia SOLO conexiones, carpetas raiz y conexion/modelo/carpeta activos, y conserva todo lo
//       demas (aceptaciones, integraciones, voz, presets, vista, limites, elecciones de modelo), sin mutar la entrada;
//   (2) el handler real settings:resetLocalState: conserva lo anterior en memoria y en settings.json, y las conexiones
//       de fabrica vuelven en el acto;
//   (3) DeepSeek PWA: un settings.json sin el campo o con false se carga como aceptado y se guarda en true;
//   (4) la interfaz: el boton ya no esta en la barra lateral; esta en Configuracion con dos pasos y sin
//       window.confirm; la seccion de DeepSeek muestra el aviso de riesgo sin pedir aceptarlo.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { ipcMain, safeStorage } from 'electron'
import { RESET_FIELD, resetLocalSettings } from '../../src/main/settings-reset'
import { loadSettings, saveSettings } from '../../src/main/settings-store'
import { registerSettingsIpc } from '../../src/main/ipc-settings'
import { setSettings, settings as liveSettings } from '../../src/main/runtime-state'
import { getAppDataSubdir } from '../../src/main/app-paths'
import type { AppSettings } from '../../src/shared/types'

// safeStorage falso (mismo criterio que secret-preservation.test.ts): la clave de Tavily se cifra y se descifra de
// verdad al guardar y cargar settings.json.
const fake = safeStorage as unknown as Record<string, unknown>
fake.isEncryptionAvailable = () => true
fake.encryptString = (plain: string) => Buffer.from(`cifrado:${plain}`)
fake.decryptString = (cipher: Buffer) => cipher.toString().slice('cifrado:'.length)

const settingsFile = (): string => path.join(getAppDataSubdir('config'), 'settings.json')
const ipcHandler = (channel: string) =>
  (ipcMain as unknown as { __handlers: Map<string, (...args: unknown[]) => unknown> }).__handlers.get(channel)!

/** Una configuracion con TODOS los campos de AppSettings con un valor distinto del default. */
function fullSettings(): AppSettings {
  return {
    providers: [{ id: 'conexion-propia', name: 'Mia', type: 'openai', authMode: 'api-key', endpoint: 'https://api.example.test', enabled: true, models: [{ id: 'm1', providerId: 'conexion-propia', displayName: 'M1', model: 'm1', runtime: 'openai-chat', enabled: true } as never] }],
    projectRoots: [{ id: 'r1', name: 'proyecto', path: 'D:\\proyecto' }],
    activeProviderId: 'conexion-propia',
    activeModelId: 'm1',
    activeProjectPath: 'D:\\proyecto',
    compactionProviderId: 'qcfg-claude-subscription',
    compactionModelId: 'qcfg-claude-subscription-sonnet',
    turnWatchdogSeconds: 600,
    maxToolLoop: 40,
    maxTurnsCli: 60,
    imageGenerationProviderId: 'conexion-propia',
    imageGenerationModelId: 'm1',
    integrations: { tavily: { apiKey: 'tvly-prueba' } },
    presets: [{ id: 'p1', name: 'Revisor', personaText: 'Sos un revisor' }],
    computerUseAcknowledged: true,
    browserControlAcknowledged: true,
    deepseekPwaAcknowledged: true,
    layoutMode: 'cube',
    voice: { systemVoiceName: 'Sabina' },
    qProviderId: 'qcfg-claude-subscription',
    qModelId: 'qcfg-claude-subscription-opus',
    labProviderId: 'qcfg-claude-subscription',
    labModelId: 'qcfg-claude-subscription-sonnet'
  }
}

const RESET_KEYS = ['providers', 'projectRoots', 'activeProviderId', 'activeModelId', 'activeProjectPath']

test('resetLocalSettings vacia solo conexiones, carpetas raiz y lo activo; conserva todo lo demas y no muta la entrada', () => {
  const before = fullSettings()
  const snapshot = structuredClone(before)
  const after = resetLocalSettings(before)

  assert.deepEqual(before, snapshot, 'la entrada no cambio')
  assert.deepEqual(after.providers, [])
  assert.deepEqual(after.projectRoots, [])
  assert.equal(after.activeProviderId, undefined)
  assert.equal(after.activeModelId, undefined)
  assert.equal(after.activeProjectPath, undefined)

  const all = Object.keys(fullSettings()) as Array<keyof AppSettings>
  assert.deepEqual(Object.keys(RESET_FIELD).sort(), [...all].sort(), 'la tabla clasifica exactamente los campos de AppSettings')
  assert.deepEqual(all.filter(key => RESET_FIELD[key] === 'reset').sort(), [...RESET_KEYS].sort(), 'solo se vacia lo que dice el aviso')
  for (const key of all.filter(key => !RESET_KEYS.includes(key))) {
    assert.deepEqual(after[key], snapshot[key], `se conserva ${key}`)
  }
})

test('settings:resetLocalState (handler real): conserva aceptaciones, integraciones y preferencias, en memoria y en disco; vuelven las conexiones de fabrica', async () => {
  registerSettingsIpc()
  setSettings(fullSettings())
  saveSettings(liveSettings)

  const returned = await ipcHandler('settings:resetLocalState')() as AppSettings
  for (const current of [returned, liveSettings, loadSettings()]) {
    assert.deepEqual(current.providers.map(provider => provider.id).sort(), ['qcfg-antigravity-subscription', 'qcfg-claude-subscription'], 'solo las conexiones de fabrica')
    assert.deepEqual(current.projectRoots, [])
    assert.equal(current.activeProviderId, 'qcfg-claude-subscription', 'la activa es Claude Pro, como tras un arranque')
    assert.equal(current.activeProjectPath, undefined)
    assert.equal(current.computerUseAcknowledged, true)
    assert.equal(current.browserControlAcknowledged, true)
    assert.equal(current.deepseekPwaAcknowledged, true)
    assert.equal(current.integrations?.tavily?.apiKey, 'tvly-prueba')
    assert.deepEqual(current.presets, fullSettings().presets)
    assert.equal(current.layoutMode, 'cube')
    assert.deepEqual(current.voice, { systemVoiceName: 'Sabina' })
    assert.equal(current.maxToolLoop, 40)
    assert.equal(current.turnWatchdogSeconds, 600)
    assert.equal(current.qModelId, 'qcfg-claude-subscription-opus')
    assert.equal(current.compactionModelId, 'qcfg-claude-subscription-sonnet')
  }
})

test('ida y vuelta: TODOS los campos de AppSettings sobreviven guardar y cargar (antes se perdia el modelo del laboratorio)', () => {
  // fullSettings() tiene todos los campos: el primer test lo compara con RESET_FIELD, que TypeScript obliga a completar.
  const full = fullSettings()
  saveSettings(full)
  const loaded = loadSettings()
  // JSON quita las claves en undefined (la carga agrega apiKey/apiKeyUnreadable en undefined: es lo mismo que ausentes).
  const plain = (value: unknown): unknown => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)))
  for (const key of Object.keys(full) as Array<keyof AppSettings>) {
    assert.deepEqual(plain(loaded[key]), plain(full[key]), `se pierde o cambia al guardar y cargar: ${key}`)
  }
  assert.equal(loaded.labProviderId, 'qcfg-claude-subscription')
  assert.equal(loaded.labModelId, 'qcfg-claude-subscription-sonnet')
})

test('DeepSeek PWA aceptado por defecto: sin el campo o con false se carga en true, y se guarda en true', () => {
  for (const stored of [{}, { deepseekPwaAcknowledged: false }, { deepseekPwaAcknowledged: true }]) {
    fs.mkdirSync(path.dirname(settingsFile()), { recursive: true })
    fs.writeFileSync(settingsFile(), JSON.stringify({ providers: [], projectRoots: [], ...stored }), 'utf8')
    assert.equal(loadSettings().deepseekPwaAcknowledged, true, `cargado desde ${JSON.stringify(stored)}`)
  }
  saveSettings({ providers: [], projectRoots: [], deepseekPwaAcknowledged: false })
  assert.equal(JSON.parse(fs.readFileSync(settingsFile(), 'utf8')).deepseekPwaAcknowledged, true, 'en disco queda true')
})

test('interfaz: el reinicio salio de la barra lateral, esta en Configuracion con dos pasos; DeepSeek avisa sin pedir aceptar', () => {
  const app = fs.readFileSync(path.join(process.cwd(), 'src/renderer/src/App.tsx'), 'utf8')
  const css = fs.readFileSync(path.join(process.cwd(), 'src/renderer/src/assets/main.css'), 'utf8')

  assert.doesNotMatch(app, /className="reset-local"/, 'el boton de la barra lateral ya no existe')
  assert.doesNotMatch(css, /\.reset-local\s*[{,:]/, 'ni su CSS')
  const fn = app.slice(app.indexOf('async function resetLocalState()'), app.indexOf('async function removeProjectRoot('))
  assert.doesNotMatch(fn, /window\.confirm/, 'la confirmacion no es un window.confirm')
  assert.match(fn, /setResetArmed\(false\)/, 'reiniciar desarma')

  const section = app.slice(app.indexOf("toggleSettingsSection('reiniciarLocal')"), app.indexOf("toggleSettingsSection('acercaDe')"))
  assert.ok(section.length > 0, 'la seccion esta en Configuracion, antes de Acerca de')
  assert.match(section, /resetArmed \?/, 'dos pasos: armado o no')
  assert.match(section, /onClick=\{\(\) => setResetArmed\(true\)\}/, 'el primer boton solo arma')
  assert.match(section, /onClick=\{\(\) => void resetLocalState\(\)\}/, 'el segundo reinicia')
  assert.match(section, /onClick=\{\(\) => setResetArmed\(false\)\}/, 'se puede cancelar')
  assert.match(section, /Se conservan: los chats, las aceptaciones de riesgo/, 'dice que se conserva')
  assert.match(app, /useEffect\(\(\) => \{ if \(!settingsOpen\) setResetArmed\(false\) \}, \[settingsOpen\]\)/, 'cerrar Configuracion desarma')

  const deepseek = app.slice(app.indexOf("toggleSettingsSection('deepseekPwa')"), app.indexOf("toggleSettingsSection('deepseekPwa')") + 2600)
  assert.match(deepseek, /Habilitado por defecto/)
  assert.match(deepseek, /terminos de servicio \(articulo 3\.5\(3\)\)/, 'el aviso de riesgo sigue visible')
})
