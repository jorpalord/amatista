// E2.5 (docs/_arch/evolucion/CONTRACT_E2_TAREAS_CON_EVIDENCIA.md §4.3): Amatista MIDE los cambios de una ejecucion, no
// se los cree al modelo. Los CLI (Claude Code, Antigravity) y Codex editan archivos sin pasar por tool-registry.ts: sin
// esto, sus cambios no quedaban en ninguna evidencia.
//
// Foto del workspace antes y despues de la ejecucion:
// - repo Git: HEAD y, de cada archivo con cambios o sin seguimiento (git status --porcelain), su estado y una huella de
//   su CONTENIDO. Comparar dos fotos dice QUE archivos cambio la ejecucion -- incluido uno que ya estaba modificado
//   antes y se volvio a tocar (el estado no cambia, la huella si) -- y, si se hicieron commits, que archivos entraron.
//   El diff completo no se copia a la base (se recalcula a pedido).
// - no es Git (o git no esta): `measured: false`; la evidencia usa solo los eventos de la ejecucion (parcial).
// - dos ejecuciones a la vez en el mismo workspace: `ambiguous: true` (lo resuelve el aislamiento de la etapa 3).
//
// Regla: medir nunca rompe ni cuelga un turno (tiempo maximo por comando; un error queda en la foto).
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import type { SnapshotEntry, WorkspaceChange, WorkspaceSnapshot } from '../shared/types'

const execFileAsync = promisify(execFile)
/** Tiempo maximo de cada comando git (un repo grande en Windows puede tardar; nunca para siempre). */
const GIT_TIMEOUT_MS = 8_000
/** Mas archivos con cambios que esto: la foto se recorta (`truncated`) y la comparacion se marca parcial. */
export const MAX_SNAPSHOT_ENTRIES = 2_000
/** Archivos mas grandes que esto se identifican por tamano y fecha, sin leerlos enteros. */
const MAX_HASHED_BYTES = 20 * 1024 * 1024
const MAX_REPORTED_PATHS = 200

async function git(args: string[], cwd: string): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd, timeout: GIT_TIMEOUT_MS, windowsHide: true, maxBuffer: 32 * 1024 * 1024, encoding: 'utf8' })
  return stdout
}

async function contentHash(file: string): Promise<string | null> {
  try {
    const stat = await fs.stat(file)
    if (stat.isDirectory()) return `dir:${stat.mtimeMs}`
    if (stat.size > MAX_HASHED_BYTES) return `size:${stat.size}:mtime:${stat.mtimeMs}`
    return createHash('sha256').update(await fs.readFile(file)).digest('hex')
  } catch {
    return null
  }
}

/** `git status --porcelain=v1 -z`: "XY ruta\\0" (y en renombres/copias, la ruta original como siguiente token). */
export function parsePorcelainZ(output: string): Array<{ status: string; path: string }> {
  const tokens = output.split('\0')
  const entries: Array<{ status: string; path: string }> = []
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]
    if (token.length < 4) continue
    const status = token.slice(0, 2)
    entries.push({ status, path: token.slice(3) })
    if (status[0] === 'R' || status[0] === 'C') index++ // la ruta original
  }
  return entries
}

/** Foto del workspace. Nunca lanza: un problema queda como `kind: 'error'`. */
export async function takeWorkspaceSnapshot(workspace: string): Promise<WorkspaceSnapshot> {
  const takenAt = new Date().toISOString()
  let root: string
  try {
    root = (await git(['rev-parse', '--show-toplevel'], workspace)).trim()
  } catch {
    return { kind: 'not-git', takenAt }
  }
  try {
    let head: string | null = null
    try {
      head = (await git(['rev-parse', '--verify', 'HEAD'], root)).trim()
    } catch {
      head = null // repo sin commits
    }
    const listed = parsePorcelainZ(await git(['-c', 'core.quotepath=false', 'status', '--porcelain=v1', '-z', '--untracked-files=all'], root))
    const truncated = listed.length > MAX_SNAPSHOT_ENTRIES
    const kept = listed.slice(0, MAX_SNAPSHOT_ENTRIES)
    const entries = await Promise.all(kept.map(async entry => ({ ...entry, hash: await contentHash(path.join(root, entry.path)) })))
    entries.sort((a, b) => a.path.localeCompare(b.path))
    return { kind: 'git', takenAt, head, entries, ...(truncated ? { truncated } : {}) }
  } catch (error) {
    return { kind: 'error', takenAt, error: error instanceof Error ? error.message.slice(0, 500) : String(error) }
  }
}

/** Que cambio entre dos fotos. `ambiguous` lo informa quien sabe si hubo otra ejecucion a la vez (ver abajo). */
export async function describeWorkspaceChange(before: WorkspaceSnapshot, after: WorkspaceSnapshot, workspace: string, ambiguous: boolean): Promise<WorkspaceChange> {
  if (before.kind !== 'git' || after.kind !== 'git') {
    return { measured: false, changed: false, paths: [], headMoved: false, partial: true, ambiguous }
  }
  const key = (entry: SnapshotEntry): string => `${entry.status}|${entry.hash ?? 'borrado'}`
  const beforeMap = new Map((before.entries ?? []).map(entry => [entry.path, key(entry)]))
  const afterMap = new Map((after.entries ?? []).map(entry => [entry.path, key(entry)]))
  const changedPaths = new Set<string>()
  for (const [file, value] of afterMap) if (beforeMap.get(file) !== value) changedPaths.add(file)
  for (const file of beforeMap.keys()) if (!afterMap.has(file)) changedPaths.add(file)

  const headMoved = (before.head ?? null) !== (after.head ?? null)
  let commitPaths: string[] | undefined
  let partial = Boolean(before.truncated || after.truncated)
  if (headMoved && after.head) {
    try {
      const range = before.head ? [before.head, after.head] : [after.head] // repo sin commits antes: todo lo del primero
      const args = before.head ? ['diff', '--name-only', '-z', ...range] : ['show', '--name-only', '-z', '--format=', after.head]
      commitPaths = (await git(['-c', 'core.quotepath=false', ...args], workspace)).split('\0').filter(Boolean).sort()
      for (const file of commitPaths) changedPaths.add(file)
    } catch {
      partial = true
    }
  }
  const paths = [...changedPaths].sort()
  return {
    measured: true,
    changed: paths.length > 0 || headMoved,
    paths: paths.slice(0, MAX_REPORTED_PATHS),
    ...(paths.length > MAX_REPORTED_PATHS ? { pathsTruncated: true } : {}),
    headMoved,
    ...(commitPaths ? { commitPaths: commitPaths.slice(0, MAX_REPORTED_PATHS) } : {}),
    partial,
    ambiguous
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Ejecuciones a la vez en el mismo workspace (contrato E2 §4.3): cada una se anota al empezar a medir y se borra al
// terminar; si en algun momento hubo dos, las dos quedan ambiguas.

const runsByWorkspace = new Map<string, Set<string>>()
const overlapped = new Set<string>()
const workspaceKey = (workspace: string): string => path.resolve(workspace).toLowerCase()

export function enterWorkspace(runId: string, workspace: string): void {
  const key = workspaceKey(workspace)
  const runs = runsByWorkspace.get(key) ?? new Set<string>()
  runs.add(runId)
  runsByWorkspace.set(key, runs)
  if (runs.size > 1) for (const id of runs) overlapped.add(id)
}

/** Deja de contar la ejecucion en su workspace y devuelve si se cruzo con otra (ambigua). */
export function leaveWorkspace(runId: string, workspace: string): boolean {
  const key = workspaceKey(workspace)
  const runs = runsByWorkspace.get(key)
  runs?.delete(runId)
  if (runs && runs.size === 0) runsByWorkspace.delete(key)
  const wasAmbiguous = overlapped.has(runId)
  overlapped.delete(runId)
  return wasAmbiguous
}
