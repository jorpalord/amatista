// Estado mutable compartido del proceso main + funciones que operan sobre el
// (conexion de runtime activa, workspace activo, puente hacia el renderer).
// Se saca de index.ts porque ipc-agent.ts, ipc-workspace.ts e ipc-settings.ts
// necesitan leer/mutar las mismas variables.
//
// Fase 22b: el estado de conexion (antes 9+ variables `let` a nivel de
// modulo, una sola instancia compartida por TODA la app) pasa a vivir en
// `sessionRegistry`. `settings` (AppSettings) y `toolRegistry` siguen siendo
// globales A PROPOSITO -- son config/herramientas compartidas por la app
// entera, no estado de una conexion puntual (ver
// docs/_arch/verify_fase22_scope.md, Fase 22 Tarea 0, Parte B).
//
// Fase Paneles-1: `sessionRegistry` pasa de indexarse por BrowserWindow.id
// (number, provisto por Electron via event.sender) a indexarse por
// `panelId` (string, crypto.randomUUID() generado por el RENDERER) --
// cambio de tipo puro, cero logica interna tocada (confirmado en
// docs/_arch/verify_panels_scope.md, Tarea 1: ninguna funcion de este
// archivo llamaba nunca BrowserWindow.fromId() ni nada equivalente, el id
// siempre se uso solo como clave de Map). `windowRegistry` (Fase 22a,
// multiples BrowserWindow reales) se retira por completo -- bajo paneles
// dentro de UNA sola ventana ya no hace falta trackear "cual ventana".
import { BrowserWindow, globalShortcut, Notification, screen } from 'electron'
import { destroyBrowserView, ensureBrowserView } from './embedded-browser'
import { randomUUID } from 'node:crypto'
import { realpathSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import { CodexClient } from './codex-client'
import { CodexAccountBridge } from './codex-account-bridge'
import { CliAgentRuntime } from './cli-agent-runtime'
import { ApiAgentRuntime } from './api-agent-runtime'
import type { DeepSeekPwaRuntime } from './deepseek-pwa-runtime'
import { McpManager } from './mcp-client'
import { LspManager } from './lsp-manager'
import { TerminalManager } from './terminal-manager'
import { ToolRegistry } from './tool-registry'
import { getAppDataSubdir } from './app-paths'
import { normalizeHistory } from './context-envelope'
import { getChatSummaryState, getChatTitle, getPersonaText, getTodos, loadChatMessages } from './chat-store'
import { asRecord, asString, codexTurnKey, eventSystemNotices, extractAssistantText, formatToolDoneStep, formatToolRunningStatus, itemIsUserMessage, summarizeCodexItem } from '../shared/agent-event-text'
import { persistSystemNotice, type AssistantOutputWriter } from './turn-output'
import { codexApprovalDecision, recordApprovalDecided, recordApprovalRequested, recordSessionEvent, waitedSince } from './run-store'
import { listSkillsCatalog } from './skill-manager'
import { getCachedAgentsMd } from './agents-md'
import { fanOutToRemote } from './remote-observers'
import type {
  AppSettings,
  ApprovalOrigin,
  ChatAttachSnapshot,
  ChatAttachment,
  ConversationMessage,
  ModelProfile,
  ProviderProfile,
  RuntimeContextEnvelope,
  SandboxMode,
  ToolApprovalKind,
  ApprovalDecision,
  ApprovalOrigin as ResolvedOrigin,
  ApprovalRequestOptions,
  PlanApprovalView,
  PlanTarget,
  RemoteApprovalPolicy
} from '../shared/types'
import { qPersonaText } from './q-assistant'
import { isQChat } from '../shared/q-assistant'
import { isLabChat, LAB_PERSONA } from '../shared/lab-assistant'

/** E5.0: una aprobacion pendiente con su tipo. `allowTrust` sale del tipo (solo 'session') y se guarda aparte para
 *  que el handler de respuesta lo compruebe sin volver a derivarlo. */
export interface PendingToolApproval {
  /** E3.2: `planTargets` solo para una de tipo 'plan': el modelo que el humano eligio para cada nodo. */
  resolve: (approved: boolean, planTargets?: Record<string, PlanTarget>) => void
  kind: ToolApprovalKind
  allowTrust: boolean
  /** E5.5: si el telefono la puede aprobar ('approve') o solo rechazar. Solo una 'session' marcada puede ser 'approve'. */
  remote: RemoteApprovalPolicy
  title: string
  /** E1.5: la foto que recibe un panel al reconectar muestra la aprobacion pendiente completa. */
  detail: string
  requestedAt: string
  /** E3.2: el plan que se aprueba (kind 'plan'), con el selector de modelo por nodo. */
  plan?: PlanApprovalView
}

/** Fase Paneles-1: reemplaza el registro de multiples ventanas de Fase 22a
 *  (`windowRegistry`) -- bajo el alcance simplificado (paneles DENTRO de
 *  una unica ventana, no ventanas del SO por sesion), ya no hace falta
 *  trackear "cual ventana" en absoluto: hay una sola, siempre. `mainWindow`
 *  es la unica referencia que `sendToWindow()` necesita para mandar
 *  cualquier evento -- ya no hay "a cual ventana" que resolver, solo "esta
 *  el webContents todavia vivo". Seteada una vez desde `createAppWindow()`
 *  (`window-manager.ts`), al arrancar la app. */
let mainWindow: BrowserWindow | null = null

export function setMainWindow(window: BrowserWindow): void {
  mainWindow = window
}

/** Navegador embebido (docs/_arch/verify_embedded_browser_design.md,
 *  Tarea 3/4): `embedded-browser.ts` es un modulo HOJA a proposito (sin
 *  import de este archivo) -- necesita la `BrowserWindow` real como
 *  parametro, no puede resolverla el mismo. Este getter es el UNICO punto
 *  real por el que un caller externo (ipc-agent.ts/mcp-approval-pipe.ts)
 *  accede a la ventana real sin que `embedded-browser.ts` tenga que
 *  importar este archivo (evita el mismo ciclo real ya documentado para
 *  computer-use-actions.ts). `null` si la ventana no existe todavia/ya se
 *  destruyo -- mismo criterio que `isMainWindowUsable()` de arriba, el
 *  caller debe tratarlo como "no disponible ahora", nunca asumir que
 *  siempre hay una ventana real.
 */
export function getMainWindow(): BrowserWindow | null {
  return isMainWindowUsable() ? mainWindow : null
}

function isMainWindowUsable(): boolean {
  return mainWindow !== null && !mainWindow.isDestroyed() && Boolean(mainWindow.webContents) && !mainWindow.webContents.isDestroyed()
}

/** Manda `channel`/`payload` a la ventana fisica unica, embebiendo
 *  `panelId` en el payload -- UNICO punto de inyeccion real (los 4 canales
 *  que lo necesitan, agent:event/chat:incomingMessage/agent:toolApproval/
 *  agent:toolTrust, pasan TODOS por esta funcion, confirmado por lectura
 *  completa de sus callers). Ningun caller necesita agregar `panelId` a su
 *  propio payload a mano -- estructuralmente imposible olvidarlo. Devuelve
 *  false (sin lanzar) si la ventana ya no es usable. */
export function sendToWindow(panelId: string, channel: string, payload: Record<string, unknown>): boolean {
  if (!isMainWindowUsable()) return false
  try {
    mainWindow!.webContents.send(channel, { ...payload, panelId })
    return true
  } catch {
    return false
  }
}

/** Fase Paneles-3: variante de sendToWindow() para eventos dirigidos al
 *  SHELL (App(), no un panel puntual) -- "pedile a la app que ABRA un
 *  panel" no tiene ningun panelId existente que targetear todavia (esa es
 *  justo la razon del pedido, confirmado en la investigacion:
 *  requestSessionToolApproval() no sirve tal cual porque su mapa de
 *  correlacion vive DENTRO de una sesion que todavia no existe). Mismo
 *  chequeo de `mainWindow` usable que sendToWindow(), sin embeber ningun
 *  panelId -- App() esta siempre montado, no filtra por panelId (mismo
 *  patron ya usado por `window:fullscreenChanged`, window-manager.ts). */
export function sendToShell(channel: string, payload: Record<string, unknown>): boolean {
  if (!isMainWindowUsable()) return false
  try {
    mainWindow!.webContents.send(channel, payload)
    return true
  } catch {
    return false
  }
}

/** Fase 22b — estado de UNA conexion de runtime real: las variables que
 *  antes eran singulares a nivel de modulo (una sola instancia para toda
 *  la app), ahora una instancia POR ventana. Mismas 9 identificadas en
 *  Tarea 0 de Fase 22 (codexClient/cliRuntime/apiRuntime/mcpManager/
 *  lspManager/activeRuntime/activeWorkspace/activeThreadId/activeChatId)
 *  mas activeContextSeeded/currentTurnAbort/isDisconnecting/
 *  toolTrustSession -- ya estaban en la lista original del usuario --
 *  mas `pendingToolApprovals`, agregado en esta fase (no estaba en la
 *  lista original, ver justificacion en docs/_arch/CONTRACT.md → Fase 22b):
 *  los ids de aprobacion pendiente ya son randomUUID (sin colision entre
 *  sesiones aunque el Map fuera global), pero el RUTEO del evento
 *  'agent:toolApproval' hacia la ventana correcta si depende de saber a
 *  que sesion pertenece cada aprobacion pendiente -- mismo motivo por el
 *  que toolTrustSession (que si estaba en la lista) tiene que ser por
 *  sesion. */
/** E3.1 (docs/_arch/evolucion/CONTRACT_E3_PARALELISMO_AISLADO.md §3.2): una sesion de sub-tarea de parallel_ask, con su
 *  chat de ORIGEN. Solo mientras la sub-tarea esta conectada (disconnectSession lo limpia). */
export interface SubtaskLink {
  originChatId: string
  /** 1..N, en el orden del pedido. */
  index: number
  /** "Sub-tarea N" -- lo que se antepone a sus aprobaciones en el panel de origen. */
  label: string
}

export interface SessionRuntimeState {
  /** E3.1: presente = es una sesion de sub-tarea, en segundo plano, de ese chat de origen. */
  subtaskOf: SubtaskLink | null
  codexClient: CodexClient | null
  cliRuntime: CliAgentRuntime | null
  apiRuntime: ApiAgentRuntime | null
  /** EXPERIMENTAL DeepSeek PWA (docs/_experiments/deepseek-pwa/CONTRACT.md): la vista real de la PWA vive con
   *  la sesion (mismo ciclo que el navegador embebido) -- creada en agent:connect, destruida en disconnectSession(). */
  pwaRuntime: DeepSeekPwaRuntime | null
  /** Fase 22c — el `ProviderProfile`/`ModelProfile` COMPLETOS con los que
   *  esta sesion se conecto, resueltos una sola vez en agent:connect
   *  (donde SI hace falta validar contra `settings.providers`, porque no
   *  se puede conectar de cero a algo que ya no existe). Una vez guardados
   *  aca, agent:send los usa directo -- deja de volver a buscarlos en
   *  `settings.providers` en cada turno, que es el chokepoint real
   *  confirmado en la investigacion previa (`ipc-agent.ts`, antes de esta
   *  fase): si otra ventana borraba/deshabilitaba ese provider/model
   *  mientras esta sesion seguia conectada, el turno tiraba "Modelo/
   *  proveedor no disponible" pese a que el runtime ya conectado
   *  (apiRuntime/cliRuntime/codexClient) nunca vuelve a mirar `settings`
   *  por su cuenta -- confirmado con grep, cero referencias reales. */
  provider: ProviderProfile | null
  model: ModelProfile | null
  /** Fase 10 — servidores MCP de esta sesion (solo runtimes API). Mismo
   *  ciclo de vida que apiRuntime: se crea en agent:connect, se mata en
   *  disconnectSession(), nunca por turno individual. */
  mcpManager: McpManager | null
  /** Fase 20 — LSP (diagnosticos TypeScript en vivo) de esta sesion, SOLO
   *  runtimes API (foundry/anthropic-api/gemini-api/openai-chat). Mismo
   *  ciclo de vida que mcpManager: se crea en agent:connect, se para en
   *  disconnectSession() -- el language server real nunca se levanta aca,
   *  arranque perezoso en el primer touch de un .ts/.tsx. */
  lspManager: LspManager | null
  /** Tool "terminal_exec" (docs/_arch/verify_persistent_terminal_design.md):
   *  mismo ciclo de vida que lspManager/mcpManager -- creado (objeto vacio,
   *  sin proceso real todavia) en agent:connect, detenido en
   *  disconnectSession(). El proceso cmd.exe real recien se spawnea en la
   *  PRIMERA llamada real a terminal_exec (arranque perezoso, ver
   *  TerminalManager.ensureStarted()), no al conectar. */
  terminalManager: TerminalManager | null
  // Retiro de gemini-cli (docs/_arch/verify_gemini_cli_removal_scope.md,
  // verify_gemini_cli_removal.md): 'gemini' (CLI) salio del union -- solo
  // queda 'gemini-api' (HTTP, ya presente).
  activeRuntime: 'codex' | 'claude' | 'antigravity' | 'foundry' | 'gemini-api' | 'anthropic-api' | 'openai-chat' | 'deepseek-pwa' | null
  activeWorkspace: string | null
  activeThreadId: string | null
  activeChatId: string | null
  activeContextSeeded: boolean
  /** Handle de cancelacion de un turno API en vuelo (el AbortController que
   *  recibe apiRuntime.send()). SOLO API -- CLI/Codex no lo setean (usan
   *  cancelCurrentTurn de abajo). Desconflaciado de la señal de ocupacion en
   *  el fix del Hallazgo 1 (docs/_arch/verify_parallel_idle_detection_design.md):
   *  antes se usaba tambien como "esta ocupado", pero como CLI/Codex nunca lo
   *  setean, idlePanels() los clasificaba como idle aunque estuvieran
   *  trabajando -- ahora la ocupacion la lleva turnInFlight (abajo). */
  currentTurnAbort: AbortController | null
  /** PIEZA 1 del fix del Hallazgo 1: señal de ocupacion UNIFICADA, fiable
   *  para los 3 runtimes (API/CLI/Codex). Seteada true al inicio de
   *  runTurnForWindow() antes de bifurcar, limpiada en su finally (cubre
   *  exito/error/cancelacion). Es la señal de "ocupado" para todo el que la
   *  necesite (antes, idlePanels() de parallel_ask; E3.1 lo quito: las
   *  sub-tareas ya no usan chats ajenos). */
  turnInFlight: boolean
  /** PIEZA 5 del fix del Hallazgo 1: hook de cancelacion real para CLI/Codex
   *  (API usa currentTurnAbort). Registrado por dispatchTurnForWindow() en el
   *  branch CLI/Codex, invocado por cancelSessionTurn(), limpiado a null en
   *  el finally del wrapper. CLI: mata activeProcess sin resetear sessionId.
   *  Codex: mata el proceso (destructivo, requiere reconexion) y desbloquea
   *  el waiter en el acto. null si el turno en vuelo es API o no hay turno. */
  cancelCurrentTurn: (() => void) | null
  /** Señal de cancelacion UNIFORME del turno de origen, para los 3 runtimes
   *  (docs/_arch/verify_origin_signal_design.md) -- creada SIEMPRE (a
   *  diferencia de currentTurnAbort, solo API) por runTurnForWindow() antes
   *  de bifurcar, junto a turnInFlight=true. Disparada (abort()) en 2
   *  lugares: cancelSessionTurn() (boton "Detener"/cascada de parallel_ask)
   *  y disconnectSession() (logica de cancelacion propia, no pasa por
   *  cancelSessionTurn()) -- los 2 unicos caminos reales que cancelan un
   *  turno en vuelo. Limpiada a null en el mismo finally que ya limpia
   *  turnInFlight/cancelCurrentTurn. Puramente observacional -- NUNCA el
   *  mecanismo real de abort de ningun runtime (eso sigue siendo
   *  currentTurnAbort para API, cancelCurrentTurn para CLI/Codex);
   *  consumida hoy solo por runParallelAsk() (parallel-orchestrator.ts) via
   *  el closure de ipc-agent.ts, para cascadear la cancelacion del origen a
   *  las sub-tareas hijas sin importar que runtime corria el origen. */
  turnAbortSignal: AbortController | null
  isDisconnecting: boolean
  toolTrustSession: boolean
  /**
   * Familia A (computer use), Capa 1 (docs/_arch/verify_computer_use_security_model.md,
   * Tarea 1): "sesion de control" -- MISMO patron estructural exacto que
   * toolTrustSession (campo booleano por sesion, default false, NUNCA
   * persistido, reseteado en disconnectSession()), pero deliberadamente un
   * campo SEPARADO -- son dominios de riesgo distintos (archivos/comandos
   * vs. control fisico del mouse/teclado de TODA la maquina), el usuario
   * tiene que poder activar/desactivar cada uno independiente. Activarlo
   * NO salta la Capa 2 (requestHardToolApproval(), ver mas abajo) para
   * ninguna de las 4 tools de computer use -- eso es incondicional,
   * siempre, mismo principio que close_app/lock_screen/power. Mutado por
   * setComputerUseActive() (mas abajo), nunca directo.
   */
  computerUseActive: boolean
  /**
   * Navegador embebido (docs/_arch/verify_embedded_browser_design.md,
   * Tarea 3): MISMO patron estructural exacto que computerUseActive de
   * arriba (campo booleano por sesion, default false, nunca persistido,
   * reseteado en disconnectSession()) -- pero un campo SEPARADO, dominio
   * de riesgo distinto (una vista embebida y aislada por el propio
   * sandbox de Chromium, sin acceso a nada fuera de si misma, vs. control
   * real del mouse/teclado de TODA la maquina). Capa 2
   * (requestHardToolApproval()) sigue siendo SIEMPRE incondicional para
   * las 4 tools de navegador, exactamente igual que para computer use --
   * este campo es solo Capa 1 (gate de existencia). Mutado por
   * setBrowserControlActive() (mas abajo), nunca directo.
   */
  browserControlActive: boolean
  /** E5.0: cada aprobacion pendiente guarda su tipo y si admite "confiar en la sesion" -- antes solo el resolver,
   *  y la regla de no activar la confianza en una aprobacion dura la aplicaba unicamente el renderer. */
  pendingToolApprovals: Map<string, PendingToolApproval>
  /**
   * "Modo plan" (docs/_arch/verify_plan_mode_design.md, Tarea 2): copia
   * MUTABLE y viva del sandbox real de esta conexion -- a diferencia de
   * antes (payload.sandbox capturado una sola vez en un closure de
   * agent:connect, nunca releido), este campo es lo que enablePlanMode()/
   * disablePlanMode() mutan para forzar/revertir read-only EN CALIENTE, sin
   * reconectar (confirmado real: ApiAgentRuntime.configure()/
   * CliAgentRuntime.configure() son un simple reemplazo de estado, sin
   * ningun efecto secundario real). connectSessionForWindow() lo
   * inicializa desde payload.sandbox en cada connect real.
   */
  sandbox: SandboxMode
  /** true = la sesion esta en modo plan ahora mismo (liviana o reforzada).
   *  Se apaga con disablePlanMode() (llamado por la tool exit_plan_mode
   *  real, o por el boton manual de salida en la UI) o al desconectar. */
  planModeActive: boolean
  /** Solo relevante si planModeActive -- true = ademas se forzo el sandbox
   *  real a 'read-only' (variante reforzada). false = variante liviana
   *  (solo prompt + tool, sandbox real sin tocar). */
  planModeEnforced: boolean
  /** Sandbox real que tenia la sesion ANTES de forzar read-only (variante
   *  reforzada) -- capturado en enablePlanMode(), restaurado en
   *  disablePlanMode(). null si nunca se forzo nada (liviana, o plan mode
   *  nunca activado). NUNCA asumir 'workspace-write' -- el usuario puede
   *  haber activado el plan reforzado desde cualquier sandbox real. */
  priorSandbox: SandboxMode | null
  /**
   * F0 del rediseño de sesiones en segundo plano (docs/_arch/verify_background_sessions_redesign.md):
   * `sessionRegistry` pasa a indexarse por `chatId` (identidad real de la
   * sesion) en vez de `panelId` -- el panel pasa a ser una VENTANA que
   * puede mostrar cualquier chat, sin ser su dueño. `visiblePanelId` es el
   * panel (si alguno) que muestra este chat AHORA MISMO -- null = la
   * sesion sigue corriendo en segundo plano, sin ningun panel mirandola.
   * Mutado SOLO por attachPanelToChat()/detachPanelFromChat() (mas abajo).
   */
  visiblePanelId: string | null
  /**
   * Espacio cubico, K2 (docs/_experiments/cubic-interface/DISENO_V2_PANELES_Y_XR.md, D3): el panel que muestra este
   * chat esta en una cara del cubo que no es la de frente (o en la vista general). Sigue enganchado (recibe los eventos
   * de su turno), pero nadie lo esta mirando: se aplican las mismas reglas que al desengancharlo (control de
   * escritorio, navegador integrado y confianza apagados; vista de DeepSeek oculta) y cuenta como segundo plano.
   * Lo informa el renderer (setPanelSpatialVisibility); attach y detach lo vuelven a false.
   */
  spatiallyHidden: boolean
  /**
   * Buffer de eventos de sesion (agent:event/agent:toolApproval/agent:toolTrust/
   * agent:computerUse/agent:planMode) emitidos mientras `visiblePanelId` era
   * null -- sendToChatWindow() (mas abajo) empuja aca en vez de mandar al
   * vacio. attachPanelToChat() los reproduce en orden, en cuanto un panel
   * vuelve a mostrar este chat, por el MISMO handleAgentEvent() del
   * renderer (sin logica nueva de "ponerse al dia" del lado cliente) --
   * luego los descarta. Tope defensivo (EVENT_LOG_MAX) contra un turno
   * patologico que nunca termine sin que nadie lo mire.
   */
  eventLog: Array<{ channel: string; payload: Record<string, unknown> }>
  /**
   * F1 del rediseño de sesiones en segundo plano (docs/_arch/verify_background_sessions_redesign.md):
   * timestamp (Date.now()) de cuando arranco el turno actualmente en
   * vuelo -- null si no hay ningun turno corriendo. Seteado/limpiado por
   * runTurnForWindow() (ipc-agent.ts), junto a turnInFlight. Es la unica
   * pieza de dato nueva que le faltaba a este estado para poder anunciar
   * "este chat sigue trabajando" sin ningun panel mirandolo: turnInFlight
   * ya existia, pero no alcanza sola para el badge/vista agregada (hace
   * falta ademas el "desde cuando" para mostrar tiempo transcurrido).
   */
  turnStartedAt: number | null
  /** E1.3 (docs/_arch/evolucion/CONTRACT_E1_EJECUCION_CONFIABLE.md §3.2): id de la ejecucion en curso (run-store.ts),
   *  mismo ciclo de vida que turnInFlight. Lo usara la cancelacion por id de ejecucion (etapa 5). */
  currentRunId: string | null
  /** E1.5 (docs/_arch/evolucion/CONTRACT_E1_EJECUCION_CONFIABLE.md §3.3): numero del ultimo evento de sesion de este
   *  chat. Cada evento lo lleva como `eventSeq`; la foto al reconectar dice hasta cual ya esta reflejado, y la
   *  interfaz ignora lo que llegue con un numero igual o menor (no aplica dos veces lo mismo). El contador es UNICO
   *  para todo el proceso (lastEventSeq): si una sesion se descarta y se vuelve a crear, sus numeros siguen subiendo
   *  y la interfaz nunca confunde un evento nuevo con uno ya visto. */
  eventSeq: number
  /** E1.5: pasos de herramientas del turno en curso, con el mismo formato que la interfaz (shared/agent-event-text).
   *  Main los guarda con el mensaje del asistente y los incluye en la foto al reconectar. */
  currentTurnSteps: string[]
  /** E1.5: herramienta corriendo ahora en el turno ("Ejecutando: ..."), null si ninguna. */
  currentToolRunning: string | null
  /** E1.6: se resuelve cuando el turno en curso termina del todo (el `finally` de runTurnForWindow). Permite
   *  cancelar y ESPERAR (cancelTurnAndWait): cerrar la app, editar o regenerar. null sin turno. */
  turnSettled: Promise<void> | null
  /** E1.6 (contrato E1 §3.2, regla 6): la ejecucion en curso quedo descartada (se edito o regenero el chat
   *  mientras seguia): sus avisos de sistema ya no se guardan. */
  currentRunDiscarded: boolean
  /** E1.5: escritor de la salida del turno en curso (E1.4); al reconectar un panel se fuerza su guardado para que
   *  la base tenga todo lo recibido hasta ese instante. */
  currentOutput: AssistantOutputWriter | null
  /** E1.5: pedidos de Codex (`serverRequest`) sin responder. Antes solo vivian en el eventLog; la foto al reconectar
   *  los incluye para que la aprobacion siga visible. */
  pendingServerRequests: Map<string, { requestId: string | number; method: string; params: Record<string, unknown>; requestedAt?: string }>
  /** E5.3: esfuerzo del ultimo turno que mando la PC en este chat (el selector vive en el panel). Un mensaje del
   *  telefono usa este: el telefono no elige proveedor, modelo, sandbox ni esfuerzo. */
  lastPcEffort: string | undefined
}

function createEmptySession(): SessionRuntimeState {
  return {
    codexClient: null,
    cliRuntime: null,
    apiRuntime: null,
    pwaRuntime: null,
    mcpManager: null,
    lspManager: null,
    terminalManager: null,
    provider: null,
    model: null,
    activeRuntime: null,
    activeWorkspace: null,
    activeThreadId: null,
    activeChatId: null,
    activeContextSeeded: false,
    currentTurnAbort: null,
    turnInFlight: false,
    cancelCurrentTurn: null,
    turnAbortSignal: null,
    isDisconnecting: false,
    toolTrustSession: false,
    computerUseActive: false,
    browserControlActive: false,
    pendingToolApprovals: new Map(),
    // Default real: mismo valor default que el selector de sandbox en
    // App.tsx (useState<SandboxMode>('workspace-write')) -- connectSessionForWindow()
    // lo pisa con el valor real de payload.sandbox en cada connect.
    sandbox: 'workspace-write',
    planModeActive: false,
    planModeEnforced: false,
    priorSandbox: null,
    visiblePanelId: null,
    spatiallyHidden: false,
    eventLog: [],
    turnStartedAt: null,
    currentRunId: null,
    eventSeq: 0,
    currentTurnSteps: [],
    currentToolRunning: null,
    turnSettled: null,
    currentRunDiscarded: false,
    currentOutput: null,
    pendingServerRequests: new Map(),
    lastPcEffort: undefined,
    subtaskOf: null
  }
}

/** Un `SessionRuntimeState` por `chatId` (string, uuid persistido de
 *  chat_sessions) -- F0 del rediseño de sesiones en segundo plano: la
 *  sesion sobrevive a que un panel deje de mostrarla (cambio de chat,
 *  cierre de panel), independiente de cuantos/cuales paneles existan. No
 *  se limpia automaticamente al eliminarse un chat en esta fase -- ver
 *  chat:disconnect (ipc-agent.ts), unico call site real que borra una
 *  entrada de este Map hoy. */
export const sessionRegistry = new Map<string, SessionRuntimeState>()

export function getSession(chatId: string): SessionRuntimeState {
  let session = sessionRegistry.get(chatId)
  if (!session) {
    session = createEmptySession()
    sessionRegistry.set(chatId, session)
  }
  return session
}

/** F0: que chat muestra cada panel AHORA MISMO -- la unica fuente de
 *  verdad real para resolver, del lado de main, "a que sesion pertenece
 *  este panelId" para los canales IPC que todavia solo traen panelId (
 *  agent:cancel/agent:toolApproval:respond/agent:computerUse:set/etc.).
 *  Mutado SOLO por attachPanelToChat()/detachPanelFromChat(). */
export const panelToChatId = new Map<string, string>()

/** Resuelve, del lado de main, "que chat muestra este panel ahora mismo".
 *  Lanza en vez de devolver null/inventar una sesion nueva: los canales que
 *  la usan (cancel/reply/toolApproval/toolTrust/computerUse/browserControl/
 *  planMode/workspace:refresh/readFile/saveFile) solo son alcanzables desde
 *  un panel YA attacheado (agent:attach corre en el mount/cambio de chatId
 *  de ChatPanel, antes de que cualquier interaccion real sea posible) -- una
 *  resolucion fallida aca es un bug real, no un caso de borde esperable,
 *  mismo criterio fail-loud que el resto de esta sesion. */
export function resolveChatIdForPanel(panelId: string): string {
  const chatId = panelToChatId.get(panelId)
  if (!chatId) throw new Error('Este panel todavia no tiene ningun chat activo asociado (agent:attach no corrio).')
  return chatId
}

/** Tope de sesiones REALMENTE conectadas en simultaneo (confirmado con el
 *  usuario) -- deliberadamente separado de MAX_PANELS (App.tsx, constante
 *  puramente de UI/paneles visibles): con este rediseño puede haber mas
 *  sesiones vivas en segundo plano que paneles visibles a la vez. Cuenta
 *  `activeRuntime` truthy -- una entrada de sessionRegistry sin conectar
 *  nunca (getSession() de un chat nuevo que jamas mando un mensaje) no
 *  cuenta como sesion real. */
export const MAX_CONCURRENT_SESSIONS = 8
/** E3.1 (decision 5 del plan, F2): tope PROPIO de sub-tareas de parallel_ask corriendo a la vez, en toda la app --
 *  separado de las 8 sesiones del usuario (una sub-tarea nunca le quita lugar a un chat suyo). */
export const MAX_CONCURRENT_SUBTASKS = 4

/** Sesiones del USUARIO conectadas (las de sub-tarea tienen su propio tope, MAX_CONCURRENT_SUBTASKS). */
export function countConnectedSessions(excludeChatId?: string): number {
  let count = 0
  for (const [chatId, session] of sessionRegistry) {
    if (chatId === excludeChatId) continue
    if (session.activeRuntime && !session.subtaskOf) count += 1
  }
  return count
}

/** E3.1: aprobaciones de una sub-tarea que se ven en el panel de ORIGEN (tambien en el de la sub-tarea, si alguien la
 *  abrio). Se contestan desde el origen (findSubtaskApproval). */
const SUBTASK_FORWARDED_CHANNELS: ReadonlySet<string> = new Set(['agent:toolApproval', 'agent:toolApprovalResolved'])

/** Como se ve en el origen una aprobacion de una sub-tarea: con su etiqueta, y nunca con "confiar en la sesion" (ese
 *  tilde, en el panel de origen, se leeria como confianza en el origen). */
function forwardedSubtaskPayload(channel: string, raw: Record<string, unknown>, childChatId: string, link: SubtaskLink): Record<string, unknown> {
  const subtask = { chatId: childChatId, index: link.index, label: link.label }
  if (channel !== 'agent:toolApproval') return { ...raw, subtask }
  return { ...raw, title: `${link.label}: ${String(raw.title ?? '')}`, allowTrust: false, subtask }
}

/** E3.1: la sub-tarea (hija de `originChatId`) que tiene pendiente la aprobacion `approvalId`, o null. Solo hijas de
 *  ESE origen: un panel nunca contesta aprobaciones de chats que no son suyos. */
export function findSubtaskApproval(originChatId: string, approvalId: string): string | null {
  for (const [chatId, session] of sessionRegistry) {
    if (session.subtaskOf?.originChatId === originChatId && session.pendingToolApprovals.has(approvalId)) return chatId
  }
  return null
}

/**
 * F1 del rediseño de sesiones en segundo plano: recorre sessionRegistry y le
 * manda al shell (App(), no un panel puntual -- ver sendToShell() arriba) la
 * lista completa y actual de chats "trabajando sin nadie mirando" (turno en
 * vuelo Y sin panel visible ahora mismo). Recalculada entera en cada llamada
 * en vez de un diff incremental -- sessionRegistry rara vez supera unas
 * pocas decenas de entradas (MAX_CONCURRENT_SESSIONS=8 limita cuantas
 * pueden tener activeRuntime a la vez), un Array.from + filter es
 * insignificante frente al costo real de un turno de agente. Disparada
 * desde los 3 puntos de transicion reales (attachPanelToChat/
 * detachPanelFromChat/runTurnForWindow) -- ver call sites.
 */
export function broadcastBackgroundActivity(): void {
  const chats: Record<string, { chatTitle: string; startedAt: number }> = {}
  for (const [chatId, session] of sessionRegistry) {
    // K2: un chat en una cara de atras del cubo tambien trabaja "en segundo plano" (nadie lo esta mirando).
    if (!session.turnInFlight || (session.visiblePanelId !== null && !session.spatiallyHidden)) continue
    if (session.turnStartedAt === null) continue
    chats[chatId] = {
      chatTitle: getChatTitle(chatId) ?? chatId,
      startedAt: session.turnStartedAt
    }
  }
  sendToShell('background:activity', { chats })
}

const EVENT_LOG_MAX = 500

/** F0: unico punto real de envio para los 5 canales de sesion (agent:event/
 *  agent:toolApproval/agent:toolTrust/agent:computerUse/agent:planMode) --
 *  manda en vivo si hay un panel mostrando este chat ahora, o lo guarda en
 *  session.eventLog si no (nunca se pierde, se reproduce al reconectar via
 *  attachPanelToChat()). `chat:incomingMessage` (mensajeria entre ventanas,
 *  cross-window-messaging.ts) NO pasa por aca a proposito -- sigue siendo
 *  panelId-directo, fuera de alcance de F0 (orquestacion cross-chat es F2). */
/** E1.5: ultimo numero de evento emitido en este proceso (ver SessionRuntimeState.eventSeq). */
let lastEventSeq = 0

export function sendToChatWindow(chatId: string, channel: string, rawPayload: Record<string, unknown>): void {
  deliverToChatWindow(chatId, channel, rawPayload)
  // E3.1: las aprobaciones de una sub-tarea en segundo plano tambien van al chat de ORIGEN (que tiene panel).
  const link = sessionRegistry.get(chatId)?.subtaskOf
  if (link && SUBTASK_FORWARDED_CHANNELS.has(channel) && sessionRegistry.has(link.originChatId)) {
    deliverToChatWindow(link.originChatId, channel, forwardedSubtaskPayload(channel, rawPayload, chatId, link), true)
  }
}

/** `forwarded`: copia de un evento de una sub-tarea para el panel de su origen. Solo va a ese panel (o a su eventLog):
 *  el telefono, el registro de la ejecucion y los pasos del turno ya lo tienen en el chat de la sub-tarea, donde se
 *  contesta (el telefono ve los chats hijos con su `parentChatId`). */
function deliverToChatWindow(chatId: string, channel: string, rawPayload: Record<string, unknown>, forwarded = false): void {
  const session = sessionRegistry.get(chatId)
  // E1.5: TODOS los eventos de sesion llevan su chat (`chatId`) y su numero (`eventSeq`), y los avisos de sistema que
  // el evento agrega al chat quedan guardados por main antes de salir (`noticeIds`, ver eventSystemNotices()).
  let payload = rawPayload
  if (session) {
    session.eventSeq = ++lastEventSeq
    payload = { chatId, ...rawPayload, eventSeq: session.eventSeq }
    if (channel === 'agent:event' && !session.currentRunDiscarded) {
      const noticeIds = persistEventNotices(asString(payload.chatId) || chatId, payload)
      if (noticeIds) payload.noticeIds = noticeIds
    }
  }
  // Acceso remoto F0 (docs/_experiments/remote-control/CONTRACT.md §3): copia FILTRADA a los observadores remotos
  // y al anillo con secuencia. No toca visiblePanelId ni el eventLog: lo de abajo sigue exactamente igual.
  if (!forwarded) try { fanOutToRemote(chatId, channel, payload) } catch { /* el telefono nunca rompe ni demora un turno */ }
  if (session && !forwarded) {
    collectTurnStep(session, channel, payload)
    // E2.2 (contrato E2 §4.2): herramientas, cambios y errores al registro de la ejecucion en curso. Mismo criterio que
    // fanOutToRemote: nunca rompe ni demora el flujo.
    try { recordSessionEvent(chatId, channel, payload) } catch (error) { console.error('[amatista] registro de la ejecucion', error) }
  }
  const panelId = session?.visiblePanelId ?? null
  if (panelId) {
    sendToWindow(panelId, channel, payload)
    return
  }
  if (!session) return
  session.eventLog.push({ channel, payload })
  if (session.eventLog.length > EVENT_LOG_MAX) session.eventLog.shift()
}

/** E1.5: guarda los avisos de sistema del evento (mismo texto que muestra la interfaz) y devuelve sus ids. */
function persistEventNotices(chatId: string, payload: Record<string, unknown>): Record<string, string> | null {
  const notices = Object.entries(eventSystemNotices(payload))
  if (notices.length === 0) return null
  return Object.fromEntries(notices.map(([key, text]) => [key, persistSystemNotice(chatId, text as string)]))
}

/** E1.5: paso de herramienta del turno en curso, con la MISMA regla que la interfaz (App.tsx, handleAgentEvent): una
 *  tool terminada (`item/toolCall/status` que no es 'start') o un item de Codex terminado (no del usuario). */
function collectTurnStep(session: SessionRuntimeState, channel: string, payload: Record<string, unknown>): void {
  if (channel !== 'agent:event' || !session.turnInFlight) return
  const method = asString(payload.method)
  const params = asRecord(payload.params)
  if (method === 'item/toolCall/status') {
    if (asString(params.phase) === 'start') {
      session.currentToolRunning = formatToolRunningStatus(params)
    } else {
      session.currentToolRunning = null
      session.currentTurnSteps.push(formatToolDoneStep(params))
    }
    return
  }
  if ((method === 'item/completed' || method.includes('item/completed')) && codexTurnKey(params) && !itemIsUserMessage(params)) {
    const item = asRecord(params.item)
    session.currentTurnSteps.push(summarizeCodexItem(asString(item.type), item, extractAssistantText(params)))
  }
}

/**
 * F0: un panel empieza a mostrar `chatId` (montaje inicial o cambio de
 * chat/proyecto real). Desengancha primero al panel de lo que mostraba
 * antes (si era otro chat) -- detachPanelFromChat() apaga Familia A ahi
 * si hacia falta. Reproduce el eventLog acumulado (incluido un
 * `turn/started` sintetico si el turno ya estaba en curso ANTES de que el
 * log empezara a acumularse -- el real ya se consumio en otra visita) para
 * que el panel recien enganchado se ponga al dia por el mismo
 * handleAgentEvent() del renderer, sin logica nueva de "sincronizar" del
 * lado cliente. Devuelve un snapshot minimo (lo que el replay NO puede
 * reconstruir por si solo: si hay runtime activo y el estado de
 * toolTrust) para que el panel arranque en el estado de conexion correcto
 * antes de aplicar el replay.
 */
/** E1.1 (docs/_arch/evolucion/CONTRACT_E1_EJECUCION_CONFIABLE.md §3.7): quien espera a que un panel quede mostrando
 *  un chat (send_to_window abriendo un destino que ya estaba conectado en segundo plano). Por evento, sin sondeo:
 *  attachPanelToChat() los despierta. */
const chatVisibleWaiters = new Map<string, Set<() => void>>()

function notifyChatVisible(chatId: string): void {
  const waiters = chatVisibleWaiters.get(chatId)
  if (!waiters) return
  chatVisibleWaiters.delete(chatId)
  for (const wake of waiters) wake()
}

/** Resuelve true apenas un panel muestra `chatId` (inmediato si ya lo muestra), o false al vencer `timeoutMs`. */
export function waitForChatVisible(chatId: string, timeoutMs: number): Promise<boolean> {
  if (sessionRegistry.get(chatId)?.visiblePanelId) return Promise.resolve(true)
  return new Promise(resolve => {
    const waiters = chatVisibleWaiters.get(chatId) ?? new Set<() => void>()
    const wake = (): void => {
      clearTimeout(timer)
      resolve(true)
    }
    const timer = setTimeout(() => {
      waiters.delete(wake)
      if (waiters.size === 0 && chatVisibleWaiters.get(chatId) === waiters) chatVisibleWaiters.delete(chatId)
      resolve(false)
    }, timeoutMs)
    waiters.add(wake)
    chatVisibleWaiters.set(chatId, waiters)
  })
}

export function attachPanelToChat(panelId: string, chatId: string): ChatAttachSnapshot {
  const previousChatId = panelToChatId.get(panelId)
  if (previousChatId && previousChatId !== chatId) detachPanelFromChat(panelId)

  const session = getSession(chatId)
  panelToChatId.set(panelId, chatId)
  session.visiblePanelId = panelId
  session.spatiallyHidden = false // K2: el renderer informa enseguida si el panel quedo en una cara de atras
  notifyChatVisible(chatId)

  // E1.5 (docs/_arch/evolucion/CONTRACT_E1_EJECUCION_CONFIABLE.md §3.3): antes se devolvian los eventos acumulados
  // y se vaciaba el eventLog; si el panel ya habia cambiado de chat al recibirlos, el renderer los descartaba y se
  // perdian (App.tsx). Ahora el texto sale de la BASE (main lo guarda, E1.4; se fuerza el guardado de lo que este en
  // curso) y el estado vivo, de una foto armada aca. El eventLog se sigue vaciando: el acceso remoto lo usa como
  // "lo que todavia no vio la PC", y todo lo que contenia ya esta reflejado en la base o en esta foto.
  session.currentOutput?.flush()
  session.eventLog = []

  broadcastBackgroundActivity()

  let messages: ChatAttachSnapshot['messages'] = []
  try {
    messages = loadChatMessages(chatId)
  } catch (error) {
    console.error('[amatista] no se pudieron leer los mensajes del chat al mostrarlo', error)
  }
  const serverRequests = [...session.pendingServerRequests.values()]
  return {
    activeRuntime: session.activeRuntime,
    toolTrustSession: session.toolTrustSession,
    seq: session.eventSeq,
    messages,
    turn: session.turnInFlight
      ? {
          runId: session.currentRunId,
          startedAt: session.turnStartedAt,
          steps: [...session.currentTurnSteps],
          outputMessageId: session.currentOutput?.savedMessageId ?? null,
          activeTool: session.currentToolRunning
        }
      : null,
    pendingApprovals: [
      ...[...session.pendingToolApprovals.entries()].map(([id, pending]) => ({
        id, title: pending.title, detail: pending.detail, allowTrust: pending.allowTrust, kind: pending.kind,
        ...(pending.plan ? { plan: pending.plan } : {})
      })),
      // E3.1: las de sus sub-tareas en segundo plano, como se ven en el origen.
      ...[...sessionRegistry.entries()]
        .filter(([, child]) => child.subtaskOf?.originChatId === chatId)
        .flatMap(([childChatId, child]) => [...child.pendingToolApprovals.entries()].map(([id, pending]) => ({
          id,
          title: `${child.subtaskOf!.label}: ${pending.title}`,
          detail: pending.detail,
          allowTrust: false,
          kind: pending.kind,
          subtask: { chatId: childChatId, index: child.subtaskOf!.index, label: child.subtaskOf!.label }
        })))
    ],
    // Solo los campos de la foto (E1.5): `requestedAt` es interno (E2.4, espera de la decision).
    pendingServerRequest: serverRequests.length > 0
      ? (({ requestId, method, params }) => ({ requestId, method, params }))(serverRequests[serverRequests.length - 1])
      : null,
    planMode: { active: session.planModeActive, enforced: session.planModeEnforced }
  }
}

/**
 * F0: un panel deja de mostrar el chat que tenia -- por cambio de chat/
 * proyecto en el mismo panel, o por cierre del panel (ya NO destruye la
 * sesion, ver comentario de agent:disconnect en ipc-agent.ts). NO-OP si
 * este panel no tenia ningun chat enganchado, o si el chat que tenia ya
 * fue reclamado por otro panel mientras tanto (no le pisa el
 * visiblePanelId a ese otro panel).
 *
 * Apaga Familia A (computerUseActive/browserControlActive/toolTrustSession)
 * de inmediato si estaban prendidos -- MISMO mecanismo ya existente
 * (setComputerUseActive/setBrowserControlActive/setSessionToolTrust), sin
 * logica de seguridad nueva, solo un call site nuevo. Se llama ANTES de
 * limpiar `visiblePanelId` a proposito: setBrowserControlActive(chatId,false)
 * necesita resolver ese panelId para destruir la WebContentsView real.
 */
export function detachPanelFromChat(panelId: string): void {
  const chatId = panelToChatId.get(panelId)
  if (!chatId) return
  panelToChatId.delete(panelId)

  const session = sessionRegistry.get(chatId)
  if (!session || session.visiblePanelId !== panelId) return

  if (session.computerUseActive) setComputerUseActive(chatId, false)
  if (session.browserControlActive) setBrowserControlActive(chatId, false)
  if (session.toolTrustSession) setSessionToolTrust(chatId, false)
  // EXPERIMENTAL DeepSeek PWA: la vista real deja de mostrarse ("Ver DeepSeek") si el chat pierde su panel.
  session.pwaRuntime?.setPlacement(null)

  session.visiblePanelId = null
  session.spatiallyHidden = false
  broadcastBackgroundActivity()
}

/**
 * Espacio cubico, K2 (D3): solo la cara de frente (alineada, fuera de la vista general) cuenta como mirada. Un panel
 * que deja de estar de frente sigue enganchado a su chat (sus eventos le siguen llegando y al volver esta al dia),
 * pero se aplican las MISMAS reglas que en detachPanelFromChat(): se apagan el control de escritorio, el navegador
 * integrado (su vista se destruye) y la confianza de sesion, y se oculta la vista de DeepSeek. Volver al frente no
 * vuelve a prender nada (mismo criterio monotono que el detach: lo prende el humano). Solo el panel que muestra el
 * chat puede cambiarlo.
 */
export function setPanelSpatialVisibility(panelId: string, visible: boolean): { success: boolean } {
  const chatId = panelToChatId.get(panelId)
  const session = chatId ? sessionRegistry.get(chatId) : undefined
  if (!chatId || !session || session.visiblePanelId !== panelId) return { success: false }
  if (session.spatiallyHidden === !visible) return { success: true }
  session.spatiallyHidden = !visible
  if (!visible) {
    if (session.computerUseActive) setComputerUseActive(chatId, false)
    if (session.browserControlActive) setBrowserControlActive(chatId, false)
    if (session.toolTrustSession) setSessionToolTrust(chatId, false)
    session.pwaRuntime?.setPlacement(null)
  }
  broadcastBackgroundActivity()
  return { success: true }
}

/** K2: el panel muestra su chat pero no esta de frente en el cubo (no se puede prender nada sensible ahi). */
export function isPanelSpatiallyHidden(panelId: string): boolean {
  const chatId = panelToChatId.get(panelId)
  const session = chatId ? sessionRegistry.get(chatId) : undefined
  return Boolean(session && session.visiblePanelId === panelId && session.spatiallyHidden)
}

export const codexAccountBridge = new CodexAccountBridge()
export let settings: AppSettings = { providers: [], projectRoots: [] }
export function setSettings(next: AppSettings): void {
  settings = next
}

/**
 * Fase Paneles-2a: cola simple (no una libreria de mutex) para que
 * cualquier lectura-modificacion-escritura de `settings` que abarque mas
 * de una linea quede serializada frente a CUALQUIER OTRA que tambien pase
 * por aca. Investigado antes de elegir el mecanismo (docs/_arch/
 * verify_panels_scope.md, Paneles-2a): dos llamadas a
 * connectSessionForWindow()/workspace:open() en paralelo NO pierden datos
 * entre si hoy -- ambas leen el binding vivo `settings` recien en la
 * misma linea en la que escriben (sin ningun await en el medio), asi que
 * el spread `{...settings, ...}` siempre ve el valor mas fresco posible.
 * Confiar en "no hay ningun await entre la lectura y la escritura" es
 * fragil e implicito, no una garantia real -- un refactor futuro que le
 * agregue un await a mitad de esa seccion (ej. algo que necesite volver a
 * validar contra disco) reintroduciria la carrera en silencio. Esta cola
 * vuelve esa atomicidad EXPLICITA y a prueba de ese refactor futuro, en
 * vez de depender de que nadie toque el orden de las lineas.
 *
 * Hallazgo real, mas amplio que lo pedido, documentado y NO resuelto aca
 * (fuera del alcance nombrado): settings:save (ipc-settings.ts) reemplaza
 * `settings` ENTERO con lo que mande el renderer que lo llamo -- si ese
 * renderer tenia una copia de `settings` mas vieja que un cambio que
 * connectSessionForWindow()/workspace:open() ya aplico (ej. otro panel
 * conectando casi al mismo tiempo), ese settings:save puede pisar ese
 * cambio en silencio al llegar despues. Esta cola NO cierra ese caso (un
 * mutex no arregla un "reemplazo completo con una copia vieja" -- haria
 * falta que settings:save fusione en vez de reemplazar, lo cual chocaria
 * con bootstrap()/deleteProvider()/deleteModel(), restringidos de tocar en
 * esta fase). Anotado en PENDING.md para decidir aparte.
 */
let settingsWriteQueue: Promise<void> = Promise.resolve()

export function withSettingsLock<T>(task: () => T | Promise<T>): Promise<T> {
  const run = settingsWriteQueue.then(() => task())
  settingsWriteQueue = run.then(() => undefined, () => undefined)
  return run
}

export const toolRegistry = new ToolRegistry()

/** Manda (o encola, ver sendToChatWindow()) un evento de agente para esta
 *  sesion. `chatId` es OBLIGATORIO aca -- quien llama a esto siempre sabe
 *  de que sesion es el evento (lo leyo del payload en agent:connect/
 *  agent:send, o lo tiene en el closure de wireApi/wireCli/wireCodex). */
export function sendSessionEvent(chatId: string, payload: Record<string, unknown>): void {
  const session = sessionRegistry.get(chatId)
  sendToChatWindow(chatId, 'agent:event', {
    workspace: session?.activeWorkspace ?? null,
    chatId: session?.activeChatId ?? chatId,
    ...payload
  })
}

/**
 * PIEZA 5 del fix del Hallazgo 1 (docs/_arch/verify_parallel_idle_detection_design.md):
 * antes SOLO manejaba currentTurnAbort (API) -- para CLI/Codex hacia
 * early-return sin cancelar nada (gap preexistente, no de parallel_ask: el
 * boton Detener del usuario tampoco frenaba un turno CLI/Codex). Ahora
 * cubre los 3: API via su AbortController (cancel limpio, TurnCancelledError),
 * CLI/Codex via el hook cancelCurrentTurn que dispatchTurnForWindow() registro
 * (mata el proceso -- CLI preserva sessionId, Codex es destructivo y ademas
 * desbloquea su waiter). En los 3 casos se liberan las aprobaciones pendientes.
 */
export function cancelSessionTurn(chatId: string): boolean {
  const session = sessionRegistry.get(chatId)
  if (!session) return false
  let cancelled = false
  if (session.currentTurnAbort) {
    session.currentTurnAbort.abort()
    cancelled = true
  } else if (session.cancelCurrentTurn) {
    session.cancelCurrentTurn()
    cancelled = true
  }
  if (!cancelled) return false
  // docs/_arch/verify_origin_signal_design.md: señal uniforme para los 3
  // runtimes, disparada sin importar cual de los 2 branches de arriba
  // canceló de verdad -- puramente observacional, no reemplaza a
  // currentTurnAbort/cancelCurrentTurn como mecanismo real de cancelacion.
  session.turnAbortSignal?.abort()
  rejectAllPendingApprovals(session, chatId, 'turno cancelado')
  return true
}

/**
 * Familia A (computer use) -- overlay de pantalla completa + panic key +
 * arm-tracking. Vive ACA (no en computer-use-actions.ts, que es un modulo
 * HOJA a proposito, ver su comentario de cabecera) porque necesita
 * sessionRegistry/cancelSessionTurn -- exactamente el mismo motivo por el
 * que toolTrustSession/pendingToolApprovals viven en este archivo y no en
 * uno separado.
 *
 * 2 contadores GLOBALES (no por-sesion): `armedPanels` (paneles con
 * computerUseActive=true ahora mismo -- controla el panic key: registrado
 * mientras haya al menos 1) y `inFlightPanels` (paneles con una accion de
 * computer use EJECUTANDOSE ahora mismo -- controla el overlay visual:
 * visible mientras haya al menos 1, docs/_arch/verify_computer_use_security_model.md,
 * Tarea 3: "visible SIEMPRE que este en uso real (no solo activado)").
 * Ambos son Set<string> de chatId (F0: rekey de panelId a chatId, misma
 * identidad real que sessionRegistry -- Familia A sigue siendo, como
 * siempre, independiente de foco/visibilidad de ventana), no un simple
 * contador numerico -- una sesion que se desconecta/cierra sin pasar por
 * el camino feliz (ej. cierre abrupto) no debe dejar el contador inflado
 * para siempre; panicStop() puede iterar el Set real para saber A QUIEN
 * cancelar, un numero no lo permitiria.
 */
const armedChats = new Set<string>()
const inFlightChats = new Set<string>()
let overlayWindow: BrowserWindow | null = null

/** Confirmado real en verify_computer_use_security_model.md, Tarea 4:
 *  registrable (no tomado por Windows/otra app en la maquina de prueba),
 *  compuesto 100% de teclas presentes en cualquier teclado estandar
 *  (a diferencia del candidato original Control+Alt+Shift+F13, que no
 *  existe fisicamente en la mayoria de los teclados). */
export const COMPUTER_USE_PANIC_KEY_ACCELERATOR = 'Control+Alt+Shift+Escape'
/** Mismo combo, formato legible para mostrar al usuario (advertencia de
 *  Configuracion, hint del overlay) -- separado del accelerator real de
 *  Electron (que usa "Control", no "Ctrl") para no mezclar el formato
 *  interno con el texto que ve el usuario. */
export const COMPUTER_USE_PANIC_KEY_LABEL = 'Ctrl+Alt+Shift+Esc'

/**
 * Union real de TODOS los monitores conectados -- confirmado real en
 * verify_computer_use_security_model.md, Tarea 3: una sola BrowserWindow
 * puede cubrir coordenadas negativas (monitor a la izquierda/arriba del
 * primario) y relaciones de aspecto distintas (un monitor rotado a
 * retrato) sin problema, siempre que se calculen los bounds reales de la
 * UNION, no solo el area del primario.
 */
function virtualDesktopBounds(): { x: number; y: number; width: number; height: number } {
  const displays = screen.getAllDisplays()
  const minX = Math.min(...displays.map(d => d.bounds.x))
  const minY = Math.min(...displays.map(d => d.bounds.y))
  const maxX = Math.max(...displays.map(d => d.bounds.x + d.bounds.width))
  const maxY = Math.max(...displays.map(d => d.bounds.y + d.bounds.height))
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY }
}

/** HTML real del overlay -- un borde de color + etiqueta por cada monitor
 *  real (posicionados en coordenadas ABSOLUTAS relativas al origen de la
 *  ventana, que es el minX/minY de virtualDesktopBounds()), mismo
 *  criterio ya probado real en la Tarea 3 del diseño (borde visible en
 *  CADA monitor, no solo un borde alrededor de la union completa -- un
 *  borde asi dejaria los monitores del medio sin ningun indicador visible
 *  en sus bordes internos). El hint del panic key va en la esquina
 *  superior izquierda del monitor PRIMARIO -- siempre visible sin importar
 *  en que monitor este mirando el usuario, ya que el primario es el punto
 *  de referencia mas probable. */
function overlayHtml(bounds: { x: number; y: number; width: number; height: number }): string {
  const displays = screen.getAllDisplays()
  const primary = screen.getPrimaryDisplay()
  const boxes = displays
    .map(d => {
      const left = d.bounds.x - bounds.x
      const top = d.bounds.y - bounds.y
      return `<div class="monitor-border" style="left:${left}px;top:${top}px;width:${d.bounds.width}px;height:${d.bounds.height}px;"></div>`
    })
    .join('')
  const primaryLeft = primary.bounds.x - bounds.x
  const primaryTop = primary.bounds.y - bounds.y
  return `<!doctype html><html><head><meta charset="utf-8"><style>
    html,body{margin:0;padding:0;background:transparent;overflow:hidden;}
    .monitor-border{position:absolute;box-sizing:border-box;border:5px solid #ff2d55;pointer-events:none;}
    .panic-label{position:absolute;background:#ff2d55;color:#fff;font:600 15px system-ui,sans-serif;padding:8px 14px;border-radius:0 0 8px 0;pointer-events:none;box-shadow:0 2px 10px rgba(0,0,0,.4);}
  </style></head><body>
    ${boxes}
    <div class="panic-label" style="left:${primaryLeft}px;top:${primaryTop}px;">
      ⚠ AMATISTA tiene el control del mouse/teclado — ${COMPUTER_USE_PANIC_KEY_LABEL} para detener YA
    </div>
  </body></html>`
}

/** Crea (o reusa) la BrowserWindow del overlay -- transparente, sin frame,
 *  siempre-encima al nivel mas agresivo, click-through real
 *  (setIgnoreMouseEvents), no roba foco -- las 6 propiedades confirmadas
 *  reales en la Tarea 3 del diseño. El bug real encontrado ahi (altura
 *  clampeada al work-area del monitor PRIMARIO si el bound solicitado es
 *  mayor) se corrige con el 2do setBounds() explicito DESPUES de show(),
 *  exactamente como se confirmo que lo arregla. */
function ensureOverlayWindow(): BrowserWindow {
  if (overlayWindow && !overlayWindow.isDestroyed()) return overlayWindow
  const bounds = virtualDesktopBounds()
  const win = new BrowserWindow({
    ...bounds,
    frame: false,
    transparent: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    focusable: false,
    hasShadow: false,
    show: false,
    webPreferences: { contextIsolation: true, sandbox: true }
  })
  win.setAlwaysOnTop(true, 'screen-saver')
  win.setIgnoreMouseEvents(true, { forward: true })
  win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(overlayHtml(bounds))}`)
  win.once('ready-to-show', () => {
    win.showInactive()
    // Fix real confirmado (Tarea 3 del diseño): SIN este 2do setBounds(),
    // la ventana nace clampeada a la altura del work-area del monitor
    // PRIMARIO sin importar el bound solicitado -- confirmado real con
    // capturas, deja monitores mas altos (ej. uno en retrato) sin cubrir
    // hasta ~40% de su area real.
    win.setBounds(bounds)
  })
  overlayWindow = win
  return win
}

function showOverlay(): void {
  const win = ensureOverlayWindow()
  if (win.isVisible()) return
  const bounds = virtualDesktopBounds()
  win.showInactive()
  win.setBounds(bounds) // mismo fix de 2do setBounds(), tambien al re-mostrar (los monitores pueden haber cambiado)
}

function hideOverlay(): void {
  if (overlayWindow && !overlayWindow.isDestroyed()) overlayWindow.hide()
}

function registerPanicKey(): void {
  if (globalShortcut.isRegistered(COMPUTER_USE_PANIC_KEY_ACCELERATOR)) return
  globalShortcut.register(COMPUTER_USE_PANIC_KEY_ACCELERATOR, panicStop)
}

function unregisterPanicKey(): void {
  if (globalShortcut.isRegistered(COMPUTER_USE_PANIC_KEY_ACCELERATOR)) {
    globalShortcut.unregister(COMPUTER_USE_PANIC_KEY_ACCELERATOR)
  }
}

/**
 * Familia A, Tarea 1 -- gate de sesion. `active=true` arma el panic key
 * GLOBAL (si es el primer panel armado) -- el panic key queda vivo
 * mientras CUALQUIER panel tenga control activado, no solo mientras una
 * accion esta en curso (a diferencia del overlay visual, que si es
 * "solo mientras se usa de verdad" -- ver beginComputerUseAction/
 * endComputerUseAction). `active=false` desarma este panel puntual; el
 * panic key se desregistra recien cuando NINGUN panel queda armado.
 */
export function setComputerUseActive(chatId: string, active: boolean): void {
  const session = getSession(chatId)
  session.computerUseActive = active
  // Mismo patron real que applySandboxOverride() (mas abajo en este
  // archivo) -- CliAgentRuntime.updateComputerUseActive() muta el config
  // ya guardado, sin reconectar (cada turno CLI spawnea un proceso nuevo,
  // el proximo turno ya ve el env AMATISTA_COMPUTER_USE_ACTIVE correcto).
  // ApiAgentRuntime no necesita un equivalente: el toolExecutor
  // (ipc-agent.ts) ya lee `session.computerUseActive` fresco en cada
  // llamada via ExecuteContext.computerUseActive, sin ningun config propio
  // que mutar.
  session.cliRuntime?.updateComputerUseActive(active)
  sendToChatWindow(chatId, 'agent:computerUse', { active })

  if (active) {
    const wasEmpty = armedChats.size === 0
    armedChats.add(chatId)
    if (wasEmpty) registerPanicKey()
  } else {
    armedChats.delete(chatId)
    inFlightChats.delete(chatId)
    if (armedChats.size === 0) {
      unregisterPanicKey()
      if (inFlightChats.size === 0) hideOverlay()
    }
  }
}

/** Familia A, Tarea 3 -- llamado por cada handler real (tool nativa en
 *  tool-registry.ts, o handler del pipe MCP en mcp-approval-pipe.ts) justo
 *  ANTES de ejecutar la accion real (despues de que la Capa 2 ya aprobo).
 *  Muestra el overlay si es la PRIMERA accion en curso de cualquier panel
 *  -- si ya habia otra en curso (de este panel u otro), no hace nada
 *  extra, el overlay ya esta visible. */
export function beginComputerUseAction(chatId: string): void {
  inFlightChats.add(chatId)
  showOverlay()
}

/** Contraparte de beginComputerUseAction() -- SIEMPRE llamar en un
 *  finally, sin importar si la accion tuvo exito/fallo/fue interrumpida
 *  por el panic key. Oculta el overlay recien cuando NINGUN panel tiene
 *  una accion en curso. */
export function endComputerUseAction(chatId: string): void {
  inFlightChats.delete(chatId)
  if (inFlightChats.size === 0) hideOverlay()
}

/**
 * Familia A, Tarea 4 -- el handler real del panic key global. Filosofia
 * "boton de panico" real: mas vale frenar de mas que de menos -- cancela
 * el TURNO COMPLETO (no solo la accion de computer use puntual) de TODO
 * panel armado o con una accion en curso, vía cancelSessionTurn() (mismo
 * mecanismo real que ya usa el boton "Detener" -- dispara turnAbortSignal,
 * que las 4 tools de computer use chequean entre micro-pasos, ver
 * computer-use-actions.ts) y apaga computerUseActive de inmediato para
 * cada uno. `armedPanels`/`inFlightPanels` se copian a un array ANTES de
 * iterar -- cancelSessionTurn()/setComputerUseActive() mutan esos mismos
 * Sets por dentro, iterar el Set original mientras se muta es un bug real
 * conocido de JS (comportamiento indefinido de cuales entradas se visitan).
 */
export function panicStop(): void {
  const chats = new Set([...armedChats, ...inFlightChats])
  for (const chatId of chats) {
    cancelSessionTurn(chatId)
    setComputerUseActive(chatId, false)
  }
  // Defensivo: si algun handler no llego a su finally (crash real a mitad
  // de ejecucion), esto garantiza que el overlay no quede pegado visible
  // para siempre.
  inFlightChats.clear()
  hideOverlay()
}

/** Decision 12: lo que hizo un panico remoto (ids de chat). */
export interface RemotePanicResult {
  /** Turnos (y procedimientos) que se detuvieron. */
  cancelled: string[]
  /** De esos, los de Codex: detenerlos corta su proceso y hay que reconectar en la PC (R6). */
  destructive: string[]
  disarmedDesktop: string[]
  disarmedBrowser: string[]
}

/**
 * Decision 12 del plan (contrato E5 §5.4, 2026-11-23): "panico remoto", desde un telefono con control. Hace lo de la
 * tecla de panico y mas, porque el telefono no ve que esta pasando en la pantalla:
 *  - detiene TODO turno en curso, de cualquier chat, armado o no (tambien un procedimiento que inicio un telefono),
 *    con el mismo mecanismo que Detener; sus aprobaciones pendientes quedan rechazadas;
 *  - desarma el control de escritorio y el navegador en todos los chats, y oculta el overlay.
 * Va en la direccion segura: nunca arma, aprueba ni inicia nada. Volver a armar es local, como siempre.
 */
export function remotePanic(): RemotePanicResult {
  const cancelled: string[] = []
  const destructive: string[] = []
  // Copias antes de iterar: cancelSessionTurn()/setComputerUseActive() mutan el registro y los Sets por dentro.
  for (const [chatId, session] of [...sessionRegistry.entries()]) {
    if (!session.turnInFlight) continue
    const codex = session.activeRuntime === 'codex'
    if (cancelSessionTurn(chatId)) {
      cancelled.push(chatId)
      if (codex) destructive.push(chatId)
    }
  }
  const desktop = new Set([...armedChats, ...inFlightChats])
  for (const [chatId, session] of sessionRegistry.entries()) if (session.computerUseActive) desktop.add(chatId)
  for (const chatId of desktop) setComputerUseActive(chatId, false)
  const browser = [...sessionRegistry.entries()].filter(([, session]) => session.browserControlActive).map(([chatId]) => chatId)
  for (const chatId of browser) setBrowserControlActive(chatId, false)
  inFlightChats.clear()
  hideOverlay()
  return { cancelled, destructive, disarmedDesktop: [...desktop], disarmedBrowser: browser }
}

/**
 * Navegador embebido, Tarea 3/4 -- gate de sesion + ciclo de vida real de
 * la `WebContentsView`. MUCHO mas simple que setComputerUseActive() de
 * arriba (sin armedPanels/panicKey/overlay -- esta feature no necesita
 * tecla de panico a nivel de SO, confirmado en la investigacion: cerrar
 * el panel o simplemente no aprobar el proximo hardConfirm ya alcanza
 * para frenarla, no hay "control tomado" que sobreviva entre llamadas).
 * `active=true` crea la vista real (si `getMainWindow()` esta disponible);
 * `active=false` la destruye -- nunca queda una `WebContentsView` viva sin
 * que `browserControlActive` sea `true` para esa sesion.
 */
export function setBrowserControlActive(chatId: string, active: boolean): void {
  const session = getSession(chatId)
  session.browserControlActive = active
  // Mismo patron real que setComputerUseActive() -- CliAgentRuntime.
  // updateBrowserControlActive() muta el config ya guardado sin reconectar
  // (cada turno CLI spawnea un proceso nuevo, el proximo turno ya ve el
  // env AMATISTA_BROWSER_CONTROL_ACTIVE correcto).
  session.cliRuntime?.updateBrowserControlActive(active)
  sendToChatWindow(chatId, 'agent:browserControl', { active })

  const win = getMainWindow()
  // F0: embedded-browser.ts sigue indexando por panelId real (geometria de
  // pantalla, propiedad del panel -- no del chat). Se resuelve aca desde
  // session.visiblePanelId -- si no hay panel mostrando este chat ahora
  // mismo, no hay ninguna vista real que crear/destruir (Familia A nunca
  // se activa en segundo plano; detachPanelFromChat() ya llama aca con
  // active:false ANTES de limpiar visiblePanelId, asi que el panelId de
  // destruccion siempre resuelve al mismo que la creo).
  const panelId = session.visiblePanelId
  if (!win || !panelId) return
  if (active) ensureBrowserView(win, panelId)
  else destroyBrowserView(win, panelId)
}

export function setSessionToolTrust(chatId: string, active: boolean): void {
  const session = getSession(chatId)
  session.toolTrustSession = active
  sendToChatWindow(chatId, 'agent:toolTrust', { active })
}

/**
 * "Modo plan" (docs/_arch/verify_plan_mode_design.md, Tarea 2): mutacion
 * real EN CALIENTE del sandbox de la sesion -- `session.sandbox` es la
 * fuente de verdad viva que el toolExecutor (ipc-agent.ts) y
 * ApiAgentRuntime.config/CliAgentRuntime.config (via updateSandbox(), ver
 * esos archivos) leen. Confirmado real que ninguno de los 2 runtimes tiene
 * un efecto secundario real en su propio configure()/updateSandbox() --
 * mutar esto nunca reabre ninguna conexion. Codex queda deliberadamente
 * afuera (updateSandbox() no existe ahi) -- ver enablePlanMode() mas
 * abajo, que ya rechaza reforzada para ese runtime antes de llegar aca.
 */
function applySandboxOverride(session: SessionRuntimeState, sandbox: SandboxMode): void {
  session.sandbox = sandbox
  session.apiRuntime?.updateSandbox(sandbox)
  session.cliRuntime?.updateSandbox(sandbox)
}

/**
 * Activa el modo plan para esta sesion -- requiere una conexion real ya
 * establecida (mismo criterio fail-closed de toda esta sesion: mejor
 * rechazar con un error claro que activar algo que connectSessionForWindow()
 * va a pisar en el proximo connect/reconnect real, ya que disconnectSession()
 * SIEMPRE se llama al inicio de una conexion nueva y resetea este estado --
 * ver mas abajo). `enforced` fuerza sandbox real a 'read-only' -- rechazado
 * de plano si el runtime activo es Codex (docs/_arch/verify_plan_mode_design.md,
 * Tarea 2: ahi sandbox es un parametro de thread/start, no de cada turno,
 * cambiarlo de verdad exigiria un thread nuevo -- costo real distinto,
 * fuera de alcance de esta pieza).
 */
export function enablePlanMode(chatId: string, enforced: boolean): { ok: true } | { ok: false; error: string } {
  const session = getSession(chatId)
  if (!session.activeRuntime) {
    return { ok: false, error: 'Conecta el agente antes de activar el modo plan.' }
  }
  if (enforced && session.activeRuntime === 'codex') {
    return { ok: false, error: 'El modo plan reforzado no esta disponible con Codex -- su sandbox se fija al conectar (thread/start), cambiarlo requeriria una reconexion real.' }
  }
  session.planModeActive = true
  session.planModeEnforced = enforced
  session.apiRuntime?.updatePlanModeActive(true)
  if (enforced) {
    session.priorSandbox = session.sandbox
    applySandboxOverride(session, 'read-only')
  }
  sendToChatWindow(chatId, 'agent:planMode', { active: true, enforced })
  return { ok: true }
}

/**
 * Desactiva el modo plan -- llamado por la tool exit_plan_mode real (tras
 * ctx.confirm() aprobado, tool-registry.ts) o por el boton manual de
 * salida en la UI (mismo espiritu que disableToolTrust() -- el humano no
 * depende de que el modelo llame la tool). Si la variante era reforzada,
 * revierte el sandbox real al que la sesion tenia ANTES (session.priorSandbox,
 * nunca asumido 'workspace-write').
 */
export function disablePlanMode(chatId: string): void {
  const session = sessionRegistry.get(chatId)
  if (!session || !session.planModeActive) return
  if (session.planModeEnforced && session.priorSandbox) {
    applySandboxOverride(session, session.priorSandbox)
  }
  session.planModeActive = false
  session.planModeEnforced = false
  session.priorSandbox = null
  session.apiRuntime?.updatePlanModeActive(false)
  sendToChatWindow(chatId, 'agent:planMode', { active: false, enforced: false })
}

/**
 * Tools de sistema Windows (docs/_arch/verify_windows_control_design.md,
 * Familia B): factor comun real entre requestSessionToolApproval() (abajo)
 * y requestHardToolApproval() (guardias monotonas: close_app/lock_screen/
 * power) -- mismo mapa `pendingToolApprovals`/evento `agent:toolApproval`/
 * dialogo real de la UI para las 2, la UNICA diferencia real es si
 * `toolTrustSession` puede saltear el dialogo entero. `allowTrust` viaja en
 * el payload para que la UI decida si mostrar el checkbox de "confiar" --
 * ocultarlo en el dialogo (no solo ignorar el resultado aca) es lo que
 * garantiza que una guardia monotona nunca pueda auto-aprobarse a si misma
 * en una llamada FUTURA por culpa de un checkbox tildado en la MISMA
 * llamada (ver App.tsx, visibleToolApproval.allowTrust).
 */
function requestToolApproval(chatId: string, title: string, detail: string, kind: ToolApprovalKind, remoteRequested: RemoteApprovalPolicy = 'reject-only'): Promise<boolean> {
  return enqueueToolApproval(chatId, title, detail, kind, remoteRequested).then(decision => decision.approved)
}

function enqueueToolApproval(
  chatId: string,
  title: string,
  detail: string,
  kind: ToolApprovalKind,
  remoteRequested: RemoteApprovalPolicy = 'reject-only',
  plan?: PlanApprovalView
): Promise<{ approved: boolean; planTargets: Record<string, PlanTarget> | null }> {
  const session = getSession(chatId)
  const allowTrust = kind === 'session'
  // E5.5: una dura nunca se aprueba desde el telefono, aunque el que pide diga otra cosa. E5.6 (decision 3 del contrato
  // E5, tomada por el usuario el 2026-11-23): una de receta, solo si la marca quien la pide -- la corrida de un
  // procedimiento remoto cuyo plan solo edita archivos del workspace (tool-registry.ts, executeRecipeRun). E3.2: un
  // plan de parallel_ask, tal como se muestra (repartir trabajo ya estaba en la lista blanca de E5.5).
  const remote: RemoteApprovalPolicy = (kind === 'session' || kind === 'recipe-run' || kind === 'plan') && remoteRequested === 'approve' ? 'approve' : 'reject-only'
  if (allowTrust && session.toolTrustSession) {
    // E2.4: aprobada sola por la confianza de sesion -- queda registrado que no la decidio el humano en ese momento.
    recordApprovalDecided(chatId, { approvalId: randomUUID(), kind, title, decision: 'aprobada', origin: 'confianza', waitedMs: 0 })
    return Promise.resolve({ approved: true, planTargets: null })
  }

  return new Promise(resolve => {
    const id = randomUUID()
    session.pendingToolApprovals.set(id, {
      resolve: (approved, planTargets) => resolve({ approved, planTargets: planTargets ?? null }),
      kind,
      allowTrust,
      remote,
      title,
      detail,
      requestedAt: new Date().toISOString(),
      ...(plan ? { plan } : {})
    })
    recordApprovalRequested(chatId, id, title, kind) // E1.6: diario de la ejecucion
    sendToChatWindow(chatId, 'agent:toolApproval', { id, title, detail, allowTrust, kind, ...(plan ? { plan } : {}) })
  })
}

/** E3.2 (docs/_arch/evolucion/CONTRACT_E3_PARALELISMO_AISLADO.md §3.1): la aprobacion de un plan de parallel_ask. Nunca
 *  la cubre "confiar" (el contrato E3 deja fuera la orquestacion sin aprobacion humana); el telefono la puede aprobar
 *  tal como se muestra. Devuelve el modelo que el humano eligio para cada nodo (null: los que se mostraron). */
export function requestPlanApproval(
  chatId: string,
  title: string,
  detail: string,
  plan: PlanApprovalView
): Promise<{ approved: boolean; planTargets: Record<string, PlanTarget> | null }> {
  return enqueueToolApproval(chatId, title, detail, 'plan', 'approve', plan)
}

/** E5.0: respuesta a una aprobacion pendiente. La confianza de sesion se activa SOLO si la aprobacion era de tipo
 *  'session' (allowTrust); un `trust` en cualquier otra (dura, de receta) se ignora en main, venga de donde venga --
 *  antes solo lo impedia el renderer escondiendo el checkbox. Devuelve null si el id ya no esta pendiente. */
export function resolveToolApproval(
  chatId: string,
  id: string,
  approved: boolean,
  trustRequested: boolean,
  /** E2.4: quien decidio (la PC hoy; el telefono en la etapa 5). */
  origin: ApprovalOrigin = 'pc',
  /** E3.2: el modelo elegido para cada nodo, solo en una de tipo 'plan' (en cualquier otra se ignora). */
  planTargets?: Record<string, PlanTarget>
): { kind: ToolApprovalKind; trustIgnored: boolean } | null {
  const session = getSession(chatId)
  const pending = session.pendingToolApprovals.get(id)
  if (!pending) return null
  session.pendingToolApprovals.delete(id)
  const wantsTrust = approved && trustRequested
  if (wantsTrust && pending.allowTrust) setSessionToolTrust(chatId, true)
  pending.resolve(approved, approved && pending.kind === 'plan' ? planTargets : undefined)
  noteResolvedApproval(chatId, id, approved ? 'aprobada' : 'rechazada', origin)
  // E5.5: la PC cierra el dialogo si la resolvio el telefono (y el telefono vuelve a pedir la lista).
  sendToChatWindow(chatId, 'agent:toolApprovalResolved', { id, approved, origin })
  // E2.4 (contrato E2 §4.2): la decision con su tipo y su origen.
  recordApprovalDecided(chatId, {
    approvalId: id,
    kind: pending.kind,
    title: pending.title,
    decision: approved ? 'aprobada' : 'rechazada',
    origin,
    trust: wantsTrust ? (pending.allowTrust ? 'activada' : 'ignorada') : undefined,
    waitedMs: waitedSince(pending.requestedAt)
  })
  return { kind: pending.kind, trustIgnored: wantsTrust && !pending.allowTrust }
}

/** Resuelve como rechazadas todas las aprobaciones pendientes de la sesion (cancelacion/desconexion). */
function rejectAllPendingApprovals(session: SessionRuntimeState, chatId: string, reason: string): void {
  for (const [id, pending] of session.pendingToolApprovals) {
    pending.resolve(false)
    // E2.4: anulada (nadie la decidio): el turno se cancelo o la sesion se desconecto.
    recordApprovalDecided(chatId, { approvalId: id, kind: pending.kind, title: pending.title, decision: 'cancelada', origin: 'sistema', reason, waitedMs: waitedSince(pending.requestedAt) })
    noteResolvedApproval(chatId, id, 'cancelada', 'sistema')
    // E3.1: el dialogo se cierra donde se este mostrando (el chat, y el de origen si es una sub-tarea).
    sendToChatWindow(chatId, 'agent:toolApprovalResolved', { id, approved: false, origin: 'sistema' })
  }
  session.pendingToolApprovals.clear()
}

// ---- E5.5: lo ya resuelto, por un rato (un pedido repetido del telefono recibe lo que paso, no un "no existe") ----
export interface ResolvedApproval { chatId: string; decision: ApprovalDecision; origin: ResolvedOrigin; at: number }
const RESOLVED_TTL_MS = 30 * 60_000
const RESOLVED_MAX = 500
const resolvedApprovals = new Map<string, ResolvedApproval>()
function noteResolvedApproval(chatId: string, id: string, decision: ApprovalDecision, origin: ResolvedOrigin): void {
  resolvedApprovals.delete(`${chatId}|${id}`)
  resolvedApprovals.set(`${chatId}|${id}`, { chatId, decision, origin, at: Date.now() })
  while (resolvedApprovals.size > RESOLVED_MAX) resolvedApprovals.delete(resolvedApprovals.keys().next().value as string)
}
export function findResolvedApproval(chatId: string, id: string, now = Date.now()): ResolvedApproval | null {
  const found = resolvedApprovals.get(`${chatId}|${id}`)
  return found && now - found.at <= RESOLVED_TTL_MS ? found : null
}

/** E5.5: responde un pedido de Codex (la PC con su dialogo, el telefono con su ruta) y deja constancia. false si ese
 *  pedido ya no esta pendiente o Codex no esta conectado. */
export function answerServerRequest(chatId: string, requestId: string, result: unknown, origin: ResolvedOrigin): boolean {
  const session = sessionRegistry.get(chatId)
  const pending = session?.pendingServerRequests.get(requestId)
  if (!session?.codexClient || !pending) return false
  session.codexClient.respondToServerRequest(pending.requestId, result)
  const decided = codexApprovalDecision(result)
  // E2.4 (contrato E2 §4.2): la respuesta del humano a un pedido de Codex, con su tipo y origen.
  recordApprovalDecided(chatId, {
    approvalId: requestId,
    kind: 'codex-server-request',
    title: pending.method,
    ...decided,
    origin,
    waitedMs: waitedSince(pending.requestedAt)
  })
  session.pendingServerRequests.delete(requestId) // E1.5
  noteResolvedApproval(chatId, requestId, decided.decision, origin)
  sendToChatWindow(chatId, 'agent:serverRequestResolved', { requestId, origin })
  return true
}

/** E2.4: anula los pedidos de Codex sin responder (fin del turno o desconexion) y deja constancia en el registro. */
export function cancelPendingServerRequests(chatId: string, reason: string): void {
  const session = sessionRegistry.get(chatId)
  if (!session) return
  for (const [id, pending] of session.pendingServerRequests) {
    recordApprovalDecided(chatId, { approvalId: id, kind: 'codex-server-request', title: pending.method, decision: 'cancelada', origin: 'sistema', reason, waitedMs: waitedSince(pending.requestedAt) })
  }
  session.pendingServerRequests.clear()
}

/** E1.6: chats con un turno corriendo ahora. */
export function chatsWithTurnInFlight(): string[] {
  return [...sessionRegistry.entries()].filter(([, session]) => session.turnInFlight).map(([chatId]) => chatId)
}

/**
 * E1.6: cancela el turno en curso de `chatId` y ESPERA a que termine del todo (texto parcial guardado, ejecucion
 * cerrada como `cancelado`), como mucho `timeoutMs`. true si termino (o no habia turno); false si sigue corriendo
 * al vencer el tiempo. La usan el cierre de la app (app-shutdown.ts) y editar/regenerar (ipc-chats.ts).
 */
export async function cancelTurnAndWait(chatId: string, timeoutMs: number): Promise<boolean> {
  const session = sessionRegistry.get(chatId)
  if (!session?.turnInFlight) return true
  const settled = session.turnSettled
  cancelSessionTurn(chatId)
  if (!settled) return !session.turnInFlight
  let timer: ReturnType<typeof setTimeout> | null = null
  const timedOut = new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), timeoutMs) })
  const finished = await Promise.race([settled.then(() => true as const), timedOut])
  if (timer) clearTimeout(timer)
  return finished
}

export function requestSessionToolApproval(chatId: string, title: string, detail: string, options?: ApprovalRequestOptions): Promise<boolean> {
  return requestToolApproval(chatId, title, detail, 'session', options?.remote === 'approve' ? 'approve' : 'reject-only')
}

/**
 * Herramientas compuestas (docs/_experiments/composed-tools/CONTRACT.md): la aprobacion UNICA de una corrida de
 * receta. Dos decisiones deliberadas:
 *  - SIN checkbox de "confiar en este agente" (allowTrust:false): ese checkbox, tildado, activa toolTrustSession
 *    para la sesion ENTERA (ipc-agent.ts, agent:toolApproval:respond) -- aprobar UNA corrida nunca puede
 *    convertirse, sin querer, en aprobar todo lo que venga.
 *  - SI respeta una confianza de sesion que el usuario YA activo antes por su cuenta: las N llamadas sueltas se
 *    habrian auto-aprobado igual (requestToolApproval, mas arriba), y la corrida nunca pregunta mas que la suma
 *    de sus pasos.
 */
export function requestRecipeRunApproval(chatId: string, title: string, detail: string, options?: ApprovalRequestOptions): Promise<boolean> {
  if (getSession(chatId).toolTrustSession) return Promise.resolve(true)
  return requestToolApproval(chatId, title, detail, 'recipe-run', options?.remote)
}

/**
 * Guardia monotona real (docs/_arch/verify_windows_control_design.md, S3):
 * SOLO para close_app/lock_screen/power (tool-registry.ts) -- a diferencia
 * de requestSessionToolApproval(), esta variante NUNCA consulta
 * `session.toolTrustSession` (ni antes de preguntar -- `allowTrust:false`
 * arriba -- ni el dialogo real le ofrece al usuario la opcion de activarlo
 * para esta llamada), asi que ninguna combinacion de sandbox
 * (`danger-full-access` incluido, que resolveApproval() SI auto-aprobaria)
 * ni de confianza de sesion YA activa (de una aprobacion previa de
 * cualquier OTRA tool) puede saltear el dialogo real. El usuario decide
 * caso por caso, siempre -- exactamente lo que "sin importar el sandbox"
 * exige para una accion irreversible o destructiva real.
 */
export function requestHardToolApproval(chatId: string, title: string, detail: string): Promise<boolean> {
  return requestToolApproval(chatId, title, detail, 'hard')
}

/** Reemplaza al disconnectAgent() singular de antes de Fase 22b -- hace
 *  exactamente lo mismo (abort del turno en vuelo, remover listeners,
 *  parar cada runtime/manager, resolver aprobaciones pendientes como
 *  rechazadas, apagar tool-trust) pero acotado a UNA sola entrada del
 *  registro, no a la app entera. */
export function disconnectSession(chatId: string): void {
  const session = sessionRegistry.get(chatId)
  if (!session || session.isDisconnecting) return
  session.isDisconnecting = true

  try {
    session.currentTurnAbort?.abort()
    // PIEZA 5 del fix del Hallazgo 1: desbloquear cualquier turno CLI/Codex en
    // vuelo ANTES de matar sus procesos abajo -- sin esto, un turno Codex en
    // vuelo al desconectar dejaria su waitForCompletion colgado hasta el
    // timeout de 120s (removeAllListeners() saca el listener pero no llama
    // finishTurn(); el hook si lo llama). No-op si no hay turno en vuelo.
    session.cancelCurrentTurn?.()
    // docs/_arch/verify_origin_signal_design.md: 2do (y ultimo) lugar real
    // que cancela un turno en vuelo, aparte de cancelSessionTurn() -- esta
    // logica es propia, no pasa por cancelSessionTurn(), asi que la señal
    // uniforme necesita su propio disparo aca tambien.
    session.turnAbortSignal?.abort()
    session.codexClient?.removeAllListeners()
    session.cliRuntime?.removeAllListeners()
    session.apiRuntime?.removeAllListeners()
    session.codexClient?.stop()
    session.cliRuntime?.stop()
    session.apiRuntime?.stop()
    session.pwaRuntime?.stop()
    session.mcpManager?.stopAll()
    session.lspManager?.stopAll()
    session.terminalManager?.stop()
    // Fix real de TOCTOU (docs/_arch/verify_toctou_fix_design.md): limpia
    // SOLO los hashes por-sesion de ESTE panelId (toolRegistry es un
    // singleton compartido por TODAS las conexiones reales) -- evita que
    // el mapa crezca sin limite a traves de reconexiones en una sesion de
    // app muy larga. Nunca lanza (Map.delete() no puede fallar), mismo
    // try/catch de arriba igual la cubre por si acaso.
    toolRegistry.clearSessionFileHashes(chatId)
  } catch {
    // Procesos hijos pueden haber terminado ya.
  } finally {
    session.codexClient = null
    session.cliRuntime = null
    session.apiRuntime = null
    session.pwaRuntime = null
    session.mcpManager = null
    session.lspManager = null
    session.terminalManager = null
    session.provider = null
    session.model = null
    session.activeThreadId = null
    session.activeChatId = null
    session.activeRuntime = null
    session.activeContextSeeded = false
    session.isDisconnecting = false
    session.currentTurnAbort = null
    // PIEZA 1/5 del fix del Hallazgo 1: la sesion queda libre y sin hook
    // colgado tras desconectar (una reconexion arranca limpia).
    session.turnInFlight = false
    session.cancelCurrentTurn = null
    session.turnAbortSignal = null
    rejectAllPendingApprovals(session, chatId, 'desconexion')
    cancelPendingServerRequests(chatId, 'desconexion')
    // E3.1: despues de rechazar sus pendientes (el aviso de "resuelta" todavia llega al origen): desconectada, una
    // sub-tarea vuelve a ser un chat comun (si el usuario la reconecta, es una sesion suya).
    session.subtaskOf = null
    if (session.toolTrustSession) setSessionToolTrust(chatId, false)
    // Fix estructural (docs/_arch/verify_session_flags_survive_disconnect_design.md,
    // ya aprobado): computerUseActive/browserControlActive DEJAN de
    // resetearse aca a proposito -- 3 disparadores reales ya confirmados
    // (primer mensaje de un panel nuevo, cambio de sandbox mid-sesion,
    // codex:logout) mas otros 3 incidentales encontrados en la investigacion
    // (cambiar proveedor/modelo, cambiar de chat activo en el panel,
    // projects:removeRoot/workspace:open) apagaban estos 2 flags SIN que el
    // usuario haya decidido apagar Familia A/navegador embebido -- son
    // efectos colaterales de reconexiones incidentales, no una decision
    // real. Los 3 puntos DELIBERADOS reales (checkbox "Control de
    // escritorio"/"Navegador" desmarcados a mano, panic key -- panicStop()
    // mas abajo) YA apagan estos 2 campos de forma DIRECTA, sin pasar por
    // disconnectSession() -- confirmado en la investigacion, sin cambios
    // ahi. El unico camino real y deliberado que SI necesita apagarlos
    // segia perdiendolo con este cambio es un cierre de panel genuino
    // (panelClosing:true) -- resuelto con un reset EXPLICITO en ese punto
    // (ver ipc-agent.ts, handler 'agent:disconnect'), no aca, porque
    // disconnectSession() ya no es el lugar donde vive esta decision.
    // "Modo plan" (docs/_arch/verify_plan_mode_design.md): reset directo de
    // los campos (NO via disablePlanMode(), que llamaria updateSandbox()
    // sobre runtimes que esta misma funcion ya puso en null arriba) --
    // solo importa que una conexion NUEVA arranque siempre limpia, sin
    // heredar el modo plan de la conexion anterior. Emite el evento solo si
    // estaba activo, mismo criterio que toolTrustSession arriba.
    if (session.planModeActive) sendToChatWindow(chatId, 'agent:planMode', { active: false, enforced: false })
    session.planModeActive = false
    session.planModeEnforced = false
    session.priorSandbox = null
    // F0: un disconnect real (a diferencia de un detach de panel) tira
    // cualquier evento bufferizado que hubiera quedado sin reproducir --
    // la sesion arranca de cero en la proxima conexion real, no tiene
    // sentido reproducirle a un panel nuevo eventos de una conexion vieja
    // ya muerta. visiblePanelId se resetea aparte (no aca): si esta
    // funcion la llamo un trigger que NO es un cierre de panel (cambio de
    // proveedor/modelo/sandbox, workspace:open, projects:removeRoot), el
    // panel sigue mostrando este chatId y va a reconectar enseguida --
    // pisarle visiblePanelId a null aca lo dejaria sin sesion visible
    // hasta su proximo attach real.
    session.eventLog = []
  }
}

/** Generaliza mecanicamente lo que antes hacia disconnectAgent() para TODA
 *  la app (habia una sola sesion, asi que "toda la app" y "la unica
 *  sesion" eran lo mismo) a los casos que siguen siendo genuinamente
 *  globales hoy: cerrar la ultima ventana (index.ts), logout de cuenta
 *  Codex (ipc-cli.ts) y reset de estado local (ipc-settings.ts). NO es
 *  clasificacion nueva de "que deberia verse afectado" -- eso es Fase 22c
 *  (ver PENDING.md) -- es la MISMA condicion de siempre ("matar todo"),
 *  generalizada de 1 sesion a N. Callers que ademas necesitan limpiar
 *  `activeWorkspace` de cada sesion (proyecto/root removido, reset total)
 *  iteran `sessionRegistry` ellos mismos -- ver ipc-projects-workspace.ts
 *  e ipc-settings.ts, mismo patron que ya usaban antes de esta fase
 *  (disconnectAgent() + setActiveWorkspace(null) como 2 pasos separados). */
export function disconnectAllSessions(): void {
  for (const panelId of sessionRegistry.keys()) disconnectSession(panelId)
}

export function resolvedWorkspace(workspace: string | null): string {
  if (!workspace) throw new Error('No existe workspace activo.')
  return realpathSync(workspace)
}

export function defaultChatWorkspace(): string {
  const workspace = path.join(getAppDataSubdir('workspaces'), 'general-chat-workspace')
  mkdirSync(workspace, { recursive: true })
  return realpathSync(workspace)
}

export function assertInsideWorkspace(workspace: string | null, candidate: string): string {
  const resolved = resolvedWorkspace(workspace)
  const target = realpathSync(candidate)
  if (!isWithinFolder(resolved, target)) throw new Error('Acceso fuera del workspace rechazado.')
  return target
}

/** Pertenencia real de carpeta -- NO comparacion de string tipo startsWith
 *  (ese chequeo hacia que "D:\Proyecto" coincidiera por error con
 *  "D:\ProyectoExtra", una carpeta hermana distinta que solo comparte el
 *  prefijo -- ver PENDING.md, entrada de la 3ra revision externa, y
 *  verificado real: startsWith tambien fallaba al reves, un falso
 *  negativo, si `candidate` llegaba con un casing distinto al de `parent`
 *  para la MISMA carpeta real). path.relative() ya resuelve el caso borde
 *  de que `parent` termine o no en separador, y en Windows (path.win32,
 *  el que corre en runtime aca) ya compara case-insensitive -- confirmado
 *  real, `path.win32.relative('C:\\Proyecto','c:\\proyecto')` da `''`, y
 *  `path.win32.relative('C:\\Proyecto','C:\\ProyectoExtra')` da
 *  `'..\\ProyectoExtra'` (afuera). No hace falta normalizar a lowercase a
 *  mano. A diferencia de assertInsideWorkspace() (arriba), esta variante
 *  NO llama realpathSync -- pensada para pares que el CALLER ya
 *  canonicaliza una sola vez al guardarlos (root.path en
 *  projects:addRoot, activeWorkspace en workspace:open); forzar un
 *  realpathSync aca ademas rompería el caso legitimo de una carpeta ya
 *  borrada del disco (el usuario borra la carpeta real y despues quiere
 *  sacar de la lista el projectRoot huerfano -- eso no deberia tirar
 *  ENOENT). */
export function isWithinFolder(parent: string, candidate: string): boolean {
  const relative = path.relative(parent, candidate)
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

/** wireCodex/wireCli/wireApi: capturan `panelId` en el closure de conexion
 *  (leido del payload en agent:connect, ya no resuelto via event.sender) y
 *  lo usan para dirigir cada evento a ese panel puntual. Ninguna de las 3
 *  lee ninguna global directamente (confirmado en la investigacion previa)
 *  -- el cambio de `windowId: number` a `panelId: string` es aditivo puro
 *  a nivel de tipo, no rompe nada de su logica interna. */
export function wireCodex(panelId: string, client: CodexClient): void {
  client.on('raw', message => sendSessionEvent(panelId, { kind: 'raw', message }))
  client.on('notification', message => sendSessionEvent(panelId, { kind: 'notification', ...message }))
  client.on('serverRequest', message => {
    // E1.5: el pedido queda registrado hasta que se responde (agent:reply) o termina el turno.
    const record = message as { id?: string | number; method?: string; params?: unknown }
    if (record.id !== undefined) {
      const method = typeof record.method === 'string' ? record.method : 'server/request'
      getSession(panelId).pendingServerRequests.set(String(record.id), {
        requestId: record.id,
        method,
        params: asRecord(record.params),
        requestedAt: new Date().toISOString()
      })
      recordApprovalRequested(panelId, String(record.id), method, 'codex-server-request') // E2.4
    }
    sendSessionEvent(panelId, { kind: 'serverRequest', ...message })
  })
  client.on('log', message => sendSessionEvent(panelId, { kind: 'log', ...message }))
  client.on('exit', message => sendSessionEvent(panelId, { kind: 'exit', ...message }))
}

export function wireCli(panelId: string, runtime: CliAgentRuntime): void {
  runtime.on('log', message => sendSessionEvent(panelId, { kind: 'log', ...message }))
}

export function wireApi(panelId: string, runtime: ApiAgentRuntime): void {
  runtime.on('log', message => sendSessionEvent(panelId, { kind: 'log', ...message }))
  runtime.on('toolStatus', message => sendSessionEvent(panelId, {
    kind: 'notification',
    method: 'item/toolCall/status',
    params: message
  }))
  runtime.on('usage', message => sendSessionEvent(panelId, {
    kind: 'notification',
    method: 'item/usage/update',
    params: message
  }))
}

export function buildRuntimeContext(payload: {
  workspace: string | null
  text: string
  history?: ConversationMessage[]
  attachments?: ChatAttachment[]
  /** chatId cuyo resumen persistido (Fase 3, chat-store.ts) se inyecta como
   *  compactSummary — ya no lo calcula ni lo manda el renderer (ver
   *  docs/_arch/CONTRACT.md → "Contrato de memoria/contexto" v2). Sin
   *  chatId (turno sin chat asociado) simplemente no hay resumen. */
  chatId?: string | null
  provider: ProviderProfile
  model: ModelProfile
  /** "Modo plan" (docs/_arch/verify_plan_mode_design.md): estado REAL de la
   *  sesion en el momento de este turno (runTurnForWindow() lo lee de
   *  session.planModeActive/planModeEnforced) -- no se calcula aca, solo se
   *  reenvia al envelope para que formatContextEnvelope()/memoryBlockText()
   *  decidan si inyectan el bloque de guia. */
  planModeActive?: boolean
  planModeEnforced?: boolean
}): RuntimeContextEnvelope {
  const workspace = resolvedWorkspace(payload.workspace)
  // Una sola lectura para summary + memoria estructurada (Fase 6) — mismo
  // registro de chat_sessions, no dos queries separadas.
  const summaryState = payload.chatId ? getChatSummaryState(payload.chatId) : null
  // Tool "todo_write" (docs/_arch/verify_todo_write_design.md): misma
  // condicion/criterio que summaryState de arriba -- sin chatId (turno sin
  // chat asociado) no hay lista que inyectar.
  const todos = payload.chatId ? getTodos(payload.chatId) : []
  // Presets simples (docs/_arch/verify_simple_presets_design.md): misma
  // condicion que summaryState/todos de arriba -- fijado UNA vez al crear
  // el chat, releido aca (barato, misma fila) pero NUNCA recalculado ni
  // reescrito en este flujo.
  // Q1: el chat de Q lleva su persona y los recuerdos relevantes para ESTE mensaje (recalculados en cada turno).
  // L5: el analista del laboratorio lleva la suya (fija: sin memoria).
  const personaText = isQChat(payload.chatId)
    ? qPersonaText(payload.text)
    : isLabChat(payload.chatId) ? LAB_PERSONA
      : payload.chatId ? getPersonaText(payload.chatId) : undefined
  // Sistema de skills (docs/_arch/verify_skills_design.md): catalogo nivel
  // 1, escaneado real por workspace (skill-manager.ts ya cachea con
  // invalidacion por firma real, barato llamarlo en cada turno). NO
  // depende de chatId -- a diferencia de todos/personaText, las skills son
  // del WORKSPACE, no de la conversacion puntual.
  const skills = listSkillsCatalog(workspace)
  // AGENTS.md (Fase 7): codex-subscription/codex-api comparten CodexClient,
  // que lee AGENTS.md nativo del cwd — confirmado empiricamente (Tarea 0:
  // `codex exec` con una instruccion distintiva en AGENTS.md la siguio sin
  // inyeccion manual). Inyectarselo tambien duplicaria la instruccion — el
  // resto de los runtimes (claude-cli, antigravity-cli y los 4 HTTP-API,
  // gemini-api incluido) NO lo leen solos, asi que a esos si les llega el
  // contenido crudo aca.
  const needsAgentsMdInjection = payload.model.runtime !== 'codex-subscription' && payload.model.runtime !== 'codex-api'
  const agentsMd = needsAgentsMdInjection ? getCachedAgentsMd(workspace)?.content : undefined
  return {
    workspace,
    providerName: payload.provider.name,
    modelName: payload.model.displayName || payload.model.model,
    compactSummary: summaryState?.summary,
    topics: summaryState?.topics,
    todos: todos.length > 0 ? todos : undefined,
    personaText,
    ...(isQChat(payload.chatId) ? { personaLabel: 'Quién sos y lo que recordás del usuario (Q, su asistente personal):' } : {}),
    ...(isLabChat(payload.chatId) ? { personaLabel: 'Quién sos y tus reglas (analista del laboratorio):' } : {}),
    skills: skills.length > 0 ? skills : undefined,
    planModeActive: payload.planModeActive,
    planModeEnforced: payload.planModeEnforced,
    agentsMd,
    history: normalizeHistory(payload.history),
    current: { role: 'user', text: payload.text },
    attachments: payload.attachments
  }
}
