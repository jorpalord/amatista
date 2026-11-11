// E1.8 (docs/_arch/evolucion/CONTRACT_E1_EJECUCION_CONFIABLE.md §3.8, decision de E1.7): ninguna clave se pierde en
// silencio. Protege: (1) una API key (o la de Tavily) que no se puede descifrar ya no se borra del settings.json en el
// arranque (antes: decryptSecret devolvia undefined y el saveSettings del arranque escribia el proveedor sin
// `encryptedApiKey`), y queda marcada para que la interfaz avise; (2) cargar una clave nueva la reemplaza; vaciar
// Tavily y guardar la descarta; (3) settings:save espera, dentro de la ventana del primer arranque, a que la clave
// maestra este en `Local State` antes de cifrar; (4) el acceso remoto informa que la identidad se reemplazo.
//
// safeStorage falso que imita a Chromium: lo cifrado lleva la "generacion" de la clave maestra; si la clave cambia
// (perfil muerto antes de escribir Local State, perfil copiado a otra cuenta), lo anterior ya no se descifra.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ipcMain, safeStorage } from 'electron'
import { loadSettings, resetUnreadableSecretsForTests, saveSettings } from '../../src/main/settings-store'
import { sanitizeSettings } from '../../src/main/settings-provisioning'
import { registerSettingsIpc } from '../../src/main/ipc-settings'
import { setSettings } from '../../src/main/runtime-state'
import { getAppDataSubdir } from '../../src/main/app-paths'
import { safeStorageKeyOnDisk, waitForSafeStorageKeyOnDisk } from '../../src/main/safe-storage-guard'
import { acknowledgeRemoteAccess } from '../../src/main/remote-devices'
import { startRemoteAccess, stopRemoteAccess } from '../../src/main/remote-server'
import { resetRemoteIdentityCacheForTests } from '../../src/main/remote-tls'
import type { AppSettings, ProviderProfile } from '../../src/shared/types'

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'amatista-secret-preservation-'))
after(() => fs.rmSync(temp, { recursive: true, force: true }))
const localState = path.join(temp, 'Local State')
process.env.AMATISTA_LOCAL_STATE_FILE = localState
process.env.AMATISTA_REMOTE_IDENTITY_FILE = path.join(temp, 'remote-identity.json')

let keyGeneration = 'g1'
const fake = safeStorage as unknown as Record<string, unknown>
fake.isEncryptionAvailable = () => true
fake.encryptString = (plain: string) => Buffer.from(`${keyGeneration}:${plain}`)
fake.decryptString = (cipher: Buffer) => {
  const text = cipher.toString()
  if (!text.startsWith(`${keyGeneration}:`)) throw new Error('Error while decrypting the ciphertext provided to safeStorage.decryptString.')
  return text.slice(keyGeneration.length + 1)
}

const settingsFile = (): string => path.join(getAppDataSubdir('config'), 'settings.json')
const rawStored = () => JSON.parse(fs.readFileSync(settingsFile(), 'utf8')) as {
  providers: Array<Record<string, unknown>>
  integrations?: { tavily?: { encryptedApiKey?: string } }
}
/** La conexion de la prueba (sanitizeSettings agrega al principio la de suscripcion integrada). */
const mine = <T extends { id?: unknown }>(providers: T[]): T => providers.find(item => item.id === 'conexion-api')!
const provider = (apiKey?: string): ProviderProfile => ({
  id: 'conexion-api', name: 'Mi conexion', type: 'anthropic', authMode: 'api-key', endpoint: 'https://api.example.test', enabled: true, models: [], ...(apiKey ? { apiKey } : {})
})
const settingsWith = (apiKey?: string, tavilyKey?: string): AppSettings => ({
  providers: [provider(apiKey)], projectRoots: [], ...(tavilyKey ? { integrations: { tavily: { apiKey: tavilyKey } } } : {})
})
const ipcHandler = (channel: string) =>
  (ipcMain as unknown as { __handlers: Map<string, (...args: unknown[]) => unknown> }).__handlers.get(channel)!

test('settings:save con una clave nueva, dentro de la ventana del primer arranque, espera a que la clave maestra este en Local State', async () => {
  process.env.AMATISTA_SAFE_STORAGE_WINDOW_MS = String(10 * 60_000)
  try {
    registerSettingsIpc()
    keyGeneration = 'g1'
    fs.rmSync(localState, { force: true }) // perfil nuevo: Chromium todavia no la escribio
    setTimeout(() => fs.writeFileSync(localState, JSON.stringify({ os_crypt: { encrypted_key: 'RFBBUEk...' } })), 300)
    const started = Date.now()
    await ipcHandler('settings:save')(undefined, settingsWith('sk-primera'))
    assert.ok(Date.now() - started >= 250, 'no cifro antes de que la clave maestra estuviera en disco')
    assert.equal(safeStorageKeyOnDisk(), true)
    assert.ok(mine(rawStored().providers).encryptedApiKey, 'despues si guardo la clave cifrada')

    const again = Date.now()
    await ipcHandler('settings:save')(undefined, settingsWith('sk-primera'))
    assert.ok(Date.now() - again < 200, 'con la clave ya en disco no espera')
  } finally {
    delete process.env.AMATISTA_SAFE_STORAGE_WINDOW_MS
  }
})

test('la espera nunca bloquea: fuera de la ventana, sin Windows, sin cifrado, con Local State ilegible o si la clave no aparece', async () => {
  fs.rmSync(localState, { force: true })
  const uptimeMs = process.uptime() * 1000
  assert.equal(await waitForSafeStorageKeyOnDisk({ windowEndsAtMs: 1 }), 'fuera-de-ventana')
  assert.equal(await waitForSafeStorageKeyOnDisk({ platform: 'linux', windowEndsAtMs: uptimeMs + 60_000 }), 'no-aplica')
  fake.isEncryptionAvailable = () => false
  assert.equal(await waitForSafeStorageKeyOnDisk({ windowEndsAtMs: uptimeMs + 60_000 }), 'no-aplica')
  fake.isEncryptionAvailable = () => true
  const started = Date.now()
  assert.equal(await waitForSafeStorageKeyOnDisk({ windowEndsAtMs: process.uptime() * 1000 + 300, pollMs: 20 }), 'vencio')
  assert.ok(Date.now() - started < 1500, 'vence con la ventana')
  fs.writeFileSync(localState, '{ esto no es json')
  assert.equal(await waitForSafeStorageKeyOnDisk({ windowEndsAtMs: process.uptime() * 1000 + 60_000 }), 'desconocido')
  fs.writeFileSync(localState, JSON.stringify({ os_crypt: { encrypted_key: 'RFBBUEk...' } }))
  assert.equal(await waitForSafeStorageKeyOnDisk({ windowEndsAtMs: process.uptime() * 1000 + 60_000 }), 'ya-estaba')
})

test('una API key que no se puede descifrar ya no se borra al arrancar: se conserva sin tocar y queda marcada', () => {
  resetUnreadableSecretsForTests()
  keyGeneration = 'g1'
  saveSettings(settingsWith('sk-vieja', 'tvly-vieja'))
  const before = rawStored()
  const cipher = mine(before.providers).encryptedApiKey
  const tavilyCipher = before.integrations?.tavily?.encryptedApiKey
  assert.ok(cipher && tavilyCipher)

  keyGeneration = 'g2' // la clave maestra del perfil cambio
  const loaded = loadSettings()
  assert.equal(mine(loaded.providers).apiKey, undefined)
  assert.equal(mine(loaded.providers).apiKeyUnreadable, true, 'la interfaz puede avisar')
  assert.deepEqual(loaded.integrations?.tavily, { apiKeyUnreadable: true })

  // Lo que hace el arranque (index.ts): sanear y guardar enseguida.
  saveSettings(sanitizeSettings(loaded, true))
  const after = rawStored()
  assert.equal(mine(after.providers).encryptedApiKey, cipher, 'el cifrado original sigue en el settings.json')
  assert.equal(after.integrations?.tavily?.encryptedApiKey, tavilyCipher, 'tambien el de Tavily')
  assert.ok(!fs.readFileSync(settingsFile(), 'utf8').includes('apiKeyUnreadable'), 'la marca se calcula al cargar; nunca va al disco')

  // Si la clave vieja vuelve a estar disponible (por ejemplo, se recupera el Local State), se lee de nuevo.
  keyGeneration = 'g1'
  const recovered = loadSettings()
  assert.equal(mine(recovered.providers).apiKey, 'sk-vieja')
  assert.equal(mine(recovered.providers).apiKeyUnreadable, undefined)
})

test('cargar una clave nueva reemplaza a la ilegible; vaciar Tavily y guardar la descarta a proposito', () => {
  resetUnreadableSecretsForTests()
  keyGeneration = 'g1'
  saveSettings(settingsWith('sk-vieja', 'tvly-vieja'))
  keyGeneration = 'g2'
  const loaded = loadSettings()
  // Lo que manda la interfaz al guardar: la clave nueva escrita en el formulario (la marca vieja viaja igual).
  const edited: AppSettings = {
    ...loaded,
    providers: loaded.providers.map(item => ({ ...item, apiKey: 'sk-nueva' })),
    integrations: { tavily: { ...loaded.integrations?.tavily, apiKey: 'tvly-nueva' } }
  }
  saveSettings(edited)
  const reloaded = loadSettings()
  assert.equal(mine(reloaded.providers).apiKey, 'sk-nueva')
  assert.equal(mine(reloaded.providers).apiKeyUnreadable, undefined)
  assert.equal(reloaded.integrations?.tavily?.apiKey, 'tvly-nueva')

  // Tavily ilegible otra vez, y el usuario vacia el campo y guarda: se descarta.
  keyGeneration = 'g3'
  const again = loadSettings()
  assert.equal(again.integrations?.tavily?.apiKeyUnreadable, true)
  saveSettings({ ...again, integrations: { tavily: undefined } })
  assert.equal(rawStored().integrations, undefined)
  assert.ok(mine(rawStored().providers).encryptedApiKey, 'la de la conexion sigue conservada')
})

test('acceso remoto: si la clave guardada del certificado no se puede descifrar, se aparta, se genera otra y el estado lo informa', async () => {
  keyGeneration = 'g1'
  acknowledgeRemoteAccess()
  setSettings({ providers: [], projectRoots: [] })
  const first = await startRemoteAccess({ bindAddress: '127.0.0.1', port: 0 })
  assert.equal(first.identityPersistent, true)
  assert.equal(first.identityReplaced, undefined)
  await stopRemoteAccess('prueba')
  resetRemoteIdentityCacheForTests()

  keyGeneration = 'g2'
  const second = await startRemoteAccess({ bindAddress: '127.0.0.1', port: 0 })
  try {
    assert.equal(second.identityReplaced, true, 'la interfaz avisa que hay que volver a emparejar')
    assert.notEqual(second.pin, first.pin)
    assert.ok(fs.readdirSync(temp).some(name => name.startsWith('remote-identity.json.ilegible-')), 'la ilegible se aparta, no se pisa')
  } finally {
    await stopRemoteAccess('prueba')
    resetRemoteIdentityCacheForTests()
  }
})
