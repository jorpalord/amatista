// Banco de pruebas, L1 (docs/_experiments/banco-de-pruebas/L1.md): el ciclo de la VM del laboratorio, desde main.
//
// La VM la arma L0 (scripts/lab/crear-vm.ps1): "amatista-lab", snapshot "limpio" con el estado guardado, sin red, un
// usuario "lab" con la clave cifrada con DPAPI en D:\AMATISTA\lab\credencial-vm.txt.
//
// Reglas del ciclo (PLAN.md, seccion 5):
//  - Uno a la vez. Empieza y termina SIEMPRE en el snapshot limpio, tambien si algo falla o pasa el tope de tiempo.
//  - Entra solo la muestra cifrada (AMLAB1), el agente y la orden. Sale solo C:\lab\out\informe.json, con tope de
//    tamano, y se valida con su esquema (src/shared/lab.ts). Lo demas no sale.
//  - La clave de la VM nunca va en una linea de comandos: se descifra con DPAPI (PowerShell, por la salida estandar)
//    y a VBoxManage le llega por un archivo temporal en una carpeta solo del usuario, que se borra al terminar.
//  - VBoxManage se corre sin shell, con argumentos en lista.
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { getAppDataSubdir } from './app-paths'
import { LAB_AGENT_FILE, LAB_AGENT_PS1 } from './lab-agent'
import { samplePath, sampleKeys, listSamples, type QuarantineOptions } from './lab-quarantine'
import {
  DEFAULT_CYCLE_TIMEOUT_MS,
  MAX_REPORT_BYTES,
  parseLabReportBytes,
  type LabCycleResult,
  type LabStatus
} from '../shared/lab'

export const LAB_CONFIG = {
  root: process.env.AMATISTA_LAB_ROOT?.trim() || 'D:\\AMATISTA\\lab',
  vm: 'amatista-lab',
  snapshot: 'limpio',
  user: 'lab',
  vboxManage: path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Oracle', 'VirtualBox', 'VBoxManage.exe'),
  guestIn: 'C:\\lab\\in',
  guestOut: 'C:\\lab\\out'
}

const labPath = (...parts: string[]): string => path.join(LAB_CONFIG.root, ...parts)

class LabTimeoutError extends Error {}

/** Cuanto se espera que la VM responda a guestcontrol despues de arrancarla (retoma en unos 3 s; ver L2.md). */
export const GUEST_READY_MS = 90_000

interface RunResult {
  code: number
  stdout: string
  stderr: string
}

/** Corre un programa sin shell, con tope de tiempo (mata el proceso al pasarse). */
function runProcess(file: string, args: string[], options: { timeoutMs: number; env?: NodeJS.ProcessEnv; input?: string }): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { windowsHide: true, env: options.env ?? process.env, stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    let done = false
    const timer = setTimeout(() => {
      if (done) return
      done = true
      child.kill()
      reject(new LabTimeoutError(`tope de tiempo: ${path.basename(file)} ${args[0] ?? ''}`))
    }, Math.max(1, options.timeoutMs))
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('error', error => {
      if (done) return
      done = true
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', code => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve({ code: code ?? -1, stdout, stderr })
    })
    child.stdin.end(options.input ?? '')
  })
}

function vboxEnv(): NodeJS.ProcessEnv {
  return { ...process.env, VBOX_USER_HOME: labPath('virtualbox') }
}

async function vbox(args: string[], timeoutMs: number, allowFail = false): Promise<RunResult> {
  const result = await runProcess(LAB_CONFIG.vboxManage, args, { timeoutMs, env: vboxEnv() })
  if (result.code !== 0 && !allowFail) {
    throw new Error(`VBoxManage ${args[0]} ${args[1] ?? ''} fallo (${result.code}): ${result.stderr.trim().split(/\r?\n/).slice(-3).join(' ')}`)
  }
  return result
}

async function vmInfo(timeoutMs = 30_000): Promise<Record<string, string> | null> {
  const result = await vbox(['showvminfo', LAB_CONFIG.vm, '--machinereadable'], timeoutMs, true)
  if (result.code !== 0) return null
  const info: Record<string, string> = {}
  for (const line of result.stdout.split(/\r?\n/)) {
    const match = /^"?([^"=]+)"?=(.*)$/.exec(line)
    if (match) info[match[1]] = match[2].replace(/^"|"$/g, '')
  }
  return info
}

let cachedPassword: string | null = null

/** La clave del usuario "lab" de la VM, descifrada con DPAPI (el mismo usuario de Windows que la cifro en L0). */
async function labPassword(): Promise<string> {
  if (cachedPassword) return cachedPassword
  const script = [
    '$ErrorActionPreference = "Stop"',
    '$s = Get-Content -LiteralPath $env:AMATISTA_LAB_CRED | ConvertTo-SecureString',
    '$b = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($s)',
    'try { [Console]::Out.Write([Runtime.InteropServices.Marshal]::PtrToStringBSTR($b)) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b) }'
  ].join('; ')
  const result = await runProcess('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    timeoutMs: 30_000,
    env: { ...process.env, AMATISTA_LAB_CRED: labPath('credencial-vm.txt') }
  })
  if (result.code !== 0 || !result.stdout) throw new Error('No se pudo leer la clave de la VM (credencial-vm.txt). Hay que rehacer la VM (L0).')
  cachedPassword = result.stdout
  return cachedPassword
}

/** Corre `fn` con un archivo temporal que tiene la clave (carpeta solo del usuario) y lo borra siempre. */
async function withPasswordFile<T>(fn: (file: string) => Promise<T>): Promise<T> {
  const dir = labPath('tmp')
  mkdirSync(dir, { recursive: true })
  const file = path.join(dir, `${randomUUID()}.txt`)
  writeFileSync(file, await labPassword(), { mode: 0o600 })
  try {
    return await fn(file)
  } finally {
    rmSync(file, { force: true })
  }
}

function guestArgs(command: string, passwordFile: string): string[] {
  return ['guestcontrol', LAB_CONFIG.vm, command, `--username=${LAB_CONFIG.user}`, `--passwordfile=${passwordFile}`]
}

async function guestRun(program: string, args: string[], timeoutMs: number, allowFail = false): Promise<RunResult> {
  return withPasswordFile(file => vbox([...guestArgs('run', file), `--timeout=${Math.max(1000, timeoutMs - 2000)}`, '--wait-stdout', '--wait-stderr', '--', program, ...args], timeoutMs, allowFail))
}

/** Una carpeta con la barra final: para VirtualBox 7.2 significa "adentro de esta carpeta". */
export function intoFolder(dir: string): string {
  return dir.endsWith('\\') ? dir : `${dir}\\`
}

async function guestCopyTo(hostFiles: string[], guestDir: string, timeoutMs: number): Promise<void> {
  // Con barra final: "adentro de esta carpeta" (sin ella, VirtualBox 7.2 rechaza una carpeta que ya existe).
  await withPasswordFile(file => vbox([...guestArgs('copyto', file), `--target-directory=${intoFolder(guestDir)}`, ...hostFiles], timeoutMs))
}

async function guestCopyFrom(guestFile: string, hostDir: string, timeoutMs: number): Promise<void> {
  await withPasswordFile(file => vbox([...guestArgs('copyfrom', file), `--target-directory=${intoFolder(hostDir)}`, guestFile], timeoutMs))
}

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

/** Apaga (si hace falta) y vuelve al snapshot limpio. Devuelve si quedo apagada/guardada y en el snapshot. */
async function restoreClean(): Promise<boolean> {
  try {
    // Si el ciclo se corto en medio de una transicion (arrancando, guardando), el primer "poweroff" se rechaza: se
    // reintenta hasta que la VM llegue a un estado estable (tope 120 s).
    const stopped = ['poweroff', 'aborted', 'saved']
    let info = await vmInfo()
    for (let i = 0; i < 120 && info && !stopped.includes(info.VMState); i++) {
      await vbox(['controlvm', LAB_CONFIG.vm, 'poweroff'], 60_000, true)
      await sleep(1000)
      info = await vmInfo()
    }
    if (!info || !stopped.includes(info.VMState)) return false
    await vbox(['snapshot', LAB_CONFIG.vm, 'restore', LAB_CONFIG.snapshot], 120_000)
    info = await vmInfo()
    return Boolean(info && info.VMState === 'saved' && info.CurrentSnapshotName === LAB_CONFIG.snapshot)
  } catch {
    return false
  }
}

export async function labStatus(): Promise<LabStatus> {
  const vboxInstalled = existsSync(LAB_CONFIG.vboxManage)
  if (!vboxInstalled) return { vboxInstalled, vmExists: false, vmState: null, cleanSnapshot: false, busy: running }
  const info = await vmInfo()
  if (!info) return { vboxInstalled, vmExists: false, vmState: null, cleanSnapshot: false, busy: running }
  const snapshots = await vbox(['snapshot', LAB_CONFIG.vm, 'list', '--machinereadable'], 30_000, true)
  const cleanSnapshot = new RegExp(`SnapshotName[^=]*="${LAB_CONFIG.snapshot}"`).test(snapshots.stdout)
  return { vboxInstalled, vmExists: true, vmState: info.VMState ?? null, cleanSnapshot, busy: running }
}

let running = false

export interface CycleOptions {
  timeoutMs?: number
  quarantine?: QuarantineOptions
}

/**
 * El ciclo vacio (L1): snapshot limpio -> arrancar -> copiar agente, orden y muestra cifrada -> el agente descifra y
 * escribe el informe -> sacar SOLO el informe -> validarlo -> apagar y volver al snapshot limpio.
 */
export async function runLabCycle(sha256: string, options: CycleOptions = {}): Promise<LabCycleResult> {
  const started = Date.now()
  if (running) return { status: 'busy', sha256, error: 'Ya hay un ciclo en curso.', durationMs: 0, restored: false }
  running = true
  const timeoutMs = options.timeoutMs ?? DEFAULT_CYCLE_TIMEOUT_MS
  const deadline = started + timeoutMs
  const left = (): number => {
    const ms = deadline - Date.now()
    if (ms <= 0) throw new LabTimeoutError('se paso el tope de tiempo del ciclo')
    return ms
  }
  const runDir = labPath('tmp', `ciclo-${randomUUID()}`)
  let result: Omit<LabCycleResult, 'restored' | 'durationMs'>
  try {
    if (!listSamples(options.quarantine).some(sample => sample.sha256 === sha256)) throw new Error('la muestra no esta en la cuarentena')
    const encrypted = samplePath(sha256, options.quarantine?.dir)
    const keys = sampleKeys(sha256, options.quarantine)
    const name = listSamples(options.quarantine).find(sample => sample.sha256 === sha256)!.name

    // 1 y 2. Desde el snapshot limpio, hasta que responda (Guest Additions y el usuario lab). Un estado guardado puede
    // dejar guestcontrol rechazando toda sesion (medido en L2); si no responde en GUEST_READY_MS se apaga, se vuelve al
    // snapshot y se arranca otra vez, una sola vez.
    let ready = false
    for (let attempt = 1; attempt <= 2 && !ready; attempt++) {
      if (!(await restoreClean())) throw new Error('la VM no pudo volver al snapshot limpio antes de empezar')
      await vbox(['startvm', LAB_CONFIG.vm, '--type=headless'], Math.min(left(), 120_000))
      const readyBy = Date.now() + GUEST_READY_MS
      while (Date.now() < readyBy) {
        const probe = await guestRun('C:\\Windows\\System32\\cmd.exe', ['/c', 'ver'], Math.min(left(), 30_000), true).catch(error => {
          if (error instanceof LabTimeoutError && deadline - Date.now() <= 0) throw error
          return null
        })
        if (probe && probe.code === 0 && /\d+\.\d+\.\d+/.test(probe.stdout)) {
          ready = true
          break
        }
        left()
        await sleep(1000)
      }
    }
    if (!ready) throw new Error(`la VM no respondio a guestcontrol en ${GUEST_READY_MS / 1000} s, ni al arrancarla otra vez`)
    // 3. Entra: el agente, la orden (con las claves) y la muestra CIFRADA.
    mkdirSync(runDir, { recursive: true })
    const agent = path.join(runDir, LAB_AGENT_FILE)
    const order = path.join(runDir, 'orden.json')
    writeFileSync(agent, LAB_AGENT_PS1, 'utf8')
    writeFileSync(order, JSON.stringify({ sha256, nombre: name, enc: keys.enc.toString('hex'), mac: keys.mac.toString('hex') }), { mode: 0o600 })
    const sampleCopy = path.join(runDir, 'muestra.amlab')
    writeFileSync(sampleCopy, readFileSync(encrypted))
    await guestCopyTo([agent, order, sampleCopy], LAB_CONFIG.guestIn, Math.min(left(), 300_000))
    rmSync(order, { force: true })
    // 4. El agente.
    await guestRun('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', `${LAB_CONFIG.guestIn}\\${LAB_AGENT_FILE}`], left())
    // 5. Sale SOLO el informe, con tope de tamano, y se valida.
    const outDir = path.join(runDir, 'salida')
    mkdirSync(outDir, { recursive: true })
    await guestCopyFrom(`${LAB_CONFIG.guestOut}\\informe.json`, outDir, Math.min(left(), 120_000))
    const reportFile = path.join(outDir, 'informe.json')
    if (!existsSync(reportFile)) throw new Error('la VM no devolvio el informe')
    if (statSync(reportFile).size > MAX_REPORT_BYTES) {
      result = { status: 'invalid-report', sha256, error: `el informe supera ${MAX_REPORT_BYTES} bytes` }
    } else {
      const parsed = parseLabReportBytes(readFileSync(reportFile), sha256)
      if (parsed.ok) {
        const reportsDir = getAppDataSubdir('lab', 'informes')
        writeFileSync(path.join(reportsDir, `${sha256}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`), JSON.stringify(parsed.report, null, 2))
        result = { status: 'ok', sha256, report: parsed.report }
      } else {
        result = { status: 'invalid-report', sha256, error: parsed.error }
      }
    }
  } catch (error) {
    result = {
      status: error instanceof LabTimeoutError ? 'timeout' : 'error',
      sha256,
      error: error instanceof Error ? error.message : String(error)
    }
  } finally {
    rmSync(runDir, { recursive: true, force: true })
  }
  let restored = false
  try {
    restored = await restoreClean()
  } finally {
    running = false
  }
  return { ...result, durationMs: Date.now() - started, restored }
}
