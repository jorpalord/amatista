// E1.7: arnes minimo de Electron (sin ventanas) para medir cuando se escribe la clave maestra de safeStorage en
// `Local State` y que pasa con lo cifrado si el proceso muere de golpe. Cada instancia anota eventos en
// <perfil>/e17-log.jsonl (sirve tambien para la instancia que nace de app.relaunch, que no hereda la salida).
// Argumentos: --profile=<carpeta> --mode=<probe|encrypt|encrypt-late|encrypt-guarded|encrypt-flush|encrypt-relaunch|check>
// [--guard=<guard.cjs>] (E1.8: el codigo REAL de src/main/safe-storage-guard.ts, compilado por run.cjs)
const { app, safeStorage, session } = require('electron')
const fs = require('node:fs')
const path = require('node:path')

const arg = name => (process.argv.find(a => a.startsWith(`--${name}=`)) || '').slice(name.length + 3)
const profile = arg('profile')
const mode = arg('mode')
if (!profile || !mode) { console.error('falta --profile o --mode'); process.exit(2) }
app.setPath('userData', profile)

const t0 = Date.now()
const logFile = path.join(profile, 'e17-log.jsonl')
const secretFile = path.join(profile, 'secret.enc')
const localStateFile = path.join(profile, 'Local State')
function log(event, extra = {}) {
  fs.mkdirSync(profile, { recursive: true })
  fs.appendFileSync(logFile, JSON.stringify({ pid: process.pid, mode, event, ms: Date.now() - t0, ...extra }) + '\n')
}
function keyInLocalState() {
  try {
    const state = JSON.parse(fs.readFileSync(localStateFile, 'utf8'))
    return Boolean(state.os_crypt && state.os_crypt.encrypted_key)
  } catch { return false }
}
/** Anota cuando aparece la clave en Local State (o nunca, hasta `maxMs`). */
function watchLocalState(maxMs) {
  if (keyInLocalState()) { log('KEY_ON_DISK', { already: true }); return }
  const started = Date.now()
  const timer = setInterval(() => {
    if (keyInLocalState()) { clearInterval(timer); log('KEY_ON_DISK', { afterWatchMs: Date.now() - started }) }
    else if (Date.now() - started > maxMs) { clearInterval(timer); log('KEY_NOT_ON_DISK', { watchedMs: maxMs }) }
  }, 50)
}

log('START', { localStateExists: fs.existsSync(localStateFile), keyOnDisk: keyInLocalState() })
app.on('window-all-closed', () => {}) // sin ventanas: nunca se cierra sola
app.whenReady().then(async () => {
  log('READY', { keyOnDisk: keyInLocalState(), available: safeStorage.isEncryptionAvailable() })
  if (mode === 'probe') { watchLocalState(30_000); return }
  if (mode === 'check') {
    let result
    try {
      const plain = safeStorage.decryptString(fs.readFileSync(secretFile))
      result = plain === 'secreto-e17' ? 'DECRYPT_OK' : 'DECRYPT_WRONG'
    } catch (error) { result = `DECRYPT_FAIL: ${error.message}` }
    log('CHECK', { result, keyOnDisk: keyInLocalState() })
    app.exit(0)
    return
  }
  // Modos que cifran: si ya hay un secreto (instancia relanzada), solo se verifica y se espera.
  if (fs.existsSync(secretFile)) {
    let result
    try { result = safeStorage.decryptString(fs.readFileSync(secretFile)) === 'secreto-e17' ? 'DECRYPT_OK' : 'DECRYPT_WRONG' }
    catch (error) { result = `DECRYPT_FAIL: ${error.message}` }
    log('RELAUNCHED', { result, keyOnDisk: keyInLocalState() })
    watchLocalState(30_000)
    return
  }
  if (mode === 'encrypt-late') { await new Promise(r => setTimeout(r, 12_000)); log('LATE', { keyOnDisk: keyInLocalState() }) }
  if (mode === 'encrypt-guarded') {
    const outcome = await require(arg('guard')).waitForSafeStorageKeyOnDisk()
    log('GUARD', { outcome, keyOnDisk: keyInLocalState() })
  }
  fs.writeFileSync(secretFile, safeStorage.encryptString('secreto-e17'))
  log('ENCRYPTED', { keyOnDisk: keyInLocalState() })
  if (mode === 'encrypt-flush') {
    session.defaultSession.flushStorageData()
    await session.defaultSession.cookies.flushStore()
    log('FLUSHED', { keyOnDisk: keyInLocalState() })
  }
  if (mode === 'encrypt-relaunch') {
    app.relaunch()
    log('RELAUNCH_REQUESTED')
    app.quit() // cierre ordenado: Chromium escribe Local State
    return
  }
  watchLocalState(30_000)
})
app.on('will-quit', () => log('WILL_QUIT', { keyOnDisk: keyInLocalState() }))
