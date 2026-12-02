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
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { getAppDataSubdir } from './app-paths'
import { LAB_AGENT_FILE, LAB_AGENT_PS1 } from './lab-agent'
import { summarizePcap } from './lab-net'
import { samplePath, sampleKeys, listSamples, type QuarantineOptions } from './lab-quarantine'
import {
  DEFAULT_CYCLE_TIMEOUT_MS,
  MAX_REPORT_BYTES,
  MAX_RUN_SECONDS,
  parseLabReportBytes,
  validateLabReport,
  validateNetTrace,
  type LabNetTrace,
  type LabReportRecord,
  type LabReportSummary,
  type LabCycleResult,
  type LabStatus
} from '../shared/lab'

export const LAB_CONFIG = {
  root: process.env.AMATISTA_LAB_ROOT?.trim() || 'D:\\AMATISTA\\lab',
  vm: 'amatista-lab',
  snapshot: 'limpio',
  /** L4: hijo de "limpio" con la placa en la red INTERNA de VirtualBox (sin DHCP, sin otras VMs, sin ruta afuera). */
  snapshotNet: 'limpio-red',
  simulatedNet: 'amatista-sim',
  simulatedSubnet: '10.66.0',
  user: 'lab',
  vboxManage: path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Oracle', 'VirtualBox', 'VBoxManage.exe'),
  guestIn: 'C:\\lab\\in',
  guestOut: 'C:\\lab\\out'
}

const labPath = (...parts: string[]): string => path.join(LAB_CONFIG.root, ...parts)

export class LabTimeoutError extends Error {}

/** Cuanto se espera que la VM responda a guestcontrol despues de arrancarla (retoma en unos 3 s; ver L2.md). */
export const GUEST_READY_MS = 90_000
/** L4: "limpio-red" se toma con la VM apagada (un estado guardado con la placa en la red interna dejaba guestcontrol
 *  rechazando sesiones, 3 de 3): arranca en frio, unos 50 s con 1 nucleo hasta el inicio de sesion. */
export const GUEST_READY_COLD_MS = 300_000
/** Con arranque en frio, ademas de guestcontrol hay que esperar a que inicie sesion lab (la muestra corre en su escritorio). */
export const GUEST_LOGON_MS = 180_000

export interface RunResult {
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

/**
 * El entorno para un powershell.exe (Windows PowerShell 5.1) hijo, SIN el PSModulePath heredado. Si Amatista arranca
 * desde PowerShell 7 (pwsh; asi lanza todo Codex), hereda un PSModulePath con los modulos de PS7 primero, y 5.1 no puede
 * cargar su Microsoft.PowerShell.Security: ConvertTo-SecureString falla y la clave de la VM no se lee (medido 2026-12-01,
 * tres ciclos "la VM no respondio" con la VM sana). Sin la variable, 5.1 arma la suya por defecto.
 */
export function windowsPowerShellEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(base)) if (key.toUpperCase() !== 'PSMODULEPATH') env[key] = value
  return env
}

/** Lee una credencial DPAPI (ConvertFrom-SecureString) con powershell.exe; el error trae lo que dijo PowerShell. */
export async function readDpapiCredential(file: string, base: NodeJS.ProcessEnv = process.env): Promise<string> {
  const script = [
    '$ErrorActionPreference = "Stop"',
    '$s = Get-Content -LiteralPath $env:AMATISTA_LAB_CRED | ConvertTo-SecureString',
    '$b = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($s)',
    'try { [Console]::Out.Write([Runtime.InteropServices.Marshal]::PtrToStringBSTR($b)) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b) }'
  ].join('; ')
  const result = await runProcess('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    timeoutMs: 30_000,
    env: { ...windowsPowerShellEnv(base), AMATISTA_LAB_CRED: file }
  })
  if (result.code !== 0 || !result.stdout) {
    const detail = result.stderr.split(/\r?\n/).map(line => line.trim()).filter(Boolean).slice(0, 2).join(' ')
    throw new Error(`No se pudo leer la clave de la VM (${path.basename(file)}): ${detail || `powershell.exe devolvio ${result.code}`}`)
  }
  return result.stdout
}

/** La clave del usuario "lab" de la VM, descifrada con DPAPI (el mismo usuario de Windows que la cifro en L0). */
async function labPassword(): Promise<string> {
  if (cachedPassword) return cachedPassword
  cachedPassword = await readDpapiCredential(labPath('credencial-vm.txt'))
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

/**
 * Que significa un intento de `cmd /c ver` por guestcontrol mientras se espera a la VM. Antes el ciclo descartaba
 * cualquier error del intento y, a los 90 s, decia solo "no respondio" (medido 2026-12-01: tres ciclos fallaron asi con
 * la VM sana -- verificar-vm 21/21 antes y despues -- y la causa se perdio). Ahora:
 *  - lista: VBoxManage termino bien y la salida trae la version de Windows;
 *  - todavia no: un tope del intento o un error de VBoxManage (la VM arrancando); se sigue esperando, guardando el ultimo;
 *  - falla de la PC: cualquier otra excepcion ANTES de llegar a VirtualBox (la clave de la VM, el archivo temporal,
 *    VBoxManage que no arranca). Se repetiria igual: se corta en el acto, con su motivo.
 */
export function probeVerdict(result: RunResult | null, failure: unknown): { ready: boolean; error: string | null; hostFailure: boolean } {
  const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim().slice(0, 300)
  if (failure !== null && failure !== undefined) {
    if (failure instanceof LabTimeoutError) return { ready: false, error: oneLine(failure.message), hostFailure: false }
    return { ready: false, error: oneLine(failure instanceof Error ? failure.message : String(failure)) || 'error sin mensaje', hostFailure: true }
  }
  if (!result) return { ready: false, error: 'sin resultado', hostFailure: false }
  if (result.code === 0 && /\d+\.\d+\.\d+/.test(result.stdout)) return { ready: true, error: null, hostFailure: false }
  const detail = result.stderr.trim().split(/\r?\n/).filter(Boolean).slice(-2).join(' ') || result.stdout.trim().split(/\r?\n/).slice(-1)[0] || ''
  return { ready: false, error: oneLine(`VBoxManage devolvio ${result.code}${detail ? `: ${detail}` : ''}`), hostFailure: false }
}

/** Lo que la PC se guarda despues del agente: sacar el informe (tope 120 s) y un margen. */
export const AGENT_REPORT_RESERVE_MS = 180_000

/** El plazo del agente en segundos: lo que le queda al ciclo menos la salida del informe; al menos 1 (0 seria "sin plazo"). */
export function agentBudgetSeconds(leftMs: number): number {
  return Math.max(1, Math.floor((leftMs - AGENT_REPORT_RESERVE_MS) / 1000))
}

/**
 * Espera a que la VM conteste por guestcontrol hasta `readyBy`, un intento por segundo. Devuelve si quedo lista, el
 * ultimo error visto (para el mensaje final) y, si fue una falla de la PC, su motivo: con esa se corta en el acto en vez
 * de gastar los 90 s (dos veces) repitiendo algo que no va a cambiar. Pasado `deadline` (el tope del ciclo) tira
 * LabTimeoutError. `now` y `pause` se inyectan solo para probarla sin VirtualBox.
 */
export async function waitForGuest(
  probe: () => Promise<RunResult>,
  readyBy: number,
  deadline: number,
  now: () => number = Date.now,
  pause: (ms: number) => Promise<void> = sleep
): Promise<{ ready: boolean; lastError: string | null; hostFailure: string | null }> {
  let lastError: string | null = null
  while (now() < readyBy) {
    let result: RunResult | null = null
    let failure: unknown = null
    try {
      result = await probe()
    } catch (error) {
      if (error instanceof LabTimeoutError && deadline - now() <= 0) throw error
      failure = error
    }
    const verdict = probeVerdict(result, failure)
    if (verdict.ready) return { ready: true, lastError, hostFailure: null }
    lastError = verdict.error
    if (verdict.hostFailure) return { ready: false, lastError, hostFailure: verdict.error }
    if (deadline - now() <= 0) throw new LabTimeoutError('se paso el tope de tiempo del ciclo')
    await pause(1000)
  }
  return { ready: false, lastError, hostFailure: null }
}

/**
 * L4: la placa de red tiene que ser EXACTAMENTE la esperada antes de que entre una muestra (falla cerrada). Sin red
 * simulada: ninguna placa (como desde L0). Con red simulada: solo la 1, en la red interna del laboratorio, con el cable
 * conectado. Un "limpio-red" mal armado (por ejemplo con NAT) nunca le da internet a una muestra.
 */
export function nicProblem(info: Record<string, string>, simulated: boolean): string | null {
  for (let i = 1; i <= 8; i++) {
    const nic = info[`nic${i}`] ?? 'none'
    if (simulated && i === 1) {
      if (nic !== 'intnet') return `la placa 1 es "${nic}", no la red interna del laboratorio`
      if (info.intnet1 !== LAB_CONFIG.simulatedNet) return `la placa 1 esta en la red interna "${info.intnet1 ?? ''}", no en "${LAB_CONFIG.simulatedNet}"`
      continue
    }
    if (nic !== 'none') return `la placa ${i} es "${nic}" y tendria que no existir`
  }
  return null
}

/** L4: en la red interna del laboratorio no puede haber nadie mas (ni un servidor DHCP de VirtualBox ni otra VM). */
async function simulatedNetProblem(): Promise<string | null> {
  const dhcp = await vbox(['list', 'dhcpservers'], 30_000, true)
  if (new RegExp(`NetworkName:\\s+${LAB_CONFIG.simulatedNet}\\b`).test(dhcp.stdout)) return `hay un servidor DHCP de VirtualBox en "${LAB_CONFIG.simulatedNet}"`
  const vms = await vbox(['list', 'vms'], 30_000, true)
  for (const match of vms.stdout.matchAll(/^"(.+)" \{[0-9a-f-]+\}$/gm)) {
    if (match[1] === LAB_CONFIG.vm) continue
    const other = await vbox(['showvminfo', match[1], '--machinereadable'], 30_000, true)
    if (new RegExp(`^intnet\\d+="${LAB_CONFIG.simulatedNet}"$`, 'm').test(other.stdout)) return `la VM "${match[1]}" tambien esta en "${LAB_CONFIG.simulatedNet}"`
  }
  return null
}

/** Apaga (si hace falta) y vuelve al snapshot limpio. Devuelve si quedo apagada/guardada y en el snapshot. */
async function restoreClean(snapshot: string = LAB_CONFIG.snapshot): Promise<boolean> {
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
    // Despues de cortar un guestcontrol por tiempo, la VM puede seguir bloqueada por esa sesion unos segundos y la
    // restauracion falla (medido en L4: la VM quedo en "limpio-red"). Se reintenta.
    for (let i = 0; i < 5; i++) {
      const restore = await vbox(['snapshot', LAB_CONFIG.vm, 'restore', snapshot], 120_000, true)
      if (restore.code === 0) break
      await sleep(3000)
    }
    info = await vmInfo()
    // "limpio" guarda el estado (retoma en segundos); "limpio-red" esta apagado (arranca en frio, L4).
    return Boolean(info && (info.VMState === 'saved' || info.VMState === 'poweroff') && info.CurrentSnapshotName === snapshot)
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
  /**
   * L3: ejecutar la muestra (sin red) durante `seconds`. Es una APROBACION DURA: quien llama ya la pidio
   * (ipc-lab.ts, confirmExecution). Sin esto, el ciclo solo hace el analisis estatico.
   */
  execute?: { seconds: number; simulatedNet?: boolean }
}

/** Una captura valida: PNG (firma), con tope de tamano. */
export function isValidScreenshot(bytes: Buffer): boolean {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  return bytes.length > png.length && bytes.length <= MAX_SCREENSHOT_BYTES && bytes.subarray(0, 8).equals(png)
}
export const MAX_SCREENSHOT_BYTES = 2 * 1024 * 1024
/** Cada cuanto se captura la pantalla de la VM mientras corre la muestra, y cuantas como maximo. */
export const SCREENSHOT_EVERY_MS = 15_000
export const MAX_SCREENSHOTS = 8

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
  const screenshots: string[] = []
  // L4: la captura de la placa (solo con red simulada) y el registro, que se guarda DESPUES de apagar la VM (recien ahi
  // la captura esta completa).
  let netTrace: string | null = null
  let pendingRecord: LabReportRecord | null = null
  let result: Omit<LabCycleResult, 'restored' | 'durationMs'>
  try {
    if (!listSamples(options.quarantine).some(sample => sample.sha256 === sha256)) throw new Error('la muestra no esta en la cuarentena')
    const encrypted = samplePath(sha256, options.quarantine?.dir)
    const keys = sampleKeys(sha256, options.quarantine)
    const name = listSamples(options.quarantine).find(sample => sample.sha256 === sha256)!.name

    // 1 y 2. Desde el snapshot limpio, hasta que responda (Guest Additions y el usuario lab). Un estado guardado puede
    // dejar guestcontrol rechazando toda sesion (medido en L2); si no responde en GUEST_READY_MS se apaga, se vuelve al
    // snapshot y se arranca otra vez, una sola vez.
    // L4: con red simulada (otra aprobacion dura, pedida junto con la de ejecutar) arranca desde "limpio-red".
    const simulated = Boolean(options.execute?.simulatedNet)
    const startSnapshot = simulated ? LAB_CONFIG.snapshotNet : LAB_CONFIG.snapshot
    if (simulated) {
      const problem = await simulatedNetProblem()
      if (problem) throw new Error(`la red simulada no esta aislada: ${problem}`)
    }
    let ready = false
    let lastProbeError: string | null = null
    let hostFailure: string | null = null
    for (let attempt = 1; attempt <= 2 && !ready && !hostFailure; attempt++) {
      if (!(await restoreClean(startSnapshot))) throw new Error(`la VM no pudo volver al snapshot "${startSnapshot}" antes de empezar`)
      // Falla cerrada: la placa tiene que ser exactamente la esperada ANTES de arrancar con una muestra.
      const nic = nicProblem((await vmInfo()) ?? {}, simulated)
      if (nic) throw new Error(`la red de la VM no es la esperada: ${nic}`)
      await vbox(['startvm', LAB_CONFIG.vm, '--type=headless'], Math.min(left(), 120_000))
      if (simulated) {
        // La PC graba todo lo que sale de la placa (desde antes de que entre la muestra).
        netTrace = labPath('red', `${sha256}-${new Date().toISOString().replace(/[:.]/g, '-')}.pcap`)
        mkdirSync(path.dirname(netTrace), { recursive: true })
        await vbox(['controlvm', LAB_CONFIG.vm, 'nictracefile1', netTrace], 30_000)
        await vbox(['controlvm', LAB_CONFIG.vm, 'nictrace1', 'on'], 30_000)
      }
      const readyBy = Date.now() + (simulated ? GUEST_READY_COLD_MS : GUEST_READY_MS)
      const wait = await waitForGuest(() => guestRun('C:\\Windows\\System32\\cmd.exe', ['/c', 'ver'], Math.min(left(), 30_000), true), readyBy, deadline)
      ready = wait.ready
      lastProbeError = wait.lastError ?? lastProbeError
      hostFailure = wait.hostFailure
    }
    if (hostFailure) throw new Error(`no se pudo hablar con la VM desde la PC: ${hostFailure}`)
    if (!ready) throw new Error(`la VM no respondio a guestcontrol en ${(simulated ? GUEST_READY_COLD_MS : GUEST_READY_MS) / 1000} s, ni al arrancarla otra vez${lastProbeError ? `. Ultimo error: ${lastProbeError}` : ''}`)
    if (simulated) {
      // Arranque en frio: guestcontrol puede responder antes de que lab inicie sesion (y la muestra corre en su escritorio).
      const logonBy = Date.now() + GUEST_LOGON_MS
      let users = 0
      while (Date.now() < logonBy && users < 1) {
        const prop = await vbox(['guestproperty', 'get', LAB_CONFIG.vm, '/VirtualBox/GuestInfo/OS/LoggedInUsers'], 30_000, true)
        users = Number(/Value:\s*(\d+)/.exec(prop.stdout)?.[1] ?? 0)
        if (users < 1) { left(); await sleep(2000) }
      }
      if (users < 1) throw new Error(`el usuario lab no inicio sesion en ${GUEST_LOGON_MS / 1000} s`)
    }
    // 3. Entra: el agente, la orden (con las claves) y la muestra CIFRADA.
    mkdirSync(runDir, { recursive: true })
    const agent = path.join(runDir, LAB_AGENT_FILE)
    const order = path.join(runDir, 'orden.json')
    writeFileSync(agent, LAB_AGENT_PS1, 'utf8')
    const seconds = options.execute ? Math.max(5, Math.min(MAX_RUN_SECONDS, Math.round(options.execute.seconds))) : 0
    writeFileSync(order, JSON.stringify({ sha256, nombre: name, enc: keys.enc.toString('hex'), mac: keys.mac.toString('hex'), ejecutar: Boolean(options.execute), segundos: seconds, redSimulada: simulated }), { mode: 0o600 })
    const sampleCopy = path.join(runDir, 'muestra.amlab')
    writeFileSync(sampleCopy, readFileSync(encrypted))
    await guestCopyTo([agent, order, sampleCopy], LAB_CONFIG.guestIn, Math.min(left(), 300_000))
    rmSync(order, { force: true })
    // 4. El agente. Si se ejecuta la muestra (L3), la PC captura la pantalla de la VM desde afuera mientras tanto.
    // Con su plazo (lo que queda menos la salida del informe): reparte el tiempo y escribe el informe a tiempo, aunque
    // sea parcial. Antes, una muestra de 150 MB se paso del tope del ciclo y se perdio todo (medido 2026-12-02).
    const agentRun = guestRun('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', `${LAB_CONFIG.guestIn}\\${LAB_AGENT_FILE}`, String(agentBudgetSeconds(left()))], left())
    if (options.execute) {
      let finished = false
      void agentRun.finally(() => { finished = true }).catch(() => undefined)
      const shotsDir = getAppDataSubdir('lab', 'capturas')
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      for (let i = 0; i < MAX_SCREENSHOTS && !finished; i++) {
        await Promise.race([agentRun.catch(() => undefined), sleep(SCREENSHOT_EVERY_MS)])
        if (finished) break
        const file = path.join(shotsDir, `${sha256}-${stamp}-${String(i + 1).padStart(2, '0')}.png`)
        const shot = await vbox(['controlvm', LAB_CONFIG.vm, 'screenshotpng', file], 30_000, true).catch(() => null)
        if (shot && shot.code === 0 && existsSync(file) && isValidScreenshot(readFileSync(file))) screenshots.push(file)
        else rmSync(file, { force: true })
      }
    }
    await agentRun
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
        pendingRecord = {
          version: 1,
          sha256,
          fecha: new Date().toISOString(),
          durationMs: Date.now() - started,
          ejecutado: Boolean(options.execute),
          capturas: screenshots.map(file => path.basename(file)),
          report: parsed.report
        }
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
  let red: LabNetTrace | null = null
  try {
    restored = await restoreClean()
    // L4: con la VM apagada la captura esta completa. Lo que salio de la placa lo resume la PC (no la VM).
    if (netTrace) {
      red = existsSync(netTrace) ? summarizePcap(readFileSync(netTrace), LAB_CONFIG.simulatedSubnet) : { total: 0, arp: 0, interna: 0, difusion: 0, fuera: 0, otros: 0, destinosFuera: [], ilegible: true }
    }
    if (pendingRecord) {
      const record: LabReportRecord = { ...pendingRecord, ...(red ? { red } : {}) }
      writeFileSync(path.join(getAppDataSubdir('lab', 'informes'), `${sha256}-${record.fecha.replace(/[:.]/g, '-')}.json`), JSON.stringify(record, null, 2))
    }
  } finally {
    running = false
  }
  return { ...result, ...(screenshots.length > 0 ? { capturas: screenshots } : {}), ...(red ? { red } : {}), durationMs: Date.now() - started, restored }
}

// ---------------------------------------------------------------------------------------------------------------
// L6: los informes guardados, para la pantalla del laboratorio. Lo que se lee del disco se vuelve a validar.
// ---------------------------------------------------------------------------------------------------------------


const REPORT_ID = /^[0-9a-f]{64}-[0-9TZ-]{15,40}\.json$/
const SCREENSHOT_ID = /^[0-9a-f]{64}-[0-9TZ-]{15,40}-\d{2}\.png$/

/** El SHA-256 sale del NOMBRE del archivo (el id): el contenido tiene que ser de esa muestra, y sus capturas tambien. */
function readRecord(dir: string, id: string): LabReportRecord | null {
  try {
    const sha256 = id.slice(0, 64)
    const raw = JSON.parse(readFileSync(path.join(dir, id), 'utf8')) as Partial<LabReportRecord>
    if (raw.version !== 1 || raw.sha256 !== sha256 || typeof raw.fecha !== 'string') return null
    const parsed = validateLabReport(raw.report, sha256)
    if (!parsed.ok) return null
    const capturas = Array.isArray(raw.capturas) ? raw.capturas.filter((c): c is string => typeof c === 'string' && SCREENSHOT_ID.test(c) && c.startsWith(`${sha256}-`)) : []
    const red = raw.red === undefined || raw.red === null ? null : validateNetTrace(raw.red)
    if (raw.red !== undefined && raw.red !== null && !red) return null
    return { version: 1, sha256, fecha: raw.fecha, durationMs: typeof raw.durationMs === 'number' ? raw.durationMs : 0, ejecutado: raw.ejecutado === true, capturas, report: parsed.report, ...(red ? { red } : {}) }
  } catch {
    return null
  }
}

/** Los informes guardados (de una muestra, o de todas), del mas nuevo al mas viejo, sin el cuerpo. */
export function listLabReports(sha256?: string): LabReportSummary[] {
  const dir = getAppDataSubdir('lab', 'informes')
  return readdirSync(dir)
    .filter(name => REPORT_ID.test(name) && (!sha256 || name.startsWith(`${sha256}-`)))
    .map(name => ({ name, record: readRecord(dir, name) }))
    .filter((item): item is { name: string; record: LabReportRecord } => item.record !== null)
    .map(({ name, record }) => ({ id: name, sha256: record.sha256, fecha: record.fecha, ejecutado: record.ejecutado, capturas: record.capturas.length }))
    .sort((a, b) => b.fecha.localeCompare(a.fecha))
}

export function readLabReport(id: string): LabReportRecord | null {
  if (!REPORT_ID.test(id)) return null
  return readRecord(getAppDataSubdir('lab', 'informes'), id)
}

/** Una captura como data URL, solo si es un PNG valido de la carpeta de capturas. */
export function readLabScreenshot(name: string): string | null {
  if (!SCREENSHOT_ID.test(name)) return null
  const file = path.join(getAppDataSubdir('lab', 'capturas'), name)
  if (!existsSync(file)) return null
  const bytes = readFileSync(file)
  return isValidScreenshot(bytes) ? `data:image/png;base64,${bytes.toString('base64')}` : null
}

// ---------------------------------------------------------------------------------------------------------------
// L6: modo manual. La VM se abre CON VENTANA desde el snapshot limpio, con la muestra descifrada adentro
// (C:\lab\in\muestra), sin analizar ni ejecutar: el usuario trabaja a mano. Nada sale de la VM. Cuando el usuario la
// apaga (cerrando la ventana), vuelve sola al snapshot limpio. Abrirla es una aprobacion dura (ipc-lab.ts).
// ---------------------------------------------------------------------------------------------------------------

let manualWatch: ReturnType<typeof setInterval> | null = null

/** El PowerShell y los argumentos con que el modo manual corre el agente (exportados para la prueba: una ruta mal
 *  escapada aca rompio el modo manual entero). */
export const MANUAL_POWERSHELL = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
export function manualAgentArgs(): string[] {
  return ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', `${LAB_CONFIG.guestIn}\\${LAB_AGENT_FILE}`]
}

export async function openLabManual(sha256: string, options: { quarantine?: QuarantineOptions; timeoutMs?: number } = {}): Promise<{ ok: boolean; error?: string }> {
  if (running) return { ok: false, error: 'Ya hay un ciclo o una sesion manual en curso.' }
  running = true
  const runDir = labPath('tmp', `manual-${randomUUID()}`)
  const deadline = Date.now() + (options.timeoutMs ?? 10 * 60_000)
  try {
    const sample = listSamples(options.quarantine).find(item => item.sha256 === sha256)
    if (!sample) throw new Error('la muestra no esta en la cuarentena')
    const keys = sampleKeys(sha256, options.quarantine)
    if (!(await restoreClean())) throw new Error('la VM no pudo volver al snapshot limpio')
    // L4: el modo manual es siempre SIN red (falla cerrada si "limpio" tuviera una placa).
    const nic = nicProblem((await vmInfo()) ?? {}, false)
    if (nic) throw new Error(`la red de la VM no es la esperada: ${nic}`)
    await vbox(['startvm', LAB_CONFIG.vm, '--type=gui'], 120_000)
    let ready = false
    while (!ready && Date.now() < deadline) {
      const probe = await guestRun('C:\\Windows\\System32\\cmd.exe', ['/c', 'ver'], 30_000, true).catch(() => null)
      ready = Boolean(probe && probe.code === 0)
      if (!ready) await sleep(1000)
    }
    if (!ready) throw new Error('la VM no respondio a guestcontrol')
    mkdirSync(runDir, { recursive: true })
    const agent = path.join(runDir, LAB_AGENT_FILE)
    const order = path.join(runDir, 'orden.json')
    writeFileSync(agent, LAB_AGENT_PS1, 'utf8')
    writeFileSync(order, JSON.stringify({ sha256, nombre: sample.name, enc: keys.enc.toString('hex'), mac: keys.mac.toString('hex'), soloDescifrar: true }), { mode: 0o600 })
    const sampleCopy = path.join(runDir, 'muestra.amlab')
    writeFileSync(sampleCopy, readFileSync(samplePath(sha256, options.quarantine?.dir)))
    await guestCopyTo([agent, order, sampleCopy], LAB_CONFIG.guestIn, 300_000)
    rmSync(order, { force: true })
    await guestRun(MANUAL_POWERSHELL, manualAgentArgs(), 300_000)
  } catch (error) {
    rmSync(runDir, { recursive: true, force: true })
    await restoreClean()
    running = false
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
  rmSync(runDir, { recursive: true, force: true })
  // Hasta que el usuario la apague: despues, al snapshot limpio.
  manualWatch = setInterval(() => {
    void vmInfo().then(async info => {
      if (!info || !['poweroff', 'aborted', 'saved'].includes(info.VMState)) return
      if (manualWatch) clearInterval(manualWatch)
      manualWatch = null
      await restoreClean()
      running = false
    })
  }, 5000)
  return { ok: true }
}
