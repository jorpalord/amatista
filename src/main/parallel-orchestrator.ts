// Orquestador fan-out/fan-in de la tool parallel_ask (docs/_arch/verify_parallel_orchestrator_design.md).
//
// E3.1 (docs/_arch/evolucion/CONTRACT_E3_PARALELISMO_AISLADO.md §3.2, decision 5 del plan "F2", tomada por el usuario
// el 2026-11-23): cada sub-tarea corre en un CHAT HIJO propio del chat de origen, en una sesion en SEGUNDO PLANO que
// main conecta sin ningun panel. Antes, las sub-tareas se "prestaban" a otros chats conectados, libres y visibles del
// usuario (como mucho 3, y corrian con el historial y los permisos de esos chats). Ahora:
//  - El chat hijo nace con el pedido guardado por main (E1.4) y su respuesta tambien; queda en el historial, anidado
//    bajo el origen en la barra lateral, y se puede abrir para mirarlo (aun mientras corre).
//  - Corre con el proveedor y el modelo del chat de origen, en su workspace, con su sandbox pero nunca "Acceso completo"
//    (decision 7: cada escritura pide su aprobacion). Elegir otro modelo por sub-tarea llega con el plan (E3.2).
//  - Sus aprobaciones se ven y se contestan en el panel de ORIGEN, con el numero de la sub-tarea (runtime-state.ts,
//    SubtaskLink).
//  - Tope propio: MAX_CONCURRENT_SUBTASKS (4) sub-tareas a la vez en toda la app, separado de las 8 sesiones del
//    usuario; las demas esperan su lugar (sin sondeo: cada una que termina despierta a la siguiente).
//  - Al terminar, la sesion de la sub-tarea se desconecta (libera el runtime); el chat queda.
//  - Cancelar el turno de origen cancela las que estan corriendo (el mismo mecanismo que Detener) y las que esperan
//    lugar quedan canceladas sin arrancar.
// El resultado vuelve SINCRONICO, como el output de la tool al turno que la llamo (entrega por lo guardado: la respuesta
// de cada hija ya esta en su chat), nunca como un mensaje aparte.
//
// Nunca ejecuta codigo escrito por el modelo: el modelo solo entrega N textos (subtasks).
//
// Importa de ipc-agent.ts ESTATICO; el import inverso (ipc-agent.ts -> este modulo) es DINAMICO dentro de los closures
// que arman el contexto de las herramientas, para no cerrar el ciclo runtime-state -> tool-registry -> este modulo ->
// ipc-agent -> runtime-state. tool-registry.ts importa de aca SOLO tipos.
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { ensureChatSession, getChatTitle } from './chat-store'
import type { RunTurnPayload } from './ipc-agent'
import { connectSessionForWindow, runTurnForWindow } from './ipc-agent'
import { cancelSessionTurn, disconnectSession, MAX_CONCURRENT_SUBTASKS, sendToShell, sessionRegistry } from './runtime-state'
import type { SandboxMode } from '../shared/types'
import { isQChat } from '../shared/q-assistant'

/** Sub-tareas por llamada (contrato E3 §3.1: tope de nodos de un plan). */
export const MAX_SUBTASKS_PER_CALL = 12

export interface ParallelSubtaskAssignment {
  /** 1..N, en el orden del pedido. */
  index: number
  subtask: string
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

export type ParallelPlanResult =
  | { ok: true; assignments: ParallelSubtaskAssignment[]; approvalTitle: string; approvalDetail: string }
  | { ok: false; error: string }

export interface ParallelAskOutcome {
  index: number
  subtask: string
  label: string
  modelLabel: string
  ok: boolean
  text?: string
  error?: string
  /** El chat hijo donde corrio (si llego a crearse). */
  chatId?: string
  chatTitle?: string
}

/** Runtimes que todavia no corren sin panel: DeepSeek PWA necesita su vista en la ventana; Codex no tiene
 *  parallel_ask conectado como origen. */
const BACKGROUND_UNSUPPORTED: ReadonlySet<string> = new Set(['codex', 'deepseek-pwa'])

/** Sandbox de una sub-tarea: el del origen, pero nunca "Acceso completo" (decision 7 del plan). */
export function subtaskSandbox(origin: SandboxMode): SandboxMode {
  return origin === 'danger-full-access' ? 'workspace-write' : origin
}

const SANDBOX_TEXT: Record<SandboxMode, string> = {
  'read-only': 'solo lectura',
  'workspace-write': 'escribir en el workspace pidiendo cada aprobación',
  'danger-full-access': 'acceso completo'
}

function describePlan(assignments: readonly ParallelSubtaskAssignment[], originSandbox: SandboxMode): string {
  const first = assignments[0]
  const capped = originSandbox !== first.sandbox ? ' (este chat está en Acceso completo; las sub-tareas no)' : ''
  return [
    `Cada sub-tarea corre en un chat nuevo, hijo de este, en segundo plano (no ocupa paneles): ${first.modelLabel}, en la carpeta ${path.basename(first.workspace)}.`,
    `Permisos: ${SANDBOX_TEXT[first.sandbox]}${capped}. Sus aprobaciones te las pido en este panel, con el número de la sub-tarea.`,
    `Corren hasta ${MAX_CONCURRENT_SUBTASKS} a la vez; las demás esperan su lugar. Al terminar, cada chat queda con el pedido y la respuesta.`,
    '',
    ...assignments.map(assignment => `${assignment.index}. ${assignment.subtask}`)
  ].join('\n')
}

/**
 * Planificacion sincrona, sin disparar nada: con quien, donde y con que permisos va a correr cada sub-tarea. Lo usa
 * la herramienta para armar la aprobacion ANTES de pedirla (camino API y pipe de los CLI, con el MISMO texto).
 */
export function planParallelAsk(originChatId: string, subtasks: string[]): ParallelPlanResult {
  const origin = sessionRegistry.get(originChatId)
  if (isQChat(originChatId)) return { ok: false, error: 'Q no reparte sub-tareas del taller.' }
  if (!origin?.activeRuntime || !origin.provider || !origin.model || !origin.activeWorkspace) {
    return { ok: false, error: 'Este chat no está conectado: parallel_ask necesita su proveedor, su modelo y su carpeta.' }
  }
  if (BACKGROUND_UNSUPPORTED.has(origin.activeRuntime)) {
    return { ok: false, error: 'Las sub-tareas en segundo plano todavía no corren con Codex ni con DeepSeek PWA.' }
  }
  if (subtasks.length > MAX_SUBTASKS_PER_CALL) {
    return { ok: false, error: `Como mucho ${MAX_SUBTASKS_PER_CALL} sub-tareas por llamada (pediste ${subtasks.length}).` }
  }
  const originLabel = getChatTitle(originChatId) ?? 'parallel_ask'
  const modelLabel = origin.model.displayName || origin.model.model || 'modelo desconocido'
  const sandbox = subtaskSandbox(origin.sandbox)
  const assignments = subtasks.map((subtask, i): ParallelSubtaskAssignment => ({
    index: i + 1,
    subtask,
    label: `Sub-tarea ${i + 1}`,
    originChatId,
    originLabel,
    providerId: origin.provider!.id,
    modelId: origin.model!.id,
    modelLabel,
    workspace: origin.activeWorkspace!,
    sandbox
  }))
  return {
    ok: true,
    assignments,
    approvalTitle: `Repartir ${subtasks.length} sub-tarea(s) en paralelo, en chats nuevos en segundo plano`,
    approvalDetail: describePlan(assignments, origin.sandbox)
  }
}

export const PLAN_IDENTITY_CHANGED =
  'Este chat cambio de proveedor, modelo, carpeta o permisos desde que aprobaste el reparto: no se corrio ninguna ' +
  'sub-tarea. Volve a pedirlo.'

/**
 * Entre la aprobacion y el arranque el chat de origen pudo reconectarse con otro proveedor, modelo, carpeta o permisos.
 * Se vuelve a planificar con los MISMOS textos y se corre solo si todo coincide con lo aprobado (si no, nada). De lo
 * aprobado solo se toman los textos y se COMPARA el resto: lo que corre lo arma siempre main (el pipe de los CLI manda
 * de vuelta lo que recibio del plan, y no se le cree).
 */
export function confirmApprovedPlan(originChatId: string, approved: readonly ParallelSubtaskAssignment[]): ParallelPlanResult {
  const list = Array.isArray(approved) ? approved : []
  const subtasks = list.map(assignment => String(assignment?.subtask ?? '').trim())
  if (subtasks.length === 0 || subtasks.some(text => !text)) {
    return { ok: false, error: 'El reparto aprobado llego vacio o incompleto: no se corrio ninguna sub-tarea.' }
  }
  const plan = planParallelAsk(originChatId, subtasks)
  if (!plan.ok) return plan
  const same = plan.assignments.every((fresh, i) => {
    const sent = list[i]
    return sent.originChatId === fresh.originChatId &&
      sent.providerId === fresh.providerId &&
      sent.modelId === fresh.modelId &&
      sent.workspace === fresh.workspace &&
      sent.sandbox === fresh.sandbox
  })
  return same ? plan : { ok: false, error: PLAN_IDENTITY_CHANGED }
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
  const text = assignment.subtask.replace(/\s+/g, ' ').trim()
  return `${assignment.label} · ${text.length > 50 ? `${text.slice(0, 49)}…` : text}`
}

/**
 * Corre las sub-tareas, cada una en su chat hijo. Una que falla o se cancela NUNCA aborta a las demas: cada resultado
 * vuelve etiquetado. `originSignal`: la cancelacion del turno de origen, en cascada.
 */
export async function runParallelAsk(assignments: ParallelSubtaskAssignment[], originSignal?: AbortSignal): Promise<ParallelAskOutcome[]> {
  const active = new Set<string>()
  const onOriginAbort = (): void => {
    for (const chatId of active) cancelSessionTurn(chatId)
  }
  originSignal?.addEventListener('abort', onOriginAbort)
  try {
    return await Promise.all(assignments.map(assignment => runOne(assignment, active, originSignal)))
  } finally {
    originSignal?.removeEventListener('abort', onOriginAbort)
  }
}

async function runOne(assignment: ParallelSubtaskAssignment, active: Set<string>, signal?: AbortSignal): Promise<ParallelAskOutcome> {
  const base = { index: assignment.index, subtask: assignment.subtask, label: assignment.label, modelLabel: assignment.modelLabel }
  const notStarted = (): ParallelAskOutcome => ({
    ...base,
    ok: false,
    error: 'Cancelado -- el turno que llamo a parallel_ask se cancelo antes de que esta sub-tarea arrancara.'
  })
  if (signal?.aborted) return notStarted()
  if (!(await acquireSlot(signal))) return notStarted()
  let chatId: string | null = null
  let chatTitle: string | undefined
  try {
    if (signal?.aborted) return notStarted()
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
    if (signal?.aborted) return { ...notStarted(), chatId, chatTitle }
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

/** El output de la herramienta: un bloque por sub-tarea, con su chat (para abrirlo) o el motivo si fallo. El mismo
 *  texto en el camino API y en el pipe de los CLI. */
export function formatParallelAskOutput(outcomes: readonly ParallelAskOutcome[]): string {
  const blocks = outcomes.map(outcome => {
    const where = outcome.chatTitle ? ` · chat «${outcome.chatTitle}»` : ''
    const header = outcome.ok
      ? `## ${outcome.label} -- resuelta (${outcome.modelLabel})${where}`
      : `## ${outcome.label} -- FALLO (${outcome.modelLabel})${where}`
    const body = outcome.ok ? (outcome.text ?? '') : (outcome.error ?? 'Error desconocido.')
    return `${header}\n${body}`
  })
  return `Resultados de ${outcomes.length} sub-tarea(s) en paralelo (cada una quedo en su chat, hijo de este):\n\n${blocks.join('\n\n')}`
}
