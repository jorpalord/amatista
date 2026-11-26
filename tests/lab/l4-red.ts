// Banco de pruebas, L4: aceptacion de la red simulada contra la VM REAL (docs/_experiments/banco-de-pruebas/L4.md).
// Lo corre scripts/lab/probar-l4.ps1 con Electron (safeStorage real) y AMATISTA_STORAGE_ROOT aislado en D:.
// La aprobacion dura (confirmExecution con la red) tiene su prueba en lab.test.ts: aca se llama al ciclo como lo hace
// main DESPUES de la aprobacion. Muestra propia (la compila el script): red.exe resuelve un dominio y hace un GET.
import { app } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { importSample } from '../../src/main/lab-quarantine'
import { labStatus, readLabReport, listLabReports, runLabCycle } from '../../src/main/lab-vm'

app.setPath('userData', path.join(process.env.AMATISTA_STORAGE_ROOT!, 'electron-userdata'))

const results: Array<{ nombre: string; ok: boolean; detalle?: string }> = []
function check(nombre: string, ok: boolean, detalle?: string): void {
  results.push({ nombre, ok, ...(detalle ? { detalle } : {}) })
  console.log(`${ok ? 'OK   ' : 'FALLA'} ${nombre}${detalle ? ` -- ${detalle}` : ''}`)
}

async function main(): Promise<void> {
  const sample = process.env.AMATISTA_LAB_SAMPLES!
  const status = await labStatus()
  check('la VM existe, con su snapshot limpio', status.vmExists && status.cleanSnapshot, `estado=${status.vmState}`)
  const s = await importSample(sample)

  // 1. Sin red: la misma muestra no llega a ningun lado (no hay placa).
  const offline = await runLabCycle(s.sha256, { execute: { seconds: 30 } })
  check('sin red simulada: corre desde "limpio" (sin placa), sin resumen de red ni FakeNet', offline.status === 'ok' && offline.restored && !offline.red && !offline.report?.dinamico?.simulada,
    `${offline.status}${offline.error ? `: ${offline.error}` : ''}`)

  // 2. Con red simulada.
  const run = await runLabCycle(s.sha256, { execute: { seconds: 45, simulatedNet: true } })
  const d = run.report?.dinamico
  const sim = d?.simulada
  const fn = d?.herramientas.find(t => t.nombre === 'fakenet')
  check('con red simulada: ciclo ok, la muestra se ejecuto y la VM volvio a "limpio"', run.status === 'ok' && run.restored && d?.ejecutado === true,
    `${run.status}${run.error ? `: ${run.error}` : ''} en ${Math.round(run.durationMs / 1000)} s; error: ${d?.error}`)
  check('FakeNet-NG arranco y se leyo su registro', Boolean(sim?.ok && fn?.ok), `${fn?.version}; ${fn?.error ?? ''}; ${sim?.error ?? ''}`)
  check('FakeNet contesto la consulta DNS de la muestra', Boolean(sim?.dns.some(q => /descargas\.ejemplo\.invalid/i.test(q))), sim?.dns.slice(0, 8).join(', ') || '(ninguna)')
  check('FakeNet recibio el GET de la muestra, con su ruta y su Host', Boolean(sim?.http.some(h => h.metodo === 'GET' && h.ruta === '/actualizar.bin' && /descargas\.ejemplo\.invalid/i.test(h.host))),
    JSON.stringify(sim?.http.slice(0, 4)))
  // HTTP por proceso (resumen NBI de FakeNet): el GET dice que es de red.exe y no quedan los de Windows (OCSP, CRL,
  // connecttest, Edge...), ni siquiera como "sin proceso" (FakeNet se paro bien y dejo su resumen).
  check('el GET de la muestra dice su proceso (red.exe)', Boolean(sim?.http.some(h => h.ruta === '/actualizar.bin' && /^red\.exe \(\d+\)$/.test(h.proceso ?? ''))),
    JSON.stringify(sim?.http.filter(h => h.ruta === '/actualizar.bin')))
  check('HTTP solo del arbol de la muestra: ningun pedido de Windows ni sin proceso', Boolean(sim && sim.http.length > 0 && sim.http.every(h => /^red\.exe \(\d+\)$/.test(h.proceso ?? ''))),
    `${sim?.http.length ?? 0} pedidos: ${JSON.stringify(sim?.http.filter(h => !/^red\.exe /.test(h.proceso ?? '')).slice(0, 4))}`)
  check('la muestra recibio la respuesta falsa (lo dice ella: archivo creado con el codigo HTTP)', Boolean(d?.archivos.creados.some(f => /amatista-l4-respuesta\.txt$/i.test(f))), d?.archivos.creados.filter(f => /amatista/i.test(f)).join(', '))
  check('la PC grabo la placa y NADA salio de la red simulada', Boolean(run.red && !run.red.ilegible && run.red.fuera === 0 && run.red.total > 0), JSON.stringify(run.red))
  const saved = listLabReports(s.sha256)[0]
  const record = saved ? readLabReport(saved.id) : null
  check('el informe guardado trae el resumen de red (revalidado al leerlo)', Boolean(record?.red && record.red.fuera === 0), JSON.stringify(record?.red))

  const end = await labStatus()
  check('al final la VM esta en su snapshot limpio (sin placa)', end.vmState === 'saved' && end.cleanSnapshot, `estado=${end.vmState}`)
  fs.writeFileSync(process.env.AMATISTA_LAB_RESULT!, JSON.stringify({ results, red: run.red, simulada: sim }, null, 2))
}

app.whenReady()
  .then(main)
  .catch(error => check('la prueba termino sin errores', false, error instanceof Error ? error.message : String(error)))
  .finally(() => {
    const failed = results.filter(r => !r.ok).length
    console.log(`${results.length - failed}/${results.length} OK`)
    app.exit(failed ? 1 : 0)
  })
