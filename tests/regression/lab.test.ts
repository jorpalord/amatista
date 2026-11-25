// Banco de pruebas, L1 (docs/_experiments/banco-de-pruebas/L1.md).
//  - El informe que sale de la VM: lista blanca de campos, topes, la muestra correcta, BOM de PowerShell.
//  - La cuarentena: se guarda solo cifrada (el contenido en claro no aparece en ningun archivo), el HMAC detecta una
//    alteracion, la misma muestra no se duplica, sin cifrado del sistema no se importa nada.
//  - El agente de la VM: su descifrado (PowerShell 5.1 / .NET Framework) abre lo que cifra main, y rechaza un archivo
//    alterado. Se corre el agente REAL con rutas de prueba (no ejecuta la muestra; solo la descifra y la hashea).
// AMATISTA_STORAGE_ROOT llega ya seteado, real y aislado, por _support/run.cjs.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import {
  MAX_REPORT_BYTES,
  parseLabReportBytes,
  sanitizeSampleName,
  validateLabReport
} from '../../src/shared/lab'
import {
  AMLAB_MAGIC,
  decryptSampleBuffer,
  importSample,
  listSamples,
  removeSample,
  sampleKeys,
  samplePath,
  type KeyProtector
} from '../../src/main/lab-quarantine'
import { LAB_AGENT_PS1 } from '../../src/main/lab-agent'

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'amatista-lab-'))
after(() => fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }))

/** Protector de prueba: "sella" con XOR y una marca (las pruebas no tienen DPAPI). */
const fakeProtector: KeyProtector = {
  available: () => true,
  protect: plain => Buffer.concat([Buffer.from('SELLO'), Buffer.from(plain.map(b => b ^ 0x5a))]),
  unprotect: sealed => Buffer.from(sealed.subarray(5).map(b => b ^ 0x5a))
}

const SHA = 'a'.repeat(64)
function goodReport(): Record<string, unknown> {
  return {
    version: 1,
    muestra: { sha256: SHA, nombre: 'setup.exe', tamano: 1234, verificada: true },
    entorno: { windows: 'Microsoft Windows NT 10.0.26300.0', inicio: '2026-11-25T10:00:00.0000000-06:00', fin: '2026-11-25T10:00:05.1234567-06:00' },
    estatico: null,
    dinamico: null,
    notas: ['L1: ciclo vacio']
  }
}

test('informe de la VM: el esquema y nada mas (campos extra fuera, textos con tope y sin controles)', () => {
  const raw = { ...goodReport(), extra: 'no deberia pasar', muestra: { ...(goodReport().muestra as object), ruta: 'C:\\x' } }
  const parsed = validateLabReport(raw, SHA)
  assert.ok(parsed.ok)
  assert.deepEqual(Object.keys(parsed.report).sort(), ['dinamico', 'entorno', 'estatico', 'muestra', 'notas', 'version'])
  assert.deepEqual(Object.keys(parsed.report.muestra).sort(), ['nombre', 'sha256', 'tamano', 'verificada'])
  const long = validateLabReport({ ...goodReport(), notas: ['\u0007' + 'x'.repeat(5000), ...Array(80).fill('n')] }, SHA)
  assert.ok(long.ok)
  assert.equal(long.report.notas.length, 50, 'tope de la lista')
  assert.equal(long.report.notas[0].length, 500, 'tope del texto')
  assert.ok(!long.report.notas[0].includes('\u0007'), 'sin caracteres de control')
  const nombre = validateLabReport({ ...goodReport(), muestra: { ...(goodReport().muestra as object), nombre: '..\\..\\Windows\\evil.exe' } }, SHA)
  assert.ok(nombre.ok)
  assert.equal(nombre.report.muestra.nombre, 'evil.exe', 'el nombre nunca es una ruta')
})

test('informe de la VM: se rechaza si no es de la muestra que se mando, si falta algo o si trae datos de otra etapa', () => {
  assert.equal(validateLabReport(goodReport(), 'b'.repeat(64)).ok, false, 'otra muestra')
  for (const [campo, valor] of [['version', 2], ['estatico', { pe: 1 }], ['dinamico', { x: 1 }], ['notas', 'texto']] as const) {
    assert.equal(validateLabReport({ ...goodReport(), [campo]: valor }, SHA).ok, false, campo)
  }
  assert.equal(validateLabReport({ ...goodReport(), muestra: { ...(goodReport().muestra as object), verificada: 'si' } }, SHA).ok, false)
  assert.equal(validateLabReport({ ...goodReport(), muestra: { ...(goodReport().muestra as object), tamano: -1 } }, SHA).ok, false)
  assert.equal(validateLabReport({ ...goodReport(), entorno: { windows: 'x', inicio: 'ayer', fin: 'hoy' } }, SHA).ok, false)
  assert.equal(validateLabReport(null, SHA).ok, false)
  assert.equal(validateLabReport([goodReport()], SHA).ok, false)
})

test('informe crudo: acepta el BOM de PowerShell; rechaza lo que pasa del tope, lo que no es JSON y lo que no es UTF-8', () => {
  const json = Buffer.from(JSON.stringify(goodReport()), 'utf8')
  assert.ok(parseLabReportBytes(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), json]), SHA).ok)
  assert.ok(parseLabReportBytes(json, SHA).ok)
  const big = parseLabReportBytes(Buffer.concat([json, Buffer.alloc(MAX_REPORT_BYTES, 0x20)]), SHA)
  assert.ok(!big.ok && /supera/.test(big.error), 'un JSON valido que pasa el tope se rechaza por el tope')
  assert.equal(parseLabReportBytes(Buffer.from('no es json'), SHA).ok, false)
  assert.equal(parseLabReportBytes(Buffer.from([0xff, 0xfe, 0x7b, 0x7d]), SHA).ok, false)
})

test('nombre de una muestra: sin carpetas, sin caracteres reservados ni de control, con tope', () => {
  assert.equal(sanitizeSampleName('C:\\Users\\x\\Downloads\\setup.exe'), 'setup.exe')
  assert.equal(sanitizeSampleName('a<b>c:d"e|f?g*h\u0001.exe'), 'a_b_c_d_e_f_g_h_.exe')
  assert.equal(sanitizeSampleName('...'), 'muestra')
  assert.equal(sanitizeSampleName('x'.repeat(300)).length, 120)
})

function makeSample(name: string, marker: string): string {
  const file = path.join(temp, name)
  fs.writeFileSync(file, Buffer.concat([Buffer.from('MZ'), randomBytes(70_000), Buffer.from(marker), randomBytes(5000)]))
  return file
}

/** Busca un texto en todos los archivos de una carpeta (recursivo). */
function containsBytes(dir: string, needle: Buffer): string[] {
  const hits: string[] = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile()) continue
    const file = path.join(entry.parentPath ?? (entry as unknown as { path: string }).path, entry.name)
    if (fs.readFileSync(file).includes(needle)) hits.push(file)
  }
  return hits
}

test('cuarentena: la muestra se guarda SOLO cifrada (AMLAB1) y vuelve igual; la misma muestra no se duplica', async () => {
  const dir = path.join(temp, 'q1')
  const marker = `AMATISTA-PRUEBA-${randomBytes(8).toString('hex')}`
  const source = makeSample('instalador de prueba.exe', marker)
  const expectedSha = createHash('sha256').update(fs.readFileSync(source)).digest('hex')
  const sample = await importSample(source, { dir, protector: fakeProtector })
  assert.equal(sample.sha256, expectedSha)
  assert.equal(sample.name, 'instalador de prueba.exe')
  assert.equal(sample.size, fs.statSync(source).size)
  const stored = fs.readFileSync(samplePath(sample.sha256, dir))
  assert.ok(stored.subarray(0, 6).equals(AMLAB_MAGIC))
  assert.deepEqual(containsBytes(dir, Buffer.from(marker)), [], 'el contenido en claro no aparece en ningun archivo de la cuarentena')
  assert.deepEqual(containsBytes(dir, Buffer.from('MZ' )).filter(f => fs.readFileSync(f).subarray(0, 2).toString() === 'MZ'), [], 'ningun ejecutable en claro')
  const index = fs.readFileSync(path.join(dir, 'muestras.json'), 'utf8')
  const keys = sampleKeys(sample.sha256, { dir, protector: fakeProtector })
  assert.ok(!index.includes(keys.enc.toString('base64')) && !index.includes(keys.enc.toString('hex')), 'las claves no estan en claro en el indice')
  assert.ok(decryptSampleBuffer(stored, keys).equals(fs.readFileSync(source)), 'descifrada es identica')
  const again = await importSample(source, { dir, protector: fakeProtector })
  assert.equal(again.sha256, sample.sha256)
  assert.equal(again.importedAt, sample.importedAt, 'la misma entrada, no una nueva')
  assert.ok(fs.readFileSync(samplePath(sample.sha256, dir)).equals(stored), 'no se vuelve a cifrar')
  assert.equal(listSamples({ dir }).length, 1, 'no se duplica')
  assert.equal(fs.readdirSync(dir).filter(f => f.includes('.tmp-')).length, 0, 'sin temporales')
  removeSample(sample.sha256, { dir })
  assert.equal(listSamples({ dir }).length, 0)
  assert.equal(fs.existsSync(samplePath(sample.sha256, dir)), false)
})

test('cuarentena: un byte cambiado se detecta (HMAC); otra clave no abre; sin cifrado del sistema no se importa', async () => {
  const dir = path.join(temp, 'q2')
  const sample = await importSample(makeSample('b.exe', 'B'), { dir, protector: fakeProtector })
  const keys = sampleKeys(sample.sha256, { dir, protector: fakeProtector })
  const stored = fs.readFileSync(samplePath(sample.sha256, dir))
  for (const position of [3, 10, 40, stored.length - 40, stored.length - 1]) {
    const tampered = Buffer.from(stored)
    tampered[position] ^= 0x01
    assert.throws(() => decryptSampleBuffer(tampered, keys), /AMLAB1|HMAC/, `byte ${position}`)
  }
  assert.throws(() => decryptSampleBuffer(stored, { enc: keys.enc, mac: randomBytes(32) }), /HMAC/)
  await assert.rejects(importSample(makeSample('c.exe', 'C'), { dir: path.join(temp, 'q3'), protector: { ...fakeProtector, available: () => false } }), /safeStorage/)
  assert.deepEqual(fs.existsSync(path.join(temp, 'q3')) ? fs.readdirSync(path.join(temp, 'q3')) : [], [], 'nada escrito')
})

function runAgent(dir: string): { informe: Record<string, unknown>; muestra: string } {
  // El agente REAL, con sus rutas de la VM cambiadas por carpetas de prueba.
  const inDir = path.join(dir, 'in')
  const outDir = path.join(dir, 'out')
  const script = LAB_AGENT_PS1.replace("'C:\\lab\\in'", `'${inDir}'`).replace("'C:\\lab\\out'", `'${outDir}'`)
  assert.notEqual(script, LAB_AGENT_PS1, 'se reemplazaron las rutas')
  const agent = path.join(dir, 'agente.ps1')
  fs.writeFileSync(agent, script, 'utf8')
  const run = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', agent], { encoding: 'utf8', timeout: 60_000 })
  assert.equal(run.status, 0, run.stderr)
  const informe = JSON.parse(fs.readFileSync(path.join(outDir, 'informe.json'), 'utf8').replace(/^\uFEFF/, '')) as Record<string, unknown>
  return { informe, muestra: path.join(inDir, 'muestra') }
}

test('agente de la VM (PowerShell 5.1): descifra lo que cifra main, verifica el SHA-256 y el informe pasa la validacion; un archivo alterado no se abre', async () => {
  const qdir = path.join(temp, 'q4')
  const source = makeSample('setup demo.exe', 'AGENTE')
  const sample = await importSample(source, { dir: qdir, protector: fakeProtector })
  const keys = sampleKeys(sample.sha256, { dir: qdir, protector: fakeProtector })
  const order = { sha256: sample.sha256, nombre: sample.name, enc: keys.enc.toString('hex'), mac: keys.mac.toString('hex') }

  const ok = path.join(temp, 'agente-ok')
  fs.mkdirSync(path.join(ok, 'in'), { recursive: true })
  fs.writeFileSync(path.join(ok, 'in', 'orden.json'), JSON.stringify(order))
  fs.copyFileSync(samplePath(sample.sha256, qdir), path.join(ok, 'in', 'muestra.amlab'))
  const good = runAgent(ok)
  assert.ok(fs.readFileSync(path.join(good.muestra, 'setup demo.exe')).equals(fs.readFileSync(source)), 'el agente descifra byte a byte')
  assert.equal(fs.existsSync(path.join(ok, 'in', 'orden.json')), false, 'la orden (con las claves) se borra al leerla')
  const parsed = validateLabReport(good.informe, sample.sha256)
  assert.ok(parsed.ok, parsed.ok ? '' : parsed.error)
  assert.equal(parsed.report.muestra.verificada, true)
  assert.equal(parsed.report.muestra.tamano, sample.size)

  const otherSha = path.join(temp, 'agente-otro-sha')
  fs.mkdirSync(path.join(otherSha, 'in'), { recursive: true })
  fs.writeFileSync(path.join(otherSha, 'in', 'orden.json'), JSON.stringify({ ...order, sha256: 'f'.repeat(64) }))
  fs.copyFileSync(samplePath(sample.sha256, qdir), path.join(otherSha, 'in', 'muestra.amlab'))
  const mismatch = runAgent(otherSha)
  assert.equal((mismatch.informe.muestra as { verificada: boolean }).verificada, false, 'el agente compara el SHA-256 de lo que descifro con el de la orden')
  assert.ok((mismatch.informe.notas as string[]).some(nota => /SHA-256/.test(nota)))

  const bad = path.join(temp, 'agente-alterado')
  fs.mkdirSync(path.join(bad, 'in'), { recursive: true })
  fs.writeFileSync(path.join(bad, 'in', 'orden.json'), JSON.stringify(order))
  const tampered = fs.readFileSync(samplePath(sample.sha256, qdir))
  tampered[100] ^= 0xff
  fs.writeFileSync(path.join(bad, 'in', 'muestra.amlab'), tampered)
  const rejected = runAgent(bad)
  const muestra = rejected.informe.muestra as { verificada: boolean }
  assert.equal(muestra.verificada, false)
  assert.ok((rejected.informe.notas as string[]).some(nota => /HMAC/.test(nota)), JSON.stringify(rejected.informe.notas))
  assert.equal(fs.existsSync(rejected.muestra), false, 'un archivo alterado no se descifra')
})
