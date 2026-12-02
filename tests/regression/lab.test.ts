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
import {
  isValidScreenshot,
  LabTimeoutError,
  listLabReports,
  MAX_SCREENSHOT_BYTES,
  probeVerdict,
  readDpapiCredential,
  readLabReport,
  readLabScreenshot,
  agentBudgetSeconds,
  AGENT_REPORT_RESERVE_MS,
  waitForGuest,
  windowsPowerShellEnv,
  type RunResult
} from '../../src/main/lab-vm'
import { confirmExecution, confirmManual } from '../../src/main/ipc-lab'
import { getAppDataSubdir } from '../../src/main/app-paths'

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
  // Las herramientas: una carpeta que no existe (en la PC no se instalan; el agente las marca como ausentes).
  // Un versiones.json con BOM, como el que escribe herramientas-vm.ps1 en la VM, apuntando a ejecutables que no existen.
  const toolsDir = path.join(dir, 'sin-herramientas')
  fs.mkdirSync(toolsDir, { recursive: true })
  const rutas = Object.fromEntries(['capa', 'floss', 'diec', 'lessmsi', '7z', 'sigcheck'].map(k => [k, path.join(toolsDir, `${k}.exe`)]))
  fs.writeFileSync(path.join(toolsDir, 'versiones.json'), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify({ rutas, versiones: { capa: 'capa.exe 10.0.0' } }))]))
  // L3 ejecuta la muestra: eso NUNCA en la PC. Ninguna orden de prueba lo pide, y si alguna lo pidiera, la prueba falla.
  const order = JSON.parse(fs.readFileSync(path.join(inDir, 'orden.json'), 'utf8')) as { ejecutar?: unknown }
  assert.notEqual(order.ejecutar, true, 'una orden de prueba en la PC nunca pide ejecutar la muestra')
  const script = LAB_AGENT_PS1.replace("'C:\\lab\\in'", `'${inDir}'`).replace("'C:\\lab\\out'", `'${outDir}'`)
    .replace("'C:\\lab\\herramientas'", `'${toolsDir}'`).replace("'C:\\lab\\ejecutar'", `'${path.join(dir, 'no-se-ejecuta')}'`)
  assert.ok(!script.includes("'C:\\lab\\"), 'se reemplazaron todas las rutas de la VM')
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

function staticSection(): Record<string, unknown> {
  return {
    herramientas: [{ nombre: 'capa', version: 'capa.exe 10.0.0', ok: true, ms: 91000, error: null }, { nombre: 'floss', version: '', ok: false, ms: 600000, error: 'se paso el tope de 600 s' }],
    tipo: { formato: 'PE64', detecciones: ['Linker: Microsoft Linker (14.38)', 'Compiler: Microsoft Visual C/C++'] },
    firma: { estado: 'Signed', editor: 'Microsoft Windows', empresa: 'Microsoft Corporation', producto: 'Windows', version: '10.0', descripcion: 'Notepad', nombreOriginal: 'NOTEPAD.EXE' },
    pe: {
      maquina: 'x64', subsistema: 'ventanas (GUI)', compilado: '2026-09-12T21:39:00.0000000+00:00', dll: false, dotnet: false,
      secciones: [{ nombre: '.text', tamanoVirtual: 157666, tamanoCrudo: 159744, entropia: 6.48312, ejecutable: true }],
      importaciones: [{ dll: 'KERNEL32.dll', funciones: ['CreateFileW', '#12'] }]
    },
    capacidades: [{ nombre: 'create process on Windows', espacio: 'host-interaction/process/create', attack: ['T1106 Native API (Execution)'] }],
    cadenas: { total: 1234, destacadas: [{ tipo: 'url', texto: 'http://ejemplo.invalid/a' }, { tipo: 'registro', texto: 'Software\\Microsoft\\Windows\\CurrentVersion\\Run' }], decodificadas: ['clave'] },
    contenido: null
  }
}

test('L2, seccion estatico: el esquema y sus topes; lo que falta es null; numeros, fechas y tipos se comprueban', () => {
  const ok = validateLabReport({ ...goodReport(), estatico: staticSection() }, SHA)
  assert.ok(ok.ok, ok.ok ? '' : ok.error)
  const s = ok.report.estatico!
  assert.equal(s.pe!.secciones[0].entropia, 6.483, 'entropia redondeada')
  assert.equal(s.herramientas[1].error, 'se paso el tope de 600 s')
  assert.equal(s.contenido, null)
  const many = staticSection()
  many.capacidades = Array(400).fill({ nombre: 'x'.repeat(900), espacio: 'e', attack: Array(30).fill('T1') })
  ;(many.pe as Record<string, unknown>).importaciones = Array(90).fill({ dll: 'a.dll', funciones: Array(90).fill('f') })
  const capped = validateLabReport({ ...goodReport(), estatico: many }, SHA)
  assert.ok(capped.ok)
  assert.equal(capped.report.estatico!.capacidades!.length, 150)
  assert.equal(capped.report.estatico!.capacidades![0].nombre.length, 200)
  assert.equal(capped.report.estatico!.capacidades![0].attack.length, 10)
  assert.equal(capped.report.estatico!.pe!.importaciones.length, 40)
  assert.equal(capped.report.estatico!.pe!.importaciones[0].funciones.length, 40)
  const bad: Array<[string, (s: Record<string, unknown>) => void]> = [
    ['tipo de cadena desconocido', s => { (s.cadenas as Record<string, unknown>).destacadas = [{ tipo: 'script', texto: 'x' }] }],
    ['entropia fuera de rango', s => { ((s.pe as Record<string, unknown>).secciones as Array<Record<string, unknown>>)[0].entropia = 9 }],
    ['fecha de compilacion invalida', s => { (s.pe as Record<string, unknown>).compilado = 'ayer' }],
    ['ok no booleano', s => { (s.herramientas as Array<Record<string, unknown>>)[0].ok = 'si' }],
    ['tamano negativo', s => { s.contenido = [{ ruta: 'a', tamano: -1 }] }],
    ['capacidades no es lista', s => { s.capacidades = 'muchas' }]
  ]
  for (const [nombre, romper] of bad) {
    const s2 = staticSection()
    romper(s2)
    assert.equal(validateLabReport({ ...goodReport(), estatico: s2 }, SHA).ok, false, nombre)
  }
  assert.equal(validateLabReport({ ...goodReport(), dinamico: { x: 1 } }, SHA).ok, false, 'un dinamico sin sus campos se rechaza')
})

async function agentOnHost(source: string, label: string, extra: Record<string, unknown> = {}): Promise<{ informe: Record<string, unknown>; sha: string; muestra: string }> {
  const qdir = path.join(temp, `q-${label}`)
  const sample = await importSample(source, { dir: qdir, protector: fakeProtector })
  const keys = sampleKeys(sample.sha256, { dir: qdir, protector: fakeProtector })
  const dir = path.join(temp, `agente-${label}`)
  fs.mkdirSync(path.join(dir, 'in'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'in', 'orden.json'), JSON.stringify({ sha256: sample.sha256, nombre: sample.name, enc: keys.enc.toString('hex'), mac: keys.mac.toString('hex'), ...extra }))
  fs.copyFileSync(samplePath(sample.sha256, qdir), path.join(dir, 'in', 'muestra.amlab'))
  const run = runAgent(dir)
  return { informe: run.informe, sha: sample.sha256, muestra: run.muestra }
}

test('L2, agente sin herramientas (en la PC): lee el PE de un binario nativo x64 y de uno .NET; cada herramienta ausente queda marcada', async () => {
  const notepad = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'notepad.exe')
  const native = await agentOnHost(notepad, 'nativo')
  const parsed = validateLabReport(native.informe, native.sha)
  assert.ok(parsed.ok, parsed.ok ? '' : parsed.error)
  const pe = parsed.report.estatico!.pe!
  assert.equal(pe.maquina, 'x64')
  assert.equal(pe.dotnet, false)
  assert.equal(pe.dll, false)
  assert.ok(pe.secciones.some(s => s.nombre === '.text' && s.ejecutable && s.entropia > 4 && s.entropia <= 8), JSON.stringify(pe.secciones))
  assert.ok(pe.importaciones.length > 3 && pe.importaciones.every(i => /\.dll$/i.test(i.dll)), JSON.stringify(pe.importaciones.map(i => i.dll)))
  assert.ok(pe.importaciones.some(i => i.funciones.some(f => /^[A-Za-z_][A-Za-z0-9_]+$/.test(f))), 'nombres de funciones leidos')
  const tools = parsed.report.estatico!.herramientas
  assert.ok(tools.some(t => t.nombre === 'lector PE (agente)' && t.ok))
  assert.ok(tools.filter(t => t.nombre !== 'lector PE (agente)').every(t => !t.ok && /no esta en la VM/.test(t.error ?? '')), JSON.stringify(tools))
  assert.equal(tools.find(t => t.nombre === 'capa')?.version, 'capa.exe 10.0.0', 'versiones.json con BOM se lee')
  assert.ok(!parsed.report.notas.some(n => /error en/.test(n)), JSON.stringify(parsed.report.notas))

  const csc = path.join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe')
  const src = path.join(temp, 'Dotnet.cs')
  fs.writeFileSync(src, 'public static class P { public static int Main() { return 0; } }')
  const exe = path.join(temp, 'dotnet-prueba.exe')
  const built = spawnSync(csc, ['/nologo', '/target:exe', `/out:${exe}`, src], { encoding: 'utf8' })
  assert.equal(built.status, 0, built.stdout)
  const dotnet = await agentOnHost(exe, 'dotnet')
  const parsedNet = validateLabReport(dotnet.informe, dotnet.sha)
  assert.ok(parsedNet.ok, parsedNet.ok ? '' : parsedNet.error)
  assert.equal(parsedNet.report.estatico!.pe!.dotnet, true)
  assert.deepEqual(parsedNet.report.estatico!.pe!.importaciones.map(i => i.dll.toLowerCase()), ['mscoree.dll'])
  assert.deepEqual(parsedNet.report.estatico!.pe!.importaciones[0].funciones, ['_CorExeMain'])
  assert.equal(parsedNet.report.estatico!.pe!.maquina, 'x86', 'AnyCPU se marca como x86 en la cabecera')
})

test('L2, cadenas destacadas (Get-TipoCadena del agente real): cada tipo; sin el ruido medido (versiones de manifiesto, espacios de nombres XML)', () => {
  // La funcion y sus patrones, sacados del texto del agente tal cual.
  const start = LAB_AGENT_PS1.indexOf('$patrones = [ordered]@{')
  const end = LAB_AGENT_PS1.indexOf('if ($verificada -and $destino -and $orden -and $orden.soloDescifrar -eq $true)')
  assert.ok(start > 0 && end > start)
  const cases: Array<[string, string | null]> = [
    ['http://descargas.ejemplo.invalid/actualizar.bin', 'url'],
    ['conectar a 203.0.113.77 por el puerto 443', 'ip'],
    ['Software\\Microsoft\\Windows\\CurrentVersion\\Run', 'registro'],
    ['powershell -NoProfile -WindowStyle Hidden', 'comando'],
    ['C:\\Users\\Public\\ejemplo\\tarea.exe', 'ruta'],
    ['%APPDATA%\\x', 'ruta'],
    ['    version="5.1.0.0"', null],
    ['  <assemblyIdentity version="1.0.0.0" name="MyApplication.app"/>', null],
    ['<windowsSettings xmlns:ws2="http://schemas.microsoft.com/SMI/2016/WindowsSettings">', null],
    ['xmlns="http://www.w3.org/2000/svg" y ademas https://malo.ejemplo.invalid/x', 'url'],
    ['GetProcAddress', null],
    ['texto comun sin nada', null]
  ]
  const dir = path.join(temp, 'tipo-cadena')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'casos.json'), JSON.stringify(cases.map(([texto]) => texto)), 'utf8')
  const script = LAB_AGENT_PS1.slice(start, end) +
    `\n$casos = Get-Content -LiteralPath '${path.join(dir, 'casos.json')}' -Raw -Encoding UTF8 | ConvertFrom-Json\n` +
    "$salida = @(foreach ($c in $casos) { $t = Get-TipoCadena $c; if ($t) { $t } else { '-' } })\n" +
    "[Console]::Out.Write(($salida -join ','))\n"
  fs.writeFileSync(path.join(dir, 'tipo.ps1'), '\uFEFF' + script, 'utf8')
  const run = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(dir, 'tipo.ps1')], { encoding: 'utf8', timeout: 60_000 })
  assert.equal(run.status, 0, run.stderr)
  assert.deepEqual(run.stdout.trim().split(','), cases.map(([, tipo]) => tipo ?? '-'))
})

function dynamicSection(): Record<string, unknown> {
  return {
    ejecutado: true, comoUsuario: 'estandar', segundos: 31, terminoSolo: true, error: null,
    herramientas: [{ nombre: 'sysmon', version: 'Sysmon 15.22', ok: true, ms: 0, error: null }],
    procesos: [{ imagen: 'C:\\lab\\ejecutar\\x.exe', lineaComando: '"C:\\lab\\ejecutar\\x.exe"', padre: 'C:\\Windows\\System32\\runas.exe' }],
    archivos: { creados: ['C:\\Users\\Public\\a.txt'], borrados: [] },
    registro: [{ clave: 'HKU\\S-1-5-21\\Software\\Microsoft\\Windows\\CurrentVersion\\Run\\x', detalle: 'SetValue C:\\a.exe' }],
    red: [{ destino: '203.0.113.77', puerto: 443, protocolo: 'tcp' }],
    dns: ['ejemplo.invalid'],
    persistencia: [{ tipo: 'run', detalle: 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run\\x = C:\\a.exe' }],
    procmon: { total: 120, archivo: 80, registro: 30, red: 2, proceso: 8 }
  }
}

test('L3, seccion dinamico: el esquema, sus topes y sus tipos; procmon puede faltar', () => {
  const ok = validateLabReport({ ...goodReport(), dinamico: dynamicSection() }, SHA)
  assert.ok(ok.ok, ok.ok ? '' : ok.error)
  assert.equal(ok.report.dinamico!.persistencia[0].tipo, 'run')
  assert.equal(ok.report.dinamico!.procmon!.total, 120)
  const sinProcmon = dynamicSection()
  sinProcmon.procmon = null
  assert.ok(validateLabReport({ ...goodReport(), dinamico: sinProcmon }, SHA).ok)
  const many = dynamicSection()
  many.procesos = Array(80).fill({ imagen: 'x'.repeat(900), lineaComando: '', padre: '' })
  ;(many.archivos as Record<string, unknown>).creados = Array(500).fill('f')
  many.dns = Array(300).fill('a.invalid')
  const capped = validateLabReport({ ...goodReport(), dinamico: many }, SHA)
  assert.ok(capped.ok)
  assert.equal(capped.report.dinamico!.procesos.length, 50)
  assert.equal(capped.report.dinamico!.procesos[0].imagen.length, 300)
  assert.equal(capped.report.dinamico!.archivos.creados.length, 200)
  assert.equal(capped.report.dinamico!.dns.length, 100)
  const bad: Array<[string, (d: Record<string, unknown>) => void]> = [
    ['comoUsuario desconocido', d => { d.comoUsuario = 'system' }],
    ['tipo de persistencia desconocido', d => { d.persistencia = [{ tipo: 'driver', detalle: 'x' }] }],
    ['puerto fuera de rango', d => { d.red = [{ destino: 'a', puerto: 70000, protocolo: 'tcp' }] }],
    ['segundos de mas', d => { d.segundos = 100000 }],
    ['ejecutado no booleano', d => { d.ejecutado = 'si' }],
    ['archivos sin su forma', d => { d.archivos = ['a'] }],
    ['L4: simulada sin ok booleano', d => { d.simulada = { ok: 'si', error: null, dns: [], http: [], conexiones: [] } }],
    ['L4: simulada con un puerto fuera de rango', d => { d.simulada = { ok: true, error: null, dns: [], http: [{ metodo: 'GET', host: 'a', ruta: '/', puerto: 99999 }], conexiones: [] } }],
    ['L4: simulada sin listas', d => { d.simulada = { ok: true, error: null } }],
    ['L4: simulada con un proceso HTTP que no es texto', d => { d.simulada = { ok: true, error: null, dns: [], http: [{ metodo: 'GET', host: 'a', ruta: '/', puerto: 80, proceso: 8448 }], conexiones: [] } }]
  ]
  for (const [nombre, romper] of bad) {
    const d = dynamicSection()
    romper(d)
    assert.equal(validateLabReport({ ...goodReport(), dinamico: d }, SHA).ok, false, nombre)
  }
  // L4: la red simulada valida, con sus topes y sin campos extra; sin red, ausente o null.
  const conRed = dynamicSection()
  conRed.simulada = {
    ok: true, error: null, extra: '<b>',
    dns: Array(150).fill('A x.invalid'),
    // proceso: el de FakeNet, null (sin proceso), vacio (= null) o ausente (informes de antes: sin proceso).
    http: [{ metodo: 'GET', host: null, ruta: '/a', puerto: 80, extra: 1 }, { metodo: 'GET', host: 'h', ruta: '/b', puerto: 80, proceso: 'red.exe (8448)' },
      { metodo: 'GET', host: 'h', ruta: '/c', puerto: 80, proceso: null }, { metodo: 'GET', host: 'h', ruta: '/d', puerto: 80, proceso: '' }],
    conexiones: [{ destino: '203.0.113.77:80', proceso: 'x.exe (1)' }]
  }
  const red = validateLabReport({ ...goodReport(), dinamico: conRed }, SHA)
  assert.ok(red.ok, red.ok ? '' : red.error)
  assert.deepEqual(red.report.dinamico!.simulada!.http, [{ metodo: 'GET', host: '', ruta: '/a', puerto: 80, proceso: null }, { metodo: 'GET', host: 'h', ruta: '/b', puerto: 80, proceso: 'red.exe (8448)' },
    { metodo: 'GET', host: 'h', ruta: '/c', puerto: 80, proceso: null }, { metodo: 'GET', host: 'h', ruta: '/d', puerto: 80, proceso: null }])
  assert.equal(red.report.dinamico!.simulada!.dns.length, 100)
  assert.equal('extra' in red.report.dinamico!.simulada!, false)
  assert.equal(validateLabReport({ ...goodReport(), dinamico: dynamicSection() }, SHA).ok && ok.report.dinamico!.simulada, null)
})

test('L3, aprobacion dura: el dialogo muestra la muestra con su SHA-256 y el tiempo; solo un "si" explicito ejecuta', async () => {
  const sample = { sha256: SHA, name: 'setup.exe', size: 1234, importedAt: '2026-11-25T00:00:00Z' }
  let shown = { title: '', detail: '' }
  assert.equal(await confirmExecution(sample, 60, async m => { shown = m; return true }), true)
  assert.match(shown.title, /setup\.exe/)
  assert.ok(shown.detail.includes(SHA), 'el SHA-256 completo')
  assert.match(shown.detail, /60 s/)
  assert.match(shown.detail, /usuario estandar y sin red/)
  assert.equal(await confirmExecution(sample, 60, async () => false), false)
  assert.equal(await confirmExecution(sample, 60, async () => 'si' as unknown as boolean), false, 'solo true aprueba')
  await confirmExecution(sample, 99999, async m => { shown = m; return false })
  assert.match(shown.detail, /600 s/, 'el tiempo se corta al maximo')
  assert.doesNotMatch(shown.detail, /RED SIMULADA/)
  // L4: prender la red simulada es otra aprobacion dura: el mismo dialogo la dice con todas las letras.
  assert.equal(await confirmExecution(sample, 60, async m => { shown = m; return true }, true), true)
  assert.match(shown.title, /con red simulada/)
  assert.match(shown.detail, /CON RED SIMULADA/)
  assert.match(shown.detail, /sin salida a tu PC ni a internet/)
  assert.ok(shown.detail.includes(SHA))
  assert.equal(await confirmExecution(sample, 60, async () => 'si' as unknown as boolean, true), false, 'solo true aprueba, tambien con red')
})

test('L6, abrir la VM a mano: aprobacion dura aparte, con el SHA-256; solo un "si" explicito la abre', async () => {
  const sample = { sha256: SHA, name: 'setup.exe', size: 1234, importedAt: '2026-11-25T00:00:00Z' }
  let shown = { title: '', detail: '' }
  assert.equal(await confirmManual(sample, async m => { shown = m; return true }), true)
  assert.match(shown.title, /setup\.exe/)
  assert.ok(shown.detail.includes(SHA))
  assert.match(shown.detail, /sin red/)
  assert.equal(await confirmManual(sample, async () => false), false)
  assert.equal(await confirmManual(sample, async () => 1 as unknown as boolean), false, 'solo true aprueba')
})

test('L6, informes y capturas guardados: se leen solo por id (sin rutas) y el informe se vuelve a validar', () => {
  const informes = getAppDataSubdir('lab', 'informes')
  const capturas = getAppDataSubdir('lab', 'capturas')
  const fecha = '2026-11-25T10-00-00-000Z'
  const valido = {
    version: 1, sha256: SHA, fecha: '2026-11-25T10:00:00.000Z', durationMs: 5000, ejecutado: false,
    capturas: [`${SHA}-${fecha}-01.png`, '../../fuera.png', `${'c'.repeat(64)}-${fecha}-01.png`],
    report: { version: 1, muestra: { sha256: SHA, nombre: 'a.exe', tamano: 1, verificada: true }, entorno: { windows: 'w', inicio: '2026-11-25T10:00:00Z', fin: '2026-11-25T10:01:00Z' }, estatico: null, dinamico: null, notas: [] }
  }
  fs.writeFileSync(path.join(informes, `${SHA}-${fecha}.json`), JSON.stringify(valido))
  const otra = 'b'.repeat(64)
  fs.writeFileSync(path.join(informes, `${otra}-${fecha}.json`), JSON.stringify({ ...valido, report: { ...valido.report, muestra: { ...valido.report.muestra, sha256: SHA } } }))
  fs.writeFileSync(path.join(informes, `${SHA}-2026-11-25T11-00-00-000Z.json`), JSON.stringify({ ...valido, report: { ...valido.report, extra: '<b>', notas: 'no es lista' } }))
  const rec = readLabReport(`${SHA}-${fecha}.json`)
  assert.ok(rec)
  assert.deepEqual(rec.capturas, [`${SHA}-${fecha}-01.png`], 'una captura con ruta, o de otra muestra, se descarta')
  assert.equal(readLabReport(`${otra}-${fecha}.json`), null, 'un informe que no es de su muestra no se lee')
  assert.equal(readLabReport(`${SHA}-2026-11-25T11-00-00-000Z.json`), null, 'un informe que no pasa la lista blanca no se lee')
  assert.equal(readLabReport(`..\\..\\${SHA}-${fecha}.json`), null)
  assert.equal(readLabReport(`${SHA}-${fecha}.json/../../x.json`), null)
  // Un id con rutas que, normalizado, llega a un informe VALIDO: lo frena solo la forma del id.
  assert.equal(readLabReport(`${SHA}-x/../${SHA}-${fecha}.json`), null, 'un id con rutas no se lee aunque llegue a un informe valido')
  // Solo el sha256 de afuera del registro no coincide con el nombre (el informe de adentro si).
  fs.writeFileSync(path.join(informes, `${SHA}-2026-11-25T12-00-00-000Z.json`), JSON.stringify({ ...valido, sha256: otra }))
  assert.equal(readLabReport(`${SHA}-2026-11-25T12-00-00-000Z.json`), null, 'un registro que dice ser de otra muestra no se lee')
  assert.deepEqual(listLabReports(SHA).map(r => r.id), [`${SHA}-${fecha}.json`])
  assert.deepEqual(listLabReports(otra), [], 'el informe de A guardado con el nombre de B no aparece como de B')
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)])
  fs.writeFileSync(path.join(capturas, `${SHA}-${fecha}-01.png`), png)
  fs.writeFileSync(path.join(capturas, `${SHA}-${fecha}-02.png`), Buffer.from('MZ no es png, no es png'))
  assert.match(readLabScreenshot(`${SHA}-${fecha}-01.png`) ?? '', /^data:image\/png;base64,iVBORw0KGgo/)
  assert.equal(readLabScreenshot(`${SHA}-${fecha}-02.png`), null, 'lo que no es PNG no se muestra')
  assert.equal(readLabScreenshot(`../${SHA}-${fecha}-01.png`), null)
  assert.equal(readLabScreenshot('C:\\Windows\\x.png'), null)
  assert.equal(readLabScreenshot(`${SHA}-x/../${SHA}-${fecha}-01.png`), null, 'un id con rutas no se lee aunque llegue a una captura valida')
})

test('L6, modo manual (agente real en la PC): solo descifra la muestra; ni analiza ni ejecuta', async () => {
  const source = makeSample('manual.exe', 'MANUAL')
  const run = await agentOnHost(source, 'manual', { soloDescifrar: true })
  assert.ok(fs.readFileSync(path.join(run.muestra, 'manual.exe')).equals(fs.readFileSync(source)), 'la muestra queda descifrada para trabajar a mano')
  const parsed = validateLabReport(run.informe, run.sha)
  assert.ok(parsed.ok, parsed.ok ? '' : parsed.error)
  assert.equal(parsed.report.estatico, null, 'no se analiza')
  assert.equal(parsed.report.dinamico, null, 'no se ejecuta')
  assert.ok(parsed.report.notas.some(nota => /modo manual/.test(nota)), JSON.stringify(parsed.report.notas))
})

test('L3, capturas: solo un PNG (firma) y con tope de tamano', () => {
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(100)])
  assert.equal(isValidScreenshot(png), true)
  assert.equal(isValidScreenshot(Buffer.from('MZ' + 'x'.repeat(100))), false, 'un ejecutable no')
  assert.equal(isValidScreenshot(Buffer.concat([png, Buffer.alloc(MAX_SCREENSHOT_BYTES)])), false, 'tope de tamano')
  assert.equal(isValidScreenshot(png.subarray(0, 8)), false, 'solo la firma no')
})

/** Corre Read-FakeNetLog del agente REAL (PowerShell 5.1) sobre un registro de FakeNet; `pids` = el arbol de la muestra. */
function readFakeNet(dirName: string, log: string, pids: string): Record<string, unknown> {
  const piece = (from: string, to: string): string => {
    const a = LAB_AGENT_PS1.indexOf(from)
    const b = LAB_AGENT_PS1.indexOf(to, a)
    assert.ok(a >= 0 && b > a, from)
    return LAB_AGENT_PS1.slice(a, b)
  }
  const script = [
    piece('function Limit-Text(', '\n}\n') + '\n}\n',
    piece('$DLIM = @{', '\n') + '\n',
    piece('$FN_PRE = ', '\nif ($verificada -and $destino -and $orden -and $orden.ejecutar -eq $true)')
  ].join('\n')
  const dir = path.join(temp, dirName)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'fakenet.log'), log, 'utf8')
  const ps = script + '\n' +
    `$p = New-Object 'System.Collections.Generic.HashSet[int]'; foreach ($x in @(${pids})) { [void]$p.Add($x) }\n` +
    `$r = Read-FakeNetLog '${path.join(dir, 'fakenet.log')}' $p\n` +
    '[Console]::Out.Write(($r | ConvertTo-Json -Depth 5 -Compress))\n'
  fs.writeFileSync(path.join(dir, 'leer.ps1'), '﻿' + ps, 'utf8')
  const out = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(dir, 'leer.ps1')], { encoding: 'utf8', timeout: 60_000 })
  assert.equal(out.status, 0, out.stderr)
  return JSON.parse(out.stdout) as Record<string, unknown>
}

test('L4, registro de FakeNet (Read-FakeNetLog del agente real): DNS, HTTP con su Host, y solo las conexiones de la muestra', () => {
  // Formato de las lineas segun el README de FakeNet-NG 3.5 (con su prefijo de fecha).
  const log = [
    '11/25/26 04:30:01 PM [          FakeNet] Loaded configuration file: configs\\default.ini',
    "11/25/26 04:30:05 PM [        DNS Server] Received A request for domain 'descargas.ejemplo.invalid'.",
    "11/25/26 04:30:05 PM [        DNS Server] Received A request for domain 'descargas.ejemplo.invalid'.",
    "11/25/26 04:30:06 PM [        DNS Server] Received AAAA request for domain 'otro.ejemplo.invalid'.",
    '11/25/26 04:30:06 PM [          Diverter] Modifying outbound external TCP request packet:',
    '11/25/26 04:30:06 PM [          Diverter]   from: 10.66.0.10:49700 -> 203.0.113.77:80',
    '11/25/26 04:30:06 PM [          Diverter]   to:   10.66.0.10:49700 -> 10.66.0.10:80',
    '11/25/26 04:30:06 PM [          Diverter]   pid:  4321 name: muestra.exe',
    '11/25/26 04:30:06 PM [          Diverter] Modifying outbound external UDP request packet:',
    '11/25/26 04:30:06 PM [          Diverter]   from: 10.66.0.10:50000 -> 1.2.3.4:123',
    '11/25/26 04:30:06 PM [          Diverter]   to:   10.66.0.10:50000 -> 10.66.0.10:38926',
    '11/25/26 04:30:06 PM [          Diverter]   pid:  999 name: svchost.exe',
    // Formato real de FakeNet-NG 3.5 (registro de la VM, L4).
    '11/25/26 04:30:06 PM [          Diverter] muestra.exe (4321) requested TCP 192.0.2.123:80',
    '11/25/26 04:30:06 PM [          Diverter] svchost.exe (1904) requested UDP 10.66.0.10:53',
    '11/25/26 04:30:07 PM [    HTTPListener80] Received a GET request.',
    '11/25/26 04:30:07 PM [    HTTPListener80] --------------------------------------------------------------------------------',
    '11/25/26 04:30:07 PM [    HTTPListener80]   GET /actualizar.bin HTTP/1.1',
    '11/25/26 04:30:07 PM [    HTTPListener80]   Host: descargas.ejemplo.invalid',
    '11/25/26 04:30:07 PM [    HTTPListener80]   User-Agent: muestra',
    '11/25/26 04:30:08 PM [   HTTPListener443]   POST /api HTTP/1.1',
    '11/25/26 04:30:08 PM [   HTTPListener443]   Host: api.ejemplo.invalid'
  ].join('\r\n')
  const run = (pids: string): Record<string, unknown> => readFakeNet('fakenet', log, pids)
  const muestra = run('4321')
  assert.deepEqual(muestra.dns, ['A descargas.ejemplo.invalid', 'AAAA otro.ejemplo.invalid'], 'sin repetidos')
  // Sin el resumen NBI (FakeNet cortado antes de pararse): los pedidos quedan, "sin proceso"; no se les inventa uno.
  assert.deepEqual(muestra.http, [
    { metodo: 'GET', host: 'descargas.ejemplo.invalid', ruta: '/actualizar.bin', puerto: 80, proceso: null },
    { metodo: 'POST', host: 'api.ejemplo.invalid', ruta: '/api', puerto: 443, proceso: null }
  ])
  assert.deepEqual(muestra.conexiones, [
    { destino: '203.0.113.77:80', proceso: 'muestra.exe (4321)' },
    { destino: 'TCP 192.0.2.123:80', proceso: 'muestra.exe (4321)' }
  ], 'las de svchost no son de la muestra (en los dos formatos)')
  const todas = run('')
  assert.equal((todas.conexiones as unknown[]).length, 4, 'sin arbol conocido, todas')
})

test('L4, HTTP por proceso (Read-FakeNetLog del agente real): con el resumen NBI de FakeNet 3.5, solo los pedidos del arbol de la muestra', () => {
  // Formato EXACTO de FakeNet-NG 3.5 (su codigo, v3.5): registro '%(asctime)s [%(name)18s] %(message)s' con fecha
  // '%m/%d/%y %I:%M:%S %p'. El servidor HTTP anota el pedido y sus cabeceras SIN pid ni puerto de origen; el Diverter
  // anota "proceso (pid) requested ..." y, al pararse, el resumen NBI (prettyPrintNbi de diverterbase.py): por proceso,
  // cada pedido con su puerto de origen y sus campos recortados a 40 caracteres + "...".
  const pre = (nombre: string): string => `11/25/26 04:31:07 PM [${nombre.padStart(18)}] `
  const D = pre('Diverter')
  const corto = (v: string): string => (v.length > 40 ? v.slice(0, 40) + '...' : v)
  const pedido = (puerto: number, metodo: string, ruta: string, host: string, extra: string[] = []): string[] => {
    const L = pre(`HTTPListener${puerto}`)
    return [`${L}Received a ${metodo} request.`, L + '-'.repeat(80), `${L}  ${metodo} ${ruta} HTTP/1.1`, `${L}  Host: ${host}`,
      ...extra.map(x => `${L}  ${x}`), `${L}  Connection: Keep-Alive`, `${L}  `]
  }
  type Nbi = { sport: number; dport: number; metodo: string; ruta: string; host: string; cuerpo?: string }
  const nbis = (n: number, pid: string, nombre: string, lista: Nbi[]): string[] => [
    `${D}[${n}] Process ID: ${pid}, Process Name: ${nombre}`,
    `${D}     Protocol: http`,
    ...lista.flatMap((e, i) => [
      `${D}      ${i + 1}.Transport Layer Protocol: TCP`,
      `${D}        Source port: ${e.sport}`,
      `${D}        Destination IP: 192.0.2.123`,
      `${D}        Destination port: ${e.dport}`,
      `${D}        SSL encrypted: ${e.dport === 443 ? 'Yes' : 'No'}`,
      `${D}        Network mode: singlehost`,
      `${D}            -Method: ${corto(e.metodo)}`,
      `${D}            -URI: ${corto(e.ruta)}`,
      `${D}            -Version: HTTP/1.1`,
      `${D}            -Host: ${corto(e.host)}`,
      `${D}            -Connection: Keep-Alive`,
      ...(e.cuerpo !== undefined ? [`${D}            -Request Body: ${corto(e.cuerpo)}`] : []),
      `${D}\r`
    ]),
    `${D}\r`
  ]
  const ocsp = '/MFEwTzBNMEswSTAJBgUrDgMCGgUABBTfqhLjKLEJQZPin0KCzkdAQpVYowQUsT7DaQP4v0cB1JgmGggC72NkK8MCEAPxtOFfOoLxFJZ4s9fYR1w%3D'
  const edgeA = '/componentupdater/api/v1/update?cup2key=7:AAAA&cup2hreq=1'
  const edgeB = '/componentupdater/api/v1/update?cup2key=7:BBBB&cup2hreq=2'
  const log = [
    '11/25/26 04:30:01 PM [           FakeNet] Loaded configuration file: configs\\default.ini',
    `${D}svchost.exe (1904) requested TCP 192.0.2.123:80`,
    ...pedido(80, 'GET', '/connecttest.txt', 'www.msftconnecttest.com'),
    `${D}svchost.exe (2876) requested TCP 192.0.2.123:80`,
    ...pedido(80, 'GET', ocsp, 'ocsp.digicert.com'),
    `${D}red.exe (8448) requested TCP 192.0.2.123:80`,
    // Lo que manda la muestra tambien aparece en el registro: cabeceras que imitan lineas de otros registros, sueltas o
    // detras de un CR. Ninguna cuenta (anclas al principio de la linea; se parte solo en LF).
    ...pedido(80, 'GET', '/actualizar.bin', 'descargas.ejemplo.invalid', [
      'X-Falso: [    HTTPListener80]   GET /falso HTTP/1.1',
      `X-Div: ${D}red.exe (8448) requested TCP 6.6.6.7:80`,
      `X-Cr: a\r${D}red.exe (8448) requested TCP 6.6.6.6:80`,
      `X-Cr2: a\r${pre('HTTPListener80')}  GET /inyectado HTTP/1.1`
    ]),
    // El mismo pedido que hizo Windows: identico, da igual cual de las dos lineas es la de la muestra.
    ...pedido(80, 'GET', '/connecttest.txt', 'www.msftconnecttest.com'),
    `${D}hijo.exe (8460) requested TCP 192.0.2.123:443`,
    ...pedido(443, 'POST', '/api', 'api.ejemplo.invalid'),
    // Dos pedidos distintos que el recorte a 40 vuelve iguales, de procesos distintos: no se sabe cual es cual.
    ...pedido(443, 'POST', edgeA, 'edge.microsoft.com'),
    ...pedido(443, 'POST', edgeB, 'edge.microsoft.com'),
    // Solo cambian mayusculas: son pedidos distintos.
    ...pedido(80, 'GET', '/Dato', 'h.ejemplo.invalid'),
    ...pedido(80, 'GET', '/dato', 'h.ejemplo.invalid'),
    // Sin entrada en el resumen (el Diverter no tenia la sesion) y con proceso desconocido (None).
    ...pedido(80, 'GET', '/huerfano', 'huerfano.ejemplo.invalid'),
    ...pedido(80, 'GET', '/nadie', 'nadie.ejemplo.invalid'),
    // Dos pedidos identicos y una sola entrada en el resumen: no se sabe cual de los dos es el de esa entrada.
    ...pedido(80, 'GET', '/doble', 'h.ejemplo.invalid'),
    ...pedido(80, 'GET', '/doble', 'h.ejemplo.invalid'),
    ...pedido(80, 'POST', '/subir', 'descargas.ejemplo.invalid'),
    '11/25/26 04:32:00 PM [           FakeNet] Stop flag found at C:\\lab\\trabajo\\fakenet.stop',
    `${D}Stopping...`,
    `${D}\n                                Network-Based Indicators Summary\n            ========================================================================`,
    ...nbis(1, '1904', 'svchost.exe', [
      { sport: 49701, dport: 80, metodo: 'GET', ruta: '/connecttest.txt', host: 'www.msftconnecttest.com' },
      { sport: 49720, dport: 80, metodo: 'GET', ruta: '/dato', host: 'h.ejemplo.invalid' },
      { sport: 49726, dport: 80, metodo: 'GET', ruta: '/doble', host: 'h.ejemplo.invalid' }
    ]),
    ...nbis(2, '2876', 'svchost.exe', [{ sport: 49702, dport: 80, metodo: 'GET', ruta: ocsp, host: 'ocsp.digicert.com' }]),
    ...nbis(3, '8448', 'red.exe', [
      { sport: 49710, dport: 80, metodo: 'GET', ruta: '/actualizar.bin', host: 'descargas.ejemplo.invalid' },
      { sport: 49711, dport: 80, metodo: 'GET', ruta: '/connecttest.txt', host: 'www.msftconnecttest.com' },
      { sport: 49713, dport: 443, metodo: 'POST', ruta: edgeB, host: 'edge.microsoft.com' },
      { sport: 49719, dport: 80, metodo: 'GET', ruta: '/Dato', host: 'h.ejemplo.invalid' },
      // Un cuerpo con salto de linea: el resto (menos de 40 caracteres) no se hace pasar por una linea del Diverter.
      { sport: 49730, dport: 80, metodo: 'POST', ruta: '/subir', host: 'descargas.ejemplo.invalid', cuerpo: 'a\n[          Diverter]  -URI: /otra' }
    ]),
    ...nbis(4, '8460', 'hijo.exe', [{ sport: 49712, dport: 443, metodo: 'POST', ruta: '/api', host: 'api.ejemplo.invalid' }]),
    ...nbis(5, '5120', 'msedge.exe', [{ sport: 49714, dport: 443, metodo: 'POST', ruta: edgeA, host: 'edge.microsoft.com' }]),
    ...nbis(6, 'None', 'None', [{ sport: 49725, dport: 80, metodo: 'GET', ruta: '/nadie', host: 'nadie.ejemplo.invalid' }]),
    `${D}Generated new HTML report: report_20261125_163200.html`
  ].join('\r\n')
  const muestra = readFakeNet('fakenet-nbi', log, '8448, 8460')
  assert.deepEqual(muestra.http, [
    { metodo: 'GET', host: 'descargas.ejemplo.invalid', ruta: '/actualizar.bin', puerto: 80, proceso: 'red.exe (8448)' },
    { metodo: 'GET', host: 'www.msftconnecttest.com', ruta: '/connecttest.txt', puerto: 80, proceso: 'red.exe (8448)' },
    { metodo: 'POST', host: 'api.ejemplo.invalid', ruta: '/api', puerto: 443, proceso: 'hijo.exe (8460)' },
    { metodo: 'POST', host: 'edge.microsoft.com', ruta: edgeA, puerto: 443, proceso: null },
    { metodo: 'POST', host: 'edge.microsoft.com', ruta: edgeB, puerto: 443, proceso: null },
    { metodo: 'GET', host: 'h.ejemplo.invalid', ruta: '/Dato', puerto: 80, proceso: 'red.exe (8448)' },
    { metodo: 'GET', host: 'huerfano.ejemplo.invalid', ruta: '/huerfano', puerto: 80, proceso: null },
    { metodo: 'GET', host: 'nadie.ejemplo.invalid', ruta: '/nadie', puerto: 80, proceso: null },
    { metodo: 'GET', host: 'h.ejemplo.invalid', ruta: '/doble', puerto: 80, proceso: null },
    { metodo: 'GET', host: 'h.ejemplo.invalid', ruta: '/doble', puerto: 80, proceso: null },
    { metodo: 'POST', host: 'descargas.ejemplo.invalid', ruta: '/subir', puerto: 80, proceso: 'red.exe (8448)' }
  ], 'los de Windows (svchost: connecttest, OCSP, /dato) no estan; lo que no se puede cruzar queda sin proceso')
  assert.deepEqual(muestra.conexiones, [
    { destino: 'TCP 192.0.2.123:80', proceso: 'red.exe (8448)' },
    { destino: 'TCP 192.0.2.123:443', proceso: 'hijo.exe (8460)' }
  ], 'ni las de svchost ni las que la muestra escribio en sus cabeceras')
  const todas = readFakeNet('fakenet-nbi', log, '')
  const procesos = (todas.http as Array<{ ruta: string; proceso: string | null }>).map(h => `${h.ruta.slice(0, 20)} ${h.proceso}`)
  assert.deepEqual(procesos, [
    '/connecttest.txt svchost.exe (1904)',
    `${ocsp.slice(0, 20)} svchost.exe (2876)`,
    '/actualizar.bin red.exe (8448)',
    '/connecttest.txt red.exe (8448)',
    '/api hijo.exe (8460)',
    `${edgeA.slice(0, 20)} null`,
    `${edgeB.slice(0, 20)} null`,
    '/Dato red.exe (8448)',
    '/dato svchost.exe (1904)',
    '/huerfano null',
    '/nadie null',
    '/doble null',
    '/doble null',
    '/subir red.exe (8448)'
  ], 'sin arbol conocido, todos, cada uno con su proceso')
})

test('L3, arbol de procesos (Get-Arbol del agente real): desde la imagen de la muestra, con sus hijos y nietos; nada mas', () => {
  const start = LAB_AGENT_PS1.indexOf('function Get-Arbol(')
  const end = LAB_AGENT_PS1.indexOf('if ($verificada -and $destino -and $orden -and $orden.ejecutar -eq $true)')
  assert.ok(start > 0 && end > start)
  const eventos = [
    { _id: 1, Image: 'C:\\Windows\\System32\\svchost.exe', ProcessGuid: 'g0', ParentProcessGuid: 'g-1', ProcessId: '100' },
    { _id: 1, Image: 'C:\\lab\\ejecutar\\muestra.exe', ProcessGuid: 'g1', ParentProcessGuid: 'g-runas', ProcessId: '201' },
    { _id: 1, Image: 'C:\\Windows\\System32\\cmd.exe', ProcessGuid: 'g2', ParentProcessGuid: 'g1', ProcessId: '202' },
    { _id: 1, Image: 'C:\\Windows\\System32\\conhost.exe', ProcessGuid: 'g3', ParentProcessGuid: 'g2', ProcessId: '203' },
    { _id: 1, Image: 'C:\\Windows\\System32\\notepad.exe', ProcessGuid: 'g4', ParentProcessGuid: 'g0', ProcessId: '204' },
    { _id: 11, Image: 'C:\\lab\\ejecutar\\muestra.exe', ProcessGuid: 'g1', TargetFilename: 'C:\\a.txt' }
  ]
  const dir = path.join(temp, 'arbol')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'eventos.json'), JSON.stringify(eventos), 'utf8')
  const script = LAB_AGENT_PS1.slice(start, end) +
    `\n$crudo = Get-Content -LiteralPath '${path.join(dir, 'eventos.json')}' -Raw | ConvertFrom-Json\n` +
    "$ev = @(foreach ($c in $crudo) { $h = @{}; foreach ($p in $c.PSObject.Properties) { $h[$p.Name] = $p.Value }; $h })\n" +
    "$a = Get-Arbol $ev 'C:\\LAB\\ejecutar\\MUESTRA.EXE'\n" +
    "[Console]::Out.Write((@($a.guids) | Sort-Object) -join ',')\n[Console]::Out.Write('|')\n[Console]::Out.Write((@($a.pids) | Sort-Object) -join ',')\n"
  fs.writeFileSync(path.join(dir, 'arbol.ps1'), '\uFEFF' + script, 'utf8')
  const run = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(dir, 'arbol.ps1')], { encoding: 'utf8', timeout: 60_000 })
  assert.equal(run.status, 0, run.stderr)
  assert.equal(run.stdout.trim(), 'g1,g2,g3|201,202,203', 'la muestra, su hijo y su nieto (sin mayusculas que importen); ni svchost ni el notepad de otro')
})

test('Espera a guestcontrol (waitForGuest): guarda el ultimo error, corta en el acto con una falla de la PC, respeta el tope del ciclo', async () => {
  const NOT_READY: RunResult = { code: 1, stdout: '', stderr: 'VBoxManage.exe: error: Waiting for guest process failed\nVBoxManage.exe: error: The guest execution service is not ready (yet)\n' }
  const VER: RunResult = { code: 0, stdout: '\r\nMicrosoft Windows [Version 10.0.19045.3803]\r\n', stderr: '' }
  /** Reloj falso: cada intento tarda 500 ms y la pausa avanza el reloj; `answers` se consume en orden (el ultimo se repite). */
  const run = async (answers: Array<RunResult | Error>, readyBy = 90_000, deadline = 600_000) => {
    let t = 0
    let calls = 0
    const probe = async (): Promise<RunResult> => {
      const a = answers[Math.min(calls, answers.length - 1)]
      calls++
      t += 500
      if (a instanceof Error) throw a
      return a
    }
    try {
      const out = await waitForGuest(probe, readyBy, deadline, () => t, async ms => { t += ms })
      return { out, calls, t, thrown: null as unknown }
    } catch (error) {
      return { out: null, calls, t, thrown: error }
    }
  }

  // A. La VM nunca queda lista: se espera hasta readyBy (no antes) y el ultimo error de VBoxManage queda para el mensaje.
  const a = await run([NOT_READY])
  assert.equal(a.out?.ready, false)
  assert.equal(a.out?.hostFailure, null, 'un error de VBoxManage es "todavia no", no una falla de la PC')
  assert.match(a.out?.lastError ?? '', /^VBoxManage devolvio 1: .*Waiting for guest process failed .*not ready \(yet\)$/)
  assert.ok(a.t >= 90_000 && a.calls === 60, `espera los 90 s completos, un intento por 1,5 s (hubo ${a.calls} en ${a.t} ms)`)

  // B. Lista al tercer intento: la salida de `ver` con la version de Windows.
  const b = await run([NOT_READY, NOT_READY, VER])
  assert.deepEqual([b.out?.ready, b.calls], [true, 3])

  // C. Falla de la PC (la clave de la VM): se corta al PRIMER intento, con su motivo; no se gastan los 90 s.
  const c = await run([new Error('No se pudo leer la clave de la VM (credencial-vm.txt). Hay que rehacer la VM (L0).')])
  assert.deepEqual([c.out?.ready, c.calls], [false, 1])
  assert.match(c.out?.hostFailure ?? '', /clave de la VM \(credencial-vm\.txt\)/)
  assert.equal(c.out?.lastError, c.out?.hostFailure)

  // D. VBoxManage que no arranca (spawn ENOENT) tambien es de la PC.
  const d = await run([NOT_READY, new Error('spawn D:\\VirtualBox\\VBoxManage.exe ENOENT')])
  assert.deepEqual([d.calls, d.out?.hostFailure], [2, 'spawn D:\\VirtualBox\\VBoxManage.exe ENOENT'])

  // E. El tope de UN intento (30 s) es "todavia no": se sigue esperando y queda como ultimo error.
  const e = await run([new LabTimeoutError('tope de tiempo: VBoxManage.exe guestcontrol'), VER])
  assert.deepEqual([e.out?.ready, e.out?.hostFailure, e.calls], [true, null, 2])
  const e2 = await run([new LabTimeoutError('tope de tiempo: VBoxManage.exe guestcontrol')])
  assert.deepEqual([e2.out?.ready, e2.out?.hostFailure, e2.out?.lastError], [false, null, 'tope de tiempo: VBoxManage.exe guestcontrol'])

  // F. Pasado el tope del CICLO se corta con LabTimeoutError (por un intento que se paso, o entre intentos).
  const f = await run([new LabTimeoutError('tope de tiempo: VBoxManage.exe guestcontrol')], 90_000, 400)
  assert.ok(f.thrown instanceof LabTimeoutError && f.calls === 1, 'el tope del intento con el ciclo vencido sube tal cual')
  assert.equal((f.thrown as Error).message, 'tope de tiempo: VBoxManage.exe guestcontrol', 'sube el error del intento, no uno nuevo')
  const f2 = await run([NOT_READY], 90_000, 5_000)
  assert.ok(f2.thrown instanceof LabTimeoutError && /tope de tiempo del ciclo/.test((f2.thrown as Error).message), String(f2.thrown))
  assert.ok(f2.t < 7_000, 'no sigue intentando despues del tope del ciclo')

  // G. Veredictos sueltos: codigo 0 sin version no es "lista"; sin stderr se usa la ultima linea de stdout; una linea, con tope.
  assert.equal(probeVerdict({ code: 0, stdout: 'algo', stderr: '' }, null).ready, false)
  assert.equal(probeVerdict({ code: 0, stdout: 'algo\nmas', stderr: '' }, null).error, 'VBoxManage devolvio 0: mas')
  assert.equal(probeVerdict({ code: 5, stdout: '', stderr: '' }, null).error, 'VBoxManage devolvio 5')
  assert.equal(probeVerdict(null, 'x'.repeat(1000)).error?.length, 300)
  assert.equal(probeVerdict(null, new Error('')).error, 'error sin mensaje')
  assert.equal(probeVerdict(null, new Error('a\r\n  b')).error, 'a b')

  // H. El ciclo usa la espera y pone sus resultados en el mensaje (antes: "no respondio", sin motivo).
  const src = fs.readFileSync(path.join(process.cwd(), 'src', 'main', 'lab-vm.ts'), 'utf8')
  assert.match(src, /const wait = await waitForGuest\(\(\) => guestRun\('C:\\\\Windows\\\\System32\\\\cmd\.exe', \['\/c', 'ver'\]/)
  assert.match(src, /, readyBy, deadline\)\r?\n {6}ready = wait\.ready\r?\n {6}lastProbeError = wait\.lastError \?\? lastProbeError\r?\n {6}hostFailure = wait\.hostFailure\r?\n/)
  assert.match(src, /for \(let attempt = 1; attempt <= 2 && !ready && !hostFailure; attempt\+\+\)/, 'con una falla de la PC no se rearranca la VM')
  assert.match(src, /if \(hostFailure\) throw new Error\(`no se pudo hablar con la VM desde la PC: \$\{hostFailure\}`\)/)
  assert.match(src, /ni al arrancarla otra vez\$\{lastProbeError \? `\. Ultimo error: \$\{lastProbeError\}` : ''\}`\)/)
})

test('Clave de la VM con Amatista lanzado desde PowerShell 7: powershell.exe hijo sin el PSModulePath heredado', async () => {
  // Lo que hereda Electron arrancado desde pwsh (asi lanza Codex): los modulos de PS7 primero. Aca, un
  // Microsoft.PowerShell.Security que pide PowerShell 7 -- 5.1 da el mismo error medido con el pwsh real de Codex.
  const dir = fs.mkdtempSync(path.join(temp, 'ps7-'))
  const mod = path.join(dir, 'ps7mods', 'Microsoft.PowerShell.Security')
  fs.mkdirSync(mod, { recursive: true })
  fs.writeFileSync(path.join(mod, 'Microsoft.PowerShell.Security.psd1'),
    "@{ ModuleVersion = '7.0.0.0'; PowerShellVersion = '7.0'; CompatiblePSEditions = @('Core'); CmdletsToExport = @('ConvertTo-SecureString','ConvertFrom-SecureString') }")
  const cred = path.join(dir, 'credencial-prueba.txt')
  const sealed = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', "ConvertTo-SecureString 'clave-de-prueba' -AsPlainText -Force | ConvertFrom-SecureString"], { encoding: 'utf8' })
  assert.equal(sealed.status, 0, sealed.stderr)
  fs.writeFileSync(cred, sealed.stdout.trim())
  // Una sola PSModulePath: si el padre la trae con otra mayuscula (Python la pasa como PSMODULEPATH), un spread mas la
  // nuestra dejaria dos en el entorno del hijo, y cual gana es azar (medido: el control fallaba a veces).
  const polluted: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== 'PSMODULEPATH'))
  polluted.PSModulePath = `${path.join(dir, 'ps7mods')};${process.env.PSModulePath ?? ''}`

  // Control: con el PSModulePath contaminado, 5.1 no carga ConvertTo-SecureString (asi fallaron los tres ciclos).
  const control = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Get-Content -LiteralPath '${cred}' | ConvertTo-SecureString | Out-Null`], { env: polluted, encoding: 'utf8' })
  assert.notEqual(control.status, 0, 'el control tiene que fallar: si no, la prueba no reproduce el caso')

  // La lectura real de la clave, con ese mismo entorno de padre: funciona.
  assert.equal(await readDpapiCredential(cred, polluted), 'clave-de-prueba')
  // Y el entorno que arma: sin la variable (con cualquier mayuscula), con todo lo demas.
  const env = windowsPowerShellEnv({ PSModulePath: 'x', psmodulepath: 'y', Path: 'C:\\Windows', SystemRoot: 'C:\\Windows' })
  assert.deepEqual(env, { Path: 'C:\\Windows', SystemRoot: 'C:\\Windows' })

  // El ciclo lee la clave de la VM por aca (y no por otro powershell.exe con el entorno heredado).
  const src = fs.readFileSync(path.join(process.cwd(), 'src', 'main', 'lab-vm.ts'), 'utf8')
  assert.match(src, /async function labPassword\(\): Promise<string> \{\r?\n {2}if \(cachedPassword\) return cachedPassword\r?\n {2}cachedPassword = await readDpapiCredential\(labPath\('credencial-vm\.txt'\)\)\r?\n {2}return cachedPassword\r?\n\}/)
  assert.equal(src.match(/runProcess\('powershell\.exe'/g)?.length, 1, 'un solo powershell.exe en la PC: el de readDpapiCredential')

  // Si igual falla, el error dice que dijo PowerShell (antes: "hay que rehacer la VM", sin motivo).
  fs.writeFileSync(path.join(dir, 'rota.txt'), 'no-es-una-credencial')
  await assert.rejects(readDpapiCredential(path.join(dir, 'rota.txt')), (error: Error) =>
    /^No se pudo leer la clave de la VM \(rota\.txt\): \S/.test(error.message) && !/rehacer/.test(error.message))
})

test('Plazo del agente (Invoke-Tool y Get-SegundosLibres reales): cada herramienta con lo que queda, el arbol muerto al pasarse, informe parcial', () => {
  const cut = (from: string, to: string): string => {
    const a = LAB_AGENT_PS1.indexOf(from)
    const b = LAB_AGENT_PS1.indexOf(to, a)
    assert.ok(a >= 0 && b > a, `no esta el bloque ${from}`)
    return LAB_AGENT_PS1.slice(a, b)
  }
  const dir = path.join(temp, 'plazo')
  fs.mkdirSync(path.join(dir, 'out'), { recursive: true })
  const marca = path.join(dir, 'rapido-corrio.txt')
  const header = cut('$PLAZO = 0', '$sinTiempo = New-Object') + '$sinTiempo = New-Object System.Collections.Generic.List[string]\n'
  const nota = cut('if ($sinTiempo.Count -gt 0)', '\n')
  const script = [
    "$ErrorActionPreference = 'Stop'",
    `$salida = '${path.join(dir, 'out')}'`,
    '$notas = New-Object System.Collections.Generic.List[string]',
    '$orden = $null',
    header,
    '[Console]::Out.WriteLine("arg=" + $PLAZO)',
    cut('function Limit-Text(', 'function Get-Entropy('),
    // Herramientas de prueba: "lento" deja un nieto (ping) que tiene que morir con el arbol; "rapido" deja una marca.
    "$rutas = @{ lento = 'C:\\Windows\\System32\\cmd.exe'; rapido = 'C:\\Windows\\System32\\cmd.exe' }",
    'New-Item -ItemType Directory -Force $trabajo | Out-Null',
    "function Get-Ping { @(Get-CimInstance Win32_Process -Filter \"Name='PING.EXE'\" | Where-Object { $_.CommandLine -match '-n 1177 ' }).Count }",
    // 1. Sin plazo: el tope propio de la herramienta.
    '$PLAZO = 0',
    "[void](Invoke-Tool 'lento' '/c ping -n 1177 127.0.0.1 >nul' 3)",
    'Start-Sleep -Milliseconds 500',
    '$ping1 = Get-Ping',
    // 0. Con las reservas reales: el plazo menos los 30 s de escribir el informe.
    '$relojAgente.Restart(); $PLAZO = 100; $libres0 = Get-SegundosLibres',
    // 2. Con plazo: corre con lo que queda y se corta ahi (y cuenta para el informe parcial).
    '$RESERVA_INFORME = 0; $MIN_HERRAMIENTA = 2; $relojAgente.Restart(); $PLAZO = 5',
    "[void](Invoke-Tool 'lento' '/c ping -n 1177 127.0.0.1 >nul' 600)",
    'Start-Sleep -Milliseconds 500',
    '$ping2 = Get-Ping',
    // 3. Sin tiempo: ni se arranca.
    `[void](Invoke-Tool 'rapido' '/c echo si> "${marca}"' 600)`,
    `$marca3 = Test-Path -LiteralPath '${marca}'`,
    // 4. Si se ejecuta la muestra, el estatico le deja sus segundos mas la reserva de esa parte.
    '$orden = [pscustomobject]@{ ejecutar = $true; segundos = 60 }; $relojAgente.Restart(); $PLAZO = 60 + $RESERVA_DINAMICO + 100',
    '$libres4 = Get-SegundosLibres',
    '$orden = $null',
    // 5. Con tiempo de sobra, la herramienta corre bien.
    '$relojAgente.Restart(); $PLAZO = 1000',
    `[void](Invoke-Tool 'rapido' '/c echo si> "${marca}"' 600)`,
    `$marca5 = Test-Path -LiteralPath '${marca}'`,
    nota,
    '$r = [ordered]@{ libres0 = $libres0; ping1 = $ping1; ping2 = $ping2; marca3 = $marca3; libres4 = $libres4; marca5 = $marca5; sinTiempo = @($sinTiempo); notas = @($notas); herramientas = @($herramientas | ForEach-Object { [ordered]@{ nombre = $_.nombre; ok = $_.ok; error = $_.error; ms = $_.ms } }) }',
    '[Console]::Out.WriteLine(($r | ConvertTo-Json -Depth 5 -Compress))'
  ].join('\n')
  fs.writeFileSync(path.join(dir, 'plazo.ps1'), '\uFEFF' + script, 'utf8')
  const run = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(dir, 'plazo.ps1'), '777'], { encoding: 'utf8', timeout: 90_000 })
  assert.equal(run.status, 0, run.stderr)
  const lines = run.stdout.trim().split(/\r?\n/)
  assert.equal(lines[0], 'arg=777', 'el plazo llega como argumento del agente')
  const r = JSON.parse(lines[lines.length - 1])
  const h = r.herramientas as Array<{ nombre: string; ok: boolean; error: string | null; ms: number }>
  assert.equal(h.length, 4)
  // 1.
  assert.equal(h[0].error, 'se paso el tope de 3 s')
  assert.ok(h[0].ms >= 2900 && h[0].ms < 8000, `cortada a los 3 s (${h[0].ms} ms)`)
  assert.equal(r.ping1, 0, 'el nieto de la herramienta murio con el arbol (antes Kill() mataba solo al padre)')
  // 2.
  assert.match(h[1].error ?? '', /^se paso de lo que quedaba del ciclo \([45] s\)$/)
  assert.ok(h[1].ms >= 3900 && h[1].ms < 9000, `cortada con lo que quedaba (${h[1].ms} ms)`)
  assert.equal(r.ping2, 0)
  // 3.
  assert.match(h[2].error ?? '', /^sin tiempo: al ciclo le quedaban 0 s$/)
  assert.equal(r.marca3, false, 'sin tiempo no se arranca')
  assert.ok(h[2].ms < 1000)
  // 0.
  assert.ok(r.libres0 >= 69 && r.libres0 <= 70, `100 s menos los 30 del informe (${r.libres0})`)
  // 4.
  assert.ok(r.libres4 >= 99 && r.libres4 <= 100, `le deja a la parte dinamica sus 60 s mas la reserva (${r.libres4})`)
  // 5.
  assert.deepEqual([h[3].ok, h[3].error, r.marca5], [true, null, true])
  // El informe parcial lo dice, con las que no alcanzaron (no la del tope propio).
  assert.deepEqual(r.sinTiempo, ['lento', 'rapido'])
  assert.deepEqual(r.notas, ['parcial: el tiempo del ciclo no alcanzo para lento, rapido (plazo del agente: 1000 s)'])

  // La PC: el plazo es lo que queda menos la salida del informe, nunca 0 (seria "sin plazo"), y va como argumento.
  assert.equal(AGENT_REPORT_RESERVE_MS, 180_000)
  assert.equal(agentBudgetSeconds(25 * 60_000), 1320)
  assert.equal(agentBudgetSeconds(180_999), 1)
  assert.equal(agentBudgetSeconds(10_000), 1)
  const src = fs.readFileSync(path.join(process.cwd(), 'src', 'main', 'lab-vm.ts'), 'utf8')
  assert.match(src, /`\$\{LAB_CONFIG\.guestIn\}\\\\\$\{LAB_AGENT_FILE\}`, String\(agentBudgetSeconds\(left\(\)\)\)\], left\(\)\)/)
})

/** Un instalador de Advanced Installer sintetico, con el formato medido en MVCI_PRO-J2534.exe (2026-12-02): el stub,
 *  los archivos, el indice (3 uint32, tamano, offset, largo del nombre, nombre UTF-16) y el pie de 74 bytes. */
function advancedInstaller(files: Array<{ name: string; cod: number; data: Buffer }>): { sample: Buffer; entries: Array<{ pos: number; off: number; size: number }>; foot: number } {
  const stub = Buffer.alloc(4096, 0x90)
  stub.write('MZ', 0, 'ascii')
  const parts: Buffer[] = [stub]
  let off = stub.length
  const placed: Array<{ name: string; cod: number; off: number; size: number }> = []
  for (const f of files) {
    const stored = Buffer.from(f.data)
    if (f.cod === 2) for (let i = 0; i < Math.min(512, stored.length); i++) stored[i] ^= 0xff
    parts.push(stored)
    placed.push({ name: f.name, cod: f.cod, off, size: stored.length })
    off += stored.length
  }
  const indexStart = off
  const entries: Array<{ pos: number; off: number; size: number }> = []
  for (const e of placed) {
    const name = Buffer.from(e.name, 'utf16le')
    const h = Buffer.alloc(24)
    ;[5, 12, e.cod, e.size, e.off, e.name.length].forEach((v, i) => h.writeUInt32LE(v, i * 4))
    entries.push({ pos: off, off: e.off, size: e.size })
    parts.push(h, name)
    off += 24 + name.length
  }
  const foot = Buffer.alloc(74)
  ;[0, off, placed.length, 100, off, indexStart, stub.length].forEach((v, i) => foot.writeUInt32LE(v, i * 4))
  foot.write('1914AF56DE394476B791719967346589', 28, 'ascii')
  foot.writeUInt32LE(0x263a, 60)
  foot.write('ADVINSTSFX', 64, 'ascii')
  parts.push(foot)
  return { sample: Buffer.concat(parts), entries, foot: off }
}

test('Contenido de un instalador de Advanced Installer (Read-AdvInst, Export-AdvInstEntrada, ConvertFrom-Lista7z y la seccion de contenido reales)', () => {
  const cut = (from: string, to: string): string => {
    const a = LAB_AGENT_PS1.indexOf(from)
    const b = LAB_AGENT_PS1.indexOf(to, a)
    assert.ok(a >= 0 && b > a, `no esta el bloque ${from}`)
    return LAB_AGENT_PS1.slice(a, b)
  }
  const dir = path.join(temp, 'advinst')
  const fake = path.join(dir, 'falso7z')
  fs.mkdirSync(path.join(dir, 'out'), { recursive: true })
  fs.mkdirSync(fake, { recursive: true })
  const seven = Buffer.concat([Buffer.from('377abcaf271c0004', 'hex'), randomBytes(1500)])
  const zip = Buffer.concat([Buffer.from('504b0304', 'hex'), randomBytes(300)])
  const dll = Buffer.concat([Buffer.from('MZ'), randomBytes(200)])
  const ini = Buffer.from('﻿[GeneralOptions]\r\n', 'utf16le')
  const good = advancedInstaller([
    { name: '1033.dll', cod: 0, data: dll },
    { name: '72B24DB\\FILES.7z', cod: 2, data: seven },
    { name: 'extra.zip', cod: 0, data: zip },
    { name: 'MVCI PRO-J2534_2.2.1.ini', cod: 0, data: ini }
  ])
  const variant = (name: string, edit: (b: Buffer) => void): string => {
    const b = Buffer.from(good.sample)
    edit(b)
    const file = path.join(dir, `${name}.exe`)
    fs.writeFileSync(file, b)
    return file
  }
  const L = good.sample.length
  const files = {
    bueno: variant('bueno', () => {}),
    sinPie: variant('sin-pie', b => b.write('XDVINSTSFX', L - 10, 'ascii')),
    deMas: variant('de-mas', b => b.writeUInt32LE(5, L - 74 + 8)),
    deMenos: variant('de-menos', b => b.writeUInt32LE(3, L - 74 + 8)),
    fuera: variant('fuera', b => b.writeUInt32LE(good.entries[0].pos, good.entries[1].pos + 16)),
    nombreLargo: variant('nombre-largo', b => b.writeUInt32LE(9999, good.entries[0].pos + 20)),
    finCorrido: variant('fin-corrido', b => b.writeUInt32LE(good.foot - 2, L - 74 + 4))
  }
  // Cinco comprimidos anidados: se listan 4 (el tope) y el quinto queda anotado.
  const many = advancedInstaller([1, 2, 3, 4, 5].map(i => ({ name: `p${i}.7z`, cod: 2, data: Buffer.concat([Buffer.from('377abcaf271c0004', 'hex'), randomBytes(40)]) })))
  fs.writeFileSync(path.join(dir, 'cinco.exe'), many.sample)
  // 7-Zip falso: guarda una copia de lo que recibe (para ver que llega decodificado) y devuelve una lista fija.
  fs.writeFileSync(path.join(fake, '7z.cmd'), '@echo off\r\ncopy /y %3 "%~dp0visto%~x3" >nul\r\ntype "%~dp0lista%~x3.txt"\r\n')
  const slt7z = [
    '', '7-Zip 26.06 (x64) : Copyright (c) 1999-2026 Igor Pavlov : 2026-11-06', '', 'Listing archive: X', '', '--', 'Path = X', 'Type = 7z', 'Physical Size = 147862108', '',
    '----------', 'Path = versionInfo', 'Size = 132', 'Packed Size = 147858879', 'Attributes = A', 'Method = LZMA2:22', '',
    'Path = Installer\\J2534PageInstallerFORD.exe', 'Size = 21405184', 'Packed Size = ', 'Attributes = A', '',
    'Path = Config', 'Size = 0', 'Packed Size = 0', 'Attributes = D', ''
  ].join('\r\n')
  const sltZip = ['', 'Listing archive: Y', '', '--', 'Path = Y', 'Type = zip', '', '----------', 'Path = docs', 'Folder = +', 'Size = 0', '', 'Path = docs\\leeme.txt', 'Folder = -', 'Size = 10', ''].join('\r\n')
  fs.writeFileSync(path.join(fake, 'lista.7z.txt'), slt7z)
  fs.writeFileSync(path.join(fake, 'lista.zip.txt'), sltZip)
  fs.writeFileSync(path.join(dir, 'slt.txt'), slt7z)
  fs.writeFileSync(path.join(dir, 'slt-zip.txt'), sltZip)

  const header = cut('$PLAZO = 0', '$sinTiempo = New-Object') + '$sinTiempo = New-Object System.Collections.Generic.List[string]\n'
  const contenido = cut('  # Contenido: instaladores y comprimidos', "  } catch { Add-ErrorSeccion 'el contenido") + "  } catch { Add-ErrorSeccion 'el contenido (7-Zip o lessmsi)' $_ }\n"
  const json = (expr: string): string => `[Console]::Out.WriteLine($((${expr}) | ConvertTo-Json -Depth 6 -Compress))`
  const script = [
    "$ErrorActionPreference = 'Stop'",
    `$salida = '${path.join(dir, 'out')}'`,
    '$notas = New-Object System.Collections.Generic.List[string]',
    '$orden = $null',
    header,
    cut('function Limit-Text(', 'function Get-Entropy('),
    cut('<# Advanced Installer:', '$patrones = [ordered]@{'),
    '$LIM = @{ contenido = 200; nombre = 200 }',
    `$rutas = @{ '7z' = '${path.join(fake, '7z.cmd')}' }`,
    "function Add-ErrorSeccion([string]$seccion, $err) { $notas.Add('ERROR ' + $seccion + ': ' + $err.Exception.Message) }",
    'New-Item -ItemType Directory -Force $trabajo | Out-Null',
    `function Get-Muestra([string]$n) { return ,[IO.File]::ReadAllBytes((Join-Path '${dir}' ($n + '.exe'))) }`,
    'function Get-Leido([string]$n) { $r = Read-AdvInst (Get-Muestra $n); if ($null -eq $r) { return "null" }; return [ordered]@{ error = $r.error; entradas = @($r.entradas) } }',
    // 1. El indice.
    ...Object.keys(files).map(k => json(`[ordered]@{ caso = '${k}'; r = (Get-Leido '${path.basename(files[k as keyof typeof files], '.exe')}') }`)),
    // 2. Escribir cada entrada (decodificada) y su tipo; un codigo desconocido no se toca.
    '$b = Get-Muestra "bueno"; $leido = Read-AdvInst $b; $tipos = @()',
    `for ($i = 0; $i -lt $leido.entradas.Count; $i++) { $tipos += [string](Export-AdvInstEntrada $b $leido.entradas[$i] (Join-Path '${dir}' ('export' + $i + '.bin'))) }`,
    // El .zip esta tal cual: con un codigo desconocido no se toca aunque su firma sea de un comprimido.
    '$raro = $leido.entradas[2]; $raro.cod = 1',
    json(`[ordered]@{ tipos = $tipos; codRaro = [string](Export-AdvInstEntrada $b $raro (Join-Path '${dir}' 'raro.bin')) }`),
    // 3. La lista de 7-Zip (formato medido; CRLF; carpetas de 7z y de ZIP afuera) y su tope.
    json(`[ordered]@{ l7z = @(ConvertFrom-Lista7z ([IO.File]::ReadAllText('${path.join(dir, 'slt.txt')}')) 200); lzip = @(ConvertFrom-Lista7z ([IO.File]::ReadAllText('${path.join(dir, 'slt-zip.txt')}')) 200); tope = @(ConvertFrom-Lista7z ([IO.File]::ReadAllText('${path.join(dir, 'slt.txt')}')) 1).Count; nada = @(ConvertFrom-Lista7z 'sin lista' 200).Count }`),
    // 4. La seccion de contenido real.
    'function Invoke-Contenido([string]$n) {',
    '  $plano = Get-Muestra $n; $nombre = $n + ".exe"; $q = "x"; $tipo = $null; $pe = [ordered]@{ maquina = "x86" }',
    '  $notas.Clear(); $herramientas.Clear()',
    contenido,
    '  $resto = @(Get-ChildItem -LiteralPath (Join-Path $trabajo "advinst") -Force -ErrorAction SilentlyContinue).Count',
    '  return [ordered]@{ contenido = $(if ($null -eq $contenido) { "null" } else { @($contenido) }); notas = @($notas); herramientas = @($herramientas | ForEach-Object { $_.nombre + ":" + $_.ok }); resto = $resto }',
    '}',
    json("Invoke-Contenido 'bueno'"),
    `Copy-Item '${path.join(fake, 'visto.7z')}' '${path.join(fake, 'visto-bueno.7z')}'`,
    json("Invoke-Contenido 'cinco'"),
    json("Invoke-Contenido 'de-menos'"),
    json("Invoke-Contenido 'sin-pie'")
  ].join('\n')
  fs.writeFileSync(path.join(dir, 'advinst.ps1'), '﻿' + script, 'utf8')
  const run = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(dir, 'advinst.ps1')], { encoding: 'utf8', timeout: 90_000 })
  assert.equal(run.status, 0, run.stderr)
  const out = run.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line))

  // 1. El indice: entradas con nombre, tamano, offset y codigo; sin pie, null; cualquier cosa que no cierre, nada y el motivo.
  const byCase = Object.fromEntries(out.slice(0, 7).map(o => [o.caso, o.r]))
  assert.equal(byCase.bueno.error, null)
  assert.deepEqual(byCase.bueno.entradas.map((e: { nombre: string }) => e.nombre), ['1033.dll', '72B24DB\\FILES.7z', 'extra.zip', 'MVCI PRO-J2534_2.2.1.ini'])
  assert.deepEqual(byCase.bueno.entradas.map((e: { tamano: number; offset: number; cod: number }) => [e.tamano, e.offset, e.cod]), [
    [dll.length, good.entries[0].off, 0], [seven.length, good.entries[1].off, 2], [zip.length, good.entries[2].off, 0], [ini.length, good.entries[3].off, 0]
  ])
  assert.equal(byCase.sinPie, 'null', 'sin "ADVINSTSFX" al final no es Advanced Installer')
  assert.deepEqual([byCase.deMas.error, byCase.deMas.entradas], ['el indice se corta en la entrada 4', []])
  assert.deepEqual([byCase.deMenos.error, byCase.deMenos.entradas], ['el indice no termina donde dice el pie', []])
  assert.deepEqual([byCase.fuera.error, byCase.fuera.entradas], ['la entrada 1 sale de los datos', []])
  assert.deepEqual([byCase.nombreLargo.error, byCase.nombreLargo.entradas], ['nombre invalido en la entrada 0', []])
  assert.deepEqual([byCase.finCorrido.error, byCase.finCorrido.entradas], ['nombre invalido en la entrada 3', []])

  // 2. Lo que se escribe es el comprimido original (el XOR deshecho solo en los primeros 512 bytes); lo demas no se escribe.
  assert.deepEqual(out[7].tipos, ['', '7z', 'zip', ''])
  assert.equal(out[7].codRaro, '', 'un codigo desconocido no se decodifica ni se escribe')
  assert.ok(fs.readFileSync(path.join(dir, 'export1.bin')).equals(seven), 'el .7z decodificado es identico al original')
  assert.ok(fs.readFileSync(path.join(dir, 'export2.bin')).equals(zip))
  assert.deepEqual(['export0.bin', 'export3.bin', 'raro.bin'].map(f => fs.existsSync(path.join(dir, f))), [false, false, false])

  // 3. La lista de 7-Zip: solo archivos, con su tamano.
  assert.deepEqual(out[8].l7z, [{ ruta: 'versionInfo', tamano: 132 }, { ruta: 'Installer\\J2534PageInstallerFORD.exe', tamano: 21405184 }])
  assert.deepEqual(out[8].lzip, [{ ruta: 'docs\\leeme.txt', tamano: 10 }])
  assert.deepEqual([out[8].tope, out[8].nada], [1, 0])

  // 4. La seccion: el indice y, adentro de cada comprimido, sus archivos; 7-Zip recibe el comprimido ya decodificado.
  const [bueno, cinco, roto, normal] = out.slice(9)
  assert.deepEqual(bueno.contenido, [
    { ruta: '1033.dll', tamano: dll.length },
    { ruta: '72B24DB\\FILES.7z', tamano: seven.length },
    { ruta: 'extra.zip', tamano: zip.length },
    { ruta: 'MVCI PRO-J2534_2.2.1.ini', tamano: ini.length },
    { ruta: '72B24DB\\FILES.7z\\versionInfo', tamano: 132 },
    { ruta: '72B24DB\\FILES.7z\\Installer\\J2534PageInstallerFORD.exe', tamano: 21405184 },
    { ruta: 'extra.zip\\docs\\leeme.txt', tamano: 10 }
  ])
  assert.deepEqual(bueno.notas, ['L2: instalador de Advanced Installer (su indice lo lee el agente: DIE no lo reconoce y 7-Zip no lo abre): 4 archivos; listados por dentro con 7-Zip: 72B24DB\\FILES.7z, extra.zip'])
  assert.deepEqual(bueno.herramientas, ['7z:True', '7z:True'])
  assert.equal(bueno.resto, 0, 'lo extraido se borra')
  assert.ok(fs.readFileSync(path.join(fake, 'visto-bueno.7z')).equals(seven), '7-Zip recibe el .7z decodificado')
  assert.ok(fs.readFileSync(path.join(fake, 'visto.zip')).equals(zip))
  assert.equal(cinco.herramientas.length, 4, 'hasta 4 comprimidos por dentro (el informe guarda hasta 10 herramientas)')
  assert.match(cinco.notas[0], /: 5 archivos; listados por dentro con 7-Zip: p1\.7z, p2\.7z, p3\.7z, p4\.7z; sin listar \(tope\): p5\.7z$/)
  assert.equal(cinco.contenido.length, 5 + 4 * 2)
  assert.equal(roto.contenido, 'null', 'un indice que no cierra no da contenido')
  assert.deepEqual(roto.notas, ['L2: tiene el pie de Advanced Installer (ADVINSTSFX), pero su indice no se reconoce: el indice no termina donde dice el pie'])
  assert.deepEqual([normal.contenido, normal.notas, normal.herramientas], ['null', [], []], 'un PE comun: ni nota ni 7-Zip')
})
