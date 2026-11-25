// Banco de pruebas, L1: aceptacion contra la VM REAL (docs/_experiments/banco-de-pruebas/L1.md).
// Lo corre scripts/lab/probar-l1.ps1 con Electron (safeStorage real) y AMATISTA_STORAGE_ROOT aislado en D:.
//
//  1. Importa una muestra de prueba propia (un .exe que no hace nada, con un marcador de texto).
//  2. Ciclo completo: informe valido, la muestra llego entera (SHA-256), la VM vuelve al snapshot limpio.
//  3. Mientras corre, un segundo ciclo devuelve "busy".
//  4. La muestra en claro (el marcador) no aparece en ningun archivo de la cuarentena, de los temporales del
//     laboratorio, de los informes ni de los registros.
//  5. Con un tope de tiempo corto, el ciclo se corta, la VM se apaga y vuelve al snapshot limpio.
// Escribe el resultado en $AMATISTA_LAB_RESULT (JSON) y sale con codigo 0 solo si todo da bien.
import { app } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { importSample, quarantineDir } from '../../src/main/lab-quarantine'
import { LAB_CONFIG, labStatus, runLabCycle } from '../../src/main/lab-vm'

// Los datos de Electron (y la clave de safeStorage) tambien en la carpeta aislada, en D:.
app.setPath('userData', path.join(process.env.AMATISTA_STORAGE_ROOT!, 'electron-userdata'))

const results: Array<{ nombre: string; ok: boolean; detalle?: string }> = []
function check(nombre: string, ok: boolean, detalle?: string): void {
  results.push({ nombre, ok, ...(detalle ? { detalle } : {}) })
  console.log(`${ok ? 'OK   ' : 'FALLA'} ${nombre}${detalle ? ` -- ${detalle}` : ''}`)
}

function filesWith(dir: string, needle: Buffer): string[] {
  if (!fs.existsSync(dir)) return []
  const hits: string[] = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile()) continue
    const file = path.join((entry as unknown as { parentPath?: string; path: string }).parentPath ?? (entry as unknown as { path: string }).path, entry.name)
    try {
      if (fs.statSync(file).size < 2_000_000_000 && fs.readFileSync(file).includes(needle)) hits.push(file)
    } catch {
      // en uso (el disco de la VM, por ejemplo): no se lee
    }
  }
  return hits
}

async function main(): Promise<void> {
  const sampleFile = process.env.AMATISTA_LAB_SAMPLE!
  const marker = Buffer.from(process.env.AMATISTA_LAB_MARKER!, 'utf16le')
  const before = await labStatus()
  check('la VM del laboratorio existe, con su snapshot limpio', before.vmExists && before.cleanSnapshot, `estado=${before.vmState}`)

  const sample = await importSample(sampleFile)
  check('la muestra entra a la cuarentena (cifrada)', fs.existsSync(path.join(quarantineDir(), `${sample.sha256}.amlab`)), `${sample.name}, ${sample.size} bytes, ${sample.sha256.slice(0, 12)}...`)

  const cycle = runLabCycle(sample.sha256)
  await new Promise(resolve => setTimeout(resolve, 2000))
  const second = await runLabCycle(sample.sha256)
  check('un segundo ciclo mientras corre el primero: "busy"', second.status === 'busy', second.status)
  const result = await cycle
  check('ciclo completo: informe valido', result.status === 'ok', `${result.status}${result.error ? `: ${result.error}` : ''} en ${Math.round(result.durationMs / 1000)} s`)
  check('la muestra llego entera a la VM (SHA-256 verificado adentro)', result.report?.muestra.verificada === true && result.report?.muestra.sha256 === sample.sha256 && result.report?.muestra.tamano === sample.size,
    JSON.stringify(result.report?.muestra))
  check('el informe dice que no se ejecuto nada (L1) y de que Windows viene', Boolean(result.report?.notas.some(nota => /no se ejecuto/.test(nota)) && /10\.0\.26300/.test(result.report?.entorno.windows ?? '')), result.report?.entorno.windows)
  check('al terminar, la VM esta en su snapshot limpio', result.restored)
  const after = await labStatus()
  check('estado al final: guardada y en el snapshot limpio', after.vmState === 'saved' && after.cleanSnapshot && !after.busy, `estado=${after.vmState}`)

  const places = [quarantineDir(), path.join(process.env.AMATISTA_STORAGE_ROOT!, 'lab', 'informes'), path.join(LAB_CONFIG.root, 'tmp'), path.join(LAB_CONFIG.root, 'logs')]
  const plain = places.flatMap(dir => filesWith(dir, marker))
  check('la muestra en claro no esta en ninguna carpeta del laboratorio en la PC', plain.length === 0, plain.join(', ') || places.join(' | '))
  const leftovers = fs.existsSync(path.join(LAB_CONFIG.root, 'tmp')) ? fs.readdirSync(path.join(LAB_CONFIG.root, 'tmp')) : []
  check('sin temporales del ciclo (ni la orden con las claves, ni el archivo de la clave de la VM)', leftovers.length === 0, leftovers.join(', '))

  const short = await runLabCycle(sample.sha256, { timeoutMs: 10_000 })
  check('con un tope de 10 s, el ciclo se corta ("timeout")', short.status === 'timeout', `${short.status}: ${short.error ?? ''}`)
  check('...y la VM se apaga y vuelve al snapshot limpio', short.restored)
  const end = await labStatus()
  check('estado final: guardada y en el snapshot limpio', end.vmState === 'saved' && end.cleanSnapshot, `estado=${end.vmState}`)

  fs.writeFileSync(process.env.AMATISTA_LAB_RESULT!, JSON.stringify({ results, ciclo: { durationMs: result.durationMs, report: result.report }, corte: { durationMs: short.durationMs } }, null, 2))
  const failed = results.filter(r => !r.ok).length
  console.log(`${results.length - failed}/${results.length} OK`)
  app.exit(failed ? 1 : 0)
}

app.whenReady().then(main).catch(error => {
  console.log(`ERROR ${error instanceof Error ? error.stack : String(error)}`)
  app.exit(2)
})
