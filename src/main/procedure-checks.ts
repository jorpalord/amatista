// E5.6 (docs/_arch/evolucion/CONTRACT_E5_ASISTENTE_REMOTO.md §3.5): las comprobaciones de un procedimiento de Windows.
//
// Las declara el procedimiento (aprobado por el usuario al crearlo) y las evalua Amatista, nunca el modelo. Todas son
// de solo lectura: un proceso corriendo (tasklist), una ventana por su titulo y el valor de un control (el helper de UI
// Automation, comandos list_windows/get_value), y la existencia de un archivo. Cada una da:
//  - 'ok': se cumple;
//  - 'fail': se pudo mirar y no se cumple;
//  - 'error': no se pudo mirar (el helper no esta, una ventana ambigua, un timeout).
// Precondiciones: todas 'ok' o el procedimiento no empieza. Verify: todas 'ok' = completado; alguna 'fail' = fallido;
// si no, alguna 'error' = pendiente de comprobar. "Completado" nunca sale de haber mandado clics o teclas.
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { flaUiClient } from './flaui-client'
import { describeCheck, renderTemplate, type ProcedureCheck } from './composed-tools'

export type CheckOutcome = 'ok' | 'fail' | 'error'
export type CheckPhase = 'pre' | 'verify'

export interface CheckResult {
  phase: CheckPhase
  /** La comprobacion con sus {{input.X}} ya reemplazados. */
  check: ProcedureCheck
  label: string
  outcome: CheckOutcome
  detail: string
}

export interface ChecksRun {
  outcome: CheckOutcome
  results: CheckResult[]
  /** Cuantas veces se evaluo la lista (verify reintenta). */
  attempts: number
}

/** Estado de una corrida de procedimiento. */
export type ProcedureStatus = 'completado' | 'pendiente_de_comprobar' | 'fallido' | 'no_iniciado' | 'cancelado'

/** Lo que queda de una corrida de procedimiento (registro de la ejecucion `procedure_result`, el telefono). */
export interface ProcedureRunRecord {
  name: string
  /** Id de la corrida de la receta (sus primeros 8 caracteres aparecen en los textos). */
  runId: string
  status: ProcedureStatus
  reason: string
  checks: Array<{ phase: CheckPhase; label: string; outcome: CheckOutcome; detail: string }>
  actionsDone: number
  actionsTotal: number
  startedAt: string
  endedAt: string
}

const MAX_DETAIL = 200
const POLL_MS = 500
const TASKLIST_TIMEOUT_MS = 10_000

function clipDetail(text: string): string {
  return text.length > MAX_DETAIL ? `${text.slice(0, MAX_DETAIL - 1)}…` : text
}

/** Reemplaza los {{input.X}} de cada campo de texto de la comprobacion. */
export function renderCheck(check: ProcedureCheck, inputs: Record<string, string>): { ok: true; check: ProcedureCheck } | { ok: false; error: string } {
  const scope = { input: inputs }
  const rendered: Record<string, unknown> = { ...check }
  for (const key of ['name', 'title', 'window', 'element', 'path'] as const) {
    const value = (check as Record<string, unknown>)[key]
    if (typeof value !== 'string') continue
    const out = renderTemplate(value, scope)
    if (!out.ok) return { ok: false, error: out.error }
    rendered[key] = out.value
  }
  if (check.kind === 'uia-value') {
    const out = renderTemplate(check.expect, scope)
    if (!out.ok) return { ok: false, error: out.error }
    rendered.expect = out.value
  }
  return { ok: true, check: rendered as unknown as ProcedureCheck }
}

/** tasklist filtrado por nombre de imagen, salida CSV sin encabezado. Sin coincidencias, Windows escribe un aviso
 *  (en el idioma del sistema) que no empieza con comillas: solo cuentan las lineas CSV. */
function processRunning(name: string): Promise<{ ok: true; running: boolean } | { ok: false; error: string }> {
  const image = name.toLowerCase().endsWith('.exe') ? name : `${name}.exe`
  return new Promise(resolve => {
    execFile('tasklist', ['/FI', `IMAGENAME eq ${image}`, '/FO', 'CSV', '/NH'], { windowsHide: true, timeout: TASKLIST_TIMEOUT_MS }, (error, stdout) => {
      if (error) {
        resolve({ ok: false, error: `tasklist fallo: ${error.message}` })
        return
      }
      const running = stdout.split(/\r?\n/).some(line => {
        const match = /^"([^"]*)"/.exec(line.trim())
        return match !== null && match[1].toLowerCase() === image.toLowerCase()
      })
      resolve({ ok: true, running })
    })
  })
}

async function evaluateOne(check: ProcedureCheck, workspace: string): Promise<{ outcome: CheckOutcome; detail: string }> {
  try {
    switch (check.kind) {
      case 'process-running': {
        const result = await processRunning(check.name)
        if (!result.ok) return { outcome: 'error', detail: result.error }
        const expect = check.expect !== false
        return { outcome: result.running === expect ? 'ok' : 'fail', detail: result.running ? 'esta corriendo' : 'no esta corriendo' }
      }
      case 'window-exists': {
        const listed = await flaUiClient.listWindows()
        if (listed.status !== 'ok') return { outcome: 'error', detail: `no se pudieron listar las ventanas: ${listed.error}` }
        const needle = check.title.toLowerCase()
        const found = listed.windows.filter(window => window.title.toLowerCase().includes(needle))
        const expect = check.expect !== false
        const detail = found.length ? `ventana "${found[0].title}"${found.length > 1 ? ` (y ${found.length - 1} mas)` : ''}` : 'ninguna ventana con ese titulo'
        return { outcome: (found.length > 0) === expect ? 'ok' : 'fail', detail }
      }
      case 'uia-value': {
        const read = await flaUiClient.getValue(check.window, check.element)
        if (read.status === 'ok') {
          return { outcome: read.value.trim() === check.expect.trim() ? 'ok' : 'fail', detail: `vale "${read.value}"` }
        }
        // La ventana o el control no estan: se pudo mirar, y no se cumple.
        if (read.status === 'window_not_found') return { outcome: 'fail', detail: 'la ventana no esta abierta' }
        if (read.status === 'not_found') return { outcome: 'fail', detail: 'la ventana no tiene ese control' }
        if (read.status === 'window_ambiguous') return { outcome: 'error', detail: 'hay varias ventanas con ese titulo: no se adivina' }
        if (read.status === 'ambiguous') return { outcome: 'error', detail: 'hay varios controles con ese nombre: no se adivina' }
        return { outcome: 'error', detail: read.error }
      }
      case 'file-exists': {
        const target = path.isAbsolute(check.path) ? check.path : path.resolve(workspace, check.path)
        const exists = existsSync(target)
        const expect = check.expect !== false
        return { outcome: exists === expect ? 'ok' : 'fail', detail: exists ? 'existe' : 'no existe' }
      }
    }
  } catch (error) {
    // El helper ausente o caido rechaza: no se pudo mirar.
    return { outcome: 'error', detail: error instanceof Error ? error.message : String(error) }
  }
}

function overall(results: readonly CheckResult[]): CheckOutcome {
  if (results.some(result => result.outcome === 'fail')) return 'fail'
  if (results.some(result => result.outcome === 'error')) return 'error'
  return 'ok'
}

/** Evalua una lista en orden, una vez. */
export async function runChecks(
  checks: readonly ProcedureCheck[],
  phase: CheckPhase,
  inputs: Record<string, string>,
  workspace: string
): Promise<ChecksRun> {
  const results: CheckResult[] = []
  for (const raw of checks) {
    const rendered = renderCheck(raw, inputs)
    if (!rendered.ok) {
      results.push({ phase, check: raw, label: describeCheck(raw), outcome: 'error', detail: clipDetail(rendered.error) })
      continue
    }
    const evaluated = await evaluateOne(rendered.check, workspace)
    results.push({ phase, check: rendered.check, label: describeCheck(rendered.check), outcome: evaluated.outcome, detail: clipDetail(evaluated.detail) })
  }
  return { outcome: overall(results), results, attempts: 1 }
}

/** Verify con espera acotada: reevalua cada medio segundo hasta que todo se cumpla o se termine `waitSeconds` (una
 *  app tarda en mostrar el cambio). Nunca es "hasta que": el tope es del procedimiento (maximo 60 s). */
export async function verifyWithRetries(
  checks: readonly ProcedureCheck[],
  inputs: Record<string, string>,
  workspace: string,
  waitSeconds: number,
  signal?: AbortSignal
): Promise<ChecksRun & { interrupted: boolean }> {
  const deadline = Date.now() + Math.max(0, waitSeconds) * 1000
  let attempts = 0
  for (;;) {
    const run = await runChecks(checks, 'verify', inputs, workspace)
    attempts++
    if (run.outcome === 'ok') return { ...run, attempts, interrupted: false }
    if (signal?.aborted) return { ...run, attempts, interrupted: true }
    const remaining = deadline - Date.now()
    if (remaining <= 0) return { ...run, attempts, interrupted: false }
    await new Promise(resolve => setTimeout(resolve, Math.min(POLL_MS, remaining)))
  }
}

const OUTCOME_MARK: Record<CheckOutcome, string> = { ok: '✓', fail: '✗', error: '?' }

/** Una linea por comprobacion para el resultado que ve el modelo y el aviso del chat. */
export function describeCheckResults(results: readonly CheckResult[]): string[] {
  return results.map(result => `${OUTCOME_MARK[result.outcome]} ${result.label} -- ${result.detail}`)
}

export const PROCEDURE_STATUS_LABEL: Record<ProcedureStatus, string> = {
  completado: 'COMPLETADO',
  pendiente_de_comprobar: 'PENDIENTE DE COMPROBAR',
  fallido: 'FALLIDO',
  no_iniciado: 'NO INICIADO (no se hizo nada)',
  cancelado: 'CANCELADO'
}
