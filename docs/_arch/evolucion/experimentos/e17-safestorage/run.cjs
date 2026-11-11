// E1.7 (docs/_arch/evolucion/CONTRACT_E1_EJECUCION_CONFIABLE.md §3.8): experimento reproducible sobre safeStorage y
// `Local State`. Cada escenario usa un perfil NUEVO en %TEMP%\amatista-e17-profiles; mata SOLO los PID que lanzo (o el
// que anota la instancia relanzada) con taskkill /T /F (cierre abrupto, como un corte de luz). Nunca por nombre de
// imagen. El arnes (harness/main.js) no abre ninguna ventana. Solo Windows (taskkill, DPAPI).
//
// Uso, desde la raiz del repo:
//   node docs/_arch/evolucion/experimentos/e17-safestorage/run.cjs <ruta de electron.exe> [repeticiones=2] [late|guard]
//   `guard` (E1.8): compila src/main/safe-storage-guard.ts con esbuild y lo usa antes de cifrar.
//   (electron.exe del proyecto: node_modules/electron/dist/electron.exe)
const { spawn, spawnSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

if (!process.argv[2]) { console.error('falta la ruta de electron.exe'); process.exit(2) }
// Absoluta: con una ruta relativa, app.relaunch() (escenario B) no llega a arrancar la instancia nueva.
const ELECTRON = path.resolve(process.argv[2])
const HARNESS = path.join(__dirname, 'harness')
const ROOT = path.join(os.tmpdir(), 'amatista-e17-profiles')
const sleep = ms => new Promise(r => setTimeout(r, ms))

function readLog(profile) {
  try { return fs.readFileSync(path.join(profile, 'e17-log.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) }
  catch { return [] }
}
async function waitFor(profile, predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const hit = readLog(profile).find(predicate)
    if (hit) return hit
    await sleep(25)
  }
  return null
}
const GUARD = path.join(ROOT, 'guard.cjs')
function launch(profile, mode) {
  const child = spawn(ELECTRON, [HARNESS, `--profile=${profile}`, `--mode=${mode}`, `--guard=${GUARD}`], { stdio: 'ignore', windowsHide: true })
  return child
}
function killPid(pid) {
  spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' })
}
async function check(profile) {
  const child = launch(profile, 'check')
  const hit = await waitFor(profile, e => e.event === 'CHECK', 30_000)
  await sleep(300)
  if (child.exitCode === null) killPid(child.pid)
  return hit ? hit.result : 'SIN_RESULTADO'
}

async function scenario(name, run) {
  const profile = path.join(ROOT, name)
  fs.rmSync(profile, { recursive: true, force: true })
  fs.mkdirSync(profile, { recursive: true })
  const notes = await run(profile)
  const result = await check(profile)
  const events = readLog(profile).map(e => `${e.pid}:${e.mode}:${e.event}@${e.ms}${e.keyOnDisk !== undefined ? `(clave=${e.keyOnDisk})` : ''}${e.afterWatchMs !== undefined ? `(+${e.afterWatchMs})` : ''}${e.result ? `[${e.result}]` : ''}`)
  return { name, result, ...notes, events }
}

async function main() {
  fs.mkdirSync(ROOT, { recursive: true })
  const results = []
  const reps = Number(process.argv[3] || 2)
  if (process.argv[4] === 'guard') {
    // G (E1.8): el codigo real de la guardia, en un perfil NUEVO; cifra apenas la guardia lo deja y muere a los 300 ms.
    require('esbuild').buildSync({
      entryPoints: [path.resolve(__dirname, '../../../../../src/main/safe-storage-guard.ts')],
      bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: GUARD, logLevel: 'warning'
    })
    for (let rep = 1; rep <= reps; rep++) {
      results.push(await scenario(`G-guardia-real-${rep}`, async profile => {
        const child = launch(profile, 'encrypt-guarded')
        const guard = await waitFor(profile, e => e.event === 'GUARD', 40_000)
        await waitFor(profile, e => e.event === 'ENCRYPTED', 40_000)
        await sleep(300)
        killPid(child.pid)
        return { note: guard ? `guardia: ${guard.outcome} a los ${guard.ms} ms` : 'sin dato' }
      }))
    }
    console.log(JSON.stringify(results, null, 2))
    return
  }
  if (process.argv[4] === 'late') {
    for (let rep = 1; rep <= reps; rep++) {
      // L: cifrar recien a los 12 s del primer arranque y matar a los 300 ms.
      results.push(await scenario(`L-cifrar-tarde-${rep}`, async profile => {
        const child = launch(profile, 'encrypt-late')
        await waitFor(profile, e => e.event === 'ENCRYPTED', 40_000)
        await sleep(300)
        killPid(child.pid)
        return {}
      }))
    }
    console.log(JSON.stringify(results, null, 2))
    return
  }
  for (let rep = 1; rep <= reps; rep++) {
    // P: sin cifrar nada, ¿cuando aparece la clave en Local State?
    results.push(await scenario(`P-sondeo-${rep}`, async profile => {
      const child = launch(profile, 'probe')
      const hit = await waitFor(profile, e => e.event === 'KEY_ON_DISK' || e.event === 'KEY_NOT_ON_DISK', 35_000)
      killPid(child.pid)
      return { note: hit ? `${hit.event} ${hit.afterWatchMs ?? ''}` : 'sin dato' }
    }))
    // S0: cifrar y matar a los 300 ms (el caso del hallazgo).
    results.push(await scenario(`S0-matar-enseguida-${rep}`, async profile => {
      const child = launch(profile, 'encrypt')
      await waitFor(profile, e => e.event === 'ENCRYPTED', 30_000)
      await sleep(300)
      killPid(child.pid)
      return {}
    }))
    // A: cifrar, forzar la escritura del almacenamiento de la sesion, y matar a los 300 ms.
    results.push(await scenario(`A-flush-sesion-${rep}`, async profile => {
      const child = launch(profile, 'encrypt-flush')
      await waitFor(profile, e => e.event === 'FLUSHED', 30_000)
      await sleep(300)
      killPid(child.pid)
      return {}
    }))
    // B: cifrar, reinicio ordenado (relaunch + quit), y matar de golpe la instancia nueva enseguida.
    results.push(await scenario(`B-reinicio-ordenado-${rep}`, async profile => {
      launch(profile, 'encrypt-relaunch')
      const relaunched = await waitFor(profile, e => e.event === 'RELAUNCHED', 30_000)
      await sleep(300)
      if (relaunched) killPid(relaunched.pid)
      return { note: relaunched ? `relanzada: ${relaunched.result}` : 'no relanzo' }
    }))
    // T: cifrar, esperar a que la clave aparezca sola en disco, y recien ahi matar.
    results.push(await scenario(`T-esperar-escritura-${rep}`, async profile => {
      const child = launch(profile, 'encrypt')
      const hit = await waitFor(profile, e => e.event === 'KEY_ON_DISK' || e.event === 'KEY_NOT_ON_DISK', 35_000)
      await sleep(300)
      killPid(child.pid)
      return { note: hit ? `${hit.event} ${hit.afterWatchMs ?? (hit.already ? 'ya estaba' : '')}` : 'sin dato' }
    }))
  }
  console.log(JSON.stringify(results, null, 2))
}
main()
  .catch(error => { console.error(error); process.exitCode = 1 })
  .finally(() => fs.rmSync(ROOT, { recursive: true, force: true })) // los perfiles temporales no quedan
