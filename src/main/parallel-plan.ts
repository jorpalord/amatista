// E3.2 (docs/_arch/evolucion/CONTRACT_E3_PARALELISMO_AISLADO.md §3.1): el plan de parallel_ask como UNIDAD de
// aprobacion. Lo que el modelo pide (textos, ids, dependencias, roles) se valida aca; main arma el plan completo
// (modelo, carpeta y permisos de cada nodo), lo GUARDA en la base con un `planId`, y la aprobacion humana cubre
// exactamente ese plan: su hash (`contentHash`, sha256 del plan canonico, con el modelo que el humano eligio para cada
// nodo) queda guardado al aprobar y se vuelve a calcular antes de correr. El camino de los CLI (pipe MCP) solo manda el
// `planId`: no puede alterar nada de lo aprobado (H2 del contrato).
//
// Modulo sin dependencias de las sesiones (solo la base): la parte que conecta sesiones y corre turnos esta en
// parallel-orchestrator.ts.
import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { getChatDatabase } from './chat-store'
import type { PlanNodeRole, PlanTarget, SandboxMode } from '../shared/types'

/** Tope de nodos de un plan (contrato E3 §3.1). */
export const MAX_PLAN_NODES = 12
export const MAX_NODE_INSTRUCTIONS = 20_000
export const MAX_NODE_TITLE = 80
/** Un plan aprobado tiene que empezar a correr dentro de este tiempo (el pipe de los CLI corre apenas se aprueba). */
export const APPROVED_PLAN_TTL_MS = 10 * 60_000

const NODE_ID = /^[A-Za-z0-9_-]{1,32}$/
const ROLES: ReadonlySet<string> = new Set<PlanNodeRole>(['analisis', 'implementacion', 'revision'])

/** Un nodo tal como lo pidio el modelo, ya validado. */
export interface PlanNodeDraft {
  id: string
  title: string
  instructions: string
  dependsOn: string[]
  role: PlanNodeRole
}

/** Un nodo del plan completo: con su modelo y sus permisos. */
export interface SubtaskNode extends PlanNodeDraft {
  /** 1..N, en el orden del pedido ("Sub-tarea N"). */
  index: number
  target: PlanTarget
  sandbox: SandboxMode
}

export interface ParallelPlan {
  planId: string
  originChatId: string
  workspace: string
  nodes: SubtaskNode[]
}

export type PlanStatus = 'borrador' | 'aprobado' | 'rechazado' | 'ejecutando' | 'terminado' | 'cancelado' | 'vencido'

export interface StoredPlan {
  plan: ParallelPlan
  status: PlanStatus
  contentHash: string | null
  createdAt: string
  decidedAt: string | null
}

export type PlanInputResult = { ok: true; nodes: PlanNodeDraft[] } | { ok: false; error: string }

function defaultTitle(instructions: string): string {
  const line = instructions.replace(/\s+/g, ' ').trim()
  return line.length > 50 ? `${line.slice(0, 49)}…` : line
}

/**
 * Valida lo que pidio el modelo: `subtasks` (textos, todas independientes) o `nodes` (con id, titulo, dependencias y
 * rol opcionales). Ids unicos, dependencias que existen, sin dependerse a si mismo, SIN CICLOS, como mucho 12 nodos.
 */
export function normalizePlanInput(input: { subtasks?: unknown; nodes?: unknown }): PlanInputResult {
  const hasSubtasks = input.subtasks !== undefined && input.subtasks !== null
  const hasNodes = input.nodes !== undefined && input.nodes !== null
  if (hasSubtasks && hasNodes) return { ok: false, error: 'Mandá "subtasks" o "nodes", no los dos.' }
  if (!hasSubtasks && !hasNodes) return { ok: false, error: 'Falta "subtasks" o "nodes" (al menos una sub-tarea).' }

  const raw: Array<Record<string, unknown>> = []
  if (hasSubtasks) {
    if (!Array.isArray(input.subtasks)) return { ok: false, error: '"subtasks" tiene que ser una lista de textos.' }
    for (const item of input.subtasks) {
      const text = String(item ?? '').trim()
      if (text) raw.push({ instructions: text })
    }
  } else {
    if (!Array.isArray(input.nodes)) return { ok: false, error: '"nodes" tiene que ser una lista de objetos.' }
    for (const [i, item] of input.nodes.entries()) {
      if (typeof item !== 'object' || item === null || Array.isArray(item)) return { ok: false, error: `El nodo ${i + 1} no es un objeto.` }
      raw.push(item as Record<string, unknown>)
    }
  }
  if (raw.length === 0) return { ok: false, error: 'El plan no tiene ninguna sub-tarea.' }
  if (raw.length > MAX_PLAN_NODES) return { ok: false, error: `Como mucho ${MAX_PLAN_NODES} sub-tareas por plan (pediste ${raw.length}).` }

  // Ids: los explicitos tienen que ser validos y unicos; los que faltan se asignan (n1, n2...) sin chocar.
  const explicit = new Set<string>()
  for (const [i, node] of raw.entries()) {
    if (node.id === undefined || node.id === null || node.id === '') continue
    if (typeof node.id !== 'string' || !NODE_ID.test(node.id)) {
      return { ok: false, error: `El id del nodo ${i + 1} no es valido (letras, numeros, "-" o "_", hasta 32).` }
    }
    if (explicit.has(node.id)) return { ok: false, error: `El id "${node.id}" esta repetido.` }
    explicit.add(node.id)
  }
  let next = 1
  const ids = raw.map(node => {
    if (typeof node.id === 'string' && node.id) return node.id
    while (explicit.has(`n${next}`)) next++
    const id = `n${next++}`
    explicit.add(id)
    return id
  })

  const nodes: PlanNodeDraft[] = []
  for (const [i, node] of raw.entries()) {
    const id = ids[i]
    const instructions = typeof node.instructions === 'string' ? node.instructions.trim() : ''
    if (!instructions) return { ok: false, error: `La sub-tarea "${id}" no tiene instrucciones.` }
    if (instructions.length > MAX_NODE_INSTRUCTIONS) {
      return { ok: false, error: `Las instrucciones de "${id}" pasan de ${MAX_NODE_INSTRUCTIONS} caracteres.` }
    }
    const titleRaw = typeof node.title === 'string' ? node.title.replace(/\s+/g, ' ').trim() : ''
    const title = titleRaw ? titleRaw.slice(0, MAX_NODE_TITLE) : defaultTitle(instructions)
    const roleRaw = node.role === undefined || node.role === null || node.role === '' ? 'implementacion' : node.role
    if (roleRaw === 'integracion') {
      return { ok: false, error: `El rol "integracion" (de "${id}") todavia no se admite: integrar los cambios de varias sub-tareas llega mas adelante.` }
    }
    if (typeof roleRaw !== 'string' || !ROLES.has(roleRaw)) {
      return { ok: false, error: `El rol de "${id}" tiene que ser "analisis", "implementacion" o "revision".` }
    }
    const depsRaw = node.dependsOn === undefined || node.dependsOn === null ? [] : node.dependsOn
    if (!Array.isArray(depsRaw) || depsRaw.some(dep => typeof dep !== 'string')) {
      return { ok: false, error: `"dependsOn" de "${id}" tiene que ser una lista de ids.` }
    }
    const dependsOn = [...new Set(depsRaw as string[])]
    for (const dep of dependsOn) {
      if (dep === id) return { ok: false, error: `"${id}" no puede depender de si misma.` }
      if (!explicit.has(dep)) return { ok: false, error: `"${id}" depende de "${dep}", que no esta en el plan.` }
    }
    nodes.push({ id, title, instructions, dependsOn, role: roleRaw as PlanNodeRole })
  }

  const cycle = nodesInCycles(nodes)
  if (cycle.length > 0) return { ok: false, error: `El plan tiene un ciclo de dependencias entre: ${cycle.join(', ')}.` }
  return { ok: true, nodes }
}

/**
 * Orden topologico de Kahn: se sacan los nodos sin dependencias pendientes; si al vaciar la cola quedan nodos con
 * dependencias sin resolver, esos estan en un ciclo (o dependen de uno). Devuelve esos ids, en el orden del plan.
 */
export function nodesInCycles(nodes: ReadonlyArray<Pick<PlanNodeDraft, 'id' | 'dependsOn'>>): string[] {
  const pending = new Map(nodes.map(node => [node.id, new Set(node.dependsOn)]))
  const dependents = new Map<string, string[]>()
  for (const node of nodes) {
    for (const dep of node.dependsOn) dependents.set(dep, [...(dependents.get(dep) ?? []), node.id])
  }
  const queue = nodes.filter(node => node.dependsOn.length === 0).map(node => node.id)
  const done = new Set<string>()
  while (queue.length > 0) {
    const id = queue.shift()!
    done.add(id)
    for (const dependent of dependents.get(id) ?? []) {
      const left = pending.get(dependent)!
      left.delete(id)
      if (left.size === 0) queue.push(dependent)
    }
  }
  return nodes.map(node => node.id).filter(id => !done.has(id))
}

/** sha256 del plan canonico: el orden de las claves es fijo (se arma aca), asi el mismo plan da siempre el mismo hash
 *  y cualquier cambio (un texto, una dependencia, un modelo, un permiso, la carpeta, el origen) da otro. */
export function planContentHash(plan: ParallelPlan): string {
  const canonical = JSON.stringify({
    v: 1,
    planId: plan.planId,
    originChatId: plan.originChatId,
    workspace: plan.workspace,
    nodes: plan.nodes.map(node => ({
      id: node.id,
      index: node.index,
      title: node.title,
      instructions: node.instructions,
      dependsOn: [...node.dependsOn],
      role: node.role,
      sandbox: node.sandbox,
      target: { providerId: node.target.providerId, modelId: node.target.modelId }
    }))
  })
  return createHash('sha256').update(canonical, 'utf8').digest('hex')
}

// ---- guardado ----
let schemaReady: DatabaseSync | null = null

function plansDb(): DatabaseSync {
  const db = getChatDatabase()
  if (schemaReady === db) return db
  db.exec(`
    CREATE TABLE IF NOT EXISTS parallel_plans (
      plan_id TEXT PRIMARY KEY,
      origin_chat_id TEXT NOT NULL,
      status TEXT NOT NULL,
      plan_json TEXT NOT NULL,
      content_hash TEXT,
      created_at TEXT NOT NULL,
      decided_at TEXT,
      finished_at TEXT,
      outcome_json TEXT
    );
    CREATE INDEX IF NOT EXISTS parallel_plans_origin ON parallel_plans(origin_chat_id, created_at);
  `)
  schemaReady = db
  return db
}

export function insertDraftPlan(plan: ParallelPlan, now = new Date()): void {
  plansDb()
    .prepare('INSERT INTO parallel_plans (plan_id, origin_chat_id, status, plan_json, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(plan.planId, plan.originChatId, 'borrador', JSON.stringify(plan), now.toISOString())
}

export function getStoredPlan(planId: string): StoredPlan | null {
  const row = plansDb()
    .prepare('SELECT plan_json, status, content_hash, created_at, decided_at FROM parallel_plans WHERE plan_id = ?')
    .get(planId) as { plan_json: string; status: PlanStatus; content_hash: string | null; created_at: string; decided_at: string | null } | undefined
  if (!row) return null
  return { plan: JSON.parse(row.plan_json) as ParallelPlan, status: row.status, contentHash: row.content_hash, createdAt: row.created_at, decidedAt: row.decided_at }
}

/**
 * Cambia el estado SOLO si el plan esta en `from` (un UPDATE con la condicion: dos pedidos a la vez no pueden pasar los
 * dos). Al aprobar guarda el plan final (con los modelos elegidos) y su hash; al terminar, un resumen del resultado.
 */
export function transitionPlan(
  planId: string,
  from: PlanStatus,
  to: PlanStatus,
  fields: { plan?: ParallelPlan; contentHash?: string; outcome?: unknown } = {},
  now = new Date()
): boolean {
  const at = now.toISOString()
  const decided = to === 'aprobado' || to === 'rechazado'
  const finished = to === 'terminado' || to === 'cancelado' || to === 'vencido'
  const result = plansDb()
    .prepare(`
      UPDATE parallel_plans SET
        status = ?,
        plan_json = COALESCE(?, plan_json),
        content_hash = COALESCE(?, content_hash),
        decided_at = CASE WHEN ? THEN ? ELSE decided_at END,
        finished_at = CASE WHEN ? THEN ? ELSE finished_at END,
        outcome_json = COALESCE(?, outcome_json)
      WHERE plan_id = ? AND status = ?
    `)
    .run(
      to,
      fields.plan ? JSON.stringify(fields.plan) : null,
      fields.contentHash ?? null,
      decided ? 1 : 0, at,
      finished ? 1 : 0, at,
      fields.outcome === undefined ? null : JSON.stringify(fields.outcome),
      planId, from
    )
  return Number(result.changes) === 1
}
