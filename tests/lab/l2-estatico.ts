// Banco de pruebas, L2: aceptacion del analisis estatico contra la VM REAL (docs/_experiments/banco-de-pruebas/L2.md).
// Lo corre scripts/lab/probar-l2.ps1 con Electron (safeStorage real) y AMATISTA_STORAGE_ROOT aislado en D:.
// Cuatro muestras con resultado conocido (las arma el script): notepad.exe de Windows, un .exe .NET propio con cadenas
// sembradas, el MSI real de 7-Zip y un .zip propio con dos archivos.
// Escribe el resultado en $AMATISTA_LAB_RESULT (JSON) y sale con codigo 0 solo si todo da bien.
import { app } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { importSample } from '../../src/main/lab-quarantine'
import { labStatus, runLabCycle } from '../../src/main/lab-vm'
import { MAX_REPORT_BYTES, type LabCycleResult } from '../../src/shared/lab'

app.setPath('userData', path.join(process.env.AMATISTA_STORAGE_ROOT!, 'electron-userdata'))

const results: Array<{ nombre: string; ok: boolean; detalle?: string }> = []
function check(nombre: string, ok: boolean, detalle?: string): void {
  results.push({ nombre, ok, ...(detalle ? { detalle } : {}) })
  console.log(`${ok ? 'OK   ' : 'FALLA'} ${nombre}${detalle ? ` -- ${detalle}` : ''}`)
}

async function analyze(file: string): Promise<LabCycleResult> {
  const sample = await importSample(file)
  const result = await runLabCycle(sample.sha256)
  const tools = result.report?.estatico?.herramientas.map(t => `${t.nombre}:${t.ok ? 'ok' : `NO (${t.error})`} ${Math.round(t.ms / 1000)}s`).join(', ')
  check(`${path.basename(file)}: ciclo ok, informe valido, VM de vuelta en limpio`, result.status === 'ok' && result.restored && result.report?.muestra.verificada === true,
    `${result.status}${result.error ? `: ${result.error}` : ''} en ${Math.round(result.durationMs / 1000)} s; ${tools ?? ''}`)
  const size = Buffer.byteLength(JSON.stringify(result.report ?? {}))
  check(`${path.basename(file)}: el informe entra en el tope`, size < MAX_REPORT_BYTES, `${size} bytes`)
  return result
}

async function main(): Promise<void> {
  const [notepad, dotnet, msi, zip, signed] = process.env.AMATISTA_LAB_SAMPLES!.split(';')
  const status = await labStatus()
  check('la VM existe, con su snapshot limpio', status.vmExists && status.cleanSnapshot, `estado=${status.vmState}`)
  const summary: Record<string, unknown> = {}

  const n = await analyze(notepad)
  const ns = n.report?.estatico
  summary.notepad = ns
  check('notepad: DIE dice PE64', ns?.tipo?.formato === 'PE64', JSON.stringify(ns?.tipo))
  // notepad.exe de Windows 11 esta firmado POR CATALOGO: el catalogo es el de la PC (otra build), y en la VM la firma no
  // se puede verificar. Sigcheck lee igual los datos de version.
  check('notepad: Sigcheck lee la version (Microsoft); la firma por catalogo de otra build no se verifica', /microsoft/i.test(ns?.firma?.empresa ?? '') && /notepad/i.test(ns?.firma?.nombreOriginal ?? '') && Boolean(ns?.firma?.estado), JSON.stringify(ns?.firma))
  check('notepad: sin el ruido medido en las destacadas (versiones de manifiesto, espacios de nombres XML)', !(ns?.cadenas?.destacadas ?? []).some(d => (d.tipo === 'ip' && /version/i.test(d.texto)) || (d.tipo === 'url' && /schemas\.microsoft\.com/i.test(d.texto) && !/https?:\/\/(?!schemas\.microsoft\.com)/i.test(d.texto))),
    ns?.cadenas?.destacadas.slice(0, 5).map(x => x.tipo + '=' + x.texto.slice(0, 60)).join(' | '))
  check('notepad: el PE (x64, GUI, con .text ejecutable e importaciones)', ns?.pe?.maquina === 'x64' && Boolean(ns?.pe?.secciones.some(s => s.nombre === '.text' && s.ejecutable)) && (ns?.pe?.importaciones.length ?? 0) > 3,
    `${ns?.pe?.maquina} ${ns?.pe?.subsistema}, ${ns?.pe?.secciones.length} secciones, ${ns?.pe?.importaciones.length} DLL`)
  check('notepad: capa encontro capacidades', (ns?.capacidades?.length ?? 0) > 0, ns?.capacidades?.slice(0, 4).map(c => c.nombre).join(' | '))
  check('notepad: FLOSS conto cadenas', (ns?.cadenas?.total ?? 0) > 100, `${ns?.cadenas?.total} cadenas; destacadas: ${ns?.cadenas?.destacadas.slice(0, 3).map(d => d.tipo + '=' + d.texto).join(' | ')}`)
  check('notepad: sin "contenido" (es un PE comun, no un instalador)', ns?.contenido === null)

  const d = await analyze(dotnet)
  const ds = d.report?.estatico
  summary.dotnet = ds
  check('.NET propio: dotnet=true y sin firma', ds?.pe?.dotnet === true && /unsigned/i.test(ds?.firma?.estado ?? ''), `${ds?.pe?.dotnet} / ${ds?.firma?.estado}`)
  const kinds = new Set(ds?.cadenas?.destacadas.map(x => x.tipo) ?? [])
  check('.NET propio: FLOSS y las reglas encuentran la URL, la IP, la clave Run, el comando y la ruta sembrados', ['url', 'ip', 'registro', 'comando', 'ruta'].every(k => kinds.has(k as never)),
    ds?.cadenas?.destacadas.map(x => x.tipo + '=' + x.texto).join(' | '))

  const m = await analyze(msi)
  const ms = m.report?.estatico
  summary.msi = ms
  check('MSI de 7-Zip: lessmsi lista el contenido, con 7z.exe adentro', Boolean(ms?.contenido?.some(c => /^7z\.exe$/i.test(c.ruta) && c.tamano > 0)), `${ms?.contenido?.length} archivos: ${ms?.contenido?.slice(0, 5).map(c => c.ruta).join(', ')}`)
  check('MSI de 7-Zip: no es un PE (sin capa ni FLOSS)', ms?.pe === null && ms?.capacidades === null && ms?.cadenas === null, ms?.tipo?.formato)

  const z = await analyze(zip)
  const zs = z.report?.estatico
  summary.zip = zs
  check('.zip propio: 7-Zip lista los dos archivos con su tamano', Boolean(zs?.contenido?.some(c => c.ruta === 'leeme.txt' && c.tamano === 26) && zs?.contenido?.some(c => /datos\.csv$/.test(c.ruta))), JSON.stringify(zs?.contenido))

  const g = await analyze(signed)
  const gs = g.report?.estatico
  summary.firmado = gs
  check('sigcheck64.exe (firma incrustada de Microsoft): Sigcheck la verifica dentro de la VM', /^signed$/i.test(gs?.firma?.estado ?? '') && /microsoft/i.test(gs?.firma?.editor ?? ''), JSON.stringify(gs?.firma))

  const end = await labStatus()
  check('al final: la VM guardada y en su snapshot limpio', end.vmState === 'saved' && end.cleanSnapshot, `estado=${end.vmState}`)
  fs.writeFileSync(process.env.AMATISTA_LAB_RESULT!, JSON.stringify({ results, informes: summary }, null, 2))
  const failed = results.filter(r => !r.ok).length
  console.log(`${results.length - failed}/${results.length} OK`)
  app.exit(failed ? 1 : 0)
}

app.whenReady().then(main).catch(error => {
  console.log(`ERROR ${error instanceof Error ? error.stack : String(error)}`)
  app.exit(2)
})
