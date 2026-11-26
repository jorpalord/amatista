// Orquestador fan-out/fan-in de la tool parallel_ask (docs/_arch/verify_parallel_orchestrator_design.md).
//
// E3.1 (docs/_arch/evolucion/CONTRACT_E3_PARALELISMO_AISLADO.md §3.2, decision 5 del plan "F2"): cada sub-tarea corre
// en un CHAT HIJO propio del chat de origen, en una sesion en SEGUNDO PLANO que main conecta sin ningun panel:
//  - El chat hijo nace con el pedido guardado por main (E1.4) y su respuesta tambien; queda en el historial, anidado
//    bajo el origen en la barra lateral, y se puede abrir para mirarlo (aun mientras corre).
//  - Corre en la carpeta del origen, con su sandbox pero nunca "Acceso completo" (decision 7: cada escritura pide su
//    aprobacion).
//  - Sus aprobaciones se ven y se contestan en el panel de ORIGEN, con el numero de la sub-tarea (runtime-state.ts,
//    SubtaskLink).
//  - Tope propio: MAX_CONCURRENT_SUBTASKS (4) sub-tareas a la vez en toda la app, separado de las 8 sesiones del
//    usuario; las demas esperan su lugar (sin sondeo: cada una que termina despierta a la siguiente).
//  - Al terminar, la sesion de la sub-tarea se desconecta (libera el runtime); el chat queda.
//  - Cancelar el turno de origen cancela las que estan corriendo y las que esperan quedan canceladas sin arrancar.
//
// E3.2 (contrato E3 §3.1, decisiones del usuario del 2026-11-23): el reparto es un PLAN (parallel-plan.ts) que main
// guarda y que el humano aprueba entero:
//  - draftParallelPlan: valida lo que pidio el modelo (ids, dependencias, sin ciclos, roles) y guarda el borrador con
//    el modelo del origen como propuesta para cada nodo.
//  - approveParallelPlan: el dialogo muestra el plan y el humano ELIGE EL MODELO DE CADA NODO; nunca lo cubre
//    "confiar". Al aprobar se guarda el plan final y su hash.
//  - runApprovedPlan: solo por `planId` (el pipe de los CLI no manda nada mas). Vuelve a calcular el hash, comprueba
//    que el origen siga en la misma carpeta y con los mismos permisos y que cada modelo siga disponible, y corre UNA
//    sola vez. Un nodo arranca cuando terminaron bien los que necesita, con sus respuestas como contexto; si uno falla,
//    sus dependientes quedan bloqueados sin correr.
// El resultado vuelve SINCRONICO, como el output de la tool al turno que la llamo.
//
// Nunca ejecuta codigo escrito por el modelo: el modelo solo entrega textos y la forma del plan.
//
// Importa de ipc-agent.ts ESTATICO; el import inverso (ipc-agent.ts -> este modulo) es DINAMICO dentro de los closures
// que arman el contexto de las herramientas, para no cerrar el ciclo runtime-state -> tool-registry -> este modulo ->
// ipc-agent -> runtime-state. tool-registry.ts importa de aca SOLO tipos.
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { ensureChatSession, getChatTitle } from './chat-store'
import type { RunTurnPayload } from './ipc-agent'
import { connectSessionForWindow, runTurnForWindow } from './ipc-agent'
import {
  cancelSessionTurn,
  disconnectSession,
  MAX_CONCURRENT_SUBTASKS,
  requestPlanApproval,
  sendToShell,
  sessionRegistry,
  settings
} from './runtime-state'
import {
  APPROVED_PLAN_TTL_MS,
  getStoredPlan,
  insertDraftPlan,
  normalizePlanInput,
  planContentHash,
  transitionPlan,
  type ParallelPlan,
  type SubtaskNode
} from './parallel-plan'
import { isUnsupportedLocalModel, isUnsupportedLocalProvider } from './settings-provisioning'
import { isLikelyImageModel } from '../shared/model-capabilities'
import type { PlanApprovalView, PlanModelOption, PlanNodeRole, PlanTarget, SandboxMode } from '../shared/types'
import { isQChat } from '../shared/q-assistant'
import { isLabChat } from '../shared/lab-assistant'

export interface ParallelSubtaskAssignment {
  /** 1..N, en el orden del plan. */
  index: number
  /** El pedido completo que recibe el chat hijo (las instrucciones, mas las respuestas de sus dependencias). */
  subtask: string
  /** Titulo corto del nodo (el chat hijo se llama "Sub-tarea N · titulo"). */
  title: string
  /** "Sub-tarea N". */
  label: string
  originChatId: string
  /** Titulo del chat de origen: con eso se marca el pedido en el chat hijo. */
  originLabel: string
  providerId: string
  modelId: string
  modelLabel: string
  workspace: string
  sandbox: SandboxMode
}

export interface ParallelAskOutcome {
  index: number
  /** E3.2: el id del nodo en el plan. */
  nodeId: string
  title: string
  subtask: string
  label: string
  modelLabel: string
  ok: boolean
  /** E3.2: no corrio porque una de sus dependencias no termino bien. */
  blocked?: boolean
  text?: string
  error?: string
  /** El chat hijo donde corrio (si llego a crearse). */
  chatId?: string
  chatTitle?: string
}

export type DraftPlanResult = { ok: true; planId: string; nodes: number } | { ok: false; error: string }
export type ApprovePlanResult = { approved: true; contentHash: string } | { approved: false; error?: string }
export type RunPlanResult = { ok: true; outcomes: ParallelAskOutcome[]; output: string } | { ok: false; error: string }

/** Runtimes de ORIGEN que todavia no llaman a parallel_ask: DeepSeek PWA necesita su vista; Codex no tiene la tool. */
const ORIGIN_UNSUPPORTED: ReadonlySet<string> = new Set(['codex', 'deepseek-pwa'])
/** Modelos que todavia no corren un nodo en segundo plano: DeepSeek PWA necesita su vista en un panel; los pedidos de
 *  aprobacion de Codex (serverRequest) todavia no se reenvian al panel de origen (quedarian esperando sin nadie). */
const NODE_RUNTIMES_UNSUPPORTED: ReadonlySet<string> = new Set(['codex-subscription', 'codex-api', 'deepseek-pwa'])

/** Cuanto de la respuesta de una dependencia recibe el nodo que depende de ella. */
const MAX_DEPENDENCY_TEXT = 4000

/** Sandbox de una sub-tarea: el del origen, pero nunca "Acceso completo" (decision 7 del plan). */
export function subtaskSandbox(origin: SandboxMode): SandboxMode {
  return origin === 'danger-full-access' ? 'workspace-write' : origin
}

/** E3.2: los nodos de analisis y de revision corren en solo lectura; los de implementacion, como cualquier sub-tarea. */
export function nodeSandbox(role: PlanNodeRole, origin: SandboxMode): SandboxMode {
  return role === 'implementacion' ? subtaskSandbox(origin) : 'read-only'
}

export const PLAN_IDENTITY_CHANGED =
  'Este chat cambio de carpeta o de permisos desde que aprobaste el plan: no se corrio ninguna sub-tarea. Volve a ' +
  'pedirlo.'

const SANDBOX_TEXT: Record<SandboxMode, string> = {
  'read-only': 'solo lectura',
  'workspace-write': 'escribir en el workspace pidiendo cada aprobación',
  'danger-full-access': 'acceso completo'
}

const ROLE_TEXT: Record<PlanNodeRole, string> = {
  analisis: 'análisis',
  implementacion: 'implementación',
  revision: 'revisión'
}

function originProblem(originChatId: string): string | null {
  if (isQChat(originChatId)) return 'Q no reparte sub-tareas del taller.'
  if (isLabChat(originChatId)) return 'El analista del laboratorio no reparte sub-tareas del taller.'
  const origin = sessionRegistry.get(originChatId)
  if (!origin?.activeRuntime || !origin.provider || !origin.model || !origin.activeWorkspace) {
    return 'Este chat no está conectado: parallel_ask necesita su proveedor, su modelo y su carpeta.'
  }
  if (ORIGIN_UNSUPPORTED.has(origin.activeRuntime)) return 'Las sub-tareas en segundo plano todavía no se piden desde Codex ni desde DeepSeek PWA.'
  return null
}

/** E3.2: los modelos que el humano puede elegir para un nodo (habilitados y capaces de correr en segundo plano). */
export function planModelOptions(): PlanModelOption[] {
  const options: PlanModelOption[] = []
  for (const provider of settings.providers) {
    if (!provider.enabled || isUnsupportedLocalProvider(provider)) continue
    for (const model of provider.models) {
      if (!model.enabled || NODE_RUNTIMES_UNSUPPORTED.has(model.runtime) || isUnsupportedLocalModel(model) || isLikelyImageModel(model)) continue
      options.push({ providerId: provider.id, modelId: model.id, label: `${model.displayName || model.model} · ${provider.name}` })
    }
  }
  return options
}

const sameTarget = (a: PlanTarget, b: PlanTarget): boolean => a.providerId === b.providerId && a.modelId === b.modelId

function modelLabelOf(target: PlanTarget): string {
  const provider = settings.providers.find(item => item.id === target.providerId)
  const model = provider?.models.find(item => item.id === target.modelId)
  return model ? model.displayName || model.model : 'modelo desconocido'
}

/**
 * Valida lo que pidio el modelo y guarda el BORRADOR del plan, sin disparar nada. Cada nodo propone el modelo del
 * origen (si puede correr en segundo plano; si no, el primero disponible): el humano lo cambia al aprobar.
 */
export function draftParallelPlan(originChatId: string, input: { subtasks?: unknown; nodes?: unknown }): DraftPlanResult {
  const problem = originProblem(originChatId)
  if (problem) return { ok: false, error: problem }
  const normalized = normalizePlanInput(input)
  if (!normalized.ok) return normalized
  const options = planModelOptions()
  if (options.length === 0) return { ok: false, error: 'No hay ningún modelo habilitado que pueda correr una sub-tarea en segundo plano.' }
  const origin = sessionRegistry.get(originChatId)!
  const proposed = options.find(option => sameTarget(option, { providerId: origin.provider!.id, modelId: origin.model!.id })) ?? options[0]
  const plan: ParallelPlan = {
    planId: randomUUID(),
    originChatId,
    workspace: origin.activeWorkspace!,
    nodes: normalized.nodes.map((node, i): SubtaskNode => ({
      ...node,
      index: i + 1,
      target: { providerId: proposed.providerId, modelId: proposed.modelId },
      sandbox: nodeSandbox(node.role, origin.sandbox)
    }))
  }
  insertDraftPlan(plan)
  return { ok: true, planId: plan.planId, nodes: plan.nodes.length }
}

function approvalTitle(plan: ParallelPlan): string {
  return `Repartir ${plan.nodes.length} sub-tarea(s) en paralelo, en chats nuevos en segundo plano`
}

/** El texto del dialogo (y lo que ve el telefono): donde y como corre todo, y cada nodo con su modelo. */
function approvalDetail(plan: ParallelPlan, originSandbox: SandboxMode): string {
  const indexOf = new Map(plan.nodes.map(node => [node.id, node.index]))
  const capped = originSandbox === 'danger-full-access' ? ' (este chat está en Acceso completo; las sub-tareas no)' : ''
  const withDeps = plan.nodes.some(node => node.dependsOn.length > 0)
  return [
    `Cada sub-tarea corre en un chat nuevo, hijo de este, en segundo plano (no ocupa paneles), en la carpeta ${path.basename(plan.workspace)}.`,
    `Permisos: análisis y revisión, solo lectura; implementación, ${SANDBOX_TEXT[subtaskSandbox(originSandbox)]}${capped}. Sus aprobaciones te las pido en este panel, con el número de la sub-tarea.`,
    `Corren hasta ${MAX_CONCURRENT_SUBTASKS} a la vez.${withDeps ? ' Las que dependen de otras arrancan cuando esas terminan bien, con sus respuestas; si una falla, las que dependen de ella no corren.' : ''}`,
    '',
    ...plan.nodes.map(node => {
      const deps = node.dependsOn.length > 0 ? `, depende de ${node.dependsOn.map(id => indexOf.get(id)).join(', ')}` : ''
      return `${node.index}. ${node.title} — ${ROLE_TEXT[node.role]}${deps} — ${modelLabelOf(node.target)}\n${node.instructions}`
    })
  ].join('\n')
}

function viewOf(plan: ParallelPlan, options: PlanModelOption[]): PlanApprovalView {
  return {
    planId: plan.planId,
    nodes: plan.nodes.map(node => ({
      id: node.id,
      index: node.index,
      title: node.title,
      instructions: node.instructions,
      dependsOn: [...node.dependsOn],
      role: node.role,
      sandbox: node.sandbox,
      target: { ...node.target }
    })),
    modelOptions: options
  }
}

/**
 * Pide la aprobacion del plan en el panel de origen. El humano puede cambiar el modelo de cada nodo (entre los de
 * `planModelOptions`); lo aprobado (con esos modelos) se guarda con su hash. Un modelo elegido que no esta entre las
 * opciones, o un nodo que no existe, rechaza el plan entero.
 */
export async function approveParallelPlan(originChatId: string, planId: string): Promise<ApprovePlanResult> {
  const stored = getStoredPlan(planId)
  if (!stored || stored.plan.originChatId !== originChatId) return { approved: false, error: 'Ese plan no existe o no es de este chat.' }
  if (stored.status !== 'borrador') return { approved: false, error: `Ese plan ya no se puede aprobar (está ${stored.status}).` }
  const problem = originProblem(originChatId)
  if (problem) return { approved: false, error: problem }
  const origin = sessionRegistry.get(originChatId)!
  const options = planModelOptions()
  const decision = await requestPlanApproval(originChatId, approvalTitle(stored.plan), approvalDetail(stored.plan, origin.sandbox), viewOf(stored.plan, options))
  if (!decision.approved) {
    transitionPlan(planId, 'borrador', 'rechazado')
    return { approved: false }
  }
  const chosen = decision.planTargets ?? {}
  const nodeIds = new Set(stored.plan.nodes.map(node => node.id))
  const unknown = Object.keys(chosen).filter(id => !nodeIds.has(id))
  const nodes = stored.plan.nodes.map(node => {
    const target = chosen[node.id] ?? node.target
    return { ...node, target: { providerId: String(target?.providerId ?? ''), modelId: String(target?.modelId ?? '') } }
  })
  const unavailable = nodes.find(node => !options.some(option => sameTarget(option, node.target)))
  if (unknown.length > 0 || unavailable) {
    const error = unknown.length > 0
      ? `La aprobación nombra sub-tareas que no están en el plan (${unknown.join(', ')}): no se corre nada.`
      : `El modelo elegido para "${unavailable!.title}" no está disponible: no se corre nada.`
    transitionPlan(planId, 'borrador', 'rechazado', { outcome: { error } })
    return { approved: false, error }
  }
  const plan: ParallelPlan = { ...stored.plan, nodes }
  const contentHash = planContentHash(plan)
  if (!transitionPlan(planId, 'borrador', 'aprobado', { plan, contentHash })) {
    return { approved: false, error: 'El plan cambió de estado mientras se aprobaba: no se corre nada.' }
  }
  return { approved: true, contentHash }
}

/**
 * Corre un plan APROBADO, una sola vez. Antes: el hash del plan guardado tiene que ser el aprobado, la aprobacion no
 * tiene que haber vencido, el origen tiene que seguir conectado en la misma carpeta y con permisos que den los mismos
 * de cada nodo, y cada modelo elegido tiene que seguir disponible. Si algo no cumple, no corre ninguna.
 */
export async function runApprovedPlan(originChatId: string, planId: string, originSignal?: AbortSignal, now = new Date()): Promise<RunPlanResult> {
  const stored = getStoredPlan(planId)
  if (!stored || stored.plan.originChatId !== originChatId) return { ok: false, error: 'Ese plan no existe o no es de este chat.' }
  if (stored.status !== 'aprobado') return { ok: false, error: `Ese plan no está aprobado para correr (está ${stored.status}): no se corre nada.` }
  const plan = stored.plan
  const decidedAt = stored.decidedAt ? Date.parse(stored.decidedAt) : NaN
  if (!Number.isFinite(decidedAt) || now.getTime() - decidedAt > APPROVED_PLAN_TTL_MS) {
    transitionPlan(planId, 'aprobado', 'vencido')
    return { ok: false, error: 'La aprobación de ese plan venció: no se corre nada. Volvé a pedirlo.' }
  }
  const refuse = (error: string): RunPlanResult => {
    transitionPlan(planId, 'aprobado', 'cancelado', { outcome: { error } })
    return { ok: false, error }
  }
  if (!stored.contentHash || planContentHash(plan) !== stored.contentHash) {
    return refuse('El plan guardado no coincide con el que se aprobó: no se corre nada.')
  }
  const problem = originProblem(originChatId)
  if (problem) return refuse(problem)
  const origin = sessionRegistry.get(originChatId)!
  if (origin.activeWorkspace !== plan.workspace || plan.nodes.some(node => nodeSandbox(node.role, origin.sandbox) !== node.sandbox)) {
    return refuse(PLAN_IDENTITY_CHANGED)
  }
  const options = planModelOptions()
  const gone = plan.nodes.find(node => !options.some(option => sameTarget(option, node.target)))
  if (gone) return refuse(`El modelo elegido para "${gone.title}" ya no está disponible: no se corrió ninguna sub-tarea.`)
  if (!transitionPlan(planId, 'aprobado', 'ejecutando')) return { ok: false, error: 'Ese plan ya se está corriendo o ya corrió.' }

  const outcomes = await runPlanGraph(plan, originSignal)
  transitionPlan(planId, 'ejecutando', originSignal?.aborted ? 'cancelado' : 'terminado', {
    outcome: outcomes.map(outcome => ({ nodeId: outcome.nodeId, ok: outcome.ok, blocked: outcome.blocked ?? false, chatId: outcome.chatId ?? null, error: outcome.error ?? null }))
  })
  return { ok: true, outcomes, output: formatParallelAskOutput(outcomes) }
}

/** El pedido de un nodo: sus instrucciones y, si depende de otros, sus respuestas (recortadas) como contexto. */
function nodePrompt(node: SubtaskNode, dependencies: ParallelAskOutcome[]): string {
  if (dependencies.length === 0) return node.instructions
  const blocks = dependencies.map(dep => {
    const text = dep.text ?? ''
    const cut = text.length > MAX_DEPENDENCY_TEXT ? `${text.slice(0, MAX_DEPENDENCY_TEXT)}… [recortado]` : text
    return `## ${dep.label} · ${dep.title}\n${cut}`
  })
  return `${node.instructions}\n\n---\nRespuestas de las sub-tareas de las que depende esta (para tu contexto):\n\n${blocks.join('\n\n')}`
}

/** Corre los nodos respetando las dependencias: cada uno espera a los suyos (sin sondeo: encadenado a sus promesas);
 *  todos comparten el tope de lugares. Un fallo nunca aborta a los independientes; bloquea a sus dependientes. */
async function runPlanGraph(plan: ParallelPlan, originSignal?: AbortSignal): Promise<ParallelAskOutcome[]> {
  const byId = new Map(plan.nodes.map(node => [node.id, node]))
  const results = new Map<string, Promise<ParallelAskOutcome>>()
  const active = new Set<string>()
  const onOriginAbort = (): void => {
    for (const chatId of active) cancelSessionTurn(chatId)
  }
  originSignal?.addEventListener('abort', onOriginAbort)
  const originLabel = getChatTitle(plan.originChatId) ?? 'parallel_ask'

  const outcomeOf = (node: SubtaskNode): Promise<ParallelAskOutcome> => {
    const existing = results.get(node.id)
    if (existing) return existing
    // El plan se valido sin ciclos: la recursion termina.
    const promise = Promise.all(node.dependsOn.map(id => outcomeOf(byId.get(id)!))).then(dependencies => {
      const assignment: ParallelSubtaskAssignment = {
        index: node.index,
        subtask: nodePrompt(node, dependencies),
        title: node.title,
        label: `Sub-tarea ${node.index}`,
        originChatId: plan.originChatId,
        originLabel,
        providerId: node.target.providerId,
        modelId: node.target.modelId,
        modelLabel: modelLabelOf(node.target),
        workspace: plan.workspace,
        sandbox: node.sandbox
      }
      if (originSignal?.aborted) return notStartedOutcome(node, assignment)
      const failed = dependencies.filter(dep => !dep.ok)
      if (failed.length > 0) {
        return {
          ...baseOutcome(node, assignment),
          ok: false,
          blocked: true,
          error: `Bloqueada: depende de ${failed.map(dep => dep.label).join(', ')}, que no terminó bien. No se ejecutó.`
        }
      }
      return runOne(node, assignment, active, originSignal)
    })
    results.set(node.id, promise)
    return promise
  }

  try {
    return await Promise.all(plan.nodes.map(outcomeOf))
  } finally {
    originSignal?.removeEventListener('abort', onOriginAbort)
  }
}

// ---- lugares para sub-tareas (tope propio, en toda la app) ----
let runningSubtasks = 0
const slotWaiters: Array<() => void> = []

/** Espera un lugar libre. false = se cancelo el origen mientras esperaba (no se tomo ningun lugar). */
async function acquireSlot(signal?: AbortSignal): Promise<boolean> {
  while (runningSubtasks >= MAX_CONCURRENT_SUBTASKS) {
    if (signal?.aborted) return false
    await new Promise<void>(resolve => {
      const wake = (): void => {
        const at = slotWaiters.indexOf(wake)
        if (at >= 0) slotWaiters.splice(at, 1)
        signal?.removeEventListener('abort', wake)
        resolve()
      }
      slotWaiters.push(wake)
      signal?.addEventListener('abort', wake, { once: true })
    })
  }
  if (signal?.aborted) return false
  runningSubtasks++
  return true
}

function releaseSlot(): void {
  runningSubtasks--
  slotWaiters.shift()?.()
}

/** Solo pruebas: lugares en uso ahora. */
export function subtaskSlotsInUse(): number {
  return runningSubtasks
}

function subtaskTitle(assignment: ParallelSubtaskAssignment): string {
  const text = assignment.title.replace(/\s+/g, ' ').trim()
  return `${assignment.label} · ${text.length > 50 ? `${text.slice(0, 49)}…` : text}`
}

function baseOutcome(node: SubtaskNode, assignment: ParallelSubtaskAssignment): Omit<ParallelAskOutcome, 'ok'> {
  return { index: node.index, nodeId: node.id, title: node.title, subtask: node.instructions, label: assignment.label, modelLabel: assignment.modelLabel }
}

function notStartedOutcome(node: SubtaskNode, assignment: ParallelSubtaskAssignment): ParallelAskOutcome {
  return {
    ...baseOutcome(node, assignment),
    ok: false,
    error: 'Cancelado -- el turno que llamo a parallel_ask se cancelo antes de que esta sub-tarea arrancara.'
  }
}

async function runOne(node: SubtaskNode, assignment: ParallelSubtaskAssignment, active: Set<string>, signal?: AbortSignal): Promise<ParallelAskOutcome> {
  const base = baseOutcome(node, assignment)
  if (signal?.aborted) return notStartedOutcome(node, assignment)
  if (!(await acquireSlot(signal))) return notStartedOutcome(node, assignment)
  let chatId: string | null = null
  let chatTitle: string | undefined
  try {
    if (signal?.aborted) return notStartedOutcome(node, assignment)
    chatId = `sub_${randomUUID()}`
    chatTitle = subtaskTitle(assignment)
    // La fila del chat va ANTES del turno: sus mensajes tienen clave foranea al chat.
    ensureChatSession({
      id: chatId,
      title: chatTitle,
      workspacePath: assignment.workspace,
      workspaceName: path.basename(assignment.workspace),
      providerId: assignment.providerId,
      modelId: assignment.modelId,
      parentChatId: assignment.originChatId
    })
    sendToShell('chats:changed', { chatId, parentChatId: assignment.originChatId })
    await connectSessionForWindow(
      chatId,
      { providerId: assignment.providerId, modelId: assignment.modelId, workspace: assignment.workspace, chatId, sandbox: assignment.sandbox },
      { subtaskOf: { originChatId: assignment.originChatId, index: assignment.index, label: assignment.label } }
    )
    if (signal?.aborted) return { ...notStartedOutcome(node, assignment), chatId, chatTitle }
    active.add(chatId)
    const payload: RunTurnPayload = {
      text: assignment.subtask,
      chatId,
      providerId: assignment.providerId,
      modelId: assignment.modelId,
      sandbox: assignment.sandbox,
      // E1.4: main guarda la sub-tarea como pedido del chat hijo, marcado con el chat de origen.
      injectedBy: { fromLabel: assignment.originLabel }
    }
    const result = await runTurnForWindow(chatId, payload)
    return {
      ...base,
      chatId,
      chatTitle,
      ok: Boolean(result.success && result.text && !result.cancelled),
      text: result.text,
      error: !result.success
        ? (result.failure?.message || 'El turno fallo sin mas detalle.') // E4.2: el motivo, si el runtime lo informo
        : result.cancelled
          ? `Cancelado${result.text ? ` (texto parcial: ${result.text})` : ' (sin texto parcial)'}.`
          : !result.text
            ? 'El turno no devolvio texto.'
            : undefined
    }
  } catch (error) {
    return { ...base, ...(chatId ? { chatId, chatTitle } : {}), ok: false, error: error instanceof Error ? error.message : String(error) }
  } finally {
    if (chatId) {
      active.delete(chatId)
      // Libera el runtime; el chat queda (con el pedido y la respuesta) para abrirlo cuando se quiera. Si nadie lo esta
      // mirando, su estado vivo tampoco hace falta (abrirlo despues lo lee de la base, como cualquier chat).
      disconnectSession(chatId)
      if (sessionRegistry.get(chatId)?.visiblePanelId == null) sessionRegistry.delete(chatId)
      sendToShell('chats:changed', { chatId, parentChatId: assignment.originChatId })
    }
    releaseSlot()
  }
}

/** El output de la herramienta: un bloque por sub-tarea, con su chat (para abrirlo) o el motivo si fallo o quedo
 *  bloqueada. El mismo texto en el camino API y en el pipe de los CLI. */
export function formatParallelAskOutput(outcomes: readonly ParallelAskOutcome[]): string {
  const blocks = outcomes.map(outcome => {
    const where = outcome.chatTitle ? ` · chat «${outcome.chatTitle}»` : ''
    const state = outcome.ok ? 'resuelta' : outcome.blocked ? 'BLOQUEADA' : 'FALLO'
    const header = `## ${outcome.label} (${outcome.nodeId}) -- ${state} (${outcome.modelLabel})${where}`
    const body = outcome.ok ? (outcome.text ?? '') : (outcome.error ?? 'Error desconocido.')
    return `${header}\n${body}`
  })
  return `Resultados de ${outcomes.length} sub-tarea(s) en paralelo (cada una quedo en su chat, hijo de este):\n\n${blocks.join('\n\n')}`
}
