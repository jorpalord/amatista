// Banco de pruebas, L3: aceptacion del analisis dinamico contra la VM REAL (docs/_experiments/banco-de-pruebas/L3.md).
// Lo corre scripts/lab/probar-l3.ps1 con Electron (safeStorage real) y AMATISTA_STORAGE_ROOT aislado en D:.
// La aprobacion dura (ipc-lab.ts) no se prueba aca: esta prueba llama al ciclo directamente con `execute`, como lo
// hace main DESPUES de la aprobacion (confirmExecution tiene su prueba en lab.test.ts).
// Muestras propias (las compila el script): actua.exe deja rastros conocidos y termina; dormilon.exe duerme.
import { app } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { importSample } from '../../src/main/lab-quarantine'
import { labStatus, runLabCycle } from '../../src/main/lab-vm'
import { MAX_REPORT_BYTES } from '../../src/shared/lab'

app.setPath('userData', path.join(process.env.AMATISTA_STORAGE_ROOT!, 'electron-userdata'))

const results: Array<{ nombre: string; ok: boolean; detalle?: string }> = []
function check(nombre: string, ok: boolean, detalle?: string): void {
  results.push({ nombre, ok, ...(detalle ? { detalle } : {}) })
  console.log(`${ok ? 'OK   ' : 'FALLA'} ${nombre}${detalle ? ` -- ${detalle}` : ''}`)
}

async function main(): Promise<void> {
  const [actua, dormilon] = process.env.AMATISTA_LAB_SAMPLES!.split(';')
  const status = await labStatus()
  check('la VM existe, con su snapshot limpio', status.vmExists && status.cleanSnapshot, `estado=${status.vmState}`)
  const summary: Record<string, unknown> = {}

  // 1. Sin `execute`: solo estatico, la muestra NO se ejecuta.
  const a = await importSample(actua)
  const quiet = await runLabCycle(a.sha256)
  check('sin pedir ejecutar: el informe no trae "dinamico" (no se ejecuto)', quiet.status === 'ok' && quiet.report?.dinamico === null, `${quiet.status} en ${Math.round(quiet.durationMs / 1000)} s`)

  // 2. actua.exe ejecutada 45 s.
  const run = await runLabCycle(a.sha256, { execute: { seconds: 45 } })
  const d = run.report?.dinamico
  summary.actua = d
  const tools = d?.herramientas.map(t => `${t.nombre}:${t.ok ? 'ok' : `NO (${t.error})`} ${Math.round(t.ms / 1000)}s`).join(', ')
  check('actua.exe: ciclo ok, se ejecuto como usuario estandar, VM de vuelta en limpio', run.status === 'ok' && run.restored && d?.ejecutado === true && d.comoUsuario === 'estandar',
    `${run.status}${run.error ? `: ${run.error}` : ''} en ${Math.round(run.durationMs / 1000)} s; ${d?.comoUsuario}, ${d?.segundos} s, termino solo: ${d?.terminoSolo}; ${tools}; error: ${d?.error}`)
  check('actua.exe: el informe entra en el tope', Buffer.byteLength(JSON.stringify(run.report ?? {})) < MAX_REPORT_BYTES)
  check('actua.exe: termino sola antes del tope', d?.terminoSolo === true)
  check('actua.exe: Sysmon ve los procesos hijos (cmd.exe y schtasks.exe)', Boolean(d?.procesos.some(p => /\\cmd\.exe$/i.test(p.imagen)) && d?.procesos.some(p => /\\schtasks\.exe$/i.test(p.imagen))),
    d?.procesos.map(p => path.win32.basename(p.imagen)).join(', '))
  check('actua.exe: los archivos creados (TEMP y Public) y el borrado', Boolean(d?.archivos.creados.some(f => /amatista-l3-public\.txt$/i.test(f)) && d?.archivos.creados.some(f => /amatista-l3-temp\.txt$/i.test(f)) && d?.archivos.borrados.some(f => /amatista-l3-temp\.txt$/i.test(f))),
    `creados: ${d?.archivos.creados.filter(f => /amatista/i.test(f)).join(', ')}; borrados: ${d?.archivos.borrados.filter(f => /amatista/i.test(f)).join(', ')}`)
  check('actua.exe: el valor en la clave Run (registro)', Boolean(d?.registro.some(r => /CurrentVersion\\Run\\AmatistaPruebaL3$/i.test(r.clave))), d?.registro.filter(r => /Run/i.test(r.clave)).map(r => r.clave).slice(0, 3).join(' | '))
  check('actua.exe: persistencia detectada comparando antes y despues (Run y la tarea)', Boolean(d?.persistencia.some(p => p.tipo === 'run' && /AmatistaPruebaL3/.test(p.detalle)) && d?.persistencia.some(p => p.tipo === 'tarea' && /AmatistaPruebaL3/.test(p.detalle))),
    d?.persistencia.map(p => `${p.tipo}: ${p.detalle}`).join(' | '))
  check('actua.exe: la consulta DNS a ejemplo.invalid', Boolean(d?.dns.some(q => /ejemplo\.invalid/i.test(q))), d?.dns.join(', ') || '(ninguna)')
  check('actua.exe: Process Monitor conto operaciones del arbol', (d?.procmon?.total ?? 0) > 0, JSON.stringify(d?.procmon))
  check('actua.exe: capturas de pantalla tomadas desde la PC (PNG validos)', (run.capturas?.length ?? 0) > 0 && (run.capturas ?? []).every(f => fs.existsSync(f)), `${run.capturas?.length ?? 0} capturas`)

  // 3. dormilon.exe: el tope la corta.
  const s = await importSample(dormilon)
  const cut = await runLabCycle(s.sha256, { execute: { seconds: 20 } })
  const ds = cut.report?.dinamico
  summary.dormilon = ds
  check('dormilon.exe: el tope de 20 s la corta (no termino sola) y la VM vuelve a limpio', cut.status === 'ok' && cut.restored && ds?.ejecutado === true && ds.terminoSolo === false && ds.segundos >= 20 && ds.segundos <= 40,
    `${cut.status}${cut.error ? `: ${cut.error}` : ''}; ${ds?.segundos} s, termino solo: ${ds?.terminoSolo}`)

  const end = await labStatus()
  check('al final: la VM guardada y en su snapshot limpio', end.vmState === 'saved' && end.cleanSnapshot, `estado=${end.vmState}`)
  fs.writeFileSync(process.env.AMATISTA_LAB_RESULT!, JSON.stringify({ results, informes: summary, capturas: run.capturas }, null, 2))
  const failed = results.filter(r => !r.ok).length
  console.log(`${results.length - failed}/${results.length} OK`)
  app.exit(failed ? 1 : 0)
}

app.whenReady().then(main).catch(error => {
  console.log(`ERROR ${error instanceof Error ? error.stack : String(error)}`)
  app.exit(2)
})
