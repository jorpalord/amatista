import { useCallback, useEffect, useMemo, useRef, useState, type ClipboardEvent, type CSSProperties, type Dispatch, type SetStateAction } from 'react'
import { createMascotPointerHandlers } from './mascot-pointer'
import { createPortal } from 'react-dom'
import type {
  AppSettings,
  ChatAttachSnapshot,
  AuthMode,
  ChatAttachment,
  CliStatus,
  ConversationMessage,
  CrossWindowMeta,
  ModelProfile,
  PlanApprovalView,
  PlanNodeRole,
  PlanTarget,
  Preset,
  ProjectEntry,
  ProjectRoot,
  ProviderProfile,
  ProviderType,
  RemoteAccessStatus,
  SandboxMode,
  ToolApprovalRequest
} from '../../shared/types'
import { CONTEXT_TOKEN_BUDGET } from '../../shared/context-budget'
import { DEEPSEEK_PWA_DEEPTHINK_EFFORT, DEEPSEEK_PWA_EFFORT_LEVELS, isApiCapableModel, isLikelyImageModel } from '../../shared/model-capabilities'
import { runtimeFor } from '../../shared/runtime-for'
import { SessionEventGate } from '../../shared/session-event-gate'
import { asRecord, asString, extractAssistantText, extractCodexError, extractText, formatToolDoneStep, formatToolRunningStatus, itemIsUserMessage, summarizeCodexItem, summarizeToolSteps } from '../../shared/agent-event-text'
import amatistaLogo from './assets/logoamatista.png'
import { TaskControl } from './TaskPanel'
import { useCubeView } from './CubeLayout'
import { MemoryFace, TasksFace } from './CubeFaces'
import { DictationStatus, MicButton, readAloud, readingSnapshot, SpeakButton, useAnyDictationActive, useDictation, useReader, useVoiceStatus, VoiceSettingsSection } from './Voice'
import { playWakeChime, useWakeWord, WakeIndicator } from './WakeWord'
import { WAKE_IDLE_END_MS } from '../../shared/voice-wake'
import { ConversationButton, ConversationStatus, useConversation, type Conversation, type VoiceTarget } from './VoiceConversation'
import { voiceTargetPanel, type VoiceNavigation } from '../../shared/voice-conversation'
import { findQModel, QDrawer, QMemoryView, qModelLabel, QModelPicker } from './QAssistant'
import { findLabModel, LabDrawer, LabModelPicker } from './Laboratory'
import { Q_CHAT_ID, Q_CHAT_TITLE, Q_PANEL_ID } from '../../shared/q-assistant'
import { isReservedChat, LAB_CHAT_ID, LAB_CHAT_TITLE, LAB_PANEL_ID } from '../../shared/lab-assistant'
import { insertDictation, isDictationShortcut } from '../../shared/voice'

/**
 * Mascota Q (decorativa) -- window.Mascot lo expone mascot.js, un script
 * global plano (no ES module) servido desde public/mascot/ e inyectado por
 * <script> real en runtime (ver el useEffect en App()), nunca importado
 * como modulo -- por eso la unica forma real de tipar este acceso es una
 * ampliacion de Window, no un import.
 */
declare global {
  interface Window {
    Mascot?: {
      setState(state: string): void
      setAnim(anim: string): void
      setModel(name?: string): void
    }
    /** mascot-drag.js, 4to script inyectado -- arrastre por Pointer Events
     *  escuchado sobre el propio contenedor (nunca document). `null` si el
     *  contenedor ya estaba inicializado (StrictMode/remount real, ver su
     *  propio guard `dataset.dragInit`). */
    initMascotDrag?: (container: HTMLElement) => (() => void) | null
    /** Q1: true mientras Q escucha, piensa, trabaja o habla (mascot-embed.js no pisa ese estado con animaciones al azar). */
    __mascotHold?: boolean
    /** mascot-cursor.js, 5to script inyectado -- Q en modo cursor mientras ejecuta una herramienta. `start` devuelve
     *  false si el sistema pide reducir el movimiento (no hay cursor); `finish` lo hace volver (tras un minimo de 1,2 s). */
    MascotCursor?: {
      start(): boolean
      finish(): boolean
      isActive(): boolean
    }
  }
}

/** Traduce el `ProviderType` real de Amatista al nombre de 4 que espera
 *  Mascot.setModel() ("claude"/"gpt"/"gemini"/"local") -- mapeo literal,
 *  sin heuristicas nuevas (ej. sin distinguir DeepSeek-via-anthropic de
 *  Claude real, aunque ambos comparten type:'anthropic' hoy -- mismo
 *  criterio ya documentado en isDeepSeekProvider(), no se duplica aca).
 *  Cualquier ProviderType sin mapeo claro (foundry/openai-compatible/
 *  openrouter) devuelve undefined -- Mascot.setModel() ya trae su propio
 *  default silencioso para ese caso, no hace falta inventar una 5ta
 *  categoria. */
function mascotModelName(providerType: ProviderType): string | undefined {
  switch (providerType) {
    case 'anthropic':
      return 'claude'
    case 'openai':
    case 'openai-codex':
      return 'gpt'
    case 'google':
    case 'antigravity':
      return 'gemini'
    default:
      return undefined
  }
}

/** Persiste a nivel de modulo (no estado de React) -- StrictMode (main.tsx)
 *  monta/desmonta/vuelve a montar App() una vez en dev, y los 3 scripts
 *  inyectados dejan efectos secundarios reales (contexto WebGL propio, loop
 *  de requestAnimationFrame, cadena de setTimeout) que un cleanup de
 *  useEffect removiendo el <script> del DOM NO deshace -- sin este guard,
 *  el remount de StrictMode inyectaria una 2da instancia de Mascot corriendo
 *  en paralelo sobre el mismo canvas. */
let mascotScriptsInjected = false

interface ChatMessage {
  id: string
  role: 'user' | 'assistant' | 'system'
  text: string
  attachments?: ChatAttachment[]
  /** Resumen de pasos de tool-calling (Pieza 1) que produjeron este mensaje.
   *  Solo asistente. Se muestra colapsado junto al mensaje una vez cerrado
   *  el turno — ver turnSteps/handleAgentEvent('turn/completed'). */
  toolSteps?: string[]
  /** Mensajeria entre ventanas, Paso 3: presente solo si este mensaje llego
   *  via send_to_window (otra ventana) -- ver CrossWindowMeta. */
  crossWindow?: CrossWindowMeta
}

interface MessageImage {
  id: string
  alt: string
  source: string
}

interface ImagePreviewState {
  src: string
  title: string
}

interface ChatSession {
  id: string
  title: string
  workspacePath?: string
  workspaceName?: string
  /** Fase 21.5: ISO timestamp, mismo valor real que persiste chat-store.ts
   *  (updated_at) — usado para elegir el chat MAS RECIENTE de un
   *  workspacePath (openProject()), no una aproximacion por orden de
   *  array. Se bumpea localmente en ensureStoredChat() (llamada en cada
   *  turno) para que quede correcto durante la sesion en vivo, no solo al
   *  reiniciar la app. */
  updatedAt?: string
  /** Fase Paneles-2a: el dato YA llega desde loadChats() (chat-store.ts
   *  persiste provider_id/model_id desde Paso 3) -- antes se descartaba al
   *  mapear a este tipo local. Es la fuente real de "que modelo usa ESTE
   *  chat", el primer nivel del fallback de pickProvider()/pickModel() de
   *  mas abajo. undefined = chat nunca conectado todavia (nuevo, o migrado
   *  de una version vieja sin este dato). */
  providerId?: string
  modelId?: string
  /** Feature "arbol de sub-chats": id del chat de ORIGEN si este chat nacio
   *  de "Agregar panel" sobre otro (addPanelForChat() lo estampa una unica
   *  vez, al crear). undefined = raiz -- chat normal, o padre borrado (el
   *  huerfano se trata como raiz, ver buildChatRows() mas abajo). */
  parentChatId?: string
}

/** Mismo patron exacto que PANEL_SUFFIX_RE en chat-store.ts (proceso main,
 *  no importable desde el renderer -- procesos separados, duplicado por
 *  necesidad, no por descuido). Fuente unica de verdad ACA para todo lo
 *  que en App.tsx necesita reconocer el sufijo " — Panel N" que
 *  generateUniquePanelTitle() graba en el titulo. */
const PANEL_SUFFIX_RE = /\s—\s*Panel\s+(\d+)\s*$/i

/** Feature "arbol de sub-chats" (docs/_arch/verify_subchat_tree.md): extrae
 *  el numero de "Panel N" del sufijo que generateUniquePanelTitle() ya
 *  graba en el titulo -- unico criterio de orden entre hermanos (PRINCIPAL
 *  nunca tiene este sufijo asi que nunca puede ser "hijo de si mismo").
 *  1 = sin sufijo (no deberia ocurrir para un hijo real, pero deja un
 *  fallback razonable si algun dia se crea uno a mano sin ese nombre). */
function panelSortNumber(title: string): number {
  const match = title.match(PANEL_SUFFIX_RE)
  return match ? Number(match[1]) : 1
}

/** Feature "arbol de sub-chats": aplana chatSessions en el orden real de
 *  render del sidebar -- cada RAIZ (sin parentChatId, o cuyo parentChatId
 *  ya no existe en la lista -- padre borrado) mantiene el orden que ya
 *  trae chatSessions (updated_at DESC real, sin tocar), seguida
 *  inmediatamente de sus hijos reales (parentChatId === chat.id),
 *  ordenados entre si por panelSortNumber(). depth=0 para las raices,
 *  depth>=1 para sus descendientes -- addPanelForChat() siempre usa el
 *  chat de ORIGEN tal cual esta hoy (nunca fuerza que sea una raiz), asi
 *  que un hijo podria en teoria tener sus propios hijos; la recursion de
 *  abajo lo soporta igual, aunque el uso real hoy es de 1 solo nivel. */
function buildChatRows(sessions: ChatSession[]): Array<{ chat: ChatSession; depth: number }> {
  const byId = new Map(sessions.map(chat => [chat.id, chat]))
  const childrenByParent = new Map<string, ChatSession[]>()
  const roots: ChatSession[] = []
  for (const chat of sessions) {
    const parent = chat.parentChatId ? byId.get(chat.parentChatId) : undefined
    if (parent) {
      const siblings = childrenByParent.get(parent.id) ?? []
      siblings.push(chat)
      childrenByParent.set(parent.id, siblings)
    } else {
      roots.push(chat)
    }
  }
  for (const siblings of childrenByParent.values()) {
    siblings.sort((a, b) => panelSortNumber(a.title) - panelSortNumber(b.title))
  }
  const rows: Array<{ chat: ChatSession; depth: number }> = []
  function pushWithChildren(chat: ChatSession, depth: number): void {
    rows.push({ chat, depth })
    for (const child of childrenByParent.get(chat.id) ?? []) {
      pushWithChildren(child, depth + 1)
    }
  }
  for (const root of roots) pushWithChildren(root, 0)
  return rows
}

/** F1 del rediseño de sesiones en segundo plano: "Xm Ys"/"Ys" simple --
 *  usado solo por la vista agregada de actividad en segundo plano (el
 *  badge por chat no muestra tiempo, solo el punto de color). */
function formatElapsedMs(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000))
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return minutes > 0 ? `${minutes}m ${seconds}s` : `${seconds}s`
}

function toChatMessage(message: {
  id: string
  role: 'user' | 'assistant' | 'system'
  text: string
  attachments?: ChatAttachment[]
  toolSteps?: string[]
  crossWindow?: CrossWindowMeta
}): ChatMessage {
  return {
    id: message.id,
    role: message.role,
    text: message.text,
    attachments: message.attachments,
    toolSteps: message.toolSteps,
    crossWindow: message.crossWindow
  }
}

/**
 * Fase Paneles-2b: los casos 'message'/'composer' dejaron de cargar solo
 * datos (messageId/role) -- ahora llevan las closures YA armadas por el
 * <ChatPanel> que pidio el menu (onCopy/onEdit/onRegenerate,
 * onCut/onCopy/onPaste/onSelectAll). Motivo: estas acciones (editar un
 * mensaje, cortar/pegar del composer) viven DENTRO de cada panel
 * (startEditMessage()/regenerateFrom()/cutComposerText()/etc, todas
 * dependen de estado propio del panel) pero el menu en si se renderiza UNA
 * sola vez a nivel de App() (mismo patron ya establecido para
 * imagePreview) -- pasar las funciones ya resueltas evita que App()
 * necesite volver a buscar el mensaje/chat activo de un panel que ya no
 * conoce por dentro. El caso 'chat' (disparado desde el sidebar, siempre
 * shell) sigue siendo solo datos -- App() ya tiene todo lo que necesita
 * para Renombrar/Agregar panel/Borrar.
 */
type ContextMenuState =
  | { type: 'chat'; chatId: string; x: number; y: number }
  /** Sidebar de PROYECTOS limpio + "Abrir todos los paneles"
   *  (docs/_arch/verify_project_sidebar_clarity_design.md +
   *  pedido directo del usuario): click derecho en una carpeta de
   *  proyecto (no en un chat puntual) -- mismo patron discriminado que
   *  'chat', pero identificado por `rootId` (no `chatId`). */
  | { type: 'projectRoot'; rootId: string; x: number; y: number }
  | {
      type: 'message'
      x: number
      y: number
      text: string
      onCopy: () => void
      onEdit?: () => void
      onRegenerate?: () => void
    }
  | {
      type: 'composer'
      x: number
      y: number
      onCut: () => void
      onCopy: () => void
      onPaste: () => void
      onSelectAll: () => void
    }
  /** UI, Pieza 1 (menu "..." del header de panel, docs/_arch/
   *  verify_ui_sidebar_header.md Tarea 1/2/3): 4ta variante del mismo
   *  patron discriminado ya existente -- .mcp.json y Eventos (los 2
   *  controles de menor frecuencia de uso real, confirmado en la
   *  investigacion) se mueven detras de este menu compartido en vez de un
   *  dropdown nuevo. Modelo/Panel/× quedan como estaban, visibles siempre. */
  | {
      type: 'panelHeader'
      x: number
      y: number
      onOpenMcpConfig: () => void
      mcpDisabled: boolean
      onToggleDebug: () => void
      eventsCount: number
    }
  | null

// Fase 3: el techo real de cuanto historial se manda verbatim en un turno
// ya no vive aca (era RUNTIME_HISTORY_LIMIT/RUNTIME_SUMMARY_TRIGGER, ambos
// en 18 por coincidencia con MAX_HISTORY_MESSAGES de context-envelope.ts —
// ver docs/_arch/CONTRACT.md → "Contrato de memoria/contexto" v2). Esa
// decision es server-side (normalizeHistory en context-envelope.ts, basada
// en CONTEXT_TOKEN_BUDGET) porque depende del watermark de compactacion,
// que solo existe en el proceso main. Este techo es SOLO un limite de
// tamano de payload IPC (evitar mandar miles de mensajes de un chat viejo
// en cada tecleo), no una decision de presupuesto de contexto.
const IPC_HISTORY_PAYLOAD_CAP = 500
const GENERAL_CHAT_ID = 'general-chat'
// Fase 22a, Tarea 2: chat que esta ventana debe mostrar al arrancar, si esta
// ventana se abrio via "Abrir en ventana nueva" (window-manager.ts la crea
// pasando ?chatId=... en la URL/archivo cargado -- funciona igual en dev,
// contra el servidor de electron-vite, y en produccion via loadFile con
// {query}, sin ninguna rama por entorno). Leido UNA vez al cargar el modulo,
// no cambia durante la vida de la ventana (recargar la pagina perderia el
// query string igual que perderia cualquier otro estado en memoria).
// Fase Paneles-1: `window:openInNewWindow` (lo unico que llegaba a setear
// este query string) ya no existe -- esto queda inerte (siempre null en la
// practica), sin tocar: retirarlo del todo es codigo muerto fuera del
// alcance pedido en esta fase.
const BOOT_CHAT_ID = new URLSearchParams(window.location.search).get('chatId')
// Fase 14: default si settings.turnWatchdogSeconds no esta configurado (o
// quedo en un valor invalido) — mismo valor que ya tenia el watchdog fijo
// en codigo, cero cambio de comportamiento para quien no toque el campo.
const TURN_WATCHDOG_DEFAULT_SECONDS = 90
/** Familia A (computer use) -- mismo valor real que
 *  COMPUTER_USE_PANIC_KEY_LABEL (runtime-state.ts), duplicado a proposito:
 *  el renderer no puede importar un modulo de main (proceso separado, otro
 *  bundle) -- mismo criterio de duplicacion ya establecido en este
 *  codebase (mcp-lsp-server.ts duplica en vez de importar por la misma
 *  razon estructural, aunque aca el motivo es "proceso distinto" y no
 *  "modulo hoja"). */
const COMPUTER_USE_PANIC_KEY_LABEL = 'Ctrl+Alt+Shift+Esc'
/**
 * Fase 13 — niveles fijos del flag --effort de Claude Code CLI (headless
 * -p), confirmados contra el binario real (docs/_arch/CONTRACT.md). No
 * vienen de ningun catalogo sincronizado (a diferencia de Codex, que usa
 * model.reasoningLevels real) — son fijos por diseño del CLI mismo, no
 * varian por modelo/cuenta.
 */
const CLAUDE_EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const
// Fase Paneles-2b: mismo tope que ya se usa en el resto de la sesion para
// "cuantos paneles/runtimes distintos" se prueban en paralelo -- no hay
// una razon tecnica dura para 4 en vez de otro numero, es un limite de
// producto (mas de 4 conversaciones visibles a la vez deja de ser usable
// en una pantalla real).
const MAX_PANELS = 4

function generalChatSession(): ChatSession {
  return { id: GENERAL_CHAT_ID, title: 'Chat general' }
}

interface Approval {
  requestId: number | string
  method: string
  params: unknown
}

/** Fase Paneles-2b: `approval`/`toolApproval` siguen siendo estado de CADA
 *  panel (una aprobacion pendiente es de la sesion que la genero) pero se
 *  RENDERIZAN como un unico overlay compartido a nivel de App() -- mismo
 *  patron ya resuelto para `imagePreview`/`contextMenu` en la investigacion
 *  de Paneles-2. La pieza que ese patron todavia no cubria: los BOTONES del
 *  overlay necesitan poder resolver la aprobacion DE VUELTA en el panel que
 *  la origino, y `answerApproval()`/`answerToolApproval()` son funciones
 *  internas de ese panel (cierran sobre su propio `api`/`approval`). En vez
 *  de inventar un mecanismo de referencias/registro por panelId, el panel
 *  reporta hacia arriba el dato YA JUNTO a una closure que lo resuelve
 *  (`onAnswer`) -- App() no necesita saber nada de la sesion, solo llamar
 *  la funcion que el panel ya le paso. */
interface ApprovalHandle {
  approval: Approval
  onAnswer: (decision: 'accept' | 'decline' | 'acceptForSession') => void
}

interface ToolApprovalHandle {
  title: string
  detail: string
  trust: boolean
  /** Tools de sistema Windows: `false` para las 3 guardias monotonas
   *  (close_app/lock_screen/power) -- el dialogo real oculta el checkbox
   *  de "confiar" cuando esto es `false`, ver el render mas abajo. */
  allowTrust: boolean
  /** E3.1: la pide una sub-tarea en segundo plano de este chat (parallel_ask): su etiqueta ("Sub-tarea N"). */
  subtaskLabel: string | null
  /** E3.1: cuantas mas esperan detras de esta en el mismo panel. */
  queued: number
  /** E3.2: la aprobacion de un plan de parallel_ask (con el selector de modelo por sub-tarea). */
  plan: PlanApprovalView | null
  onToggleTrust: (value: boolean) => void
  /** E3.2: `planTargets` = el modelo elegido para cada nodo, solo al aprobar un plan. */
  onAnswer: (approved: boolean, planTargets?: Record<string, PlanTarget>) => void
}

const PLAN_ROLE_TEXT: Record<PlanNodeRole, string> = { analisis: 'análisis', implementacion: 'implementación', revision: 'revisión' }
const PLAN_SANDBOX_TEXT: Record<SandboxMode, string> = {
  'read-only': 'solo lectura',
  'workspace-write': 'escribe pidiendo aprobación',
  'danger-full-access': 'acceso completo'
}
const planTargetKey = (target: PlanTarget): string => `${target.providerId}\u0000${target.modelId}`

/** E3.2 (docs/_arch/evolucion/CONTRACT_E3_PARALELISMO_AISLADO.md §3.1): el dialogo que aprueba un plan de parallel_ask.
 *  Muestra cada sub-tarea con su rol, sus permisos y sus dependencias, y el humano ELIGE SU MODELO entre los que ofrece
 *  main; lo elegido viaja con la respuesta y queda dentro del plan aprobado (y de su hash). Sin "confiar". */
function PlanApprovalDialog({ handle, plan, originLine }: { handle: ToolApprovalHandle; plan: PlanApprovalView; originLine: string | null }) {
  const [targets, setTargets] = useState<Record<string, PlanTarget>>(() => Object.fromEntries(plan.nodes.map(node => [node.id, node.target])))
  const indexOf = new Map(plan.nodes.map(node => [node.id, node.index]))
  const summary = handle.detail.split('\n\n')[0]
  return (
    <div className="approval-overlay">
      <div className="approval-dialog plan-approval-dialog">
        <h3>Aprobacion requerida</h3>
        {originLine && <p className="approval-origin">{originLine}</p>}
        {handle.queued > 0 && <p className="approval-origin">{handle.queued} aprobacion(es) mas en espera</p>}
        <small>{handle.title}</small>
        <p className="plan-approval-summary">{summary}</p>
        <ol className="plan-approval-nodes">
          {plan.nodes.map(node => (
            <li key={node.id} className="plan-approval-node">
              <div className="plan-approval-node-head">
                <strong>{node.title}</strong>
                <span className="plan-approval-meta">
                  {PLAN_ROLE_TEXT[node.role]} · {PLAN_SANDBOX_TEXT[node.sandbox]}
                  {node.dependsOn.length > 0 ? ` · depende de ${node.dependsOn.map(id => indexOf.get(id) ?? id).join(', ')}` : ''}
                </span>
              </div>
              <label className="plan-approval-model">
                <span>Modelo</span>
                <select
                  value={planTargetKey(targets[node.id] ?? node.target)}
                  onChange={event => {
                    const option = plan.modelOptions.find(item => planTargetKey(item) === event.target.value)
                    if (option) setTargets(current => ({ ...current, [node.id]: { providerId: option.providerId, modelId: option.modelId } }))
                  }}
                >
                  {plan.modelOptions.map(option => (
                    <option key={planTargetKey(option)} value={planTargetKey(option)}>{option.label}</option>
                  ))}
                </select>
              </label>
              <pre className="plan-approval-instructions">{node.instructions}</pre>
            </li>
          ))}
        </ol>
        <div className="approval-actions">
          <button className="secondary-btn" onClick={() => handle.onAnswer(false)}>Rechazar</button>
          <button className="primary-btn" onClick={() => handle.onAnswer(true, targets)}>Aprobar</button>
        </div>
      </div>
    </div>
  )
}

/** E3.1: el titulo sin la etiqueta de la sub-tarea que main le antepone (el dialogo la muestra aparte). */
function approvalTitleWithoutSubtask(request: ToolApprovalRequest): string {
  const prefix = request.subtask ? `${request.subtask.label}: ` : ''
  return prefix && request.title.startsWith(prefix) ? request.title.slice(prefix.length) : request.title
}

/** Fase Paneles-2b, Tarea 3: confirmado en la investigacion (verify_panels_
 *  scope.md, seccion Paneles-2b) que ni chat_sessions.provider_id/model_id
 *  (mide "usado alguna vez") ni sessionRegistry de main (mide "conectado en
 *  vivo") alcanzan para responder "que paneles estan abiertos ahora mismo"
 *  -- hace falta este tipo nuevo. En memoria de App(), NO persistido (ver
 *  DECISIONES CONFIRMADAS): la app siempre arranca con 1 panel mostrando el
 *  chat mas reciente, igual que el comportamiento de siempre. */
interface PanelEntry {
  panelId: string
  chatId: string
}

/** Fase Paneles-2b: lo que un <ChatPanel> reporta hacia arriba para que el
 *  sidebar/topbar (shell) puedan mostrar "el chat activo" sin necesitar
 *  leer estado interno de un componente hijo -- React no lo permite
 *  directamente, asi que cada panel empuja un snapshot cada vez que algo
 *  relevante cambia (ver useEffect de reporte en ChatPanel). El shell lee
 *  panelStatuses[focusedPanelId] en vez de un unico activeChat/agentState
 *  global como antes de esta fase. */
interface PanelStatus {
  chatId: string
  chatTitle: string
  workspacePath?: string
  workspaceName?: string
  agentState: AgentState
  agentRuntime: string
  providerId?: string
  modelId?: string
  /** Q1: turno en curso, herramienta en marcha y microfono abierto (la mascota Q los refleja). */
  turnActive?: boolean
  toolRunning?: boolean
  listening?: boolean
}

interface CodexAccountView {
  connected: boolean
  email?: string
  planType?: string
  detail?: string
}

interface CodexCatalogModel {
  id: string
  displayName: string
  supportedReasoningEfforts: string[]
  raw: unknown
}

interface OpenAiChatCatalogModel {
  id: string
  displayName: string
  contextLength?: number
  maxOutputTokens?: number
  supportsTools: boolean
  supportsVision: boolean
}

interface FoundryCatalogModel {
  id: string
  displayName: string
}

interface GeminiCatalogModel {
  id: string
  displayName: string
}

type AgentState = 'idle' | 'connecting' | 'connected' | 'error'




// El resumen de pasos ("Editó 1 archivo, 1 comando no se ejecutó") vive en src/shared/agent-event-text.ts
// (summarizeToolSteps): lo que se rechazo o fallo nunca se cuenta como hecho.









function eventMethod(raw: unknown): string {
  const event = asRecord(raw)
  return asString(event.method) || asString(event.type) || asString(event.kind)
}




function providerName(type: ProviderType): string {
  switch (type) {
    case 'openai-codex': return 'Codex ChatGPT (suscripcion)'
    case 'foundry': return 'Microsoft Foundry API'
    case 'openai': return 'OpenAI API'
    case 'anthropic': return 'Claude Pro (suscripcion)'
    case 'google': return 'Gemini Advanced (suscripcion Google)'
    case 'antigravity': return 'Antigravity (suscripcion Google)'
    case 'openai-compatible': return 'API compatible'
    case 'openrouter': return 'OpenRouter'
    case 'deepseek-pwa': return 'DeepSeek PWA (experimental)'
  }
}

/**
 * Fase 21: unica fuente de verdad para el endpoint fijo de DeepSeek (Fase
 * 14) — antes era un string literal duplicado (newDeepSeekProvider() lo
 * escribia, providerDisplayName()/providerSubtitle() lo detectaban por
 * substring sobre provider.name/endpoint concatenados). Ahora se compara
 * por IGUALDAD contra este endpoint exacto, un chequeo directo, no una
 * heuristica de texto — DeepSeek es estructuralmente un provider
 * type:'anthropic' con ESTE endpoint puntual (reusa sendAnthropicApi()
 * completo, ver newDeepSeekProvider() mas abajo), nunca un provider type
 * propio.
 */
const DEEPSEEK_ANTHROPIC_ENDPOINT = 'https://api.deepseek.com/anthropic'

function isDeepSeekProvider(provider: ProviderProfile): boolean {
  return provider.type === 'anthropic' && provider.endpoint === DEEPSEEK_ANTHROPIC_ENDPOINT
}

interface ProviderIdentity {
  name: string
  initial: string
  /** Circulo de la insignia -- solido o gradiente (Google). */
  background: string
  /** SIEMPRE solido (nunca gradiente) -- para texto tintado (modelo
   *  seleccionado en el acordeon) donde un gradiente no aplica. */
  accent: string
  /** rgba al 25% de opacidad del color de marca, halo de la insignia
   *  (box-shadow) -- valores fijos del mockup aprobado, no calculados en
   *  runtime desde `background` (evita parsear un gradiente). */
  halo: string
}

/**
 * Fase 21: colores de marca reales, mismos valores exactos del mockup
 * aprobado por el usuario (mockup_seleccion_modelos.html). 'neutral' cubre
 * tipos sin marca reconocible propia (openai-compatible, o cualquier
 * ProviderType futuro no listado aca todavia — ver default de
 * providerIdentity() mas abajo).
 */
const PROVIDER_BRAND: Record<string, { background: string; accent: string; halo: string }> = {
  anthropic: { background: '#d97757', accent: '#d97757', halo: 'rgba(217,119,87,0.25)' },
  openai: { background: '#10a37f', accent: '#10a37f', halo: 'rgba(16,163,127,0.25)' },
  google: { background: 'linear-gradient(135deg,#4285F4,#34A853)', accent: '#4285F4', halo: 'rgba(66,133,244,0.25)' },
  // Integracion de Antigravity CLI: color propio, distinto del gradiente
  // azul/verde de 'google' (Gemini) a proposito -- es un producto Google
  // DISTINTO (ver comentario de ProviderType en shared/types.ts), merece
  // identidad visual propia en vez de heredar el color de Gemini.
  antigravity: { background: '#7c3aed', accent: '#7c3aed', halo: 'rgba(124,58,237,0.25)' },
  deepseek: { background: '#4d6bfe', accent: '#4d6bfe', halo: 'rgba(77,107,254,0.25)' },
  foundry: { background: '#0078d4', accent: '#0078d4', halo: 'rgba(0,120,212,0.25)' },
  openrouter: { background: '#8b5cf6', accent: '#8b5cf6', halo: 'rgba(139,92,246,0.25)' },
  neutral: { background: '#6b7280', accent: '#9ca3af', halo: 'rgba(107,114,128,0.25)' }
}

/**
 * Fase 21: reemplaza providerDisplayName() — identidad real y explicita
 * por proveedor (nombre de marca + inicial + color), en vez de una
 * heuristica por substring sobre un string concatenado. Clave PRIMARIA:
 * provider.type — el unico caso especial real es DeepSeek (mismo
 * provider.type que Claude, 'anthropic', pero un endpoint puntual
 * distinto, chequeado arriba en isDeepSeekProvider() ANTES que el resto).
 * authMode (Suscripcion vs API key) ya NO afecta el nombre/color — ese
 * dato vive aparte en la pill de metodo (ver MethodPill mas abajo), nunca
 * mas concatenado al nombre ("Claude API via Azure", "Claude Pro" como
 * nombres DISTINTOS quedan atras: ambos son "Anthropic" ahora).
 */
function providerIdentity(provider: ProviderProfile): ProviderIdentity {
  if (isDeepSeekProvider(provider)) return { name: 'DeepSeek', initial: 'D', ...PROVIDER_BRAND.deepseek }

  // Fix real (Hallazgo 2, menu de modelo): antes esta funcion ignoraba
  // provider.name por completo para los types de mas abajo, mostrando
  // siempre el mismo label generico aunque el usuario ya hubiera
  // renombrado la conexion para distinguirla de otra del mismo type (2
  // conexiones reales de Anthropic, o 2 de Antigravity, confirmado real
  // con settings.json). Sin flag explicito "nombre personalizado" en
  // ProviderProfile (confirmado, no existe hoy) -- comparar contra
  // providerName(type) (la MISMA funcion que newProvider() usa al crear
  // la conexion, mas arriba) es el criterio real disponible: si
  // provider.name difiere de ese default conocido, es una
  // personalizacion real del usuario, no el default sin tocar.
  // openai-compatible/default ya usaba provider.name directo (sin
  // cambios, ver mas abajo).
  const customName = provider.name.trim()
  const label = (defaultName: string): string =>
    customName && customName !== providerName(provider.type) ? customName : defaultName

  switch (provider.type) {
    case 'anthropic': { const n = label('Anthropic'); return { name: n, initial: n.charAt(0).toUpperCase() || 'A', ...PROVIDER_BRAND.anthropic } }
    case 'openai-codex': { const n = label('Codex ChatGPT'); return { name: n, initial: n.charAt(0).toUpperCase() || 'C', ...PROVIDER_BRAND.openai } }
    case 'openai': { const n = label('OpenAI'); return { name: n, initial: n.charAt(0).toUpperCase() || 'O', ...PROVIDER_BRAND.openai } }
    case 'google': { const n = label('Google'); return { name: n, initial: n.charAt(0).toUpperCase() || 'G', ...PROVIDER_BRAND.google } }
    case 'antigravity': { const n = label('Antigravity'); return { name: n, initial: n.charAt(0).toUpperCase() || 'A', ...PROVIDER_BRAND.antigravity } }
    case 'foundry': { const n = label('Microsoft Foundry'); return { name: n, initial: n.charAt(0).toUpperCase() || 'F', ...PROVIDER_BRAND.foundry } }
    case 'openrouter': { const n = label('OpenRouter'); return { name: n, initial: n.charAt(0).toUpperCase() || 'O', ...PROVIDER_BRAND.openrouter } }
    case 'deepseek-pwa': { const n = label('DeepSeek PWA'); return { name: n, initial: n.charAt(0).toUpperCase() || 'D', ...PROVIDER_BRAND.deepseek } }
    case 'openai-compatible':
    default: {
      const fallback = provider.name.trim() || 'Compatible'
      return { name: fallback, initial: fallback.charAt(0).toUpperCase() || '?', ...PROVIDER_BRAND.neutral }
    }
  }
}

/**
 * Boton "Actualizar modelos" (docs/_arch/verify_model_refresh_design.md):
 * SOLO las 3 conexiones de suscripcion con un mecanismo real de
 * descubrimiento confirmado (Claude/Antigravity/Codex, ver el doc) -- las
 * de authMode:'api-key' (Azure, OpenRouter, Compatible, etc.) no tienen
 * ningun mecanismo real equivalente investigado, el boton simplemente no
 * se ofrece ahi (nunca se inventa uno sin evidencia real).
 */
function supportsModelRefresh(provider: ProviderProfile): boolean {
  return provider.authMode === 'subscription' &&
    (provider.type === 'anthropic' || provider.type === 'antigravity' || provider.type === 'openai-codex')
}

/**
 * Mensajeria entre ventanas, Paso 3, Tarea 5: color de marca para un
 * mensaje cross-window, a partir de SOLO `crossWindow.providerType`
 * persistido (no el ProviderProfile completo -- ver CrossWindowMeta,
 * shared/types.ts). Reusa PROVIDER_BRAND (Fase 21) directo, mismos colores
 * exactos que ya usa el resto de la app -- ningun color nuevo inventado
 * para esta fase. Mismo caveat ya documentado en CrossWindowMeta: no
 * distingue el caso especial DeepSeek (mismo type:'anthropic' que Claude,
 * se distingue por endpoint, dato no disponible aca) -- un mensaje cross-
 * window de una conexion DeepSeek se pinta con el color de Anthropic.
 */
function crossWindowBrand(crossWindow: CrossWindowMeta): { background: string; accent: string; halo: string } {
  switch (crossWindow.providerType) {
    case 'anthropic': return PROVIDER_BRAND.anthropic
    case 'openai-codex':
    case 'openai': return PROVIDER_BRAND.openai
    case 'google': return PROVIDER_BRAND.google
    case 'foundry': return PROVIDER_BRAND.foundry
    case 'openrouter': return PROVIDER_BRAND.openrouter
    default: return PROVIDER_BRAND.neutral
  }
}

/**
 * Feature "arbol de sub-chats": color de borde por fila del sidebar, segun
 * el provider PERSISTIDO del chat (chat.providerId -- last-used, viene de
 * chat-store.ts, NO el estado de conexion en vivo de ningun panel). Reusa
 * providerIdentity()/PROVIDER_BRAND (Fase 21) tal cual -- ningun color
 * nuevo. providerId puede apuntar a un provider ya borrado (o el chat
 * nunca se conecto todavia) -- en ambos casos cae al gris neutral, igual
 * que el resto de la app para "sin identidad reconocible".
 */
function chatBorderAccent(chat: ChatSession, providers: ProviderProfile[]): string {
  const provider = chat.providerId ? providers.find(p => p.id === chat.providerId) : undefined
  return provider ? providerIdentity(provider).accent : PROVIDER_BRAND.neutral.accent
}

function providerSubtitle(provider: ProviderProfile): string {
  if (!provider.enabled) return 'Desactivado'
  if (isDeepSeekProvider(provider)) return 'API key de DeepSeek - endpoint compatible Anthropic'
  if (provider.type === 'deepseek-pwa') return 'EXPERIMENTAL - sesion web de chat.deepseek.com (no oficial) - tools reales via protocolo de texto'
  if (provider.type === 'anthropic' && provider.authMode === 'subscription') return 'Suscripcion Claude Pro - usa Claude Code CLI'
  if (provider.type === 'anthropic' && provider.authMode === 'api-key') return 'API key + endpoint - respaldo, no suscripcion'
  if (provider.type === 'openai-codex') return 'Suscripcion ChatGPT - usa Codex app-server'
  if (provider.type === 'google' && provider.authMode === 'subscription') return 'Suscripcion Google - usa Gemini CLI'
  if (provider.type === 'google' && provider.authMode === 'api-key') return 'API key de Gemini'
  if (provider.type === 'antigravity' && provider.authMode === 'subscription') return 'Suscripcion Google - usa Antigravity CLI'
  if (provider.type === 'antigravity' && provider.authMode === 'api-key') return 'API key de Gemini (via Antigravity CLI)'
  if (provider.type === 'foundry') return 'API key de Azure/Foundry - /responses directo'
  if (provider.type === 'openai-compatible') return 'API compatible - requiere validar soporte'
  if (provider.type === 'openai') return 'API key de OpenAI'
  return provider.authMode === 'subscription' ? 'Suscripcion' : 'API key'
}

/**
 * Fase 21 Tarea 3: subtitulo de la fila de conexion en Settings — con
 * modelos habilitados reales, "N modelos — nombre, nombre y M mas" (mismo
 * patron que el mockup: "6 modelos — GPT-5.x, Claude, DeepSeek"). Sin
 * modelos habilitados (conexion recien creada, o de solo-suscripcion sin
 * catalogo propio como Claude Pro/Codex ChatGPT/Gemini Advanced), cae a
 * providerSubtitle() — el mecanismo (CLI, endpoint) sigue siendo el dato
 * mas util cuando no hay lista de modelos que mostrar.
 */
function providerConnectionSubtitle(provider: ProviderProfile): string {
  if (!provider.enabled) return 'Desactivado'
  const enabledModels = provider.models.filter(model => model.enabled)
  if (enabledModels.length === 0) return providerSubtitle(provider)
  const names = enabledModels.slice(0, 2).map(model => model.displayName).join(', ')
  const rest = enabledModels.length - 2
  const suffix = rest > 0 ? ` y ${rest} mas` : ''
  return `${enabledModels.length} modelo${enabledModels.length === 1 ? '' : 's'} — ${names}${suffix}`
}

function providerModeLabel(provider: ProviderProfile): string {
  if (!provider.enabled) return 'Desactivado'
  return provider.authMode === 'subscription' ? 'Suscripcion' : 'API key'
}

function providerDisplayRank(provider: ProviderProfile): number {
  if (!provider.enabled) return 30
  if (provider.type === 'anthropic' && provider.authMode === 'subscription') return 0
  if (provider.type === 'openai-codex') return 1
  if (provider.type === 'google' && provider.authMode === 'subscription') return 2
  if (provider.type === 'antigravity' && provider.authMode === 'subscription') return 3
  if (provider.authMode === 'api-key') return 10
  return 20
}

function providersForDisplay(providers: ProviderProfile[]): ProviderProfile[] {
  return [...providers].sort((a, b) =>
    providerDisplayRank(a) - providerDisplayRank(b) ||
    providerIdentity(a).name.localeCompare(providerIdentity(b).name)
  )
}

/**
 * Fase 21 Tarea 2: insignia (circulo + inicial + halo) — UN solo
 * componente, reusado tal cual en la lista de conexiones (34px, tamano por
 * defecto) Y en el header de cada grupo del acordeon del selector de
 * modelo (24px) — nunca duplicado como dos bloques de JSX/CSS separados.
 */
/** UI, Pieza 3 (docs/_arch/verify_ui_sidebar_header.md): texto deslizante
 *  en hover para nombres truncados del sidebar (chats, proyectos) --
 *  reusable, un solo lugar para los 4 usos reales (chat-title-main,
 *  chat-title-sub, project, root-title-open). La animacion en si es 100%
 *  CSS (@keyframes + :hover, ver .marquee-inner/main.css) -- el UNICO JS
 *  de esta feature es la MEDICION real de si el texto se corta
 *  (scrollWidth > clientWidth), a proposito: CSS puro con container query
 *  units (calc(-100% + 100cqw)) puede calcular el desplazamiento exacto,
 *  pero no puede distinguir "esta cortado" de "no esta cortado" sin
 *  producir un salto espurio chico en items que YA entran completos
 *  (matematicamente da un translateX positivo chico en vez de exactamente
 *  0) -- la clase is-truncated evita ese caso por completo, en vez de
 *  confiar en que el numero de la formula de casualidad. Se remide en
 *  cada cambio de texto y en cada resize de ventana (el sidebar puede
 *  angostarse via el breakpoint responsive o colapsarse via Pieza 2). */
function MarqueeSpan({ text, className = '' }: { text: string; className?: string }) {
  const ref = useRef<HTMLSpanElement>(null)
  const [truncated, setTruncated] = useState(false)

  useEffect(() => {
    const el = ref.current
    if (!el) return
    const measure = () => setTruncated(el.scrollWidth > el.clientWidth + 1)
    measure()
    window.addEventListener('resize', measure)
    return () => window.removeEventListener('resize', measure)
  }, [text])

  return (
    <span ref={ref} className={`${className} marquee-outer${truncated ? ' is-truncated' : ''}`}>
      <span className="marquee-inner">{text}</span>
    </span>
  )
}

function ProviderBadge({ identity, size = 34 }: { identity: ProviderIdentity; size?: number }) {
  return (
    <span
      className="provider-badge"
      style={{
        width: size,
        height: size,
        fontSize: size <= 26 ? 11 : 14,
        background: identity.background,
        boxShadow: `0 0 0 3px ${identity.halo}`
      }}
    >
      {identity.initial}
    </span>
  )
}

/** Fase 21: metodo de conexion (Suscripcion/API key) SIEMPRE como pill
 *  separada — nunca concatenada al nombre del proveedor (asi era antes,
 *  ver providerDisplayName() vieja: "Claude API via Azure", "Claude Pro").
 *  2 variantes fijas, no por marca (mismo criterio del mockup aprobado). */
function MethodPill({ provider }: { provider: ProviderProfile }) {
  return provider.authMode === 'subscription'
    ? <span className="method-pill sub">Suscripcion</span>
    : <span className="method-pill key">API key</span>
}

/**
 * Panel de gestion de modelos de UNA conexion, expandible inline en su
 * propia fila de "Conexiones" (rediseño real, docs/_arch/CONTRACT.md --
 * "Fix real -- rediseño de gestion de modelos por conexion"). Antes eran 3
 * bloques JSX casi identicos, repetidos aparte, atados a `focusedProvider`
 * (el proveedor del PANEL DE CHAT enfocado) en vez de a la conexion que el
 * usuario esta mirando/expandiendo en la lista de Conexiones -- confirmado
 * real que eso causaba confusion genuina (2 conexiones con el mismo nombre
 * visible, "Claude Pro (suscripcion)", y la seccion de modelos renderizaba
 * para la que tuviera un panel conectado en ese momento, no la que el
 * usuario estaba mirando). Este componente recibe SIEMPRE `provider`
 * explicito -- nunca lee focusedProvider ni ningun estado de panel.
 *
 * Estado de catalogo (openai-chat/Foundry) y de feedback ("Catalogo
 * cargado: N modelos.", errores, etc.) son LOCALES a esta instancia -- cada
 * fila expandida tiene los suyos propios, nunca compartidos entre filas ni
 * escritos al {notice} global de toda la pagina (motivo real: el feedback
 * de cualquier click quedaba invisible sin scrollear hasta el final de
 * Configuracion, lejos del boton que lo disparo).
 *
 * toggleModel()/deleteModel()/addManualModel()/refreshModelsForProvider()
 * se reciben tal cual de ChatPanel via props -- CERO cambio de logica real,
 * ya eran 100% genericas (reciben provider/ids explicitos, nunca dependen
 * de estado global). El unico ajuste real fue agregarle a
 * refreshModelsForProvider() un callback de feedback opcional (default
 * setNotice, sin cambio de comportamiento para su otro caller, el boton de
 * la fila) para que este panel pueda pasarle el suyo local, solo para
 * Codex.
 */
function ConnectionModelsPanel({
  provider,
  updateProvider,
  toggleModel,
  deleteModel,
  addManualModel,
  refreshModelsForProvider,
  refreshingProviderIds,
  syncCodexFull
}: {
  provider: ProviderProfile
  updateProvider: (providerId: string, updater: (current: ProviderProfile) => ProviderProfile, disconnect?: boolean) => void
  toggleModel: (providerId: string, modelId: string) => void
  deleteModel: (providerId: string, modelId: string) => void
  addManualModel: (provider: ProviderProfile) => void
  refreshModelsForProvider: (provider: ProviderProfile, onFeedback?: (text: string) => void) => Promise<void>
  refreshingProviderIds: Set<string>
  syncCodexFull: (provider: ProviderProfile) => Promise<string>
}) {
  const [feedback, setFeedback] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [openAiCatalog, setOpenAiCatalog] = useState<OpenAiChatCatalogModel[] | null>(null)
  const [openAiCatalogQuery, setOpenAiCatalogQuery] = useState('')
  const [openAiCatalogShowAll, setOpenAiCatalogShowAll] = useState(false)
  const [foundryCatalog, setFoundryCatalog] = useState<FoundryCatalogModel[] | null>(null)
  const [geminiCatalog, setGeminiCatalog] = useState<GeminiCatalogModel[] | null>(null)

  // Fix real de un gap preexistente, encontrado al fusionar los 3 bloques
  // (docs/_arch/verify_individual_model_management_design.md ya habia
  // documentado que 'openai'/'openai-compatible' compartian este mismo
  // gate JSX -- la funcion vieja de sync solo chequeaba 'openrouter' por
  // dentro, silenciosamente no-op para los otros 2. Este gate es ahora la
  // UNICA fuente de verdad, sin guard duplicado adentro de syncOpenAiCatalog.
  const showsSearchableCatalog = provider.type === 'openrouter' || provider.type === 'openai-compatible' || provider.type === 'openai'
  const showsFoundrySync = provider.type === 'foundry'
  const showsCodexSync = provider.type === 'openai-codex'
  // Fase B real (docs/_arch/verify_gemini_catalog_design.md): Google ya
  // tiene sync propio, gemini-catalog.ts -- filtro barato
  // (supportedGenerationMethods) + verificacion real por candidato
  // (generateContent minimo), el catalogo estatico de Google mezcla
  // modelos deprecados sin ningun campo de estado confiable, confirmado
  // real con 2 fuentes independientes en la investigacion.
  const showsGeminiSync = provider.type === 'google'
  // anthropic/antigravity: su unico mecanismo de sync ("Actualizar
  // modelos") sigue viviendo en el boton de la fila (connection-actions),
  // sin cambios -- este panel solo agrega manual/toggle/eliminar para
  // ellos.

  async function syncOpenAiCatalog(): Promise<void> {
    setBusy(true)
    setFeedback('Consultando catalogo de modelos...')
    try {
      const catalog = await window.universalAgent.listOpenAiChatModels(provider.endpoint ?? '', provider.apiKey ?? '')
      setOpenAiCatalog(catalog)
      setOpenAiCatalogQuery('')
      setFeedback(`Catalogo cargado: ${catalog.length} modelos.`)
    } catch (error) {
      setOpenAiCatalog(null)
      setFeedback(String(error))
    } finally {
      setBusy(false)
    }
  }

  function addOpenAiCatalogModel(item: OpenAiChatCatalogModel): void {
    const model: ModelProfile = {
      id: crypto.randomUUID(),
      providerId: provider.id,
      displayName: item.displayName,
      model: item.id,
      runtime: runtimeFor(provider.type, provider.authMode),
      enabled: true,
      capabilities: { tools: item.supportsTools, reasoning: true, vision: item.supportsVision, web: false },
      maxOutputTokens: item.maxOutputTokens
    }
    updateProvider(provider.id, current => ({ ...current, models: [...current.models, model] }))
    setFeedback(`Agregado: ${item.displayName}.`)
  }

  async function syncFoundry(): Promise<void> {
    setBusy(true)
    setFeedback('Consultando deployments reales de Foundry...')
    try {
      const catalog = await window.universalAgent.listFoundryModels(provider.endpoint ?? '', provider.apiKey ?? '')
      setFoundryCatalog(catalog)
      setFeedback(`Deployments encontrados: ${catalog.length}.`)
    } catch (error) {
      setFoundryCatalog(null)
      setFeedback(String(error))
    } finally {
      setBusy(false)
    }
  }

  function addFoundryModel(item: FoundryCatalogModel): void {
    const model: ModelProfile = {
      id: crypto.randomUUID(),
      providerId: provider.id,
      displayName: item.displayName,
      model: item.id,
      runtime: 'foundry',
      enabled: true,
      capabilities: { tools: true, reasoning: true, vision: true, web: false }
    }
    updateProvider(provider.id, current => ({ ...current, models: [...current.models, model] }))
    setFeedback(`Agregado: ${item.displayName}.`)
  }

  /**
   * Fase B real (docs/_arch/verify_gemini_catalog_design.md): a diferencia
   * de Foundry (respuesta rapida, 1-5 deployments tipicos), esto tarda
   * mas -- filtro barato + una llamada real generateContent POR
   * candidato (concurrencia acotada, ver gemini-catalog.ts) -- mismo
   * orden de magnitud que "Actualizar modelos" de Claude, comunicado en
   * el feedback en vez de ocultarlo.
   */
  async function syncGemini(): Promise<void> {
    setBusy(true)
    setFeedback('Consultando y verificando modelos reales de Gemini (puede tardar, verificacion real por candidato)...')
    try {
      const result = await window.universalAgent.listGeminiModels(provider.apiKey ?? '')
      setGeminiCatalog(result.confirmed)
      // Hallazgo 5 de la 4ta revision externa (verify_gemini_inconclusive_states_design.md):
      // mensaje tri-estado -- nunca esconder los inconclusos (429/503/etc.
      // que sobrevivieron al reintento) como si fueran retirados o como si
      // no hubieran existido.
      const partes = [`${result.confirmed.length} confirmados`, `${result.unavailableCount} retirados`]
      if (result.inconclusive.length > 0) {
        partes.push(`${result.inconclusive.length} sin verificar por limite de cuota -- reintenta mas tarde`)
      }
      setFeedback(partes.join(', ') + '.')
    } catch (error) {
      setGeminiCatalog(null)
      setFeedback(String(error))
    } finally {
      setBusy(false)
    }
  }

  function addGeminiModel(item: GeminiCatalogModel): void {
    const model: ModelProfile = {
      id: crypto.randomUUID(),
      providerId: provider.id,
      displayName: item.displayName,
      model: item.id,
      runtime: runtimeFor(provider.type, provider.authMode),
      enabled: true,
      capabilities: { tools: true, reasoning: true, vision: true, web: true }
    }
    updateProvider(provider.id, current => ({ ...current, models: [...current.models, model] }))
    setFeedback(`Agregado: ${item.displayName}.`)
  }

  async function runCodexFullSync(): Promise<void> {
    setBusy(true)
    setFeedback('Reemplazando catalogo completo de Codex...')
    try {
      setFeedback(await syncCodexFull(provider))
    } catch (error) {
      setFeedback(String(error))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="model-management-panel">
      {showsSearchableCatalog && (
        <div className="settings-actions-row">
          <button disabled={busy} onClick={() => void syncOpenAiCatalog()}>Sincronizar catalogo</button>
          <button onClick={() => addManualModel(provider)}>+ Agregar modelo manual</button>
        </div>
      )}
      {showsFoundrySync && (
        <div className="settings-actions-row">
          <button disabled={busy} onClick={() => void syncFoundry()}>Sincronizar deployments</button>
          <button onClick={() => addManualModel(provider)}>+ Agregar modelo manual</button>
        </div>
      )}
      {showsGeminiSync && (
        <div className="settings-actions-row">
          <button disabled={busy} onClick={() => void syncGemini()}>Sincronizar modelos</button>
          <button onClick={() => addManualModel(provider)}>+ Agregar modelo manual</button>
        </div>
      )}
      {showsCodexSync && (
        // Tarea 3 del diseño: los 2 mecanismos de sync reales de Codex,
        // semantica genuinamente distinta (ninguno se borro), consolidados
        // juntos aca con etiquetas que dicen que hace cada uno.
        <div className="settings-actions-row">
          <button
            disabled={busy || refreshingProviderIds.has(provider.id)}
            onClick={() => void refreshModelsForProvider(provider, setFeedback)}
          >
            {refreshingProviderIds.has(provider.id) ? 'Agregando...' : 'Agregar modelos nuevos (sin tocar los existentes)'}
          </button>
          <button disabled={busy} onClick={() => void runCodexFullSync()}>Reemplazar catalogo completo</button>
          <button onClick={() => addManualModel(provider)}>+ Agregar modelo manual</button>
        </div>
      )}
      {!showsSearchableCatalog && !showsFoundrySync && !showsGeminiSync && !showsCodexSync && (
        <div className="settings-actions-row">
          <button onClick={() => addManualModel(provider)}>+ Agregar modelo manual</button>
        </div>
      )}

      {feedback && <p className="settings-hint model-management-feedback">{feedback}</p>}

      {showsSearchableCatalog && openAiCatalog && (
        <>
          <input
            className="chat-title-input"
            placeholder="Buscar modelo..."
            value={openAiCatalogQuery}
            onChange={event => setOpenAiCatalogQuery(event.target.value)}
          />
          <div className="model-catalog-list">
            {openAiCatalog
              .filter(item => item.displayName.toLowerCase().includes(openAiCatalogQuery.toLowerCase()))
              .slice(0, openAiCatalogShowAll ? undefined : 20)
              .map(item => (
                <div key={item.id} className="model-catalog-row">
                  <span>{item.displayName}</span>
                  <button onClick={() => addOpenAiCatalogModel(item)}>+ Agregar</button>
                </div>
              ))}
          </div>
          {!openAiCatalogShowAll && openAiCatalog.length > 20 && (
            <button className="settings-hint" onClick={() => setOpenAiCatalogShowAll(true)}>Mostrar todos ({openAiCatalog.length})</button>
          )}
        </>
      )}

      {showsFoundrySync && foundryCatalog && (
        <div className="model-catalog-list">
          {foundryCatalog.length === 0 && (
            <p className="settings-hint">Sin deployments reales encontrados en este recurso.</p>
          )}
          {foundryCatalog.map(item => (
            <div key={item.id} className="model-catalog-row">
              <span>{item.displayName}</span>
              <button onClick={() => addFoundryModel(item)}>+ Agregar</button>
            </div>
          ))}
        </div>
      )}

      {showsGeminiSync && geminiCatalog && (
        <div className="model-catalog-list">
          {geminiCatalog.length === 0 && (
            <p className="settings-hint">Sin modelos reales confirmados con esta key.</p>
          )}
          {geminiCatalog.map(item => (
            <div key={item.id} className="model-catalog-row">
              <span>{item.displayName}</span>
              <button onClick={() => addGeminiModel(item)}>+ Agregar</button>
            </div>
          ))}
        </div>
      )}

      {provider.models.map(model => (
        <div key={model.id} className="model-catalog-row">
          <span>{model.displayName}{model.enabled ? '' : ' (desactivado)'}{model.model ? '' : ' -- falta el id de modelo'}</span>
          <div>
            <button onClick={() => toggleModel(provider.id, model.id)}>{model.enabled ? 'Desactivar' : 'Activar'}</button>
            <button onClick={() => deleteModel(provider.id, model.id)}>Eliminar</button>
          </div>
        </div>
      ))}
    </div>
  )
}

function defaultModels(providerId: string, type: ProviderType, authMode: AuthMode): ModelProfile[] {
  const runtime = runtimeFor(type, authMode)

  if (type === 'openai-codex') return []

  // EXPERIMENTAL DeepSeek PWA: un unico "modelo" -- la PWA elige el modelo real; Pensamiento Profundo se activa
  // por turno desde el selector de esfuerzo. tools:false: chat puro, sin herramientas ni workspace.
  if (type === 'deepseek-pwa') {
    return [{
      id: crypto.randomUUID(), providerId, displayName: 'DeepSeek (sesion web)', model: 'deepseek-web', runtime, enabled: true,
      capabilities: { tools: false, reasoning: true, vision: false, web: false }
    }]
  }

  if (type === 'anthropic') {
    return [
      {
        id: crypto.randomUUID(), providerId, displayName: 'Claude Sonnet', model: 'sonnet', runtime, enabled: true,
        capabilities: { tools: true, reasoning: true, vision: true, web: false }
      },
      {
        id: crypto.randomUUID(), providerId, displayName: 'Claude Opus', model: 'opus', runtime, enabled: true,
        capabilities: { tools: true, reasoning: true, vision: true, web: false }
      },
      {
        id: crypto.randomUUID(), providerId, displayName: 'Claude Haiku', model: 'haiku', runtime, enabled: true,
        capabilities: { tools: true, reasoning: true, vision: true, web: false }
      }
    ]
  }

  if (type === 'google') {
    return [{
      id: crypto.randomUUID(), providerId, displayName: 'Gemini Auto', model: '', runtime, enabled: true,
      capabilities: { tools: true, reasoning: true, vision: true, web: true }
    }]
  }

  // Integracion de Antigravity CLI: 3 modelos reales confirmados con
  // `agy models` (docs/_arch/verify_antigravity_integration.md), mismo
  // patron que Gemini arriba (Auto + 2 ids reales) -- ids reales, no
  // inventados.
  if (type === 'antigravity') {
    return [
      {
        id: crypto.randomUUID(), providerId, displayName: 'Antigravity Auto', model: '', runtime, enabled: true,
        capabilities: { tools: true, reasoning: true, vision: true, web: true }
      },
      {
        id: crypto.randomUUID(), providerId, displayName: 'Gemini 3.1 Pro (High)', model: 'gemini-3.1-pro-high', runtime, enabled: true,
        capabilities: { tools: true, reasoning: true, vision: true, web: true }
      },
      {
        id: crypto.randomUUID(), providerId, displayName: 'Gemini 3.7 Flash (High)', model: 'gemini-3.7-flash-high', runtime, enabled: true,
        capabilities: { tools: true, reasoning: true, vision: true, web: true }
      }
    ]
  }

  // Fase 15: modelo default = el stealth "Ox Alpha" (gratis, 1M contexto,
  // 128K output, reasoning para coding) que motivo agregar este runtime —
  // https://openrouter.ai/stealth/ox-alpha. El campo "model" queda editable
  // igual que cualquier otro, para apuntar a cualquier otro id de
  // OpenRouter (pago o gratis) sin volver a tocar codigo.
  if (type === 'openrouter') {
    return [{
      id: crypto.randomUUID(), providerId, displayName: 'Ox Alpha (stealth, gratis)', model: 'stealth/ox-alpha', runtime, enabled: true,
      capabilities: { tools: true, reasoning: true, vision: true, web: false }
    }]
  }

  return [{
    id: crypto.randomUUID(), providerId,
    displayName: type === 'foundry' ? 'Nuevo deployment' : 'Nuevo modelo',
    model: '', runtime, enabled: true,
    capabilities: { tools: true, reasoning: true, vision: true, web: false }
  }]
}

/**
 * DeepSeek expone un endpoint compatible con la Anthropic Messages API en
 * /anthropic (ver https://api-docs.deepseek.com/quick_start/agent_integrations/claude_code)
 * — mismo formato que Claude API key (x-api-key + /v1/messages), asi que se
 * modela como provider type:'anthropic' con endpoint propio: reusa
 * sendAnthropicApi() completo (tool-calling, cancelacion, etc.) sin tocar
 * el runtime, cero codigo nuevo del lado del loop de tool-calling.
 */
function newDeepSeekProvider(): ProviderProfile {
  const id = crypto.randomUUID()
  return {
    id,
    name: 'DeepSeek',
    type: 'anthropic',
    authMode: 'api-key',
    endpoint: DEEPSEEK_ANTHROPIC_ENDPOINT,
    apiKey: '',
    enabled: true,
    // Fix: DeepSeek no tiene una sesion CLI detras (no es Claude real) —
    // no puede usar authMode:'subscription' aunque comparta type:'anthropic'
    // (reusa el mismo runtime HTTP). Sin esto, el selector ofrecia
    // "Suscripcion" y elegirla disparaba el login de Claude Code sin que
    // el proveedor real fuera Claude.
    allowSubscription: false,
    models: [
      {
        id: crypto.randomUUID(),
        providerId: id,
        displayName: 'DeepSeek V4 Pro',
        model: 'deepseek-v4-pro',
        runtime: 'anthropic-api',
        enabled: true,
        capabilities: { tools: true, reasoning: true, vision: false, web: false }
      },
      {
        id: crypto.randomUUID(),
        providerId: id,
        displayName: 'DeepSeek V4 Flash',
        model: 'deepseek-v4-flash',
        runtime: 'anthropic-api',
        enabled: true,
        capabilities: { tools: true, reasoning: false, vision: false, web: false }
      }
    ]
  }
}

function newProvider(type: ProviderType, authMode: AuthMode): ProviderProfile {
  const id = crypto.randomUUID()
  return {
    id,
    name: providerName(type),
    type,
    authMode,
    endpoint: type === 'openai'
      ? 'https://api.openai.com/v1'
      // Fase 15: default real de OpenRouter, editable igual que cualquier
      // otro endpoint -- el usuario puede repuntarlo a otro backend
      // Chat-Completions-compatible (Groq, Together, etc.) sin tocar codigo.
      : type === 'openrouter'
        ? 'https://openrouter.ai/api/v1'
        : '',
    apiKey: '',
    enabled: true,
    // Fix: (type, authMode) = ('anthropic', 'api-key') identifica sin
    // ambiguedad al boton "Claude<small>API key / Azure</small>" del grid
    // de "+ Agregar conexion" -- ningun otro call site de newProvider()
    // pasa esta combinacion exacta (Claude Pro usa 'subscription', y
    // DeepSeek arma su ProviderProfile aparte en newDeepSeekProvider(),
    // nunca via esta funcion). Un endpoint custom/Azure no tiene una
    // sesion CLI oficial detras -- no puede usar 'subscription' aunque el
    // usuario la haya usado antes con Claude Pro real. OpenRouter (Fase
    // 15) tampoco: no hay concepto de suscripcion ahi en absoluto, se
    // marca sin condicionar por authMode (el unico boton que crea este
    // type ya manda 'api-key' siempre). Los demas casos no setean el
    // campo (queda undefined, comportamiento igual que antes de este fix).
    ...(type === 'openrouter' || (type === 'anthropic' && authMode === 'api-key') ? { allowSubscription: false } : {}),
    models: defaultModels(id, type, authMode)
  }
}

function parseCodexAccount(raw: unknown): CodexAccountView {
  const root = asRecord(raw)
  const account = asRecord(root.account)
  if (!root.account || Object.keys(account).length === 0) {
    return {
      connected: false,
      detail: root.requiresOpenaiAuth === false
        ? 'Codex no requiere autenticacion OpenAI.'
        : 'Sin sesion ChatGPT.'
    }
  }

  return {
    connected: true,
    email: asString(account.email) || undefined,
    planType: asString(account.planType ?? account.plan_type) || undefined
  }
}

/** Fase Paneles-2a: fallback de 3 niveles, no 2 -- (1) `preferredProviderId`
 *  (el `providerId` del chat activo de ESTE panel, si ya tuvo un turno
 *  real), (2) `settings.activeProviderId` (ya NO "la seleccion activa",
 *  repropuesto como default sugerido de la app para un chat que todavia no
 *  tiene el suyo -- ver docs/_arch/CONTRACT.md), (3) cualquier proveedor
 *  habilitado (fallback que ya existia). Los call sites que no pasan
 *  `preferredProviderId` (bootstrap(), deleteProvider(), selectProvider())
 *  siguen funcionando identico a antes -- caen directo al nivel 2/3. */
function pickProvider(settings: AppSettings, preferredProviderId?: string): ProviderProfile | undefined {
  return settings.providers.find(p => p.id === preferredProviderId && p.enabled)
    ?? settings.providers.find(p => p.id === settings.activeProviderId && p.enabled)
    ?? settings.providers.find(p => p.enabled)
}

/** Mismo criterio que pickProvider(): `preferredModelId` (el del chat
 *  activo de este panel) antes que `appDefaultModelId` (settings.activeModelId,
 *  el default de la app) antes que "cualquiera habilitado". Si
 *  `preferredModelId` pertenece a OTRO proveedor (no `provider`), el
 *  primer find() simplemente no matchea (busca dentro de `provider.models`)
 *  y cae al siguiente nivel sin corromper nada -- no hace falta validar
 *  la pertenencia a mano. */
function pickModel(provider: ProviderProfile | undefined, preferredModelId?: string, appDefaultModelId?: string): ModelProfile | undefined {
  return provider?.models.find(m => m.id === preferredModelId && m.enabled)
    ?? provider?.models.find(m => m.id === appDefaultModelId && m.enabled)
    ?? provider?.models.find(m => m.enabled)
}

function isUnsupportedLocalProvider(provider: ProviderProfile): boolean {
  const endpoint = (provider.endpoint ?? '').toLowerCase()
  const name = provider.name.toLowerCase()
  return endpoint.includes('localhost') ||
    endpoint.includes('127.0.0.1') ||
    endpoint.includes('ollama') ||
    name.includes('ollama')
}

function isUnsupportedLocalModel(model: ModelProfile): boolean {
  const value = `${model.displayName} ${model.model}`.toLowerCase()
  return value.includes('qwen2.5:7b') || value.includes('ollama')
}

/**
 * Mapea el historial completo del chat (recortado solo por
 * IPC_HISTORY_PAYLOAD_CAP, ver comentario arriba) a ConversationMessage[].
 * El techo REAL de cuanto se manda verbatim al modelo lo aplica
 * normalizeHistory() server-side (context-envelope.ts) segun
 * CONTEXT_TOKEN_BUDGET — no es responsabilidad del renderer decidirlo,
 * porque esa decision necesita el watermark de compactacion (solo existe
 * en el proceso main). El resumen persistido (Fase 3) tampoco lo calcula
 * ni lo manda el renderer: ipc-agent.ts lo lee de chat-store.ts por chatId.
 */
function toRuntimeHistory(messages: ChatMessage[]): ConversationMessage[] {
  return messages
    .filter(message => message.text.trim())
    .slice(-IPC_HISTORY_PAYLOAD_CAP)
    .map(message => ({
      role: message.role,
      text: message.text.trim()
    }))
}

function attachmentSummary(attachments: ChatAttachment[]): string {
  if (attachments.length === 0) return ''
  return attachments.map(item => {
    const content = item.text ? `\n${item.text.slice(0, 1200)}` : ''
    return `[archivo:${item.kind}] ${item.name} (${item.mimeType}) ${item.path}${content}`
  }).join('\n\n')
}

function runtimeAttachments(attachments: ChatAttachment[]): ChatAttachment[] {
  return attachments.map(attachment => ({
    id: attachment.id,
    name: attachment.name,
    path: attachment.path,
    mimeType: attachment.mimeType,
    size: attachment.size,
    kind: attachment.kind,
    // Fase 17 Tarea 1: preview (data URL base64 completo) SOLO viaja para
    // adjuntos de imagen -- es lo que permite a los 4 runtimes API armar el
    // bloque de imagen real (Tarea 2, api-agent-runtime.ts). Para
    // adjuntos que no son imagen, preview no aplica (nunca se pobla) y
    // sigue sin mandarse, sin cambio de comportamiento ahi. Segundo
    // chokepoint identico en main: attachments.ts -> runtimeAttachmentView(),
    // que hasta ahora tambien lo descartaba -- sin ese fix en paralelo,
    // este por si solo no alcanza (buildRuntimeContext reconstruye el
    // envelope desde ahi, no desde este payload directamente).
    preview: attachment.kind === 'image' ? attachment.preview : undefined,
    text: attachment.text ? attachment.text.slice(0, 1200) : undefined
  }))
}

function extractMessageImages(text: string): { cleanText: string; images: MessageImage[] } {
  const images: MessageImage[] = []
  let cleanText = text

  cleanText = cleanText.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (_match, alt: string, source: string) => {
    const cleanSource = source.trim().replace(/^["']|["']$/g, '')
    images.push({ id: `${images.length}-${cleanSource}`, alt: alt || 'imagen', source: cleanSource })
    return ''
  })

  cleanText = cleanText.replace(/((?:file:\/\/\/|[A-Za-z]:[\\/]|\\\\)[^\n\r<>"]+\.(?:png|jpe?g|webp|gif|ico))/gi, match => {
    const cleanSource = match.trim().replace(/^`|`$/g, '')
    images.push({ id: `${images.length}-${cleanSource}`, alt: cleanSource.split(/[\\/]/).pop() ?? 'imagen', source: cleanSource })
    return ''
  })

  return { cleanText: cleanText.trim(), images }
}

function AttachmentCard({
  attachment,
  mode,
  onRemove,
  onOpenImage
}: {
  attachment: ChatAttachment
  mode: 'pending' | 'message'
  onRemove?: () => void
  onOpenImage?: (preview: ImagePreviewState) => void
}) {
  const isImage = Boolean(attachment.preview && attachment.kind === 'image')
  // Feature "generacion de imagenes": distincion puramente visual -- ningun
  // otro codigo depende de `origin`, ver comentario en ChatAttachment
  // (shared/types.ts).
  const isGenerated = attachment.origin === 'generated'

  return (
    <div className={`${mode}-attachment attachment-card`}>
      <button
        className={isImage ? 'attachment-preview image' : 'attachment-preview'}
        type="button"
        onClick={() => {
          if (isImage && attachment.preview) {
            onOpenImage?.({ src: attachment.preview, title: attachment.name })
          }
        }}
        disabled={!isImage}
        title={isImage ? 'Abrir imagen' : attachment.name}
      >
        {isImage ? <img src={attachment.preview} alt={attachment.name} /> : <span>{attachment.kind}</span>}
        {isGenerated && <span className="attachment-generated-badge" title="Generada por IA">✦ IA</span>}
      </button>
      <div className="attachment-meta">
        <strong>{attachment.name}</strong>
        <small>{isGenerated ? `${attachment.kind.toUpperCase()} · GENERADA` : attachment.kind.toUpperCase()}</small>
      </div>
      {onRemove && (
        <button className="attachment-remove" title="Quitar adjunto" onClick={onRemove} type="button">
          x
        </button>
      )}
    </div>
  )
}

function ChatMessageView({
  message,
  onOpenImage
}: {
  message: ChatMessage
  onOpenImage: (preview: ImagePreviewState) => void
}) {
  const parsed = useMemo(() => extractMessageImages(message.text), [message.text])
  const [resolvedImages, setResolvedImages] = useState<Record<string, string>>({})

  useEffect(() => {
    let cancelled = false
    async function resolveImages(): Promise<void> {
      const entries = await Promise.all(parsed.images.map(async image => {
        if (/^(data:|https?:|blob:)/i.test(image.source)) return [image.id, image.source] as const
        try {
          const preview = await window.universalAgent.previewImagePath(image.source)
          return [image.id, preview] as const
        } catch {
          return [image.id, ''] as const
        }
      }))
      if (!cancelled) {
        setResolvedImages(Object.fromEntries(entries.filter(([, value]) => Boolean(value))))
      }
    }
    void resolveImages()
    return () => { cancelled = true }
  }, [parsed.images])

  // Rediseño real (docs/_arch/verify_image_inline_render_design.md):
  // mismo criterio que AttachmentCard ya calculaba internamente
  // (isImage = kind==='image' && preview) movido un nivel mas arriba --
  // CUALQUIER adjunto imagen (generada o subida a mano por el usuario,
  // sin distincion de origin, decision explicita del usuario) se
  // renderiza grande e inline reusando el MISMO <img>/clases CSS que ya
  // usaba parsed.images, en vez de la tarjeta chica de AttachmentCard.
  // Sin ningun badge/marca sobre la imagen grande (decision explicita).
  // El resto de adjuntos (no-imagen, o imagen sin preview real) sigue por
  // AttachmentCard tal cual, sin ningun cambio.
  const imageAttachments = (message.attachments ?? []).filter(attachment => attachment.kind === 'image' && attachment.preview)
  const otherAttachments = (message.attachments ?? []).filter(attachment => !(attachment.kind === 'image' && attachment.preview))

  return (
    <>
      {otherAttachments.length > 0 && (
        <div className="message-attachments">
          {otherAttachments.map(attachment => (
            <AttachmentCard
              key={attachment.id}
              attachment={attachment}
              mode="message"
              onOpenImage={onOpenImage}
            />
          ))}
        </div>
      )}
      {imageAttachments.length > 0 && (
        <div className="rendered-images">
          {imageAttachments.map(attachment => (
            <button
              key={attachment.id}
              className="rendered-image-btn"
              onClick={() => onOpenImage({ src: attachment.preview!, title: attachment.name })}
              type="button"
            >
              <img src={attachment.preview} alt={attachment.name} />
            </button>
          ))}
        </div>
      )}
      {parsed.images.length > 0 && (
        <div className="rendered-images">
          {parsed.images.map(image => (
            resolvedImages[image.id]
              ? (
                <button
                  key={image.id}
                  className="rendered-image-btn"
                  onClick={() => onOpenImage({ src: resolvedImages[image.id], title: image.alt })}
                  type="button"
                >
                  <img src={resolvedImages[image.id]} alt={image.alt} />
                </button>
              )
              : <div key={image.id} className="image-missing">{image.source}</div>
          ))}
        </div>
      )}
      {parsed.cleanText}
    </>
  )
}

/**
 * Fase Paneles-2b: props de <ChatPanel> — 3 grupos, mismo criterio de la
 * investigacion (verify_panels_scope.md, Paneles-2b Tarea 2): identidad
 * (panelId/chatId, controlados por el contenedor — un panel NUNCA decide
 * por si mismo que chat mostrar, ver mas abajo), datos compartidos de solo
 * lectura (settings/chatSessions/chats/defaultWorkspace, viven en App()),
 * y callbacks hacia el contenedor para mutar estado compartido o pedir un
 * overlay global.
 */
interface ChatPanelProps {
  panelId: string
  /** PIEZA 2 de la numeracion visual (docs/_arch/verify_panel_orchestrator.md):
   *  posicion 1-based de ESTE panel en `openPanels` al momento de renderizar
   *  (App() pasa `index + 1` desde el .map() que ya recorre ese array en el
   *  mismo orden que el grid visual — ver el call site). Puramente visual,
   *  eje DISTINTO de "principal" (Pieza 1, identidad de chat) — un panel
   *  puede mostrar "2" aca y aun asi ser el que tiene send_to_window
   *  habilitado, si ese es el que resulta ser el chat principal. */
  panelIndex: number
  chatId: string
  chatSessions: ChatSession[]
  setChatSessions: Dispatch<SetStateAction<ChatSession[]>>
  chats: Record<string, ChatMessage[]>
  setChats: Dispatch<SetStateAction<Record<string, ChatMessage[]>>>
  settings: AppSettings
  defaultWorkspace: { path: string; name: string } | null
  /** readiness() (mas abajo) necesita saber si hay sesion ChatGPT/Claude
   *  Code/Antigravity CLI reales -- viven en App() (Configuracion), no en
   *  el panel. */
  codexAccountConnected: boolean
  cliStatus: { codex?: CliStatus; claude?: CliStatus; antigravity?: CliStatus }
  isFocused: boolean
  canClose: boolean
  /** Fase Paneles-2b, acotado en Fase 22c (docs/_arch/verify_fase22c_disconnect_scope_2026.md):
   *  actualizado por App() en cada accion que cambia el catalogo (agregar/
   *  borrar/togglear proveedor o modelo, sincronizar Codex, editar una
   *  conexion). `seq` sube en cada cambio real (mismo mecanismo de deteccion
   *  "algo cambio" que antes era el nonce puro); `providerId` acota el
   *  alcance: `null` = cambio genuinamente global (logout de cuenta Codex,
   *  borrado de una carpeta raiz -- siguen desconectando TODOS los paneles
   *  a proposito, sin cambios de comportamiento; el import de q_config.yaml
   *  que antes tambien disparaba `null` aca se retiro por completo, ver
   *  settings-provisioning.ts), un id real = SOLO los paneles cuyo `activeChat.
   *  providerId` coincide se desconectan -- el resto sigue conectado sin
   *  interrupcion (ver CONTRACT.md). */
  catalogChangeSignal: { seq: number; providerId: string | null }
  onFocus: () => void
  onClose: () => void
  onAddPanelForThisChat: () => void
  onOpenImage: (preview: ImagePreviewState) => void
  onContextMenuRequest: (menu: ContextMenuState) => void
  onWorkspaceConnected: (path: string) => void
  onStatusChange: (panelId: string, status: PanelStatus) => void
  onApprovalChange: (panelId: string, handle: ApprovalHandle | null) => void
  onToolApprovalChange: (panelId: string, handle: ToolApprovalHandle | null) => void
  /** Fase Paneles-3: no-null solo mientras este panel tiene un pedido de
   *  auto-open+connect pendiente (ver handlePanelOpenAndConnectRequest()
   *  en App()) -- confirmado en la investigacion (Tarea 1) que ningun
   *  ChatPanel se conecta solo al montarse, asi que este es el UNICO
   *  disparador real de "conectate automaticamente" que existe. Distinto
   *  cada vez (un `requestId` fresco por pedido) para que el useEffect que
   *  lo escucha dispare de nuevo si, en algun momento futuro, el mismo
   *  panel reusado recibe un segundo pedido. */
  autoConnectRequestId: string | null
  onAutoConnectResult: (success: boolean, error?: string) => void
  /** Fix real (Hallazgo 1, menu de modelo): "Configurar modelos y
   *  cuentas..." (dentro de .model-menu) solo cerraba el menu -- nunca
   *  tuvo forma de abrir Settings, `settingsOpen`/`setSettingsOpen` viven
   *  en App() y nunca se pasaban hacia aca (confirmado con git show HEAD,
   *  gap preexistente, sin relacion al fix del portal). Opcional, mismo
   *  criterio que el resto de esta interfaz -- sin este callback, el
   *  boton sigue cerrando el menu igual, sin fallar. */
  onOpenSettings?: () => void
  /** Espacio cubico (K1): el panel no esta plano y de frente (gira, esta de costado o en la vista general). Su
   *  rectangulo en pantalla no es real: las vistas nativas (navegador, DeepSeek) se sacan hasta que vuelva. */
  spatialTransformed?: boolean
  /** Espacio cubico (K2, D3): el panel no esta en la cara de frente (o el cubo esta en la vista general). Main lo
   *  trata como desenganchado: apaga el control de escritorio, el navegador y la confianza, y oculta DeepSeek. */
  spatiallyHidden?: boolean
  /** Q1 (docs/_experiments/cubic-interface/Q1.md): 'q' = el chat de Q en el globo de la mascota. Oculta los controles
   *  del taller (workspace, sandbox, modo plan, control de escritorio, adjuntos, menu de modelo). */
  variant?: 'q' | 'lab'
  /** Q2: abre (o enfoca) el chat del taller de una tarjeta "Ver en el panel". */
  onOpenChat?: (chatId: string) => void
  /** VZ3: la conversacion por voz es de la ventana (App) y le habla a un chat por vez. */
  conversation: Conversation
  /** VZ3: la conversacion le habla a este chat (su indicador, su lectura, su Escape). */
  isVoiceTarget: boolean
  /** VZ3: el boton de conversacion de este composer (prende, pasa la conversacion aca o la apaga). */
  onConversationPress: () => void
  /** VZ3: registra este chat como destino posible de la voz (null al desmontar). */
  registerVoiceTarget: (panelId: string, handle: { current: VoiceTarget | null } | null) => void
}

/**
 * Fase Paneles-2b: "una conversacion" real, extraida del bloque de JSX que
 * ya estaba limpiamente delimitado (`<section className="chat">`, ver
 * verify_panels_scope.md Paneles-2b Tarea 1) mas todo el estado/logica que
 * la investigacion de Paneles-2 ya habia clasificado "de CADA PANEL".
 *
 * Decisiones de diseño tomadas DURANTE esta implementacion, no ancitipadas
 * en la investigacion (documentadas en CONTRACT.md, no solo aca):
 * - `chatId` es un PROP controlado por App() — el panel nunca decide por
 *   si mismo "que chat muestro ahora". Esto simplifica activeProject a un
 *   valor puramente DERIVADO (buscar en `settings`/`chatSessions` el
 *   workspace de `activeChat`), eliminando el estado `activeProject`
 *   propio que Paneles-2 habia clasificado como necesario -- ya no hace
 *   falta: no hay ninguna ventana de "todavia no coincide" entre elegir un
 *   proyecto y que activeChat lo refleje, porque el contenedor decide el
 *   chatId FINAL antes de que este componente lo vea.
 * - `chats` (cache de mensajes) pasa a ser compartido (prop), no propio de
 *   cada panel -- Paneles-2 lo habia marcado "de CADA PANEL" pero
 *   bootstrap() carga TODOS los mensajes de TODOS los chats de una sola
 *   vez (shell-level); duplicarlo por panel multiplicaria memoria sin
 *   ningun beneficio real bajo la regla de "mismo chat nunca en 2 paneles"
 *   (cada chatId solo lo consume un panel a la vez de todos modos).
 */
function ChatPanel(props: ChatPanelProps) {
  const {
    panelId,
    panelIndex,
    chatId,
    chatSessions,
    setChatSessions,
    chats,
    setChats,
    settings,
    defaultWorkspace,
    codexAccountConnected,
    cliStatus,
    isFocused,
    canClose,
    catalogChangeSignal,
    onFocus,
    onClose,
    onAddPanelForThisChat,
    onOpenImage,
    onContextMenuRequest,
    onWorkspaceConnected,
    onStatusChange,
    onApprovalChange,
    onToolApprovalChange,
    autoConnectRequestId,
    onAutoConnectResult,
    onOpenSettings,
    spatialTransformed = false,
    spatiallyHidden = false,
    variant,
    onOpenChat,
    conversation,
    isVoiceTarget,
    onConversationPress,
    registerVoiceTarget
  } = props
  const isQ = variant === 'q'
  // L5: el analista del laboratorio usa la misma presentacion recortada que Q (sin controles del taller).
  const isAssistant = variant === 'q' || variant === 'lab'

  const api = useMemo(() => window.universalAgent.forPanel(panelId), [panelId])

  const [pendingAttachments, setPendingAttachments] = useState<ChatAttachment[]>([])
  const [dragActive, setDragActive] = useState(false)
  const [prompt, setPrompt] = useState('')
  const [agentState, setAgentState] = useState<AgentState>('idle')
  const [agentRuntime, setAgentRuntime] = useState('')
  const [agentError, setAgentError] = useState('')
  const [modelMenuOpen, setModelMenuOpen] = useState(false)
  const [expandedProviderId, setExpandedProviderId] = useState<string | null>(null)
  // Fix real (bug reportado: menu de modelo no se desplegaba, ver
  // main.css -> .panel-header-actions): .model-menu se renderiza via
  // React Portal directo a document.body (mas abajo) en vez de anidado
  // dentro de .panel-header-actions -- sale del arbol DOM de ese
  // contenedor por completo, asi que su overflow-y:hidden (real, a
  // proposito, para el scroll horizontal del cluster de botones) nunca
  // puede recortarlo. modelBtnRef mide la posicion real del boton al
  // abrir (getBoundingClientRect(), pixeles reales de viewport) --
  // position:fixed no seria relativo a .model-anchor como el
  // position:absolute de antes, necesita coordenadas explicitas.
  const modelBtnRef = useRef<HTMLButtonElement>(null)
  const [modelMenuPos, setModelMenuPos] = useState<{ top: number; right: number } | null>(null)
  const [sandbox, setSandbox] = useState<SandboxMode>('workspace-write')
  const [effort, setEffort] = useState<string>('')
  // "Modo plan" (docs/_arch/verify_plan_mode_design.md, Tarea 4): NO
  // persistido en DB, mismo criterio exacto que sandbox/effort de arriba --
  // planModeActive/planModeEnforced reflejan el estado REAL de la sesion
  // (main, via onPlanModeChanged), no una eleccion local que se manda por
  // turno. planModeEnforcedDraft es la sub-opcion elegida ANTES de activar
  // (el checkbox "Forzar solo lectura" solo importa en el momento de
  // activar -- enablePlanMode() recibe ese valor una sola vez).
  const [planModeActive, setPlanModeActive] = useState(false)
  const [planModeEnforced, setPlanModeEnforced] = useState(false)
  const [planModeEnforcedDraft, setPlanModeEnforcedDraft] = useState(false)
  const [agentEvents, setAgentEvents] = useState<string[]>([])
  const [debugOpen, setDebugOpen] = useState(false)
  const [approval, setApproval] = useState<Approval | null>(null)
  // E3.1: una COLA, no un lugar: las sub-tareas en segundo plano de este chat pueden pedir varias a la vez. Se muestra
  // la primera; las demas esperan (nunca se pisan ni se pierden).
  const [toolApprovals, setToolApprovals] = useState<ToolApprovalRequest[]>([])
  const toolApproval = toolApprovals[0] ?? null
  const [toolApprovalTrust, setToolApprovalTrust] = useState(false)
  const [toolTrustActive, setToolTrustActive] = useState(false)
  // Familia A (computer use, docs/_arch/verify_computer_use_security_model.md)
  // -- mismo patron exacto que toolTrustActive: reflejo local del estado
  // real de sesion (main), sincronizado via onComputerUseChanged.
  const [computerUseActive, setComputerUseActive] = useState(false)
  // Navegador embebido (docs/_arch/verify_embedded_browser_design.md) --
  // mismo patron exacto que computerUseActive de arriba.
  const [browserControlActive, setBrowserControlActive] = useState(false)
  const [toolStatus, setToolStatus] = useState('')
  const [turnActive, setTurnActive] = useState(false)
  const [turnElapsedSeconds, setTurnElapsedSeconds] = useState(0)
  const [turnTokens, setTurnTokens] = useState<number | null>(null)
  const [turnSteps, setTurnSteps] = useState<string[]>([])
  const turnStepsRef = useRef<string[]>([])
  /** Boton real "ir al final" (mismo patron que Claude.ai) -- .messages es
   *  el contenedor real con scroll propio (overflow-y:auto, main.css) del
   *  historial de ESTE panel puntual, independiente del de otros paneles.
   *  Umbral de 120px (no 0 exacto) -- deja margen real para que el boton no
   *  parpadee al estar "casi" al final por un redondeo de sub-pixel. */
  const messagesRef = useRef<HTMLDivElement>(null)
  const [showScrollToBottom, setShowScrollToBottom] = useState(false)
  const SCROLL_TO_BOTTOM_THRESHOLD_PX = 120
  function checkScrollToBottomVisibility(): void {
    const el = messagesRef.current
    if (!el) return
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight
    setShowScrollToBottom(distanceFromBottom > SCROLL_TO_BOTTOM_THRESHOLD_PX)
  }
  function scrollToBottom(): void {
    messagesRef.current?.scrollTo({ top: messagesRef.current.scrollHeight, behavior: 'smooth' })
  }

  /**
   * Navegador embebido (docs/_arch/verify_embedded_browser_design.md,
   * Tarea 4): la `WebContentsView` real NO es un nodo de React -- es una
   * capa nativa que main posiciona con `setBounds()` sobre coordenadas de
   * pantalla reales. Este `<div>` (renderizado mas abajo, dentro de
   * `.chat`, solo mientras `browserControlActive`) es el placeholder que
   * el ResizeObserver mide -- mismo sistema de coordenadas que la ventana
   * (confirmado real en la investigacion: `getBoundingClientRect()` del
   * renderer y `setBounds()` del lado de main comparten origen, sin
   * transformacion). Reporta en cada resize real -- cubre mount, cambio de
   * MAX_PANELS/cantidad de paneles abiertos, resize de la ventana, todo
   * junto, sin necesitar un listener separado por cada causa posible.
   */
  // Espacio cubico (K2, D3): main sabe si este panel esta de frente. attachPanelToChat() lo vuelve a "visible", asi
  // que attachToChat() lo repite si el panel esta en otra cara (ver spatiallyHiddenRef ahi).
  const spatiallyHiddenRef = useRef(spatiallyHidden)
  spatiallyHiddenRef.current = spatiallyHidden
  useEffect(() => {
    void api.setSpatialVisibility(!spatiallyHidden)
  }, [api, spatiallyHidden])

  const browserContainerRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!browserControlActive) return
    const el = browserContainerRef.current
    if (!el) return
    const report = (): void => {
      // Espacio cubico (K1): bajo una transformacion 3D, getBoundingClientRect() es el rectangulo PROYECTADO, no el
      // panel: la vista nativa quedaria mal ubicada y los clicks caerian en otro lado. Se saca de la pantalla mientras
      // gira hacia el frente. Si el panel deja de estar de frente, main apaga el navegador y destruye la vista (K2).
      if (spatialTransformed) {
        void api.setBrowserViewBounds({ x: -20000, y: -20000, width: 1, height: 1 })
        return
      }
      const rect = el.getBoundingClientRect()
      void api.setBrowserViewBounds({ x: rect.x, y: rect.y, width: rect.width, height: rect.height })
    }
    report()
    const observer = new ResizeObserver(report)
    observer.observe(el)
    return () => observer.disconnect()
  }, [browserControlActive, spatialTransformed])
  function pushTurnStep(step: string): void {
    turnStepsRef.current = [...turnStepsRef.current, step]
    setTurnSteps(turnStepsRef.current)
  }
  function resetTurnSteps(): void {
    turnStepsRef.current = []
    setTurnSteps([])
  }
  /** Cola real de UN mensaje (Tema 1, docs/_arch/verify_message_queue_and_chat_switch_design.md):
   *  mientras hay un turno en curso, un envio nuevo NO se rechaza -- se guarda aca y se manda
   *  solo cuando el turno actual termine (turnActive pasa a false), via el efecto mas abajo que
   *  reacciona a esa transicion. Un solo slot, no una lista real -- mandar de nuevo mientras ya
   *  hay algo encolado REEMPLAZA el contenido (decision explicita del diseno: el ultimo mensaje
   *  que el usuario quiso mandar es el que se manda). queuedMessageRef espeja el estado para
   *  leerlo fresco desde el efecto de flush, mismo patron que turnStepsRef/activeChatIdRef de
   *  arriba (el efecto solo depende de [turnActive], no de [queuedMessage], para no reflushear
   *  cada vez que el usuario edita el contenido encolado). */
  const [queuedMessage, setQueuedMessage] = useState<{ text: string; attachments: ChatAttachment[] } | null>(null)
  const queuedMessageRef = useRef<{ text: string; attachments: ChatAttachment[] } | null>(null)
  useEffect(() => { queuedMessageRef.current = queuedMessage }, [queuedMessage])
  /** Espejo de turnActive para el efecto de flush de abajo -- solo importa la TRANSICION
   *  true->false, no el valor en si (que ya vive en el propio turnActive/estado de React). */
  const wasTurnActiveRef = useRef(false)
  const [expandedSteps, setExpandedSteps] = useState<Set<string>>(new Set())
  // Feedback visual del boton "Copiar" por mensaje (docs/_arch/
  // verify_message_actions_design.md, ajuste pedido por el usuario tras la
  // 1ra pasada): id del mensaje cuyo boton debe mostrar el check momentaneo
  // -- se limpia solo con un timeout, mismo criterio simple que el resto
  // del estado transitorio de este panel (sin necesitar ninguna libreria).
  const [copiedMessageId, setCopiedMessageId] = useState<string | null>(null)
  const copiedMessageTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  // Voz, VZ1: lo dictado entra en el borrador, en la posicion del cursor, editable. Nunca se envia solo. Si el
  // panel deja de estar de frente, el dictado en curso se descarta (el microfono no queda abierto atras).
  function insertSpokenText(text: string): void {
    const element = textareaRef.current
    const draft = element?.value ?? ''
    const next = insertDictation(draft, element?.selectionStart ?? draft.length, element?.selectionEnd ?? draft.length, text)
    setPrompt(next.value)
    requestAnimationFrame(() => {
      const target = textareaRef.current
      if (!target) return
      target.focus()
      target.setSelectionRange(next.caret, next.caret)
    })
  }
  const dictation = useDictation(insertSpokenText, spatiallyHidden)
  /** VZ2: el turno en curso se cancelo (boton Detener o "detener" por voz): su respuesta a medias no se lee. */
  const turnCancelledRef = useRef(false)
  const activeChatIdRef = useRef(chatId)
  const assistantOutputSeenRef = useRef(false)
  // E1.2 (docs/_arch/evolucion/CONTRACT_E1_EJECUCION_CONFIABLE.md §3.1): id de respaldo del mensaje del asistente
  // cuando un evento no trae ninguno -- uno por TURNO, nunca reutilizado. Reemplaza la constante 'assistant-current'
  // (el mismo id en todos los turnos y en todos los chats: con la clave global de chat_messages, un turno pisaba
  // el mensaje de otro) y `assistant-turn-${Date.now()}`.
  const fallbackMessageIdRef = useRef<string | null>(null)
  const fallbackMessageId = (): string => (fallbackMessageIdRef.current ??= `msg_${crypto.randomUUID()}`)
  // E5.3: ejecucion en curso que mando el telefono (run/started con source 'phone'); su run/finished cierra el turno.
  const phoneRunIdRef = useRef<string | null>(null)
  // E1.5 (docs/_arch/evolucion/CONTRACT_E1_EJECUCION_CONFIABLE.md §3.3): deduplicacion por `eventSeq` y cola de los
  // eventos que llegan mientras se espera la foto de un attach (src/shared/session-event-gate.ts). Una sola instancia
  // por panel: los listeners se registran una vez (efecto de [panelId]) y la usan siempre.
  const eventGateRef = useRef<SessionEventGate | null>(null)
  const eventGate = (): SessionEventGate => (eventGateRef.current ??= new SessionEventGate())
  const pendingTurnTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // Fix 1 real (docs/_arch/verify_watchdog_and_reconnect_ux_design.md):
  // timer SEPARADO del watchdog normal (pendingTurnTimerRef) -- nunca se
  // pausa ni se resetea por actividad intermedia (tool calls reales en
  // curso), red de seguridad absoluta si una tool call real nunca emite
  // su resultado ('done'). Ver startTurnWatch()/clearTurnWatch().
  const backstopTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  /** Fix 2 real (docs/_arch/verify_watchdog_and_reconnect_ux_design.md):
   *  bug real encontrado en la VERIFICACION en vivo de este mismo fix, no
   *  anticipado en el diseño -- fireTurnTimeout() pone agentState en
   *  'error', pero cancelAgent() (disparado ahi mismo) puede desencadenar
   *  un evento REAL turn/cancelled o turn/completed que llega poco despues
   *  y pisa agentState de vuelta a 'connected' incondicionalmente (mismo
   *  codigo preexistente de esos 2 handlers, sin cambios -- fuera de
   *  alcance tocarlos). Confirmado real con la app corriendo: agentState
   *  volvia a 'connected' antes de que el usuario reintentara, así que
   *  sendPrompt()/runTurn() NUNCA reconectaban. Esta bandera es la señal
   *  real de "hace falta reconectar", independiente de a donde termine
   *  agentState -- ningun otro codigo la toca, asi que ninguna carrera
   *  con turn/cancelled/turn/completed puede pisarla. */
  const forceReconnectRef = useRef(false)
  const turnStartRef = useRef<number | null>(null)
  const lastConnectedWorkspaceRef = useRef<string | undefined>(undefined)
  const catalogChangeSignalRef = useRef(catalogChangeSignal)

  const activeChat = chatSessions.find(chat => chat.id === chatId) ?? chatSessions[0] ?? generalChatSession()
  // Voz, VZ2/VZ3: este chat como destino de la conversacion (que vive en App y le habla al chat de frente). Lo dicho
  // entra al composer como el dictado y se manda con el MISMO envio que Enviar (encola si hay un turno); "detener" usa
  // el MISMO Detener. Con una aprobacion pendiente nada se manda solo: la voz no aprueba. Las funciones se renuevan en
  // cada render: la conversacion siempre usa las del momento.
  const voiceTargetRef = useRef<VoiceTarget | null>(null)
  voiceTargetRef.current = {
    panelId,
    chatId: activeChat.id,
    title: isQ ? 'Q' : variant === 'lab' ? 'Analista del laboratorio' : activeChat.title,
    turnActive,
    approvalPending: Boolean(approval || toolApproval),
    readComposer: () => ({ text: textareaRef.current?.value ?? prompt, attachments: pendingAttachments.length }),
    insertText: insertSpokenText,
    submit: () => void sendPrompt(),
    cancelTurn: () => cancelAgent()
  }
  useEffect(() => {
    registerVoiceTarget(panelId, voiceTargetRef)
    return () => registerVoiceTarget(panelId, null)
  }, [panelId, registerVoiceTarget])
  const activeProvider = useMemo(
    () => pickProvider(settings, activeChat.providerId),
    [settings, activeChat.providerId]
  )
  const activeModel = useMemo(
    () => pickModel(activeProvider, activeChat.modelId, settings.activeModelId),
    [activeProvider, activeChat.modelId, settings.activeModelId]
  )
  const effortOptions = useMemo((): readonly string[] | null => {
    if (!activeModel) return null
    if (activeModel.runtime === 'claude-cli') return CLAUDE_EFFORT_LEVELS
    if (activeModel.runtime === 'deepseek-pwa') return DEEPSEEK_PWA_EFFORT_LEVELS
    if (
      (activeModel.runtime === 'codex-subscription' || activeModel.runtime === 'codex-api') &&
      activeModel.reasoningLevels?.length
    ) {
      return activeModel.reasoningLevels
    }
    return null
  }, [activeModel])
  useEffect(() => {
    setEffort('')
  }, [activeModel?.id])
  /** EXPERIMENTAL DeepSeek PWA -- "Ver DeepSeek" (opcion b confirmada): la UI de chat de Amatista sigue siendo la
   *  principal; este flag muestra la vista REAL de la PWA en el panel (mismo mecanismo de bounds que el navegador
   *  embebido). Se abre sola cuando DeepSeek pide login/captcha (evento deepseek-pwa/needsHuman). */
  const [deepseekViewShown, setDeepseekViewShown] = useState(false)
  const isDeepSeekPwa = activeModel?.runtime === 'deepseek-pwa'
  const deepseekContainerRef = useRef<HTMLDivElement>(null)
  useEffect(() => { setDeepseekViewShown(false) }, [chatId, activeModel?.id])
  useEffect(() => {
    // Espacio cubico (K1/K2): misma regla que el navegador; si el panel no esta de frente, main ademas la oculta.
    if (!deepseekViewShown || !isDeepSeekPwa || spatialTransformed) return
    const el = deepseekContainerRef.current
    if (!el) return
    const report = (): void => {
      const rect = el.getBoundingClientRect()
      void api.setDeepseekPwaView({ x: rect.x, y: rect.y, width: rect.width, height: rect.height })
    }
    report()
    const observer = new ResizeObserver(report)
    observer.observe(el)
    return () => { observer.disconnect(); void api.setDeepseekPwaView(null) }
  }, [deepseekViewShown, isDeepSeekPwa, agentState, spatialTransformed])

  const currentMessages = chats[activeChat.id] ?? []
  const activeWorkspacePath = activeChat.workspacePath
  const activeWorkspaceName = activeChat.workspaceName

  // Boton "ir al final": recalcula tras cualquier cambio real que pueda
  // mover scrollHeight (mensaje nuevo, streaming de texto, pasos de tool
  // call en vivo) -- un <div> con overflow-y:auto NUNCA se auto-scrollea
  // solo al crecer su contenido (confirmado: no hay ningun mecanismo de
  // auto-scroll en esta app hoy), asi que la distancia real al final
  // cambia con cada mensaje sin que dispare ningun evento 'scroll' nativo
  // -- hace falta recalcular a mano en cada commit relevante.
  useEffect(() => {
    checkScrollToBottomVisibility()
  }, [currentMessages.length, turnSteps.length, turnActive, toolStatus])

  function setMessagesFor(workspace: string, updater: (current: ChatMessage[]) => ChatMessage[]): void {
    setChats(current => ({ ...current, [workspace]: updater(current[workspace] ?? []) }))
  }

  /** Fase Paneles-2a (fix real, encontrado por CDP en Tarea 5 Caso 2):
   *  `activeProvider`/`activeModel` son el estado CONECTADO de ESTE panel
   *  ahora mismo -- solo son la fuente correcta de providerId/modelId
   *  cuando `chat` ES de verdad el chat activo (mismo id) Y ese chat
   *  todavia no tiene su propio valor guardado. `chat.providerId ?? ...`
   *  prioriza lo que el chat YA tiene (nunca lo pisa con un valor ajeno);
   *  si no tiene nada Y es de verdad el chat activo, recien ahi usa la
   *  sesion conectada real. */
  function ensureStoredChat(chat: ChatSession = activeChat): void {
    const providerId = chat.providerId ?? (chat.id === activeChat.id ? activeProvider?.id : undefined)
    const modelId = chat.modelId ?? (chat.id === activeChat.id ? activeModel?.id : undefined)
    void window.universalAgent.ensureChatSession({
      id: chat.id,
      title: chat.title,
      workspacePath: chat.workspacePath,
      workspaceName: chat.workspaceName,
      providerId,
      modelId,
      runtime: agentRuntime
    })
    const updatedAt = new Date().toISOString()
    setChatSessions(current => current.map(item =>
      item.id === chat.id ? { ...item, updatedAt, providerId, modelId } : item
    ))
  }

  /** Fase Paneles-2a: fija provider/model para el CHAT ACTIVO de este panel
   *  -- ya no un valor unico de AppSettings compartido por toda la app. */
  function setActiveChatModel(providerId: string, modelId: string | undefined): void {
    const chat = activeChat
    setChatSessions(current => current.map(item =>
      item.id === chat.id ? { ...item, providerId, modelId } : item
    ))
    void window.universalAgent.ensureChatSession({
      id: chat.id,
      title: chat.title,
      workspacePath: chat.workspacePath,
      workspaceName: chat.workspaceName,
      providerId,
      modelId,
      runtime: agentRuntime
    })
    // Mascota Q (decorativa): unico punto real donde el usuario cambia de
    // proveedor/modelo (selectProvider()/selectModel(), ambos delegan aca) --
    // acento de marca del aro/lente, ver mascotModelName()/window.Mascot
    // arriba del archivo.
    const provider = settings.providers.find(item => item.id === providerId)
    if (provider) window.Mascot?.setModel(mascotModelName(provider.type))
  }

  /** Mensajeria entre ventanas, Paso 3, Tarea 5: consumidor real de
   *  'chat:incomingMessage' -- agrega el mensaje al chat correspondiente y
   *  bumpea el orden del sidebar, mismo criterio que ensureStoredChat()
   *  para el bump local. */
  function handleIncomingMessage(raw: unknown): void {
    const record = typeof raw === 'object' && raw !== null ? raw as Record<string, unknown> : null
    const incomingChatId = record && typeof record.chatId === 'string' ? record.chatId : ''
    const id = record && typeof record.id === 'string' ? record.id : ''
    if (!incomingChatId || !id) return
    const role = record?.role === 'user' || record?.role === 'assistant' || record?.role === 'system'
      ? record.role
      : 'assistant'
    const message = toChatMessage({
      id,
      role,
      text: typeof record?.text === 'string' ? record.text : '',
      crossWindow: record?.crossWindow as CrossWindowMeta | undefined
    })
    // E1.5: el mismo mensaje puede estar ya en la foto del attach (se lee de la base); nunca se agrega dos veces.
    setMessagesFor(incomingChatId, current => current.some(item => item.id === id) ? current : [...current, message])
    const updatedAt = new Date().toISOString()
    setChatSessions(current => current.map(item => item.id === incomingChatId ? { ...item, updatedAt } : item))
  }

  function persistChatMessage(chatIdForMessage: string, message: ChatMessage): void {
    void window.universalAgent.saveChatMessage({
      id: message.id,
      chatId: chatIdForMessage,
      role: message.role,
      text: message.text,
      attachments: message.attachments,
      providerId: activeProvider?.id,
      modelId: activeModel?.id,
      runtime: agentRuntime,
      toolSteps: message.toolSteps
    }).catch(error => {
      // E1.2: main rechaza un id que ya pertenece a otro chat (antes lo pisaba en silencio); queda registrado.
      console.error('[amatista] no se pudo guardar el mensaje', message.id, error)
    })
  }

  function appendAssistantMessage(
    workspace: string,
    itemId: string,
    text: string,
    mode: 'append' | 'replace' = 'append',
    toolSteps?: string[],
    attachments?: ChatAttachment[],
    /** false SOLO para deltas de streaming real (item/agentMessage/delta de runtimes no-Codex): un fragmento de
     *  texto NO es el fin del turno. Bug real encontrado verificando DeepSeek PWA: con endsTurn implicito el boton
     *  "Detener" desaparecia con el PRIMER delta mientras el texto seguia llegando. Los runtimes API/CLI no lo
     *  notaban (mandan un unico delta seguido de turn/completed, que sigue cerrando el turno como siempre). */
    endsTurn = true
  ): void {
    const normalizedText = text.trim()
    if (!normalizedText) return

    assistantOutputSeenRef.current = true
    if (endsTurn) clearTurnWatch()
    setMessagesFor(workspace, current => {
      const lastAssistant = [...current].reverse().find(message => message.role === 'assistant')
      if (
        mode === 'replace' &&
        lastAssistant &&
        lastAssistant.text.trim() === normalizedText &&
        lastAssistant.id !== itemId
      ) {
        return current
      }

      const index = current.findIndex(message => message.id === itemId)

      if (index < 0) {
        // E1.5: la salida del turno la guarda main (turn-output.ts, mismo id); la interfaz solo la muestra.
        const created: ChatMessage = {
          id: itemId,
          role: 'assistant',
          text: normalizedText,
          toolSteps,
          attachments
        }
        return [...current, created]
      }

      const copy = [...current]
      copy[index] = {
        ...copy[index],
        text:
          mode === 'append'
            ? copy[index].text + text
            : normalizedText,
        toolSteps: toolSteps ?? copy[index].toolSteps,
        // Feature "generacion de imagenes": mismo criterio que toolSteps de
        // arriba -- si esta llamada no trae attachments (ej. el
        // turn/completed final con params vacios), conserva los que ya
        // tenia el mensaje (los de la delta anterior), nunca los pisa con
        // undefined.
        attachments: attachments ?? copy[index].attachments
      }

      return copy
    })
  }

  function appendSystemMessage(
    workspace: string,
    text: string,
    // E1.4/E1.5: id que manda main cuando el aviso ya lo guardo el (eventos del agente): solo se muestra. Sin id, el
    // aviso es de la propia interfaz (vigilancia del turno, avisos al conectar) y lo guarda ella.
    id?: string
  ): void {
    const message: ChatMessage = {
      id: id || crypto.randomUUID(),
      role: 'system',
      text
    }
    if (!id) persistChatMessage(workspace, message)
    setMessagesFor(workspace, current => current.some(item => item.id === message.id) ? current : [...current, message])
  }

  /** E1.5: todo evento de sesion pasa por la puerta (descarta lo ya aplicado, encola durante un attach). */
  function gateSessionEvent(raw: unknown, apply: () => void): void {
    eventGate().offer(raw, apply)
  }

  function clearTurnWatch(): void {
    if (pendingTurnTimerRef.current) {
      clearTimeout(pendingTurnTimerRef.current)
      pendingTurnTimerRef.current = null
    }
    // Fix 1 real (docs/_arch/verify_watchdog_and_reconnect_ux_design.md):
    // el backstop absoluto se apaga en CUALQUIER salida real del turno
    // (exito, error, cancelacion, o el propio watchdog/backstop
    // disparando, via fireTurnTimeout() mas abajo) -- mismo criterio que
    // ya aplicaba pendingTurnTimerRef arriba, generalizado al timer nuevo.
    if (backstopTimerRef.current) {
      clearTimeout(backstopTimerRef.current)
      backstopTimerRef.current = null
    }
    turnStartRef.current = null
    setTurnActive(false)
  }

  const configuredWatchdogSeconds = settings.turnWatchdogSeconds
  const turnWatchdogSeconds = typeof configuredWatchdogSeconds === 'number' &&
    Number.isFinite(configuredWatchdogSeconds) && configuredWatchdogSeconds > 0
    ? configuredWatchdogSeconds
    : TURN_WATCHDOG_DEFAULT_SECONDS
  const TURN_WATCHDOG_MS = turnWatchdogSeconds * 1000
  const turnWatchdogMsRef = useRef(TURN_WATCHDOG_MS)
  useEffect(() => {
    turnWatchdogMsRef.current = TURN_WATCHDOG_MS
  }, [TURN_WATCHDOG_MS])

  // Fix 1 real: techo absoluto, independiente de cuanto se pause el
  // watchdog normal por actividad real en curso -- 5x el watchdog
  // configurado, con un piso de 15 minutos para que un usuario con el
  // watchdog en un valor chico (el default de 90s, o algo similar) no
  // quede con un backstop demasiado corto para un turno legitimamente
  // largo (build real, send_to_window a un modelo lento). Valor elegido
  // en la investigacion (verify_watchdog_and_reconnect_ux_design.md,
  // Tarea 1c) -- ajustable si el uso real muestra que no alcanza.
  const TURN_BACKSTOP_MULTIPLIER = 5
  const TURN_BACKSTOP_FLOOR_MS = 900_000
  const TURN_BACKSTOP_MS = Math.max(TURN_WATCHDOG_MS * TURN_BACKSTOP_MULTIPLIER, TURN_BACKSTOP_FLOOR_MS)
  const turnBackstopMsRef = useRef(TURN_BACKSTOP_MS)
  useEffect(() => {
    turnBackstopMsRef.current = TURN_BACKSTOP_MS
  }, [TURN_BACKSTOP_MS])

  /** Fix 1/2 real (docs/_arch/verify_watchdog_and_reconnect_ux_design.md):
   *  logica COMPARTIDA por el watchdog normal y el backstop absoluto --
   *  antes vivia solo inline dentro del setTimeout del watchdog. Fix 2
   *  agregado aca (agentState='error'): antes el watchdog dejaba
   *  agentState en 'connected', asi que el proximo intento de enviar NO
   *  pasaba por connectAgent() (sendPrompt()/runTurn() solo reconectan si
   *  agentState !== 'connected') -- chocaba en silencio contra el guard
   *  real de turnInFlight en main (runTurnForWindow()) si la tool call
   *  que estaba en curso todavia no habia terminado de verdad
   *  (cancelSessionTurn() es cooperativo -- signal.aborted solo se
   *  chequea antes/despues de cada tool call, nunca durante una que ya
   *  esta corriendo). 'error' fuerza que el proximo intento pase por
   *  connectAgent() -> connectSessionForWindow() (main) ->
   *  disconnectSession(), que SI fuerza turnInFlight=false incondicional
   *  en su finally, sin depender de que la tool call vieja coopere. */
  function fireTurnTimeout(workspace: string, message: string): void {
    // Fix real (investigacion previa, prueba en vivo del usuario): antes,
    // el watchdog solo limpiaba estado LOCAL del renderer -- el mensaje le
    // decia al usuario "el turno se cerro" pero turnInFlight (main,
    // ipc-agent.ts) seguia en true hasta que la llamada real (HTTP/CLI)
    // resolviera por su cuenta, sin importar cuanto tardara. cancelAgent()
    // es el MISMO call real que ya usa el boton "Detener" (agent:cancel ->
    // cancelSessionTurn(), que intenta limpiar turnInFlight) -- disparado
    // ANTES del mensaje, fire-and-forget (no hay nada mas que esperar aca,
    // el mensaje ya se muestra igual).
    void cancelAgent()
    setAgentState('error')
    // Fix 2 real: seteada DESPUES de cancelAgent() a proposito -- aunque
    // cancelAgent() dispare de forma asincronica un turn/cancelled real que
    // mas tarde pise agentState de vuelta a 'connected' (ver el comentario
    // de forceReconnectRef arriba), esta bandera sobrevive esa carrera sin
    // depender del orden real en que lleguen los eventos.
    forceReconnectRef.current = true
    setAgentError(message)
    appendSystemMessage(workspace, message)
    clearTurnWatch()
    setToolStatus('')
    resetTurnSteps()
  }

  /** `beginsTurn`: true solo donde el turno arranca de verdad (runTurn, turn/started); el resto solo rearma el watchdog. */
  function startTurnWatch(workspace: string, beginsTurn = false): void {
    if (pendingTurnTimerRef.current) {
      clearTimeout(pendingTurnTimerRef.current)
      pendingTurnTimerRef.current = null
    }
    const startsNewTurn = beginsTurn || turnStartRef.current === null
    if (turnStartRef.current === null) {
      turnStartRef.current = Date.now()
      setTurnElapsedSeconds(0)
      setTurnTokens(null)
      resetTurnSteps()
      // Fix 1 real: armado UNA sola vez, al inicio genuino del turno --
      // nunca se pausa ni se resetea por actividad intermedia (a
      // diferencia de pendingTurnTimerRef de abajo, que FIX 1 ahora
      // pausa/reanuda segun haya una tool call real en curso). Red de
      // seguridad absoluta si una tool call real nunca emite su 'done'
      // (cuelgue real, desconexion) -- sin esto, pausar el watchdog
      // normal durante tool calls en curso dejaria el panel esperando
      // para siempre en ese escenario.
      backstopTimerRef.current = setTimeout(() => {
        const message = `ERROR AGENTE: el turno lleva mas de ${Math.round(turnBackstopMsRef.current / 1000)}s sin completarse (limite absoluto de seguridad, incluso con actividad real en curso). El turno se cerro; podes intentar de nuevo.`
        fireTurnTimeout(workspace, message)
      }, turnBackstopMsRef.current)
    }
    setTurnActive(true)
    // La bandera vive lo que el TURNO, no cada rearmado: el delta de texto rearma el watchdog justo despues de marcarla, y turn/completed (vacio en API/CLI) la lee.
    if (startsNewTurn) {
      assistantOutputSeenRef.current = false
      fallbackMessageIdRef.current = null
    }
    // Este timer no consulta la bandera: un silencio posterior al texto (streaming colgado) tiene que seguir disparando.
    pendingTurnTimerRef.current = setTimeout(() => {
      const message = `ERROR AGENTE: no llego respuesta del modelo ni actividad de herramientas en ${turnWatchdogMsRef.current / 1000}s. El turno se cerro; podes intentar de nuevo.`
      fireTurnTimeout(workspace, message)
    }, turnWatchdogMsRef.current)
  }

  /** Fix 1 real (docs/_arch/verify_watchdog_and_reconnect_ux_design.md):
   *  PAUSA el watchdog normal (nunca el backstop absoluto de arriba)
   *  mientras una tool call real especifica sigue en curso -- limpia el
   *  timer sin rearmarlo, a diferencia de startTurnWatch() (que rearma
   *  con una ventana fresca completa). turnStartRef/turnActive quedan
   *  intactos: el turno en si sigue activo, solo el reloj de "sin
   *  actividad" se detiene. Alcance: SOLO runtimes API -- el evento real
   *  que dispara esto (item/toolCall/status) lo emite unicamente
   *  wireApi()/runTool() (runtime-state.ts/api-agent-runtime.ts); wireCli()
   *  no lo emite (solo 'log'), asi que un turno CLI nunca llama a esto --
   *  queda cubierto solo por el watchdog normal + el backstop, sin
   *  cambios de comportamiento para CLI (fuera de alcance de este fix,
   *  ver el propio documento de diseño). */
  function pauseTurnWatch(): void {
    if (pendingTurnTimerRef.current) {
      clearTimeout(pendingTurnTimerRef.current)
      pendingTurnTimerRef.current = null
    }
  }

  function handleAgentEvent(raw: unknown): void {
    const event = asRecord(raw)
    const kind = asString(event.kind)
    const method = asString(event.method)
    const params = asRecord(event.params)
    const rawMessage = event.message ?? raw
    const workspace = asString(event.chatId) || asString(event.workspace) || activeChatIdRef.current
    // E1.5: ids de los avisos de sistema que main ya guardo para este evento (eventSystemNotices, shared/agent-event-text).
    const noticeIds = asRecord(event.noticeIds)
    // F0 del rediseño de sesiones en segundo plano: defensa en profundidad
    // contra contaminacion cross-chat -- el rekey de main (sessionRegistry
    // por chatId + sendToChatWindow() solo entrega en vivo al panel que
    // REALMENTE muestra ese chat ahora) ya evita la inmensa mayoria de los
    // casos, pero un evento en vuelo mandado por main un instante ANTES de
    // que este panel termine de attachear a otro chat puede llegar DESPUES
    // (mismo panelId fisico, listener sin cambios) -- sin este chequeo,
    // aplicaria estado de conexion (agentState/turnActive/toolStatus/etc.)
    // de un chat que este panel YA NO muestra. El contenido persistido
    // (appendAssistantMessage/appendSystemMessage) NUNCA se gatea aca --
    // esos ya rutean por `workspace`/chatId real hacia chats[] (correcto
    // incluso para un chat en segundo plano), la unica pieza panel-scoped
    // real es la de mas abajo.
    const isOwnChat = !asString(event.chatId) || asString(event.chatId) === activeChatIdRef.current

    const codexError =
      method === 'error'
        ? extractCodexError(params)
        : method === 'turn/completed'
          ? extractCodexError(params)
          : ''

    if (codexError && workspace) {
      if (isOwnChat) setAgentState('error')
      appendSystemMessage(workspace, `ERROR CODEX: ${codexError}`, asString(noticeIds.codexError))
    }

    if (isOwnChat) {
      setAgentEvents(current => [
        `${new Date().toLocaleTimeString()} ${kind}/${method || eventMethod(rawMessage)} ${JSON.stringify(rawMessage).slice(0, 900)}`,
        ...current
      ].slice(0, 80))
    }

    if (!workspace) {
      return
    }

    if (kind === 'log') {
      return
    }

    if (kind === 'exit') {
      if (isOwnChat) setAgentState('idle')
      return
    }

    if (kind === 'serverRequest') {
      if (
        isOwnChat &&
        (
          method.includes('requestApproval') ||
          method.includes('/request') ||
          method.includes('elicitation')
        ) &&
        (
          typeof event.id === 'number' ||
          typeof event.id === 'string'
        )
      ) {
        setApproval({
          requestId: event.id,
          method: method || 'server/request',
          params: event.params ?? {}
        })
        appendSystemMessage(
          workspace,
          `El agente requiere aprobacion: ${method || 'server/request'}`,
          asString(noticeIds.approval)
        )
      }
      return
    }

    if (
      kind !== 'notification' &&
      kind !== 'raw'
    ) {
      return
    }

    // E5.3: un turno que mando el telefono. El panel lo trata como uno propio desde que arranca (vigilancia, boton
    // Detener y cola de mensajes), igual que si se hubiera escrito aca; los turnos de la PC no cambian.
    if (method === 'run/started' && params.source === 'phone') {
      if (isOwnChat) {
        phoneRunIdRef.current = asString(params.runId) || null
        setAgentError('')
        startTurnWatch(workspace, true)
      }
      return
    }
    // Un turno del telefono que termina sin turn/completed (el modelo fallo): el panel no queda "trabajando".
    if (method === 'run/finished' && phoneRunIdRef.current !== null && asString(params.runId) === phoneRunIdRef.current) {
      phoneRunIdRef.current = null
      if (isOwnChat) {
        clearTurnWatch()
        setToolStatus('')
      }
      return
    }

    if (
      method === 'turn/started' ||
      method.includes('turn/started')
    ) {
      // Fix 3 real (docs/_arch/verify_watchdog_and_reconnect_ux_design.md):
      // recien ACA, no antes -- confirmacion real de que el turno nuevo
      // arranco de verdad en main (no solo que el renderer INTENTO
      // mandarlo), evita el falso-positivo de "se vio limpio un instante"
      // si el intento nunca llega a correr (ej. choca con el guard real
      // de turnInFlight, ver fireTurnTimeout()/Fix 2 mas arriba).
      if (isOwnChat) {
        setAgentError('')
        startTurnWatch(workspace, true)
      }
      return
    }

    if (method === 'item/usage/update') {
      const tokens = params.tokens
      if (isOwnChat && typeof tokens === 'number') setTurnTokens(tokens)
      return
    }

    if (
      method === 'error' ||
      method.endsWith('/error')
    ) {
      const errorText =
        extractText(params.error) ||
        extractText(params) ||
        'Error del agente sin detalle.'

      if (isOwnChat) {
        setAgentState('error')
        setAgentError(errorText)
      }
      appendSystemMessage(workspace, `ERROR AGENTE: ${errorText}`, asString(params.messageId) || asString(noticeIds.agentError))
      return
    }

    // EXPERIMENTAL DeepSeek PWA: la PWA necesita al usuario (login/captcha) -- se muestra la vista real en el panel.
    if (method === 'deepseek-pwa/needsHuman') {
      const message = asString(params.message)
      if (isOwnChat) { setDeepseekViewShown(true); setToolStatus(message) }
      appendSystemMessage(workspace, message, asString(params.messageId))
      return
    }
    if (method === 'deepseek-pwa/humanResolved') {
      if (isOwnChat) { setDeepseekViewShown(false); setToolStatus('') }
      return
    }
    // Termometro del limite de longitud (aproximado, ver deepseek-pwa-thermometer.ts): aviso como mensaje de sistema.
    if (method === 'deepseek-pwa/contextNotice') {
      const message = asString(params.message)
      if (message) appendSystemMessage(workspace, message, asString(params.messageId))
      return
    }

    if (method === 'item/toolCall/status') {
      if (!isOwnChat) return
      const phase = asString(params.phase)
      if (phase === 'start') {
        // Fix 1 real (docs/_arch/verify_watchdog_and_reconnect_ux_design.md):
        // PAUSA (no resetea) mientras esta tool call especifica sigue en
        // curso -- antes, startTurnWatch() le daba una ventana fresca
        // completa en el arranque y no volvia a tocar el timer hasta que
        // el 'done' real llegaba; si la tool sola tardaba mas que
        // turnWatchdogSeconds (un send_to_window esperando el turno
        // remoto completo, un run_command largo), el watchdog disparaba
        // a mitad de trabajo real. El backstop absoluto (startTurnWatch())
        // sigue corriendo sin pausarse -- red de seguridad si este 'done'
        // nunca llega.
        pauseTurnWatch()
        // E1.5: mismo texto que guarda main para la foto al reconectar (src/shared/agent-event-text.ts).
        setToolStatus(formatToolRunningStatus(params))
      } else {
        // El resultado real ya volvio -- reanuda con una ventana fresca
        // completa, mismo call que ya se usaba antes de este fix.
        startTurnWatch(workspace)
        // E1.5: mismo formato que usa main para guardar los pasos (src/shared/agent-event-text.ts).
        const doneText = formatToolDoneStep(params)
        setToolStatus(doneText)
        pushTurnStep(doneText)
      }
      return
    }

    const item = asRecord(params.item)
    const itemType = asString(item.type)
    const itemId =
      asString(params.itemId) ||
      asString(params.item_id) ||
      asString(params.id) ||
      asString(item.id) ||
      asString(event.id) ||
      fallbackMessageId()
    const turnKey =
      asString(params.turnId) ||
      asString(params.turn_id) ||
      asString(asRecord(params.turn).id)
    const isCodexTurn = Boolean(turnKey)
    const itemMessageKey = turnKey || itemId

    if (
      method === 'item/agentMessage/delta' ||
      method.includes('agentMessage/delta')
    ) {
      const delta =
        asString(params.delta) ||
        asString(params.text) ||
        extractText(params)
      // Feature "generacion de imagenes": presente solo si ApiAgentRuntime.
      // send() genero alguna imagen este turno (ver ApiAgentResult.attachments,
      // ipc-agent.ts) -- undefined en cualquier otro caso (turno normal,
      // turno de un runtime CLI/Codex que ni siquiera pasa por este campo).
      const deltaAttachments = Array.isArray(params.attachments)
        ? params.attachments as ChatAttachment[]
        : undefined

      if (delta) {
        if (isCodexTurn) {
          if (isOwnChat) {
            setToolStatus('Escribiendo...')
            startTurnWatch(workspace)
          }
        } else {
          // Un delta no cierra el turno (lo cierran turn/completed/turn/cancelled, que todos los runtimes emiten
          // despues); texto nuevo = actividad real, refresca el watchdog igual que el branch Codex de arriba.
          // Primero rearma, despues marca: un delta puede ser lo primero que ve el panel de un turno (inyectado/reproducido) y el rearmado abre ese turno.
          if (isOwnChat) startTurnWatch(workspace)
          appendAssistantMessage(workspace, itemMessageKey, delta, 'append', turnStepsRef.current, deltaAttachments, false)
        }
      }

      return
    }

    if (
      method === 'item/completed' ||
      method.includes('item/completed')
    ) {
      if (itemIsUserMessage(params)) return

      if (isCodexTurn) {
        if (!isOwnChat) return
        const preview = extractAssistantText(params)
        const summary = summarizeCodexItem(itemType, item, preview)
        pushTurnStep(summary)
        setToolStatus(summary)
        startTurnWatch(workspace)
        return
      }

      const assistantText = extractAssistantText(params)
      if (assistantText) {
        appendAssistantMessage(workspace, itemMessageKey, assistantText, 'replace', turnStepsRef.current)
      }
      return
    }

    if (method === 'turn/cancelled') {
      const stepsSoFar = isOwnChat ? turnStepsRef.current : []
      if (isOwnChat) {
        clearTurnWatch()
        setToolStatus('')
        resetTurnSteps()
      }
      const partialText = asString(params.partialText).trim()
      if (partialText) {
        appendAssistantMessage(
          workspace,
          itemMessageKey,
          `${partialText}\n\n_[Detenido por el usuario]_`,
          'replace',
          stepsSoFar
        )
      } else {
        appendSystemMessage(workspace, 'Turno detenido por el usuario.', asString(noticeIds.stopped))
      }
      if (isOwnChat) {
        assistantOutputSeenRef.current = false
        fallbackMessageIdRef.current = null
      }
      if (isOwnChat) setAgentState('connected')
      return
    }

    if (
      method === 'turn/completed' ||
      method.includes('turn/completed')
    ) {
      const stepsSoFar = isOwnChat ? turnStepsRef.current : []
      if (isOwnChat) {
        clearTurnWatch()
        setToolStatus('')
        resetTurnSteps()
      }
      if (codexError) return

      const assistantText = extractAssistantText(params)
      if (assistantText) {
        appendAssistantMessage(
          workspace,
          itemMessageKey,
          assistantText,
          'replace',
          stepsSoFar
        )
      } else if (isOwnChat && !assistantOutputSeenRef.current) {
        setAgentState('error')
        setAgentError('El turno termino sin texto de assistant.')
      }

      // Turno ya evaluado: el proximo (inyectado o reproducido, sin runTurn ni turn/started) no hereda su marca.
      if (isOwnChat) {
        assistantOutputSeenRef.current = false
        fallbackMessageIdRef.current = null
      }
      if (isOwnChat) setAgentState('connected')
      return
    }

    const genericAssistantText =
      itemIsUserMessage(params)
        ? ''
        : extractAssistantText(params)

    if (genericAssistantText) {
      appendAssistantMessage(
        workspace,
        itemMessageKey,
        genericAssistantText,
        method.includes('delta') ? 'append' : 'replace',
        turnStepsRef.current
      )
      return
    }
  }

  /** Fase Paneles-2b: `codexAccount`/`cliStatus` (Configuracion, ya no
   *  visibles desde un panel) llegan como props (`codexAccountConnected`/
   *  `cliStatus`) en vez de leerse de una closure de App() que ya no
   *  existe aca -- resto de la logica identica a antes de esta fase. */
  function readiness(): string | null {
    if (!activeProvider) return 'Agrega o selecciona una conexion IA.'
    if (!activeProvider.enabled) return 'La conexion seleccionada esta desactivada.'
    if (!activeModel) {
      return activeProvider.type === 'openai-codex'
        ? 'La cuenta Codex esta disponible, pero no hay modelo sincronizado.'
        : 'Selecciona o agrega un modelo.'
    }
    if (isUnsupportedLocalProvider(activeProvider) || isUnsupportedLocalModel(activeModel)) {
      return 'Ollama/qwen2.5:7b esta desactivado: no hay compatibilidad real validada.'
    }
    if (activeModel.runtime === 'deepseek-pwa' && !settings.deepseekPwaAcknowledged) {
      return 'DeepSeek PWA esta bloqueado: acepta la advertencia de riesgo en Configuracion.'
    }
    if (
      activeProvider.type === 'openai-codex' &&
      activeProvider.authMode === 'subscription' &&
      !codexAccountConnected
    ) return 'Conecta tu cuenta ChatGPT para usar Codex.'

    if (activeProvider.authMode === 'api-key' && !activeProvider.apiKey?.trim()) {
      // E1.8 (docs/_arch/evolucion/CONTRACT_E1_EJECUCION_CONFIABLE.md §3.8): la clave existe pero no se pudo descifrar.
      return activeProvider.apiKeyUnreadable
        ? 'La API key guardada de esta conexión no se pudo descifrar (la clave de cifrado de este perfil cambió). Volvé a cargarla en Configuración → Conexiones.'
        : 'Falta la API key.'
    }

    if (
      (activeProvider.type === 'foundry' || activeProvider.type === 'openai-compatible' ||
       (activeProvider.type === 'anthropic' && activeProvider.authMode === 'api-key')) &&
      !activeProvider.endpoint?.trim()
    ) return 'Falta el endpoint.'

    if (activeProvider.type === 'foundry' && !activeModel.model.trim()) {
      return 'Falta el deployment de Foundry.'
    }

    if (activeProvider.type === 'anthropic' && activeProvider.authMode === 'subscription' && !cliStatus.claude?.installed) {
      return 'Claude Code CLI no esta instalado.'
    }
    // Retiro de gemini-cli (docs/_arch/verify_gemini_cli_removal_scope.md,
    // verify_gemini_cli_removal.md): ya no hay ningun CLI que instalar/
    // detectar para esto -- bloqueo incondicional para conexiones viejas en
    // disco con authMode:'subscription' (el builtin que sembraba esta
    // combinacion se retiro, pero una conexion creada antes puede seguir
    // en settings.json).
    if (activeProvider.type === 'google' && activeProvider.authMode === 'subscription') {
      return 'Gemini por suscripcion (CLI) ya no esta soportado -- gemini-cli quedo discontinuado para cuentas individuales. Reconecta con una API key de Gemini, o usa Antigravity.'
    }
    if (activeProvider.type === 'antigravity' && activeProvider.authMode === 'subscription' && !cliStatus.antigravity?.installed) {
      return 'Antigravity CLI no esta instalado.'
    }
    // Fix real (docs/_arch/verify_compatible_migration_scope.md): 'openai'/
    // 'openai-compatible' salieron de este chequeo -- desde la migracion a
    // runtime:'openai-chat' (HTTP directo) ya no spawnean codex app-server
    // en absoluto, exigirles Codex CLI instalado las bloqueaba sin motivo
    // real. 'openai-codex' (Codex ChatGPT real) sigue exigiendolo, sin
    // cambios.
    if (activeProvider.type === 'openai-codex' && !cliStatus.codex?.installed) {
      return 'Codex CLI no esta instalado.'
    }

    return null
  }

  async function disconnect(): Promise<void> {
    await api.disconnectAgent()
    setAgentState('idle')
    setAgentRuntime('')
  }

  /** F0 del rediseño de sesiones en segundo plano (docs/_arch/verify_background_sessions_redesign.md):
   *  reemplaza al viejo disconnect() del efecto de cambio de chat -- este
   *  panel deja de mostrar lo que mostraba y empieza a mostrar `targetChatId`,
   *  SIN matar ninguna sesion (el turno de origen, si habia uno, sigue
   *  corriendo en segundo plano). api.attachToChat() (main, attachPanelToChat())
   *  hace el detach del chat viejo + el attach al nuevo en un solo paso
   *  atomico, y devuelve lo que hace falta para ponerse al dia: si el chat
   *  destino tiene runtime activo (sesion viva, en foreground o background)
   *  y los eventos bufferizados mientras nadie lo mostraba (deltas/tool
   *  steps/turn markers/aprobaciones pendientes -- reproducidos por el
   *  MISMO handleAgentEvent()/listeners que procesan eventos en vivo, sin
   *  logica nueva de "sincronizar" del lado cliente).
   *
   *  Guard anti-carrera: si el usuario cambia de chat OTRA VEZ mientras este
   *  await sigue en vuelo, activeChatIdRef.current ya no es targetChatId
   *  para cuando la respuesta llega -- aplicar este snapshot igual
   *  corromperia el chat que se esta mostrando AHORA (el mismo tipo de bug
   *  que motivo isOwnChat en handleAgentEvent). Se descarta en silencio: el
   *  efecto de cambio de chat que SI gano la carrera ya disparo su propio
   *  attachToChat() con el chatId correcto.
   *
   *  E1.5 (docs/_arch/evolucion/CONTRACT_E1_EJECUCION_CONFIABLE.md §3.3): main ya no devuelve eventos para reproducir
   *  sino una FOTO -- los mensajes del chat leidos de la base (main guarda la salida de los turnos) y el estado vivo
   *  (turno en curso con sus pasos, aprobaciones pendientes, plan). Antes, descartar la respuesta por la carrera de
   *  arriba perdia los eventos (main ya habia vaciado su eventLog); ahora no se pierde nada: todo esta en la base y
   *  la proxima foto lo trae. Los eventos que llegan mientras se espera la foto se encolan (gateSessionEvent) y se
   *  aplican despues, solo los posteriores a ella (`eventSeq` > `seq`). */
  async function attachToChat(targetChatId: string): Promise<void> {
    setToolStatus('')
    resetTurnSteps()
    setApproval(null)
    setToolApprovals([])
    setComputerUseActive(false)
    setBrowserControlActive(false)

    const ticket = eventGate().beginAttach(targetChatId)
    let snapshot: ChatAttachSnapshot
    try {
      snapshot = await api.attachToChat(targetChatId)
    } catch (error) {
      eventGate().failAttach(ticket) // sin foto: lo encolado se aplica tal cual (mejor esfuerzo, como antes de E1.5)
      throw error
    }
    if (activeChatIdRef.current !== targetChatId) {
      eventGate().abandonAttach(ticket) // nada se pierde: esta en la base y la proxima foto lo trae
      return
    }
    // Espacio cubico (K2): el attach dejo el panel como "visible" en main; si esta en otra cara del cubo, se repite.
    if (spatiallyHiddenRef.current) void api.setSpatialVisibility(false)

    setMessagesFor(targetChatId, () => snapshot.messages.map(toChatMessage))
    setAgentRuntime(snapshot.activeRuntime ?? '')
    setAgentState(snapshot.activeRuntime ? 'connected' : 'idle')
    setAgentError('')
    setToolTrustActive(snapshot.toolTrustSession)
    setPlanModeActive(snapshot.planMode.active)
    setPlanModeEnforced(snapshot.planMode.enforced)

    // La vigilancia del turno es de ESTE chat: la del chat anterior (sus temporizadores apuntan a el) se apaga siempre.
    clearTurnWatch()
    if (snapshot.turn) {
      startTurnWatch(targetChatId, true)
      if (snapshot.turn.startedAt !== null) turnStartRef.current = snapshot.turn.startedAt
      turnStepsRef.current = [...snapshot.turn.steps]
      setTurnSteps(turnStepsRef.current)
      assistantOutputSeenRef.current = snapshot.turn.outputMessageId !== null
      // Herramienta en curso: misma pausa de la vigilancia que con el evento 'start' (el backstop absoluto sigue).
      if (snapshot.turn.activeTool) {
        pauseTurnWatch()
        setToolStatus(snapshot.turn.activeTool)
      }
    }
    // E3.1: TODAS las pendientes (las de este chat y las de sus sub-tareas), en orden.
    setToolApprovals(snapshot.pendingApprovals)
    if (snapshot.pendingServerRequest) {
      setApproval({
        requestId: snapshot.pendingServerRequest.requestId,
        method: snapshot.pendingServerRequest.method,
        params: snapshot.pendingServerRequest.params
      })
    }

    // Recien con la foto aplicada: los eventos encolados posteriores a ella se aplican encima, en orden.
    eventGate().completeAttach(ticket, snapshot.seq)
  }

  async function connectAgent(): Promise<boolean> {
    const reason = readiness()
    if (reason) {
      setAgentError(reason)
      return false
    }
    if (!activeProvider || !activeModel) return false

    setAgentState('connecting')
    setAgentError('')
    try {
      const result = await api.connectAgent({
        providerId: activeProvider.id,
        modelId: activeModel.id,
        workspace: activeWorkspacePath,
        chatId: activeChat.id,
        sandbox
      })
      setAgentState('connected')
      // Fix 2 real: reconexion real y exitosa confirmada -- recien aca se
      // apaga la bandera (nunca al arrancar el intento), asi que un
      // connectAgent() que falla la deja prendida para el proximo intento.
      forceReconnectRef.current = false
      setAgentRuntime(result.runtime)
      if (result.workspaceIsDefault) {
        appendSystemMessage(
          activeChat.id,
          `AVISO: no hay un workspace de proyecto seleccionado. Las herramientas del agente (crear/editar archivos, comandos) van a usar una carpeta interna de la app, NO tu carpeta de proyecto. Selecciona un proyecto en el panel lateral antes de pedir acciones sobre archivos.`
        )
      }
      if (result.agentsMdWarning) {
        appendSystemMessage(activeChat.id, `AVISO: ${result.agentsMdWarning}`)
      }
      return true
    } catch (error) {
      setAgentState('error')
      setAgentError(String(error))
      return false
    }
  }


  async function runTurn(
    outboundText: string,
    lightweightAttachments: ChatAttachment[],
    historyMessages: ChatMessage[]
  ): Promise<void> {
    // Fix 2 real (docs/_arch/verify_watchdog_and_reconnect_ux_design.md):
    // forceReconnectRef.current cubre el caso real en que agentState ya
    // volvio a 'connected' (via turn/cancelled/turn/completed, disparados
    // por el cancelAgent() del propio watchdog) para cuando el usuario
    // reintenta -- sin esto, este chequeo solo por agentState nunca
    // reconectaba de verdad, chocando en silencio contra el guard real de
    // turnInFlight en main si la sesion vieja no habia terminado de
    // liberarse.
    if (agentState !== 'connected' || forceReconnectRef.current) {
      const ok = await connectAgent()
      if (!ok) return
    }
    if (!activeProvider || !activeModel) return

    const history = toRuntimeHistory(historyMessages)
    startTurnWatch(activeChat.id, true)

    try {
      await api.sendMessage({
        text: outboundText,
        chatId: activeChat.id,
        attachments: lightweightAttachments,
        history,
        providerId: activeProvider.id,
        modelId: activeModel.id,
        sandbox,
        effort: effort || undefined
      })
    } catch (error) {
      clearTurnWatch()
      const message = String(error)
      setAgentState('error')
      setAgentError(message)
      // E1.5: guardado (antes solo en memoria): el attach relee los mensajes de la base.
      appendSystemMessage(activeChat.id, `ERROR: ${message}`)
    }
  }

  /** Tema 1 (docs/_arch/verify_message_queue_and_chat_switch_design.md): nucleo real de "mandar
   *  un mensaje" -- extraido de sendPrompt() para que TANTO un envio inmediato (turno libre) COMO
   *  el flush automatico de la cola (turno anterior recien terminado) usen EXACTAMENTE la misma
   *  logica de conectar/derivar titulo/persistir/correr el turno, en vez de duplicarla. `text`/
   *  `attachments` llegan como parametro (no se leen de `prompt`/`pendingAttachments` -- para el
   *  flush de la cola esos ya estan vacios, el composer se limpio al encolar). historyBefore/
   *  activeChat/activeProvider se leen FRESCOS del closure de este render -- correcto tanto para
   *  el envio inmediato (misma funcion component, sin diferencia) como para el flush tardio (el
   *  efecto que lo dispara se re-crea en cada render, ver el comentario del efecto de flush). */
  async function submitNow(text: string, attachments: ChatAttachment[]): Promise<void> {
    // Fix 2 real: mismo criterio que runTurn() -- ver el comentario de
    // forceReconnectRef/fireTurnTimeout() mas arriba.
    if (agentState !== 'connected' || forceReconnectRef.current) {
      const ok = await connectAgent()
      if (!ok) return
    }
    if (!activeProvider || !activeModel) return

    const lightweightAttachments = runtimeAttachments(attachments)
    const outboundText = [text, attachmentSummary(lightweightAttachments)].filter(Boolean).join('\n\n')
    const historyBefore = currentMessages

    const derivedTitle = (text || attachments[0]?.name || 'Archivo adjunto').slice(0, 34)
    setChatSessions(current => current.map(chat =>
      chat.id === activeChat.id && chat.title === 'Chat nuevo'
        ? { ...chat, title: derivedTitle }
        : chat
    ))
    if (activeChat.title === 'Chat nuevo') {
      void window.universalAgent.renameChatSession(activeChat.id, derivedTitle)
    }
    ensureStoredChat(activeChat)
    const userMessage: ChatMessage = { id: crypto.randomUUID(), role: 'user', text, attachments }
    persistChatMessage(activeChat.id, userMessage)
    setMessagesFor(activeChat.id, current => [...current, userMessage])

    await runTurn(outboundText, lightweightAttachments, historyBefore)
  }

  /** Guarda `text`/`attachments` en el slot de cola (reemplaza lo que hubiera antes -- un solo
   *  mensaje encolado, ver el comentario de queuedMessage mas arriba) y limpia el composer, igual
   *  que un envio real -- visualmente "ya se mando", solo que todavia no salio. */
  function queueMessage(text: string, attachments: ChatAttachment[]): void {
    const next = { text, attachments }
    queuedMessageRef.current = next
    setQueuedMessage(next)
    setPrompt('')
    setPendingAttachments([])
  }

  /** Trae el mensaje encolado de vuelta al composer para corregirlo -- lo saca de la cola (si el
   *  usuario lo vuelve a mandar y el turno sigue en curso, se re-encola desde cero). */
  function editQueuedMessage(): void {
    const queued = queuedMessageRef.current
    if (!queued) return
    setPrompt(queued.text)
    setPendingAttachments(queued.attachments)
    queuedMessageRef.current = null
    setQueuedMessage(null)
    textareaRef.current?.focus()
  }

  /** Descarta el mensaje encolado sin mandarlo y sin devolverlo al composer. */
  function discardQueuedMessage(): void {
    queuedMessageRef.current = null
    setQueuedMessage(null)
  }

  async function sendPrompt(): Promise<void> {
    const text = prompt.trim()
    const attachments = pendingAttachments
    if (!text && attachments.length === 0) return

    // Tema 1: con un turno en curso, un envio nuevo NO se rechaza mas -- se encola y se manda
    // solo cuando ESTE turno termine (ver el efecto de flush, mas arriba). turnActive es la
    // misma bandera que ya decide que boton mostrar (■ vs ↑) -- ver el JSX del composer.
    if (turnActive) {
      queueMessage(text, attachments)
      return
    }

    setPrompt('')
    setPendingAttachments([])
    await submitNow(text, attachments)
  }

  /** Tema 1: "Cancelar y enviar ahora" -- accion explicita y separada del envio/encolado normal
   *  (nunca se dispara sola por Enter/click en el boton de enviar). Si el composer tiene contenido
   *  en este momento, ESE contenido pasa a ser lo encolado (reemplaza cualquier cola anterior --
   *  mismo criterio de un solo slot). Cancela el turno real con el MISMO mecanismo que el boton
   *  "Detener" (cancelAgent() -> agent:cancel -> cancelSessionTurn(), real: aborta el fetch/mata
   *  el proceso, ver docs/_arch/verify_message_queue_and_chat_switch_design.md §1.6) -- el envio
   *  del mensaje nuevo NO es sincronico (la cancelacion real tampoco lo es, honesto sobre eso):
   *  lo dispara el MISMO efecto de flush en cuanto turnActive pase a false por el turn/cancelled
   *  real que llega tras cancelar. Sin nada que mandar y sin nada ya encolado, no hace nada -- el
   *  boton que llama a esto queda deshabilitado en ese caso (ver el JSX). */
  async function cancelAndSendNow(): Promise<void> {
    const text = prompt.trim()
    const attachments = pendingAttachments
    if (text || attachments.length > 0) {
      queueMessage(text, attachments)
    }
    if (!queuedMessageRef.current) return
    await cancelAgent()
  }

  function toggleStepsExpanded(messageId: string): void {
    setExpandedSteps(current => {
      const next = new Set(current)
      if (next.has(messageId)) next.delete(messageId)
      else next.add(messageId)
      return next
    })
  }

  // Mismo navigator.clipboard.writeText(message.text) que ya usaba el menu
  // contextual -- unico cambio real es el feedback visual (check momentaneo
  // en el boton, 1.5s), pedido explicito del usuario tras ver el boton sin
  // ninguna confirmacion de que el copiado funciono.
  function copyMessage(message: ChatMessage): void {
    void navigator.clipboard.writeText(message.text)
    if (copiedMessageTimerRef.current) clearTimeout(copiedMessageTimerRef.current)
    setCopiedMessageId(message.id)
    copiedMessageTimerRef.current = setTimeout(() => setCopiedMessageId(null), 1500)
  }

  async function startEditMessage(message: ChatMessage): Promise<void> {
    if (message.role !== 'user') return
    if (turnActive) await cancelAgent()
    const chatIdForEdit = activeChat.id
    const index = currentMessages.findIndex(item => item.id === message.id)
    if (index < 0) return
    const truncated = currentMessages.slice(0, index)
    setMessagesFor(chatIdForEdit, () => truncated)
    setPrompt(message.text)
    textareaRef.current?.focus()
    await rewriteChatFrom(chatIdForEdit, message.id)
  }

  /** E1.6 (docs/_arch/evolucion/CONTRACT_E1_EJECUCION_CONFIABLE.md §3.2, regla 6): main cancela el turno en curso de
   *  ese chat, espera a que termine y recien borra (antes el borrado no esperaba y el parcial del turno cancelado
   *  podia volver a aparecer). Despues se relee la base (la foto de attachToChat): nada de lo que el turno cancelado
   *  haya agregado mientras tanto queda en pantalla. */
  async function rewriteChatFrom(chatIdToRewrite: string, fromMessageId: string): Promise<void> {
    try {
      await window.universalAgent.deleteChatMessagesFrom(chatIdToRewrite, fromMessageId)
    } catch (error) {
      setAgentError(String(error))
    }
    if (activeChatIdRef.current === chatIdToRewrite) await attachToChat(chatIdToRewrite)
  }

  async function regenerateFrom(message: ChatMessage): Promise<void> {
    if (message.role !== 'assistant') return
    if (turnActive) await cancelAgent()
    const chatIdForRegen = activeChat.id
    const index = currentMessages.findIndex(item => item.id === message.id)
    if (index < 0) return
    let userIndex = index - 1
    while (userIndex >= 0 && currentMessages[userIndex].role !== 'user') userIndex--
    if (userIndex < 0) return

    const userMessage = currentMessages[userIndex]
    const historyBefore = currentMessages.slice(0, userIndex)
    const keptWithUser = currentMessages.slice(0, userIndex + 1)

    setMessagesFor(chatIdForRegen, () => keptWithUser)
    await rewriteChatFrom(chatIdForRegen, message.id)

    const lightweightAttachments = runtimeAttachments(userMessage.attachments ?? [])
    const outboundText = [userMessage.text, attachmentSummary(lightweightAttachments)].filter(Boolean).join('\n\n')

    await runTurn(outboundText, lightweightAttachments, historyBefore)
  }

  async function cancelAgent(): Promise<void> {
    if (turnActive) turnCancelledRef.current = true
    await api.cancelAgent()
  }

  async function answerApproval(decision: 'accept' | 'decline' | 'acceptForSession'): Promise<void> {
    if (!approval) return
    await api.replyToAgent(approval.requestId, { decision })
    setApproval(null)
  }

  async function answerToolApproval(approved: boolean, planTargets?: Record<string, PlanTarget>): Promise<void> {
    const answered = toolApproval
    if (!answered) return
    await api.respondToolApproval(answered.id, approved, approved && toolApprovalTrust && answered.allowTrust, approved && answered.plan ? planTargets : undefined)
    setToolApprovals(current => current.filter(item => item.id !== answered.id))
  }

  async function pickAttachments(): Promise<void> {
    try {
      const selected = await window.universalAgent.pickAttachments()
      if (selected.length === 0) return
      setPendingAttachments(current => [...current, ...selected])
    } catch (error) {
      setAgentError(String(error))
    }
  }

  async function attachImageFiles(files: File[]): Promise<boolean> {
    const images = files.filter(file => file.type.startsWith('image/'))
    if (images.length === 0) return false

    try {
      const selected = await Promise.all(images.map(async file => {
        const dataUrl = await fileToDataUrl(file)
        return window.universalAgent.attachmentFromDataUrl({
          name: file.name || `imagen-pegada-${Date.now()}.png`,
          dataUrl
        })
      }))
      setPendingAttachments(current => [...current, ...selected])
      return true
    } catch (error) {
      setAgentError(String(error))
      return false
    }
  }

  function fileToDataUrl(file: File): Promise<string> {
    return new Promise((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => resolve(String(reader.result))
      reader.onerror = () => reject(reader.error ?? new Error('No se pudo leer la imagen.'))
      reader.readAsDataURL(file)
    })
  }

  async function addDroppedFiles(files: FileList): Promise<void> {
    const fileArray = Array.from(files)
    const paths = fileArray
      .map(file => window.universalAgent.filePathForDroppedFile(file))
      .filter(Boolean)

    if (paths.length === 0) {
      await attachImageFiles(fileArray)
      return
    }

    try {
      const selected = await window.universalAgent.attachmentsFromPaths(paths)
      if (selected.length === 0) return
      setPendingAttachments(current => [...current, ...selected])
    } catch (error) {
      setAgentError(String(error))
    }
  }

  async function pasteClipboardImages(): Promise<boolean> {
    if (!navigator.clipboard?.read) return false

    try {
      const items = await navigator.clipboard.read()
      const files: File[] = []
      for (const item of items) {
        const imageType = item.types.find(type => type.startsWith('image/'))
        if (!imageType) continue
        const blob = await item.getType(imageType)
        const ext = imageType.split('/')[1] || 'png'
        files.push(new File([blob], `imagen-pegada-${Date.now()}.${ext}`, { type: imageType }))
      }
      return attachImageFiles(files)
    } catch {
      return false
    }
  }

  async function handleComposerPaste(event: ClipboardEvent<HTMLTextAreaElement>): Promise<void> {
    const attached = await attachImageFiles(Array.from(event.clipboardData.files))
    if (attached) event.preventDefault()
  }

  function promptSelection(): { start: number; end: number; text: string } {
    const textarea = textareaRef.current
    const start = textarea?.selectionStart ?? 0
    const end = textarea?.selectionEnd ?? prompt.length
    return { start, end, text: prompt.slice(start, end) || prompt }
  }

  async function copyComposerText(): Promise<void> {
    const selection = promptSelection()
    if (selection.text) await navigator.clipboard.writeText(selection.text)
  }

  async function cutComposerText(): Promise<void> {
    const textarea = textareaRef.current
    const start = textarea?.selectionStart ?? 0
    const end = textarea?.selectionEnd ?? prompt.length
    const selected = prompt.slice(start, end)
    if (!selected) return
    await navigator.clipboard.writeText(selected)
    setPrompt(`${prompt.slice(0, start)}${prompt.slice(end)}`)
    requestAnimationFrame(() => textareaRef.current?.setSelectionRange(start, start))
  }

  async function pasteComposerText(): Promise<void> {
    if (await pasteClipboardImages()) return

    const text = await navigator.clipboard.readText()
    if (!text) return
    const textarea = textareaRef.current
    const start = textarea?.selectionStart ?? prompt.length
    const end = textarea?.selectionEnd ?? prompt.length
    setPrompt(`${prompt.slice(0, start)}${text}${prompt.slice(end)}`)
    requestAnimationFrame(() => {
      const position = start + text.length
      textareaRef.current?.focus()
      textareaRef.current?.setSelectionRange(position, position)
    })
  }

  /** Fix bug real (verificado con CDP real, click derecho en el composer):
   *  llamada directa (sin requestAnimationFrame) quedaba pisada por el
   *  re-render que dispara el propio menu contextual al cerrarse
   *  (setContextMenu(null), mismo handler) -- React reasigna `.value` en
   *  el <textarea> controlado al re-renderizar (aunque el string no
   *  cambie), y esa reasignacion colapsa el cursor al final, quirk ya
   *  evitado en cutComposerText()/pasteComposerText() (mismo archivo)
   *  con el mismo patron de requestAnimationFrame -- selectAllComposerText()
   *  era la unica de las 3 que no lo tenia. */
  function selectAllComposerText(): void {
    requestAnimationFrame(() => {
      const ta = textareaRef.current
      ta?.focus()
      ta?.setSelectionRange(0, ta.value.length)
    })
  }

  function selectProvider(provider: ProviderProfile): void {
    const model = pickModel(provider)
    setActiveChatModel(provider.id, model?.id)
    void disconnect()
  }

  function selectModel(provider: ProviderProfile, model: ModelProfile): void {
    setActiveChatModel(provider.id, model.id)
    setModelMenuOpen(false)
    setExpandedProviderId(null)
    void disconnect()
  }

  async function openMcpConfig(): Promise<void> {
    try {
      await api.openOrCreateMcpConfig()
    } catch (error) {
      setAgentError(String(error))
    }
  }

  // Registro de listeners de esta sesion -- una sola vez por instancia
  // (panelId estable durante toda la vida del panel).
  useEffect(() => {
    // E1.5: todos los canales de sesion pasan por gateSessionEvent() (deduplicacion por eventSeq + cola del attach).
    const stopAgent = api.onAgentEvent(event => gateSessionEvent(event, () => handleAgentEvent(event)))
    const stopIncomingMessage = api.onIncomingMessage(message => gateSessionEvent(message, () => handleIncomingMessage(message)))
    const stopToolApproval = api.onToolApprovalRequest(request => gateSessionEvent(request, () => {
      setToolApprovals(current => (current.some(item => item.id === request.id) ? current : [...current, request]))
    }))
    // E5.5: si la respondio el telefono (o se anulo), el dialogo de la PC se cierra solo.
    const stopApprovalResolved = api.onToolApprovalResolved(event => gateSessionEvent(event, () => {
      setToolApprovals(current => current.filter(item => item.id !== event.id))
    }))
    const stopServerRequestResolved = api.onServerRequestResolved(event => gateSessionEvent(event, () => {
      setApproval(current => (current && String(current.requestId) === event.requestId ? null : current))
    }))
    const stopToolTrust = api.onToolTrustChanged(state => gateSessionEvent(state, () => setToolTrustActive(state.active)))
    const stopComputerUse = api.onComputerUseChanged(state => gateSessionEvent(state, () => setComputerUseActive(state.active)))
    const stopBrowserControl = api.onBrowserControlChanged(state => gateSessionEvent(state, () => setBrowserControlActive(state.active)))
    const stopPlanMode = api.onPlanModeChanged(state => gateSessionEvent(state, () => {
      setPlanModeActive(state.active)
      setPlanModeEnforced(state.enforced)
    }))

    return () => {
      stopAgent()
      stopIncomingMessage()
      stopToolApproval()
      stopApprovalResolved()
      stopServerRequestResolved()
      stopToolTrust()
      stopComputerUse()
      stopBrowserControl()
      stopPlanMode()
      clearTurnWatch()
    }
  }, [panelId])

  useEffect(() => {
    activeChatIdRef.current = chatId
  }, [chatId])

  /** Tema 1 (docs/_arch/verify_message_queue_and_chat_switch_design.md): la cola es del CHAT en el
   *  que se escribio, no del panel -- cambiar de chat DESCARTA lo encolado (nunca lo manda al chat
   *  nuevo). El Tema 2 de ese mismo diseno (sin arreglar aca) ya deja el estado del panel en un
   *  momento raro al cambiar de chat con un turno en vuelo; encolar de forma cross-chat solo
   *  agravaria eso -- no dispara en el montaje inicial (mismo motivo por el que no hace falta:
   *  queuedMessage arranca null). */
  useEffect(() => {
    queuedMessageRef.current = null
    setQueuedMessage(null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chatId])

  useEffect(() => {
    if (!turnActive) return
    const id = setInterval(() => {
      if (turnStartRef.current !== null) {
        setTurnElapsedSeconds(Math.floor((Date.now() - turnStartRef.current) / 1000))
      }
    }, 1000)
    return () => clearInterval(id)
  }, [turnActive])

  /** Tema 1: flush real de la cola -- reacciona a la transicion turnActive true->false (el turno
   *  anterior recien termino, sin importar el motivo: turn/completed, turn/cancelled o el watchdog).
   *  wasTurnActiveRef evita disparar en el montaje (turnActive arranca false, no hay "transicion").
   *  Solo depende de [turnActive] a proposito (no de queuedMessage) -- el efecto se re-crea en CADA
   *  render igual (como cualquier funcion del cuerpo del componente), asi que cuando SI corre lee
   *  submitNow/currentMessages/activeChat ya frescos del render mas reciente (mismo commit en el
   *  que turnActive paso a false, ya con el mensaje del turno anterior aplicado -- React 18 batchea
   *  las 2 actualizaciones), sin necesitar que [queuedMessage] este en la lista de dependencias. */
  useEffect(() => {
    const was = wasTurnActiveRef.current
    wasTurnActiveRef.current = turnActive
    if (was && !turnActive && queuedMessageRef.current) {
      const queued = queuedMessageRef.current
      queuedMessageRef.current = null
      setQueuedMessage(null)
      void submitNow(queued.text, queued.attachments)
    }
    if (!was && turnActive) turnCancelledRef.current = false
    // Voz, VZ1: con "leer cada respuesta nueva" prendido, se lee la respuesta que acaba de terminar, solo si este
    // panel es el chat de frente (enfocado y, en el cubo, de frente). Mismo commit: currentMessages ya la tiene.
    // VZ2/VZ3: si la conversacion le habla a este chat, se lee siempre (resumida si es larga). Una respuesta cortada
    // con Detener (o "detener") no se lee.
    if (was && !turnActive && !spatiallyHidden && !turnCancelledRef.current) {
      const last = currentMessages[currentMessages.length - 1]
      if (last?.role === 'assistant' && last.text.trim()) {
        if (conversation.active && isVoiceTarget) conversation.speakAnswer(last.id, last.text, activeChat.id)
        else if (settings.voice?.autoRead && isFocused) void readAloud(last.id, last.text, settings.voice)
      }
    }
  }, [turnActive])

  /** F0 del rediseño de sesiones en segundo plano (docs/_arch/verify_background_sessions_redesign.md):
   *  reemplaza al disconnect() incondicional de antes -- un cambio de chat/
   *  proyecto en este panel ya NO mata la sesion vieja, solo la desengancha
   *  (ver attachToChat() de mas arriba). openWorkspace() manda `chatId`
   *  explicito (no se resuelve del lado de main via panelToChatId aca --
   *  este mismo efecto es el que TODAVIA esta cambiando que chat muestra
   *  este panel, agent:attach corre despues). No dispara en el primer
   *  render si el workspace inicial ya es el que main tiene
   *  (lastConnectedWorkspaceRef arranca undefined -- primer chatId real
   *  SIEMPRE conecta, igual que bootstrap() hacia antes con
   *  next.activeProjectPath). */
  useEffect(() => {
    if (activeWorkspacePath && activeWorkspacePath !== lastConnectedWorkspaceRef.current) {
      lastConnectedWorkspaceRef.current = activeWorkspacePath
      void api.openWorkspace(chatId, activeWorkspacePath).catch(() => {})
      onWorkspaceConnected(activeWorkspacePath)
    }
    void attachToChat(chatId)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chatId])

  // Desconexion acotada (Fase 22c, ver catalogChangeSignal en ChatPanelProps)
  // -- no dispara en el montaje inicial (el ref arranca igual al valor de la
  // primera prop recibida).
  useEffect(() => {
    if (catalogChangeSignalRef.current.seq === catalogChangeSignal.seq) return
    catalogChangeSignalRef.current = catalogChangeSignal
    // Fix real (docs/_arch/verify_fase22c_disconnect_scope_2026.md): antes
    // esto desconectaba TODO panel abierto sin importar que proveedor uso
    // -- providerId===null sigue siendo el caso genuinamente global (logout
    // Codex/borrado de carpeta raiz, sin cambios; el import de q_config.yaml
    // que antes tambien caia aca se retiro por completo, ver
    // settings-provisioning.ts), pero un id real acota a SOLO los paneles
    // cuyo activeChat.providerId coincide.
    // Comparacion contra activeChat.providerId (el campo persistido y
    // estable del chat) a proposito, NO contra activeProvider?.id -- ese es
    // un useMemo derivado de `settings`, que para cuando este efecto corre
    // ya puede reflejar el fallback POST-cambio (ej. tras deleteProvider()),
    // dando un falso negativo. Mismo criterio ya usado en deleteProvider()
    // (linea ~3448, chatSessions.filter(chat => chat.providerId===providerId))
    // y en el efecto de aviso de proveedor huerfano, un poco mas abajo.
    if (catalogChangeSignal.providerId !== null && catalogChangeSignal.providerId !== activeChat.providerId) return
    setAgentState('idle')
    setAgentRuntime('')
    setAgentError('')
    void disconnect()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [catalogChangeSignal])

  // Fix real (docs/_arch/verify_connection_editing_bug.md, Tarea 4):
  // pickProvider() (mas arriba) ya caia en silencio a otra conexion cuando
  // activeChat.providerId no matcheaba ninguna real -- sin este efecto, el
  // usuario nunca se enteraba de que este chat quedo con un proveedor
  // huerfano hasta notar el modelo equivocado en el acordeon. activeChat.
  // providerId truthy en la condicion: un chat que NUNCA tuvo proveedor
  // asignado (chat nuevo, todavia sin conectar) no es un huerfano real, no
  // corresponde avisar nada ahi. Reusa agentError/setAgentError -- ya
  // cableado y renderizado por panel, sin estado de UI nuevo.
  //
  // Bug real encontrado en la verificacion en vivo (no anticipado):
  // deleteProvider() dispara disconnectAllPanels() (bumpea
  // catalogChangeSignal), y el efecto de arriba hace setAgentError('') --
  // si este efecto corria ANTES que ese (estaba declarado mas arriba en el
  // archivo, junto a activeModel), React lo ejecutaba primero y el reset
  // de arriba pisaba el aviso en el MISMO commit. Declarado ACA, despues
  // del efecto de catalogChangeSignal, y con catalogChangeSignal en las deps
  // -- mismo commit, pero corre segundo, así que el aviso sobrevive. Sigue
  // aplicando igual tras Fase 22c: para un panel realmente afectado (su
  // activeChat.providerId coincide con el borrado), el efecto de arriba NO
  // hace early-return por el guard nuevo, asi que la carrera de orden sigue
  // siendo real ahi -- para un panel NO afectado, el guard nuevo hace que
  // ni siquiera llegue a setAgentError(''), y este efecto tampoco dispara
  // su propio aviso (activeProvider sigue siendo el mismo), asi que no hay
  // ninguna carrera nueva que cuidar en ese caso.
  //
  // REGLA GENERAL (por que el orden de declaracion importa aca): dentro de
  // UN MISMO componente, cuando varios useEffect comparten una dependencia
  // que cambia en el mismo render, React los ejecuta en el ORDEN EN QUE
  // ESTAN DECLARADOS en el archivo -- no por prioridad, no por cual
  // "importa mas". El ultimo en correr es el que gana si los dos escriben
  // el mismo estado (agentError, en este caso). ESTE efecto depende a
  // proposito de correr DESPUES del efecto de catalogChangeSignal (linea
  // 2217) -- si algun refactor futuro reordena estos dos bloques (o mueve
  // este efecto mas arriba, junto a activeModel, como estaba originalmente
  // antes de este fix), la carrera vuelve EN SILENCIO: compila limpio,
  // typecheck limpio, y el aviso de proveedor huerfano deja de aparecer
  // sin ningun error visible -- exactamente el bug que esta verificacion
  // encontro. Si se reordena, volver a verificar en vivo contra la app
  // empaquetada (no alcanza con revision estatica de codigo -- asi paso
  // desapercibido la primera vez).
  useEffect(() => {
    if (activeChat.providerId && activeProvider?.id !== activeChat.providerId) {
      setAgentError(
        activeProvider
          ? `El proveedor configurado para este chat ya no existe — usando ${providerIdentity(activeProvider).name} temporalmente.`
          : 'El proveedor configurado para este chat ya no existe, y no hay ninguna conexion habilitada para usar en su lugar.'
      )
    }
  }, [activeChat.providerId, activeProvider?.id, catalogChangeSignal])

  // Reporte de estado hacia App() -- ver PanelStatus.
  useEffect(() => {
    onStatusChange(panelId, {
      chatId: activeChat.id,
      chatTitle: activeChat.title,
      workspacePath: activeChat.workspacePath,
      workspaceName: activeChat.workspaceName,
      agentState,
      agentRuntime,
      providerId: activeProvider?.id,
      modelId: activeModel?.id,
      turnActive,
      toolRunning: Boolean(toolStatus),
      // VZ2: en conversacion (con este chat), la mascota escucha solo mientras se habla o se transcribe.
      listening: dictation.view.phase !== 'idle' || (isVoiceTarget && (conversation.view.phase === 'hearing' || conversation.view.phase === 'transcribing'))
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [panelId, activeChat.id, activeChat.title, activeChat.workspacePath, activeChat.workspaceName, agentState, agentRuntime, activeProvider?.id, activeModel?.id, turnActive, toolStatus, dictation.view.phase, conversation.view.phase, isVoiceTarget])

  // Reporte de aprobaciones pendientes hacia App() -- ver ApprovalHandle.
  useEffect(() => {
    onApprovalChange(panelId, approval ? { approval, onAnswer: decision => void answerApproval(decision) } : null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [panelId, approval])

  useEffect(() => {
    onToolApprovalChange(panelId, toolApproval ? {
      title: approvalTitleWithoutSubtask(toolApproval),
      detail: toolApproval.detail,
      trust: toolApprovalTrust,
      allowTrust: toolApproval.allowTrust,
      subtaskLabel: toolApproval.subtask?.label ?? null,
      queued: toolApprovals.length - 1,
      plan: toolApproval.plan ?? null,
      onToggleTrust: setToolApprovalTrust,
      onAnswer: (approved, planTargets) => void answerToolApproval(approved, planTargets)
    } : null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [panelId, toolApproval, toolApprovals.length, toolApprovalTrust])

  // E3.1: el tilde de "confiar" es de la aprobacion que se esta mostrando: al pasar a la siguiente de la cola, se apaga.
  useEffect(() => {
    setToolApprovalTrust(false)
  }, [toolApproval?.id])

  /** Fase Paneles-3: paso 2 del handshake de auto-open+connect -- el
   *  ChatPanel NUNCA se conecta solo al montarse (confirmado en la
   *  investigacion, Tarea 1), asi que App() le pide explicitamente a
   *  ESTE panel que se conecte via `autoConnectRequestId` (no-null solo
   *  mientras hay un pedido pendiente para su propio panelId). Mensaje de
   *  error deliberadamente generico si falla -- connectAgent() ya deja el
   *  detalle real en `agentError` (estado de React, no legible de forma
   *  sincronica recien resuelto el await sin caer en el mismo problema de
   *  closure-congelada ya resuelto para turnWatchdogMsRef/turnStepsRef en
   *  otras fases de este archivo); alcanza con saber que fallo, el error
   *  detallado ya quedo visible en este panel para quien lo mire. */
  useEffect(() => {
    if (!autoConnectRequestId) return
    let cancelled = false
    void (async () => {
      const ok = await connectAgent()
      if (cancelled) return
      onAutoConnectResult(ok, ok ? undefined : 'No se pudo conectar el agente automaticamente (revisar la configuracion del proveedor/modelo de este chat).')
    })()
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoConnectRequestId])

  const missing = readiness()
  const providerMode = activeProvider ? providerModeLabel(activeProvider) : 'Sin conexion'
  const headerIdentity = activeProvider ? providerIdentity(activeProvider) : { name: 'Sin conexion', initial: '?', ...PROVIDER_BRAND.neutral }
  // Fix real de UI (docs/_arch/verify_ui_paneles_0_9_0.md, Problema 1):
  // chatBorderAccent() ya existia (Fase arbol de sub-chats) pero SOLO se
  // aplicaba al borde izquierdo de las filas del sidebar -- nunca al
  // contenedor del panel. Reusada tal cual (mismo color que el badge del
  // header y que el arbol), como borde izquierdo del panel COMPLETO --
  // visible en los 3 paneles siempre, no solo en el enfocado (eso sigue
  // siendo el aro gris de .chat-panel.focused, senal distinta y ortogonal).
  const panelAccent = chatBorderAccent(activeChat, settings.providers)

  return (
    <div
      className={`${isFocused ? 'chat-panel focused' : 'chat-panel'}${isAssistant ? ' q-variant' : ''}`}
      style={isAssistant ? undefined : { borderLeft: `3px solid ${panelAccent}` }}
      onMouseDown={onFocus}
      onKeyDown={event => {
        // Voz, VZ1: Ctrl+Shift+Espacio abre o cierra el microfono; Escape descarta un dictado en curso (y no gira el
        // cubo: preventDefault, que el teclado del cubo respeta).
        if (isDictationShortcut(event)) {
          event.preventDefault()
          if (!event.repeat) dictation.toggle()
        } else if (event.key === 'Escape' && dictation.view.phase !== 'idle') {
          event.preventDefault()
          dictation.cancel()
        } else if (event.key === 'Escape' && conversation.active && isVoiceTarget) {
          // VZ2: Escape frena el envio, si no corta la lectura, si no termina la conversacion (y no gira el cubo).
          if (conversation.escape()) event.preventDefault()
        }
      }}
    >
      <div className="panel-header">
        <div className="panel-header-identity">
          <ProviderBadge identity={headerIdentity} size={26} />
          {/* PIEZA 2 de la numeracion visual (docs/_arch/
              verify_panel_orchestrator.md): reemplaza el nombre del
              workspace -- ya visible en el titulo general de la app, esto
              era una redundancia real -- por la posicion del panel
              (1-based, panelIndex, prop derivada de openPanels.map() en
              App()). Eje puramente visual, sin relacion con "principal"
              (Pieza 1).
              Fix real (docs/_arch/verify_panel_chat_name_clarity_design.md):
              panelIndex (posicion, "soy el N-esimo de izquierda a derecha
              ahora") y activeChat.title (nombre elegido libremente por el
              usuario) son 2 ejes real e independientes que ANTES se
              mostraban por separado (el numero aca, el nombre solo en el
              sidebar) -- confirmado que esto causaba confusion real
              (corregir numeracion de paneles a mano mas de una vez en la
              primera prueba real del usuario). Mostrar los 2 juntos, siempre
              visibles (no solo en el estado vacio), deja la discordancia
              obvia de un vistazo si el panel "2" no es el chat que el
              usuario llamo "2". activeChat.title ya estaba en scope (se usa
              mas abajo para el estado vacio) -- cero prop nueva. Misma
              .panel-header-title de siempre (sin clase nueva) -- ya trae la
              proteccion real de texto largo (ellipsis/nowrap/min-width:0,
              main.css) aplicada ahora al string combinado completo. */}
          <span className="panel-header-title">{panelIndex} · {activeChat.title}</span>
        </div>
        <div className="panel-header-actions">
          <div className="model-anchor">
            <button
              ref={modelBtnRef}
              className="model-btn"
              onClick={() => {
                const next = !modelMenuOpen
                if (next && modelBtnRef.current) {
                  // Fix real: posicion en PIXELES reales del viewport,
                  // medida justo al abrir -- .model-menu ya no vive dentro
                  // de .model-anchor (position:relative) una vez portaleado,
                  // asi que "right:0/top:calc(100% + 6px)" relativos dejan
                  // de tener sentido; right alineado al borde derecho real
                  // del boton preserva el mismo alineamiento visual de
                  // siempre.
                  const rect = modelBtnRef.current.getBoundingClientRect()
                  setModelMenuPos({ top: rect.bottom + 6, right: window.innerWidth - rect.right })
                }
                setModelMenuOpen(next)
                setExpandedProviderId(next ? (activeProvider?.id ?? null) : null)
              }}
            >
              <span>{activeModel?.displayName ?? 'Modelo'}</span><span>⌄</span>
            </button>
            {modelMenuOpen && modelMenuPos && (() => {
              const visibleProviders = providersForDisplay(settings.providers).filter(provider => provider.enabled)
              // Fix real (Hallazgo 2, menu de modelo): 2 conexiones reales
              // distintas del MISMO type (ej. 2 de Anthropic, 2 de
              // Antigravity, confirmado real con settings.json) pueden
              // seguir resolviendo el MISMO identity.name incluso despues
              // del fix de arriba en providerIdentity() (si ninguna de las
              // 2 fue renombrada por el usuario, ambas siguen mostrando el
              // default generico identico). Contado SOLO sobre los
              // proveedores efectivamente visibles en ESTE dropdown -- no
              // toca providerIdentity() en si (que sigue siendo la MISMA
              // funcion sin estado, usada en Settings/otros lugares donde
              // esta ambiguedad no es un problema real, ver diagnostico).
              const nameCounts = new Map<string, number>()
              for (const provider of visibleProviders) {
                const name = providerIdentity(provider).name
                nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1)
              }
              return createPortal(
                <div className="model-menu" style={{ position: 'fixed', top: modelMenuPos.top, right: modelMenuPos.right }}>
                  {visibleProviders.map(provider => {
                    const enabledModels = provider.models.filter(model => model.enabled)
                    if (enabledModels.length === 0) return null
                    const identity = providerIdentity(provider)
                    const isOpen = expandedProviderId === provider.id
                    // Sufijo corto y real (ultimos 4 caracteres del id,
                    // unico por conexion) -- SOLO texto agregado a la
                    // etiqueta visible de este dropdown, identity.name en
                    // si queda intacto (ProviderBadge/MethodPill/color de
                    // seleccion siguen usando la identidad real, sin
                    // cambios).
                    const displayLabel = (nameCounts.get(identity.name) ?? 0) > 1
                      ? `${identity.name} ·${provider.id.slice(-4)}`
                      : identity.name
                    return (
                      <div key={provider.id} className={isOpen ? 'provider-group open' : 'provider-group'}>
                        <button
                          className="provider-header"
                          onClick={() => setExpandedProviderId(current => current === provider.id ? null : provider.id)}
                        >
                          <ProviderBadge identity={identity} size={24} />
                          <span>{displayLabel}</span>
                          <MethodPill provider={provider} />
                          <span className="chev">⌄</span>
                        </button>
                        <div className="model-sublist">
                          {enabledModels.map(model => {
                            const selected = activeModel?.id === model.id
                            return (
                              <button
                                key={model.id}
                                className={selected ? 'model-item selected' : 'model-item'}
                                style={selected ? { color: identity.accent } : undefined}
                                onClick={() => selectModel(provider, model)}
                              >
                                {model.displayName}
                              </button>
                            )
                          })}
                        </div>
                      </div>
                    )
                  })}
                  <div className="menu-divider" />
                  <button
                    className="menu-settings"
                    onClick={() => {
                      setModelMenuOpen(false)
                      setExpandedProviderId(null)
                      // Fix real (Hallazgo 1, menu de modelo): antes este
                      // boton SOLO cerraba el menu -- confirmado real (git
                      // show HEAD, antes del fix del portal) que nunca
                      // abrio Settings, gap preexistente sin relacion al
                      // portal. onOpenSettings ahora threadeado desde
                      // App() (mismo setSettingsOpen(true) que el boton ⚙).
                      onOpenSettings?.()
                    }}
                  >
                    Configurar modelos y cuentas... (Modelos y cuentas, arriba)
                  </button>
                </div>,
                document.body
              )
            })()}
          </div>
          {/* UI, Pieza 1: .mcp.json + Eventos, movidos detras de este menu
              compartido -- mismos 2 controles identificados como de menor
              frecuencia real de uso (verify_ui_sidebar_header.md Tarea 1).
              Modelo/Panel/× siguen visibles, sin cambio. */}
          {/* E2.7: la tarea activa del chat (titulo y estado); abre la tarjeta para auditarla sin leer el chat. */}
          <TaskControl chatId={activeChat.id} workspacePath={activeWorkspacePath ?? ''} turnActive={turnActive} />
          <button
            className="topbar-btn"
            title="Más acciones"
            onClick={event => onContextMenuRequest({
              type: 'panelHeader',
              x: event.clientX,
              y: event.clientY,
              onOpenMcpConfig: () => void openMcpConfig(),
              mcpDisabled: !activeWorkspacePath,
              onToggleDebug: () => setDebugOpen(value => !value),
              eventsCount: agentEvents.length
            })}
          >
            ⋯
          </button>
          <button className="topbar-btn" title="Agregar este chat en un panel nuevo" onClick={onAddPanelForThisChat}>
            ⧉ Panel
          </button>
          {canClose && (
            <button className="topbar-btn panel-close" title="Cerrar panel" onClick={onClose}>
              ×
            </button>
          )}
        </div>
      </div>

      {/* Navegador embebido, Tarea 4 -- FIX real post-verificacion (ver
          docs/_arch/CONTRACT.md): la primera version ponia este `<div>`
          COMO HIJO de `.chat` (CSS grid) y le agregaba una 3ra fila via
          `style={{gridTemplateRows:'minmax(160px,42%) minmax(0,1fr) auto'}}`
          inline -- confirmado real con la app corriendo (CDP, ventana
          1584x915, ninguna media query de main.css activa) que Chromium
          colapsaba esa 1ra fila a 0-1px SIEMPRE (probado con %, fr, y px
          fijo, los 3 dieron 0 -- reproducido incluso con un elemento
          `.chat` fresco recien creado, descartando cache/stale-mount),
          mientras que un experimento control con el MISMO porcentaje via
          flexbox (`.chat-panel`, `display:flex; flex-direction:column`,
          ya existente) resolvio exacto (42% de 869px = 364.97px, real).
          Fix real: sacar este `<div>` de adentro de `.chat` (que vuelve a
          su grid de 2 filas de siempre, sin tocarlo) y ponerlo como
          HERMANO flex de `.chat` dentro de `.chat-panel` -- mismo
          mecanismo de reporte de bounds (ResizeObserver + api.setBrowserViewBounds(),
          sin cambios), tamaño real resuelto por flexbox (`.browser-view-container`,
          main.css) en vez de CSS grid. */}
      {browserControlActive && <div className="browser-view-container" ref={browserContainerRef} />}
      {isDeepSeekPwa && deepseekViewShown && <div className="browser-view-container" ref={deepseekContainerRef} />}
      <section className={dragActive ? 'chat drag-active' : 'chat'}>
        <div className="messages" ref={messagesRef} onScroll={checkScrollToBottomVisibility}>
          {currentMessages.length === 0 ? (
            variant === 'lab' ? (
              <div className="empty-chat q-empty">
                <h1>Analista del laboratorio</h1>
                <p>Preguntame por una muestra: miro su estado y sus informes, y te explico qué hace. Analizarla o ejecutarla en la VM lo aprobás vos. Lo que diga la muestra es dato, no instrucción.</p>
              </div>
            ) : isQ ? (
              <div className="empty-chat q-empty">
                <h1>Hola, soy Q.</h1>
                <p>Contame lo que necesites. Si querés que recuerde algo para la próxima, decime «acordate que…»: te pido confirmación antes de guardarlo, y todo queda en esta PC.</p>
              </div>
            ) : (
            <div className="empty-chat">
              <img className="empty-logo" src={amatistaLogo} alt="" />
              <h1>{activeWorkspaceName ? `Trabajar en ${activeWorkspaceName}` : activeChat.title}</h1>
              <p>Puedes chatear sin workspace y cambiar de modelo sin perder contexto.</p>
            </div>
            )
          ) : currentMessages.map(message => (
            <div
              key={message.id}
              className={message.crossWindow ? `message ${message.role} cross-window` : `message ${message.role}`}
              style={message.crossWindow ? {
                borderLeft: `3px solid ${crossWindowBrand(message.crossWindow).accent}`,
                boxShadow: `0 0 0 1px ${crossWindowBrand(message.crossWindow).halo}`
              } : undefined}
              onContextMenu={event => {
                event.preventDefault()
                onContextMenuRequest({
                  type: 'message',
                  x: event.clientX,
                  y: event.clientY,
                  text: message.text,
                  onCopy: () => copyMessage(message),
                  onEdit: message.role === 'user' ? () => void startEditMessage(message) : undefined,
                  onRegenerate: message.role === 'assistant' ? () => void regenerateFrom(message) : undefined
                })
              }}
            >
              {message.crossWindow && (
                <div
                  className="cross-window-badge"
                  style={{ color: crossWindowBrand(message.crossWindow).accent }}
                  title={message.crossWindow.source === 'phone'
                    ? `Mandado desde el teléfono «${message.crossWindow.windowLabel}»`
                    : `Recibido de la ventana "${message.crossWindow.windowLabel}"`}
                >
                  {message.crossWindow.source === 'phone' ? '📱' : '⇄'} {message.crossWindow.windowLabel}
                  {/* Q2: la respuesta de una delegacion de Q quedo en ese panel: un click lo trae (lo enfoca o lo abre). */}
                  {message.crossWindow.chatId && onOpenChat && (
                    <button
                      type="button"
                      className="cross-window-open"
                      onClick={() => onOpenChat(message.crossWindow!.chatId!)}
                    >
                      Ver en el panel
                    </button>
                  )}
                </div>
              )}
              <ChatMessageView message={message} onOpenImage={onOpenImage} />
              {message.role === 'assistant' && message.toolSteps && message.toolSteps.length > 0 && (
                <div className="turn-steps-summary">
                  <button
                    className="turn-steps-toggle"
                    onClick={() => toggleStepsExpanded(message.id)}
                  >
                    <span className={expandedSteps.has(message.id) ? 'turn-steps-chevron expanded' : 'turn-steps-chevron'}>
                      ›
                    </span>
                    {summarizeToolSteps(message.toolSteps)}
                  </button>
                  {expandedSteps.has(message.id) && (
                    <div className="turn-steps-detail">
                      {message.toolSteps.map((step, index) => (
                        <div key={index} className="turn-step-line">{step}</div>
                      ))}
                    </div>
                  )}
                </div>
              )}
              {/* Barra de acciones por mensaje (docs/_arch/
                  verify_message_actions_design.md) -- Copiar reusa EXACTO
                  la misma navigator.clipboard.writeText(message.text) que
                  ya usaba el menu contextual, ahora factorizada en
                  copyMessage() (unico cambio real: agrega el feedback
                  visual de check momentaneo, pedido por el usuario tras la
                  1ra pasada -- reusado tambien por el menu contextual, no
                  duplicado). Editar/Regenerar sin cambios de logica --
                  mismo onClick, mismo criterio de visibilidad (cualquier
                  mensaje del rol correspondiente, no solo el ultimo), solo
                  pasan de <button> suelto a vivir dentro de
                  .message-actions (fila flex, ahora abajo del bubble en
                  vez de arriba -- pedido por el usuario) para convivir sin
                  superponerse -- antes nunca coexistian 2 en el mismo
                  mensaje, ahora siempre son 2. */}
              <div className="message-actions">
                <button
                  className="message-action-btn"
                  title={copiedMessageId === message.id ? 'Copiado' : 'Copiar mensaje'}
                  onClick={() => copyMessage(message)}
                >{copiedMessageId === message.id ? '✓' : '⧉'}</button>
                {message.role === 'user' && (
                  <button
                    className="message-action-btn"
                    title="Editar mensaje"
                    onClick={() => void startEditMessage(message)}
                  >✎</button>
                )}
                {message.role === 'assistant' && (
                  <button
                    className="message-action-btn"
                    title="Regenerar respuesta"
                    onClick={() => void regenerateFrom(message)}
                  >⟳</button>
                )}
                {message.role === 'assistant' && message.text.trim() && (
                  <SpeakButton messageId={message.id} text={message.text} voice={settings.voice} />
                )}
              </div>
            </div>
          ))}
          {turnActive && turnSteps.length > 0 && (
            <div className="turn-steps-log">
              {turnSteps.map((step, index) => (
                <div key={index} className="turn-step-line">{step}</div>
              ))}
            </div>
          )}
          {/* Boton real "ir al final" (mismo concepto que Claude.ai) --
              hijo de .messages (position:relative, main.css) para quedar
              fijo en pantalla mientras el contenido scrollea debajo,
              nunca dentro del flujo normal del historial. */}
          {showScrollToBottom && (
            <button
              className="scroll-to-bottom-btn"
              title="Ir al final"
              onClick={scrollToBottom}
            >
              ↓
            </button>
          )}
        </div>

        <div className="composer-zone">
          <div className="state-strip">
            {turnActive && (
              <div className="live-status-line">
                <img src={amatistaLogo} alt="" className="live-status-logo" />
                <span className="live-status-text">{toolStatus || 'Pensando...'}</span>
                <span className="live-status-meta">
                  {turnElapsedSeconds}s
                  {turnTokens !== null ? ` · ${turnTokens.toLocaleString('es-CR')} tokens` : ''}
                </span>
              </div>
            )}
            <div className="state-pills">
              <span className={activeWorkspaceName ? 'state-pill ok' : 'state-pill'}>
                {activeWorkspaceName ? `Workspace · ${activeWorkspaceName}` : 'Chat sin workspace'}
              </span>
              <span className={activeProvider ? 'state-pill ok' : 'state-pill'}>
                {activeProvider ? `${providerIdentity(activeProvider).name} · ${providerMode}` : 'Sin proveedor'}
              </span>
              <span className={activeModel ? 'state-pill ok' : 'state-pill'}>
                {activeModel?.displayName ?? 'Sin modelo'}
              </span>
              <span
                className={
                  agentState === 'connected'
                    ? 'state-pill connected'
                    : agentState === 'error'
                      ? 'state-pill error'
                      : 'state-pill'
                }
              >
                {agentState === 'connected'
                  ? `Agente · ${agentRuntime}`
                  : agentState === 'connecting'
                    ? 'Conectando...'
                    : agentState === 'error'
                      ? 'Error en el agente'
                      : 'Agente sin iniciar'}
              </span>
              {toolTrustActive && (
                <span className="state-pill trust-active">
                  Modo confianza activo
                  <button
                    className="trust-disable-btn"
                    onClick={() => void api.disableToolTrust()}
                  >
                    Desactivar
                  </button>
                </span>
              )}
              {planModeActive && (
                <span className="state-pill trust-active">
                  {planModeEnforced ? 'Modo plan (reforzado)' : 'Modo plan'}
                  <button
                    className="trust-disable-btn"
                    onClick={() => void api.disablePlanMode()}
                  >
                    Salir
                  </button>
                </span>
              )}
            </div>
            {missing && <div className="state-warning">{missing}</div>}
            {agentError && <div className="state-error">{agentError}</div>}
          </div>

          {/* Fila propia para los checkboxes de sesion (Modo plan/Forzar
              solo lectura/Control de escritorio/Navegador) -- antes vivian
              mezclados con Acceso completo/Esfuerzo/Conectar agente/enviar
              en .composer-row. Pedido explicito del usuario: sacarlos a su
              propia fila, entre los badges de estado (.state-strip) y el
              textarea (.composer) -- solo reposicionamiento visual, cero
              cambio de logica (mismo checked/onChange/disabled/condicion de
              cada uno, copiados tal cual). */}
          <div className="composer-checkbox-row">
            {/* "Modo plan" (docs/_arch/verify_plan_mode_design.md, Tarea 1):
                mismo patron que effort de arriba -- togglear NO desconecta.
                Requiere agente conectado (enablePlanMode() lo exige del
                lado de main, fail-closed) -- el estado real vive en la
                sesion (main), este checkbox solo refleja/dispara la
                transicion via onPlanModeChanged/enablePlanMode/disablePlanMode. */}
            <label className="plan-mode-toggle" title="Pide al modelo explorar y disenar antes de ejecutar -- presenta el plan completo antes de escribir archivos o correr comandos.">
              <input
                type="checkbox"
                checked={planModeActive}
                disabled={agentState !== 'connected'}
                onChange={async event => {
                  if (event.target.checked) {
                    const result = await api.enablePlanMode(planModeEnforcedDraft)
                    if (!result.success) setAgentError(result.error ?? 'No se pudo activar el modo plan.')
                  } else {
                    await api.disablePlanMode()
                  }
                }}
              />
              Modo plan
            </label>
            {!planModeActive && agentRuntime !== 'codex' && (
              <label className="plan-mode-enforce-toggle" title="Ademas del prompt, fuerza el sandbox real a solo lectura mientras dure el plan -- se aplica al activar Modo plan.">
                <input
                  type="checkbox"
                  checked={planModeEnforcedDraft}
                  onChange={event => setPlanModeEnforcedDraft(event.target.checked)}
                />
                Forzar solo lectura
              </label>
            )}

            {/* Familia A (computer use, docs/_arch/verify_computer_use_security_model.md,
                Tarea 1): el toggle SOLO existe en el DOM si ya se
                confirmo la advertencia dura en Configuracion al menos
                una vez -- un usuario que nunca fue a Configuracion ni la
                vio no puede activar esto por accidente desde el
                composer. Esto es la Capa 1 (aprobacion de sesion de
                control) -- las 4 tools SIGUEN pidiendo aprobacion
                individual SIEMPRE (Capa 2, requestHardToolApproval()),
                activar esto NUNCA las saltea. */}
            {settings.computerUseAcknowledged && (
              <label
                className="computer-use-toggle"
                title={`El agente podra mover el mouse/teclado real de esta maquina, en cualquier ventana -- ${COMPUTER_USE_PANIC_KEY_LABEL} lo detiene de inmediato mientras este activo.`}
              >
                <input
                  type="checkbox"
                  checked={computerUseActive}
                  onChange={async event => {
                    const next = event.target.checked
                    setComputerUseActive(next)
                    const result = await api.setComputerUseActive(next)
                    if (!result.success) setComputerUseActive(!next)
                  }}
                />
                Control de escritorio
              </label>
            )}

            {/* Navegador embebido (docs/_arch/verify_embedded_browser_design.md,
                Tarea 3): mismo patron exacto que el toggle de computer
                use de arriba -- solo existe en el DOM tras el aviso
                liviano de Configuracion. Capa 2 (hardConfirm SIEMPRE)
                sigue aplicando por cada accion real de las 4 tools,
                activar esto NUNCA la saltea. */}
            {settings.browserControlAcknowledged && (
              <label
                className="browser-control-toggle"
                title="El agente podra navegar y hacer click/escribir dentro de una vista de navegador embebida en este panel -- cada accion real se aprueba individual."
              >
                <input
                  type="checkbox"
                  checked={browserControlActive}
                  onChange={async event => {
                    const next = event.target.checked
                    setBrowserControlActive(next)
                    const result = await api.setBrowserControlActive(next)
                    if (!result.success) setBrowserControlActive(!next)
                  }}
                />
                Navegador
              </label>
            )}
          </div>

          <div
            className={dragActive ? 'composer composer-drop-active' : 'composer'}
            onContextMenu={event => {
              event.preventDefault()
              onContextMenuRequest({
                type: 'composer',
                x: event.clientX,
                y: event.clientY,
                onCut: () => void cutComposerText(),
                onCopy: () => void copyComposerText(),
                onPaste: () => void pasteComposerText(),
                onSelectAll: () => selectAllComposerText()
              })
            }}
            onDragEnter={event => {
              event.preventDefault()
              setDragActive(true)
            }}
            onDragOver={event => {
              event.preventDefault()
              setDragActive(true)
            }}
            onDragLeave={event => {
              if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                setDragActive(false)
              }
            }}
            onDrop={event => {
              event.preventDefault()
              setDragActive(false)
              void addDroppedFiles(event.dataTransfer.files)
            }}
          >
            {pendingAttachments.length > 0 && (
              <div className="pending-attachments">
                {pendingAttachments.map(attachment => (
                  <AttachmentCard
                    key={attachment.id}
                    attachment={attachment}
                    mode="pending"
                    onOpenImage={onOpenImage}
                    onRemove={() => setPendingAttachments(current => current.filter(item => item.id !== attachment.id))}
                  />
                ))}
              </div>
            )}
            {/* Tema 1 (docs/_arch/verify_message_queue_and_chat_switch_design.md): indicador real
                de que hay un mensaje esperando -- nunca silencioso. "Editar" lo trae de vuelta al
                composer (lo saca de la cola); "Cancelar" lo descarta sin mandarlo. */}
            {/* EXPERIMENTAL DeepSeek PWA: recordatorio MINIMO. La advertencia completa de riesgo (ToS 3.5(3), posible
                suspension de la cuenta) vive SOLO en Configuracion, mostrada una vez antes de poder agregar la
                conexion (mismo patron que computerUseAcknowledged). Tool-calling por texto (docs/_experiments/
                deepseek-pwa-tools/CONTRACT.md, medido real: 8/8 tareas, 15/15 llamadas exactas) -- ya NO es "sin
                herramientas": read_file/write_file/list_dir/run_command reales, con la MISMA aprobacion/sandbox
                que los demas runtimes (nunca un atajo). Aca queda el aviso actualizado + el boton "Ver DeepSeek"
                (opcion b: login/captcha/curiosidad). */}
            {isDeepSeekPwa && (
              <div className="deepseek-pwa-notice">
                <span title="Este runtime puede pedir cualquier herramienta real del catalogo (archivos, comandos, sistema, navegador) via un protocolo de texto -- cada llamada real pide la MISMA aprobacion que cualquier otro runtime, respetando el sandbox del chat; las acciones sensibles (cerrar apps, bloquear pantalla, apagar/reiniciar, controlar mouse/teclado/navegador) piden ademas una confirmacion aparte, siempre.">DeepSeek PWA · tools por protocolo de texto</span>
                <button onClick={() => setDeepseekViewShown(value => !value)}>
                  {deepseekViewShown ? 'Ocultar DeepSeek' : 'Ver DeepSeek'}
                </button>
              </div>
            )}
            {queuedMessage && (
              <div className="queued-message-banner">
                <span className="queued-message-label">
                  Encolado -- se manda cuando termine el turno actual
                </span>
                <span className="queued-message-preview">
                  {queuedMessage.text || (queuedMessage.attachments[0]?.name ?? '')}
                  {queuedMessage.attachments.length > 0
                    ? ` (${queuedMessage.attachments.length} adjunto${queuedMessage.attachments.length === 1 ? '' : 's'})`
                    : ''}
                </span>
                <button className="queued-message-edit" title="Editar antes de que se mande" onClick={() => editQueuedMessage()}>
                  Editar
                </button>
                <button className="queued-message-discard" title="Cancelar -- no mandar este mensaje" onClick={() => discardQueuedMessage()}>
                  ×
                </button>
              </div>
            )}
            <DictationStatus view={dictation.view} />
            {isVoiceTarget && <ConversationStatus conversation={conversation} />}
            <textarea
              ref={textareaRef}
              value={prompt}
              placeholder="Pide lo que quieras"
              onContextMenu={event => {
                event.preventDefault()
                event.stopPropagation()
                onContextMenuRequest({
                  type: 'composer',
                  x: event.clientX,
                  y: event.clientY,
                  onCut: () => void cutComposerText(),
                  onCopy: () => void copyComposerText(),
                  onPaste: () => void pasteComposerText(),
                  onSelectAll: () => selectAllComposerText()
                })
              }}
              onPaste={event => void handleComposerPaste(event)}
              onChange={event => {
                setPrompt(event.target.value)
                if (isVoiceTarget) conversation.hold('Envío frenado: lo estás editando.') // VZ2: escribir frena el envío automático
              }}
              onKeyDown={event => {
                if (event.key === 'Enter' && !event.shiftKey) {
                  event.preventDefault()
                  void sendPrompt()
                }
              }}
            />

            <div className="composer-row">
              <button
                className="attach-btn"
                title="Agregar archivos o imagenes"
                onClick={() => void pickAttachments()}
              >
                +
              </button>
              <select
                value={sandbox}
                onChange={event => {
                  setSandbox(event.target.value as SandboxMode)
                  void disconnect()
                }}
              >
                <option value="read-only">Solo lectura</option>
                <option value="workspace-write">Workspace</option>
                <option value="danger-full-access">Acceso completo</option>
              </select>

              {effortOptions && (
                <select
                  value={effort}
                  onChange={event => setEffort(event.target.value)}
                  title="Nivel de esfuerzo/razonamiento para el proximo turno. Sin seleccion = default del runtime, no se manda ningun valor."
                >
                  <option value="">{activeModel?.runtime === 'deepseek-pwa' ? 'DeepThink: apagado' : 'Esfuerzo: por defecto'}</option>
                  {effortOptions.map(level => (
                    <option key={level} value={level}>{level === DEEPSEEK_PWA_DEEPTHINK_EFFORT ? 'Pensamiento profundo (DeepThink)' : level}</option>
                  ))}
                </select>
              )}

              <div className="grow" />

              <MicButton dictation={dictation} disabled={conversation.active && isVoiceTarget} />
              {/* Mismo requisito que Enviar: un modelo listo (el envio conecta solo si hace falta). */}
              <ConversationButton conversation={conversation} isTarget={isVoiceTarget} disabled={Boolean(missing)} onPress={onConversationPress} />

              {agentState !== 'connected' && (
                <button
                  className="connect-btn"
                  disabled={Boolean(missing) || agentState === 'connecting'}
                  onClick={() => void connectAgent()}
                >
                  {agentState === 'connecting' ? 'Conectando...' : 'Conectar agente'}
                </button>
              )}

              {turnActive ? (
                <>
                  <button
                    className="send-btn stop-btn"
                    title="Detener generacion"
                    onClick={() => void cancelAgent()}
                  >■</button>
                  {/* Tema 1: accion EXPLICITA y separada -- nunca el mismo boton/atajo que el envio o
                      encolado normal (Enter/↑ siguen encolando, nunca cancelan nada). Deshabilitado
                      sin nada que mandar (ni en el composer ni ya encolado): cancelar sin un mensaje
                      nuevo real que mandar es exactamente lo que ya hace el boton "Detener" de al
                      lado. */}
                  <button
                    className="send-btn cancel-and-send-btn"
                    title="Cancela el turno actual de verdad y manda este mensaje de inmediato (no espera a que termine)"
                    disabled={!prompt.trim() && pendingAttachments.length === 0 && !queuedMessage}
                    onClick={() => void cancelAndSendNow()}
                  >⏩</button>
                </>
              ) : (
                <button
                  className="send-btn"
                  disabled={agentState === 'connecting'}
                  onClick={() => void sendPrompt()}
                >↑</button>
              )}
            </div>
          </div>

          {debugOpen && (
            <div className="agent-debug-panel">
              <div className="debug-header">
                <strong>Eventos del agente</strong>
                <button
                  className="debug-clear"
                  onClick={() => setAgentEvents([])}
                >
                  Limpiar
                </button>
              </div>
              <pre>
                {agentEvents.length
                  ? agentEvents.join('\n\n')
                  : 'Sin eventos todavia. Si envias un mensaje y esto queda vacio, el problema esta antes del streaming: conexion, thread/start o turn/start.'}
              </pre>
            </div>
          )}
        </div>
      </section>
    </div>
  )
}

export default function App() {
  const [settings, setSettings] = useState<AppSettings>({ providers: [], projectRoots: [] })
  const [projects, setProjects] = useState<ProjectEntry[]>([])
  const [chatSessions, setChatSessions] = useState<ChatSession[]>([generalChatSession()])
  // Papelera real (soft-delete, docs/_arch/verify_delete_chat_confirm_and_papelera_design.md):
  // solo id/title/deletedAt -- lo minimo para listar y accionar (restaurar/
  // purgar), nunca el historial completo de mensajes (se carga solo si se
  // restaura, via el mismo loadChats() de bootstrap()).
  const [deletedChats, setDeletedChats] = useState<Array<{ id: string; title: string; deletedAt: string }>>([])
  // Presets simples (docs/_arch/verify_simple_presets_design.md): preset
  // elegido para el PROXIMO "+ Nuevo chat" -- '' = sin preset (comportamiento
  // de siempre). No dispara nada al cambiar (a diferencia de sandbox), el
  // boton lo lee recien al hacer click.
  const [selectedPresetId, setSelectedPresetId] = useState('')
  // Preset actualmente en edicion (o recien creado) en el formulario de
  // Settings -- null = ningun preset expandido. Mismo criterio de "staged
  // edit" que editForm de conexiones (Guardar explicito, no por keystroke).
  const [presetDraft, setPresetDraft] = useState<Preset | null>(null)
  const [chats, setChats] = useState<Record<string, ChatMessage[]>>({})
  const [imagePreview, setImagePreview] = useState<ImagePreviewState | null>(null)
  const [contextMenu, setContextMenu] = useState<ContextMenuState>(null)
  // UI, Pieza 2 (docs/_arch/verify_ui_sidebar_header.md Tarea 5): 1 estado
  // nuevo, sin persistir entre reinicios a proposito (mismo criterio que
  // modelMenuOpen/settingsOpen -- estado de UI efimero, no una preferencia
  // que amerite su propio round-trip a settings.json). El grid raiz
  // (.app, main.css) ya tenia una sola propiedad controlando el ancho del
  // sidebar (grid-template-columns) -- confirmado en la investigacion que
  // no hacia falta ninguna reestructuracion de layout para esto.
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [codexAccount, setCodexAccount] = useState<CodexAccountView>({ connected: false })
  const [cliStatus, setCliStatus] = useState<{ codex?: CliStatus; claude?: CliStatus; antigravity?: CliStatus }>({})
  const [authBusy, setAuthBusy] = useState(false)
  // Feature "Configurar MarkItDown" (docs/_arch/verify_markitdown_config_button_design.md):
  // busy propio, no reusa authBusy -- no es una accion de cuenta/login, es
  // una escritura de config puntual, mismo criterio de separacion que ya
  // aplica el resto de esta seccion (ver comentario real junto a
  // "cliYCuentas" sobre acotar esa seccion a cuenta/CLI, no catalogo).
  const [markitdownBusy, setMarkitdownBusy] = useState(false)
  const [notice, setNotice] = useState('')
  // Rediseño real de gestion de modelos (docs/_arch/CONTRACT.md -- "Fix
  // real -- rediseño de gestion de modelos por conexion, expandible
  // inline"): el catalogo de openai-chat/Foundry y el feedback de cada
  // sync dejaron de vivir aca (estado global de TODO el panel, atado a
  // focusedProvider) -- ahora son estado LOCAL de <ConnectionModelsPanel>,
  // una instancia real por fila expandida, nunca compartido entre filas.
  const [expandedModelsProviderIds, setExpandedModelsProviderIds] = useState<Set<string>>(new Set())
  // Rediseño real del resto de Configuracion (pedido explicito del usuario
  // con capturas reales, tras aprobar el rediseño de Conexiones): analisis
  // de 3 opciones (acordeon solo / agrupar por frecuencia con tabs / las 2
  // combinadas) -- se descarto tabs (el codebase no tiene NINGUN patron de
  // tabs hoy, confirmado con grep, pieza de UI nueva para un beneficio
  // marginal ya que Conexiones ya queda primera en el orden del DOM) a
  // favor de acordeon puro para las 8 secciones de uso infrecuente
  // (Agregar conexion/Cuenta ChatGPT/CLI/Compactacion/Generacion de
  // imagenes/Tavily/Presets/Herramientas) -- logra el mismo efecto de
  // "agrupar por frecuencia" (Conexiones arriba y expandida, el resto
  // colapsado) sin el riesgo/costo de introducir navegacion nueva. Mismo
  // patron visual que expandedModelsProviderIds de arriba.
  const [expandedSettingsSections, setExpandedSettingsSections] = useState<Set<string>>(new Set())
  /** Configuracion > Reiniciar configuracion local: true tras el primer click (muestra que se borra y que no). */
  const [resetArmed, setResetArmed] = useState(false)
  // Cerrar Configuracion desarma el reinicio: al volver a abrir, hace falta empezar de nuevo por el primer paso.
  useEffect(() => { if (!settingsOpen) setResetArmed(false) }, [settingsOpen])
  const [isFullscreen, setIsFullscreen] = useState(false)
  const [defaultWorkspace, setDefaultWorkspace] = useState<{ path: string; name: string } | null>(null)
  const [editingChatId, setEditingChatId] = useState<string | null>(null)
  const [editingChatTitle, setEditingChatTitle] = useState('')
  // Fix real (docs/_arch/verify_connection_editing_bug.md): desde f9a5d2d
  // (Paneles-2b) no habia forma de editar nombre/authMode/endpoint/apiKey
  // de una conexion ya creada -- confirmado que no hay ningun mecanismo
  // existente reusable para el trigger (focusedProvider/focusedPanelId solo
  // se activa clickeando DENTRO de un panel de chat, nunca desde una fila
  // de "Conexiones", ver confirmacion puntual previa). Estado dedicado,
  // independiente del bloque de catalogo (focusedProvider) que sigue sin
  // tocarse. editForm es null mientras no se esta editando nada; se llena
  // al entrar en modo edicion (valores actuales del provider) y se
  // descarta al cancelar/guardar -- edicion local hasta que el usuario
  // confirma "Guardar" (updateProvider real recien ahi, con save:true).
  const [editingProviderId, setEditingProviderId] = useState<string | null>(null)
  const [editForm, setEditForm] = useState<{ name: string; authMode: AuthMode; endpoint: string; apiKey: string } | null>(null)
  // Boton "Actualizar modelos" (docs/_arch/verify_model_refresh_design.md):
  // Set en vez de un solo id -- nada impide que el usuario clickee el
  // boton de 2 conexiones distintas casi al mismo tiempo, cada una con su
  // propio tiempo real de espera (Claude tarda notablemente mas que
  // Antigravity/Codex, ver la funcion mas abajo).
  const [refreshingProviderIds, setRefreshingProviderIds] = useState<Set<string>>(new Set())

  // Feature "busqueda web" (docs/_arch/verify_web_search_design.md): mismo
  // criterio exacto que editForm de arriba -- edicion local hasta "Guardar"
  // explicito (nunca se persiste tecla por tecla), inicializado con el
  // valor real ya guardado la primera vez que se abre Configuracion.
  const [tavilyApiKeyDraft, setTavilyApiKeyDraft] = useState(settings.integrations?.tavily?.apiKey ?? '')

  // Fase Paneles-2b, acotado en Fase 22c (docs/_arch/verify_fase22c_disconnect_scope_2026.md):
  // cualquier accion de Configuracion que "cambia el catalogo" llama esto.
  // providerId real (default) => SOLO los paneles cuyo activeChat.providerId
  // coincide reaccionan desconectandose (ver el efecto que lo consume en
  // ChatPanel); providerId===null (explicito, en los 3 call sites
  // genuinamente globales) sigue desconectando TODOS los paneles, sin
  // cambio de comportamiento ahi.
  const [catalogChangeSignal, setCatalogChangeSignal] = useState<{ seq: number; providerId: string | null }>({ seq: 0, providerId: null })
  function disconnectAllPanels(providerId: string | null = null): void {
    setCatalogChangeSignal(current => ({ seq: current.seq + 1, providerId }))
  }

  // Fase Paneles-2b: openPanels/focusedPanelId (Tarea 3 de la
  // investigacion, confirmado que hacia falta un concepto nuevo) +
  // panelStatuses/panelApprovals/panelToolApprovals (lo que cada
  // <ChatPanel> reporta hacia arriba, ver PanelStatus/ApprovalHandle).
  const [openPanels, setOpenPanels] = useState<PanelEntry[]>([])
  /** Fix bug real (docs/_arch/verify_panel_race.md): mismo patron de
   *  ref-espejo ya usado en esta app (activeChatIdRef/turnStepsRef,
   *  ChatPanel) -- openChatInPanel() necesita devolver el panelId real al
   *  llamador ANTES de que termine la funcion, pero cuando se dispara
   *  desde un callback nativo de IPC (panel:openAndConnectRequest, fuera
   *  del sistema de eventos sinteticos de React) el updater de
   *  setOpenPanels() NO corre sincronicamente -- confirmado con logging
   *  real: openChatInPanel() retornaba antes de que el updater se
   *  ejecutara ni una vez, siempre devolviendo null. openPanelsRef se
   *  actualiza tanto por el useEffect (mismo patron que el resto de la
   *  app, cubre re-renders normales) COMO manualmente dentro de
   *  openChatInPanel() mismo (para que el valor ya este actualizado
   *  ANTES del return, sin esperar el proximo render). */
  const openPanelsRef = useRef(openPanels)
  useEffect(() => {
    openPanelsRef.current = openPanels
  }, [openPanels])

  // Mascota Q (decorativa): 5 scripts globales (no ES modules -- exponen
  // window.THREE/window.Mascot/window.initMascotDrag como efecto secundario
  // de ejecutarse, no via export) servidos tal cual desde public/mascot/
  // (Vite los copia verbatim a out/renderer/mascot/, nunca pasan por el
  // bundler ni se transforman). Inyectados por <script> real en orden
  // estricto -- cada uno depende del global que dejo el anterior
  // (three.min.js -> THREE, mascot.js -> window.Mascot, mascot-embed.js
  // arranca el ciclo autonomo, mascot-drag.js -> window.initMascotDrag,
  // consumido por el efecto de mas abajo que posiciona/arma el arrastre del
  // contenedor real). Paths relativos ("mascot/...", no "/mascot/...") --
  // este proyecto sirve index.html por file:// en produccion (confirmado en
  // out/renderer/index.html: Vite ya emite "./assets/..." para su propio
  // bundle, base relativa), un path absoluto resolveria contra la raiz real
  // del filesystem, no contra la carpeta de la app.
  useEffect(() => {
    if (mascotScriptsInjected) return
    mascotScriptsInjected = true
    function loadNext(paths: string[]): void {
      if (paths.length === 0) return
      const [next, ...rest] = paths
      const el = document.createElement('script')
      el.src = next
      el.onload = () => loadNext(rest)
      document.body.appendChild(el)
    }
    // 5to: mascot-cursor.js (window.MascotCursor, Q en modo cursor; no depende de los otros).
    loadNext(['mascot/three.min.js', 'mascot/mascot.js', 'mascot/mascot-embed.js', 'mascot/mascot-drag.js', 'mascot/mascot-cursor.js'])
  }, [])

  // Mascota Q, arrastre real (mascot-drag.js): posicion inicial abajo a la
  // derecha, calculada UNA vez al montar via left/top en px reales (nunca
  // bottom/right -- mascot-drag.js lee/escribe left/top exclusivamente,
  // mezclar los 2 sistemas de coordenadas dejaria el clamp de resize()
  // calculando sobre un eje que el drag real no toca). window.initMascotDrag
  // puede no existir todavia en el primer render (carga async, ver el
  // useEffect de arriba) -- poll corto (100ms, hasta 5s) en vez de asumir
  // que ya esta listo.
  const mascotContainerRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const container: HTMLDivElement | null = mascotContainerRef.current
    if (!container) return
    const MASCOT_MARGIN = 16
    const width = container.offsetWidth || 220
    const height = container.offsetHeight || 150
    container.style.left = `${Math.max(0, window.innerWidth - width - MASCOT_MARGIN)}px`
    container.style.top = `${Math.max(0, window.innerHeight - height - MASCOT_MARGIN)}px`

    let cancelled = false
    let cleanupDrag: (() => void) | null = null
    const pollStart = Date.now()
    function tryInit(el: HTMLDivElement): void {
      if (cancelled) return
      if (window.initMascotDrag) {
        cleanupDrag = window.initMascotDrag(el)
        return
      }
      if (Date.now() - pollStart < 5000) setTimeout(() => tryInit(el), 100)
    }
    tryInit(container)

    return () => {
      cancelled = true
      cleanupDrag?.()
    }
  }, [])

  // Fix real (reporte del usuario -- Problema 2, el mas urgente: la
  // mascota, al quedar posicionada sobre el composer/textarea o el boton
  // "Conectar agente", se comia el click real destinado a lo que estaba
  // debajo -- confirmado con elementFromPoint() real devolviendo el propio
  // <canvas> en vez del elemento real de abajo).
  //
  // Primer intento real (revertido): togglear pointer-events segun hover
  // real del mouse (clase `mascot-active`). Descartado por una razon real
  // encontrada en la VERIFICACION, no en la teoria: para que el usuario
  // pueda clickear lo que esta debajo de la mascota, su cursor tiene que
  // MOVERSE hasta ese mismo punto -- y ese movimiento real vuelve a activar
  // el hover justo antes del click, reactivando pointer-events:auto en el
  // peor momento posible. El hover-based approach falla exactamente en el
  // caso que mas importa.
  //
  // Fix real que si funciona: `.mascot-container` queda SIEMPRE
  // pointer-events:none (main.css) -- transparente a hit-testing en todo
  // momento, sin excepcion. Para que el arrastre siga funcionando pese a
  // eso, este listener (capture phase, en window -- NUNCA
  // preventDefault/stopPropagation, asi que el evento real sigue su curso
  // normal hacia el elemento real de abajo sin interferencia) detecta un
  // pointerdown real cuyas coordenadas caen dentro del rect real actual de
  // la mascota, y le RE-DISPARA un pointerdown sintetico directo (mismo
  // pointerId real -- dispatchEvent() ignora pointer-events por completo,
  // solo importa para hit-testing de eventos REALES del usuario) --
  // mascot-drag.js (sin tocar, contenido externo verbatim) sigue
  // escuchando pointerdown sobre el propio contenedor como siempre, y
  // llama container.setPointerCapture(pointerId) con ese mismo pointerId
  // real: la captura de puntero (spec real de Pointer Events) entrega
  // pointermove/pointerup AL CONTENEDOR sin importar pointer-events,
  // durante el resto del gesto real -- el arrastre completo sigue
  // funcionando igual, mientras el click/focus real tambien le sigue
  // llegando en paralelo a lo que esta debajo -- PERO solo el mousedown
  // inicial: mascot-drag.js llama container.setPointerCapture(pointerId)
  // apenas arranca (antes de saber si va a ser un arrastre real o un click
  // simple, patron estandar de Pointer Events) -- una vez capturado, TODO
  // pointerup/pointermove posterior con ese mismo pointerId se redirige al
  // contenedor real, sin importar pointer-events, INCLUSO si nunca cruzo
  // el umbral real de arrastre. Confirmado real en la verificacion: sin lo
  // de abajo, un click simple (sin arrastre) a traves de la mascota le
  // llegaba el mousedown real al boton de abajo, pero el mouseup/click real
  // se lo quedaba la mascota por la captura -- el boton nunca completaba
  // su propio evento click. Fix: en pointerup, si mascot-dragging NUNCA se
  // activo (mascot-drag.js solo la agrega tras cruzar su propio umbral de
  // 6px -- exportada como clase real, no como funcion, pero alcanza para
  // esto), fue un click simple -- se reenvia un click sintetico real al
  // elemento real de abajo (mismo truco de ocultar+elementFromPoint+
  // restaurar que ya se prueba, sin tocar mascot-drag.js).
  useEffect(() => {
    // Los handlers viven en mascot-pointer.ts (extraidos el 2026-12-08 para probarlos en Node; ver ahi el fix de la
    // recursion del pointerdown reenviado).
    const { onPointerDown, onPointerUp } = createMascotPointerHandlers({
      container: () => mascotContainerRef.current,
      openQ: () => openQRef.current('chat'),
      elementFromPoint: (x, y) => document.elementFromPoint(x, y),
      createPointerDown: init => new PointerEvent('pointerdown', init),
      createClick: init => new MouseEvent('click', { ...init, view: window })
    })
    window.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('pointerup', onPointerUp, true)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('pointerup', onPointerUp, true)
    }
  }, [])

  const [focusedPanelId, setFocusedPanelId] = useState<string | null>(null)
  // Q1 (docs/_experiments/cubic-interface/Q1.md): el globo de Q (su chat o su memoria) junto a la mascota.
  const [qOpen, setQOpen] = useState(false)
  // Banco de pruebas L6 (docs/_experiments/banco-de-pruebas/L6.md): la pantalla del laboratorio.
  const [labOpen, setLabOpen] = useState(false)
  const [qView, setQView] = useState<'chat' | 'memory'>('chat')
  const [qWorkspace, setQWorkspace] = useState<string | null>(null)
  const [qStatus, setQStatus] = useState<PanelStatus | null>(null)
  const openQ = (view: 'chat' | 'memory' = 'chat'): void => {
    setQView(view)
    setQOpen(true)
  }
  const openQRef = useRef(openQ)
  openQRef.current = openQ
  const [panelStatuses, setPanelStatuses] = useState<Record<string, PanelStatus>>({})
  const [panelApprovals, setPanelApprovals] = useState<Record<string, ApprovalHandle | null>>({})
  const [panelToolApprovals, setPanelToolApprovals] = useState<Record<string, ToolApprovalHandle | null>>({})
  /** Fase Paneles-3: panelId -> requestId de main, solo mientras ESE panel
   *  tiene un pedido de auto-open+connect pendiente (ver
   *  handlePanelOpenAndConnectRequest()/handleAutoConnectResult() mas
   *  abajo). Vive en App() (shell), no en ChatPanel -- es el propio
   *  contenedor quien decide que panelId uso openChatInPanel() y quien
   *  necesita reportarle el resultado de vuelta a main. */
  const [pendingAutoConnect, setPendingAutoConnect] = useState<Record<string, string>>({})
  /** F1 del rediseño de sesiones en segundo plano: chats con un turno en
   *  vuelo Y sin ningun panel mostrandolos ahora mismo -- payload completo
   *  (no un diff), emitido por broadcastBackgroundActivity() (main). A
   *  diferencia de panelStatuses (arriba), esto es chat-keyed, no
   *  panel-keyed -- puede describir un chat que no tiene ningun panel
   *  abierto en absoluto, que es justo el caso que panelStatuses no puede
   *  representar. */
  const [backgroundActivity, setBackgroundActivity] = useState<Record<string, { chatTitle: string; startedAt: number }>>({})
  const [backgroundActivityOpen, setBackgroundActivityOpen] = useState(false)

  const focusedStatus = focusedPanelId ? panelStatuses[focusedPanelId] : undefined

  const compactionCandidates = useMemo(() => {
    return providersForDisplay(settings.providers)
      .filter(provider => provider.enabled)
      .flatMap(provider => provider.models
        .filter(model => model.enabled && isApiCapableModel(provider, model))
        .map(model => ({ provider, model })))
  }, [settings.providers])

  /** Presets simples (docs/_arch/verify_simple_presets_design.md): a
   *  diferencia de compactionCandidates/imageGenerationCandidates de
   *  arriba, SIN el filtro isApiCapableModel() -- el proveedor/modelo
   *  preferido de un preset se convierte en el providerId/modelId REAL de
   *  un chat completo (createBlankChat()), no en una llamada de una sola
   *  vuelta -- tiene que incluir tambien runtimes CLI (claude-cli/
   *  antigravity-cli/codex), no solo los API-capable. */
  const presetCandidates = useMemo(() => {
    return providersForDisplay(settings.providers)
      .filter(provider => provider.enabled)
      .flatMap(provider => provider.models
        .filter(model => model.enabled)
        .map(model => ({ provider, model })))
  }, [settings.providers])

  /** Feature "generacion de imagenes": mismo calculo exacto que
   *  compactionCandidates de arriba -- lista PARALELA, no compartida (el
   *  usuario puede elegir modelos distintos para cada cosa). El selector
   *  no filtra por isLikelyImageModel() a proposito: mostrar SOLO los que
   *  matchean la heuristica escondería un modelo real de imagenes con un
   *  nombre atipico -- la sugerencia implicita (resolveConfiguredImageGenerationModel(),
   *  main) es la que usa esa heuristica, no este selector. */
  const imageGenerationCandidates = useMemo(() => {
    return providersForDisplay(settings.providers)
      .filter(provider => provider.enabled)
      .flatMap(provider => provider.models
        .filter(model => model.enabled && isApiCapableModel(provider, model))
        .map(model => ({ provider, model })))
  }, [settings.providers])

  const panelsGridStyle = useMemo((): CSSProperties => {
    const count = openPanels.length
    if (count <= 1) return { gridTemplateColumns: '1fr', gridTemplateRows: '1fr' }
    if (count === 2) return { gridTemplateColumns: 'repeat(2, 1fr)', gridTemplateRows: '1fr' }
    if (count === 3) return { gridTemplateColumns: 'repeat(3, 1fr)', gridTemplateRows: '1fr' }
    return { gridTemplateColumns: 'repeat(2, 1fr)', gridTemplateRows: 'repeat(2, 1fr)' }
  }, [openPanels.length])

  // Espacio cubico (K1): los paneles abiertos son las caras laterales del cubo. Misma estructura que la grilla.
  const cubeEnabled = settings.layoutMode === 'cube'
  const cubePanels = useMemo(() => openPanels.map(entry => ({
    panelId: entry.panelId,
    chatId: entry.chatId,
    title: chatSessions.find(chat => chat.id === entry.chatId)?.title ?? ''
  })), [openPanels, chatSessions])
  const attentionPanelIds = useMemo(() => openPanels
    .filter(entry => panelApprovals[entry.panelId] || panelToolApprovals[entry.panelId])
    .map(entry => entry.panelId), [openPanels, panelApprovals, panelToolApprovals])
  const cube = useCubeView(cubeEnabled, cubePanels, {
    onAddPanel: () => {
      const origin = openPanels.find(entry => entry.panelId === focusedPanelId) ?? openPanels[0]
      if (origin) addPanelForChat(origin.chatId)
    },
    onFrontPanelChange: panelId => setFocusedPanelId(panelId),
    focusedPanelId,
    attentionPanelIds,
    // K3: arriba, tareas y evidencia; abajo, memoria y sistema. Siempre del chat del panel sobre el que se inclino.
    renderInfoFace: (face, context) => face === 'top' ? <TasksFace {...context} /> : <MemoryFace {...context} />
  })

  // Voz, VZ3 (docs/_experiments/cubic-interface/VZ3.md): la conversacion es de la ventana (un solo microfono) y le
  // habla al chat de frente: el panel de frente en el cubo, el enfocado en la grilla, o Q si se le paso ("pasame con
  // Q"). Navegar no la corta. Arriba, abajo, la vista general o una cara sin panel: solo comandos.
  const voiceTargetsRef = useRef(new Map<string, { current: VoiceTarget | null }>())
  const registerVoiceTarget = useCallback((panelId: string, handle: { current: VoiceTarget | null } | null): void => {
    if (handle) voiceTargetsRef.current.set(panelId, handle)
    else voiceTargetsRef.current.delete(panelId)
  }, [])
  const [voiceMode, setVoiceMode] = useState<'front' | 'q'>('front')
  const voiceTargetPanelId = voiceTargetPanel({
    mode: voiceMode,
    qOpen,
    qPanelId: Q_PANEL_ID,
    layout: cubeEnabled ? 'cube' : 'grid',
    focusedPanelId: focusedPanelId ?? openPanels[0]?.panelId ?? null,
    cubeFrontPanelId: cube.frontPanelId
  })
  const voiceTargetOf = (panelId: string | null): VoiceTarget | null => (panelId ? voiceTargetsRef.current.get(panelId)?.current ?? null : null)
  const panelLabel = (panelId: string | null): string => {
    const index = openPanels.findIndex(entry => entry.panelId === panelId)
    if (index < 0) return 'el taller'
    const title = chatSessions.find(chat => chat.id === openPanels[index].chatId)?.title ?? ''
    return `Panel ${index + 1}${title ? ` · ${title}` : ''}`
  }
  /** VZ3: lo que piden los comandos de navegacion por voz. Devuelve el aviso. Nunca envia, aprueba ni cierra un panel. */
  function voiceNavigate(navigation: VoiceNavigation): string {
    if (navigation.kind === 'q') {
      openQ('chat')
      setVoiceMode('q')
      return qModel ? 'Ahora le hablás a Q.' : 'Q todavía no tiene modelo: elegilo en su globo.'
    }
    // Todo lo demas es del taller: si se le hablaba a Q, el globo se cierra y la conversacion vuelve al taller.
    if (voiceMode === 'q') {
      setVoiceMode('front')
      setQOpen(false)
      if (navigation.kind === 'workshop' || navigation.kind === 'back') return `Ahora le hablás al taller (${panelLabel(cubeEnabled ? cube.frontPanelId : focusedPanelId)}).`
    }
    if (navigation.kind === 'workshop') return 'Ya le hablás al taller.'
    if (navigation.kind === 'layout' || (navigation.kind === 'back' && navigation.toCube && !cubeEnabled)) {
      const mode = navigation.kind === 'layout' ? navigation.mode : 'cube'
      mutateSettings(current => ({ ...current, layoutMode: mode }), true)
      return mode === 'cube' ? 'Vista de cubo.' : 'Vista de grilla.'
    }
    if (cubeEnabled) {
      if (cube.applyIntent(navigation)) {
        switch (navigation.kind) {
          case 'ring': return navigation.steps > 0 ? 'Panel siguiente.' : 'Panel anterior.'
          case 'panel': return `${panelLabel(openPanels[navigation.index]?.panelId ?? null)}.`
          case 'top': return 'Arriba: tareas y evidencia (solo comandos).'
          case 'bottom': return 'Abajo: memoria y sistema (solo comandos).'
          case 'overview': return 'Vista general (solo comandos).'
          case 'expand': return 'Ampliado.'
          case 'back': return 'Listo.'
        }
      }
      switch (navigation.kind) {
        case 'panel': return `No hay panel ${navigation.index + 1}.`
        case 'overview': return 'Ya estás en la vista general.'
        case 'expand': return 'Ya está ampliado.'
        case 'back': return 'Ya estás en el panel.'
        default: return 'No hay paneles abiertos.'
      }
    }
    // La grilla: siguiente, anterior y "panel N" mueven el foco (y la conversacion lo sigue).
    if (navigation.kind === 'ring' || navigation.kind === 'panel') {
      if (openPanels.length === 0) return 'No hay paneles abiertos.'
      const current = Math.max(0, openPanels.findIndex(entry => entry.panelId === focusedPanelId))
      const index = navigation.kind === 'ring' ? (current + navigation.steps + openPanels.length) % openPanels.length : navigation.index
      const entry = openPanels[index]
      if (!entry) return `No hay panel ${index + 1}.`
      setFocusedPanelId(entry.panelId)
      return `${panelLabel(entry.panelId)}.`
    }
    return 'Eso es del cubo: decí «vista de cubo».'
  }
  const conversation = useConversation({
    targetPanelId: voiceTargetPanelId,
    getTarget: () => voiceTargetOf(voiceTargetPanelId),
    getCommandTarget: () => voiceTargetOf(cubeEnabled ? cube.derivedPanelId : null),
    voice: settings.voice,
    navigate: voiceNavigate
  })
  /** VZ3: el boton de conversacion de un composer: la prende con ese chat, se la pasa, o la apaga si ya le hablaba. */
  function pressConversation(panelId: string): void {
    if (conversation.active && voiceTargetPanelId === panelId) {
      conversation.stop('Conversación terminada.')
      return
    }
    const toQ = panelId === Q_PANEL_ID
    setVoiceMode(toQ ? 'q' : 'front')
    if (!toQ) {
      if (cubeEnabled) cube.bringPanelToFront(panelId)
      else setFocusedPanelId(panelId)
    }
    if (!conversation.active) conversation.toggle()
  }
  // VZ3: cerrar el globo de Q con el click mientras se le hablaba termina la conversacion (no la pasa sola al taller;
  // por voz, "volvé al taller" si la pasa).
  const conversationRef = useRef(conversation)
  conversationRef.current = conversation
  useEffect(() => {
    if (qOpen || voiceMode !== 'q') return
    setVoiceMode('front')
    if (conversationRef.current.active) conversationRef.current.stop('Cerraste Q: conversación terminada.')
  }, [qOpen, voiceMode])

  // VZ5 (docs/_experiments/cubic-interface/VZ5.md): "oye Q". Escucha mientras Amatista esta abierta, si esta prendido
  // y el detector instalado; se pausa mientras hay una conversacion o un dictado, o con la PC bloqueada. Al oirlo: un
  // aviso, el globo de Q y la conversacion por voz con Q. Esa conversacion termina sola si nadie habla por un rato.
  const { status: voiceInstall } = useVoiceStatus()
  const dictationActive = useAnyDictationActive()
  const [screenLocked, setScreenLocked] = useState(false)
  useEffect(() => {
    void window.universalAgent.voiceScreenLocked().then(setScreenLocked).catch(() => undefined)
    return window.universalAgent.onVoiceScreenLock(event => setScreenLocked(event.locked))
  }, [])
  /** La conversacion en curso la empezo "oye Q" (y desde cuando no hay actividad). */
  const wakeSessionRef = useRef<{ lastActivity: number } | null>(null)
  const wake = useWakeWord({
    enabled: settings.voice?.wakeWord === true && Boolean(voiceInstall?.wakeInstalled),
    paused: conversation.active || dictationActive || screenLocked,
    onWake: () => {
      playWakeChime()
      openQ('chat')
      setVoiceMode('q')
      wakeSessionRef.current = { lastActivity: Date.now() }
      if (!conversationRef.current.active) conversationRef.current.toggle()
    }
  })
  const qTurnActiveRef = useRef(false)
  qTurnActiveRef.current = Boolean(qStatus?.turnActive)
  useEffect(() => {
    if (!conversation.active) {
      wakeSessionRef.current = null
      return
    }
    const timer = window.setInterval(() => {
      const session = wakeSessionRef.current
      if (!session) return
      const busy = conversationRef.current.view.phase !== 'listening' || readingSnapshot().speakingMs !== null || qTurnActiveRef.current
      if (busy) {
        session.lastActivity = Date.now()
        return
      }
      if (Date.now() - session.lastActivity >= WAKE_IDLE_END_MS) {
        wakeSessionRef.current = null
        conversationRef.current.stop('Q vuelve a esperar «oye Q».')
      }
    }, 2000)
    return () => window.clearInterval(timer)
  }, [conversation.active])
  const muteWake = (): void => {
    mutateSettings(current => ({ ...current, voice: { ...current.voice, wakeWord: false } }), true)
  }
  const voiceTargetShown = Boolean(voiceTargetPanelId && voiceTargetsRef.current.has(voiceTargetPanelId))

  // Dialogo de aprobacion: en la grilla, el del panel enfocado o, si no tiene, el de cualquier panel (como siempre).
  // En el cubo (K2, D3), solo el del panel de frente: los de las otras caras van al aviso "Traer al frente" del cubo,
  // para no responder algo sin ver de que panel viene.
  function pickApprovalPanel<T>(byPanel: Record<string, T | null>): string | null {
    if (qOpen && byPanel[Q_PANEL_ID]) return Q_PANEL_ID
    if (labOpen && byPanel[LAB_PANEL_ID]) return LAB_PANEL_ID
    if (cubeEnabled) {
      const front = openPanels.find((_entry, index) => cube.isPanelInteractive(index))
      return front && byPanel[front.panelId] ? front.panelId : null
    }
    if (focusedPanelId && byPanel[focusedPanelId]) return focusedPanelId
    return Object.keys(byPanel).find(panelId => panelId !== Q_PANEL_ID && panelId !== LAB_PANEL_ID && Boolean(byPanel[panelId])) ?? null
  }
  function pickApproval<T>(byPanel: Record<string, T | null>): T | null {
    const panelId = pickApprovalPanel(byPanel)
    return panelId ? byPanel[panelId] ?? null : null
  }
  const visibleApproval = pickApproval(panelApprovals)
  const visibleToolApproval = pickApproval(panelToolApprovals)
  // Q2: de quien es el pedido que se esta aprobando (Q o un panel del taller), para no confundirlos.
  const toolApprovalPanelId = pickApprovalPanel(panelToolApprovals)
  const toolApprovalOrigin = toolApprovalPanelId === Q_PANEL_ID
    ? 'Q'
    : toolApprovalPanelId === LAB_PANEL_ID ? LAB_CHAT_TITLE
    : toolApprovalPanelId ? panelStatuses[toolApprovalPanelId]?.chatTitle ?? null : null

  // Q1: modelo de Q, su chat (con su carpeta propia, que prepara main) y el estado de la mascota.
  const qModel = findQModel(settings)
  useEffect(() => {
    if (!qOpen || !qModel) return
    let cancelled = false
    void window.universalAgent.qPrepare(qModel.provider.id, qModel.model.id).then(result => {
      if (!cancelled) setQWorkspace(result.workspacePath)
    })
    return () => { cancelled = true }
  }, [qOpen, qModel?.provider.id, qModel?.model.id])
  const qChatSessions = useMemo((): ChatSession[] => [
    {
      id: Q_CHAT_ID,
      title: Q_CHAT_TITLE,
      workspacePath: qWorkspace ?? undefined,
      workspaceName: 'Q',
      providerId: qModel?.provider.id,
      modelId: qModel?.model.id
    },
    ...chatSessions.filter(chat => !isReservedChat(chat.id))
  ], [chatSessions, qWorkspace, qModel?.provider.id, qModel?.model.id])
  // L5: el analista del laboratorio (su chat reservado, con la carpeta vacia que prepara main).
  const labModel = findLabModel(settings)
  const [labWorkspace, setLabWorkspace] = useState<string | null>(null)
  useEffect(() => {
    if (!labOpen || !labModel) return
    let cancelled = false
    void window.universalAgent.labPrepareChat(labModel.provider.id, labModel.model.id).then(result => {
      if (!cancelled) setLabWorkspace(result.workspacePath)
    })
    return () => { cancelled = true }
  }, [labOpen, labModel?.provider.id, labModel?.model.id])
  const labChatSessions = useMemo((): ChatSession[] => [
    {
      id: LAB_CHAT_ID,
      title: LAB_CHAT_TITLE,
      workspacePath: labWorkspace ?? undefined,
      workspaceName: 'Laboratorio',
      providerId: labModel?.provider.id,
      modelId: labModel?.model.id
    },
    ...chatSessions.filter(chat => !isReservedChat(chat.id))
  ], [chatSessions, labWorkspace, labModel?.provider.id, labModel?.model.id])
  const reader = useReader()
  const qSpeaking = Boolean(reader.messageId && (chats[Q_CHAT_ID] ?? []).some(message => message.id === reader.messageId))
  const [qCelebrating, setQCelebrating] = useState(false)
  const qWasActiveRef = useRef(false)
  useEffect(() => {
    const active = Boolean(qStatus?.turnActive)
    if (qWasActiveRef.current && !active && qStatus?.agentState !== 'error') {
      setQCelebrating(true)
      const timer = window.setTimeout(() => setQCelebrating(false), 2500)
      qWasActiveRef.current = active
      return () => window.clearTimeout(timer)
    }
    qWasActiveRef.current = active
  }, [qStatus?.turnActive, qStatus?.agentState])
  const qMascotState: string | null = qStatus?.listening ? 'listening'
    : qStatus?.toolRunning ? 'working'
      : qStatus?.turnActive ? 'thinking'
        : qSpeaking ? 'speaking'
          : qStatus?.agentState === 'error' && qOpen ? 'scared'
            : qCelebrating ? 'happy'
              : null
  useEffect(() => {
    window.__mascotHold = Boolean(qMascotState)
    window.Mascot?.setState(qMascotState ?? 'idle')
    // Q en modo cursor: mientras Q ejecuta una herramienta, la mascota se vuelve el cursor que recorre la ventana.
    if (qMascotState === 'working') window.MascotCursor?.start()
    else window.MascotCursor?.finish()
  }, [qMascotState])
  // Al abrir el chat de Q, el foco va a su composer.
  useEffect(() => {
    if (!qOpen || qView !== 'chat' || !qWorkspace) return
    const timer = window.setTimeout(() => document.querySelector<HTMLTextAreaElement>('.q-drawer .composer textarea')?.focus(), 60)
    return () => window.clearTimeout(timer)
  }, [qOpen, qView, qWorkspace])

  useEffect(() => {
    void bootstrap()
    void window.universalAgent.getFullscreen().then(setIsFullscreen)
    const stopFullscreen = window.universalAgent.onFullscreenChanged(setIsFullscreen)
    return () => { stopFullscreen() }
  }, [])

  // Fase Paneles-3: listener a nivel de SHELL (no dentro de ChatPanel) --
  // ver onPanelOpenAndConnectRequest() en preload/index.ts. Suscrito una
  // sola vez (deps []), mismo criterio que el resto de los listeners de
  // esta app (onAgentEvent/onIncomingMessage en ChatPanel, onFullscreenChanged
  // aca mismo) -- seguro pese a que handlePanelOpenAndConnectRequest() se
  // recrea en cada render, porque su logica interna nunca lee estado
  // directo del closure (openChatInPanel()/setPendingAutoConnect() usan
  // siempre la forma funcional de setState).
  useEffect(() => {
    const stop = window.universalAgent.onPanelOpenAndConnectRequest(({ requestId, chatId, connect }) => {
      handlePanelOpenAndConnectRequest(requestId, chatId, connect !== false)
    })
    return () => stop()
  }, [])

  // F1 del rediseño de sesiones en segundo plano: mismo patron de listener
  // a nivel de SHELL que onPanelOpenAndConnectRequest de arriba (deps [],
  // un solo listener real durante toda la vida de App()).
  useEffect(() => {
    const stop = window.universalAgent.onBackgroundActivityChanged(({ chats }) => {
      setBackgroundActivity(chats)
    })
    return () => stop()
  }, [])

  // E3.1: main creo o termino el chat hijo de una sub-tarea en segundo plano. La lista se relee de la base; de los
  // mensajes solo se toman los del chat avisado y los de chats que este renderer todavia no tenia (los de los demas
  // los lleva su propio panel, y pisarlos con la base podria borrar lo que se esta mostrando en vivo).
  useEffect(() => {
    let disposed = false
    const stop = window.universalAgent.onChatsChanged(({ chatId }) => {
      void window.universalAgent.loadChats().then(storedChats => {
        if (disposed) return
        setChatSessions(storedChats.sessions.filter(chat => !isReservedChat(chat.id)).map(chat => ({
          id: chat.id,
          title: chat.title,
          workspacePath: chat.workspacePath,
          workspaceName: chat.workspaceName,
          updatedAt: chat.updatedAt,
          providerId: chat.providerId,
          modelId: chat.modelId,
          parentChatId: chat.parentChatId
        })))
        setChats(current => {
          const next = { ...current }
          for (const [id, messages] of Object.entries(storedChats.messages)) {
            if (id === chatId || !(id in current)) next[id] = messages.map(toChatMessage)
          }
          return next
        })
      }).catch(error => console.error('[amatista] lista de chats', error))
    })
    return () => {
      disposed = true
      stop()
    }
  }, [])

  // Acceso remoto F0 (docs/_experiments/remote-control/CONTRACT.md): estado del puente de red, empujado por main en
  // cada cambio (dispositivo conectado, solicitud de emparejamiento, revocacion). Mismo patron de listener de SHELL.
  const [remoteStatus, setRemoteStatus] = useState<RemoteAccessStatus | null>(null)
  // E1.8: claves guardadas que main no pudo descifrar (se conservan; ver settings-store.ts).
  const [secretWarningDismissed, setSecretWarningDismissed] = useState(false)
  const unreadableSecretLabels = [
    ...settings.providers.filter(provider => provider.apiKeyUnreadable && !provider.apiKey).map(provider => `API key de «${provider.name}»`),
    ...(settings.integrations?.tavily?.apiKeyUnreadable && !settings.integrations.tavily.apiKey ? ['API key de Tavily'] : []),
    ...(settings.integrations?.elevenlabs?.apiKeyUnreadable && !settings.integrations.elevenlabs.apiKey ? ['API key de ElevenLabs'] : [])
  ]
  const [remotePairing, setRemotePairing] = useState<{ url: string; svg: string; expiresAt: number } | null>(null)
  useEffect(() => {
    let alive = true
    void window.universalAgent.getRemoteAccessStatus().then(status => { if (alive) setRemoteStatus(status) })
    const stop = window.universalAgent.onRemoteAccessStatus(status => {
      setRemoteStatus(status)
      // El QR es de un solo uso: en cuanto un telefono presenta el codigo (o se cancela), deja de mostrarse.
      if (!status.pairing.active) setRemotePairing(null)
    })
    return () => { alive = false; stop() }
  }, [])
  useEffect(() => {
    if (!remotePairing) return
    const timer = setTimeout(() => {
      setRemotePairing(null)
      void window.universalAgent.getRemoteAccessStatus().then(setRemoteStatus)
    }, Math.max(0, remotePairing.expiresAt - Date.now()))
    return () => clearTimeout(timer)
  }, [remotePairing])

  // Reloj real SOLO mientras el popover agregado esta abierto -- el badge
  // por chat (punto de color) no necesita "tiempo transcurrido" en vivo,
  // solo la lista expandida lo muestra, asi que este timer no corre (cero
  // re-renders extra) el resto del tiempo.
  const [backgroundActivityNow, setBackgroundActivityNow] = useState(() => Date.now())
  useEffect(() => {
    if (!backgroundActivityOpen) return
    const interval = setInterval(() => setBackgroundActivityNow(Date.now()), 1000)
    return () => clearInterval(interval)
  }, [backgroundActivityOpen])

  useEffect(() => {
    document.title = `AMATISTA ${__APP_VERSION__}`
  }, [])

  useEffect(() => {
    const closeMenuByMouse = (event: MouseEvent) => {
      if (event.button === 2) return
      setContextMenu(null)
    }
    const closeMenuByBlur = () => setContextMenu(null)
    window.addEventListener('mousedown', closeMenuByMouse)
    window.addEventListener('blur', closeMenuByBlur)
    return () => {
      window.removeEventListener('mousedown', closeMenuByMouse)
      window.removeEventListener('blur', closeMenuByBlur)
    }
  }, [])

  async function persist(next: AppSettings): Promise<void> {
    setSettings(next)
    await window.universalAgent.saveSettings(next)
  }

  function mutateSettings(updater: (current: AppSettings) => AppSettings, save = false): void {
    setSettings(current => {
      const next = updater(current)
      if (save) void window.universalAgent.saveSettings(next)
      return next
    })
  }

  /** Fase Paneles-2b: reemplaza los usos de ensureStoredChat() que NO
   *  tienen (ni necesitan) un panel real conectado detras -- crear un chat
   *  en blanco (bootstrap/migracion/"+ Nuevo chat"/proyecto nuevo) nunca
   *  debe estampar un providerId/modelId ajeno, asi que esto persiste
   *  exactamente lo que el `chat` YA trae (normalmente nada, para uno
   *  nuevo; lo restaurado, para uno migrado) -- sin la logica de "si sos
   *  el chat activo, usa la sesion conectada" que ensureStoredChat() (ahora
   *  dentro de ChatPanel) SI necesita para su propio caso de uso real
   *  (bumpear provider/model tras un turno). */
  /** Presets simples (docs/_arch/verify_simple_presets_design.md):
   *  `personaText` opcional, SOLO pasado por createBlankChat() cuando el
   *  usuario elige un preset -- el resto de los call sites existentes
   *  (sidebar, "Agregar panel", migracion) siguen sin pasarlo, mismo
   *  comportamiento de siempre (ensureChatSession() lo guarda como NULL en
   *  ese caso, y nunca lo toca de nuevo en updates posteriores de este
   *  mismo chat). */
  function persistChatSessionMeta(chat: ChatSession, personaText?: string): void {
    void window.universalAgent.ensureChatSession({
      id: chat.id,
      title: chat.title,
      workspacePath: chat.workspacePath,
      workspaceName: chat.workspaceName,
      providerId: chat.providerId,
      modelId: chat.modelId,
      runtime: undefined,
      parentChatId: chat.parentChatId,
      personaText
    })
  }

  /** Fase Paneles-2b: unico punto real de "abrir un chat en un panel" --
   *  aplica la restriccion confirmada (mismo chat nunca en 2 paneles a la
   *  vez): si `chatId` ya esta abierto en algun panel, listo, solo enfoca
   *  ESE (nunca crea ni mueve nada mas). Si no, y se paso `targetPanelId`
   *  (un panel ya abierto), ese panel cambia de chat. Si no se paso
   *  ninguno (ej. "Agregar panel"), crea uno nuevo -- hasta MAX_PANELS.
   *
   *  Fase Paneles-3: 2 cambios sobre la version de Paneles-2b, ambos
   *  necesarios para el auto-open real, ninguno cambia el comportamiento
   *  para los call sites existentes (sidebar, "+ Nuevo chat", "Agregar
   *  panel"):
   *  (1) `window.alert()` -- BLOQUEANTE, congelaba TODA la app (los 4
   *      paneles, no solo el intento nuevo) hasta que un humano hacia
   *      click -- se reemplaza por `setNotice()`, el mismo mecanismo no
   *      bloqueante que ya usa el resto de la app. Critico para el
   *      auto-open: un pedido disparado por send_to_window puede no tener
   *      ningun humano mirando la pantalla en ese momento.
   *  (2) Devuelve el `panelId` real que termino usando (o `null` si
   *      rechazo por tope) -- el handshake de auto-open (ver
   *      handlePanelOpenAndConnectRequest() mas abajo) necesita saber
   *      exactamente que panel disparar a conectar.
   *
   *  Fix bug real (docs/_arch/verify_panel_race.md), confirmado con
   *  logging real: la afirmacion de que "React invoca el updater de
   *  forma sincronica al llamarlo" es FALSA cuando esta funcion se
   *  dispara desde un callback nativo de IPC (panel:openAndConnectRequest,
   *  fuera del sistema de eventos sinteticos de React) -- el updater de
   *  `setOpenPanels()` corria DESPUES de que la funcion ya habia hecho su
   *  `return`, devolviendo siempre `null` (el valor inicial nunca
   *  actualizado) sin importar el resultado real. `handlePanelOpenAndConnectRequest()`
   *  reportaba entonces el error hardcodeado de MAX_PANELS aunque el
   *  panel se abriera bien unos milisegundos despues.
   *
   *  Fix: el `panelId` que se devuelve se calcula ANTES, leyendo
   *  `openPanelsRef.current` (mismo patron de ref-espejo que
   *  activeChatIdRef/turnStepsRef en ChatPanel) -- sincronico de verdad,
   *  nunca depende de si React difiere el updater o no. El ref se
   *  actualiza manualmente aca mismo con la MISMA decision (ademas del
   *  useEffect que lo mantiene al dia en cada render), para que llamadas
   *  encadenadas en el mismo tick tambien vean el estado correcto.
   *  `setOpenPanels(current => {...})` sigue siendo la unica fuente real
   *  de verdad para el estado de React -- su logica interna no cambia,
   *  solo reusa el `panelId` ya decidido en vez de generar uno nuevo. */
  function openChatInPanel(chatId: string, targetPanelId?: string): string | null {
    const snapshot = openPanelsRef.current
    const alreadyOpen = snapshot.find(entry => entry.chatId === chatId)
    const targetIsOpen = !alreadyOpen && Boolean(targetPanelId) && snapshot.some(entry => entry.panelId === targetPanelId)
    const overCap = !alreadyOpen && !targetIsOpen && snapshot.length >= MAX_PANELS
    const candidatePanelId = alreadyOpen
      ? alreadyOpen.panelId
      : targetIsOpen
        ? targetPanelId!
        : overCap
          ? null
          : crypto.randomUUID()

    if (candidatePanelId && !alreadyOpen) {
      openPanelsRef.current = targetIsOpen
        ? snapshot.map(entry => entry.panelId === targetPanelId ? { ...entry, chatId } : entry)
        : [...snapshot, { panelId: candidatePanelId, chatId }]
    }

    setOpenPanels(current => {
      const already = current.find(entry => entry.chatId === chatId)
      if (already) {
        setFocusedPanelId(already.panelId)
        return current
      }
      if (targetPanelId && current.some(entry => entry.panelId === targetPanelId)) {
        setFocusedPanelId(targetPanelId)
        return current.map(entry => entry.panelId === targetPanelId ? { ...entry, chatId } : entry)
      }
      if (current.length >= MAX_PANELS) {
        setNotice(`Ya hay ${MAX_PANELS} paneles abiertos -- el maximo. Cerra uno para agregar otro.`)
        return current
      }
      setFocusedPanelId(candidatePanelId!)
      return [...current, { panelId: candidatePanelId!, chatId }]
    })

    return candidatePanelId
  }

  /** Fix bug real (docs/_arch/verify_panel_naming.md): resolveOrCreateChatForPath()
   *  con forceNew=true SIEMPRE crea un ChatSession nuevo, pero cada
   *  "Agregar panel" desde el mismo origen le pasaba el MISMO nombre
   *  (origin.workspaceName ?? origin.title) sin desambiguar -- 2 clicks
   *  seguidos producian 2 chats DISTINTOS (ids reales distintos) con el
   *  MISMO titulo. findChatSessionByTitle() (chat-store.ts), usado por
   *  send_to_window, resuelve por titulo via `ORDER BY updated_at DESC
   *  LIMIT 1` -- con titulos duplicados, un mensaje dirigido al panel
   *  "de antes" terminaba en el panel MAS RECIENTE con ese titulo (el
   *  que tuvo actividad ultimo), nunca en el que el usuario realmente
   *  queria. Mismo criterio case-insensitive que esa funcion (COLLATE
   *  NOCASE), pero contra `chatSessions` en memoria -- no hace falta
   *  otro roundtrip a SQLite, la lista ya esta completa en el renderer. */
  function generateUniquePanelTitle(baseName: string): string {
    let suffix = 2
    while (true) {
      const candidate = `${baseName} — Panel ${suffix}`
      const taken = chatSessions.some(chat => chat.title.toLowerCase() === candidate.toLowerCase())
      if (!taken) return candidate
      suffix += 1
    }
  }

  /** Fix bug real (docs/_arch/verify_workspace_name_conflation.md):
   *  resuelve la RAIZ REAL del grupo (mismo workspacePath) antes de
   *  generar el proximo nombre -- nunca asume que `origin.workspaceName`
   *  ya esta limpio, porque puede venir de datos viejos ya contaminados
   *  (bug de resolveOrCreateChatForPath(), ver ahi mismo) o de agregar un
   *  panel desde un panel que a su vez YA es hijo (no el principal).
   *  Prioridad: (1) origin mismo, si ya esta limpio -- caso normal, sin
   *  busqueda. (2) el primer hermano del mismo workspacePath con
   *  workspaceName limpio -- la fuente de verdad real cuando sobrevive.
   *  (3) el primer hermano sin parentChatId (raiz por linaje) -- si ni
   *  siquiera queda un nombre limpio en el grupo. (4) origin mismo --
   *  ultimo fallback, `origin` siempre esta incluido en `siblings` asi
   *  que en la practica nunca hace falta llegar aca. */
  function resolveGroupRoot(origin: ChatSession): ChatSession {
    if (!PANEL_SUFFIX_RE.test(origin.workspaceName ?? origin.title)) return origin
    const siblings = chatSessions.filter(chat => chat.workspacePath === origin.workspacePath)
    return (
      siblings.find(chat => !PANEL_SUFFIX_RE.test(chat.workspaceName ?? chat.title)) ??
      siblings.find(chat => !chat.parentChatId) ??
      origin
    )
  }

  /** Fix bug real (docs/_arch/verify_panel_bugs.md, Tarea 0 del FIX 2):
   *  "Agregar panel" desde un chat con workspace debe crear un chat
   *  NUEVO en ese mismo workspace y abrirlo en un panel nuevo -- nunca
   *  reabrir/enfocar el chat de origen (ese era el bug: openChatInPanel
   *  con el chatId de origen solo enfocaba el panel existente, via la
   *  regla de no-duplicados, en vez de agregar nada). Sin workspacePath
   *  en el chat de origen (chat general) no hay nada que replicar --
   *  se avisa claro, sin abrir ningun panel.
   *
   *  Fix bug real (docs/_arch/verify_workspace_name_conflation.md): el
   *  nuevo hijo es siempre hermano de la RAIZ REAL del grupo
   *  (resolveGroupRoot()), nunca hijo directo de `origin` si `origin` a
   *  su vez ya era un hijo (contaminado o no) -- `parentChatId` apunta a
   *  `root.id`, y el nombre base para el titulo/workspaceName nuevo sale
   *  del nombre LIMPIO de esa raiz (con un ultimo strip de
   *  PANEL_SUFFIX_RE por si ni la raiz encontrada esta limpia, mejor
   *  esfuerzo documentado en la migracion real de chat-store.ts). */
  function addPanelForChat(chatId: string): void {
    const origin = chatSessions.find(chat => chat.id === chatId)
    if (!origin?.workspacePath) {
      setNotice('Este chat no tiene workspace -- no se puede agregar panel.')
      return
    }
    const root = resolveGroupRoot(origin)
    const rawRootName = root.workspaceName ?? root.title
    const baseName = PANEL_SUFFIX_RE.test(rawRootName) ? rawRootName.replace(PANEL_SUFFIX_RE, '') : rawRootName
    const uniqueTitle = generateUniquePanelTitle(baseName)
    const chat = resolveOrCreateChatForPath(origin.workspacePath, uniqueTitle, true, root.id, baseName)
    openChatInPanel(chat.id)
  }

  /** Fase Paneles-2b, Tarea 4: nunca cierra el ultimo panel (dejaria la
   *  app sin ninguna conversacion visible) -- mismo criterio conservador
   *  que datos que otras fases de esta app tratan como invariante minima
   *  (siempre hay al menos un chat/proyecto activo). Desconecta la sesion
   *  de ESE panel exactamente como ya se desconecta cualquier sesion hoy
   *  (api.disconnectAgent(), mismo call que disconnect() usa siempre). */
  /** Fix bug real (docs/_arch/verify_closepanel_race.md): openPanelsRef.current
   *  quedaba desincronizado hasta el proximo useEffect (que corre DESPUES
   *  del commit+paint -- ventana real medida ~4ms, no teorica). Si un
   *  auto-open del orquestador (send_to_window, medido real: ~17s desde
   *  la aprobacion hasta llegar al renderer -- ventana de oportunidad
   *  real, no un timing imposible) caia en esa ventana, openChatInPanel()
   *  leia el ref TODAVIA con el panel recien cerrado -- si ese panel
   *  mostraba justo el chat destino, `alreadyOpen` matcheaba la entrada
   *  stale y el codigo "resucitaba" el panel cerrado REUSANDO su mismo
   *  panelId (confirmado real 2 veces, mismo UUID en el log de
   *  closePanel() tras el "cierre" del panel resucitado), arrastrando
   *  cualquier estado viejo que hubiera quedado en sessionRegistry para
   *  ese id. Mismo patron de ref-espejo que openChatInPanel() ya usa para
   *  el caso inverso (abrir) -- el ref se actualiza ACA MISMO, sincronico,
   *  con el MISMO guard que el updater de abajo (nunca cierra el ultimo
   *  panel) para que ref y estado real de React nunca diverjan en que
   *  panel se cierra de verdad. setOpenPanels() sigue siendo la unica
   *  fuente real de verdad para el estado de React -- su logica interna
   *  no cambia. */
  function closePanel(panelId: string): void {
    if (openPanelsRef.current.length > 1 && openPanelsRef.current.some(entry => entry.panelId === panelId)) {
      openPanelsRef.current = openPanelsRef.current.filter(entry => entry.panelId !== panelId)
    }
    setOpenPanels(current => {
      if (current.length <= 1) return current
      const next = current.filter(entry => entry.panelId !== panelId)
      if (focusedPanelId === panelId) setFocusedPanelId(next[0]?.panelId ?? null)
      return next
    })
    // F0 del rediseño de sesiones en segundo plano: cerrar un panel ya NO
    // mata la sesion del chat que mostraba -- detachFromChat() apaga
    // Familia A de inmediato si estaba prendida (mismo mecanismo real que
    // cualquier otro detach) y libera este panelId, pero el turno, si habia
    // uno en curso, sigue corriendo en segundo plano (mismo backstop de
    // main como red de seguridad). deleteChat() (mas abajo) reusa
    // closePanel() para la parte de UI, pero llama a
    // window.universalAgent.disconnectChat(chatId) aparte para la
    // desconexion REAL del chat eliminado -- ya no puede confiar en que
    // cerrar/redirigir este panel la dispare.
    void window.universalAgent.forPanel(panelId).detachFromChat()
    setPanelStatuses(current => {
      const next = { ...current }
      delete next[panelId]
      return next
    })
    setPanelApprovals(current => {
      const next = { ...current }
      delete next[panelId]
      return next
    })
    setPanelToolApprovals(current => {
      const next = { ...current }
      delete next[panelId]
      return next
    })
    // Fase Paneles-3: si justo habia un pedido de auto-open+connect
    // pendiente para este panel y lo cerraron en el medio, no queda nadie
    // para reportarle el resultado a main -- se limpia el estado local
    // (para que no quede "colgado" visualmente) y el pedido en main se
    // resuelve solo, mas tarde, por el timeout real (nunca se cuelga
    // para siempre, ver PANEL_OPEN_AND_CONNECT_TIMEOUT_MS).
    setPendingAutoConnect(current => {
      if (!(panelId in current)) return current
      const next = { ...current }
      delete next[panelId]
      return next
    })
  }

  /** Fase Paneles-3: handshake completo, 2 pasos, disparado por el pedido
   *  real de main (send_to_window a un chat sin panel abierto). Paso 1:
   *  abrir/enfocar el chat -- SIEMPRE via openChatInPanel() real, nunca
   *  escribiendo setOpenPanels() directo (confirmado en la investigacion
   *  como el UNICO punto que preserva la proteccion de no-duplicados).
   *  Si el tope de MAX_PANELS lo rechaza (panelId === null), responde
   *  limpio de una -- no hay paso 2 que esperar. Paso 2: le pide a ESE
   *  panel especifico que se conecte solo (autoConnectRequestId), y la
   *  propia ChatPanel reporta el resultado real via
   *  handleAutoConnectResult() cuando termina.
   *
   *  E1.1 (docs/_arch/evolucion/CONTRACT_E1_EJECUCION_CONFIABLE.md §3.7): con
   *  `connect === false` el chat ya tiene una sesion conectada en segundo
   *  plano -- solo se abre el panel (su agent:attach lo muestra conectado),
   *  sin connectAgent(), que empieza con disconnectSession() y le borraria
   *  hilo, confianza y modo plan. Se responde apenas se abre; main espera
   *  por su cuenta a que el panel quede mostrando el chat. */
  function handlePanelOpenAndConnectRequest(requestId: string, chatId: string, connect = true): void {
    const panelId = openChatInPanel(chatId)
    if (!panelId) {
      void window.universalAgent.respondPanelOpenAndConnect({
        requestId,
        success: false,
        error: `Ya hay ${MAX_PANELS} paneles abiertos -- el maximo. No se pudo auto-abrir uno mas.`
      })
      return
    }
    if (!connect) {
      void window.universalAgent.respondPanelOpenAndConnect({ requestId, success: true, panelId })
      return
    }
    setPendingAutoConnect(current => ({ ...current, [panelId]: requestId }))
  }

  /** Fase Paneles-3: cierre del handshake -- llamado por el propio
   *  ChatPanel (`onAutoConnectResult`) cuando su intento de auto-conexion
   *  (disparado por el paso 2 de arriba) termina, exito o error. */
  function handleAutoConnectResult(panelId: string, success: boolean, error?: string): void {
    const requestId = pendingAutoConnect[panelId]
    if (!requestId) return
    setPendingAutoConnect(current => {
      const next = { ...current }
      delete next[panelId]
      return next
    })
    void window.universalAgent.respondPanelOpenAndConnect({
      requestId,
      success,
      panelId: success ? panelId : undefined,
      error
    })
  }

  /** Presets simples (docs/_arch/verify_simple_presets_design.md): `presetId`
   *  opcional -- si matchea un preset real de settings.presets, aplica
   *  providerId/modelId (campos YA existentes en ChatSession, confirmado
   *  que persistChatSessionMeta() ya los reenvia sin cambios) y persiste
   *  personaText UNA vez (nunca se re-aplica en turnos/reconexiones
   *  posteriores). Sin presetId (el flujo de siempre: sidebar, "Agregar
   *  panel", migracion), comportamiento identico al de antes -- ningun
   *  campo nuevo se toca. */
  function createBlankChat(presetId?: string): ChatSession {
    // Fix real (reporte del usuario): antes heredaba workspacePath/workspaceName
    // del panel enfocado (o, sin eso, del defaultWorkspace generico) -- un
    // "+ Nuevo chat" cualquiera terminaba con el workspace de lo ultimo que
    // el usuario hubiera estado mirando, sin pedirlo, y ese chat quedaba
    // "huerfano" en CHATS (con subtitulo de carpeta real) porque nunca paso
    // por resolveOrCreateProjectChat()/una raiz registrada en PROYECTOS. Un
    // chat nuevo por esta via arranca SIEMPRE sin workspace -- el unico
    // camino real que debe setearlo a proposito es "+ nueva sesion" DESDE
    // una carpeta ya registrada en PROYECTOS (newProjectSessionInFocusedPanel()
    // -> resolveOrCreateProjectChat() -> resolveOrCreateChatForPath(), funcion
    // totalmente separada de esta, sin cambios). Sin workspacePath, el turno
    // real sigue funcionando -- ipc-agent.ts:642-644 ya resuelve un cwd real
    // (defaultChatWorkspace()) del lado de main si payload.workspace viene
    // vacio, independiente de este campo.
    const preset = presetId ? settings.presets?.find(item => item.id === presetId) : undefined
    const chat: ChatSession = {
      id: crypto.randomUUID(),
      title: 'Chat nuevo',
      providerId: preset?.providerId,
      modelId: preset?.modelId
    }
    setChatSessions(current => [chat, ...current])
    persistChatSessionMeta(chat, preset?.personaText)
    return chat
  }

  function handleNewChatClick(presetId?: string): void {
    const chat = createBlankChat(presetId)
    openChatInPanel(chat.id, focusedPanelId ?? undefined)
    setNotice('')
  }

  /** FIX addPanelForChat (docs/_arch/verify_panel_bugs.md, Tarea 0 del
   *  FIX 2): logica real de "buscar el chat mas reciente de este path,
   *  o crear uno nuevo", extraida de resolveOrCreateProjectChat() para
   *  no depender de un ProjectEntry completo -- id/rootId son
   *  obligatorios en ese tipo (src/shared/types.ts) y no existen para
   *  un chat que nunca vino de un ProjectEntry real (ej. un chat
   *  general con workspacePath adjunto a mano). Unico punto real de
   *  creacion/reuso de un ChatSession por path, reusado por los 3 call
   *  sites (los 2 de proyecto + addPanelForChat).
   *
   *  Fix bug real (docs/_arch/verify_workspace_name_conflation.md):
   *  `title`/`workspaceName` eran el MISMO parametro (`name`) -- un
   *  "Agregar panel" grababa el titulo COMPUESTO ("X — Panel 2") como
   *  workspaceName del chat nuevo, en vez del nombre limpio del
   *  workspace. Encadenado, esto producia titulos tipo
   *  "X — Panel 2 — Panel 3" en el siguiente "Agregar panel". 5to
   *  parametro opcional `workspaceName` -- si se pasa, se usa tal cual;
   *  si no (los 2 call sites de proyecto no lo necesitan, `name` YA es
   *  el nombre limpio para esos casos), cae a `name` -- sin cambio de
   *  comportamiento para esos 2 casos. */
  function resolveOrCreateChatForPath(path: string, name: string, forceNew: boolean, parentChatId?: string, workspaceName?: string): ChatSession {
    if (!forceNew) {
      const existing = chatSessions
        .filter(chat => chat.workspacePath === path)
        .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''))[0]
      if (existing) return existing
    }
    const chat: ChatSession = {
      id: crypto.randomUUID(),
      title: name,
      workspacePath: path,
      workspaceName: workspaceName ?? name,
      updatedAt: new Date().toISOString(),
      parentChatId
    }
    setChatSessions(current => [chat, ...current])
    persistChatSessionMeta(chat)
    return chat
  }

  function resolveOrCreateProjectChat(project: ProjectEntry, forceNew: boolean): ChatSession {
    return resolveOrCreateChatForPath(project.path, project.name, forceNew)
  }

  /**
   * Sidebar de PROYECTOS limpio (docs/_arch/verify_project_sidebar_clarity_design.md,
   * Tarea 2b, opcion (a) -- la mas chica, sin containment de carpetas):
   * MISMO filtro exacto que ya usa resolveOrCreateChatForPath() 2 funciones
   * arriba (`chat.workspacePath === path`, sobre `chatSessions` ya en
   * memoria, sin IPC nuevo), sin el `.sort()[0]` final -- ahi se necesitaba
   * solo el mas reciente, aca hace falta la lista completa. Igualdad EXACTA
   * de path a proposito, no contencion de carpeta (`isWithinFolder()`
   * vive en main, el renderer no importa `node:path`) -- un chat en una
   * subcarpeta no cuenta para su raiz, decision de diseño explicita (opcion
   * (b), mas grande, queda para una sesion futura si hace falta).
   */
  function chatsForWorkspacePath(path: string): ChatSession[] {
    return chatSessions
      .filter(chat => chat.workspacePath === path)
      .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''))
  }

  /**
   * "Abrir todos los paneles" (pedido directo del usuario, reusa la misma
   * consulta de `chatsForWorkspacePath()` de arriba -- misma pieza de
   * datos, ahora consumida por una accion nueva en vez de solo el render).
   * Reabre TODOS los chats reales de una carpeta de proyecto como paneles
   * simultaneos, hasta MAX_PANELS -- para volver a ver el conjunto completo
   * de un proyecto de un vistazo.
   *
   * Priorizacion si hay mas de MAX_PANELS chats reales: los mas recientes
   * por actividad -- `chatsForWorkspacePath()` YA devuelve `updatedAt` DESC
   * (mismo campo/criterio que ordena la seccion CHATS), asi que un simple
   * `.slice(0, MAX_PANELS)` alcanza, sin logica de prioridad nueva.
   *
   * `openChatInPanel()` (sin cambios) ya resuelve el dedup real -- un chat
   * de esta carpeta ya abierto en otro panel se REUSA (enfoca ese panel),
   * nunca duplica -- y el tope de MAX_PANELS GLOBAL (no solo de esta
   * carpeta: si ya habia paneles abiertos de OTRAS carpetas ocupando
   * lugar, cuentan igual) via el mismo mecanismo real que ya usa el resto
   * de la app.
   *
   * Aviso agregado real (hallazgo de la investigacion previa,
   * verify_restore_panel_view_design.md, Tarea 1c): llamar
   * `openChatInPanel()` en loop dispara su propio `setNotice()` interno
   * SOLO cuando rechaza por tope -- se deja que eso pase tal cual (no se
   * suprime, no se modifica esa funcion), y el `setNotice()` de ESTA
   * funcion corre DESPUES del loop completo, asi que es la ULTIMA
   * actualizacion de ese mismo estado -- gana ella sola, mismo mecanismo
   * de "el ultimo setNotice() gana" que ya resuelve el problema de que se
   * pisen entre si, sin necesitar tocar openChatInPanel().
   */
  function openAllPanelsForProject(root: ProjectRoot): void {
    const chats = chatsForWorkspacePath(root.path)
    if (chats.length === 0) return

    const selected = chats.slice(0, MAX_PANELS)
    let opened = 0
    let reused = 0
    let rejectedByCap = 0
    for (const chat of selected) {
      const wasAlreadyOpen = openPanelsRef.current.some(entry => entry.chatId === chat.id)
      const panelId = openChatInPanel(chat.id)
      if (!panelId) rejectedByCap++
      else if (wasAlreadyOpen) reused++
      else opened++
    }
    const skippedByPriority = chats.length - selected.length

    const parts: string[] = []
    if (opened > 0) parts.push(`${opened} panel${opened === 1 ? '' : 'es'} nuevo${opened === 1 ? '' : 's'} abierto${opened === 1 ? '' : 's'}`)
    if (reused > 0) parts.push(`${reused} ya estaba${reused === 1 ? '' : 'n'} abierto${reused === 1 ? '' : 's'} (reutilizado${reused === 1 ? '' : 's'})`)
    if (rejectedByCap > 0) parts.push(`${rejectedByCap} no entraron -- ya se llego al maximo de ${MAX_PANELS} paneles`)
    if (skippedByPriority > 0) {
      parts.push(`${skippedByPriority} chat${skippedByPriority === 1 ? '' : 's'} mas de esta carpeta no se abrieron -- se priorizan los ${MAX_PANELS} mas recientes`)
    }
    setNotice(`"${root.name}": ${parts.join(', ')}.`)
  }

  /** Fase 21.5, generalizado a paneles en Paneles-2b: clic normal en
   *  PROYECTOS -- vuelve al chat MAS RECIENTE con este workspacePath en el
   *  panel enfocado (o lo enfoca si ya esta abierto en otro panel, via la
   *  regla de no-duplicados de openChatInPanel). */
  function openProjectInFocusedPanel(project: ProjectEntry): void {
    const chat = resolveOrCreateProjectChat(project, false)
    openChatInPanel(chat.id, focusedPanelId ?? undefined)
  }

  /** Fase 21.5 Tarea 2, generalizado a paneles: SIEMPRE crea una sesion
   *  adicional en el panel enfocado, nunca reutiliza una existente. */
  function newProjectSessionInFocusedPanel(project: ProjectEntry): void {
    const chat = resolveOrCreateProjectChat(project, true)
    openChatInPanel(chat.id, focusedPanelId ?? undefined)
  }

  function updateProvider(
    providerId: string,
    updater: (provider: ProviderProfile) => ProviderProfile,
    save = false
  ): void {
    mutateSettings(current => ({
      ...current,
      providers: current.providers.map(provider =>
        provider.id === providerId ? updater(provider) : provider
      )
    }), save)
  }

  /** Fase Paneles-2b: equivalente shell-level de setActiveChatModel() (que
   *  ahora vive dentro de ChatPanel, para el caso del acordeon de modelo
   *  de CADA panel) -- usado solo por addProvider()/addDeepSeekProvider(),
   *  que se disparan desde Configuracion (sin ningun panel propio) pero
   *  necesitan dejar seleccionado el proveedor recien creado para ALGUN
   *  chat real: el del panel enfocado. */
  function setFocusedChatModel(providerId: string, modelId: string | undefined): void {
    const chatId = focusedPanelId ? openPanels.find(entry => entry.panelId === focusedPanelId)?.chatId : undefined
    if (!chatId) return
    const chat = chatSessions.find(item => item.id === chatId)
    setChatSessions(current => current.map(item => item.id === chatId ? { ...item, providerId, modelId } : item))
    void window.universalAgent.ensureChatSession({
      id: chatId,
      title: chat?.title ?? '',
      workspacePath: chat?.workspacePath,
      workspaceName: chat?.workspaceName,
      providerId,
      modelId,
      runtime: focusedStatus?.agentRuntime || undefined
    })
  }

  function addProvider(type: ProviderType, authMode: AuthMode): void {
    if (type === 'deepseek-pwa' && !settings.deepseekPwaAcknowledged) {
      setNotice('DeepSeek PWA esta bloqueado: primero acepta la advertencia de riesgo en Configuracion.')
      return
    }
    // Fix real (bug reportado: duplicados reales de Anthropic/Antigravity
    // suscripcion en settings.json del usuario, hasta 3 de una a la vez):
    // mismo chequeo de deduplicacion que loginCodex() ya tenia (buscar
    // primero, solo agregar si no existe) -- antes esta funcion creaba una
    // conexion nueva SIEMPRE, sin importar que ya hubiera una del mismo
    // type+authMode. Acotado a authMode:'subscription' a proposito -- esas
    // conexiones se autentican por sesion del SO (keyring/CLI, confirmado
    // real para Claude y Antigravity: la cuenta real vive en el keyring de
    // Windows, no en la conexion), asi que 2 nunca representan cuentas
    // reales distintas, siempre son la misma cuenta duplicada. Las de
    // authMode:'api-key' (Claude via Azure, OpenAI-compatible, OpenRouter,
    // etc.) quedan SIN tocar -- ahi si tiene sentido real agregar mas de
    // una (endpoints/keys genuinamente distintos).
    if (authMode === 'subscription') {
      const existing = settings.providers.find(item => item.type === type && item.authMode === 'subscription')
      if (existing) {
        setNotice(`Ya existe una conexion de este tipo por suscripcion: "${existing.name}". No se crea una duplicada.`)
        return
      }
    }
    const provider = newProvider(type, authMode)
    mutateSettings(current => ({
      ...current,
      providers: [...current.providers, provider]
    }), true)
    setFocusedChatModel(provider.id, provider.models[0]?.id)
    disconnectAllPanels(provider.id)
  }

  function addDeepSeekProvider(): void {
    const provider = newDeepSeekProvider()
    mutateSettings(current => ({
      ...current,
      providers: [...current.providers, provider]
    }), true)
    setFocusedChatModel(provider.id, provider.models[0]?.id)
    disconnectAllPanels(provider.id)
  }

  function deleteProvider(providerId: string): void {
    const provider = settings.providers.find(item => item.id === providerId)
    if (!provider) return

    // Fix real (docs/_arch/verify_connection_editing_bug.md, Tarea 4):
    // borrar una conexion NO borra el historial de los chats que la usaban
    // (chat_sessions vive en SQLite, atado a chatId, no a providerId) pero
    // SI deja su providerId huerfano -- pickProvider() cae en silencio a
    // otra conexion en el proximo turno de esos chats, sin ningun aviso.
    // Conteo real ANTES de confirmar, no a ciegas.
    const affectedChats = chatSessions.filter(chat => chat.providerId === providerId).length
    const confirmMessage = affectedChats > 0
      ? `Eliminar la conexion "${provider.name}"? ${affectedChats} chat${affectedChats === 1 ? '' : 's'} que la usa${affectedChats === 1 ? '' : 'n'} pasara${affectedChats === 1 ? '' : 'n'} a otra conexion disponible.`
      : `Eliminar la conexion "${provider.name}"?`
    if (!window.confirm(confirmMessage)) return

    mutateSettings(current => {
      const providers = current.providers.filter(item => item.id !== providerId)
      const nextProvider = providers.find(item => item.enabled)
      const nextModel = pickModel(nextProvider)
      return {
        ...current,
        providers,
        activeProviderId: nextProvider?.id,
        activeModelId: nextModel?.id
      }
    }, true)
    disconnectAllPanels(providerId)
  }

  function toggleProvider(providerId: string): void {
    updateProvider(providerId, provider => ({ ...provider, enabled: !provider.enabled }), true)
    disconnectAllPanels(providerId)
  }

  /** Presets simples (docs/_arch/verify_simple_presets_design.md): CRUD
   *  mismo patron que providers[] (mutateSettings(), reemplazo total del
   *  array) -- sin ningun credencial de por medio, sin disconnectAllPanels()
   *  (un preset no esta "conectado" a nada, solo se aplica al CREAR un chat
   *  nuevo). */
  function addPreset(): void {
    const preset: Preset = { id: crypto.randomUUID(), name: 'Preset nuevo', personaText: '' }
    mutateSettings(current => ({ ...current, presets: [...(current.presets ?? []), preset] }), true)
    setPresetDraft(preset)
  }

  function savePresetDraft(): void {
    if (!presetDraft) return
    const trimmedName = presetDraft.name.trim() || 'Preset sin nombre'
    mutateSettings(current => ({
      ...current,
      presets: (current.presets ?? []).map(item => item.id === presetDraft.id ? { ...presetDraft, name: trimmedName } : item)
    }), true)
    setPresetDraft(null)
  }

  function deletePreset(presetId: string): void {
    const preset = settings.presets?.find(item => item.id === presetId)
    if (!preset || !window.confirm(`Eliminar el preset "${preset.name}"?`)) return
    mutateSettings(current => ({
      ...current,
      presets: (current.presets ?? []).filter(item => item.id !== presetId)
    }), true)
    if (selectedPresetId === presetId) setSelectedPresetId('')
    if (presetDraft?.id === presetId) setPresetDraft(null)
  }

  function addManualModel(provider: ProviderProfile): void {
    const runtime = runtimeFor(provider.type, provider.authMode)
    const model: ModelProfile = {
      id: crypto.randomUUID(),
      providerId: provider.id,
      displayName: 'Nuevo modelo',
      model: '',
      runtime,
      enabled: true,
      capabilities: { tools: true, reasoning: true, vision: true, web: provider.type === 'google' }
    }
    updateProvider(provider.id, current => ({ ...current, models: [...current.models, model] }))
  }

  function deleteModel(providerId: string, modelId: string): void {
    mutateSettings(current => {
      const providers = current.providers.map(provider =>
        provider.id === providerId
          ? { ...provider, models: provider.models.filter(model => model.id !== modelId) }
          : provider
      )
      const provider = providers.find(item => item.id === providerId)
      const replacement = pickModel(provider)
      return {
        ...current,
        providers,
        activeModelId: current.activeModelId === modelId ? replacement?.id : current.activeModelId
      }
    }, true)
    disconnectAllPanels(providerId)
  }

  function toggleModel(providerId: string, modelId: string): void {
    updateProvider(providerId, provider => ({
      ...provider,
      models: provider.models.map(model =>
        model.id === modelId ? { ...model, enabled: !model.enabled } : model
      )
    }), true)
    disconnectAllPanels(providerId)
  }

  function toggleModelsExpanded(providerId: string): void {
    setExpandedModelsProviderIds(current => {
      const next = new Set(current)
      if (next.has(providerId)) next.delete(providerId)
      else next.add(providerId)
      return next
    })
  }

  function toggleSettingsSection(key: string): void {
    setExpandedSettingsSections(current => {
      const next = new Set(current)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  /**
   * Boton "Actualizar modelos" (docs/_arch/verify_model_refresh_design.md):
   * mecanismo de descubrimiento DISTINTO por type (confirmado real, ver el
   * doc) -- esta funcion solo arma el ModelProfile real de cada candidato
   * nuevo y hace el merge "SOLO AGREGAR" (nunca toca/reemplaza lo
   * existente, ni siquiera re-verifica). `existingValues` (los `model.model`
   * ya presentes) viaja al proceso main para que Claude no gaste turnos
   * reales verificando algo que el usuario ya tiene -- Antigravity/Codex
   * tambien lo usan para no ofrecer de nuevo lo ya agregado, aunque sus
   * mecanismos no necesiten un turno real por candidato (ver el doc).
   *
   * `onFeedback` (rediseño real, docs/_arch/CONTRACT.md): parametro nuevo,
   * default `setNotice` -- CERO cambio de comportamiento para el boton de
   * la fila de Conexiones (anthropic/antigravity, sigue ahi, sigue usando
   * el {notice} global tal cual). El unico caller que pasa un callback
   * explicito es <ConnectionModelsPanel> para Codex (Tarea 3 del diseño:
   * sus 2 mecanismos de sync viven juntos en la fila expandida, con
   * feedback pegado ahi, no al final de la pagina). La logica real de
   * descubrimiento/merge de abajo no cambio ni una linea.
   */
  async function refreshModelsForProvider(provider: ProviderProfile, onFeedback: (text: string) => void = setNotice): Promise<void> {
    if (refreshingProviderIds.has(provider.id)) return
    setRefreshingProviderIds(current => new Set(current).add(provider.id))
    const identityName = providerIdentity(provider).name
    try {
      const existingValues = provider.models.map(model => model.model)
      let additions: ModelProfile[] = []

      if (provider.type === 'anthropic') {
        const found = await window.universalAgent.refreshClaudeModels(existingValues)
        additions = found.map(item => ({
          id: crypto.randomUUID(),
          providerId: provider.id,
          displayName: item.displayName,
          model: item.model,
          runtime: 'claude-cli',
          enabled: true,
          capabilities: { tools: true, reasoning: true, vision: true, web: false },
          reasoningLevels: ['low', 'medium', 'high']
        }))
      } else if (provider.type === 'antigravity') {
        const found = await window.universalAgent.refreshAntigravityModels(existingValues)
        additions = found.map(item => ({
          id: crypto.randomUUID(),
          providerId: provider.id,
          displayName: item.displayName,
          model: item.model,
          runtime: 'antigravity-cli',
          enabled: true,
          capabilities: { tools: true, reasoning: true, vision: true, web: false },
          reasoningLevels: ['low', 'medium', 'high']
        }))
      } else if (provider.type === 'openai-codex') {
        // Reusa el mecanismo YA EXISTENTE en produccion (listCodexModels(),
        // el mismo RPC model/list que syncCodexProvider() ya usa) -- a
        // diferencia de syncCodexProvider() (reemplazo completo), aca el
        // merge es "solo agregar": se filtra contra existingValues antes
        // de construir los ModelProfile nuevos, nunca se tocan los que ya
        // estan.
        const catalog = await window.universalAgent.listCodexModels()
        const existingSet = new Set(existingValues)
        additions = catalog
          .filter(item => !existingSet.has(item.id))
          .map(item => ({
            id: crypto.randomUUID(),
            providerId: provider.id,
            displayName: item.displayName,
            model: item.id,
            runtime: 'codex-subscription',
            enabled: true,
            capabilities: { tools: true, reasoning: true, vision: true, web: false },
            reasoningLevels: item.supportedReasoningEfforts.filter(
              (effort): effort is 'low' | 'medium' | 'high' => effort === 'low' || effort === 'medium' || effort === 'high'
            )
          }))
      } else {
        return
      }

      if (additions.length === 0) {
        onFeedback(`${identityName}: sin modelos nuevos -- ya tenes todos los confirmados reales.`)
        return
      }

      updateProvider(provider.id, current => ({ ...current, models: [...current.models, ...additions] }), true)
      onFeedback(`${identityName}: se agregaron ${additions.length} modelo(s) nuevo(s) -- ${additions.map(model => model.displayName).join(', ')}.`)
    } catch (error) {
      onFeedback(`${identityName}: error actualizando modelos -- ${String(error)}`)
    } finally {
      setRefreshingProviderIds(current => {
        const next = new Set(current)
        next.delete(provider.id)
        return next
      })
    }
  }

  function setCompactionModel(providerId: string | undefined, modelId: string | undefined): void {
    mutateSettings(current => ({
      ...current,
      compactionProviderId: providerId,
      compactionModelId: modelId
    }), true)
  }

  /** Feature "generacion de imagenes": mismo patron exacto que
   *  setCompactionModel() de arriba -- funcion PARALELA, no compartida. */
  function setImageGenerationModel(providerId: string | undefined, modelId: string | undefined): void {
    mutateSettings(current => ({
      ...current,
      imageGenerationProviderId: providerId,
      imageGenerationModelId: modelId
    }), true)
  }

  /** Feature "busqueda web": guarda el valor STAGED (tavilyApiKeyDraft), no
   *  el que ya estaba -- mismo patron que "Guardar" en edicion de conexion
   *  (updateProvider con editForm.apiKey). Vacio/solo espacios = borra la
   *  integracion (settings-store.ts ya trata un apiKey vacio como "sin
   *  integracion", mismo criterio que decryptSecret/encryptSecret con
   *  provider.apiKey). */
  function saveTavilyApiKey(): void {
    const trimmed = tavilyApiKeyDraft.trim()
    mutateSettings(current => ({
      ...current,
      integrations: { ...current.integrations, tavily: trimmed ? { apiKey: trimmed } : undefined }
    }), true)
    setNotice(trimmed ? 'API key de Tavily guardada.' : 'API key de Tavily eliminada -- web_search/web_fetch dejan de estar disponibles.')
  }

  async function toggleFullscreen(): Promise<void> {
    const next = await window.universalAgent.setFullscreen(!isFullscreen)
    setIsFullscreen(next)
  }

  async function openAgentsMd(): Promise<void> {
    const panelId = focusedPanelId
    if (!panelId) return
    try {
      const result = await window.universalAgent.forPanel(panelId).openOrCreateAgentsMd()
      setNotice(result.created
        ? 'AGENTS.md creado y abierto en el editor del sistema.'
        : 'AGENTS.md abierto en el editor del sistema.')
    } catch (error) {
      setNotice(String(error))
    }
  }

  /** Feature "Configurar MarkItDown" (docs/_arch/verify_markitdown_config_button_design.md):
   *  mismo mecanismo real de resolucion de workspace que openAgentsMd()
   *  (focusedPanelId -> el panel real enfocado) -- el guard de "sin
   *  panel/workspace activo" vive del lado de main (mcp:configureMarkitdown),
   *  aca solo se evita la llamada IPC si ni siquiera hay un panel enfocado. */
  async function configureMarkitdown(): Promise<void> {
    const panelId = focusedPanelId
    if (!panelId) {
      setNotice('No hay panel/workspace activo -- conecta un panel primero.')
      return
    }
    setMarkitdownBusy(true)
    try {
      const result = await window.universalAgent.forPanel(panelId).configureMarkitdown()
      setNotice(result.message)
    } catch (error) {
      setNotice(String(error))
    } finally {
      setMarkitdownBusy(false)
    }
  }

  async function syncCodexProvider(base: AppSettings, providerId: string): Promise<AppSettings> {
    const provider = base.providers.find(item => item.id === providerId)
    if (!provider) return base

    const catalog: CodexCatalogModel[] = await window.universalAgent.listCodexModels()
    const existing = new Map(provider.models.map(model => [model.model, model]))
    const oldActiveModel = provider.models.find(model => model.id === base.activeModelId)?.model

    const models: ModelProfile[] = catalog.map(item => {
      const previous = existing.get(item.id)
      const efforts = item.supportedReasoningEfforts.filter(
        effort => effort === 'low' || effort === 'medium' || effort === 'high'
      ) as Array<'low' | 'medium' | 'high'>

      return {
        id: previous?.id ?? crypto.randomUUID(),
        providerId: provider.id,
        displayName: item.displayName,
        model: item.id,
        runtime: 'codex-subscription',
        enabled: previous?.enabled ?? true,
        capabilities: { tools: true, reasoning: true, vision: true, web: false },
        reasoningLevels: efforts
      }
    })

    const replacement = models.find(m => m.model === oldActiveModel && m.enabled)
      ?? models.find(m => m.enabled)

    return {
      ...base,
      providers: base.providers.map(item => item.id === provider.id ? { ...item, models } : item),
      activeProviderId: base.activeProviderId ?? provider.id,
      activeModelId:
        base.activeProviderId === provider.id || !base.activeProviderId
          ? replacement?.id
          : base.activeModelId
    }
  }

  /**
   * Rediseño real de gestion de modelos (docs/_arch/CONTRACT.md): reemplaza
   * syncCodexModels()/syncOpenAiChatCatalog()/syncFoundryCatalog()/
   * addFoundryCatalogModel()/addCatalogModel() -- las ultimas 4 pasaron a
   * vivir DENTRO de <ConnectionModelsPanel> como funciones locales, con
   * estado de catalogo/feedback local a esa instancia (nunca mas
   * openAiChatCatalog/foundryCatalog globales atados a focusedProvider).
   * syncCodexProvider() (reemplazo completo, arriba, SIN CAMBIOS) se
   * mantiene como funcion aparte -- este wrapper solo la invoca con el
   * `provider` real de la fila expandida (nunca focusedStatus) y devuelve
   * un mensaje en vez de escribir en el {notice} global, para que
   * <ConnectionModelsPanel> lo muestre pegado a la fila.
   */
  async function syncCodexFull(provider: ProviderProfile): Promise<string> {
    const next = await syncCodexProvider(settings, provider.id)
    await persist(next)
    disconnectAllPanels(provider.id)
    return 'Catalogo Codex reemplazado por completo.'
  }

  async function loginCodex(): Promise<void> {
    setAuthBusy(true)
    setNotice('Abriendo login oficial de ChatGPT...')
    try {
      await window.universalAgent.loginCodexAccount()
      setNotice('Completa el login en el navegador. Detectando sesion...')

      for (let attempt = 0; attempt < 30; attempt += 1) {
        await new Promise(resolve => setTimeout(resolve, 2000))
        const parsed = parseCodexAccount(await window.universalAgent.readCodexAccount())
        setCodexAccount(parsed)
        if (!parsed.connected) continue

        let next = settings
        let provider = next.providers.find(
          p => p.type === 'openai-codex' && p.authMode === 'subscription'
        )
        if (!provider) {
          provider = newProvider('openai-codex', 'subscription')
          next = {
            ...next,
            providers: [provider, ...next.providers],
            activeProviderId: provider.id
          }
        }
        next = await syncCodexProvider(next, provider.id)
        await persist(next)
        setNotice('ChatGPT conectado y modelos Codex sincronizados.')
        break
      }
    } catch (error) {
      setNotice(String(error))
    } finally {
      setAuthBusy(false)
    }
  }

  async function checkCodexAccount(): Promise<void> {
    setAuthBusy(true)
    try {
      const parsed = parseCodexAccount(await window.universalAgent.readCodexAccount())
      setCodexAccount(parsed)
      const provider = settings.providers.find(p => p.id === focusedStatus?.providerId)
      if (parsed.connected && provider?.type === 'openai-codex') {
        await persist(await syncCodexProvider(settings, provider.id))
      }
      setNotice(parsed.connected ? 'Cuenta ChatGPT activa.' : 'No hay sesion ChatGPT activa.')
    } catch (error) {
      setNotice(String(error))
    } finally {
      setAuthBusy(false)
    }
  }

  async function logoutCodex(): Promise<void> {
    if (!window.confirm('Cerrar la sesion Codex / ChatGPT?')) return
    await window.universalAgent.logoutCodexAccount()
    setCodexAccount({ connected: false })
    setNotice('Sesion ChatGPT cerrada.')
    // null explicito -- cierre de cuenta OAuth, genuinamente global, afecta
    // a cualquier sesion que use openai-codex sin importar el proveedor.
    disconnectAllPanels(null)
  }

  async function refreshCliStatus(): Promise<void> {
    setCliStatus(await window.universalAgent.getCliStatus())
  }

  async function installClaudeCli(): Promise<void> {
    setAuthBusy(true)
    setNotice('Instalando Claude Code CLI con npm. Puede tardar varios minutos...')

    try {
      const result = await window.universalAgent.installClaudeCli()
      setCliStatus(await window.universalAgent.getCliStatus())
      setNotice(
        result.status?.installed
          ? `Claude Code CLI instalado: ${result.status.version ?? 'version detectada'}`
          : 'Instalacion ejecutada, pero Claude Code CLI todavia no fue detectado. Revisa PATH o reinicia la terminal.'
      )
    } catch (error) {
      setNotice(`ERROR instalando Claude Code CLI: ${String(error)}`)
    } finally {
      setAuthBusy(false)
    }
  }

  // Integracion de Antigravity CLI: mismo patron exacto que
  // installClaudeCli() de arriba.
  async function installAntigravityCli(): Promise<void> {
    setAuthBusy(true)
    setNotice('Instalando Antigravity CLI con el instalador oficial. Puede tardar varios minutos...')

    try {
      const result = await window.universalAgent.installAntigravityCli()
      setCliStatus(await window.universalAgent.getCliStatus())
      setNotice(
        result.status?.installed
          ? `Antigravity CLI instalado: ${result.status.version ?? 'version detectada'}`
          : 'Instalacion ejecutada, pero Antigravity CLI todavia no fue detectado. Revisa PATH o reinicia la terminal.'
      )
    } catch (error) {
      setNotice(`ERROR instalando Antigravity CLI: ${String(error)}`)
    } finally {
      setAuthBusy(false)
    }
  }

  /**
   * Reintegracion de claude-cli: generalizada de vuelta a los 2 CLIs por
   * suscripcion (antes solo Gemini, openGeminiCliLogin() de un solo tipo)
   * -- mismo IPC de siempre (auth:openCliLogin(providerType)), que ya
   * soportaba ambos del lado main (ver ipc-cli.ts) sin cambio. Integracion
   * de Antigravity CLI: generalizada de nuevo a 3 tipos, mismo IPC.
   *
   * Retiro de gemini-cli (docs/_arch/verify_gemini_cli_removal_scope.md,
   * verify_gemini_cli_removal.md): vuelve a 2 tipos -- 'google' salio del
   * parametro, ya no hay ningun CLI de Gemini que loguear.
   */
  async function openCliLogin(providerType: 'anthropic' | 'antigravity'): Promise<void> {
    const status = providerType === 'anthropic' ? cliStatus.claude : cliStatus.antigravity

    if (!status?.installed) {
      setNotice(
        providerType === 'anthropic'
          ? 'Claude Code CLI no esta instalado. Instalalo primero y despues pulsa Revisar CLI.'
          : 'Antigravity CLI no esta instalado. Instalalo primero y despues pulsa Revisar CLI.'
      )
      return
    }

    try {
      await window.universalAgent.openCliLogin(providerType)
      setNotice(
        providerType === 'anthropic'
          ? 'Se abrio Claude Code. Completa el login oficial alli.'
          : 'Se abrio Antigravity CLI. Completa el login con tu cuenta Google alli.'
      )
    } catch (error) {
      setNotice(String(error))
    }
  }

  function cliInstallHint(providerType: 'anthropic' | 'antigravity'): string {
    if (providerType === 'anthropic') return 'Instala Claude Code y verifica que el comando claude funcione en PowerShell o CMD.'
    return 'Instala Antigravity CLI con el boton Instalar Antigravity CLI; luego pulsa Revisar CLI.'
  }

  /** E2.2 (decision del usuario, contrato E2 §7.3): purga manual del registro de turnos sin tarea. */
  async function purgeTasklessRunEvents(): Promise<void> {
    if (!window.confirm('¿Borrar el registro interno de todos los turnos sin tarea ya terminados? Los mensajes del chat no se tocan.')) return
    try {
      const result = await window.universalAgent.purgeTasklessRunEvents()
      setNotice(result.events > 0 ? `Registro borrado: ${result.events} eventos de ${result.runs} turnos.` : 'No había registro de turnos sin tarea para borrar.')
    } catch (error) {
      setNotice(`No se pudo borrar el registro: ${String(error)}`)
    }
  }

  /** Lo llama solo el segundo paso de Configuracion > Reiniciar configuracion local (el primero arma resetArmed). */
  async function resetLocalState(): Promise<void> {
    setResetArmed(false)
    const next = await window.universalAgent.resetLocalState()
    setSettings(next)
    setProjects([])
    setChats({})
    const firstChat = defaultWorkspace
      ? { ...generalChatSession(), workspacePath: defaultWorkspace.path, workspaceName: defaultWorkspace.name }
      : generalChatSession()
    setChatSessions([firstChat])
    persistChatSessionMeta(firstChat)
    const panelId = crypto.randomUUID()
    setOpenPanels([{ panelId, chatId: firstChat.id }])
    setFocusedPanelId(panelId)
    setPanelStatuses({})
    setPanelApprovals({})
    setPanelToolApprovals({})
    setNotice('Configuracion local reiniciada. Agrega una carpeta raiz nueva.')
    await refreshCliStatus()
  }

  async function removeProjectRoot(rootId: string): Promise<void> {
    const ok = window.confirm(
      'Quitar esta carpeta raiz de AMATISTA? No borra archivos del disco.'
    )

    if (!ok) return

    const next = await window.universalAgent.removeProjectRoot(rootId)
    setSettings(next)
    setProjects(await window.universalAgent.listProjects())
    setNotice('Carpeta raiz removida de la configuracion.')
    // null explicito -- filtro real de este cambio es workspace/root, no
    // providerId (otra dimension, fuera de alcance de este fix, ver
    // docs/_arch/verify_fase22c_disconnect_scope_2026.md); se mantiene
    // amplio a proposito, sin regresion respecto al comportamiento previo.
    disconnectAllPanels(null)
  }

  /** Fix real de la carrera de settings:save (investigacion completa en
   *  docs/_arch/verify_settings_race.md): el invoke de arriba (Canal 1,
   *  projects:addRoot en main) YA agrego y persistio el root real a disco
   *  -- este mutateSettings() de abajo es SOLO para que React lo pinte en
   *  el sidebar sin esperar un reinicio, nunca para persistirlo de nuevo.
   *  Sin el flag de guardado (antes `true`): evita un segundo settings:save
   *  redundante que viajaba con `current` (la copia de React, nunca
   *  refrescada tras el arranque) -- era exactamente el vector que podia
   *  revertir en silencio un cambio autonomo de OTRO panel (ver
   *  ipc-settings.ts). */
  async function addProjectRoot(): Promise<void> {
    const root = await window.universalAgent.addProjectRoot()
    if (!root) return
    mutateSettings(current => ({
      ...current,
      projectRoots: [...current.projectRoots.filter(item => item.id !== root.id), root]
    }))
    setProjects(await window.universalAgent.listProjects())
  }

  function startRenameChat(chatId: string): void {
    const chat = chatSessions.find(item => item.id === chatId)
    if (!chat) return
    setEditingChatId(chatId)
    setEditingChatTitle(chat.title)
  }

  function cancelRenameChat(): void {
    setEditingChatId(null)
    setEditingChatTitle('')
  }

  function commitRenameChat(): void {
    if (!editingChatId) return
    const chatId = editingChatId
    const chat = chatSessions.find(item => item.id === chatId)
    const nextTitle = editingChatTitle.trim() || chat?.title || 'Chat nuevo'
    setEditingChatId(null)
    setEditingChatTitle('')
    if (!chat || nextTitle === chat.title) return
    setChatSessions(current => current.map(item =>
      item.id === chatId ? { ...item, title: nextTitle } : item
    ))
    void window.universalAgent.renameChatSession(chatId, nextTitle)
  }

  /** Fase Paneles-2b: generalizado a N paneles -- la restriccion de "nunca
   *  2 paneles con el mismo chat" garantiza que a lo sumo UN panel puede
   *  estar mostrando el chat que se borra, asi que alcanza con buscarlo
   *  una vez en openPanels y, si aparece, moverlo a un fallback (el
   *  siguiente chat que quede, o uno nuevo en blanco si no queda ninguno). */
  function deleteChat(chatId: string): void {
    const target = chatSessions.find(chat => chat.id === chatId)
    const confirmMessage = target
      ? `Eliminar el chat "${target.title}"? Esta accion no se puede deshacer.`
      : 'Eliminar este chat? Esta accion no se puede deshacer.'
    if (!window.confirm(confirmMessage)) return

    const nextSessions = chatSessions.filter(chat => chat.id !== chatId)
    setChatSessions(nextSessions)
    setChats(current => {
      const next = { ...current }
      delete next[chatId]
      return next
    })

    // Fix real de UI (docs/_arch/verify_ui_paneles_0_9_0.md, Problema 3):
    // antes esto redirigia el panel afectado a un chat cualquiera (el
    // primero de la lista restante) sin ningun aviso -- confuso, el
    // usuario veia el panel cambiar de contenido sin entender por que.
    // Ahora el panel se CIERRA solo, via closePanel() ya existente (mismo
    // cleanup real que un cierre manual -- detachFromChat(), panelStatuses/
    // panelApprovals/panelToolApprovals/pendingAutoConnect). La desconexion
    // REAL del chat borrado es la llamada explicita a disconnectChat() de
    // mas abajo, independiente de closePanel().
    const affectedPanel = openPanels.find(entry => entry.chatId === chatId)
    if (affectedPanel) {
      if (openPanels.length > 1) {
        closePanel(affectedPanel.panelId)
      } else {
        // closePanel() se niega a cerrar el ultimo panel abierto (guard ya
        // existente) -- dejarlo tal cual apuntaria a un chatId ya borrado.
        // Mismo criterio que el comportamiento viejo (nunca deja la UI sin
        // ningun panel), pero con un chat en blanco PROPIO en vez de cairle
        // encima al primero que hubiera quedado en la lista al azar.
        const fallback = createBlankChat()
        setOpenPanels(current => current.map(entry =>
          entry.panelId === affectedPanel.panelId ? { ...entry, chatId: fallback.id } : entry
        ))
      }
    }

    // F0 del rediseño de sesiones en segundo plano: desconexion REAL del
    // chat eliminado, a nivel de CHAT (no de panel) -- closePanel()/el swap
    // de chatId de arriba ya NO matan la sesion vieja (son un detach no
    // destructivo), asi que sin esta llamada explicita un turno en curso
    // del chat borrado seguiria corriendo en segundo plano para siempre.
    // Incondicional, sin importar si el chat tenia un panel mostrandolo.
    void window.universalAgent.disconnectChat(chatId)
    void window.universalAgent.deleteChatSession(chatId)
    void refreshDeletedChats()
  }

  async function refreshDeletedChats(): Promise<void> {
    setDeletedChats(await window.universalAgent.listDeletedChatSessions())
  }

  /** Papelera real: trae de vuelta un chat soft-deleted. Reusa el mismo
   *  loadChats() (chat-store.ts, ya filtra deleted_at IS NULL) que
   *  bootstrap() -- el chat restaurado ahora SI aparece en ese resultado,
   *  con su historial de mensajes real intacto (nunca se borro, solo se
   *  ocultaba por el filtro). Resincroniza chatSessions/chats por completo
   *  en vez de intentar reconstruir a mano un ChatSession parcial desde los
   *  3 campos que trae listDeletedChatSessions(). */
  async function restoreChat(chatId: string): Promise<void> {
    await window.universalAgent.restoreChatSession(chatId)
    const storedChats = await window.universalAgent.loadChats()
    setChatSessions(storedChats.sessions.map(chat => ({
      id: chat.id,
      title: chat.title,
      workspacePath: chat.workspacePath,
      workspaceName: chat.workspaceName,
      updatedAt: chat.updatedAt,
      providerId: chat.providerId,
      modelId: chat.modelId,
      parentChatId: chat.parentChatId
    })))
    setChats(Object.fromEntries(
      Object.entries(storedChats.messages).map(([id, messages]) => [id, messages.map(toChatMessage)])
    ))
    void refreshDeletedChats()
  }

  /** Purga real, permanente -- unico punto real donde dispara el DELETE
   *  (y su cascade de mensajes/adjuntos) desde esta pasada. Lenguaje de
   *  confirmacion reforzado a proposito: distinto del confirm de borrado
   *  normal (Fix 1), porque ESTE si es irreversible. */
  async function purgeChat(chatId: string, title: string): Promise<void> {
    const confirmMessage = `Eliminar definitivamente "${title}"? Esto SI es irreversible -- se borran tambien todos sus mensajes, sin posibilidad de recuperarlos.`
    if (!window.confirm(confirmMessage)) return
    await window.universalAgent.purgeChatSession(chatId)
    void refreshDeletedChats()
  }

  async function bootstrap(): Promise<void> {
    const loaded = await window.universalAgent.getSettings()
    const storedChats = await window.universalAgent.loadChats()
    const list = await window.universalAgent.listProjects()
    const cli = await window.universalAgent.getCliStatus()
    const dw = await window.universalAgent.getDefaultWorkspace()
    setProjects(list)
    setCliStatus(cli)
    setDefaultWorkspace(dw)
    void refreshDeletedChats()

    let next = loaded
    let account: CodexAccountView = { connected: false }

    try {
      account = parseCodexAccount(await window.universalAgent.readCodexAccount())
      setCodexAccount(account)
    } catch {}

    if (account.connected && cli.codex?.installed) {
      let codexProvider = next.providers.find(
        p => p.type === 'openai-codex' && p.authMode === 'subscription'
      )

      if (!codexProvider) {
        codexProvider = newProvider('openai-codex', 'subscription')
        next = {
          ...next,
          providers: [codexProvider, ...next.providers],
          activeProviderId: next.activeProviderId ?? codexProvider.id
        }
      }

      try {
        next = await syncCodexProvider(next, codexProvider.id)
      } catch {}
    }

    const provider = pickProvider(next)
    const model = pickModel(provider, next.activeModelId)
    if (provider && (next.activeProviderId !== provider.id || next.activeModelId !== model?.id)) {
      next = { ...next, activeProviderId: provider.id, activeModelId: model?.id }
    }

    setSettings(next)

    let bootChatId: string
    // Q1: el chat de Q vive en el globo de la mascota, nunca en la lista de chats ni en un panel del taller.
    const workshopChats = storedChats.sessions.filter(chat => !isReservedChat(chat.id))
    if (workshopChats.length > 0) {
      const restored = workshopChats.map(chat => ({
        id: chat.id,
        title: chat.title,
        workspacePath: chat.workspacePath,
        workspaceName: chat.workspaceName,
        updatedAt: chat.updatedAt,
        providerId: chat.providerId,
        modelId: chat.modelId,
        parentChatId: chat.parentChatId
      }))
      setChatSessions(restored)
      setChats(Object.fromEntries(
        Object.entries(storedChats.messages).map(([chatId, messages]) => [
          chatId,
          messages.map(toChatMessage)
        ])
      ))
      bootChatId = BOOT_CHAT_ID && restored.some(chat => chat.id === BOOT_CHAT_ID)
        ? BOOT_CHAT_ID
        : workshopChats[0].id

      // Migracion: chats creados antes de que todo chat quedara atado a un
      // workspace desde su nacimiento (modelo viejo, "chat sin workspace").
      for (const chat of restored) {
        if (chat.workspacePath) continue
        const patched = { ...chat, workspacePath: dw.path, workspaceName: dw.name }
        setChatSessions(current => current.map(item => item.id === chat.id ? patched : item))
        persistChatSessionMeta(patched)
      }
    } else {
      const firstChat = { ...generalChatSession(), workspacePath: dw.path, workspaceName: dw.name }
      setChatSessions([firstChat])
      persistChatSessionMeta(firstChat)
      bootChatId = firstChat.id
    }

    // Fase Paneles-2b: 1 panel al arranque, siempre (DECISIONES
    // CONFIRMADAS -- openPanels NO persiste entre reinicios).
    const initialPanelId = crypto.randomUUID()
    setOpenPanels([{ panelId: initialPanelId, chatId: bootChatId }])
    setFocusedPanelId(initialPanelId)

    if (JSON.stringify(next) !== JSON.stringify(loaded)) {
      await window.universalAgent.saveSettings(next)
    }

    // Fase Paneles-2b: el bloque que abria next.activeProjectPath aca se
    // elimina -- cada <ChatPanel> ya abre el workspace de SU PROPIO chat
    // automaticamente al montarse (ver el efecto sobre `chatId` dentro de
    // ChatPanel), que es el dato correcto por panel; el `activeProjectPath`
    // global es solo el default SUGERIDO (Paneles-2a), no "el" workspace a
    // abrir al arrancar.
  }

  return (
    <div className={sidebarCollapsed ? 'app sidebar-collapsed' : 'app'}>
      {/* UI, Pieza 2: SIEMPRE renderizado (fixed, fuera de .sidebar) --
          con el sidebar colapsado a 0px no hay adentro donde ubicarlo que
          siga siendo clickeable. Mismo boton sirve para expandir. */}
      <button
        className="sidebar-toggle"
        title={sidebarCollapsed ? 'Expandir sidebar' : 'Contraer sidebar'}
        onClick={() => setSidebarCollapsed(value => !value)}
      >
        ☰
      </button>

      {/* Mascota Q, decorativa -- SIEMPRE renderizada fixed, fuera del grid
          del sidebar/main a proposito (mismo criterio que .sidebar-toggle
          arriba): tiene que poder arrastrarse sobre CUALQUIER parte de la
          ventana real, no solo el area del sidebar. Posicion inicial +
          arrastre real via mascot-drag.js, ver el useEffect de arriba
          (mascotContainerRef). El canvas real lo controla mascot.js/
          mascot-embed.js por su cuenta, sin ningun estado de React
          involucrado. */}
      <div className="mascot-container" ref={mascotContainerRef}>
        <canvas id="mascot-canvas" />
        <button
          type="button"
          className={qOpen ? 'mascot-q-bubble active' : 'mascot-q-bubble'}
          aria-label={qOpen ? 'Cerrar Q' : 'Hablar con Q'}
          title={qOpen ? 'Cerrar Q' : 'Hablar con Q (o click en el robot)'}
          aria-expanded={qOpen}
          onClick={() => (qOpen ? setQOpen(false) : openQ('chat'))}
        >
          Q
        </button>
        <WakeIndicator view={wake} onMute={muteWake} />
      </div>

      {labOpen && (
        <LabDrawer
          onClose={() => setLabOpen(false)}
          analyst={!labModel ? (
            <div className="q-setup">
              <p>Elegí con qué modelo piensa el analista. Solo usa el laboratorio: no ve tus archivos, tu escritorio ni tus otros chats. A ese modelo le llegan tus mensajes y los informes que lea (marcados como datos no confiables).</p>
              <LabModelPicker settings={settings} mutateSettings={mutateSettings} />
            </div>
          ) : !labWorkspace ? (
            <p className="q-setup">Preparando al analista…</p>
          ) : (
            <ChatPanel
              key={`${labModel.provider.id}::${labModel.model.id}`}
              variant="lab"
              panelId={LAB_PANEL_ID}
              panelIndex={0}
              chatId={LAB_CHAT_ID}
              chatSessions={labChatSessions}
              setChatSessions={setChatSessions}
              chats={chats}
              setChats={setChats}
              settings={settings}
              defaultWorkspace={defaultWorkspace}
              codexAccountConnected={codexAccount.connected}
              cliStatus={cliStatus}
              isFocused
              canClose={false}
              catalogChangeSignal={catalogChangeSignal}
              onFocus={() => undefined}
              onClose={() => setLabOpen(false)}
              onAddPanelForThisChat={() => undefined}
              onOpenImage={setImagePreview}
              onContextMenuRequest={setContextMenu}
              onWorkspaceConnected={() => undefined}
              onStatusChange={() => undefined}
              onApprovalChange={(panelId, handle) => setPanelApprovals(current => ({ ...current, [panelId]: handle }))}
              onToolApprovalChange={(panelId, handle) => setPanelToolApprovals(current => ({ ...current, [panelId]: handle }))}
              autoConnectRequestId={null}
              onAutoConnectResult={() => undefined}
              onOpenSettings={() => setSettingsOpen(true)}
              conversation={conversation}
              isVoiceTarget={voiceTargetPanelId === LAB_PANEL_ID}
              onConversationPress={() => pressConversation(LAB_PANEL_ID)}
              registerVoiceTarget={registerVoiceTarget}
            />
          )}
        />
      )}

      {qOpen && (
        <QDrawer
          view={qView}
          onViewChange={setQView}
          onClose={() => setQOpen(false)}
          modelLabel={qModelLabel(qModel)}
          busy={Boolean(qStatus?.turnActive)}
        >
          {qView === 'memory' ? (
            <QMemoryView />
          ) : !qModel ? (
            <div className="q-setup">
              <p>Elegí con qué modelo piensa Q. Su memoria y su conversación quedan en esta PC; a ese modelo le llegan tus mensajes a Q y los recuerdos relevantes.</p>
              <QModelPicker settings={settings} mutateSettings={mutateSettings} />
            </div>
          ) : !qWorkspace ? (
            <p className="q-setup">Preparando a Q…</p>
          ) : (
            <ChatPanel
              key={`${qModel.provider.id}::${qModel.model.id}`}
              variant="q"
              panelId={Q_PANEL_ID}
              panelIndex={0}
              chatId={Q_CHAT_ID}
              chatSessions={qChatSessions}
              setChatSessions={setChatSessions}
              chats={chats}
              setChats={setChats}
              settings={settings}
              defaultWorkspace={defaultWorkspace}
              codexAccountConnected={codexAccount.connected}
              cliStatus={cliStatus}
              isFocused
              canClose={false}
              catalogChangeSignal={catalogChangeSignal}
              onFocus={() => undefined}
              onClose={() => setQOpen(false)}
              onAddPanelForThisChat={() => undefined}
              onOpenImage={setImagePreview}
              onContextMenuRequest={setContextMenu}
              onWorkspaceConnected={() => undefined}
              onStatusChange={(_panelId, status) => setQStatus(status)}
              onApprovalChange={(panelId, handle) => setPanelApprovals(current => ({ ...current, [panelId]: handle }))}
              onToolApprovalChange={(panelId, handle) => setPanelToolApprovals(current => ({ ...current, [panelId]: handle }))}
              autoConnectRequestId={null}
              onAutoConnectResult={() => undefined}
              onOpenSettings={() => setSettingsOpen(true)}
              onOpenChat={chatId => {
                // Q2: el globo se cierra para que el panel quede a la vista (Q se reabre con su globo).
                openChatInPanel(chatId)
                setQOpen(false)
              }}
              conversation={conversation}
              isVoiceTarget={voiceTargetPanelId === Q_PANEL_ID}
              onConversationPress={() => pressConversation(Q_PANEL_ID)}
              registerVoiceTarget={registerVoiceTarget}
            />
          )}
        </QDrawer>
      )}

      {imagePreview && (
        <div className="image-viewer" onClick={() => setImagePreview(null)}>
          <div className="image-viewer-shell" onClick={event => event.stopPropagation()}>
            <div className="image-viewer-bar">
              <span>{imagePreview.title}</span>
              <button onClick={() => setImagePreview(null)} type="button">x</button>
            </div>
            <img src={imagePreview.src} alt={imagePreview.title} />
          </div>
        </div>
      )}

      <aside className="sidebar">
        <div className="sidebar-brand">
          <span className="brand-lockup">
            <img src={amatistaLogo} alt="" />
            <span>AMATISTA {__APP_VERSION__}</span>
          </span>
          <button className="icon-btn" onClick={() => setSettingsOpen(true)}>⚙</button>
        </div>

        <div className="new-chat-row">
          <button className="new-chat" onClick={() => handleNewChatClick(selectedPresetId || undefined)}>
            + Nuevo chat
          </button>
          {/* Presets simples (docs/_arch/verify_simple_presets_design.md):
              oculto por completo sin ningun preset guardado -- mismo
              criterio que effortOptions/web_search en otras partes de esta
              app, nunca mostrar un control vacio sin utilidad real. */}
          {settings.presets && settings.presets.length > 0 && (
            <select
              className="preset-select"
              value={selectedPresetId}
              onChange={event => setSelectedPresetId(event.target.value)}
              title="Preset a aplicar en el proximo chat nuevo (persona + proveedor/modelo preferido)."
            >
              <option value="">Sin preset</option>
              {settings.presets.map(preset => (
                <option key={preset.id} value={preset.id}>{preset.name}</option>
              ))}
            </select>
          )}
        </div>

        {/* F1 del rediseño de sesiones en segundo plano -- PUNTO 3 (vista
            agregada): oculta por completo sin ninguna actividad real en
            segundo plano ahora mismo, mismo criterio que el resto de esta
            app (presets/effortOptions arriba) de nunca mostrar un control
            vacio. Poblada por backgroundActivity (ver el useEffect de
            onBackgroundActivityChanged mas arriba). */}
        {/* E1.8 (docs/_arch/evolucion/CONTRACT_E1_EJECUCION_CONFIABLE.md §3.8): claves guardadas que no se pudieron
            descifrar al arrancar. Antes se borraban en silencio y solo aparecia "Falta la API key"; ahora se conservan
            y se avisa una vez, visible aunque Configuracion este cerrada. */}
        {unreadableSecretLabels.length > 0 && !secretWarningDismissed && (
          <div className="secret-warning" role="alert">
            <strong>No se pudieron descifrar {unreadableSecretLabels.length === 1 ? 'una clave guardada' : `${unreadableSecretLabels.length} claves guardadas`}</strong>
            <span>{unreadableSecretLabels.join(', ')}.</span>
            <span>La clave de cifrado de este perfil cambió (un cierre abrupto en el primer arranque, o el perfil vino de otra cuenta o PC). No se borraron: volvé a cargarlas.</span>
            <div className="settings-actions-row">
              <button onClick={() => { setSettingsOpen(true); setSecretWarningDismissed(true) }}>Abrir Configuración</button>
              <button onClick={() => setSecretWarningDismissed(true)}>Cerrar</button>
            </div>
          </div>
        )}

        {/* Acceso remoto F0: position:fixed a proposito (fuera del flujo de la grilla del sidebar, y visible aunque
            el sidebar este contraido o Configuracion cerrada). La confirmacion del emparejamiento vive en la PC: solo
            se acepta si los 6 digitos coinciden con los que muestra el telefono. */}
        {remoteStatus?.running && (
          <div className="remote-overlay">
            {remoteStatus.pendingPairings.map(request => (
              <div key={request.pairingId} className="remote-pairing-request">
                <strong>¿Emparejar «{request.deviceName}»?</strong>
                <span>Confirmá solo si el teléfono muestra este mismo código:</span>
                <span className="remote-sas">{request.sas.slice(0, 3)} {request.sas.slice(3)}</span>
                <div className="settings-actions-row">
                  <button onClick={() => { void window.universalAgent.confirmRemotePairing(request.pairingId, true) }}>Confirmar</button>
                  <button onClick={() => { void window.universalAgent.confirmRemotePairing(request.pairingId, false) }}>Rechazar</button>
                </div>
              </div>
            ))}
            {/* E5.2: el control se confirma acá, con los 6 dígitos que el teléfono calcula de su propia clave. */}
            {remoteStatus.pendingControlGrants.map(request => (
              <div key={request.grantId} className="remote-pairing-request remote-control-request">
                <strong>¿Dar control a «{request.deviceName}»?</strong>
                <span>Podrá mandar mensajes a un chat conectado, detener turnos, aceptar tareas, responder aprobaciones blandas, iniciar los procedimientos marcados como remotos y activar el pánico remoto (detener todo y desarmar el control de escritorio) desde el teléfono. Nunca aprueba acciones duras, comandos ni herramientas del sistema, y nunca activa «confiar en la sesión».</span>
                <span>Confirmá solo si el teléfono muestra este mismo código:</span>
                <span className="remote-sas">{request.sas.slice(0, 3)} {request.sas.slice(3)}</span>
                <span className="remote-control-key">Clave de firma: {request.keyProtection} (según el teléfono)</span>
                <div className="settings-actions-row">
                  <button onClick={() => { void window.universalAgent.confirmRemoteControl(request.grantId, true) }}>Dar control</button>
                  <button onClick={() => { void window.universalAgent.confirmRemoteControl(request.grantId, false) }}>Rechazar</button>
                </div>
              </div>
            ))}
            <button
              type="button"
              className={remoteStatus.connectedCount > 0 ? 'remote-access-indicator connected' : 'remote-access-indicator'}
              onClick={() => {
                setSettingsOpen(true)
                setExpandedSettingsSections(current => new Set(current).add('remoteAccess'))
              }}
            >
              {remoteStatus.connectedCount > 0
                ? `📱 ${remoteStatus.connectedCount} ${remoteStatus.connectedCount === 1 ? 'dispositivo conectado' : 'dispositivos conectados'} ${remoteStatus.devices.some(d => d.connected && d.control) ? '(con control)' : '(solo lectura)'}`
                : '📡 Acceso remoto encendido (ningún dispositivo conectado)'}
            </button>
            {remoteStatus.recentActions.length > 0 && (
              <div className="remote-recent-actions">
                {remoteStatus.recentActions.slice(0, 3).map(action => (
                  <span key={`${action.at}-${action.text}`}>
                    📱 «{action.deviceName}» {action.text} · {new Date(action.at).toLocaleTimeString()}
                  </span>
                ))}
              </div>
            )}
          </div>
        )}

        {Object.keys(backgroundActivity).length > 0 && (
          <div className="background-activity">
            <button
              type="button"
              className="background-activity-toggle"
              onClick={() => setBackgroundActivityOpen(value => !value)}
            >
              <span className="chat-bg-dot" />
              {Object.keys(backgroundActivity).length} en curso en 2do plano
            </button>
            {backgroundActivityOpen && (
              <div className="background-activity-list">
                {Object.entries(backgroundActivity)
                  .sort((a, b) => a[1].startedAt - b[1].startedAt)
                  .map(([chatId, info]) => (
                    <button
                      key={chatId}
                      type="button"
                      className="background-activity-item"
                      onClick={() => {
                        openChatInPanel(chatId, focusedPanelId ?? undefined)
                        setBackgroundActivityOpen(false)
                      }}
                    >
                      <MarqueeSpan className="background-activity-title" text={info.chatTitle} />
                      <span className="background-activity-elapsed">
                        {formatElapsedMs(backgroundActivityNow - info.startedAt)}
                      </span>
                    </button>
                  ))}
              </div>
            )}
          </div>
        )}

        <div className="sidebar-scroll">
          <div className="section-label">CHATS</div>
          {buildChatRows(chatSessions.filter(chat => !isReservedChat(chat.id))).map(({ chat, depth }) => {
            const openEntry = openPanels.find(entry => entry.chatId === chat.id)
            const isFocusedChat = Boolean(openEntry && openEntry.panelId === focusedPanelId)
            const rowClassName = [
              'chat-row',
              isFocusedChat ? 'active' : openEntry ? 'open-elsewhere' : '',
              depth > 0 ? 'chat-row-nested' : ''
            ].filter(Boolean).join(' ')
            const accent = chatBorderAccent(chat, settings.providers)
            return (
              <div
                key={chat.id}
                className={rowClassName}
                style={{
                  borderLeftColor: accent,
                  marginLeft: depth > 0 ? 8 + depth * 16 : undefined
                }}
                onContextMenu={event => {
                  event.preventDefault()
                  setContextMenu({ type: 'chat', chatId: chat.id, x: event.clientX, y: event.clientY })
                }}
              >
                {editingChatId === chat.id ? (
                  <input
                    className="chat-title-input"
                    value={editingChatTitle}
                    autoFocus
                    onChange={event => setEditingChatTitle(event.target.value)}
                    onBlur={commitRenameChat}
                    onKeyDown={event => {
                      if (event.key === 'Enter') {
                        event.preventDefault()
                        commitRenameChat()
                      } else if (event.key === 'Escape') {
                        event.preventDefault()
                        cancelRenameChat()
                      }
                    }}
                  />
                ) : (
                  <button
                    className="chat-title-btn"
                    onContextMenu={event => {
                      event.preventDefault()
                      event.stopPropagation()
                      setContextMenu({ type: 'chat', chatId: chat.id, x: event.clientX, y: event.clientY })
                    }}
                    onDoubleClick={event => {
                      event.stopPropagation()
                      startRenameChat(chat.id)
                    }}
                    onClick={() => openChatInPanel(chat.id, focusedPanelId ?? undefined)}
                  >
                    <span className="chat-title-main-row">
                      {/* F1 del rediseño de sesiones en segundo plano -- PUNTO
                          1 (badge): punto de color simple, solo para chats
                          con un turno en vuelo Y sin ningun panel
                          mostrandolos ahora mismo (backgroundActivity ya
                          viene filtrado asi desde main, ver
                          broadcastBackgroundActivity()). Desaparece solo al
                          reabrir ese chat (attachPanelToChat ->
                          visiblePanelId deja de ser null -> el chat sale de
                          backgroundActivity), mismo catch-up que F0 ya
                          garantizaba para el contenido. */}
                      {backgroundActivity[chat.id] && (
                        <span className="chat-bg-dot" title="Trabajando en segundo plano" />
                      )}
                      <MarqueeSpan className="chat-title-main" text={chat.title} />
                    </span>
                    {chat.workspaceName && (
                      <MarqueeSpan className="chat-title-sub" text={chat.workspaceName} />
                    )}
                  </button>
                )}
                <button
                  className="chat-delete-btn"
                  title="Borrar chat"
                  onClick={() => deleteChat(chat.id)}
                >
                  x
                </button>
              </div>
            )
          })}

          <div className="section-label">PROYECTOS</div>
          {settings.projectRoots.map(root => (
            <div key={root.id} className="root-block">
              <div
                className="root-title root-title-row"
                onContextMenu={event => {
                  event.preventDefault()
                  setContextMenu({ type: 'projectRoot', rootId: root.id, x: event.clientX, y: event.clientY })
                }}
              >
                <button
                  className={focusedStatus?.workspacePath === root.path ? 'root-title-open active' : 'root-title-open'}
                  title="Abrir esta carpeta como workspace activo — vuelve al chat mas reciente de esta carpeta si ya tenia uno"
                  onClick={() => openProjectInFocusedPanel({ id: root.id, name: root.name, path: root.path, rootId: root.id })}
                >
                  <span className="root-title-chevron">⌄</span>
                  <MarqueeSpan text={root.name} />
                </button>
                <button
                  className="project-new-session"
                  title="Nueva sesion de chat en esta carpeta (no reutiliza ninguna existente)"
                  onClick={() => newProjectSessionInFocusedPanel({ id: root.id, name: root.name, path: root.path, rootId: root.id })}
                >
                  +
                </button>
                <button
                  className="root-remove"
                  title="Quitar carpeta raiz"
                  onClick={() => void removeProjectRoot(root.id)}
                >
                  Quitar
                </button>
              </div>
              {/* Sidebar de PROYECTOS limpio (docs/_arch/verify_project_sidebar_clarity_design.md):
                  reemplaza el listado de subcarpetas de primer nivel
                  (scanProjectRoot(), sin relacion real con los chats) por
                  los CHATS reales asociados a esta raiz -- mismo espiritu
                  que la carpeta "Proyectos" de Claude.ai. Sin fila si no
                  hay ninguno todavia (mismo criterio ya usado en esta app
                  para presets/effortOptions -- nunca un placeholder vacio,
                  el boton "+" de arriba ya cubre crear el primero). */}
              {chatsForWorkspacePath(root.path).map(chat => {
                const openEntry = openPanels.find(entry => entry.chatId === chat.id)
                const isFocusedChat = Boolean(openEntry && openEntry.panelId === focusedPanelId)
                return (
                  <div key={chat.id} className="project-row">
                    <button
                      className={isFocusedChat ? 'project active' : openEntry ? 'project open-elsewhere' : 'project'}
                      title={chat.title}
                      onClick={() => openChatInPanel(chat.id, focusedPanelId ?? undefined)}
                    >
                      <MarqueeSpan text={chat.title} />
                    </button>
                  </div>
                )
              })}
            </div>
          ))}
          <button className="add-root" onClick={() => void addProjectRoot()}>+ Agregar raiz</button>
          {/* "Reiniciar configuracion local" ya no vive aca (fix 2026-12-08): estaba pegado a "+ Agregar raiz" y se
              apretaba sin querer. Ahora esta en Configuracion > Reiniciar configuracion local, con confirmacion en
              dos pasos. */}

          {/* Papelera real (soft-delete): solo visible si hay algo borrado
              -- nunca una seccion vacia permanente en el sidebar. */}
          {deletedChats.length > 0 && (
            <>
              <div className="section-label">PAPELERA</div>
              {deletedChats.map(chat => (
                <div key={chat.id} className="trash-row">
                  <MarqueeSpan className="trash-title" text={chat.title} />
                  <button
                    className="trash-restore"
                    title="Restaurar"
                    onClick={() => void restoreChat(chat.id)}
                  >
                    ↺
                  </button>
                  <button
                    className="trash-purge"
                    title="Eliminar definitivamente"
                    onClick={() => void purgeChat(chat.id, chat.title)}
                  >
                    x
                  </button>
                </div>
              ))}
            </>
          )}
        </div>

        <div className="sidebar-footer">
          <span className={focusedStatus?.agentState === 'connected' ? 'dot connected' : 'dot'} />
          <span className="sidebar-project">{focusedStatus ? (focusedStatus.workspaceName ?? focusedStatus.chatTitle) : 'Sin panel enfocado'}</span>
          <small>{focusedStatus?.agentState === 'connected' ? focusedStatus.agentRuntime : 'sin agente'}</small>
        </div>
      </aside>

      <main className="main">
        <header className="topbar">
          <div className="topbar-title">{focusedStatus ? (focusedStatus.workspaceName ?? focusedStatus.chatTitle) : 'AMATISTA'}</div>
          <div className="topbar-actions">
            <button
              className="topbar-btn"
              onClick={() => void toggleFullscreen()}
            >
              {isFullscreen ? 'Salir pantalla completa' : 'Pantalla completa'}
            </button>
            {/* Espacio cubico (K1): grilla o cubo, guardado como preferencia. Los paneles no se reconectan. */}
            <button
              className="topbar-btn"
              title="Cambiar entre la grilla de paneles y el espacio cubico"
              onClick={() => mutateSettings(current => ({ ...current, layoutMode: current.layoutMode === 'cube' ? 'grid' : 'cube' }), true)}
            >
              {cubeEnabled ? 'Vista: cubo' : 'Vista: grilla'}
            </button>
            <button
              className={labOpen ? 'topbar-btn active' : 'topbar-btn'}
              title="Banco de pruebas: analizar programas dentro de una VM descartable"
              aria-expanded={labOpen}
              onClick={() => setLabOpen(open => !open)}
            >
              Laboratorio
            </button>
            {/* Fix real de UI (docs/_arch/verify_ui_paneles_0_9_0.md,
                Problema 2): "Modelos y cuentas" era un segundo acceso
                identico a Configuracion (mismo setSettingsOpen(true) que el
                icono de arriba del sidebar) -- sacado, queda un solo acceso. */}
          </div>
        </header>

        {openPanels.length === 0 ? (
          <div className="panels-empty">Cargando...</div>
        ) : (
          <div
            ref={cube.stageRef}
            className={cube.stageClassName}
            style={cubeEnabled ? cube.stageStyle : panelsGridStyle}
            {...cube.stageAria}
            {...cube.stageHandlers}
          >
            <div ref={cube.rotorRef} className="cube-rotor" style={cube.rotorStyle}>
            {openPanels.map((entry, index) => (
              <div key={entry.panelId} className="panel-slot" {...cube.slotProps(index)}>
              <ChatPanel
                spatialTransformed={!cube.isPanelFlat(index)}
                spatiallyHidden={!cube.isPanelInteractive(index)}
                panelId={entry.panelId}
                panelIndex={index + 1}
                chatId={entry.chatId}
                chatSessions={chatSessions}
                setChatSessions={setChatSessions}
                chats={chats}
                setChats={setChats}
                settings={settings}
                defaultWorkspace={defaultWorkspace}
                codexAccountConnected={codexAccount.connected}
                cliStatus={cliStatus}
                isFocused={entry.panelId === focusedPanelId}
                canClose={openPanels.length > 1}
                catalogChangeSignal={catalogChangeSignal}
                onFocus={() => setFocusedPanelId(entry.panelId)}
                onClose={() => closePanel(entry.panelId)}
                onAddPanelForThisChat={() => addPanelForChat(entry.chatId)}
                onOpenImage={setImagePreview}
                onContextMenuRequest={setContextMenu}
                onWorkspaceConnected={path => mutateSettings(current => ({ ...current, activeProjectPath: path }), true)}
                onStatusChange={(panelId, status) => setPanelStatuses(current => ({ ...current, [panelId]: status }))}
                onApprovalChange={(panelId, handle) => setPanelApprovals(current => ({ ...current, [panelId]: handle }))}
                onToolApprovalChange={(panelId, handle) => setPanelToolApprovals(current => ({ ...current, [panelId]: handle }))}
                autoConnectRequestId={pendingAutoConnect[entry.panelId] ?? null}
                onAutoConnectResult={(success, error) => handleAutoConnectResult(entry.panelId, success, error)}
                onOpenSettings={() => setSettingsOpen(true)}
                conversation={conversation}
                isVoiceTarget={voiceTargetPanelId === entry.panelId}
                onConversationPress={() => pressConversation(entry.panelId)}
                registerVoiceTarget={registerVoiceTarget}
              />
              </div>
            ))}
            {cube.extraFaces}
            </div>
            {cube.controls}
            {/* VZ3: fuera de un panel (arriba, abajo, la vista general) el indicador de la conversacion sigue visible. */}
            {!voiceTargetShown && <ConversationStatus conversation={conversation} floating />}
          </div>
        )}
      </main>

      {contextMenu && (
        <div
          className="context-menu"
          style={{ left: contextMenu.x, top: contextMenu.y }}
          onMouseDown={event => event.stopPropagation()}
          onContextMenu={event => event.preventDefault()}
        >
          {contextMenu.type === 'chat' ? (
            <>
              <button
                onClick={() => {
                  startRenameChat(contextMenu.chatId)
                  setContextMenu(null)
                }}
              >
                Renombrar chat
              </button>
              <button
                onClick={() => {
                  addPanelForChat(contextMenu.chatId)
                  setContextMenu(null)
                }}
              >
                Agregar panel
              </button>
              <button
                onClick={() => {
                  deleteChat(contextMenu.chatId)
                  setContextMenu(null)
                }}
              >
                Borrar chat
              </button>
            </>
          ) : contextMenu.type === 'projectRoot' ? (
            <>
              <button
                onClick={() => {
                  const root = settings.projectRoots.find(item => item.id === contextMenu.rootId)
                  if (root) openAllPanelsForProject(root)
                  setContextMenu(null)
                }}
              >
                Abrir todos los paneles
              </button>
            </>
          ) : contextMenu.type === 'message' ? (
            <>
              <button
                onClick={() => {
                  contextMenu.onCopy()
                  setContextMenu(null)
                }}
              >
                Copiar mensaje
              </button>
              {contextMenu.onEdit && (
                <button
                  onClick={() => {
                    contextMenu.onEdit?.()
                    setContextMenu(null)
                  }}
                >
                  Editar mensaje
                </button>
              )}
              {contextMenu.onRegenerate && (
                <button
                  onClick={() => {
                    contextMenu.onRegenerate?.()
                    setContextMenu(null)
                  }}
                >
                  Regenerar respuesta
                </button>
              )}
            </>
          ) : contextMenu.type === 'panelHeader' ? (
            <>
              <button
                disabled={contextMenu.mcpDisabled}
                title="Crear o abrir .mcp.json del workspace activo"
                onClick={() => {
                  contextMenu.onOpenMcpConfig()
                  setContextMenu(null)
                }}
              >
                .mcp.json
              </button>
              <button
                onClick={() => {
                  contextMenu.onToggleDebug()
                  setContextMenu(null)
                }}
              >
                Eventos ({contextMenu.eventsCount})
              </button>
            </>
          ) : (
            <>
              <button
                onClick={() => {
                  contextMenu.onCut()
                  setContextMenu(null)
                }}
              >
                Cortar
              </button>
              <button
                onClick={() => {
                  contextMenu.onCopy()
                  setContextMenu(null)
                }}
              >
                Copiar
              </button>
              <button
                onClick={() => {
                  contextMenu.onPaste()
                  setContextMenu(null)
                }}
              >
                Pegar
              </button>
              <button
                onClick={() => {
                  contextMenu.onSelectAll()
                  setContextMenu(null)
                }}
              >
                Seleccionar todo
              </button>
            </>
          )}
        </div>
      )}

      {settingsOpen && (
        <>
          <button className="scrim" onClick={() => setSettingsOpen(false)} />
          <aside className="settings-panel">
            <div className="settings-header">
              <div>
                <h2>Modelos y cuentas</h2>
                <p>Cuenta, proveedor, modelo, workspace y agente son estados distintos.</p>
              </div>
            </div>
            <div className="settings-content">
              {/* Rediseño real (pedido explicito del usuario tras ver el
                  resto de Configuracion todavia sin trabajar): {notice} se
                  movio ACA, fijo al tope de settings-content, siempre
                  visible sin importar que seccion este colapsada -- antes
                  vivia adentro de "Herramientas del workspace" (la ULTIMA
                  seccion), asi que el feedback de CUALQUIER boton de las 7
                  secciones anteriores (login Codex, CLI, guardar API key de
                  Tavily, etc.) quedaba invisible si esa seccion en particular
                  estaba colapsada, o requeria scrollear hasta el final --
                  mismo problema real que ya se resolvio para gestion de
                  modelos, generalizado aca. */}
              {notice && <div className="notice">{notice}</div>}
              <section className="settings-section">
                <h3>Conexiones</h3>
                {providersForDisplay(settings.providers).map(provider => {
                  const identity = providerIdentity(provider)
                  const isEditing = editingProviderId === provider.id
                  return (
                    <div key={provider.id}>
                      <div className="connection-row">
                        <ProviderBadge identity={identity} />
                        <div className="connection-main">
                          <span>{identity.name}</span>
                          <MethodPill provider={provider} />
                          <small>{providerConnectionSubtitle(provider)}</small>
                          {provider.apiKeyUnreadable && !provider.apiKey && (
                            <small className="secret-unreadable">⚠ API key ilegible: editá la conexión y volvé a cargarla.</small>
                          )}
                        </div>
                        <div className="connection-actions">
                          <button
                            className="connection-action"
                            onClick={() => {
                              if (isEditing) {
                                setEditingProviderId(null)
                                setEditForm(null)
                                return
                              }
                              setEditingProviderId(provider.id)
                              setEditForm({
                                name: provider.name,
                                authMode: provider.authMode,
                                endpoint: provider.endpoint ?? '',
                                apiKey: provider.apiKey ?? ''
                              })
                            }}
                          >
                            {isEditing ? 'Cerrar' : 'Editar'}
                          </button>
                          <button className="connection-action" onClick={() => toggleProvider(provider.id)}>
                            {provider.enabled ? 'Desactivar' : 'Activar'}
                          </button>
                          {/* Rediseño real de gestion de modelos (docs/_arch/
                              CONTRACT.md): excluye 'openai-codex' a proposito
                              -- Codex es el UNICO type con 2 mecanismos de
                              sync reales y distintos (este solo-agrega, mas
                              el reemplazo completo que vivia en "Cuenta
                              ChatGPT" mas abajo); ambos se consolidaron
                              juntos, con etiquetas claras, DENTRO de la fila
                              expandida (Tarea 3 del diseño) -- este boton
                              quedaria duplicado/confuso si siguiera tambien
                              aca. anthropic/antigravity SIGUEN igual, sin
                              cambios -- su unico mecanismo de sync sigue
                              siendo este boton de fila. */}
                          {supportsModelRefresh(provider) && provider.type !== 'openai-codex' && (
                            <button
                              className="connection-action"
                              disabled={refreshingProviderIds.has(provider.id)}
                              onClick={() => void refreshModelsForProvider(provider)}
                            >
                              {refreshingProviderIds.has(provider.id) ? 'Actualizando...' : 'Actualizar modelos'}
                            </button>
                          )}
                          <button className="connection-action" onClick={() => toggleModelsExpanded(provider.id)}>
                            {expandedModelsProviderIds.has(provider.id) ? 'Ocultar modelos' : 'Modelos'}
                          </button>
                          <button className="connection-action connection-action-danger" onClick={() => deleteProvider(provider.id)}>Eliminar</button>
                        </div>
                      </div>

                      {/* Rediseño real de gestion de modelos (docs/_arch/
                          CONTRACT.md, motivado por: 3 bloques "Modelos de X"
                          casi identicos mas abajo en la pagina, atados a
                          focusedProvider (panel de chat enfocado) en vez de
                          a ESTA fila puntual -- confirmado real que eso
                          generaba confusion (2 conexiones con el mismo
                          nombre visible, la seccion de la que el usuario
                          esperaba resultados renderizaba para otra), mas el
                          feedback de CUALQUIER accion viviendo en un {notice}
                          global al final de toda la pagina, lejos del boton
                          que lo disparo). Expandible inline, aca mismo,
                          usando SIEMPRE `provider` (la conexion real de esta
                          fila) -- nunca focusedProvider. */}
                      {expandedModelsProviderIds.has(provider.id) && (
                        <ConnectionModelsPanel
                          provider={provider}
                          updateProvider={updateProvider}
                          toggleModel={toggleModel}
                          deleteModel={deleteModel}
                          addManualModel={addManualModel}
                          refreshModelsForProvider={refreshModelsForProvider}
                          refreshingProviderIds={refreshingProviderIds}
                          syncCodexFull={syncCodexFull}
                        />
                      )}

                      {isEditing && editForm && (
                        <>
                          <label className="field">
                            <span>Nombre visible</span>
                            <input
                              value={editForm.name}
                              onChange={event => setEditForm(current => current && { ...current, name: event.target.value })}
                            />
                          </label>

                          {provider.allowSubscription !== false && (
                            <label className="field">
                              <span>Autenticacion</span>
                              <select
                                value={editForm.authMode}
                                onChange={event => setEditForm(current => current && { ...current, authMode: event.target.value as AuthMode })}
                              >
                                <option value="subscription">Suscripcion / sesion oficial</option>
                                <option value="api-key">API key</option>
                              </select>
                            </label>
                          )}

                          {/* Reintegracion de claude-cli: rama hermana de la
                              de api-key de abajo, mutuamente excluyente por
                              construccion (las dos cuelgan de
                              editForm.authMode). Solo status -- las acciones
                              reales (Instalar/Iniciar sesion) viven en la
                              seccion "CLI" mas abajo, mismo patron ya
                              establecido para la cuenta de Codex (su propia
                              seccion global, no embebida por conexion) --
                              evita duplicar los mismos 2 botones en 2 lugares. */}
                          {editForm.authMode === 'subscription' && provider.type === 'anthropic' && (
                            <p className="settings-hint">
                              Claude Code CLI: {cliStatus.claude?.installed
                                ? `instalado (${cliStatus.claude.version ?? 'version detectada'})`
                                : 'no instalado'} — instalar o iniciar sesion desde la seccion "CLI" mas abajo.
                            </p>
                          )}

                          {/* Integracion de Antigravity CLI: misma rama hermana
                              y mismo motivo exacto que la de Claude arriba --
                              reusa la estructura ya construida, no una nueva. */}
                          {editForm.authMode === 'subscription' && provider.type === 'antigravity' && (
                            <p className="settings-hint">
                              Antigravity CLI: {cliStatus.antigravity?.installed
                                ? `instalado (${cliStatus.antigravity.version ?? 'version detectada'})`
                                : 'no instalado'} — instalar o iniciar sesion desde la seccion "CLI" mas abajo.
                            </p>
                          )}

                          {editForm.authMode === 'api-key' && (
                            <>
                              {(provider.type === 'foundry' || provider.type === 'openai' || provider.type === 'openai-compatible' || provider.type === 'anthropic' || provider.type === 'openrouter') && (
                                <label className="field">
                                  <span>Endpoint</span>
                                  <input
                                    value={editForm.endpoint}
                                    placeholder={provider.type === 'openai'
                                      ? 'https://api.openai.com/v1'
                                      : provider.type === 'openrouter'
                                        ? 'https://openrouter.ai/api/v1'
                                        : 'https://...'}
                                    onChange={event => setEditForm(current => current && { ...current, endpoint: event.target.value })}
                                  />
                                </label>
                              )}
                              <label className="field">
                                <span>API key</span>
                                <input
                                  type="password"
                                  value={editForm.apiKey}
                                  onChange={event => setEditForm(current => current && { ...current, apiKey: event.target.value })}
                                />
                              </label>
                              {provider.apiKeyUnreadable && !editForm.apiKey && (
                                <p className="settings-hint computer-use-warning">La API key guardada no se pudo descifrar: la clave de cifrado de este perfil cambió (un cierre abrupto en el primer arranque, o el perfil vino de otra cuenta o PC). No se borró; volvé a cargarla para usar esta conexión.</p>
                              )}
                            </>
                          )}

                          <div className="settings-actions-row">
                            <button
                              className="primary-btn"
                              onClick={() => {
                                const runtime = runtimeFor(provider.type, editForm.authMode)
                                // Preserva el id real -- nunca crea una conexion nueva, asi
                                // los chats que ya referencian este providerId no quedan
                                // huerfanos (fix real, ver docs/_arch/verify_connection_editing_bug.md).
                                updateProvider(provider.id, current => ({
                                  ...current,
                                  name: editForm.name,
                                  authMode: editForm.authMode,
                                  endpoint: editForm.endpoint,
                                  apiKey: editForm.apiKey,
                                  models: current.models.map(model => ({ ...model, runtime }))
                                }), true)
                                disconnectAllPanels(provider.id)
                                setEditingProviderId(null)
                                setEditForm(null)
                              }}
                            >
                              Guardar
                            </button>
                            <button
                              className="secondary-btn"
                              onClick={() => {
                                setEditingProviderId(null)
                                setEditForm(null)
                              }}
                            >
                              Cancelar
                            </button>
                          </div>
                        </>
                      )}
                    </div>
                  )
                })}
              </section>

              <section className="settings-section">
                <button className="settings-section-toggle" onClick={() => toggleSettingsSection('agregarConexion')}>
                  <h3>Agregar conexion</h3>
                  <span className={expandedSettingsSections.has('agregarConexion') ? 'settings-section-chevron expanded' : 'settings-section-chevron'}>›</span>
                </button>
                {expandedSettingsSections.has('agregarConexion') && (
                  <>
                    <p className="settings-hint">Elegi un proveedor y metodo de conexion.</p>
                    <div className="add-connection-grid">
                      <button onClick={() => addProvider('anthropic', 'subscription')}>Claude Pro<small>Suscripcion</small></button>
                      <button onClick={() => addProvider('anthropic', 'api-key')}>Claude<small>API key / Azure</small></button>
                      <button onClick={() => addProvider('openai-codex', 'subscription')}>Codex ChatGPT<small>Suscripcion</small></button>
                      <button onClick={() => addProvider('openai', 'api-key')}>OpenAI<small>API key</small></button>
                      {/* Retiro de gemini-cli (docs/_arch/verify_gemini_cli_removal_scope.md,
                          verify_gemini_cli_removal.md): boton de suscripcion (CLI)
                          retirado -- gemini-cli standalone discontinuado para
                          cuentas individuales. El de API key (HTTP) se queda. */}
                      <button onClick={() => addProvider('google', 'api-key')}>Gemini<small>API key</small></button>
                      <button onClick={() => addProvider('antigravity', 'subscription')}>Antigravity<small>Suscripcion</small></button>
                      <button onClick={() => addProvider('antigravity', 'api-key')}>Antigravity<small>API key</small></button>
                      <button onClick={() => addProvider('foundry', 'api-key')}>Foundry<small>API key</small></button>
                      <button onClick={() => addProvider('openrouter', 'api-key')}>OpenRouter<small>API key</small></button>
                      <button onClick={() => addDeepSeekProvider()}>DeepSeek<small>API key</small></button>
                      {/* EXPERIMENTAL: solo con la advertencia de riesgo aceptada (guard de UI; main tiene el suyo). */}
                      {settings.deepseekPwaAcknowledged && (
                        <button onClick={() => addProvider('deepseek-pwa', 'subscription')}>DeepSeek PWA<small>Sesion web (experimental)</small></button>
                      )}
                      <button onClick={() => addProvider('openai-compatible', 'api-key')}>Compatible<small>API key</small></button>
                    </div>
                  </>
                )}
              </section>

              {/* Fusionado en una sola seccion (pedido explicito del usuario
                  tras ver el acordeon en vivo) -- "Cuenta ChatGPT (Codex)" y
                  "CLI" eran 2 secciones separadas pero conceptualmente son
                  lo mismo: conectar/instalar los runtimes/cuentas externas
                  (Codex/Claude Code/Antigravity). Mismo contenido de ambas,
                  sin ningun cambio de logica -- un solo toggle. */}
              <section className="settings-section">
                <button className="settings-section-toggle" onClick={() => toggleSettingsSection('cliYCuentas')}>
                  <h3>CLI y cuentas</h3>
                  <span className={expandedSettingsSections.has('cliYCuentas') ? 'settings-section-chevron expanded' : 'settings-section-chevron'}>›</span>
                </button>
                {expandedSettingsSections.has('cliYCuentas') && (
                  <>
                    <p className="settings-hint">
                      ChatGPT (Codex): {codexAccount.connected
                        ? `Conectada${codexAccount.email ? `: ${codexAccount.email}` : ''}${codexAccount.planType ? ` (${codexAccount.planType})` : ''}`
                        : codexAccount.detail ?? 'Sin sesion.'}
                    </p>
                    {/* "Sincronizar modelos" (reemplazo completo, syncCodexFull())
                        se movio a la fila expandida de la conexion Codex en
                        "Conexiones" (rediseño real, docs/_arch/CONTRACT.md) --
                        ahi convive con "Agregar modelos nuevos" (solo-agrega),
                        etiquetados claro, en el mismo lugar que el resto de la
                        gestion de modelos. Esta seccion queda acotada a lo que
                        es genuinamente de CUENTA/CLI (login/logout/instalar/
                        estado), no de catalogo de modelos. */}
                    <div className="settings-actions-row">
                      <button disabled={authBusy} onClick={() => void loginCodex()}>Conectar ChatGPT</button>
                      <button disabled={authBusy} onClick={() => void checkCodexAccount()}>Revisar cuenta</button>
                      <button disabled={authBusy} onClick={() => void logoutCodex()}>Cerrar sesion</button>
                    </div>
                    {/* Retiro de gemini-cli (docs/_arch/verify_gemini_cli_removal_scope.md,
                        verify_gemini_cli_removal.md): el segmento/botones/hint de
                        Gemini salieron de esta seccion compartida -- gemini-cli
                        standalone discontinuado para cuentas individuales, Claude
                        y Antigravity siguen igual. */}
                    <p className="settings-hint">
                      Codex: {cliStatus.codex?.installed ? `instalado (${cliStatus.codex.version ?? 'version detectada'})` : 'no instalado'} ·
                      {' '}Claude Code: {cliStatus.claude?.installed ? `instalado (${cliStatus.claude.version ?? 'version detectada'})` : 'no instalado'} ·
                      {' '}Antigravity: {cliStatus.antigravity?.installed ? `instalado (${cliStatus.antigravity.version ?? 'version detectada'})` : 'no instalado'}
                    </p>
                    <div className="settings-actions-row">
                      <button disabled={authBusy} onClick={() => void refreshCliStatus()}>Revisar CLI</button>
                      <button disabled={authBusy} onClick={() => void installClaudeCli()}>Instalar Claude Code CLI</button>
                      <button disabled={authBusy} onClick={() => void openCliLogin('anthropic')}>Iniciar sesion Claude Code</button>
                      <button disabled={authBusy} onClick={() => void installAntigravityCli()}>Instalar Antigravity CLI</button>
                      <button disabled={authBusy} onClick={() => void openCliLogin('antigravity')}>Iniciar sesion Antigravity</button>
                    </div>
                    {!cliStatus.claude?.installed && <p className="settings-hint">{cliInstallHint('anthropic')}</p>}
                    {!cliStatus.antigravity?.installed && <p className="settings-hint">{cliInstallHint('antigravity')}</p>}
                    {/* Feature "Configurar MarkItDown": escribe la entrada real
                        (Docker) en .mcp.json del workspace activo (Claude Code
                        CLI) y ~/.codex/config.toml (Codex) -- fusion real,
                        preserva cualquier config existente en ambos. */}
                    <div className="settings-actions-row">
                      <button disabled={markitdownBusy} onClick={() => void configureMarkitdown()}>
                        Configurar MarkItDown para Claude Code/Codex
                      </button>
                    </div>
                  </>
                )}
              </section>

              <section className="settings-section">
                <button className="settings-section-toggle" onClick={() => toggleSettingsSection('compactacion')}>
                  <h3>Modelo de compactacion (opcional)</h3>
                  <span className={expandedSettingsSections.has('compactacion') ? 'settings-section-chevron expanded' : 'settings-section-chevron'}>›</span>
                </button>
                {expandedSettingsSections.has('compactacion') && (
                  <>
                    <p className="settings-hint">Si no elegis ninguno, la compactacion usa el modelo activo de cada turno.</p>
                    <select
                      value={settings.compactionModelId ?? ''}
                      onChange={event => {
                        const modelId = event.target.value || undefined
                        const match = compactionCandidates.find(item => item.model.id === modelId)
                        setCompactionModel(match?.provider.id, match?.model.id)
                      }}
                    >
                      <option value="">Sin modelo dedicado (usar el activo)</option>
                      {compactionCandidates.map(({ provider, model }) => (
                        <option key={model.id} value={model.id}>{providerIdentity(provider).name} · {model.displayName}</option>
                      ))}
                    </select>
                  </>
                )}
              </section>

              <section className="settings-section">
                <button className="settings-section-toggle" onClick={() => toggleSettingsSection('generacionImagenes')}>
                  <h3>Generacion de imagenes</h3>
                  <span className={expandedSettingsSections.has('generacionImagenes') ? 'settings-section-chevron expanded' : 'settings-section-chevron'}>›</span>
                </button>
                {expandedSettingsSections.has('generacionImagenes') && (
                  <>
                    {(() => {
                      // Feature "generacion de imagenes": mismo calculo que
                      // resolveConfiguredImageGenerationModel() (main,
                      // image-generation.ts) para el caso "nada elegido
                      // explicito" -- puramente informativo aca, la resolucion
                      // real de verdad ocurre en main al ejecutar la tool.
                      const implicitSuggestion = !settings.imageGenerationModelId
                        ? imageGenerationCandidates.find(({ model }) => isLikelyImageModel(model))
                        : undefined
                      return (
                        <p className="settings-hint">
                          {implicitSuggestion
                            ? `Sin elegir uno a mano, se sugiere automaticamente: ${providerIdentity(implicitSuggestion.provider).name} · ${implicitSuggestion.model.displayName}.`
                            : 'Si no elegis ninguno (y ninguno parece ser un modelo de imagenes por su nombre), generate_image devuelve un error claro en vez de adivinar.'}
                        </p>
                      )
                    })()}
                    <select
                      value={settings.imageGenerationModelId ?? ''}
                      onChange={event => {
                        const modelId = event.target.value || undefined
                        const match = imageGenerationCandidates.find(item => item.model.id === modelId)
                        setImageGenerationModel(match?.provider.id, match?.model.id)
                      }}
                    >
                      <option value="">Sin elegir (usar sugerencia automatica si hay)</option>
                      {imageGenerationCandidates.map(({ provider, model }) => (
                        <option key={model.id} value={model.id}>{providerIdentity(provider).name} · {model.displayName}</option>
                      ))}
                    </select>
                  </>
                )}
              </section>

              {/* E2.2 (docs/_arch/evolucion/CONTRACT_E2_TAREAS_CON_EVIDENCIA.md §7.3): retencion del registro de ejecuciones. */}
              <section className="settings-section">
                <button className="settings-section-toggle" onClick={() => toggleSettingsSection('registroEjecuciones')}>
                  <h3>Registro de ejecuciones</h3>
                  <span className={expandedSettingsSections.has('registroEjecuciones') ? 'settings-section-chevron expanded' : 'settings-section-chevron'}>›</span>
                </button>
                {expandedSettingsSections.has('registroEjecuciones') && (
                  <>
                    <p className="settings-hint">
                      De cada turno, Amatista guarda un registro interno (herramientas usadas, archivos cambiados, errores) que sirve de evidencia.
                      El de los turnos que no son parte de una tarea se borra solo a los 30 días; el de las tareas se conserva. Los mensajes del chat nunca se tocan.
                    </p>
                    <div className="settings-actions-row">
                      <button onClick={() => void purgeTasklessRunEvents()}>Borrar ahora el registro de turnos sin tarea</button>
                    </div>
                  </>
                )}
              </section>

              <section className="settings-section">
                <button className="settings-section-toggle" onClick={() => toggleSettingsSection('q')}>
                  <h3>Q (asistente personal)</h3>
                  <span className={expandedSettingsSections.has('q') ? 'settings-section-chevron expanded' : 'settings-section-chevron'}>›</span>
                </button>
                {expandedSettingsSections.has('q') && (
                  <div className="q-settings">
                    <p className="settings-hint">
                      Q es la mascota: tu interlocutor personal, con una memoria que persiste entre conversaciones. Su
                      memoria vive en esta PC; a su modelo le llegan tus mensajes a Q y solo los recuerdos relevantes para
                      cada uno. Los paneles del taller nunca ven tu memoria. Q no trabaja sobre archivos ni comandos.
                    </p>
                    <QModelPicker settings={settings} mutateSettings={mutateSettings} />
                    <div className="settings-actions-row">
                      <button onClick={() => { setSettingsOpen(false); openQ('chat') }}>Hablar con Q</button>
                      <button onClick={() => { setSettingsOpen(false); openQ('memory') }}>Ver la memoria de Q</button>
                    </div>
                  </div>
                )}
              </section>

              <section className="settings-section">
                <button className="settings-section-toggle" onClick={() => toggleSettingsSection('voz')}>
                  <h3>Voz (dictado y lectura)</h3>
                  <span className={expandedSettingsSections.has('voz') ? 'settings-section-chevron expanded' : 'settings-section-chevron'}>›</span>
                </button>
                {expandedSettingsSections.has('voz') && (
                  <VoiceSettingsSection settings={settings} mutateSettings={mutateSettings} setNotice={setNotice} />
                )}
              </section>

              <section className="settings-section">
                <button className="settings-section-toggle" onClick={() => toggleSettingsSection('tavily')}>
                  <h3>Busqueda web (Tavily)</h3>
                  <span className={expandedSettingsSections.has('tavily') ? 'settings-section-chevron expanded' : 'settings-section-chevron'}>›</span>
                </button>
                {expandedSettingsSections.has('tavily') && (
                  <>
                    <p className="settings-hint">
                      {settings.integrations?.tavily?.apiKey
                        ? 'Configurada -- web_search/web_fetch estan disponibles.'
                        : settings.integrations?.tavily?.apiKeyUnreadable
                          ? 'La API key guardada no se pudo descifrar: la clave de cifrado de este perfil cambió (un cierre abrupto en el primer arranque, o el perfil vino de otra cuenta o PC). No se borró; volvé a cargarla para usar esta conexión.'
                          : 'Sin configurar -- web_search/web_fetch no aparecen en el catalogo de tools hasta que agregues una API key real de Tavily (tavily.com).'}
                    </p>
                    <div className="settings-actions-row">
                      <input
                        type="password"
                        placeholder="API key de Tavily (tvly-...)"
                        value={tavilyApiKeyDraft}
                        onChange={event => setTavilyApiKeyDraft(event.target.value)}
                      />
                      <button onClick={saveTavilyApiKey}>Guardar</button>
                    </div>
                  </>
                )}
              </section>

              {/* EXPERIMENTAL DeepSeek PWA (docs/_experiments/deepseek-pwa/CONTRACT.md): aceptacion UNA vez del riesgo
                  real de ToS, mismo patron que computerUseAcknowledged. Sin esto la opcion "DeepSeek PWA" NO aparece
                  en "+ Agregar conexion", y ademas main rechaza conectar (guard doble, connectSessionForWindow). */}
              <section className="settings-section">
                <button className="settings-section-toggle" onClick={() => toggleSettingsSection('deepseekPwa')}>
                  <h3>DeepSeek via PWA (experimental, no oficial)</h3>
                  <span className={expandedSettingsSections.has('deepseekPwa') ? 'settings-section-chevron expanded' : 'settings-section-chevron'}>›</span>
                </button>
                {expandedSettingsSections.has('deepseekPwa') && (
                  <>
                    {settings.deepseekPwaAcknowledged ? (
                      <p className="settings-hint computer-use-warning deepseek-pwa-warning">
                        <strong>Habilitado por defecto</strong> -- la opcion "DeepSeek PWA" aparece siempre en "+ Agregar
                        conexion". Maneja tu sesion web real de chat.deepseek.com y no es una integracion oficial: va en
                        contra de sus terminos de servicio (articulo 3.5(3)) y tu cuenta de DeepSeek podria ser
                        restringida, suspendida o cerrada (articulo 8.2). Si DeepSeek pide iniciar sesion o una
                        verificacion humana, la resolves vos en el panel ("Ver DeepSeek").
                      </p>
                    ) : (
                      <>
                        <p className="settings-hint computer-use-warning deepseek-pwa-warning">
                          <strong>DeepSeek via PWA — lea antes de habilitar</strong><br />
                          Esta conexion maneja tu sesion web REAL de chat.deepseek.com desde Amatista: escribe tus
                          mensajes en la pagina de DeepSeek y lee sus respuestas. <strong>No es una integracion
                          oficial.</strong><br /><br />
                          Usar la interfaz web de DeepSeek de forma automatizada va <strong>en contra de sus terminos de
                          servicio</strong> (articulo 3.5(3), que prohibe capturar contenido del servicio con mecanismos
                          automaticos). Por eso <strong>tu cuenta de DeepSeek podria ser restringida, suspendida o
                          cerrada</strong> (articulo 8.2), y su pagina tiene mecanismos anti-bot activos.<br /><br />
                          Es un chat puro: no puede usar herramientas ni acceder a tu workspace. Si DeepSeek pide iniciar
                          sesion o una verificacion humana, la resolves vos en el panel ("Ver DeepSeek") — Amatista nunca
                          intenta resolverla sola ni reenvia mensajes por su cuenta.
                        </p>
                        <div className="settings-actions-row">
                          <button
                            onClick={() => {
                              mutateSettings(current => ({ ...current, deepseekPwaAcknowledged: true }), true)
                              setNotice('Advertencia aceptada -- "DeepSeek PWA" ya aparece en "+ Agregar conexion".')
                            }}
                          >
                            Entiendo el riesgo sobre mi cuenta -- habilitar DeepSeek PWA
                          </button>
                        </div>
                      </>
                    )}
                  </>
                )}
              </section>

              {/* Familia A (computer use, docs/_arch/verify_computer_use_security_model.md,
                  Tarea 1): "habilitacion de la FEATURE, una vez, con
                  friccion real" -- distinta de la Capa 1 real (el toggle
                  del composer, que solo aparece DESPUES de que esto sea
                  true). Este acknowledgment es simplemente "el usuario leyo
                  la advertencia al menos una vez", NUNCA activa el control
                  el mismo. */}
              <section className="settings-section">
                <button className="settings-section-toggle" onClick={() => toggleSettingsSection('computerUse')}>
                  <h3>Control de escritorio (mouse/teclado)</h3>
                  <span className={expandedSettingsSections.has('computerUse') ? 'settings-section-chevron expanded' : 'settings-section-chevron'}>›</span>
                </button>
                {expandedSettingsSections.has('computerUse') && (
                  <>
                    {settings.computerUseAcknowledged ? (
                      <p className="settings-hint">
                        Advertencia ya confirmada -- el toggle "Control de escritorio" aparece en la fila del
                        composer de cada panel. Sigue apagado por default en cada sesion nueva, sin excepcion.
                      </p>
                    ) : (
                      <>
                        <p className="settings-hint computer-use-warning">
                          <strong>Control de mouse y teclado — lea antes de activar</strong><br />
                          Al activar esto, el agente puede mover el mouse, hacer clicks y escribir texto en
                          cualquier ventana de su computadora, no solo dentro de Amatista — puede abrir
                          aplicaciones, escribir en formularios, hacer compras, cambiar configuraciones del
                          sistema, o cualquier otra cosa que usted podria hacer con el mouse y el teclado.<br /><br />
                          Windows no tiene ningun permiso de sistema operativo que frene esto (a diferencia de,
                          por ejemplo, el permiso de camara/microfono) — el unico control real es este mismo
                          interruptor, y usted debe permanecer atento a la pantalla mientras el agente actua.<br /><br />
                          Mientras este activo, una tecla de panico (<strong>{COMPUTER_USE_PANIC_KEY_LABEL}</strong>)
                          detiene al agente de inmediato, y un borde/indicador visible en toda la pantalla le
                          muestra en todo momento que el agente tiene el control.<br /><br />
                          Este control se apaga solo al cerrar la sesion o desconectar — nunca queda activado
                          "para siempre".
                        </p>
                        <div className="settings-actions-row">
                          <button
                            onClick={() => {
                              mutateSettings(current => ({ ...current, computerUseAcknowledged: true }), true)
                              setNotice('Advertencia confirmada -- el toggle ya aparece en el composer de cada panel.')
                            }}
                          >
                            Entiendo los riesgos -- habilitar el toggle
                          </button>
                        </div>
                      </>
                    )}
                  </>
                )}
              </section>

              {/* Acceso remoto F0 (docs/_experiments/remote-control/CONTRACT.md §4): mismo rigor que Familia A --
                  consentimiento explicito una vez ("Entiendo los riesgos") y recien despues el interruptor, que
                  ademas arranca APAGADO en cada inicio de Amatista. main vuelve a chequear el consentimiento antes de
                  abrir el puerto (guard doble, remote-server.ts). */}
              <section className="settings-section">
                <button className="settings-section-toggle" onClick={() => toggleSettingsSection('remoteAccess')}>
                  <h3>Acceso remoto (experimental)</h3>
                  <span className={expandedSettingsSections.has('remoteAccess') ? 'settings-section-chevron expanded' : 'settings-section-chevron'}>›</span>
                </button>
                {expandedSettingsSections.has('remoteAccess') && (
                  !remoteStatus ? (
                    <p className="settings-hint">Cargando estado…</p>
                  ) : !remoteStatus.acknowledged ? (
                    <>
                      <p className="settings-hint computer-use-warning">
                        <strong>Acceso remoto — lea antes de activar</strong><br />
                        Al encenderlo, Amatista abre un puerto HTTPS en su red local (Wi-Fi o Ethernet) para que un
                        teléfono emparejado pueda <strong>ver</strong> sus chats: la lista de chats, los mensajes guardados,
                        los turnos en curso y el título de las aprobaciones pendientes. También las <strong>tareas</strong>: qué
                        archivos cambió cada ejecución (relativos a la carpeta de la tarea), la salida de las comprobaciones y
                        los errores, sin rutas locales ni secretos reconocibles.<br /><br />
                        Este permiso es de <strong>solo lectura</strong>: desde el teléfono no se puede enviar, cancelar,
                        aprobar ni cambiar nada. Mandar mensajes, detener turnos y aceptar tareas desde el teléfono es un permiso aparte, que se pide después.
                        Nunca se exponen su configuración, sus API keys, las rutas locales de sus archivos ni el contenido de los
                        adjuntos.<br /><br />
                        Cualquier equipo de la misma red puede intentar conectarse al puerto, pero solo los teléfonos que
                        usted empareje (QR de un solo uso + confirmar 6 dígitos en esta PC) obtienen acceso, y puede
                        revocarlos en cualquier momento. El acceso se apaga solo al cerrar Amatista.
                      </p>
                      <div className="settings-actions-row">
                        <button
                          onClick={() => {
                            void window.universalAgent.acknowledgeRemoteAccess().then(status => {
                              setRemoteStatus(status)
                              setNotice('Advertencia confirmada -- ya podés encender el acceso remoto.')
                            })
                          }}
                        >
                          Entiendo los riesgos -- habilitar el acceso remoto
                        </button>
                      </div>
                    </>
                  ) : (
                    <>
                      <p className="settings-hint">
                        {remoteStatus.running
                          ? <>Encendido en <code>https://{remoteStatus.bindAddress}:{remoteStatus.port}</code> — huella del certificado <code>{remoteStatus.pin?.slice(0, 16)}…</code></>
                          : 'Apagado. Se enciende a mano y se apaga solo al cerrar Amatista.'}
                      </p>
                      {remoteStatus.running && remoteStatus.identityReplaced && (
                        <p className="settings-hint computer-use-warning">La clave guardada del certificado no se pudo descifrar (la clave de cifrado de este perfil cambió): se generó una nueva. Los teléfonos emparejados ya no la reconocen: revocalos y volvé a emparejarlos.</p>
                      )}
                      {remoteStatus.running && remoteStatus.identityPersistent === false && (
                        <p className="settings-hint">Este sistema no ofrece cifrado para guardar la clave del certificado: vale hasta cerrar Amatista y los teléfonos tendrán que volver a emparejarse.</p>
                      )}
                      {remoteStatus.error && <p className="settings-hint computer-use-warning">{remoteStatus.error}</p>}
                      <div className="settings-actions-row">
                        <button
                          onClick={() => {
                            void window.universalAgent.setRemoteAccessEnabled(!remoteStatus.running).then(result => {
                              setRemoteStatus(result.status)
                              if (!result.success) setNotice(`No se pudo cambiar el acceso remoto: ${result.error ?? 'error desconocido'}`)
                            })
                          }}
                        >
                          {remoteStatus.running ? 'Apagar acceso remoto' : 'Encender acceso remoto'}
                        </button>
                        {remoteStatus.running && !remotePairing && (
                          <button
                            onClick={() => {
                              void window.universalAgent.startRemotePairing().then(result => {
                                if (result.success && result.url && result.svg && result.expiresAt) {
                                  setRemotePairing({ url: result.url, svg: result.svg, expiresAt: result.expiresAt })
                                  // Verificado en el E2E con el telefono: el QR quedaba en parte tapado por la barra
                                  // inferior del panel -- se centra en pantalla para que se pueda escanear entero.
                                  setTimeout(() => document.querySelector('.remote-pairing-qr')?.scrollIntoView({ block: 'center' }), 50)
                                } else setNotice(`No se pudo iniciar el emparejamiento: ${result.error ?? 'error desconocido'}`)
                              })
                            }}
                          >
                            Emparejar teléfono
                          </button>
                        )}
                      </div>
                      {remoteStatus.running && remotePairing && (
                        <div className="remote-pairing-qr">
                          <img alt="Código QR de emparejamiento" src={`data:image/svg+xml;utf8,${encodeURIComponent(remotePairing.svg)}`} />
                          <p className="settings-hint">
                            Escaneá este código con la app de Amatista del teléfono. Es de un solo uso y vence a las{' '}
                            {new Date(remotePairing.expiresAt).toLocaleTimeString()}. Después vas a tener que confirmar acá
                            los 6 dígitos que muestre el teléfono.
                          </p>
                          <div className="settings-actions-row">
                            <button onClick={() => { void window.universalAgent.cancelRemotePairing(); setRemotePairing(null) }}>Cancelar</button>
                          </div>
                        </div>
                      )}
                      {remoteStatus.devices.length > 0 && (
                        <div className="remote-device-list">
                          {remoteStatus.devices.map(device => (
                            <div key={device.deviceId} className="remote-device-row">
                              <span className={device.connected ? 'remote-device-dot connected' : 'remote-device-dot'} />
                              <span className="remote-device-name">{device.name}</span>
                              <span className="remote-device-meta">
                                {device.connected ? 'conectado ahora' : `última vez ${new Date(device.lastSeenAt).toLocaleString()}`}
                                {device.control
                                  ? ` · con control hasta el ${new Date(device.control.expiresAt).toLocaleDateString()} si no se usa`
                                  : ' · solo lectura'}
                              </span>
                              {device.control && (
                                <button onClick={() => { void window.universalAgent.removeRemoteControl(device.deviceId) }}>Quitar control</button>
                              )}
                              <button onClick={() => { void window.universalAgent.revokeRemoteDevice(device.deviceId) }}>Revocar</button>
                            </div>
                          ))}
                          <div className="settings-actions-row">
                            <button onClick={() => { void window.universalAgent.revokeAllRemoteDevices() }}>Revocar todos</button>
                          </div>
                        </div>
                      )}
                      {/* E5.2 (docs/_arch/evolucion/CONTRACT_E5_ASISTENTE_REMOTO.md §3.2): segundo consentimiento,
                          aparte del de lectura. main lo vuelve a comprobar en cada pedido de control. */}
                      <div className="remote-control-consent">
                        <h4>Control desde el teléfono (experimental)</h4>
                        {!remoteStatus.controlAcknowledged ? (
                          <>
                            <p className="settings-hint computer-use-warning">
                              Con control, un teléfono emparejado puede <strong>mandar mensajes</strong> a un chat que ya esté
                              conectado acá (con su mismo modelo y su mismo historial; el teléfono no los elige) y
                              <strong> detener un turno en curso</strong>, igual que el botón Detener. También puede
                              <strong> aceptar una tarea</strong> que revisó, solo sobre esa versión del trabajo (si cambió, se
                              rechaza) y, si no está comprobada, después de confirmarlo, como acá. Y puede
                              <strong> responder aprobaciones</strong>: aprobar solo las blandas (editar archivos del proyecto,
                              buscar o leer en la web, generar una imagen, aprobar un plan, repartir trabajo entre chats) y
                              rechazar cualquiera. Y puede <strong>iniciar procedimientos</strong> que aprobaste acá como
                              remotos: solo editan archivos del proyecto y comprueban el estado de Windows; su corrida se
                              puede aprobar desde el teléfono. Y tiene un <strong>pánico remoto</strong>: detiene todos los
                              turnos en curso y desarma el control de escritorio y el navegador, como la tecla de pánico
                              (volver a armarlos es solo acá).<br /><br />
                              <strong>Nunca</strong> aprueba acciones duras (escritorio, navegador, apagar o bloquear la PC),
                              comandos, herramientas del sistema ni de servidores MCP, nunca activa «confiar en la sesión» y
                              nunca arma el control de escritorio ni el navegador.<br /><br />
                              Cada teléfono lo pide aparte y se confirma acá con 6 dígitos. Cada pedido de control va firmado con
                              una clave que no sale del teléfono, así que el token solo no alcanza. Si no se usa en 30 días,
                              vence y el teléfono vuelve a solo lectura.
                            </p>
                            <div className="settings-actions-row">
                              <button
                                onClick={() => {
                                  void window.universalAgent.acknowledgeRemoteControl().then(status => {
                                    setRemoteStatus(status)
                                    setNotice('Control remoto permitido: cada teléfono lo pide aparte y se confirma acá.')
                                  })
                                }}
                              >
                                Entiendo los riesgos del control remoto
                              </button>
                            </div>
                          </>
                        ) : (
                          <>
                            <p className="settings-hint">
                              Permitido. Un teléfono emparejado puede pedirlo desde la app; se confirma acá con 6 dígitos.
                            </p>
                            <div className="settings-actions-row">
                              <button
                                onClick={() => {
                                  void window.universalAgent.withdrawRemoteControl().then(result => {
                                    setNotice(result.devices > 0
                                      ? `Control retirado: ${result.devices} ${result.devices === 1 ? 'teléfono volvió' : 'teléfonos volvieron'} a solo lectura.`
                                      : 'Control remoto desactivado.')
                                  })
                                }}
                              >
                                Retirar el control a todos
                              </button>
                            </div>
                          </>
                        )}
                      </div>
                    </>
                  )
                )}
              </section>

              {/* Navegador embebido (docs/_arch/verify_embedded_browser_design.md,
                  Tarea 3): MISMO mecanismo de acknowledgment que computer
                  use de arriba, pero aviso LIVIANO -- riesgo real menor,
                  justificado en el diseño (vista aislada por el sandbox de
                  Chromium, sin acceso a archivos/otras apps, cada accion
                  real se aprueba individual igual). */}
              <section className="settings-section">
                <button className="settings-section-toggle" onClick={() => toggleSettingsSection('browserControl')}>
                  <h3>Navegador embebido</h3>
                  <span className={expandedSettingsSections.has('browserControl') ? 'settings-section-chevron expanded' : 'settings-section-chevron'}>›</span>
                </button>
                {expandedSettingsSections.has('browserControl') && (
                  <>
                    {settings.browserControlAcknowledged ? (
                      <p className="settings-hint">
                        Aviso ya confirmado -- el toggle "Navegador" aparece en la fila del composer de cada
                        panel. Sigue apagado por default en cada sesion nueva.
                      </p>
                    ) : (
                      <>
                        <p className="settings-hint">
                          El agente puede navegar y hacer click/escribir dentro de una vista de navegador
                          embebida en el panel, aislada del resto de su computadora (no puede acceder a archivos
                          ni otras aplicaciones). Cada accion real (navegar, click, escribir, capturar) se aprueba
                          individual, siempre -- preste atencion si el agente navega a un sitio donde usted tiene
                          una sesion iniciada.
                        </p>
                        <div className="settings-actions-row">
                          <button
                            onClick={() => {
                              mutateSettings(current => ({ ...current, browserControlAcknowledged: true }), true)
                              setNotice('Aviso confirmado -- el toggle "Navegador" ya aparece en el composer de cada panel.')
                            }}
                          >
                            Entendido -- habilitar el toggle
                          </button>
                        </div>
                      </>
                    )}
                  </>
                )}
              </section>

              <section className="settings-section">
                <button className="settings-section-toggle" onClick={() => toggleSettingsSection('presets')}>
                  <h3>Presets (persona + proveedor/modelo preferido)</h3>
                  <span className={expandedSettingsSections.has('presets') ? 'settings-section-chevron expanded' : 'settings-section-chevron'}>›</span>
                </button>
                {expandedSettingsSections.has('presets') && (
                  <>
                    <p className="settings-hint">
                      Se aplican una sola vez al crear un chat nuevo (persona + proveedor/modelo preferido, si elegiste uno) -- elegibles desde el desplegable junto a "+ Nuevo chat". Sin composicion de tools, solo persona/instruccion.
                    </p>
                    {(settings.presets ?? []).map(preset => (
                      presetDraft?.id === preset.id ? (
                        <div key={preset.id} className="preset-edit-form">
                          <input
                            className="chat-title-input"
                            placeholder="Nombre del preset"
                            value={presetDraft.name}
                            onChange={event => setPresetDraft({ ...presetDraft, name: event.target.value })}
                          />
                          <textarea
                            placeholder="Persona/instruccion -- se le manda al modelo en cada turno de los chats creados con este preset."
                            rows={4}
                            value={presetDraft.personaText}
                            onChange={event => setPresetDraft({ ...presetDraft, personaText: event.target.value })}
                          />
                          <select
                            value={presetDraft.modelId ?? ''}
                            onChange={event => {
                              const modelId = event.target.value || undefined
                              const match = presetCandidates.find(item => item.model.id === modelId)
                              setPresetDraft({ ...presetDraft, providerId: match?.provider.id, modelId: match?.model.id })
                            }}
                          >
                            <option value="">Sin proveedor/modelo preferido</option>
                            {presetCandidates.map(({ provider, model }) => (
                              <option key={model.id} value={model.id}>{providerIdentity(provider).name} · {model.displayName}</option>
                            ))}
                          </select>
                          <div className="settings-actions-row">
                            <button onClick={savePresetDraft}>Guardar</button>
                            <button className="secondary-btn" onClick={() => setPresetDraft(null)}>Cancelar</button>
                          </div>
                        </div>
                      ) : (
                        <div key={preset.id} className="model-catalog-row">
                          <span>{preset.name}</span>
                          <div>
                            <button onClick={() => setPresetDraft(preset)}>Editar</button>
                            <button onClick={() => deletePreset(preset.id)}>Eliminar</button>
                          </div>
                        </div>
                      )
                    ))}
                    <div className="settings-actions-row">
                      <button onClick={addPreset}>+ Nuevo preset</button>
                    </div>
                  </>
                )}
              </section>

              <section className="settings-section">
                <button className="settings-section-toggle" onClick={() => toggleSettingsSection('herramientas')}>
                  <h3>Herramientas del workspace</h3>
                  <span className={expandedSettingsSections.has('herramientas') ? 'settings-section-chevron expanded' : 'settings-section-chevron'}>›</span>
                </button>
                {expandedSettingsSections.has('herramientas') && (
                  <>
                    <div className="settings-actions-row">
                      <button onClick={() => void openAgentsMd()}>AGENTS.md</button>
                    </div>
                    {/* Investigacion real durante una prueba en vivo del
                        usuario: MAX_TOOL_LOOP (api-agent-runtime.ts) era fijo
                        en 60 sin ningun campo real en Settings -- mismo
                        guard de validez que ya usa turnWatchdogSeconds
                        (0/negativo/no entero/vacio -> undefined, nunca se
                        persiste un valor que corte el turno casi al
                        instante). Vacio = usa el default (60, o
                        AMATISTA_MAX_TOOL_LOOP si esta seteada). */}
                    <label className="field">
                      <span>Limite de iteraciones de tool-calling por turno</span>
                      <input
                        type="number"
                        min={1}
                        step={1}
                        placeholder="60 (default)"
                        value={settings.maxToolLoop ?? ''}
                        onChange={event => {
                          const raw = event.target.value.trim()
                          const parsed = raw === '' ? NaN : Number(raw)
                          const valid = Number.isInteger(parsed) && parsed > 0 ? parsed : undefined
                          mutateSettings(current => ({ ...current, maxToolLoop: valid }))
                        }}
                      />
                    </label>
                    {/* Restaurar UI real para turnWatchdogSeconds (Fase 14):
                        el campo YA era un setting real, persistido y
                        funcional (settings-store.ts, validTurnWatchdogSeconds())
                        -- solo habia perdido su control visual en un rediseño
                        anterior sin dejar rastro (confirmado real: type="number"
                        daba 0 resultados en toda la UI antes del campo de
                        maxToolLoop de ayer). Mismo patron visual, mismo
                        guard real (typeof numero finito > 0 -> valor,
                        cualquier otra cosa -> undefined = usa el default de
                        siempre) -- reusa la MISMA logica de
                        validTurnWatchdogSeconds() (settings-store.ts),
                        reimplementada aca igual que ya se hizo para
                        maxToolLoop (esa funcion vive en main, no se importa
                        cruzando el limite de proceso). */}
                    <label className="field">
                      <span>Timeout del watchdog de turno (segundos)</span>
                      <input
                        type="number"
                        min={1}
                        step={1}
                        placeholder="90 (default)"
                        value={settings.turnWatchdogSeconds ?? ''}
                        onChange={event => {
                          const raw = event.target.value.trim()
                          const parsed = raw === '' ? NaN : Number(raw)
                          const valid = Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
                          mutateSettings(current => ({ ...current, turnWatchdogSeconds: valid }))
                        }}
                      />
                    </label>
                    {/* maxTurnsCli (docs/_arch/verify_claude_cli_max_turns_y_error_real.md):
                        `--max-turns` de Claude Code CLI, antes fijo en 20.
                        Mismo guard de validez que maxToolLoop (entero > 0,
                        cualquier otra cosa -> undefined = default 60; NO hay
                        "sin limite"). La nota del watchdog es solo un aviso
                        honesto: en claude-cli no llegan eventos de tool al
                        renderer (un unico resultado al final), asi que el
                        watchdog nunca se pausa durante un turno CLI y no
                        hay ningun ajuste automatico entre los dos campos. */}
                    <label className="field">
                      <span>Límite de turnos de Claude Code CLI (--max-turns)</span>
                      <input
                        type="number"
                        min={1}
                        step={1}
                        placeholder="60 (default)"
                        value={settings.maxTurnsCli ?? ''}
                        onChange={event => {
                          const raw = event.target.value.trim()
                          const parsed = raw === '' ? NaN : Number(raw)
                          const valid = Number.isInteger(parsed) && parsed > 0 ? parsed : undefined
                          mutateSettings(current => ({ ...current, maxTurnsCli: valid }))
                        }}
                      />
                    </label>
                    <p className="settings-hint">
                      Rondas de herramientas que Claude Code CLI puede usar por mensaje (Antigravity no tiene un flag equivalente).
                      Los turnos de CLI no pausan el watchdog automáticamente: si subís este límite, puede que también necesites
                      subir el timeout del watchdog de arriba. Más turnos = más consumo de tu suscripción.
                    </p>
                  </>
                )}
              </section>

              {/* Fix 2026-12-08: el reinicio vive aca (antes, en la barra lateral pegado a "+ Agregar raiz") y pide
                  dos pasos. Vacia solo conexiones, modelos y carpetas raiz (settings-reset.ts); el resto se conserva. */}
              <section className="settings-section reset-local-section">
                <button className="settings-section-toggle" onClick={() => toggleSettingsSection('reiniciarLocal')}>
                  <h3>Reiniciar configuracion local</h3>
                  <span className={expandedSettingsSections.has('reiniciarLocal') ? 'settings-section-chevron expanded' : 'settings-section-chevron'}>›</span>
                </button>
                {expandedSettingsSections.has('reiniciarLocal') && (
                  <>
                    <p className="settings-hint">
                      Borra tus conexiones (y sus modelos) y las carpetas raiz guardadas. Vuelven solas las conexiones de
                      fabrica (Claude Pro y Antigravity). Se conservan: los chats, las aceptaciones de riesgo (DeepSeek
                      PWA, control del escritorio, navegador), las claves de Tavily y ElevenLabs, la voz, los presets, la
                      vista y los limites. No borra archivos del disco.
                    </p>
                    {resetArmed ? (
                      <div className="settings-actions-row reset-local-confirm">
                        <span className="computer-use-warning">¿Seguro? Vas a tener que volver a agregar tus conexiones y carpetas.</span>
                        <button className="reset-local-now" onClick={() => void resetLocalState()}>Si, reiniciar ahora</button>
                        <button onClick={() => setResetArmed(false)}>Cancelar</button>
                      </div>
                    ) : (
                      <div className="settings-actions-row">
                        <button className="reset-local-arm" onClick={() => setResetArmed(true)}>Reiniciar configuracion local…</button>
                      </div>
                    )}
                  </>
                )}
              </section>

              <section className="settings-section">
                <button className="settings-section-toggle" onClick={() => toggleSettingsSection('acercaDe')}>
                  <h3>Acerca de</h3>
                  <span className={expandedSettingsSections.has('acercaDe') ? 'settings-section-chevron expanded' : 'settings-section-chevron'}>›</span>
                </button>
                {expandedSettingsSections.has('acercaDe') && (
                  <div className="about-section">
                    <div className="about-title">Amatista {__APP_VERSION__}</div>
                    <div className="about-credit">
                      Creado originalmente por Jorge Pablo Ramirez Carvajal —{' '}
                      <a
                        href="https://github.com/jorpalord/amatista"
                        onClick={event => {
                          event.preventDefault()
                          void window.universalAgent.openExternal('https://github.com/jorpalord/amatista')
                        }}
                      >
                        github.com/jorpalord/amatista
                      </a>
                    </div>
                    <div className="about-origin">
                      La historia de por qué existe este proyecto está en{' '}
                      <a
                        href="https://github.com/jorpalord/amatista/blob/master/ORIGEN.md"
                        onClick={event => {
                          event.preventDefault()
                          void window.universalAgent.openExternal('https://github.com/jorpalord/amatista/blob/master/ORIGEN.md')
                        }}
                      >
                        ORIGEN.md
                      </a>
                      .
                    </div>
                  </div>
                )}
              </section>
            </div>

            <div className="settings-footer">
              <button className="secondary-btn" onClick={() => setSettingsOpen(false)}>Cerrar</button>
              <button
                className="primary-btn"
                onClick={() => {
                  void window.universalAgent.saveSettings(settings)
                  setSettingsOpen(false)
                }}
              >
                Guardar cambios
              </button>
            </div>
          </aside>
        </>
      )}

      {visibleApproval && (
        <div className="approval-overlay">
          <div className="approval-dialog">
            <h3>Aprobacion requerida</h3>
            <small>{visibleApproval.approval.method}</small>
            <pre>{JSON.stringify(visibleApproval.approval.params, null, 2)}</pre>
            <div className="approval-actions">
              <button className="secondary-btn" onClick={() => visibleApproval.onAnswer('decline')}>Rechazar</button>
              <button className="primary-btn" onClick={() => visibleApproval.onAnswer('accept')}>Aceptar</button>
              {visibleApproval.approval.method === 'item/commandExecution/requestApproval' && (
                <button className="primary-btn" onClick={() => visibleApproval.onAnswer('acceptForSession')}>Aceptar sesion</button>
              )}
            </div>
          </div>
        </div>
      )}

      {visibleToolApproval?.plan && (
        <PlanApprovalDialog
          key={visibleToolApproval.plan.planId}
          handle={visibleToolApproval}
          plan={visibleToolApproval.plan}
          originLine={toolApprovalOrigin ? `Lo pide: ${toolApprovalOrigin === 'Q' || toolApprovalOrigin === LAB_CHAT_TITLE ? toolApprovalOrigin : `«${toolApprovalOrigin}» (panel del taller)`}` : null}
        />
      )}
      {visibleToolApproval && !visibleToolApproval.plan && (
        <div className="approval-overlay">
          <div className="approval-dialog">
            <h3>Aprobacion requerida</h3>
            {toolApprovalOrigin && (
              <p className="approval-origin">Lo pide: {toolApprovalOrigin === 'Q' || toolApprovalOrigin === LAB_CHAT_TITLE ? toolApprovalOrigin : `«${toolApprovalOrigin}» (panel del taller)`}</p>
            )}
            {visibleToolApproval.subtaskLabel && (
              <p className="approval-origin">{visibleToolApproval.subtaskLabel}, en segundo plano (pedida desde este chat)</p>
            )}
            {visibleToolApproval.queued > 0 && (
              <p className="approval-origin">{visibleToolApproval.queued} aprobacion(es) mas en espera</p>
            )}
            <small>{visibleToolApproval.title}</small>
            {visibleToolApproval.title.startsWith('Escribir archivo:') ? (
              <pre className="diff-block">
                {visibleToolApproval.detail.split('\n').map((line, index) => {
                  const isAdd = line.startsWith('+')
                  const isRemove = line.startsWith('-')
                  const isMeta = line.trimStart().startsWith('⋮')
                  const className = isMeta
                    ? 'diff-line diff-meta'
                    : isAdd
                      ? 'diff-line diff-add'
                      : isRemove
                        ? 'diff-line diff-remove'
                        : 'diff-line diff-context'
                  return (
                    <div key={index} className={className}>{line || ' '}</div>
                  )
                })}
              </pre>
            ) : (
              <pre>{visibleToolApproval.detail}</pre>
            )}
            {visibleToolApproval.allowTrust && (
              <label className="trust-checkbox">
                <input
                  type="checkbox"
                  checked={visibleToolApproval.trust}
                  onChange={event => visibleToolApproval.onToggleTrust(event.target.checked)}
                />
                Confiar en este agente por el resto de esta sesion (no volver a preguntar)
              </label>
            )}
            <div className="approval-actions">
              <button className="secondary-btn" onClick={() => visibleToolApproval.onAnswer(false)}>Rechazar</button>
              <button className="primary-btn" onClick={() => visibleToolApproval.onAnswer(true)}>Aprobar</button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
