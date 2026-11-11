// E2.6 (docs/_arch/evolucion/CONTRACT_E2_TAREAS_CON_EVIDENCIA.md §4.4, §5): las comprobaciones de una tarea las corre
// AMATISTA, no el modelo. Cada criterio con procedimiento se comprueba en el workspace de la tarea y con su sandbox:
// - `command`: se ejecuta con la shell, con tiempo maximo; se guarda el codigo de salida ESTRUCTURADO (no adentro de un
//   texto), la duracion y un extracto de la salida (el final, sin secretos reconocibles);
// - `diagnostics`: un language server efimero del workspace abre los archivos y cuenta los errores;
// - `manual`: la marca el humano (pasa o no, con una nota).
// Cada resultado se AGREGA a task_checks: los que fallan, se omiten o no concluyen quedan visibles; una corrida
// posterior nunca borra ni reemplaza a una anterior. Despues se recalcula el estado de evidencia de la tarea.
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { getChatDatabase } from './chat-store'
import { killProcessTree } from './process-tree'
import { LspManager } from './lsp-manager'
import { recordCheckOnRun } from './run-store'
import { checkCanRunInSandbox, collectTaskFacts, getTask, refreshTaskEvidence } from './task-store'
import type { CheckProcedure, CheckStatus, SandboxMode, StoredTaskCheck, TaskId } from '../shared/types'

/** Lo que se guarda de la salida de un comando: el final (donde suele estar el resultado de los tests). */
export const OUTPUT_EXCERPT_CHARS = 4_000
/** Lo que se junta en memoria como mucho (despues, solo el final). */
const OUTPUT_BUFFER_CHARS = 1_000_000

interface CheckOutcome {
  status: CheckStatus
  exitCode?: number
  outputExcerpt: string
}

/** Secretos con forma reconocible que nunca se guardan en un extracto (API keys y tokens comunes). */
const SECRET_PATTERNS: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  /\btvly-[A-Za-z0-9_-]{16,}/g,
  /\bAIza[0-9A-Za-z_-]{30,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{30,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{20,}/gi
]

export function redactSecrets(text: string): string {
  return SECRET_PATTERNS.reduce((current, pattern) => current.replace(pattern, (match, bearer?: string) =>
    (typeof bearer === 'string' && /^Bearer/i.test(bearer) ? `${bearer}[secreto omitido]` : '[secreto omitido]')), text)
}

/** El final de la salida, recortado y sin secretos reconocibles. */
export function excerptOf(output: string, note?: string): string {
  const trimmed = output.length > OUTPUT_EXCERPT_CHARS
    ? `…[recortado: ${output.length - OUTPUT_EXCERPT_CHARS} caracteres antes]\n${output.slice(-OUTPUT_EXCERPT_CHARS)}`
    : output
  const body = redactSecrets(trimmed)
  return note ? `${note}${body ? `\n${body}` : ''}` : body
}

/** Corre un comando de comprobacion en el workspace, con tiempo maximo. Nunca lanza. */
export function runCommandCheck(command: string, workspace: string, timeoutMs: number, expectExitCode: number): Promise<CheckOutcome> {
  return new Promise(resolve => {
    let output = ''
    let settled = false
    const append = (chunk: Buffer): void => {
      output += chunk.toString('utf8')
      if (output.length > OUTPUT_BUFFER_CHARS) output = output.slice(-OUTPUT_BUFFER_CHARS)
    }
    const finish = (outcome: CheckOutcome): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(outcome)
    }
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(command, { cwd: workspace, shell: true, windowsHide: true })
    } catch (error) {
      resolve({ status: 'inconclusive', outputExcerpt: excerptOf('', `No se pudo ejecutar el comando: ${error instanceof Error ? error.message : String(error)}`) })
      return
    }
    child.stdout?.on('data', append)
    child.stderr?.on('data', append)
    const timer = setTimeout(() => {
      killProcessTree(child) // con todo su arbol: un test que deja procesos colgados no sobrevive
      finish({ status: 'inconclusive', outputExcerpt: excerptOf(output, `Tiempo agotado: el comando no termino en ${timeoutMs} ms y se corto.`) })
    }, timeoutMs)
    child.on('error', error => finish({ status: 'inconclusive', outputExcerpt: excerptOf(output, `No se pudo ejecutar el comando: ${error.message}`) }))
    child.on('close', (code, signal) => {
      if (typeof code !== 'number') {
        finish({ status: 'inconclusive', outputExcerpt: excerptOf(output, `El comando termino sin codigo de salida (senal ${String(signal)}).`) })
        return
      }
      finish({ status: code === expectExitCode ? 'passed' : 'failed', exitCode: code, outputExcerpt: excerptOf(output) })
    })
  })
}

/** Diagnosticos de un language server efimero del workspace: pasa si hay como mucho `maxErrors` errores. */
export async function runDiagnosticsCheck(paths: string[], workspace: string, maxErrors: number): Promise<CheckOutcome> {
  const manager = new LspManager(workspace)
  try {
    const lines: string[] = []
    let errors = 0
    for (const relative of paths) {
      const absolute = path.resolve(workspace, relative)
      const inside = path.relative(workspace, absolute)
      if (inside.startsWith('..') || path.isAbsolute(inside)) return { status: 'inconclusive', outputExcerpt: `"${relative}" esta fuera del workspace de la tarea.` }
      if (!existsSync(absolute)) return { status: 'inconclusive', outputExcerpt: `No existe "${relative}".` }
      const client = await manager.ensureOpen(absolute)
      if (!client) {
        return { status: 'inconclusive', outputExcerpt: manager.startupFailureFor(absolute) ?? `No hay un language server para "${relative}".` }
      }
      const [result] = await manager.getDiagnostics(absolute)
      if (!result || result.stale) {
        return { status: 'inconclusive', outputExcerpt: `El language server no confirmo diagnosticos de "${relative}" a tiempo.` }
      }
      for (const diagnostic of result.diagnostics) {
        if (diagnostic.severity !== 1) continue
        errors++
        lines.push(`${relative}:${diagnostic.line}:${diagnostic.column} ${diagnostic.message}`)
      }
    }
    const summary = `${errors} error(es) de diagnostico (maximo permitido: ${maxErrors}).`
    return { status: errors <= maxErrors ? 'passed' : 'failed', outputExcerpt: excerptOf(lines.join('\n'), summary) }
  } finally {
    manager.stopAll()
  }
}

export interface RunCheckOptions {
  /** Ejecucion cuyo resultado se comprueba (por defecto, la ultima de la tarea). */
  runId?: string
  /** Sandbox de la comprobacion (por defecto, el de la ultima ejecucion de la tarea). */
  sandbox?: SandboxMode
  /** Resultado de una comprobacion `manual` (la marca el humano). */
  manual?: { passed: boolean; note?: string }
}

function insertCheck(check: StoredTaskCheck): void {
  getChatDatabase()
    .prepare(`INSERT INTO task_checks (id, task_id, run_id, criterion_id, procedure_json, status, exit_code, output_excerpt, started_at, ended_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(check.id, check.taskId, check.runId ?? null, check.criterionId, JSON.stringify(check.procedure), check.status,
      check.exitCode ?? null, check.outputExcerpt ?? null, check.startedAt, check.endedAt ?? null)
}

function latestRunOf(taskId: string): string | undefined {
  const row = getChatDatabase().prepare('SELECT id FROM task_runs WHERE task_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 1').get(taskId) as { id?: string } | undefined
  return row?.id
}

/** Contrato E2 §5: corre la comprobacion de un criterio, la guarda (se agrega, nunca reemplaza) y recalcula la
 *  evidencia de la tarea. Lanza solo si la tarea o el criterio no existen, si el criterio no tiene comprobacion, o si
 *  una `manual` llega sin el resultado del humano. */
export async function runCheck(taskId: string, criterionId: string, options: RunCheckOptions = {}): Promise<StoredTaskCheck> {
  const task = getTask(taskId)
  if (!task || task.deletedAt) throw new Error(`La tarea "${taskId}" no existe.`)
  const criterion = task.contract.acceptance.find(item => item.id === criterionId)
  if (!criterion) throw new Error(`La tarea no tiene el criterio "${criterionId}".`)
  const procedure: CheckProcedure | undefined = criterion.check
  if (!procedure) throw new Error(`El criterio "${criterionId}" no tiene comprobacion: se acepta solo por revision humana.`)
  if (procedure.kind === 'manual' && !options.manual) throw new Error('Una comprobacion manual la marca el humano: falta su resultado.')

  const startedAt = new Date().toISOString()
  const startMs = Date.now()
  const sandbox = options.sandbox ?? collectTaskFacts(taskId)?.sandbox ?? 'workspace-write'
  const workspace = task.contract.authorizedResources.workspaces[0]

  let outcome: CheckOutcome
  if (procedure.kind === 'manual') {
    outcome = { status: options.manual!.passed ? 'passed' : 'failed', outputExcerpt: excerptOf(options.manual!.note?.trim() ?? '', 'Marcada por el humano.') }
  } else if (!checkCanRunInSandbox(procedure, sandbox)) {
    outcome = { status: 'skipped', outputExcerpt: `No se corrio: con el sandbox "${sandbox}" no se ejecutan comandos (falta acceso).` }
  } else if (!workspace || !existsSync(workspace)) {
    outcome = { status: 'inconclusive', outputExcerpt: `El workspace de la tarea no existe: "${workspace ?? ''}".` }
  } else if (procedure.kind === 'command') {
    outcome = await runCommandCheck(procedure.command, workspace, procedure.timeoutMs, procedure.expectExitCode)
  } else {
    outcome = await runDiagnosticsCheck(procedure.paths, workspace, procedure.maxErrors)
  }

  const runId = options.runId ?? latestRunOf(taskId)
  const check: StoredTaskCheck = {
    id: `chk_${randomUUID()}`,
    taskId: task.id as TaskId,
    ...(runId ? { runId } : {}),
    criterionId,
    procedure,
    status: outcome.status,
    ...(outcome.exitCode !== undefined ? { exitCode: outcome.exitCode } : {}),
    outputExcerpt: outcome.outputExcerpt,
    startedAt,
    endedAt: new Date(Math.max(Date.now(), startMs + 1)).toISOString()
  }
  insertCheck(check)
  if (runId) recordCheckOnRun(runId, { checkId: check.id, criterionId, status: check.status, ...(check.exitCode !== undefined ? { exitCode: check.exitCode } : {}), durationMs: Date.now() - startMs })
  refreshTaskEvidence(taskId)
  return check
}

/** Corre, en orden, las comprobaciones automaticas (comando y diagnosticos) de los criterios de la tarea. Las manuales
 *  quedan para el humano. */
export async function runAutomaticChecks(taskId: string, options: Omit<RunCheckOptions, 'manual'> = {}): Promise<StoredTaskCheck[]> {
  const task = getTask(taskId)
  if (!task) throw new Error(`La tarea "${taskId}" no existe.`)
  const results: StoredTaskCheck[] = []
  for (const criterion of task.contract.acceptance) {
    if (criterion.check && criterion.check.kind !== 'manual') results.push(await runCheck(taskId, criterion.id, options))
  }
  return results
}
