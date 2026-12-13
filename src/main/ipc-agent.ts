// Canales IPC del ciclo de vida del agente: connect/send/cancel, respuestas
// a server-request de Codex, y aprobacion/confianza de tool calls.
//
// Fase Paneles-1: todos los handlers leen `panelId` (string, crypto.randomUUID()
// generado por el RENDERER) del PAYLOAD que mando el renderer, y operan sobre
// getSession(panelId) -- nunca sobre una variable global compartida. Antes
// (Fase 22b/22c) se resolvia via event.sender (BrowserWindow.fromWebContents),
// confiable porque Electron lo garantizaba -- eso dejo de servir bajo el
// modelo de paneles (todos los paneles de una ventana comparten el mismo
// webContents/canal IPC). Ahora main confia en el dato que el renderer manda,
// sin validarlo contra nada de Electron (ver docs/_arch/verify_panels_scope.md,
// Tarea 1/2). Cada panel tiene su propia conexion de runtime real,
// independiente de los demas.
import { ipcMain, Notification } from 'electron'
import { realpathSync } from 'node:fs'
import path from 'node:path'
import { CodexClient } from './codex-client'
import { ApiAgentRuntime, TurnCancelledError } from './api-agent-runtime'
import { CliAgentRuntime } from './cli-agent-runtime'
import { clickInBrowserView, navigateBrowserView, screenshotBrowserView, setBrowserViewBounds, typeInBrowserView } from './embedded-browser'
import { detectAntigravity, detectClaude } from './cli-status'
import { getAppDataSubdir } from './app-paths'
import { isUnsupportedLocalModel, isUnsupportedLocalProvider } from './settings-provisioning'
import { maybeCompactChatInBackground, resolveConfiguredCompactionModel } from './compaction-engine'
import { generateImage } from './image-generation'
import { hasTavilyIntegration, tavilyExtract, tavilySearch } from './web-search'
import { DEEPSEEK_PWA_DEEPTHINK_EFFORT, isApiCapableModel } from '../shared/model-capabilities'
import {
  buildToolProtocolInstructions,
  DeepSeekPwaRuntime,
  DeltaCoalescer,
  toolResultMessage,
  withToolProtocolReminder,
  type DeepSeekPwaHooks,
  type ToolProtocolCatalogOptions
} from './deepseek-pwa-runtime'
import { analyzeTextToolCall, describeRejectedToolCall, formatCorrectionMessage, isCorrectable, ToolCallLineGate } from './deepseek-pwa-tool-call'
import type { ToolRunResult } from './deepseek-pwa-runtime'

/** Avisos automaticos de formato por turno de DeepSeek PWA antes de rendirse con una nota (fix 2026-12-09). */
export const MAX_FORMAT_CORRECTIONS = 2
/** Paso visible en el turno cuando Amatista le pide a DeepSeek que repita una llamada que no se pudo leer. */
export const FORMAT_CORRECTION_STEP = 'Llamada ilegible: se le pidio a DeepSeek que la repita'
import { recordDeepSeekExchange, recordDeepSeekLengthLimit } from './deepseek-pwa-thermometer'
import { describeStreamOutcome, type DeepSeekTurnOutcome } from './deepseek-pwa-stream'
import { AGENTS_MD_LINE_WARNING_THRESHOLD, refreshAgentsMdCache } from './agents-md'
import { McpManager } from './mcp-client'
import { LspManager } from './lsp-manager'
import { TerminalManager } from './terminal-manager'
import { getChatRemoteSessionId, getChatSessionMeta, getChatTitle, getPersonaText, isPrincipalChat, listChatSessionsForWindowDiscovery, panelAliasForTitle, setChatRemoteSessionId, setTodos } from './chat-store'
import {
  attachPanelToChat,
  beginComputerUseAction,
  broadcastBackgroundActivity,
  buildRuntimeContext,
  cancelSessionTurn,
  countConnectedSessions,
  defaultChatWorkspace,
  detachPanelFromChat,
  disablePlanMode,
  disconnectSession,
  enablePlanMode,
  endComputerUseAction,
  getMainWindow,
  getSession,
  isPanelSpatiallyHidden,
  MAX_CONCURRENT_SESSIONS,
  panelToChatId,
  resolveChatIdForPanel,
  resolveToolApproval,
  findSubtaskApproval,
  answerServerRequest,
  requestHardToolApproval,
  requestRecipeRunApproval,
  requestSessionToolApproval,
  resolvedWorkspace,
  sendSessionEvent,
  cancelPendingServerRequests,
  sendToChatWindow,
  sessionRegistry,
  setBrowserControlActive,
  setComputerUseActive,
  setPanelSpatialVisibility,
  setSessionToolTrust,
  settings,
  setSettings,
  toolRegistry,
  wireApi,
  wireCli,
  wireCodex,
  withSettingsLock,
  type SessionRuntimeState,
  type SubtaskLink
} from './runtime-state'
import { saveSettings } from './settings-store'
import { runtimeAttachmentView } from './attachments'
// Orquestador paralelo: el import de VALOR (draftParallelPlan/approveParallelPlan/runApprovedPlan) es dinamico,
// dentro de los closures mas abajo (mismo motivo que sendToWindowByTitle, ver el comentario ahi).
import type { PlanTarget } from '../shared/types'
import type { ExecuteContext } from './tool-registry'
import { COMPOSED_TOOL_PREFIX, listComposedToolDefinitions } from './composed-tools'
import { PROCEDURE_STATUS_LABEL, type ProcedureRunRecord } from './procedure-checks'
import type { ChatAttachment, ConversationMessage, EngineIdentity, RunError, RunLifecycle, SandboxMode, TodoList } from '../shared/types'
import { classifyCodexTurnError, classifyDeepSeekVerdict, RunFailure, runErrorExcerpt, runErrorFrom } from './run-error'
import { appendRunEvent, beginRun, endRun, setRunUsage, setRunWorkspaceSnapshot } from './run-store'
import { describeWorkspaceChange, enterWorkspace, leaveWorkspace, takeWorkspaceSnapshot } from './workspace-snapshot'
import type { WorkspaceSnapshot } from '../shared/types'
import { usageFromAntigravityEnvelope, usageFromApiResult, usageFromClaudeResult, usageFromCodexTurn, usageFromDeepSeekRounds } from './usage'
import { refreshTaskEvidence, resolveTaskForRun } from './task-store'
import { chatOverview } from './chat-overview'
import { AssistantOutputWriter, STOPPED_MARK, codexMessageKey, persistInjectedUserMessage, persistSystemNotice } from './turn-output'
import { asRecord, extractAssistantText } from '../shared/agent-event-text'
import { isQChat, isQRuntimeSupported, type QWorkshopEntry } from '../shared/q-assistant'
import { ensureQChat, qWorkspaceDir, type QWorkshopAccess } from './q-assistant'
import { isLabChat, isReservedChat } from '../shared/lab-assistant'
import { ensureLabChat, labChatWorkspaceDir } from './lab-assistant'

const DEBUG_TOOLS = process.env.AMATISTA_DEBUG_TOOLS === '1'

/**
 * Fase 12 (blindaje de carrera, investigado a partir del hallazgo de
 * PENDING.md → "Encontrado durante refactor (Fase 2)"): confirmado leyendo
 * App.tsx que el boton "Quitar" de una carpeta raiz NO tiene ningun
 * disabled ligado a agentState === 'connecting' (solo los botones
 * "Conectar agente" y el de enviar mensaje lo tienen) — projects:removeRoot
 * SI puede llegar mientras agent:connect sigue en alguno de sus await
 * (client.start/detectClaude/mcpManagerForConnection.startAll).
 * Si el root removido matchea el workspace activo, ese handler llama
 * disconnectSession() (para/anula lo que esta conexion ya arranco) y pone
 * el workspace de esa sesion en null — sin este guard, la conexion en vuelo
 * seguia de largo con session.activeWorkspace! (non-null assertion) sobre
 * un valor que ya es null, y terminaba resucitando apiRuntime/mcpManager/
 * activeRuntime que el disconnect concurrente ya habia parado.
 *
 * Fase Paneles-1: comparaba contra `getSession(windowId).activeWorkspace`
 * -- misma logica, ahora indexada por `panelId` (string).
 */
function assertSessionWorkspaceStillActive(chatId: string, connectingWorkspace: string | null, cleanup?: () => void): void {
  if (getSession(chatId).activeWorkspace === connectingWorkspace) return
  cleanup?.()
  throw new Error(
    'La conexion se cancelo: el workspace activo cambio mientras se estaba conectando ' +
    '(se removio la carpeta raiz activa, o se disparo otra conexion en paralelo). Intenta conectar de nuevo.'
  )
}

/**
 * UI Paso 1: nucleo real de la tool list_windows -- factorizada como
 * funcion standalone (en vez de un closure inline dentro del bloque de
 * agent:connect) para que la ejecute TANTO el toolExecutor real (via
 * ExecuteContext.listWindows) COMO el scaffold de verificacion, sin
 * duplicar la logica de resolucion. Sincrona: solo lee SQLite
 * (listChatSessionsForWindowDiscovery, chat-store.ts) + `settings.providers`
 * (memoria, ya en scope en este archivo) -- ningun await real.
 *
 * Excluye el chat de la PROPIA sesion (session.activeChatId) -- listarse a
 * si mismo no aporta nada util para send_to_window. Provider borrado O
 * deshabilitado desde el ultimo turno de ese chat -> "proveedor eliminado"
 * (mismo texto exacto pedido, cubre ambos casos con un solo find()+enabled
 * check, sin distinguir "borrado" de "deshabilitado" -- desde la
 * perspectiva de esta tool da igual, ninguno de los dos es usable).
 */
/** Q2 (docs/_experiments/cubic-interface/Q2.md): el taller visto desde Q. Los chats con un panel abierto (nunca Q),
 *  numerados en el orden del registro; delegar usa el mismo camino que send_to_window (import dinamico, mismo motivo). */
function qWorkshopAccess(): QWorkshopAccess {
  return {
    list: () => {
      const entries: QWorkshopEntry[] = []
      for (const [chatId, session] of sessionRegistry) {
        if (isReservedChat(chatId) || !session.visiblePanelId) continue
        const meta = getChatSessionMeta(chatId)
        if (!meta) continue
        entries.push({
          number: entries.length + 1,
          chatId,
          title: meta.title,
          ...(session.activeWorkspace ? { workspaceName: path.basename(session.activeWorkspace) } : {}),
          ...(session.model ? { modelName: session.model.displayName || session.model.model } : {}),
          connected: Boolean(session.activeRuntime),
          busy: Boolean(session.turnInFlight)
        })
      }
      return entries
    },
    delegate: async (chatId, message) => {
      const { delegateFromQ } = await import('./cross-window-messaging.js')
      return delegateFromQ({ destinationChatId: chatId, message })
    }
  }
}

function listWindowsForSession(session: SessionRuntimeState): Array<{ title: string; status: string; alias?: string }> {
  return listChatSessionsForWindowDiscovery()
    .filter(row => row.id !== session.activeChatId)
    .map(row => {
      // Feature "Panel N": alias corto ya grabado en el titulo (sufijo
      // " — Panel N" de generateUniquePanelTitle(), App.tsx) -- se muestra
      // junto al titulo completo para que el modelo sepa que send_to_window
      // acepta la forma corta en vez de repetir el titulo entero.
      const alias = panelAliasForTitle(row.title) ?? undefined
      if (!row.providerId || !row.modelId) {
        return { title: row.title, status: 'no usable todavia (nunca se uso, sin modelo/proveedor previo)', alias }
      }
      const provider = settings.providers.find(item => item.id === row.providerId)
      if (!provider || !provider.enabled) {
        return { title: row.title, status: 'proveedor eliminado', alias }
      }
      const model = provider.models.find(item => item.id === row.modelId)
      const modelLabel = model?.displayName || model?.model || row.modelId
      return { title: row.title, status: `${provider.name} ${modelLabel}`, alias }
    })
}

/** ExecuteContext de una sesion NO-API (sin runtime HTTP propio que lo arme): DeepSeek PWA y los CLI via el pipe MCP
 *  (mcp-approval-pipe.ts). Mismos closures EXACTOS que el camino API (buildApiToolContext, mas abajo): un literal nuevo
 *  por llamada, y `refresh` para que una herramienta compuesta vea el estado VIGENTE en cada paso de su corrida.
 *  lspManager/terminalExec quedan como esten en la sesion (null para estas conexiones: sus tools degradan con su
 *  mensaje honesto de siempre). */
export function buildSessionToolContext(chatId: string, session: SessionRuntimeState): ExecuteContext {
  return {
    workspace: session.activeWorkspace!,
    sandbox: session.sandbox,
    sessionId: chatId,
    confirm: (title, detail, options) => requestSessionToolApproval(chatId, title, detail, options),
    hardConfirm: (title, detail) => requestHardToolApproval(chatId, title, detail),
    ...(isQChat(chatId) ? { assistantRole: 'q' as const, qWorkshop: qWorkshopAccess() } : {}),
    ...(isLabChat(chatId) ? { assistantRole: 'lab' as const } : {}),
    computerUseActive: session.computerUseActive,
    computerUseAbortSignal: session.turnAbortSignal?.signal,
    computerUseBegin: () => beginComputerUseAction(chatId),
    computerUseEnd: () => endComputerUseAction(chatId),
    browserControlActive: session.browserControlActive,
    browserNavigate: url => {
      const win = getMainWindow()
      const targetPanelId = session.visiblePanelId
      return win && targetPanelId ? navigateBrowserView(win, targetPanelId, url) : Promise.resolve({ ok: false, error: 'Ventana principal no disponible.' })
    },
    browserClick: opts => {
      const win = getMainWindow()
      const targetPanelId = session.visiblePanelId
      return win && targetPanelId ? clickInBrowserView(win, targetPanelId, opts) : Promise.resolve({ status: 'error' as const, error: 'Ventana principal no disponible.' })
    },
    browserType: (description, text) => {
      const win = getMainWindow()
      const targetPanelId = session.visiblePanelId
      return win && targetPanelId ? typeInBrowserView(win, targetPanelId, description, text) : Promise.resolve({ status: 'error' as const, error: 'Ventana principal no disponible.' })
    },
    browserScreenshot: () => {
      const win = getMainWindow()
      const targetPanelId = session.visiblePanelId
      return win && targetPanelId ? screenshotBrowserView(win, targetPanelId) : Promise.resolve({ ok: false, error: 'Ventana principal no disponible.' })
    },
    resolveExploreModel: () => resolveConfiguredCompactionModel(settings),
    generateImage: (prompt: string) => generateImage(settings, prompt),
    webSearch: (query: string, maxResults?: number) => tavilySearch(settings, query, maxResults),
    webFetch: (url: string) => tavilyExtract(settings, url),
    lspManager: session.lspManager ?? undefined,
    terminalExec: session.terminalManager ? (command: string) => session.terminalManager!.runCommand(command) : undefined,
    listWindows: () => listWindowsForSession(session),
    // E3.0 (H3): fresco al ejecutar (el chat de la sesion o su titulo pueden cambiar despues de conectar).
    canOrchestrate: () => isPrincipalChat(session.activeChatId ?? ''),
    writeTodos: (todos: TodoList) => {
      const todoChatId = session.activeChatId
      if (!todoChatId) return { ok: false, error: 'No hay chat activo en esta sesion para guardar la lista de tareas.' }
      setTodos(todoChatId, todos)
      return { ok: true }
    },
    exitPlanMode: () => disablePlanMode(chatId),
    refresh: () => buildSessionToolContext(chatId, session),
    confirmRecipeRun: (title, detail, options) => requestRecipeRunApproval(chatId, title, detail, options),
    turnAbortSignal: session.turnAbortSignal?.signal
  }
}

/** Mensajeria entre ventanas, Paso 2, Tarea 1. Payload/resultado de un
 *  turno, EXACTAMENTE lo que ya recibia/devolvia el handler agent:send --
 *  se factoriza aca para que tanto el handler IPC real como el motor de
 *  entrega cross-window (cross-window-messaging.ts) puedan correr un
 *  turno sin depender de un IpcMainInvokeEvent real (imposible de
 *  construir para un panel que no origino la llamada). */
export interface RunTurnPayload {
  text: string
  chatId?: string
  /** E1.4: presente solo cuando el turno lo inicia main (send_to_window, parallel_ask): main guarda `text` como
   *  mensaje de usuario del chat destino, con la marca del chat que lo mando. Sin esto, ese pedido no quedaba
   *  guardado en ningun lado. */
  injectedBy?: { fromLabel: string; source?: 'phone' } // E5.3: `source: 'phone'` = lo mando un telefono emparejado
  /** E2.2: tarea explicita de este turno (sub-tareas de la etapa 3, el telefono en la etapa 5). Sin esto, el turno se
   *  une a la tarea activa del chat, si hay (task-store.ts, resolveTaskForRun). */
  taskId?: string
  attachments?: ChatAttachment[]
  history?: ConversationMessage[]
  modelId: string
  providerId: string
  sandbox: SandboxMode
  /** Fase 13: nivel de esfuerzo/razonamiento, opcional. Threadeado tal
   *  cual hasta codexClient.sendTurn()/cliRuntime.send()/apiRuntime.send()
   *  — ninguno lo aplica si viene undefined. Fix real (docs/_arch/
   *  verify_compatible_migration_scope.md, Pieza 3): apiRuntime.send() lo
   *  reenvia a ApiAgentRuntime, que solo lo usa de verdad para
   *  kind:'openai-chat' (reasoning_effort real) -- foundry/anthropic-api/
   *  gemini-api lo ignoran, mismo criterio que antigravity ya ignoraba
   *  effort en cli-agent-runtime.ts. No hace falta gatear por runtime aca
   *  tampoco. */
  effort?: string
}

export interface RunTurnResult {
  success: boolean
  text?: string
  cancelled?: boolean
  /** E4.2: un turno que termino sin exito sin lanzar (p. ej. Codex informo el turno como fallido): por que. */
  failure?: RunFailure
}

/** Extrae el texto de un delta de Codex con el mismo criterio defensivo
 *  que ya usa el renderer (App.tsx, handleAgentEvent → extractText()) para
 *  el mismo tipo de evento -- Codex habla su propio protocolo JSON-RPC
 *  real, no un shape inventado por esta app, asi que no hay una unica
 *  clave garantizada. Solo el subset de campos de nivel superior que
 *  extractText() tambien prueba primero -- no replica su recursion
 *  completa (esa vive en el renderer, sobre `unknown` mas general; aca
 *  alcanza con lo que Codex realmente manda en la practica, confirmado
 *  con evidencia real en la verificacion de esta tarea). */
function extractCodexDeltaText(params: unknown): string {
  if (typeof params !== 'object' || params === null) return ''
  const record = params as Record<string, unknown>
  const candidate = record.delta ?? record.text ?? record.content ?? record.message
  return typeof candidate === 'string' ? candidate : ''
}

/** Mensajeria entre ventanas, Paso 2, Tarea 1: nucleo de agent:send,
 *  factorizado para poder correr un turno real en CUALQUIER panel desde
 *  main, sin pasar por un IpcMainInvokeEvent -- panelId llega como
 *  parametro directo. El handler IPC real (mas abajo) pasa a ser un
 *  wrapper delgado: lee panelId del payload, llama a esta funcion.
 *
 *  Unico cambio de comportamiento real respecto al agent:send original: la
 *  rama Codex. sendTurn() de CodexClient NUNCA devolvio texto en su valor
 *  de resolucion (confirmado leyendo codex-client.ts) -- el texto viaja
 *  SOLO por los eventos que wireCodex ya reenvia (mismo protocolo real de
 *  Codex, notification con method 'item/agentMessage/delta'). Sin esto,
 *  runTurnForWindow() no tendria ningun texto que entregar cuando el panel
 *  DESTINO usa Codex -- la entrega cross-window (cross-window-messaging.ts)
 *  necesita el texto final, no solo saber que el turno completo. Se acumula
 *  ADEMAS del reenvio normal de wireCodex (que sigue mandando los mismos
 *  eventos al panel que corrio el turno, sin cambios) -- un listener
 *  temporal, vive solo durante este call, no altera nada del wiring
 *  existente. */
/** F0 del rediseño de sesiones en segundo plano (docs/_arch/verify_background_sessions_redesign.md):
 *  mismo valor real que el backstop absoluto del renderer (App.tsx,
 *  TURN_BACKSTOP_MS -- watchdog configurado x5, piso 15min) -- red de
 *  seguridad DUPLICADA a proposito, no un reemplazo: el watchdog del
 *  renderer (con pausa por actividad real de tool calls) sigue siendo el
 *  primero en disparar mientras un panel muestra el chat, este solo cubre
 *  el caso que hoy no tiene ningun backstop real -- un turno sin ningun
 *  panel mirandolo (comment original en runTurnForWindow ya documentaba
 *  este hueco). Quien dispare primero cancela el turno real; el otro
 *  encuentra turnInFlight ya en false y no hace nada. */
const MAIN_TURN_WATCHDOG_DEFAULT_SECONDS = 90
const MAIN_TURN_BACKSTOP_MULTIPLIER = 5
const MAIN_TURN_BACKSTOP_FLOOR_MS = 900_000

/** E3.0 (H5): silencio maximo de Codex durante un turno (sin notificaciones ni pedidos) antes de cortarlo. Misma
 *  ventana que el reloj fijo de antes (120 s), ahora de inactividad. AMATISTA_CODEX_IDLE_MS: solo para pruebas. */
const CODEX_TURN_IDLE_MS = 120_000
function codexTurnIdleMs(): number {
  const override = Number(process.env.AMATISTA_CODEX_IDLE_MS)
  return Number.isFinite(override) && override > 0 ? override : CODEX_TURN_IDLE_MS
}

function mainTurnBackstopMs(): number {
  // Mismo patron real que AMATISTA_MCP_PIPE (F1, verify_read_image_design.md):
  // opt-in, default sin cambios si no esta seteada -- permite verificacion
  // real del backstop de main sin esperar el piso real de produccion (15min).
  const override = Number(process.env.AMATISTA_MAIN_BACKSTOP_MS)
  if (Number.isFinite(override) && override > 0) return override
  const configured = settings.turnWatchdogSeconds
  const watchdogSeconds = typeof configured === 'number' && Number.isFinite(configured) && configured > 0
    ? configured
    : MAIN_TURN_WATCHDOG_DEFAULT_SECONDS
  return Math.max(watchdogSeconds * 1000 * MAIN_TURN_BACKSTOP_MULTIPLIER, MAIN_TURN_BACKSTOP_FLOOR_MS)
}

export async function runTurnForWindow(chatId: string, payload: RunTurnPayload): Promise<RunTurnResult> {
  const session = getSession(chatId)
  if (!session.activeRuntime) throw new Error('Agente no conectado.')

  // PIEZA 3 del fix del Hallazgo 1 (docs/_arch/verify_parallel_idle_detection_design.md,
  // Tarea 4): guard de entrada -- se chequea el valor PREVIO de turnInFlight
  // ANTES de setearlo (nunca rechazar el propio turno recien marcado). Vuelve
  // la invariante "nunca 2 turnos concurrentes en el mismo panel" AUTO-CUMPLIDA
  // para TODOS los llamadores (parallel_ask, send_to_window, agent:send del
  // UI), no solo parallel_ask -- de paso tapa el gap preexistente de
  // send_to_window, que nunca tuvo ningun chequeo de ocupacion.
  if (session.turnInFlight) {
    throw new Error('Ya hay un turno en vuelo en este panel -- espera a que termine antes de mandar otro.')
  }
  // PIEZA 1: senal de ocupacion UNIFICADA (Opcion A del diseno) -- seteada
  // aca, ANTES de bifurcar por runtime, y limpiada en el finally de abajo que
  // cubre TODOS los caminos de salida (exito, error, cancelacion) de los 3
  // branches. A diferencia de currentTurnAbort (solo API), esto es fiable
  // para los 3 runtimes: un runtime futuro agregado como una rama nueva en
  // dispatchTurnForWindow() queda cubierto sin tocar idlePanels(). currentTurnAbort
  // queda intacto como handle de cancel de API (desconflaciado: turnInFlight
  // es la SEÑAL de ocupacion, currentTurnAbort el HANDLE de cancel de API).
  session.turnInFlight = true
  // E5.3: un turno de la PC deja su esfuerzo para los mensajes del telefono (que no lo eligen).
  if (!payload.injectedBy) session.lastPcEffort = payload.effort
  // E1.6: promesa que se resuelve al final del `finally` de abajo (el turno termino del todo). cancelTurnAndWait()
  // (runtime-state.ts) la usa para cerrar la app, editar o regenerar sin pisar un turno a medio terminar.
  let markTurnSettled!: () => void
  session.turnSettled = new Promise<void>(resolve => { markTurnSettled = resolve })
  session.currentRunDiscarded = false
  // F1 del rediseño de sesiones en segundo plano: "desde cuando" corre este
  // turno -- unico dato que le faltaba a turnInFlight para poder anunciar
  // actividad en segundo plano (badge/vista agregada, ver broadcastBackgroundActivity()
  // en runtime-state.ts). Limpiado en el finally de abajo, mismo ciclo de
  // vida exacto que turnInFlight.
  session.turnStartedAt = Date.now()
  // docs/_arch/verify_origin_signal_design.md: señal de cancelacion
  // UNIFORME para los 3 runtimes -- creada aca, mismo punto e igual criterio
  // que turnInFlight arriba (antes de bifurcar), a diferencia de
  // currentTurnAbort (solo se crea dentro del branch API). Disparada por
  // cancelSessionTurn()/disconnectSession(), consumida hoy solo por
  // runParallelAsk() para cascadear la cancelacion del origen a las
  // sub-tareas hijas sin importar que runtime corria el origen.
  session.turnAbortSignal = new AbortController()
  // E1.3 (docs/_arch/evolucion/CONTRACT_E1_EJECUCION_CONFIABLE.md §3.2): la ejecucion se abre aca -- despues de los
  // guards (un turno rechazado no deja fila) y antes de llamar al runtime -- con la identidad del motor de la SESION.
  // `run/started`/`run/finished` son eventos propios de main, para TODOS los runtimes; los `turn/*` de cada runtime
  // siguen intactos (el renderer los usa para su estado de turno, y un turn/completed extra lo romperia).
  const run = beginRun(chatId, engineIdentityOf(session, payload), resolveTaskForRun(chatId, payload.taskId))
  session.currentRunId = run.runId
  session.currentTurnSteps = [] // E1.5: pasos de herramientas de ESTE turno
  session.currentToolRunning = null
  sendSessionEvent(chatId, {
    kind: 'notification',
    method: 'run/started',
    params: {
      runId: run.runId, startedAt: run.startedAt, runtime: session.activeRuntime, providerId: session.provider?.id ?? payload.providerId, modelId: session.model?.id ?? payload.modelId,
      ...(run.taskId ? { taskId: run.taskId } : {}),
      // E5.3: el panel de la PC trata como propio un turno que mando el telefono (vigilancia, Detener, cola).
      ...(payload.injectedBy?.source ? { source: payload.injectedBy.source } : {})
    }
  })
  // E1.4 (docs/_arch/evolucion/CONTRACT_E1_EJECUCION_CONFIABLE.md §3.2): el texto del asistente lo guarda main, con
  // el mismo id que viaja como `itemId` y que el renderer usa para ese mensaje (doble escritura idempotente).
  const output = new AssistantOutputWriter(payload.chatId?.trim() || session.activeChatId, {
    providerId: session.provider?.id ?? payload.providerId,
    modelId: session.model?.id ?? payload.modelId,
    runtime: session.activeRuntime ?? undefined
  }, { steps: () => [...session.currentTurnSteps] }) // E1.5: los pasos se guardan con el mensaje
  session.currentOutput = output
  // E2.5 (contrato E2 §4.3): foto del workspace ANTES de que el runtime empiece. Solo en las ejecuciones de una tarea
  // (la evidencia es de las tareas, y git status en un repo grande puede tardar); nunca lanza.
  const measuredWorkspace = run.taskId && session.activeWorkspace ? session.activeWorkspace : null
  let workspaceBefore: WorkspaceSnapshot | null = null
  if (measuredWorkspace) {
    enterWorkspace(run.runId, measuredWorkspace)
    workspaceBefore = await takeWorkspaceSnapshot(measuredWorkspace)
    setRunWorkspaceSnapshot(run, 'before', workspaceBefore)
  }
  let lifecycle: RunLifecycle = 'fallido'
  let failure: string | undefined
  let runError: RunError | undefined // E4.2
  const errorProvider = session.provider?.type ?? session.activeRuntime ?? 'desconocido'
  let backstopFired = false
  const backstopMs = mainTurnBackstopMs()
  const backstopTimer = setTimeout(() => {
    if (!session.turnInFlight) return
    backstopFired = true
    session.cancelCurrentTurn?.()
    session.currentTurnAbort?.abort()
    const backstopError = `ERROR AGENTE: el turno lleva mas de ${Math.round(backstopMs / 1000)}s sin completarse (backstop de main -- red de seguridad absoluta, cubre el caso sin ningun panel mostrando este chat). El turno se cerro.`
    // E1.4: main guarda el aviso con el texto EXACTO que muestra el renderer para un evento 'error'
    // (`ERROR AGENTE: ${error}`, App.tsx) y le pasa el id, asi el guardado del renderer es el mismo mensaje.
    const messageId = persistSystemNotice(payload.chatId?.trim() || session.activeChatId, `ERROR AGENTE: ${backstopError}`)
    sendSessionEvent(chatId, {
      kind: 'notification',
      method: 'error',
      params: { error: backstopError, messageId }
    })
  }, backstopMs)
  try {
    const result = await dispatchTurnForWindow(chatId, payload, session, output)
    if (backstopFired) {
      lifecycle = 'fallido'
      failure = `backstop de main: el turno supero ${Math.round(backstopMs / 1000)}s`
      runError = { kind: 'timeout', provider: errorProvider, excerpt: runErrorExcerpt(failure) }
    } else {
      lifecycle = result.cancelled ? 'cancelado' : result.success ? 'terminado' : 'fallido'
      if (lifecycle === 'cancelado') runError = { kind: 'cancelled', provider: errorProvider, excerpt: 'Turno cancelado.' }
      if (lifecycle === 'fallido') {
        failure = result.failure?.message
        runError = result.failure ? runErrorFrom(result.failure, errorProvider) : { kind: 'unknown', provider: errorProvider, excerpt: 'El turno termino sin exito y sin motivo informado.' }
      }
    }
    return result
  } catch (error) {
    lifecycle = 'fallido'
    failure = error instanceof Error ? error.message : String(error)
    runError = backstopFired
      ? { kind: 'timeout', provider: errorProvider, excerpt: runErrorExcerpt(failure) }
      : runErrorFrom(error, errorProvider) // E4.2
    // E2.2: un error que corta el turno (el camino API lo lanza, no lo emite como evento) tambien queda como `error`
    // en el registro, igual que los que llegan por el flujo de eventos.
    appendRunEvent(run, 'error', { message: failure.length > 1000 ? `${failure.slice(0, 999)}…` : failure })
    throw error
  } finally {
    clearTimeout(backstopTimer)
    output.close() // texto en streaming que haya quedado sin guardar (un error a mitad de turno)
    session.currentOutput = null
    session.currentToolRunning = null
    cancelPendingServerRequests(chatId, 'fin del turno') // E1.5: un pedido de Codex no sobrevive a su turno (E2.4: queda anulado en el registro)
    // E2.5: foto DESPUES y lo que cambio la ejecucion (incluido lo que un CLI o Codex edito sin pasar por las tools).
    if (measuredWorkspace && workspaceBefore) {
      try {
        const workspaceAfter = await takeWorkspaceSnapshot(measuredWorkspace)
        setRunWorkspaceSnapshot(run, 'after', workspaceAfter)
        const ambiguous = leaveWorkspace(run.runId, measuredWorkspace)
        const change = await describeWorkspaceChange(workspaceBefore, workspaceAfter, measuredWorkspace, ambiguous)
        appendRunEvent(run, 'workspace_change', change as unknown as Record<string, unknown>)
      } catch (error) {
        leaveWorkspace(run.runId, measuredWorkspace)
        console.error('[amatista] no se pudo medir el cambio del workspace', error)
      }
    }
    const endedAt = endRun(run, lifecycle, failure, runError)
    // E2.2: la ejecucion de una tarea termino -- se recalcula su estado de evidencia (nunca rompe el cierre del turno).
    if (run.taskId) {
      try { refreshTaskEvidence(run.taskId) } catch (error) { console.error('[amatista] estado de evidencia de la tarea', error) }
    }
    session.currentRunId = null
    sendSessionEvent(chatId, {
      kind: 'notification',
      method: 'run/finished',
      params: { runId: run.runId, endedAt, lifecycle, ...(failure ? { failure } : {}) }
    })
    // F1 del rediseño de sesiones en segundo plano: se decide ANTES de
    // limpiar turnInFlight/turnStartedAt -- "el turno termino y en ESE
    // momento ningun panel lo estaba mostrando" es justo la condicion
    // pedida ("dispara solo cuando el usuario NO esta viendo ya ese chat";
    // si lo esta viendo, el resultado ya aparecio en pantalla, notificacion
    // redundante). Reusa la MISMA API (Notification, 'electron') ya
    // integrada/probada para la tool notify (tool-registry.ts) -- sin su
    // gate de aprobacion, porque esto no es una tool invocada por el
    // agente sino un aviso de estado del sistema.
    // K2: tambien si el chat esta en una cara de atras del cubo (enganchado, pero nadie lo esta mirando).
    if ((session.visiblePanelId === null || session.spatiallyHidden) && Notification.isSupported()) {
      const title = getChatTitle(chatId) ?? 'Un chat'
      new Notification({
        title: 'AMATISTA',
        body: `"${title}" termino de trabajar en segundo plano.`
      }).show()
    }
    // Limpieza SIEMPRE (incluida la cancelacion, PIEZA 5) -- ningun panel
    // queda marcado ocupado para siempre tras cancelar/fallar.
    session.turnInFlight = false
    session.turnStartedAt = null
    session.cancelCurrentTurn = null
    session.turnAbortSignal = null
    broadcastBackgroundActivity()
    session.turnSettled = null
    markTurnSettled() // E1.6: recien aca el turno termino del todo
  }
}

/** E5.3 (docs/_arch/evolucion/CONTRACT_E5_ASISTENTE_REMOTO.md §3.3): arranca un turno que inicia main (un mensaje del
 *  telefono) SIN esperarlo y devuelve el id de su ejecucion. Los dos guards de runTurnForWindow se comprueban antes,
 *  sincronicos: un rechazo es un resultado, nunca una promesa rechazada. runTurnForWindow abre la ejecucion (beginRun)
 *  antes de su primer await, asi que al volver de la llamada el id ya esta en la sesion (lo comprueba
 *  remote-messages.test.ts). Quien llama atiende `settled` (un error del turno no queda sin manejar). */
export type StartTurnResult =
  | { ok: true; runId: string; settled: Promise<RunTurnResult> }
  | { ok: false; error: 'not_connected' | 'busy' }
export function startTurnFromMain(chatId: string, payload: RunTurnPayload): StartTurnResult {
  const session = sessionRegistry.get(chatId)
  if (!session?.activeRuntime) return { ok: false, error: 'not_connected' }
  if (session.turnInFlight) return { ok: false, error: 'busy' }
  const settled = runTurnForWindow(chatId, payload)
  return { ok: true, runId: session.currentRunId ?? '', settled }
}

/**
 * E5.6 (docs/_arch/evolucion/CONTRACT_E5_ASISTENTE_REMOTO.md §3.3 y §3.5): corre un procedimiento desde main, SIN
 * modelo, en el chat de una sesion conectada -- lo inicia el telefono. Mismo ciclo de vida de ocupacion que un turno
 * (turnInFlight, una ejecucion con id, `run/started` con source 'phone' para que el panel de la PC lo trate como propio
 * y muestre Detener, y la cancelacion con runId de E5.2) y las MISMAS aprobaciones de siempre, en ese chat: el
 * procedimiento corre por toolRegistry.execute con el contexto de la sesion, igual que lo correria el modelo. Los
 * guards son sincronicos: un rechazo es un resultado. En el chat quedan dos avisos: que empezo y como termino.
 */
export type StartProcedureResult =
  | { ok: true; runId: string; settled: Promise<ProcedureRunRecord | null> }
  | { ok: false; error: 'not_connected' | 'busy' | 'no_workspace' }

export function startProcedureFromMain(chatId: string, name: string, inputs: Record<string, string>, origin: { deviceName: string }): StartProcedureResult {
  const session = sessionRegistry.get(chatId)
  if (!session?.activeRuntime) return { ok: false, error: 'not_connected' }
  if (session.turnInFlight) return { ok: false, error: 'busy' }
  if (!session.activeWorkspace) return { ok: false, error: 'no_workspace' }
  session.turnInFlight = true
  let markTurnSettled!: () => void
  session.turnSettled = new Promise<void>(resolve => { markTurnSettled = resolve })
  session.currentRunDiscarded = false
  session.turnStartedAt = Date.now()
  const abort = new AbortController()
  session.turnAbortSignal = abort
  // Detener en la PC y la cancelacion con runId del telefono (cancelSessionTurn) llegan por aca.
  session.cancelCurrentTurn = () => abort.abort()
  const providerId = session.provider?.id ?? ''
  const modelId = session.model?.id ?? ''
  const run = beginRun(chatId, engineIdentityOf(session, { text: '', providerId, modelId, sandbox: session.sandbox }), resolveTaskForRun(chatId))
  session.currentRunId = run.runId
  session.currentTurnSteps = []
  session.currentToolRunning = null
  appendRunEvent(run, 'procedure_started', { name, origin: 'phone', deviceName: origin.deviceName })
  sendSessionEvent(chatId, {
    kind: 'notification',
    method: 'run/started',
    params: { runId: run.runId, startedAt: run.startedAt, runtime: session.activeRuntime, providerId, modelId, ...(run.taskId ? { taskId: run.taskId } : {}), source: 'phone', procedure: name }
  })
  const notice = (text: string): void => {
    const id = persistSystemNotice(chatId, text)
    sendToChatWindow(chatId, 'chat:incomingMessage', { id, chatId, role: 'system', text })
  }
  const inputText = Object.entries(inputs).map(([key, value]) => `${key}=${value}`).join(', ')
  notice(`📱 «${origin.deviceName}» inicio el procedimiento «${name}»${inputText ? ` (${inputText})` : ''}.`)
  const settled = (async (): Promise<ProcedureRunRecord | null> => {
    let lifecycle: RunLifecycle = 'fallido'
    let failure: string | undefined
    let record: ProcedureRunRecord | null = null
    let closing = ''
    try {
      const result = await toolRegistry.execute(`${COMPOSED_TOOL_PREFIX}${name}`, inputs, buildSessionToolContext(chatId, session))
      record = result.procedure ?? null
      if (record) {
        lifecycle = record.status === 'cancelado' ? 'cancelado' : 'terminado'
        const checks = record.checks.map(check => `${check.outcome === 'ok' ? '✓' : check.outcome === 'fail' ? '✗' : '?'} ${check.label}`)
        closing = `📱 Procedimiento «${name}»: ${PROCEDURE_STATUS_LABEL[record.status]} -- ${record.reason}.${checks.length ? `\n${checks.join('\n')}` : ''}`
      } else {
        failure = result.output.length > 1000 ? `${result.output.slice(0, 999)}…` : result.output
        closing = `📱 Procedimiento «${name}»: no se pudo correr -- ${failure}`
      }
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error)
      closing = `📱 Procedimiento «${name}»: error -- ${failure}`
      appendRunEvent(run, 'error', { message: failure.length > 1000 ? `${failure.slice(0, 999)}…` : failure })
    } finally {
      notice(closing)
      const endedAt = endRun(run, lifecycle, failure)
      if (run.taskId) {
        try { refreshTaskEvidence(run.taskId) } catch (error) { console.error('[amatista] estado de evidencia de la tarea', error) }
      }
      session.currentRunId = null
      sendSessionEvent(chatId, { kind: 'notification', method: 'run/finished', params: { runId: run.runId, endedAt, lifecycle, ...(failure ? { failure } : {}) } })
      session.turnInFlight = false
      session.turnStartedAt = null
      session.cancelCurrentTurn = null
      session.turnAbortSignal = null
      broadcastBackgroundActivity()
      session.turnSettled = null
      markTurnSettled()
    }
    return record
  })()
  return { ok: true, runId: run.runId, settled }
}

/** E1.3: identidad del motor de una ejecucion, tomada de la sesion (lo conectado), no del panel. */
function engineIdentityOf(session: SessionRuntimeState, payload: RunTurnPayload): EngineIdentity {
  return {
    providerId: session.provider?.id ?? payload.providerId,
    providerType: session.provider?.type ?? 'anthropic',
    modelId: session.model?.id ?? payload.modelId,
    modelString: session.model?.model ?? '',
    runtime: session.activeRuntime ?? '',
    sandbox: session.sandbox,
    ...(payload.effort ? { effort: payload.effort } : {}),
    planMode: { active: session.planModeActive, enforced: session.planModeEnforced },
    ...(session.provider?.authMode ? { authMode: session.provider.authMode } : {}) // E4.3
  }
}

/** PIEZA 1: cuerpo real del turno, extraido para que runTurnForWindow() sea
 *  el unico dueño del ciclo de vida de turnInFlight (set + guard + finally).
 *  `session` llega como parametro (ya resuelto y validado por el wrapper) --
 *  el cuerpo es identico al de antes, no se reindenta. */
async function dispatchTurnForWindow(chatId: string, payload: RunTurnPayload, session: SessionRuntimeState, output: AssistantOutputWriter): Promise<RunTurnResult> {
  // Se captura AHORA, antes de cualquier await: si el usuario cambia de chat
  // (o de workspace) mientras esta llamada sigue en vuelo, session.activeChatId /
  // session.activeWorkspace pueden apuntar a otro chat para cuando la
  // respuesta llegue. Sin esto, sendSessionEvent() etiquetaria la
  // respuesta de ESTE turno con el chat que quedo activo despues,
  // mezclando historial entre chats.
  const requestChatId = payload.chatId?.trim() || session.activeChatId
  const requestWorkspace = session.activeWorkspace
  // E1.4: turno iniciado por main -- el pedido se guarda como mensaje de usuario del chat destino y, si ese chat se
  // ve en un panel, se le muestra (mismo canal que el resultado de send_to_window en el chat de origen).
  if (payload.injectedBy) {
    const stored = persistInjectedUserMessage(requestChatId, payload.text, payload.injectedBy.fromLabel, payload.injectedBy.source)
    if (stored && requestChatId) sendToChatWindow(requestChatId, 'chat:incomingMessage', stored as unknown as Record<string, unknown>)
  }
  // Fase 22c: si esta sesion ya se conecto, provider/model ya estan
  // guardados en la sesion (agent:connect) -- se usan directo, SIN volver
  // a buscarlos en settings.providers. Es el chokepoint real confirmado
  // en la investigacion previa: settings.providers es config global
  // compartida, y otro panel puede borrar/deshabilitar este mismo
  // provider/modelo mientras esta sesion sigue conectada y funcionando
  // (el runtime ya conectado -- apiRuntime/cliRuntime/codexClient -- nunca
  // vuelve a mirar settings por su cuenta, confirmado con grep). El
  // fallback a settings.providers.find(...) queda solo para el caso
  // defensivo de una sesion sin provider/model guardado (no deberia
  // pasar para una sesion con activeRuntime seteado, pero no asume).
  const provider = session.provider ?? settings.providers.find(item => item.id === payload.providerId)
  const model = session.model ?? provider?.models.find(item => item.id === payload.modelId)
  if (!provider || !model) throw new Error('Modelo/proveedor no disponible.')
  const context = buildRuntimeContext({
    workspace: session.activeWorkspace,
    text: payload.text,
    history: payload.history,
    attachments: runtimeAttachmentView(payload.attachments),
    chatId: requestChatId,
    provider,
    model,
    // "Modo plan" (docs/_arch/verify_plan_mode_design.md): estado REAL de
    // la sesion en este momento -- session.planModeActive puede haber
    // cambiado desde el ultimo turno (enablePlanMode()/disablePlanMode()),
    // se lee fresco aca, no se cachea.
    planModeActive: session.planModeActive,
    planModeEnforced: session.planModeEnforced
  })
  // Bug real encontrado en la verificacion en vivo de la reintegracion de
  // claude-cli (no anticipado en el diseno): --no-session-persistence
  // (cli-agent-runtime.ts) impide que Claude Code CLI persista el session
  // id a disco -- --resume <id> en el turno siguiente falla real ("No
  // conversation found with session ID: ..."), confirmado reproduciendo un
  // turno de 2 pasos real (texto + imagen) contra el binario real. A
  // diferencia de Codex (proceso app-server vivo durante toda la conexion,
  // mantiene su propio estado en memoria pese a ephemeral:true) claude-cli
  // spawnea un proceso NUEVO por turno -- sin persistencia a disco no hay
  // forma real de continuidad server-side. Fix: model.runtime==='claude-cli'
  // manda SIEMPRE el contexto completo (nunca solo el texto crudo del turno
  // actual), no solo en el primer turno -- ya no depende de --resume, que
  // cli-agent-runtime.ts dejo de intentar para este runtime (ver comentario
  // ahi). El resto de los runtimes CLI/Codex no cambian este criterio.
  // Desde 2026-12-13 claude-cli tiene un proceso vivo por chat: el contexto completo se sigue mandando SIEMPRE hasta
  // cli-agent-runtime.ts, que decide si alcanza con lo nuevo (formatContinuation) o hay que empezar de nuevo.
  const seedContext =
    model.runtime === 'claude-cli' ||
    (!session.activeContextSeeded && context.history.length > 0)
      ? context
      : undefined

  if (session.activeRuntime === 'codex') {
    if (!session.codexClient || !session.activeThreadId) throw new Error('Codex no esta conectado.')
    const client = session.codexClient
    // Hallazgo real durante la verificacion de esta tarea, no supuesto:
    // sendTurn() (codex-client.ts) hace this.request('turn/start', ...) --
    // un RPC que resuelve apenas el app-server ACEPTA el turno (el ack de
    // 'turn/start'), NO cuando el turno termina. Confirmado con datos
    // reales: en la primera corrida, sendTurn() ya habia resuelto con un
    // SOLO evento de notificacion capturado (mcpServer/startupStatus),
    // antes de que llegara ningun delta -- el texto real llega DESPUES,
    // via 'item/agentMessage/delta' + 'turn/completed' (mismos eventos que
    // wireCodex ya reenvia al panel, sin cambios ahi). Timeout defensivo
    // si el turno nunca completa, no cuelga para siempre.
    let accumulatedText = ''
    // E1.5: texto final de Codex con el MISMO criterio que la interfaz (extractAssistantText sobre turn/completed,
    // shared/agent-event-text.ts); si no trae texto, lo acumulado de los deltas.
    let completedText = ''
    // E2.3: notificaciones de consumo de ESTE turno (filtradas por su id cuando se conoce).
    const codexTokenUpdates: unknown[] = []
    let codexTurnId: string | null = null
    let turnCancelled = false
    // E3.0 (docs/_arch/evolucion/CONTRACT_E3_PARALELISMO_AISLADO.md, H5): antes, a los 120 s TOTALES el turno se
    // daba por terminado con exito mientras el app-server seguia trabajando (el chat parecia libre). Ahora: 120 s SIN
    // NOTICIAS de Codex (se reinicia con cada notificacion o pedido; un pedido de aprobacion esperando al humano no
    // cuenta), y al vencer se CORTA de verdad (mismo corte que Detener) y el turno termina fallido con el motivo. Si
    // el proceso termina a mitad de turno, tambien falla en el acto (antes esperaba el reloj y "terminaba bien").
    const idleMs = codexTurnIdleMs()
    let codexTurnError: unknown = null // E4.2
    let timedOut = false
    let exitedDuringTurn: { code: unknown; signal: unknown } | null = null
    // PIEZA 5 del fix del Hallazgo 1 (docs/_arch/verify_parallel_idle_detection_design.md,
    // Tarea 3): `finishTurn` se HOISTEA fuera del executor para poder
    // desbloquear el waiter desde la cancelacion. Sutileza critica confirmada
    // en la investigacion: Codex NO tiene turn/interrupt de protocolo enviable
    // (turn/cancelled solo se ESCUCHA, nunca se envia), asi que la unica
    // cancelacion real es matar el proceso app-server -- pero matarlo NO emite
    // turn/completed/turn/cancelled, asi que sin desbloquear el waiter a mano
    // este colgaria hasta CODEX_TURN_TIMEOUT_MS (120s). El hook de cancelacion
    // llama finishTurn() explicito.
    let finishTurn: (() => void) | null = null
    const waitForCompletion = new Promise<void>(resolve => {
      let settled = false
      let timer: ReturnType<typeof setTimeout> | null = null
      const onIdle = (): void => {
        if (session.pendingServerRequests.size > 0) { arm(); return } // esperando al humano: no es silencio de Codex
        timedOut = true
        session.activeThreadId = null
        try { client.stop() } catch {}
        finishTurn?.()
      }
      const arm = (): void => {
        if (timer) clearTimeout(timer)
        timer = setTimeout(onIdle, idleMs)
      }
      const onServerRequest = (): void => arm()
      const onExit = (info: { code?: unknown; signal?: unknown }): void => {
        if (turnCancelled || timedOut) return
        exitedDuringTurn = { code: info?.code, signal: info?.signal }
        session.activeThreadId = null
        finishTurn?.()
      }
      const onNotification = (message: { method?: string; params?: unknown }): void => {
        arm()
        // E2.3: consumo del turno (thread/tokenUsage/updated) y su duracion (turn/completed).
        if (message.method === 'turn/started') codexTurnId = String(asRecord(asRecord(message.params).turn).id ?? '') || null
        if (message.method === 'thread/tokenUsage/updated') {
          const turnId = asRecord(message.params).turnId
          if (!codexTurnId || turnId === undefined || turnId === codexTurnId) codexTokenUpdates.push(message.params)
          setRunUsage(chatId, usageFromCodexTurn(codexTokenUpdates))
        }
        if (message.method === 'item/agentMessage/delta') {
          const delta = extractCodexDeltaText(message.params)
          accumulatedText += delta
          output.adoptMessageId(codexMessageKey(message.params))
          output.append(delta)
        } else if (message.method === 'turn/completed' || message.method === 'turn/cancelled') {
          if (message.method === 'turn/completed') {
            // E4.2: Codex informa un turno fallido con turn.status 'failed' y turn.error (codexErrorInfo); antes se
            // registraba como terminado.
            const completedTurn = asRecord(asRecord(message.params).turn)
            if (completedTurn.status === 'failed') codexTurnError = completedTurn.error ?? {}
            completedText = extractAssistantText(message.params)
            output.adoptMessageId(codexMessageKey(message.params))
            setRunUsage(chatId, usageFromCodexTurn(codexTokenUpdates, message.params))
          }
          finishTurn?.()
        }
      }
      finishTurn = (): void => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        client.off('notification', onNotification)
        client.off('serverRequest', onServerRequest)
        client.off('exit', onExit)
        resolve()
      }
      client.on('notification', onNotification)
      client.on('serverRequest', onServerRequest)
      client.on('exit', onExit)
      arm()
    })
    // PIEZA 5: hook de cancelacion real para Codex -- cancelSessionTurn()
    // (runtime-state.ts) lo invoca. Mata el proceso (destructivo: el thread
    // muere con el, requiere reconexion) Y desbloquea el waiter en el acto.
    // activeThreadId=null a proposito: el thread ya no existe, asi el proximo
    // turno cae en el guard limpio "Codex no esta conectado" de arriba en vez
    // de un error confuso de escritura sobre un proceso muerto.
    session.cancelCurrentTurn = (): void => {
      turnCancelled = true
      session.activeThreadId = null
      try { client.stop() } catch {}
      finishTurn?.()
    }
    try {
      await client.sendTurn({
        threadId: session.activeThreadId,
        text: payload.text,
        model: model.model,
        workspace: resolvedWorkspace(session.activeWorkspace),
        context: seedContext,
        effort: payload.effort
      })
    } catch (error) {
      // Si ya se cancelo, el proceso muerto hace rechazar turn/start -- es
      // esperado, no un fallo real. Cualquier otro error si se propaga.
      if (!turnCancelled && !timedOut && !exitedDuringTurn) {
        // E3.0: el turno no arranco -- se sueltan el reloj y los listeners (TS no ve la asignacion del executor).
        (finishTurn as (() => void) | null)?.()
        throw error
      }
    }
    await waitForCompletion
    if (timedOut) {
      throw new RunFailure(`Codex no dio noticias en ${Math.round(idleMs / 1000)} s: se corto su proceso y el turno no termino. Reconecta para seguir.`, 'timeout')
    }
    if (exitedDuringTurn) {
      const exit = exitedDuringTurn as { code: unknown; signal: unknown }
      throw new RunFailure(`El proceso de Codex termino a mitad del turno (codigo ${String(exit.code ?? '?')}${exit.signal ? `, senal ${String(exit.signal)}` : ''}). Reconecta para seguir.`, 'unknown')
    }
    session.activeContextSeeded = true
    // Fix real (docs/_arch/verify_stop_button_codex_design.md): a diferencia
    // de los branches API/CLI de arriba, este branch nunca emitia ningun
    // sendSessionEvent() al cancelar -- el proceso app-server SI moria
    // (cancelCurrentTurn de arriba ya mata el proceso real), pero el
    // renderer nunca se enteraba: turnActive solo se limpia via el handler
    // de la notificacion 'turn/cancelled' (handleAgentEvent(), App.tsx), asi
    // que el boton "Detener" no tenia ningun efecto visible hasta que el
    // watchdog de turno expiraba solo. Mismo patron EXACTO que los otros 2
    // branches -- unica notificacion nueva, sin tocar el protocolo JSON-RPC
    // de Codex (confirmado que no expone un metodo real de cancelacion
    // enviable; matar el proceso sigue siendo la unica cancelacion real).
    if (turnCancelled) {
      output.cancelled(accumulatedText)
      sendSessionEvent(chatId, {
        chatId: requestChatId,
        workspace: requestWorkspace,
        kind: 'notification',
        method: 'turn/cancelled',
        params: { partialText: accumulatedText || undefined, itemId: output.messageId }
      })
    } else {
      output.finish(completedText || accumulatedText)
    }
    // Fix real (docs/_arch/verify_codex_compaction_need.md): mismo patron
    // fire-and-forget que los branches API (mas abajo) y CLI (f54cda8) --
    // Codex NO necesita esto para su thread vivo (compactacion nativa real
    // del propio app-server, confirmada empiricamente con una conversacion
    // real forzando el limite, ver el doc de investigacion) -- esto es
    // exclusivamente para que el PROXIMO reconnect (thread nuevo,
    // ephemeral:true, sin nada de la memoria en proceso del thread viejo)
    // tenga un resumen de respaldo real en buildRuntimeContext(), igual que
    // ya pasa para claude-cli/antigravity-cli/API. Antes de este fix,
    // maybeCompactChatInBackground() nunca se disparaba para turnos de
    // Codex (el return temprano de este branch quedaba fuera de los otros
    // 2 puntos donde ya se llama) -- un chat 100% Codex nunca generaba ese
    // resumen, asi que un reconnect solo tenia el recorte duro de
    // normalizeHistory(), sin ningun resumen de respaldo.
    // PIEZA 5: no compactar tras cancelar -- el cliente esta muerto (proceso
    // matado). El resto (turno normal) mantiene el fire-and-forget de siempre.
    if (requestChatId && !turnCancelled) {
      void maybeCompactChatInBackground({
        chatId: requestChatId,
        settings,
        fallbackProvider: provider,
        fallbackModel: model,
        runId: session.currentRunId ?? undefined // E4.1: el consumo de la compactacion queda en esta ejecucion
      })
    }
    if (codexTurnError !== null && !turnCancelled) {
      // E4.2: el aviso del error ya llego a la interfaz por la notificacion `error` de Codex; aca solo se registra.
      const { kind, httpStatus } = classifyCodexTurnError(codexTurnError)
      const failureMessage = String(asRecord(codexTurnError).message ?? '') || 'Codex informo el turno como fallido.'
      return { success: false, text: accumulatedText || undefined, failure: new RunFailure(failureMessage, kind, httpStatus !== undefined ? { httpStatus } : {}) }
    }
    return { success: true, cancelled: turnCancelled, text: accumulatedText || undefined }
  }

  // EXPERIMENTAL DeepSeek PWA (docs/_experiments/deepseek-pwa/CONTRACT.md): camino propio, un callback por turno
  // (sin wire*). Escribe por DOM y lee el stream de red real; la verdad del turno sale del stream
  // (describeStreamOutcome), nunca del icono del boton. Cero reintentos automaticos. Se integra a F0/F1/watchdog/
  // Detener sin nada especial: son los mismos eventos de sesion que emiten los demas runtimes.
  //
  // Tool-calling por TEXTO (docs/_experiments/deepseek-pwa-tools/CONTRACT.md, medido real: 8/8 tareas, 15/15
  // llamadas en el formato exacto pedido): desde afuera (UI de Amatista) esto sigue siendo UN turno, con
  // streaming/badges normales -- por dentro, un LOOP real de varios intercambios reales con DeepSeek, cada
  // TOOL_CALL real ejecutado via el MISMO toolRegistry.execute()/resolveApproval()/sandbox que ya usan los
  // demas runtimes (CERO atajos: ni siquiera se construye un ExecuteContext con hardConfirm/computerUseActive,
  // asi que las tools de Familia A/B quedan bloqueadas solas, sin logica de seguridad nueva que mantener).
  if (session.activeRuntime === 'deepseek-pwa') {
    if (!session.pwaRuntime) throw new Error('DeepSeek PWA no esta conectado.')
    const pwa = session.pwaRuntime
    // E1.2/E1.4: id unico del mensaje, el mismo que guarda main (output) y que usa el renderer.
    const itemId = output.messageId
    const emit = (method: string, params: Record<string, unknown>): void => {
      sendSessionEvent(chatId, { chatId: requestChatId, workspace: requestWorkspace, kind: 'notification', method, params })
    }
    const coalescer = new DeltaCoalescer(delta => {
      emit('item/agentMessage/delta', { itemId, delta })
      output.append(delta) // E1.4: guardado en streaming, como mucho cada 2 s
    })
    const thinkStep = 'Pensamiento profundo (DeepThink)'
    let thinking = false

    // Streaming en vivo: las lineas TOOL_CALL nunca aparecen como texto del mensaje visible, solo como un paso
    // "Ejecutando: X" (mas abajo). ToolCallLineGate deja pasar el texto normal de cada ronda apenas puede y retiene
    // desde la primera linea "TOOL_CALL:" hasta el final de la ronda. La decision REAL siempre sale de
    // analyzeTextToolCall() sobre el texto COMPLETO de la ronda: el filtro es solo UX.
    const gate = new ToolCallLineGate()
    let shownThisRound = false
    let separatorPending = false
    let roundVisible = '' // lo que se mostro en vivo en esta ronda (para conservarlo si se pide corregir el formato)
    let formatCorrections = 0
    const pushVisible = (text: string): void => {
      if (!text) return
      if (separatorPending && text.trim()) { coalescer.push('\n\n'); separatorPending = false }
      coalescer.push(text)
      roundVisible += text
      if (text.trim()) shownThisRound = true
    }
    const settleGate = (dispatched: boolean, blockStart?: number): void => {
      pushVisible(gate.settle(dispatched, blockStart))
      if (dispatched && shownThisRound) separatorPending = true
      shownThisRound = false
      roundVisible = ''
    }
    // Texto que DeepSeek escribio antes de cada llamada despachada ("Voy a revisar el entorno..."): ya se vio en vivo,
    // asi que tambien queda en el mensaje final, en orden, antes de la respuesta.
    const preambles: string[] = []
    const withPreambles = (text: string): string => [...preambles, text].filter(part => part.trim()).join('\n\n')

    session.cancelCurrentTurn = (): void => { void pwa.cancelTurn() }

    // Tope real de rondas -- mismo concepto que settings.maxToolLoop ya usa el camino API (MAX_TOOL_LOOP),
    // pero con un default mas chico: cada ronda aca es un round-trip REAL contra la PWA (mucho mas caro que
    // una llamada de API), asi que 60 seria un tope irreal para este runtime especifico.
    const maxRounds = settings.maxToolLoop ?? 20
    // Correccion de alcance (docs/_experiments/deepseek-pwa-tools/CONTRACT.md): MISMOS 3 filtros de
    // visibilidad que ApiAgentRuntime.toolCatalog() ya aplica para los runtimes API -- calculados con el
    // mismo criterio exacto que esa rama (ver isPrincipalPanel/hasTavilyIntegration mas arriba en este
    // archivo, y session.planModeActive, "fresco sobre session" igual que sandbox). Deliberadamente NO
    // filtra Familia A/B/navegador: esas siempre aparecen, su seguridad real se aplica en EJECUCION (ver
    // ExecuteContext mas abajo), nunca ocultando su existencia.
    let outgoingText = deepSeekPwaOutgoingText(pwa, payload.text, requestChatId, context.history, {
      isPrincipalChat: isPrincipalChat(session.activeChatId ?? ''),
      hasWebSearchIntegration: hasTavilyIntegration(settings),
      planModeActive: session.planModeActive,
      extraDefinitions: listComposedToolDefinitions(session.activeWorkspace ?? undefined)
    })
    let finalOutcome: DeepSeekTurnOutcome | null = null
    let finalRemoteSessionId: string | null = null

    // Mismo ExecuteContext que los CLI via el pipe MCP (buildSessionToolContext, mas arriba).
    const buildPwaToolContext = (): ExecuteContext => buildSessionToolContext(chatId, session)

    // Termometro del limite de longitud (deepseek-pwa-thermometer.ts): nunca corta un turno si falla el archivo.
    let thermometerNotice: string | null = null
    const measure = (record: () => string | null): string | null => {
      try { return record() } catch (error) { console.error('[deepseek-pwa] termometro:', error); return null }
    }

    const deepseekRoundTokens: Array<number | null> = [] // E2.3: consumo informado por cada respuesta
    for (let round = 0; round < maxRounds; round++) {
      // E3.0 (H6): una cancelacion que llego ANTES de este envio (la cascada desde el turno de origen en sus primeros
      // instantes, o Detener mientras corria una herramienta) se perdia: pwa.send() reinicia su marca de "detener".
      // Se corta aca, sin mandar nada mas.
      if (session.turnAbortSignal?.signal.aborted) {
        settleGate(false)
        coalescer.finish()
        const partial = withPreambles('')
        if (partial) {
          output.finish(`${partial}${STOPPED_MARK}`)
          emit('item/completed', { itemId, item: { type: 'agentMessage', id: itemId, text: `${partial}${STOPPED_MARK}` } })
        }
        emit('turn/cancelled', {})
        return { success: true, cancelled: true, text: partial || undefined }
      }
      let result: Awaited<ReturnType<DeepSeekPwaRuntime['send']>>
      const startsConversation = !pwa.hasRemoteConversation()
      try {
        result = await pwa.send(outgoingText, {
          deepThink: payload.effort === DEEPSEEK_PWA_DEEPTHINK_EFFORT,
          // item/toolCall/status 'start' PAUSA el watchdog de turno del renderer mientras DeepSeek razona (puede
          // tardar minutos sin ningun delta de respuesta); 'done' lo reanuda y deja el paso en la lista del turno.
          onThinkStart: () => { thinking = true; emit('item/toolCall/status', { name: thinkStep, phase: 'start' }) },
          onResponseStart: () => { if (thinking) { thinking = false; emit('item/toolCall/status', { name: thinkStep, phase: 'done', ok: true }) } },
          onResponse: text => pushVisible(gate.push(text))
        })
      } finally {
        if (thinking) { emit('item/toolCall/status', { name: thinkStep, phase: 'done', ok: false }); thinking = false }
      }
      if (requestChatId && result.remoteSessionId) { finalRemoteSessionId = result.remoteSessionId; setChatRemoteSessionId(requestChatId, result.remoteSessionId) }
      session.activeContextSeeded = true
      deepseekRoundTokens.push(result.outcome.tokenUsage ?? null) // E2.3
      setRunUsage(chatId, usageFromDeepSeekRounds(deepseekRoundTokens))

      const verdict = describeStreamOutcome(result.outcome)
      if (verdict.kind !== 'error') {
        const notice = measure(() => recordDeepSeekExchange(result.remoteSessionId, outgoingText.length, result.outcome.responseText.length, startsConversation)?.announcement ?? null)
        if (notice) thermometerNotice = notice
      }
      if (verdict.kind === 'cancelled') {
        settleGate(false)
        coalescer.finish()
        // Cancelacion REAL (stop_stream, status INCOMPLETE): el parcial ya se transmitio bajo este itemId -- se
        // reemplaza ahi mismo con la marca (turn/cancelled con partialText crearia un 2do mensaje duplicado).
        const partial = withPreambles(result.outcome.responseText.trim())
        if (partial) {
          output.finish(`${partial}${STOPPED_MARK}`)
          emit('item/completed', { itemId, item: { type: 'agentMessage', id: itemId, text: `${partial}${STOPPED_MARK}` } })
        }
        emit('turn/cancelled', {})
        return { success: true, cancelled: true, text: partial || undefined }
      }
      if (verdict.kind === 'error') {
        settleGate(false)
        coalescer.finish()
        // Corte por longitud: se registra como observacion del termometro (solo si la conversacion se midio entera).
        const registered = verdict.limit === 'context-length' ? measure(() => recordDeepSeekLengthLimit(result.remoteSessionId, outgoingText.length)) : null
        const { kind, httpStatus } = classifyDeepSeekVerdict(verdict.limit, result.outcome) // E4.2
        throw new RunFailure(registered ? `${verdict.message}\n\n${registered}` : verdict.message, kind, httpStatus !== undefined ? { httpStatus } : {})
      }

      // Fix 2026-12-09 (tolerante al leer, estricto al ejecutar -- deepseek-pwa-tool-call.ts): se despachan las
      // llamadas que TERMINAN la respuesta, en cualquiera de las 4 formas (linea TOOL_CALL, XML, DSML nativo, JSON),
      // todas las del final y en orden. Lo que parece un pedido pero no se puede leer (roto, con texto despues, o
      // dentro de un bloque de codigo al final) NO se ejecuta: se le pide a DeepSeek que lo repita bien, hasta
      // MAX_FORMAT_CORRECTIONS veces por turno, sin intervencion del usuario. Una mencion en prosa es respuesta final.
      const analysis = analyzeTextToolCall(result.outcome.responseText)
      const correct = analysis.kind === 'rejected' && isCorrectable(analysis.reason) && formatCorrections < MAX_FORMAT_CORRECTIONS
      const visibleBefore = roundVisible
      settleGate(analysis.kind === 'calls' || correct, analysis.kind === 'calls' ? analysis.blockStart : undefined)

      if (correct) {
        formatCorrections++
        if (visibleBefore.trim()) preambles.push(visibleBefore.trim())
        emit('item/toolCall/status', { name: FORMAT_CORRECTION_STEP, phase: 'start' })
        emit('item/toolCall/status', { name: FORMAT_CORRECTION_STEP, phase: 'done', ok: true })
        outgoingText = withToolProtocolReminder(formatCorrectionMessage(analysis))
        continue
      }
      if (analysis.kind !== 'calls') {
        // Respuesta final real. Si quedo un pedido sin ejecutar (prosa, o ya sin correcciones), se dice honesto.
        const shown = analysis.kind === 'rejected'
          ? `${result.outcome.responseText}\n\n${describeRejectedToolCall(analysis)}`
          : result.outcome.responseText
        finalOutcome = { ...result.outcome, responseText: withPreambles(shown) }
        break
      }
      if (analysis.preamble) preambles.push(analysis.preamble)

      // TOOL_CALL real reconocido -- ejecuta la tool de VERDAD, MISMO toolRegistry.execute()/resolveApproval()/
      // sandbox que ya usan los demas runtimes -- cero atajos. Correccion de alcance: a diferencia de la
      // version anterior (4 tools, ExecuteContext minimo), ahora el catalogo ofrecido incluye Familia A
      // (computer use)/Familia B (close_app/lock_screen/power)/navegador embebido, asi que sus gates reales
      // se WIREAN aca (mismos closures EXACTOS que arma el camino API mas abajo en este archivo, ninguna
      // logica de seguridad nueva): hardConfirm sobre requestHardToolApproval() (Capa 2, incondicional,
      // nunca respeta toolTrustSession/danger-full-access) y computerUseActive/browserControlActive frescos
      // sobre `session` (Capa 1, toggles de sesion). lspManager/terminalExec quedan en `session.lspManager`/
      // `session.terminalManager` tal cual esten (null para esta conexion -- connectSessionForWindow() solo
      // los crea para runtimes API, alcance deliberado, ver runtime-state.ts): si son null, get_diagnostics/
      // find_definition/find_references/list_symbols/terminal_exec degradan solos con su mensaje honesto de
      // siempre ("este runtime no tiene..."), sin logica nueva que mantener aca.
      // Lote (fix 2026-12-09): todas las llamadas del final, en orden, cada una con su aprobacion de siempre. Detener
      // entre una y otra corta el lote (el control de arriba del loop cierra el turno como cancelado).
      const results: ToolRunResult[] = []
      for (const call of analysis.calls) {
        if (session.turnAbortSignal?.signal.aborted) break
        emit('item/toolCall/status', { name: call.name, phase: 'start', ...call.args })
        const toolResult = await toolRegistry.execute(call.name, call.args, buildPwaToolContext())
        // E2.2: con lineDiff, igual que el camino API (runtime-state.ts, wireApi): el paso muestra "+n -m" y el
        // registro de la ejecucion guarda el cambio (file_change).
        emit('item/toolCall/status', { name: call.name, phase: 'done', ok: toolResult.ok, ...call.args, ...(toolResult.ok && toolResult.lineDiff ? { lineDiff: toolResult.lineDiff } : {}) })
        results.push({ name: call.name, output: toolResult.output })
      }
      if (results.length < analysis.calls.length) continue
      outgoingText = toolResultMessage(results, analysis.ignoredCalls)
    }

    coalescer.finish()
    if (!finalOutcome) {
      // Tope de rondas alcanzado sin respuesta final -- mismo criterio honesto que el camino API
      // (MAX_TOOL_LOOP): nunca se inventa una respuesta, se dice la verdad y se cierra el turno.
      const message = withPreambles(`Se alcanzo el limite de ${maxRounds} rondas de tool-calling con DeepSeek PWA sin una respuesta final.`)
      output.finish(message)
      emit('item/completed', { itemId, item: { type: 'agentMessage', id: itemId, text: message } })
      if (thermometerNotice) emit('deepseek-pwa/contextNotice', { message: thermometerNotice, messageId: persistSystemNotice(requestChatId, thermometerNotice) })
      emit('turn/completed', {})
      return { success: true, text: message }
    }
    if (requestChatId && finalRemoteSessionId) setChatRemoteSessionId(requestChatId, finalRemoteSessionId)
    output.finish(finalOutcome.responseText)
    emit('item/completed', { itemId, item: { type: 'agentMessage', id: itemId, text: finalOutcome.responseText } })
    // Aviso del termometro: mensaje de sistema aparte (no ensucia la respuesta, y los mensajes de sistema nunca se
    // reenvian a DeepSeek como historial).
    if (thermometerNotice) emit('deepseek-pwa/contextNotice', { message: thermometerNotice, messageId: persistSystemNotice(requestChatId, thermometerNotice) })
    emit('turn/completed', {})
    return { success: true, text: finalOutcome.responseText }
  }

  const runtime = session.activeRuntime
  if (runtime === 'foundry' || runtime === 'gemini-api' || runtime === 'anthropic-api' || runtime === 'openai-chat') {
    if (!session.apiRuntime) throw new Error('Runtime API no disponible.')
    const abort = new AbortController()
    session.currentTurnAbort = abort
    try {
      // Fix real (docs/_arch/verify_compatible_migration_scope.md, Pieza 3):
      // payload.effort ya se threadeaba hasta cliRuntime.send() para
      // claude-cli/codex-subscription (mas abajo) -- ahora tambien hasta
      // apiRuntime.send(), que solo lo usa de verdad para kind:'openai-chat'
      // (ver ApiAgentRuntime.send()); foundry/anthropic-api/gemini-api lo
      // ignoran, mismo criterio que antigravity/gemini ya ignoraban effort.
      const result = await session.apiRuntime.send(payload.text, context, abort.signal, payload.effort)
      session.activeContextSeeded = true
      setRunUsage(chatId, usageFromApiResult(session.activeRuntime ?? 'api', result.usage)) // E2.3
      const itemId = output.messageId
      output.finish(result.text, result.attachments)
      sendSessionEvent(chatId, {
        chatId: requestChatId,
        workspace: requestWorkspace,
        kind: 'notification',
        method: 'item/agentMessage/delta',
        // Feature "generacion de imagenes": `attachments` viaja SOLO si
        // ApiAgentRuntime.send() genero alguna esta vuelta (undefined, no
        // array vacio, ver ApiAgentResult) -- el renderer (App.tsx,
        // handleAgentEvent -> appendAssistantMessage) los cuelga del
        // ChatMessage del asistente antes de persistirlo.
        params: { itemId, delta: result.text, attachments: result.attachments }
      })
      sendSessionEvent(chatId, {
        chatId: requestChatId,
        workspace: requestWorkspace,
        kind: 'notification',
        method: 'turn/completed',
        params: {}
      })
      // Fire-and-forget (Tarea 4 de Fase 6): dispara DESPUES de que la
      // respuesta ya se emitio al renderer, sin await — nunca agrega
      // latencia a este turno. maybeCompactChatInBackground nunca lanza
      // (atrapa todo adentro); el resultado, si lo hay, queda para el
      // PROXIMO turno.
      if (requestChatId) {
        void maybeCompactChatInBackground({
          chatId: requestChatId,
          settings,
          fallbackProvider: provider,
          fallbackModel: model,
          runId: session.currentRunId ?? undefined // E4.1: el consumo de la compactacion queda en esta ejecucion
        })
      }
      return { success: true, text: result.text }
    } catch (error) {
      if (error instanceof TurnCancelledError) {
        session.activeContextSeeded = true
        output.cancelled(error.partialText)
        sendSessionEvent(chatId, {
          chatId: requestChatId,
          workspace: requestWorkspace,
          kind: 'notification',
          method: 'turn/cancelled',
          params: { partialText: error.partialText, itemId: output.messageId }
        })
        // No se relanza: cancelar es un cierre limpio, no un error del
        // agente — el renderer no debe caer en agentState='error' por esto.
        return { success: true, cancelled: true, text: error.partialText }
      }
      const detail = error instanceof Error ? error.message : String(error)
      console.error(
        '[agent:send] apiRuntime.send() fallo:',
        error instanceof Error ? (error.stack ?? detail) : detail
      )
      throw new Error(`Error al procesar la respuesta del modelo: ${detail}`, { cause: error }) // E4.2: la causa clasificada viaja
    } finally {
      if (session.currentTurnAbort === abort) session.currentTurnAbort = null
    }
  }

  if (!session.cliRuntime) throw new Error('Runtime CLI no disponible.')
  const cliRuntime = session.cliRuntime
  // PIEZA 5 del fix del Hallazgo 1 (docs/_arch/verify_parallel_idle_detection_design.md,
  // Tarea 3): hook de cancelacion real para CLI -- cancelSessionTurn()
  // (runtime-state.ts) lo invoca. cancelTurn() mata activeProcess SIN el
  // reset de sessionId de stop() (preserva la continuidad --conversation de
  // Antigravity).
  session.cancelCurrentTurn = (): void => { cliRuntime.cancelTurn() }
  const emitCli = (method: string, params: Record<string, unknown>): void => {
    sendSessionEvent(chatId, { chatId: requestChatId, workspace: requestWorkspace, kind: 'notification', method, params })
  }
  // Claude escribe en vivo (claude-live-session.ts): el texto se ve y se guarda mientras llega, y cada herramienta
  // suya es un paso del turno, como en los demas runtimes. Antigravity sigue entregando todo al final.
  let streamed = false
  const coalescer = new DeltaCoalescer(delta => {
    emitCli('item/agentMessage/delta', { itemId: output.messageId, delta })
    output.append(delta)
  })
  try {
    // Reintegracion de claude-cli: effort vuelve a threadearse hasta
    // cliRuntime.send() -- CliAgentRuntime.send() lo ignora por completo si
    // el kind configurado es 'antigravity' (sendAntigravity() no lo recibe,
    // ver cli-agent-runtime.ts), asi que no hace falta gatear por runtime
    // aca tampoco.
    // `maxTurnsCli` (Configuracion -> Herramientas del workspace): refrescado
    // desde `settings` VIVO (runtime-state.ts) antes de cada turno -- mismo
    // patron que updateSandbox(): si cambio, el proximo turno reemplaza el
    // proceso vivo de Claude, asi que el limite de Configuracion aplica al
    // proximo turno sin reconectar el panel. Antigravity lo ignora (sin flag
    // equivalente en `agy`, ver AppSettings.maxTurnsCli).
    cliRuntime.updateMaxTurns(settings.maxTurnsCli)
    const result = await cliRuntime.send(payload.text, seedContext, payload.effort, {
      onText: delta => { streamed = true; coalescer.push(delta) },
      onToolStatus: params => { coalescer.flush(); emitCli('item/toolCall/status', params) }
    })
    coalescer.finish()
    session.activeContextSeeded = true
    // E2.3: el consumo sale del resultado crudo de cada CLI.
    setRunUsage(chatId, session.activeRuntime === 'antigravity' ? usageFromAntigravityEnvelope(result.raw) : usageFromClaudeResult(result.raw))
    const itemId = output.messageId
    output.finish(result.text)
    // Con streaming, el texto ya esta en pantalla: el final lo REEMPLAZA (agregarlo lo mostraria dos veces).
    if (streamed) emitCli('item/completed', { itemId, item: { type: 'agentMessage', id: itemId, text: result.text } })
    else emitCli('item/agentMessage/delta', { itemId, delta: result.text })
    emitCli('turn/completed', {})
    // Fix real (docs/_arch/verify_claude_cli_compaction_design.md, Hallazgo 3
    // de verify_external_review_findings.md): mismo patron fire-and-forget
    // que el branch API de arriba -- antes, claude-cli/antigravity-cli nunca
    // disparaban esto, asi que lo que normalizeHistory() recortaba del
    // historial (CONTEXT_TOKEN_BUDGET) no tenia ningun resumen de respaldo.
    // fallbackProvider/fallbackModel siguen siendo la conexion CLI actual
    // (misma firma que el branch API) -- resolveCompactionTarget() ya sabe
    // que hacer si esa conexion no sirve por si misma (subscription, sin
    // apiKey real): cae a un modelo dedicado si hay uno configurado, o a
    // cualquier otra conexion API-capable real del usuario, o no hace nada
    // si no hay ninguna -- nunca finge haber compactado.
    if (requestChatId) {
      void maybeCompactChatInBackground({
        chatId: requestChatId,
        settings,
        fallbackProvider: provider,
        fallbackModel: model,
        runId: session.currentRunId ?? undefined // E4.1: el consumo de la compactacion queda en esta ejecucion
      })
    }
    return { success: true, text: result.text }
  } catch (error) {
    // Fix real (docs/_arch/verify_cli_clean_cancellation_design.md):
    // mismo patron EXACTO que el branch API de arriba -- antes, matar
    // activeProcess hacia rechazar cliRuntime.send() con un error crudo
    // ("Claude terminó con código null.") que se veia identico a un crash
    // real, tanto para el watchdog (Fix 1, ayer) como para el boton
    // "Detener" manual. Con CliAgentRuntime.cancelTurn() marcando
    // cancelledByUs ANTES del kill, el handler 'exit' real ahora lanza
    // TurnCancelledError en vez del mensaje generico -- este catch la
    // reconoce igual que el branch API, cierra el turno limpio (nunca
    // agentState='error'), y NUNCA relanza para este caso puntual.
    // Cualquier OTRO error (crash genuino del binario, code!==0 real) sigue
    // propagandose identico a como lo hacia antes de este fix.
    coalescer.finish()
    if (error instanceof TurnCancelledError) {
      session.activeContextSeeded = true
      output.cancelled(error.partialText)
      sendSessionEvent(chatId, {
        chatId: requestChatId,
        workspace: requestWorkspace,
        kind: 'notification',
        method: 'turn/cancelled',
        params: { partialText: error.partialText, itemId: output.messageId }
      })
      return { success: true, cancelled: true, text: error.partialText }
    }
    throw error
  }
}

/** EXPERIMENTAL DeepSeek PWA: avisos al panel cuando la PWA necesita al usuario (login/captcha). Viajan por el mismo
 *  canal de eventos de sesion (F0: si no hay panel mirando se bufferizan y se reproducen al volver) y, si el chat no
 *  esta a la vista, ademas una notificacion real del SO (misma API que F1) para que el usuario abra ese chat. */
function deepSeekPwaHooks(chatId: string): DeepSeekPwaHooks {
  return {
    onNeedsHuman: (reason, message) => {
      sendSessionEvent(chatId, { kind: 'notification', method: 'deepseek-pwa/needsHuman', params: { reason, message, messageId: persistSystemNotice(chatId, message) } })
      if (!sessionRegistry.get(chatId)?.visiblePanelId && Notification.isSupported()) {
        new Notification({
          title: 'AMATISTA',
          body: `"${getChatTitle(chatId) ?? 'Un chat'}" (DeepSeek PWA) necesita tu intervencion: ${reason === 'login' ? 'iniciar sesion' : 'verificacion humana'}. Abri ese chat.`
        }).show()
      }
    },
    onHumanResolved: () => { sendSessionEvent(chatId, { kind: 'notification', method: 'deepseek-pwa/humanResolved', params: {} }) }
  }
}

/** EXPERIMENTAL DeepSeek PWA: DeepSeek guarda su propio historial por conversacion. Solo el PRIMER mensaje de una
 *  conversacion nueva lleva contexto de Amatista, como texto (la PWA no acepta system prompt): las instrucciones
 *  del protocolo de tool-calling por texto (docs/_experiments/deepseek-pwa-tools/CONTRACT.md, medido real: 8/8
 *  tareas, 15/15 llamadas en el formato exacto), la persona del chat, y un resumen acotado del historial previo
 *  si el chat ya tenia mensajes (ej. se cambio de modelo a DeepSeek). El system prompt de Amatista NO viaja:
 *  describe tools nativas que este runtime no tiene (usa su propio protocolo de texto en su lugar). */
function deepSeekPwaOutgoingText(
  pwa: DeepSeekPwaRuntime,
  text: string,
  chatId: string | null,
  history: ConversationMessage[],
  catalogOptions: ToolProtocolCatalogOptions
): string {
  if (pwa.hasRemoteConversation()) return withToolProtocolReminder(text)
  const parts: string[] = [buildToolProtocolInstructions(catalogOptions)]
  const persona = chatId ? getPersonaText(chatId)?.trim() : undefined
  if (persona) parts.push(`Instrucciones para esta conversacion:\n${persona}`)
  const recent = history.filter(message => message.role !== 'system' && message.text.trim()).slice(-12)
  if (recent.length > 0) {
    let transcript = recent.map(message => `${message.role === 'user' ? 'Usuario' : 'Asistente'}: ${message.text.trim()}`).join('\n\n')
    if (transcript.length > 6000) transcript = `...${transcript.slice(-6000)}`
    parts.push(`Contexto previo de esta conversacion (traido desde Amatista):\n${transcript}`)
  }
  return `${parts.join('\n\n')}\n\nTarea real: ${text}`
}

export interface ConnectSessionPayload {
  providerId: string
  modelId: string
  workspace?: string
  chatId?: string
  sandbox: SandboxMode
}

export interface ConnectSessionResult {
  connected: boolean
  runtime: string | null
  workspace: string | null
  workspaceIsDefault: boolean
  agentsMdWarning?: string
}

/** Mensajeria entre ventanas, Paso 3, Tarea 1: nucleo de agent:connect,
 *  factorizado con el MISMO criterio ya aplicado a runTurnForWindow() en
 *  Paso 2. panelId llega como parametro directo, sin depender de un
 *  IpcMainInvokeEvent real -- imposible de construir para un panel que no
 *  origino la llamada (el caso real que esto habilita: sendToWindowByTitle(),
 *  cross-window-messaging.ts, auto-conectando el panel DESTINO de
 *  send_to_window antes de correrle un turno). El handler IPC real (mas
 *  abajo) pasa a ser un wrapper delgado. */
/** E3.1: conectar una sesion de SUB-TAREA (parallel_ask), sin panel: cuenta en su propio tope (MAX_CONCURRENT_SUBTASKS, lo
 *  aplica el orquestador), no en el de los chats del usuario, y no cambia el proveedor ni el modelo sugeridos. */
export interface ConnectSessionOptions { subtaskOf?: SubtaskLink }

export async function connectSessionForWindow(chatId: string, payload: ConnectSessionPayload, options: ConnectSessionOptions = {}): Promise<ConnectSessionResult> {
    const provider = settings.providers.find(item => item.id === payload.providerId)
    if (!provider || !provider.enabled) throw new Error('Proveedor no disponible.')
    const model = provider.models.find(item => item.id === payload.modelId && item.enabled)
    if (!model) throw new Error('Modelo no disponible.')
    if (isUnsupportedLocalProvider(provider) || isUnsupportedLocalModel(model)) {
      throw new Error('Ollama/qwen2.5:7b esta desactivado: no hay compatibilidad real validada con este runtime.')
    }
    // EXPERIMENTAL DeepSeek PWA: guard de MAIN (el de la UI solo esconde el boton de crear la conexion). Rechaza
    // aunque la conexion exista por otra via (settings editado a mano, auto-conexion de send_to_window, UI
    // esquivada). Antes de cualquier efecto secundario, mismo criterio fail-fast que el tope de F0 de abajo.
    if (model.runtime === 'deepseek-pwa' && !settings.deepseekPwaAcknowledged) {
      throw new Error(
        'DeepSeek PWA esta bloqueado: primero hay que aceptar la advertencia de riesgo en Configuracion ' +
        '(uso NO oficial de la sesion web de DeepSeek, en contra de sus terminos de servicio, seccion 3.5(3); ' +
        'la cuenta podria ser restringida o suspendida).'
      )
    }

    // F0 del rediseño de sesiones en segundo plano (docs/_arch/verify_background_sessions_redesign.md):
    // tope de sesiones REALMENTE conectadas en simultaneo, confirmado con
    // el usuario -- separado de MAX_PANELS (App.tsx, puramente UI). Se
    // chequea ANTES de cualquier efecto secundario (disconnectSession()
    // de abajo incluido) -- fail fast, sin tocar nada de la sesion vieja
    // si el tope ya esta lleno. excludeChatId=chatId: reconectar la MISMA
    // sesion (cambio de proveedor/modelo, retry) nunca cuenta contra su
    // propio cupo.
    // Q1 (docs/_experiments/cubic-interface/Q1.md): el chat de Q piensa solo con runtimes que Amatista controla
    // herramienta por herramienta, trabaja en su carpeta vacia y en solo lectura, sin importar lo que pida el renderer.
    if (isQChat(chatId)) {
      if (!isQRuntimeSupported(model.runtime)) {
        throw new Error('Q necesita un modelo por API o Claude Code (suscripción). Codex, Antigravity y DeepSeek PWA traen herramientas propias que no se pueden limitar a su memoria.')
      }
      ensureQChat(provider.id, model.id)
      payload = { ...payload, workspace: qWorkspaceDir(), sandbox: 'read-only', chatId }
    }
    // Banco de pruebas L5: el analista del laboratorio, con la misma regla (runtimes controlados herramienta por
    // herramienta, carpeta vacia, solo lectura) sin importar lo que pida el renderer.
    if (isLabChat(chatId)) {
      if (!isQRuntimeSupported(model.runtime)) {
        throw new Error('El analista del laboratorio necesita un modelo por API o Claude Code (suscripción). Codex, Antigravity y DeepSeek PWA traen herramientas propias que no se pueden limitar al laboratorio.')
      }
      ensureLabChat(provider.id, model.id)
      payload = { ...payload, workspace: labChatWorkspaceDir(), sandbox: 'read-only', chatId }
    }

    if (!options.subtaskOf && countConnectedSessions(chatId) >= MAX_CONCURRENT_SESSIONS) {
      throw new Error(
        `Ya hay ${MAX_CONCURRENT_SESSIONS} chats conectados en simultaneo (el maximo actual) -- ` +
        'desconecta o cerra alguno antes de conectar uno nuevo.'
      )
    }

    // Fase 22b: antes mataba LA conexion global (cualquier otro panel
    // conectando o conectado). Ahora solo la sesion de ESTE panel --
    // otros paneles con su propia conexion activa no se ven afectados.
    //
    // Fix estructural (docs/_arch/verify_session_flags_survive_disconnect_design.md,
    // ya aprobado): antes de este fix, disconnectSession() apagaba
    // browserControlActive/computerUseActive de forma incondicional, y este
    // punto (una reconexion real disparada por el primer mensaje de un
    // panel nunca conectado) necesitaba un parche propio de
    // capturar-antes/re-armar-despues para no romper el flujo mas comun
    // (activar el toggle y mandar el primer mensaje en el mismo instante).
    // Ya no hace falta -- disconnectSession() dejo de tocar estos 2 campos
    // en absoluto (viven ahora como decision explicita del usuario, no como
    // estado que se resetea "por las dudas" en cada disconnect), asi que no
    // hay nada que capturar ni restaurar aca.
    disconnectSession(chatId)
    const session = getSession(chatId)
    // E3.1: antes de crear el runtime: sus aprobaciones van tambien al chat de origen desde la primera.
    session.subtaskOf = options.subtaskOf ?? null
    // Fase 22c: se guarda el objeto COMPLETO ya validado arriba contra
    // settings.providers -- agent:send va a usar esto directo de aca en
    // adelante, sin volver a buscarlo en settings.providers en cada turno
    // (ver justificacion completa en runtime-state.ts, SessionRuntimeState).
    session.provider = provider
    session.model = model
    // "Modo plan" (docs/_arch/verify_plan_mode_design.md, Tarea 2): copia
    // viva y mutable del sandbox real de ESTA conexion -- disconnectSession()
    // (arriba) ya reseteo planModeActive/planModeEnforced/priorSandbox, asi
    // que siempre se toma el valor fresco de payload.sandbox aca, nunca un
    // valor forzado de una conexion anterior. El resto de esta funcion usa
    // session.sandbox (no payload.sandbox directo) para que
    // enablePlanMode()/disablePlanMode() puedan mutarlo despues sin
    // reconectar.
    session.sandbox = payload.sandbox
    session.activeWorkspace = payload.workspace?.trim()
      ? realpathSync(payload.workspace)
      : defaultChatWorkspace()
    session.activeChatId = payload.chatId?.trim() || null
    // PIEZA 1 del orquestador (docs/_arch/verify_panel_orchestrator.md):
    // calculado UNA vez por conexion, aca (no dentro de toolCatalog(), que
    // corre en cada turno) -- el titulo de un chat no cambia a mitad de
    // conexion salvo un rename real, y ese caso ya es equivalente a "hay
    // que reconectar" para el resto de esta funcion (provider/model
    // tambien quedan fijos hasta el proximo agent:connect). Sin chatId
    // (edge case, panel sin chat real todavia) no hay evidencia de que sea
    // el principal -- isPrincipalChat('') resuelve false de una via el
    // guard `if (!row) return false`.
    const isPrincipalPanel = isPrincipalChat(session.activeChatId ?? '')
    // Capturado ANTES de cualquier await de esta conexion — ver
    // assertSessionWorkspaceStillActive() mas arriba.
    const connectingWorkspace = session.activeWorkspace

    // Fase 7: se refresca UNA vez por conexion, no en cada turno — el
    // resto de agentsMd (agents-md.ts) se sirve del cache hasta el proximo
    // connect/cambio de workspace.
    const agentsMdInfo = refreshAgentsMdCache(session.activeWorkspace!)

    if (DEBUG_TOOLS) {
      console.log(
        `[agent:connect] chat=${chatId} deployment="${model.model}" runtime=${model.runtime} ` +
        `capabilities.tools=${model.capabilities.tools} payload.workspace="${payload.workspace ?? ''}" ` +
        `activeWorkspace(resuelto)="${session.activeWorkspace}"`
      )
    }

    if (model.runtime === 'codex-subscription' || model.runtime === 'codex-api') {
      const client = new CodexClient()
      session.codexClient = client
      wireCodex(chatId, client)
      const codexHome = getAppDataSubdir('codex-home-api')
      const thread = await client.start({
        provider,
        model: model.model,
        workspace: session.activeWorkspace!,
        codexHome,
        // Codex: sandbox se fija UNA sola vez, en thread/start (confirmado
        // real, docs/_arch/verify_plan_mode_design.md, Tarea 2) -- nunca
        // mutable en caliente, por eso enablePlanMode() rechaza reforzada
        // para este runtime antes de que este valor pudiera importar.
        sandbox: session.sandbox
      })
      assertSessionWorkspaceStillActive(chatId, connectingWorkspace, () => client.stop())
      session.activeThreadId = thread.id
      session.activeRuntime = 'codex'
    } else if (model.runtime === 'deepseek-pwa') {
      // La vista real vive con la sesion: se asigna ANTES de connect() para que "Ver DeepSeek" pueda mostrarla
      // mientras el usuario inicia sesion (connect() espera ese login si hace falta).
      const runtime = new DeepSeekPwaRuntime(chatId, getChatRemoteSessionId(session.activeChatId ?? chatId), getMainWindow, deepSeekPwaHooks(chatId))
      session.pwaRuntime = runtime
      try {
        await runtime.connect()
      } catch (error) {
        runtime.stop()
        session.pwaRuntime = null
        throw error
      }
      assertSessionWorkspaceStillActive(chatId, connectingWorkspace, () => runtime.stop())
      session.activeRuntime = 'deepseek-pwa'
    } else if (isApiCapableModel(provider, model)) {
      const runtime = new ApiAgentRuntime()
      session.apiRuntime = runtime
      wireApi(chatId, runtime)
      const toolWorkspace = session.activeWorkspace

      // Fase 10: servidores MCP SOLO para runtimes API — claude-cli/
      // antigravity-cli/codex-subscription/codex-api ya tienen MCP nativo,
      // no pasan por aca (Gemini SIEMPRE es HTTP-API desde el retiro de
      // gemini-cli, nunca llega a la otra rama). Un servidor individual que
      // falla nunca bloquea la conexion
      // (ver McpManager.startAll, nunca lanza) — startAll() awaited antes
      // de configure() para que el catalogo de tools este completo desde
      // el primer turno, no se descubre a mitad de conversacion.
      const mcpManagerForConnection = new McpManager()
      session.mcpManager = mcpManagerForConnection
      await mcpManagerForConnection.startAll(session.activeWorkspace!)
      assertSessionWorkspaceStillActive(chatId, connectingWorkspace, () => mcpManagerForConnection.stopAll())

      // Fase 20: instanciado aca (SOLO en la rama de runtimes API, alcance
      // deliberado — ver runtime-state.ts) pero sin arrancar NADA todavia —
      // a diferencia de McpManager de arriba (que si arranca sus
      // servidores de una, awaited), el language server real recien se
      // levanta en el primer touch de un .ts/.tsx real (arranque
      // perezoso, LspManager.notifyFileWritten()).
      const lspManagerForConnection = new LspManager(session.activeWorkspace!)
      session.lspManager = lspManagerForConnection
      // Tool "terminal_exec" (docs/_arch/verify_persistent_terminal_design.md):
      // mismo criterio exacto que lspManagerForConnection de arriba -- el
      // objeto se crea aca (barato, sin proceso real todavia), el cmd.exe
      // real recien se spawnea en la PRIMERA llamada real a terminal_exec
      // (TerminalManager.ensureStarted(), arranque perezoso).
      const terminalManagerForConnection = new TerminalManager(session.activeWorkspace!)
      session.terminalManager = terminalManagerForConnection

      // Herramientas compuestas (docs/_experiments/composed-tools/CONTRACT.md): el literal del ExecuteContext vive en
      // una funcion para poder ofrecer ctx.refresh() -- una corrida de receta dura minutos y cada paso tiene que ver
      // el sandbox/Capa 1/cancelacion VIGENTES, no la foto del inicio. Para toda tool suelta el comportamiento es
      // identico al de antes: se construye un literal nuevo por llamada, igual que siempre.
      const buildApiToolContext = (): ExecuteContext => ({
        workspace: toolWorkspace!,
        // Q1: el chat de Q solo corre su memoria (toolRegistry.execute lo comprueba). Q2: y ve el taller.
        ...(isQChat(chatId) ? { assistantRole: 'q' as const, qWorkshop: qWorkshopAccess() } : {}),
        ...(isLabChat(chatId) ? { assistantRole: 'lab' as const } : {}),
        // Fix real de TOCTOU (docs/_arch/verify_toctou_fix_design.md):
        // mismo chatId ya usado abajo para requestSessionToolApproval()
        // -- identificador real y estable de ESTA sesion, para que
        // read_file/write_file/apply_patch (tool-registry.ts) puedan
        // registrar/auditar por sesion que hash de contenido vio el
        // modelo, sin pisarse con el de otro chat/conexion real.
        sessionId: chatId,
        // Fase 12: antes NO se pasaba — el sandbox mode elegido en
        // agent:connect nunca llegaba hasta ExecuteContext para los
        // runtimes API, asi que write_file/apply_patch/run_command/
        // revert_file (y las tools MCP, en api-agent-runtime.ts)
        // ignoraban por completo read-only/danger-full-access. Ver
        // docs/_arch/CONTRACT.md → "Sandbox mode no aplicado en
        // runtimes API (Fase 12)". "Modo plan" (docs/_arch/
        // verify_plan_mode_design.md, Tarea 2): session.sandbox
        // (fresco, closure sobre `session`, mismo criterio que
        // listWindows/writeTodos) en vez de payload.sandbox
        // congelado -- write_file/apply_patch/run_command/revert_file
        // ven el sandbox REAL de la sesion en cada llamada, incluido
        // el forzado a read-only por el modo plan reforzado sin
        // necesitar reconectar.
        sandbox: session.sandbox,
        // Fase 22b: cerrado sobre `chatId` de ESTA conexion -- el
        // dialogo de aprobacion (y su respuesta via
        // agent:toolApproval:respond) se dirige al panel que muestre
        // este chat AHORA (session.visiblePanelId, ver
        // requestSessionToolApproval()/sendToChatWindow() en
        // runtime-state.ts) -- se bufferiza si ninguno lo muestra.
        confirm: (title, detail, options) => requestSessionToolApproval(chatId, title, detail, options),
        // read_document (paginas PDF escaneadas): declara si ESTE
        // runtime puede recibir la imagen en un tool_result (hoy solo
        // anthropic-api) -- sin esto, foundry/gemini-api/openai-chat
        // le decian al modelo "se adjunta como imagen" sin adjuntar
        // nada. Leido en cada llamada (closure sobre `runtime`).
        resultImageMaxBytes: runtime.toolResultImageMaxBytes(),
        // Tools de sistema Windows (docs/_arch/verify_windows_control_design.md):
        // guardia monotona real para close_app/lock_screen/power --
        // requestHardToolApproval() (runtime-state.ts), NUNCA
        // requestSessionToolApproval() de arriba (esa SI respeta
        // toolTrustSession). Mismo chatId, closure cerrada igual.
        hardConfirm: (title, detail) => requestHardToolApproval(chatId, title, detail),
        // Familia A (computer use, docs/_arch/verify_computer_use_security_model.md):
        // mismo criterio "fresco sobre session" que sandbox arriba --
        // computerUseActive es Capa 1 (toggle de sesion, mutable en
        // caliente via agent:computerUse:set, ver mas abajo), releido
        // en cada llamada, nunca capturado una vez al conectar.
        computerUseActive: session.computerUseActive,
        computerUseAbortSignal: session.turnAbortSignal?.signal,
        computerUseBegin: () => beginComputerUseAction(chatId),
        computerUseEnd: () => endComputerUseAction(chatId),
        // Navegador embebido (docs/_arch/verify_embedded_browser_design.md):
        // mismo criterio "fresco sobre session" que computerUseActive
        // arriba. embedded-browser.ts sigue indexando por panelId FISICO
        // real (geometria de pantalla) -- F0 del rediseño de sesiones en
        // segundo plano resuelve ese panelId, en cada llamada, desde
        // session.visiblePanelId (nunca hay una vista real que crear/usar
        // si nadie muestra este chat ahora mismo -- Familia A jamas se
        // activa en segundo plano, ver detachPanelFromChat()).
        browserControlActive: session.browserControlActive,
        browserNavigate: url => {
          const win = getMainWindow()
          const targetPanelId = session.visiblePanelId
          return win && targetPanelId ? navigateBrowserView(win, targetPanelId, url) : Promise.resolve({ ok: false, error: 'Ventana principal no disponible.' })
        },
        browserClick: opts => {
          const win = getMainWindow()
          const targetPanelId = session.visiblePanelId
          return win && targetPanelId ? clickInBrowserView(win, targetPanelId, opts) : Promise.resolve({ status: 'error' as const, error: 'Ventana principal no disponible.' })
        },
        browserType: (description, text) => {
          const win = getMainWindow()
          const targetPanelId = session.visiblePanelId
          return win && targetPanelId ? typeInBrowserView(win, targetPanelId, description, text) : Promise.resolve({ status: 'error' as const, error: 'Ventana principal no disponible.' })
        },
        browserScreenshot: () => {
          const win = getMainWindow()
          const targetPanelId = session.visiblePanelId
          return win && targetPanelId ? screenshotBrowserView(win, targetPanelId) : Promise.resolve({ ok: false, error: 'Ventana principal no disponible.' })
        },
        // Fresco en cada llamada (no capturado una vez aca): si el
        // usuario cambia el modelo de compactacion en Settings a
        // mitad de la conexion, explore lo ve sin necesitar
        // reconectar — mismo criterio que maybeCompactChatInBackground,
        // que tambien lee `settings` en el momento, no al conectar.
        resolveExploreModel: () => resolveConfiguredCompactionModel(settings),
        // Feature "generacion de imagenes": fresco en cada llamada
        // (settings, no una copia capturada al conectar) -- mismo
        // criterio que resolveExploreModel arriba, si el usuario
        // cambia el modelo de generacion en Settings a mitad de la
        // conexion, la proxima llamada a generate_image ya lo ve.
        generateImage: (prompt: string) => generateImage(settings, prompt),
        // Feature "busqueda web": mismo criterio exacto que
        // generateImage arriba -- fresco en cada llamada, settings
        // no capturado al conectar.
        webSearch: (query: string, maxResults?: number) => tavilySearch(settings, query, maxResults),
        webFetch: (url: string) => tavilyExtract(settings, url),
        lspManager: lspManagerForConnection,
        // Tool "terminal_exec" (docs/_arch/verify_persistent_terminal_design.md):
        // mismo criterio exacto que lspManager de arriba -- la
        // instancia real de ESTA conexion, cerrada sobre el closure
        // (arranque perezoso del proceso real dentro del manager
        // mismo, ver TerminalManager.ensureStarted()).
        terminalExec: (command: string) => terminalManagerForConnection.runCommand(command),
        // UI Paso 1: sincrona, sin import dinamico (a diferencia de
        // sendToWindowByTitle abajo) -- listWindowsForSession() no
        // importa nada de cross-window-messaging.ts, asi que no hay
        // ningun ciclo de modulos que evitar aca.
        listWindows: () => listWindowsForSession(session),
        // E3.0 (H3): el catalogo esconde las herramientas de orquestacion fuera del chat principal; esto lo vuelve a
        // comprobar al ejecutar, fresco (un modelo puede llamar una herramienta que no se le ofrecio).
        canOrchestrate: () => isPrincipalChat(session.activeChatId ?? ''),
        // Tool "todo_write" (docs/_arch/verify_todo_write_design.md):
        // mismo criterio "fresco sobre session" exacto que listWindows
        // arriba -- lee session.activeChatId en el momento en que la
        // tool se ejecuta (puede cambiar entre turnos, confirmado real
        // en runTurnForWindow()), nunca un chatId capturado una vez al
        // conectar.
        writeTodos: (todos: TodoList) => {
          const chatId = session.activeChatId
          if (!chatId) return { ok: false, error: 'No hay chat activo en esta sesion para guardar la lista de tareas.' }
          setTodos(chatId, todos)
          return { ok: true }
        },
        // "Modo plan" (docs/_arch/verify_plan_mode_design.md, Tarea 3):
        // llamada DESPUES de que el case de la tool (tool-registry.ts)
        // ya obtuvo la aprobacion real via ctx.confirm() -- disablePlanMode()
        // (runtime-state.ts) apaga planModeActive y, si era la
        // variante reforzada, revierte el sandbox real al que la
        // sesion tenia antes (nunca asumido 'workspace-write').
        exitPlanMode: () => disablePlanMode(chatId),
        // Mensajeria entre ventanas, Paso 3: closure cerrada sobre
        // `chatId` de ESTA conexion (el ORIGEN de un eventual
        // send_to_window) -- import dinamico A PROPOSITO, no un
        // `import` estatico arriba del archivo: cross-window-
        // messaging.ts ya importa connectSessionForWindow/
        // runTurnForWindow DESDE este mismo archivo (Paso 2), asi que
        // un import estatico de vuelta crearia un ciclo de modulos
        // real entre los dos. Con import() dinamico (resuelto recien
        // cuando la tool efectivamente se llama, no al cargar el
        // modulo) el ciclo nunca se evalua en el orden de carga
        // inicial -- mismo resultado practico que aceptar el ciclo
        // estatico (ya validado en este codebase para tool-registry.ts
        // <-> explore-tool.ts, Fase 4), pero sin depender de que el
        // bundler/orden de evaluacion lo tolere.
        sendToWindowByTitle: async (title, message) => {
          const { sendToWindowByTitle } = await import('./cross-window-messaging.js')
          return sendToWindowByTitle({ originPanelId: chatId, destinationTitle: title, message })
        },
        // Orquestador paralelo (docs/_arch/verify_parallel_orchestrator_design.md):
        // import dinamico por el MISMO motivo exacto que
        // sendToWindowByTitle arriba -- parallel-orchestrator.ts
        // importa runTurnForWindow/RunTurnPayload ESTATICO desde este
        // mismo archivo, asi que un import estatico de vuelta desde
        // aca cerraria el mismo tipo de ciclo. E3.2: draftParallelPlan() en SI
        // es sincrona (valida y guarda el borrador, sin ningun await real) --
        // pero el import() dinamico que la resuelve es siempre async, asi que
        // ExecuteContext.planParallelAsk devuelve una Promise. Cerrada sobre
        // `chatId` de ESTA conexion, el ORIGEN del reparto (E3.1: las
        // sub-tareas corren en chats hijos nuevos, nunca en otro chat).
        planParallelAsk: async (input: { subtasks?: unknown; nodes?: unknown }) => {
          const { draftParallelPlan } = await import('./parallel-orchestrator.js')
          return draftParallelPlan(chatId, input)
        },
        // E3.2: la aprobacion del plan guardado, en el panel de ESTE chat (el humano elige el modelo de cada nodo).
        approveParallelPlan: async (planId: string) => {
          const { approveParallelPlan } = await import('./parallel-orchestrator.js')
          return approveParallelPlan(chatId, planId)
        },
        // EJECUCION real -- cerrada sobre `session` (no una copia): el
        // AbortSignal del turno de origen se lee FRESCO en el momento
        // en que la tool efectivamente se ejecuta. docs/_arch/
        // verify_origin_signal_design.md: session.turnAbortSignal (no
        // session.currentTurnAbort, solo API) -- creado SIEMPRE por
        // runTurnForWindow() antes de bifurcar por runtime, disparado
        // por cancelSessionTurn()/disconnectSession() para los 3
        // runtimes (el pipe de los CLI usa el mismo, mcp-approval-pipe.ts).
        // E3.2: solo por el id del plan aprobado (runApprovedPlan comprueba su hash, la carpeta y los permisos).
        runParallelAsk: async (planId: string) => {
          const { runApprovedPlan } = await import('./parallel-orchestrator.js')
          return runApprovedPlan(chatId, planId, session.turnAbortSignal?.signal)
        },
        refresh: () => buildApiToolContext(),
        // Aprobacion unica de una corrida de receta: sin checkbox de "confiar" (ver runtime-state.ts).
        confirmRecipeRun: (title, detail, options) => requestRecipeRunApproval(chatId, title, detail, options),
        turnAbortSignal: session.turnAbortSignal?.signal
      })

      runtime.configure({
        kind:
          model.runtime === 'foundry'
            ? 'foundry'
            : model.runtime === 'anthropic-api'
              ? 'anthropic-api'
              // Fase 15: OpenRouter/Chat-Completions, antes de caer al
              // default 'gemini-api' -- desde el retiro de gemini-cli
              // (docs/_arch/verify_gemini_cli_removal_scope.md,
              // verify_gemini_cli_removal.md) el RuntimeKind 'gemini-api'
              // coincide literal con este ApiAgentKind, ya no hay nombre
              // historico confuso que anotar aca.
              : model.runtime === 'openai-chat'
                ? 'openai-chat'
                : 'gemini-api',
        provider,
        model: model.model,
        maxOutputTokens: model.maxOutputTokens,
        // Investigacion real durante una prueba en vivo del usuario: mismo
        // criterio que turnWatchdogSeconds -- ajuste GLOBAL de la app
        // (settings.maxToolLoop), no por-modelo como maxOutputTokens de
        // arriba. undefined = ApiAgentRuntime usa su propio default
        // (MAX_TOOL_LOOP, api-agent-runtime.ts).
        maxToolLoop: settings.maxToolLoop,
        workspace: session.activeWorkspace!,
        // "Modo plan" (docs/_arch/verify_plan_mode_design.md, Tarea 2):
        // session.sandbox (no payload.sandbox directo) -- este valor inicial
        // es identico a payload.sandbox en la conexion (recien asignado
        // arriba), pero enablePlanMode()/disablePlanMode() lo mutan despues
        // via updateSandbox() -- no reconfiguran el runtime desde cero.
        sandbox: session.sandbox,
        // Gatea la tool exit_plan_mode en toolCatalog() -- siempre false
        // justo despues de connectSessionForWindow() (disconnectSession()
        // ya reseteo planModeActive arriba), actualizado en caliente por
        // enablePlanMode()/disablePlanMode() via updatePlanModeActive().
        planModeActive: session.planModeActive,
        toolsEnabled: model.capabilities.tools,
        // Primer lugar de main que RESPETA capabilities.vision: un modelo con
        // `vision:false` recibe metadata honesta en texto en vez de la imagen
        // de screenshot/browser_screenshot/read_document (resultImageFor()).
        visionCapable: model.capabilities.vision,
        toolExecutor: model.capabilities.tools
          ? (name, args) => toolRegistry.execute(name, args, buildApiToolContext())
          : undefined,
        mcpManager: mcpManagerForConnection,
        mcpToolDefinitions: mcpManagerForConnection.listToolDefinitions(),
        mcpConfirm: (title, detail) => requestSessionToolApproval(chatId, title, detail),
        // PIEZA 1 del orquestador: ver isPrincipalPanel mas arriba.
        isPrincipalChat: isPrincipalPanel,
        // Feature "busqueda web" (docs/_arch/verify_web_search_design.md):
        // gating real de web_search/web_fetch en toolCatalog() -- calculado
        // una vez aca (mismo momento que isPrincipalChat de arriba), no
        // fresco por llamada: cambiar la API key de Tavily a mitad de
        // conexion requiere reconectar el panel para que el catalogo lo
        // refleje, mismo criterio ya aceptado para un cambio de
        // proveedor/modelo (ver Fase 22c, disconnectAllPanels()).
        hasWebSearchIntegration: hasTavilyIntegration(settings),
        ...(isQChat(chatId) ? { assistantRole: 'q' as const } : {}),
        ...(isLabChat(chatId) ? { assistantRole: 'lab' as const } : {})
      })
      session.activeRuntime =
        model.runtime === 'foundry'
          ? 'foundry'
          : model.runtime === 'anthropic-api'
            ? 'anthropic-api'
            : model.runtime === 'openai-chat'
              ? 'openai-chat'
              : 'gemini-api'
    } else {
      // Reintegracion de claude-cli / integracion de Antigravity CLI: esta
      // rama cubre las 2 formas CLI que le quedan a RuntimeKind
      // (claude-cli/antigravity-cli) -- mismo branching por model.runtime.
      // Retiro de gemini-cli (docs/_arch/verify_gemini_cli_removal_scope.md,
      // verify_gemini_cli_removal.md): 'gemini-api' YA NO llega aca en uso
      // normal (isApiCapableModel() lo manda siempre por la otra rama,
      // HTTP) -- el unico caso real que puede caer aca con runtime:
      // 'gemini-api' es una conexion vieja en disco con authMode:
      // 'subscription' (el builtin que se retiro), sin ninguna forma CLI
      // que la sirva mas -- error explicito en vez de spawnear algo
      // inexistente.
      if (model.runtime !== 'claude-cli' && model.runtime !== 'antigravity-cli') {
        throw new Error(
          'Gemini por suscripcion (CLI) ya no esta soportado -- gemini-cli quedo discontinuado ' +
          'para cuentas individuales. Reconecta esta conexion con una API key de Gemini, o usa Antigravity.'
        )
      }

      const cli = model.runtime === 'claude-cli' ? await detectClaude() : await detectAntigravity()
      assertSessionWorkspaceStillActive(chatId, connectingWorkspace)
      if (!cli.installed) {
        throw new Error(
          model.runtime === 'claude-cli' ? 'Claude Code CLI no esta instalado.' : 'Antigravity CLI no esta instalado.'
        )
      }

      const kind = model.runtime === 'claude-cli' ? 'claude' : 'antigravity'
      const runtime = new CliAgentRuntime()
      session.cliRuntime = runtime
      wireCli(chatId, runtime)
      runtime.configure({
        kind,
        provider,
        model: model.model,
        workspace: session.activeWorkspace!,
        // "Modo plan" (docs/_arch/verify_plan_mode_design.md, Tarea 2):
        // session.sandbox -- updateSandbox() (CliAgentRuntime) lo muta en
        // caliente despues, sin volver a llamar configure() (que resetearia
        // sessionId/mataria el proceso via this.stop()).
        sandbox: session.sandbox,
        // Limite `--max-turns` de claude-cli: valor de Configuracion al
        // conectar -- agent:send lo refresca antes de cada turno via
        // updateMaxTurns() (ver ahi), mismo patron que sandbox de arriba.
        maxTurnsCli: settings.maxTurnsCli,
        // Orquestacion por suscripcion (docs/_arch/verify_subscription_orchestrator_design.md,
        // Tarea 4): mismo `isPrincipalPanel` ya calculado arriba para la
        // rama API (isPrincipalChat: isPrincipalPanel, mas abajo en este
        // mismo archivo) -- ningun calculo nuevo, solo enchufado tambien
        // aca. F0 del rediseño de sesiones en segundo plano: el campo se
        // sigue llamando `panelId` en ConfigureOptions (CliAgentRuntime)/
        // AMATISTA_PANEL_ID (mcp-approval-pipe.ts/mcp-lsp-server.ts) --
        // string de correlacion opaco, spawneado fresco por turno (nunca
        // un proceso persistente que "re-parentar"), confirmado seguro
        // dejarlo intacto. Lo unico que cambia es el VALOR real que viaja
        // ahi: la identidad de sesion real ahora es `chatId`, no un panelId
        // fisico.
        panelId: chatId,
        isPrincipalChat: isPrincipalPanel,
        // Familia A (computer use): valor real de ESTA sesion al conectar
        // -- updateComputerUseActive() (CliAgentRuntime) lo muta despues en
        // caliente si el usuario togglea el composer sin reconectar, mismo
        // patron que sandbox/updateSandbox().
        computerUseActive: session.computerUseActive,
        // Navegador embebido: mismo criterio que computerUseActive de
        // arriba -- updateBrowserControlActive() (CliAgentRuntime) lo muta
        // despues en caliente si el usuario togglea sin reconectar.
        browserControlActive: session.browserControlActive,
        ...(isQChat(chatId) ? { assistantRole: 'q' as const } : {}),
        ...(isLabChat(chatId) ? { assistantRole: 'lab' as const } : {})
      })
      session.activeRuntime = kind
    }

    // Fase Paneles-2a: activeProviderId/activeModelId/activeProjectPath ya
    // no son "la seleccion activa" (eso ahora vive en chat_sessions.provider_id/
    // model_id, por panel) -- son el DEFAULT sugerido de la app para un
    // chat que todavia no tiene el suyo propio. Mantenerlos al dia en cada
    // conexion real sigue siendo correcto bajo esa semantica ("la ultima
    // conexion real de cualquier panel es un buen candidato a sugerencia").
    // withSettingsLock() -- ver runtime-state.ts -- vuelve explicita la
    // atomicidad de esta lectura-modificacion-escritura frente a cualquier
    // otra que pase por la misma cola (hoy: workspace:open()).
    // E3.1: una sub-tarea no es "la ultima conexion del usuario": no cambia lo sugerido.
    if (!options.subtaskOf) {
      await withSettingsLock(() => {
        setSettings({
          ...settings,
          activeProviderId: provider.id,
          activeModelId: model.id,
          activeProjectPath: payload.workspace?.trim() ? session.activeWorkspace ?? undefined : settings.activeProjectPath
        })
        saveSettings(settings)
      })
    }
    return {
      connected: true,
      runtime: session.activeRuntime,
      workspace: session.activeWorkspace,
      workspaceIsDefault: !payload.workspace?.trim(),
      // Tarea 3 de Fase 7: nunca se trunca AGENTS.md — se manda completo
      // siempre, esto es solo un aviso para que el usuario decida acortarlo.
      agentsMdWarning: agentsMdInfo?.oversized
        ? `AGENTS.md tiene ${agentsMdInfo.lineCount} lineas (guia de la industria: ~${AGENTS_MD_LINE_WARNING_THRESHOLD} o menos). Se manda completo en cada turno igual, pero conviene acortarlo — instrucciones muy largas compiten por espacio con el resto del contexto del turno.`
        : undefined
    }
}

/** E3.2: `planTargets` de la respuesta a la aprobacion de un plan, con la forma justa ({ nodo: { providerId, modelId } });
 *  cualquier otra cosa se descarta (y el plan sale con los modelos que se mostraron). Que cada modelo este entre las
 *  opciones ofrecidas lo comprueba el orquestador. */
function planTargetsFrom(value: unknown): Record<string, PlanTarget> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const targets: Record<string, PlanTarget> = {}
  for (const [nodeId, target] of Object.entries(value as Record<string, unknown>)) {
    const t = target as { providerId?: unknown; modelId?: unknown } | null
    if (!t || typeof t.providerId !== 'string' || typeof t.modelId !== 'string') return undefined
    targets[nodeId] = { providerId: t.providerId, modelId: t.modelId }
  }
  return targets
}

export function registerAgentIpc(): void {
  /** F0: deja de ser destructivo -- un panel que deja de mostrar un chat
   *  (cambio de chat/proyecto en el mismo panel, o cierre de panel via
   *  agent:detach mas abajo) YA NO mata la sesion, solo se desengancha
   *  (detachPanelFromChat() apaga Familia A si hacia falta). agent:disconnect
   *  vuelve a ser SOLO lo que su nombre dice: una desconexion real y
   *  deliberada de la sesion que este panel muestra ahora (cambio de
   *  proveedor/modelo/sandbox, catalogo, workspace reasignado) -- el panel
   *  se queda mostrando el MISMO chatId, listo para reconectar. Eliminar un
   *  chat de verdad usa chat:disconnect (mas abajo), no esto. */
  ipcMain.handle('agent:disconnect', (_event, payload: { panelId: string }) => {
    const chatId = panelToChatId.get(payload.panelId)
    if (chatId) disconnectSession(chatId)
    return { success: true }
  })

  /** F0: un panel deja de mostrar el chat que tenia -- reemplaza al viejo
   *  agent:disconnect{panelClosing:true} (closePanel() en App.tsx). Ya NO
   *  destruye nada: detachPanelFromChat() apaga Familia A de inmediato si
   *  estaba prendida y libera visiblePanelId -- el turno, si habia uno en
   *  curso, sigue corriendo en segundo plano (mismo backstop de main,
   *  runTurnForWindow(), como red de seguridad). */
  ipcMain.handle('agent:detach', (_event, payload: { panelId: string }) => {
    detachPanelFromChat(payload.panelId)
    return { success: true }
  })

  /** F0: un panel empieza a mostrar `chatId` -- disparado por el efecto de
   *  cambio de chat/proyecto en ChatPanel (App.tsx), ANTES de cualquier
   *  agent:send/agent:connect real. Devuelve lo que el panel necesita para
   *  ponerse al dia con lo que haya pasado en segundo plano (ver
   *  attachPanelToChat(), runtime-state.ts). */
  ipcMain.handle('agent:attach', (_event, payload: { panelId: string; chatId: string }) => {
    return attachPanelToChat(payload.panelId, payload.chatId)
  })

  /** F0: desconexion REAL y definitiva de un chat -- a nivel de CHAT, no de
   *  panel (el chat puede no tener ningun panel mostrandolo ahora mismo).
   *  Unico caller real: deleteChat() (App.tsx), que ya no puede confiar en
   *  que cerrar/redirigir el panel afectado mate la sesion vieja (eso ahora
   *  es un detach no-destructivo, ver agent:disconnect/agent:detach arriba)
   *  -- si el chat se restaura mas tarde (papelera), simplemente reconecta
   *  desde cero como cualquier chat sin sesion viva. */
  ipcMain.handle('chat:disconnect', (_event, chatId: string) => {
    disconnectSession(chatId)
    sessionRegistry.delete(chatId)
    return { success: true }
  })

  // Mensajeria entre ventanas, Paso 3, Tarea 1: wrapper delgado -- toda la
  // logica real vive en connectSessionForWindow() (exportada mas arriba),
  // mismo patron que agent:send/runTurnForWindow (Paso 2). F0: la identidad
  // real ahora es el chatId del payload (ya lo manda connectAgent() en
  // App.tsx) -- panelId sigue viajando para poder attachear este panel.
  ipcMain.handle('agent:connect', async (_event, payload: ConnectSessionPayload & { panelId: string }) => {
    const chatId = payload.chatId?.trim()
    if (!chatId) throw new Error('agent:connect necesita un chatId real -- no existe ninguna sesion valida sin uno.')
    const result = await connectSessionForWindow(chatId, payload)
    // Defensivo/idempotente: el efecto de cambio de chat (App.tsx) ya deberia
    // haber attacheado este panel antes de que un connect real sea posible,
    // pero attachPanelToChat() no tiene costo real si ya estaba attacheado.
    attachPanelToChat(payload.panelId, chatId)
    return result
  })

  // Mensajeria entre ventanas, Paso 2, Tarea 1: wrapper delgado -- toda la
  // logica real vive en runTurnForWindow() (exportada mas arriba), que no
  // depende de IpcMainInvokeEvent. F0: la identidad real es el chatId del
  // payload (sendMessage() en App.tsx ya lo manda siempre).
  ipcMain.handle('agent:send', async (_event, payload: RunTurnPayload & { panelId: string }) => {
    const chatId = payload.chatId?.trim()
    if (!chatId) throw new Error('agent:send necesita un chatId real.')
    // E4.2: el RunFailure (un Error, con su tipo) se queda en main; a la interfaz va solo su texto.
    const { failure, ...result } = await runTurnForWindow(chatId, payload)
    return failure ? { ...result, error: failure.message } : result
  })

  ipcMain.handle('agent:cancel', (_event, payload: { panelId: string }) => {
    return { success: true, cancelled: cancelSessionTurn(resolveChatIdForPanel(payload.panelId)) }
  })

  ipcMain.handle('agent:reply', (_event, payload: { panelId: string; requestId: number | string; result: unknown }) => {
    const chatId = resolveChatIdForPanel(payload.panelId)
    const session = getSession(chatId)
    if (!session.codexClient) throw new Error('Codex no esta conectado.')
    // E5.5: la misma respuesta que usa el telefono (answerServerRequest). Un pedido que ya no esta pendiente (lo
    // respondio el telefono) no se manda dos veces.
    if (!answerServerRequest(chatId, String(payload.requestId), payload.result, 'pc')) return { success: false }
    return { success: true }
  })

  ipcMain.handle('agent:toolApproval:respond', (_event, payload: { panelId: string; id: string; approved: boolean; trust?: boolean; planTargets?: unknown }) => {
    const chatId = resolveChatIdForPanel(payload.panelId)
    // E5.0: la regla "solo una aprobacion de tipo 'session' puede activar la confianza" la aplica main
    // (resolveToolApproval), no solo el checkbox escondido del renderer. E3.2: `planTargets` (el modelo elegido para
    // cada nodo) solo cuenta en la aprobacion de un plan, y lo valida el orquestador contra las opciones que ofrecio.
    const outcome = resolveToolApproval(chatId, payload.id, payload.approved, payload.trust === true, 'pc', planTargetsFrom(payload.planTargets))
    if (outcome) return { success: true, trustIgnored: outcome.trustIgnored }
    // E3.1: una aprobacion de una sub-tarea de ESTE chat, mostrada en su panel. Nunca activa la confianza (ni la del
    // origen ni la de la sub-tarea): un tilde en el panel de origen no puede leerse como confianza en otra sesion.
    const subtaskChatId = findSubtaskApproval(chatId, payload.id)
    if (!subtaskChatId) return { success: false }
    const subtaskOutcome = resolveToolApproval(subtaskChatId, payload.id, payload.approved, false)
    if (!subtaskOutcome) return { success: false }
    return { success: true, trustIgnored: payload.trust === true }
  })

  ipcMain.handle('agent:toolTrust:disable', (_event, payload: { panelId: string }) => {
    setSessionToolTrust(resolveChatIdForPanel(payload.panelId), false)
    return { success: true }
  })

  // Familia A (computer use, docs/_arch/verify_computer_use_security_model.md,
  // Tarea 1/2): toggle real de Capa 1 desde el checkbox del composer (App.tsx)
  // -- solo se renderiza ahi si settings.computerUseAcknowledged ya es true
  // (advertencia dura ya mostrada al menos una vez, ver ipc-settings.ts).
  // Sin gate de conexion (a diferencia de agent:planMode:enable) -- activar/
  // desactivar el toggle no depende de tener un turno en curso, es estado
  // de sesion puro. setComputerUseActive() ya maneja el arm/disarm real del
  // panic key global (runtime-state.ts).
  ipcMain.handle('agent:computerUse:set', (_event, payload: { panelId: string; active: boolean }) => {
    // Espacio cubico, K2: nunca se prende en un panel que no esta de frente (nadie lo esta mirando).
    if (payload.active && isPanelSpatiallyHidden(payload.panelId)) return { success: false }
    setComputerUseActive(resolveChatIdForPanel(payload.panelId), payload.active)
    return { success: true }
  })

  // Espacio cubico, K2 (D3): el renderer informa si el panel esta de frente (visible) o en otra cara del cubo.
  ipcMain.handle('agent:spatialVisibility:set', (_event, payload: { panelId: string; visible: boolean }) =>
    setPanelSpatialVisibility(payload.panelId, payload.visible))

  // Espacio cubico, K3: lo que muestran arriba y abajo del cubo para un chat (solo lectura, ver chat-overview.ts).
  ipcMain.handle('chat:overview', (_event, chatId: unknown) =>
    typeof chatId === 'string' && chatId.length > 0 ? chatOverview(chatId) : null)

  // Navegador embebido (docs/_arch/verify_embedded_browser_design.md,
  // Tarea 3): mismo patron exacto que agent:computerUse:set de arriba.
  ipcMain.handle('agent:browserControl:set', (_event, payload: { panelId: string; active: boolean }) => {
    if (payload.active && isPanelSpatiallyHidden(payload.panelId)) return { success: false } // K2: ver arriba
    setBrowserControlActive(resolveChatIdForPanel(payload.panelId), payload.active)
    return { success: true }
  })

  // Navegador embebido, Tarea 4: el panel de chat reporta su rectangulo
  // real (ResizeObserver sobre el <div> contenedor, App.tsx) cada vez que
  // cambia -- geometria pura, sin gate de seguridad (posicionar una vista
  // que YA existe -- o no existe, no-op -- nunca ejecuta ninguna accion
  // real dentro de la pagina). No-op si la vista de ese panel no existe
  // (browserControlActive todavia false, o ya se desactivo). Sigue indexado
  // por panelId FISICO real -- geometria de pantalla, propiedad del panel,
  // no del chat (F0 no lo toca).
  // EXPERIMENTAL DeepSeek PWA -- boton "Ver DeepSeek" (App.tsx): el panel muestra la vista REAL de la PWA en su
  // propio rectangulo (bounds) o la oculta (null). Mismo mecanismo de bounds que el navegador embebido. Solo si ESE
  // panel es el que muestra el chat ahora mismo (F0: visiblePanelId) -- nunca posiciona la vista de otro chat.
  ipcMain.handle('deepseekPwa:setView', (_event, payload: { panelId: string; bounds: { x: number; y: number; width: number; height: number } | null }) => {
    const chatId = panelToChatId.get(payload.panelId)
    const session = chatId ? sessionRegistry.get(chatId) : undefined
    if (!session?.pwaRuntime || session.visiblePanelId !== payload.panelId) return { success: false }
    if (payload.bounds && session.spatiallyHidden) return { success: false } // K2: solo de frente
    session.pwaRuntime.setPlacement(payload.bounds)
    return { success: true }
  })

  ipcMain.handle('browser:setBounds', (_event, payload: { panelId: string; x: number; y: number; width: number; height: number }) => {
    setBrowserViewBounds(payload.panelId, payload)
    return { success: true }
  })

  // "Modo plan" (docs/_arch/verify_plan_mode_design.md, Tarea 1/4): activado
  // desde el checkbox del composer (App.tsx) -- requiere conexion real ya
  // establecida (enablePlanMode() rechaza si no, mismo criterio fail-closed
  // de esta sesion). `enforced` decide la variante reforzada real.
  ipcMain.handle('agent:planMode:enable', (_event, payload: { panelId: string; enforced: boolean }) => {
    const result = enablePlanMode(resolveChatIdForPanel(payload.panelId), payload.enforced)
    return result.ok ? { success: true } : { success: false, error: result.error }
  })

  // Salida MANUAL desde la pildora de la UI (docs/_arch/verify_plan_mode_design.md,
  // Tarea 4) -- mismo espiritu que agent:toolTrust:disable: el humano no
  // depende de que el modelo llame exit_plan_mode. Misma funcion real que
  // usa el case de la tool (tool-registry.ts, via el closure exitPlanMode
  // de connectSessionForWindow) -- una sola fuente de verdad para la
  // transicion.
  ipcMain.handle('agent:planMode:disable', (_event, payload: { panelId: string }) => {
    disablePlanMode(resolveChatIdForPanel(payload.panelId))
    return { success: true }
  })

  // Fase Paneles-3: el renderer llama esto al terminar el handshake de 2
  // pasos (abrir via openChatInPanel() real + conectar) que le pidio
  // panel:openAndConnectRequest -- resuelve la promesa pendiente real en
  // cross-window-messaging.ts. Import dinamico, MISMO motivo exacto que
  // sendToWindowByTitle() mas abajo en este archivo: cross-window-messaging.ts
  // ya importa runTurnForWindow() DESDE este archivo, asi que un import
  // estatico de vuelta crearia un ciclo de modulos real.
  ipcMain.handle('panel:openAndConnectResponse', async (_event, payload: { requestId: string; success: boolean; panelId?: string; error?: string }) => {
    const { resolvePanelOpenAndConnectRequest } = await import('./cross-window-messaging.js')
    resolvePanelOpenAndConnectRequest(payload.requestId, {
      success: payload.success,
      panelId: payload.panelId,
      error: payload.error
    })
    return { success: true }
  })
}
