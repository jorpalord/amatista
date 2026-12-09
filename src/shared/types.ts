export type ProviderType =
  | 'openai-codex'
  | 'foundry'
  | 'openai'
  | 'anthropic'
  | 'google'
  | 'openai-compatible'
  /** Fase 15: agregador HTTP directo (OpenRouter, o cualquier backend
   *  Chat-Completions-compatible via endpoint editable) — NO pasa por
   *  Codex como 'openai'/'openai-compatible' (ver comentario ahi mismo en
   *  App.tsx: esos dos ignoran provider.endpoint por completo, spawnean
   *  codex-cli real). Este tiene su propio runtime HTTP, ver
   *  api-agent-runtime.ts → ApiAgentKind 'openai-chat'. */
  | 'openrouter'
  /** Integracion de Antigravity CLI (docs/_arch/verify_antigravity_cli.md,
   *  verify_antigravity_integration.md): producto de Google DISTINTO de
   *  'google' (Gemini CLI/API) a proposito -- reusar 'google' hubiera
   *  significado distinguir Gemini-suscripcion de Antigravity-suscripcion
   *  por algun otro campo (mismo tipo de ambiguedad que ya causo un fix
   *  real para DeepSeek reusando 'anthropic', ver isDeepSeekProvider() en
   *  App.tsx) -- un type nuevo evita ese problema de raiz en vez de
   *  reintroducirlo. */
  | 'antigravity'
  /** EXPERIMENTAL (rama experiment/deepseek-pwa, docs/_experiments/deepseek-pwa/CONTRACT.md): la sesion web real
   *  de chat.deepseek.com manejada desde una WebContentsView -- uso NO oficial, en contra de los ToS de DeepSeek
   *  (seccion 3.5(3)). Tipo propio a proposito: reusar 'anthropic' para DeepSeek ya causo un bug real
   *  (isDeepSeekProvider() en App.tsx). Solo se puede crear/conectar con deepseekPwaAcknowledged. */
  | 'deepseek-pwa'

export type AuthMode = 'subscription' | 'api-key'

export type RuntimeKind =
  | 'codex-subscription'
  | 'codex-api'
  | 'foundry'
  | 'anthropic-api'
  | 'claude-cli'
  /** Gemini (Google) -- retiro de gemini-cli (docs/_arch/
   *  verify_gemini_cli_removal_scope.md, verify_gemini_cli_removal.md):
   *  gemini-cli standalone quedo discontinuado para cuentas individuales
   *  (IneligibleTierError real, confirmado, Google redirige a Antigravity),
   *  asi que este literal renombrado de 'gemini-cli' -> 'gemini-api' YA NO
   *  cubre ningun subproceso CLI -- solo el camino HTTP directo
   *  (authMode:'api-key'), coincidiendo a proposito con ApiAgentKind
   *  'gemini-api' (api-agent-runtime.ts), mismo criterio que ya seguian
   *  'foundry'/'anthropic-api'/'openai-chat' (comparten literal entre los
   *  dos tipos cuando el RuntimeKind se resuelve 100% por ApiAgentRuntime).
   *  Ver isApiCapableModel() en shared/model-capabilities.ts -- el
   *  disambiguador real es provider.authMode, no este string. */
  | 'gemini-api'
  /** Antigravity CLI (agy) -- confirmado real (verify_antigravity_cli.md,
   *  Tarea 2) que NO lee AGENTS.md nativo, mismo comportamiento que
   *  claude-cli -- ver RuntimeContextEnvelope.agentsMd mas abajo. */
  | 'antigravity-cli'
  /** Fase 15: runtime HTTP directo para type:'openrouter' — Chat
   *  Completions estilo OpenAI, distinto de los otros 3 runtimes HTTP
   *  (Responses API de Foundry, Messages API de Anthropic, API nativa de
   *  Gemini). 'openai-chat', no 'openai-api': ese nombre se descarto a
   *  proposito por ser demasiado parecido a 'codex-api' (runtime:'codex-api'
   *  es CLI/JSON-RPC via codex-client.ts, mecanismo totalmente distinto —
   *  riesgo real de confundirlos). Ver ApiAgentKind en api-agent-runtime.ts. */
  | 'openai-chat'
  /** EXPERIMENTAL: DeepSeek via su PWA (ver ProviderType 'deepseek-pwa'). Chat puro, sin tools. */
  | 'deepseek-pwa'

export type SandboxMode =
  | 'read-only'
  | 'workspace-write'
  | 'danger-full-access'

export type ConversationRole = 'user' | 'assistant' | 'system'

export interface ConversationMessage {
  role: ConversationRole
  text: string
}

export interface StoredChatSession {
  id: string
  title: string
  workspacePath?: string
  workspaceName?: string
  createdAt: string
  updatedAt: string
  providerId?: string
  modelId?: string
  runtime?: string
  /** Feature "arbol de sub-chats": id del chat de origen si este chat nacio
   *  de "Agregar panel" sobre otro. undefined = raiz (chat normal, o padre
   *  borrado -- ver comentario en chat-store.ts db()). */
  parentChatId?: string
}

export interface ChatAttachment {
  id: string
  name: string
  path: string
  mimeType: string
  size: number
  kind: 'image' | 'text' | 'file'
  preview?: string
  text?: string
  /** Feature "generacion de imagenes": presente y en 'generated' SOLO si
   *  este adjunto salio de la tool generate_image (image-generation.ts),
   *  no de un archivo/portapapeles que el usuario subio a mano. undefined
   *  = subido por el usuario (default, compatibilidad hacia atras con
   *  todo adjunto ya persistido). Puramente informativo/visual
   *  (AttachmentCard, App.tsx) -- mismo espiritu que CrossWindowMeta.direction
   *  mas abajo, ningun otro codigo depende de este valor. */
  origin?: 'generated'
}

/** Mensajeria entre ventanas, Paso 3, Tarea 4: distincion visual de un
 *  mensaje que llego via la tool send_to_window (cross-window-messaging.ts),
 *  no de un turno normal de ESTA ventana. `direction` distingue el caso
 *  concreto que esta fase produce ('received', el resultado que vuelve a
 *  la ventana de origen -- ver deliverResultToOriginWindow()) de un
 *  'sent' reservado para uso futuro (no se genera en ningun punto de esta
 *  fase; documentado, no un descuido). `windowLabel` es el TITULO del chat
 *  destino que respondio (el mismo string que el usuario/modelo paso como
 *  "destino" a la tool), para que el mensaje diga de donde vino sin tener
 *  que resolver ids. `providerType` (opcional, no el ProviderProfile
 *  completo -- ese proveedor puede ya no existir para cuando esto se
 *  renderiza) alcanza para pintar el color de marca real (PROVIDER_BRAND,
 *  App.tsx) sin persistir mas de lo necesario; caveat documentado: no
 *  distingue el caso especial DeepSeek (mismo type:'anthropic' que Claude,
 *  se distingue por endpoint, no disponible aca) -- un mensaje cross-window
 *  de una conexion DeepSeek se pinta con el color de Anthropic. */
export interface CrossWindowMeta {
  direction: 'sent' | 'received'
  windowLabel: string
  providerType?: ProviderType
  /** Q2: chat del taller que respondio una delegacion de Q (la tarjeta en el chat de Q ofrece "Ver en el panel"). */
  chatId?: string
  /** E5.3: el mensaje lo mando un telefono emparejado (con control); `windowLabel` es el nombre del telefono. */
  source?: 'phone'
}

export interface StoredChatMessage {
  id: string
  chatId: string
  role: ConversationRole
  text: string
  createdAt: string
  providerId?: string
  modelId?: string
  runtime?: string
  attachments?: ChatAttachment[]
  /** Resumen de pasos de tool-calling que produjeron este mensaje (solo
   *  asistente). Se muestra colapsado junto al mensaje una vez persistido. */
  toolSteps?: string[]
  /** Mensajeria entre ventanas, Paso 3: presente solo si este mensaje llego
   *  via send_to_window -- ver CrossWindowMeta arriba. */
  crossWindow?: CrossWindowMeta
}

export interface ChatDatabaseSnapshot {
  sessions: StoredChatSession[]
  messages: Record<string, StoredChatMessage[]>
}

/** Un tema de memoria estructurada (Fase 6, agrupado por tema desde Fase
 *  11): sus propias decisiones tecnicas/de producto ya tomadas,
 *  restricciones o reglas a seguir respetando, y tareas pendientes —
 *  listas textuales, no resumidas, fusionadas por el modelo de
 *  compactacion en cada pasada. Ver chat-store.ts (StructuredMemory =
 *  Record<nombreDeTema, MemoryTopic>) y compaction-engine.ts. */
export interface MemoryTopic {
  decisions: string[]
  constraints: string[]
  nextSteps: string[]
}

/**
 * Tool "todo_write" (docs/_arch/verify_todo_write_design.md): un item de la
 * lista de tareas del propio modelo -- patron externo convergente (Claude
 * Code/Qwen Code/GitLab Duo, confirmado real): reemplazo TOTAL de la lista
 * en cada llamada, nunca un parche incremental. `id` opcional -- el modelo
 * puede mandarlo para correlacionar la MISMA tarea entre llamadas
 * sucesivas, pero no es una clave real de ningun lado (no hay ningun
 * lookup por id en el codigo, ver chat-store.ts). Ver TodoList mas abajo.
 */
export interface TodoItem {
  id?: string
  content: string
  status: 'pending' | 'in_progress' | 'completed'
  priority?: 'high' | 'medium' | 'low'
}

export type TodoList = TodoItem[]

/** Espacio cubico, K3: lo que muestran arriba (tareas y evidencia) y abajo (memoria y sistema) del cubo para un chat.
 *  Lo arma main (chat-overview.ts) leyendo lo que ya existe. Solo lectura, y nunca secretos (ni API key ni endpoint). */
export interface ChatOverview {
  chatId: string
  /** Ultima lista de `todo_write` ([] = el modelo nunca la armo en este chat). */
  todos: TodoList
  /** Resumen y temas de la compactacion (null = todavia no se compacto este chat). */
  memory: { summary: string; topics: Record<string, MemoryTopic> } | null
  /** Conexion y permisos de la sesion del chat. Sin sesion (`hasSession` false), todo apagado y sin datos. */
  system: {
    hasSession: boolean
    connected: boolean
    runtime: string | null
    providerName: string | null
    modelName: string | null
    authMode: AuthMode | null
    workspace: string | null
    sandbox: SandboxMode | null
    planMode: { active: boolean; enforced: boolean }
    toolTrust: boolean
    computerUse: boolean
    browserControl: boolean
    turnInFlight: boolean
  }
}

export interface RuntimeContextEnvelope {
  workspace: string
  providerName: string
  modelName: string
  compactSummary?: string
  /** Extraccion estructurada acumulativa de la compactacion (Fase 6),
   *  agrupada por nombre de tema desde Fase 11 — clave = nombre del tema,
   *  valor = sus listas. undefined = todavia no se compacto nada para
   *  este chat. */
  topics?: Record<string, MemoryTopic>
  /** Contenido crudo de AGENTS.md del workspace (Fase 7, agents-md.ts) —
   *  solo poblado para runtimes que NO lo leen nativamente (confirmado
   *  empiricamente: codex-subscription/codex-api SI lo leen nativo, no se
   *  inyecta ahi para no duplicar; claude-cli/antigravity-cli NO lo leen,
   *  se les sigue inyectando explicito; el resto de los runtimes tampoco).
   *  undefined = no aplica o no existe el archivo. */
  agentsMd?: string
  /** Tool "todo_write": ultima lista persistida para este chat (chat_sessions.todos,
   *  chat-store.ts) -- reemplazo total, mismo criterio que `topics`.
   *  undefined/[] = el modelo nunca llamo todo_write en este chat, no se
   *  renderiza nada (ver context-envelope.ts). */
  todos?: TodoList
  /** Presets simples (docs/_arch/verify_simple_presets_design.md): texto de
   *  persona/instruccion fijado UNA vez al crear el chat (chat_sessions.persona_text,
   *  nunca actualizado despues) -- distinto de compactSummary/topics/todos
   *  (estado DINAMICO, releido cada turno): esto es identidad estatica del
   *  chat, mismo criterio de "cacheado, pero igual re-renderizado cada
   *  turno" que agentsMd. undefined = chat sin preset aplicado, sin cambio
   *  de comportamiento. */
  personaText?: string
  /** Q1: encabezado del bloque de personaText. Ausente = el de los presets; el chat de Q usa el suyo (no es un preset). */
  personaLabel?: string
  /** Sistema de skills (docs/_arch/verify_skills_design.md): catalogo
   *  NIVEL 1 (solo nombre+descripcion, nunca el cuerpo completo -- eso es
   *  nivel 2, via la tool load_skill) -- mismo criterio de "2 puntos de
   *  render" que todos/personaText/modo plan. undefined/[] = ninguna
   *  skill real configurada (ni global ni de workspace), sin bloque nuevo. */
  skills?: SkillCatalogEntry[]
  /** "Modo plan" (docs/_arch/verify_plan_mode_design.md): true = la sesion
   *  esta en modo plan ahora mismo -- se inyecta un bloque de guia pidiendo
   *  explorar/disenar antes de ejecutar (formatContextEnvelope()/
   *  memoryBlockText(), mismo criterio de "2 puntos de render" ya
   *  confirmado con la tool todo_write). undefined/false = sin bloque,
   *  sin cambio de comportamiento. */
  planModeActive?: boolean
  /** Solo relevante si planModeActive -- true = la variante REFORZADA esta
   *  activa (sandbox real forzado a read-only mientras dura el plan), para
   *  que el texto de guia pueda ser honesto sobre si escribir archivos
   *  ahora mismo esta tecnicamente bloqueado o no. */
  planModeEnforced?: boolean
  history: ConversationMessage[]
  current: ConversationMessage
  attachments?: ChatAttachment[]
}

/** E1.3 (docs/_arch/evolucion/CONTRACT_E1_EJECUCION_CONFIABLE.md §3.2): ciclo operativo de una ejecucion (un turno).
 *  Describe si termino de correr, NO si cumplio un objetivo (eso es la evidencia de la etapa 2). Hoy main usa
 *  'ejecutando', 'terminado', 'cancelado' y 'fallido'; 'interrumpido' lo asigna la recuperacion al arrancar (E1.6);
 *  'en_cola' y 'esperando_aprobacion' quedan para el despacho con dependencias (etapa 3). */
export type RunLifecycle =
  | 'en_cola' | 'ejecutando' | 'esperando_aprobacion'
  | 'terminado' | 'fallido' | 'cancelado' | 'interrumpido'

/** E1.3: identidad del motor de una ejecucion, tomada de la SESION al empezar el turno (no del panel al guardar). */
export interface EngineIdentity {
  providerId: string
  providerType: ProviderType
  modelId: string
  modelString: string
  runtime: string
  sandbox: SandboxMode
  effort?: string
  planMode: { active: boolean; enforced: boolean }
  /** E4.3: API key o suscripcion (solo una conexion por API key recibe precio de la tabla). */
  authMode?: AuthMode
}

/** E1.5 (docs/_arch/evolucion/CONTRACT_E1_EJECUCION_CONFIABLE.md §3.3): lo que recibe un panel al empezar a mostrar
 *  un chat. Reemplaza a la lista de eventos acumulados que antes se reproducian: el texto sale de la base (lo guarda
 *  main) y el estado vivo, de esta foto. `seq` = ultimo evento ya reflejado; la interfaz ignora los de numero <= seq. */
export interface ChatAttachSnapshot {
  activeRuntime: string | null
  toolTrustSession: boolean
  seq: number
  messages: StoredChatMessage[]
  /** Turno en curso: `outputMessageId` = mensaje del asistente que ya tiene texto guardado (null si todavia no hay);
   *  `activeTool` = herramienta corriendo ahora ("Ejecutando: ..."), null si ninguna (la interfaz pausa su vigilancia). */
  turn: {
    runId: string | null
    startedAt: number | null
    steps: string[]
    outputMessageId: string | null
    activeTool: string | null
  } | null
  pendingApprovals: ToolApprovalRequest[]
  pendingServerRequest: { requestId: string | number; method: string; params: Record<string, unknown> } | null
  planMode: { active: boolean; enforced: boolean }
}

/** E1.3: una ejecucion guardada (tabla task_runs). */
export interface StoredRun {
  id: string
  chatId: string
  engine: EngineIdentity
  lifecycle: RunLifecycle
  startedAt: string
  endedAt?: string
  /** E2.2: tarea a la que pertenece (ausente = turno sin tarea). */
  taskId?: string
  /** E2.3: consumo con procedencia (ausente = ejecucion anterior a E2.3, nunca medida). */
  usage?: UsageRecord
  /** E2.5: fotos del workspace al empezar y al terminar (solo ejecuciones de una tarea). */
  workspaceBefore?: WorkspaceSnapshot
  workspaceAfter?: WorkspaceSnapshot
  /** E4.2: por que no termino bien (fallida o cancelada), clasificado. Ausente = termino bien, o anterior a E4.2. */
  error?: RunError
}

/** E4.1 (docs/_arch/evolucion/CONTRACT_E4_EFICIENCIA_MEDIBLE.md §3.1): consumo del modelo barato que uso una
 *  ejecucion (la herramienta explore durante el turno; la compactacion que el turno disparo al terminar). Va aparte
 *  del consumo del modelo principal (`usage`): son conexiones y precios distintos. */
export interface AuxiliaryUsage {
  /** VZ2 suma `voice-summary`: el resumen hablado de una respuesta larga (voice-summary.ts). */
  purpose: 'explore' | 'compaction' | 'voice-summary'
  providerId: string
  modelId: string
  runtime: string
  /** Respuestas del modelo recibidas (una exploracion puede hacer varias vueltas). */
  responses: number
  /** Medido por Amatista. */
  durationMs: number
  /** La llamada fallo (lo consumido hasta ahi igual cuenta). */
  failed?: boolean
  usage: UsageRecord
}

/** E4.2 (docs/_arch/evolucion/CONTRACT_E4_EFICIENCIA_MEDIBLE.md §3.3): tipos de error y de limite de un turno. */
export type RunErrorKind =
  | 'rate_limit' | 'context_length' | 'max_turns' | 'max_tool_loop'
  | 'timeout' | 'cancelled' | 'auth' | 'http' | 'network' | 'unknown'

export interface RunError {
  kind: RunErrorKind
  /** Proveedor (tipo de la conexion) o runtime que corrio el turno. */
  provider: string
  httpStatus?: number
  /** El mensaje, recortado y sin secretos reconocibles. */
  excerpt: string
}

// E2.5 (docs/_arch/evolucion/CONTRACT_E2_TAREAS_CON_EVIDENCIA.md §4.3): foto del workspace y lo que cambio una
// ejecucion (lo mide Amatista, no el modelo). Ver src/main/workspace-snapshot.ts.
export interface SnapshotEntry {
  path: string
  /** Las dos letras de git status (XY), p. ej. ' M', '??', 'D '. */
  status: string
  /** Huella del contenido; null = el archivo no existe (borrado). */
  hash: string | null
}

export interface WorkspaceSnapshot {
  kind: 'git' | 'not-git' | 'error'
  takenAt: string
  /** HEAD del repo; null = repo sin commits todavia. */
  head?: string | null
  entries?: SnapshotEntry[]
  truncated?: boolean
  error?: string
}

export interface WorkspaceChange {
  /** false = no se pudo medir (no es Git, o una foto fallo): la evidencia queda parcial. */
  measured: boolean
  changed: boolean
  /** Archivos que cambio la ejecucion (relativos a la raiz del repo, ordenados). */
  paths: string[]
  pathsTruncated?: boolean
  headMoved: boolean
  /** Archivos de los commits nuevos (si HEAD se movio). */
  commitPaths?: string[]
  /** La medicion no es completa (foto recortada, o no se pudo medir). */
  partial: boolean
  /** Otra ejecucion trabajo en el mismo workspace al mismo tiempo: la atribucion no es segura. */
  ambiguous: boolean
}

/** E2.3 (contrato E2 §6; detalle en el contrato E4 §3.1): consumo de una ejecucion con su procedencia. Lo que el
 *  runtime no informa queda undefined con `...Source: 'unknown'` -- NUNCA 0. `reasoningTokens` y `totalTokens` se
 *  suman a lo que pedia el contrato E4 (Codex, Antigravity y Claude informan razonamiento; DeepSeek, solo un total). */
export interface UsageRecord {
  inputTokens?: number
  outputTokens?: number
  cachedTokens?: number
  /** E4.3: tokens escritos al cache (Anthropic los cobra aparte). */
  cacheWriteTokens?: number
  /** Parte de outputTokens que fue razonamiento, si el runtime lo separa. */
  reasoningTokens?: number
  totalTokens?: number
  /** Tiempo que informa el proveedor o el CLI (no el que mide Amatista: ese es started_at/ended_at). */
  providerDurationMs?: number
  costUsd?: number
  costSource: 'observed' | 'provider-estimate' | 'price-table' | 'unknown'
  tokenSource: 'reported' | 'unknown'
  /** De donde salio cada dato, p. ej. 'claude-cli:result.usage'. */
  sources: string[]
}

// ---------------------------------------------------------------------------------------------------------------
// E2.1 (docs/_arch/evolucion/CONTRACT_E2_TAREAS_CON_EVIDENCIA.md §3.1): tareas con evidencia. Una tarea dice que se
// pidio, con que restricciones y con que criterios se acepta; sus ejecuciones (task_runs) la intentan; sus
// comprobaciones (task_checks) las corre Amatista. "Termino de correr" (RunLifecycle) y "cumplio el objetivo"
// (EvidenceState) son cosas distintas y nunca se infieren una de otra.

export type TaskId = `task_${string}`

/** Como se comprueba un criterio. Las corre Amatista, no el modelo (contrato E2 §4.4). */
export type CheckProcedure =
  | { kind: 'command'; command: string; cwd: 'workspace'; timeoutMs: number; expectExitCode: number }
  | { kind: 'diagnostics'; paths: string[]; maxErrors: number }
  | { kind: 'manual'; instructions: string }

/** Sin `check`, el criterio solo se acepta por revision humana. */
export interface AcceptanceCriterion {
  id: string
  text: string
  check?: CheckProcedure
  required: boolean
}

export type EvidenceKind = 'diff' | 'checks' | 'human-review'

/** El pedido. El presupuesto (`budget`) llega con la etapa 4. */
export interface TaskContract {
  objective: string
  constraints: string[]
  authorizedResources: { workspaces: string[]; tools?: string[]; network?: boolean }
  acceptance: AcceptanceCriterion[]
  evidenceRequired: EvidenceKind[]
}

export type CheckStatus = 'passed' | 'failed' | 'skipped' | 'inconclusive'

/** Evidencia y aceptacion (contrato E2 §4.1). `aceptado` solo lo escribe la aceptacion humana explicita. */
export type EvidenceState = 'propuesto' | 'implementado' | 'pendiente_de_comprobar' | 'comprobado' | 'aceptado'

export interface StoredTask {
  id: TaskId
  originChatId?: string
  /** E2.2: chat donde la tarea esta activa ahora (sus turnos se unen a ella). Una tarea, un chat como mucho. */
  activeChatId?: string
  title: string
  contract: TaskContract
  evidenceState: EvidenceState
  createdAt: string
  updatedAt: string
  acceptedAt?: string
  /** E2.7: quien acepto (la PC hoy; el telefono en la etapa 5). */
  acceptedSource?: 'pc' | 'phone'
  deletedAt?: string
}

/** E2.1: por que un criterio obligatorio con comprobacion todavia no esta cumplido. */
export type GapReason = 'sin_resultado' | 'fallo' | 'inconcluso' | 'omitido' | 'sin_acceso'

/** Un criterio obligatorio con comprobacion que todavia no esta cumplido sobre la version actual del trabajo. */
export interface CriterionGap {
  criterionId: string
  reason: GapReason
}

/** E2.1: estado de evidencia derivado de los hechos de la tarea (task-store.ts, deriveEvidence). */
export interface TaskEvidence {
  state: EvidenceState
  /** Lo que falta para `comprobado` (criterios obligatorios con comprobacion). */
  gaps: CriterionGap[]
  /** Comprobaciones anteriores al ultimo cambio: quedaron obsoletas (siguen en el historial). */
  obsoleteChecks: number
  /** Hubo una aceptacion, pero el trabajo cambio despues: ya no vale (queda en el historial). */
  acceptanceStale: boolean
}

/** E2.7: una ejecucion de la tarea, resumida para auditarla sin leer el chat. */
export interface TaskRunSummary {
  id: string
  chatId: string
  lifecycle: RunLifecycle
  startedAt: string
  endedAt?: string
  engine: Pick<EngineIdentity, 'providerId' | 'modelId' | 'modelString' | 'runtime' | 'sandbox'>
  usage?: UsageRecord
  toolCalls: number
  failedToolCalls: number
  /** Archivos que cambio (tools y medicion del workspace), sin repetir. */
  changedPaths: string[]
  workspaceChange?: WorkspaceChange
  errors: string[]
  /** E4.2: el error clasificado de la ejecucion, si no termino bien. */
  error?: RunError
  /** E4.1: consumo del modelo barato (explore, compactacion), aparte del principal. */
  auxiliaryUsage: AuxiliaryUsage[]
  approvals: { aprobadas: number; rechazadas: number; canceladas: number; porConfianza: number }
  /** Notas humanas (p. ej. el plan aprobado). */
  notes: Array<{ kind: string; text: string }>
}

/** E2.7: respuesta de los canales de tareas: el valor, o el error para mostrar. */
export type TaskResult<T> = { ok: true; value: T } | { ok: false; error: string }

/** E2.7: todo lo que hace falta para auditar una tarea (contrato E2 §5, getTaskEvidence). */
export interface TaskDetail {
  task: StoredTask
  evidence: TaskEvidence
  lastChangeAt: string | null
  runs: TaskRunSummary[]
  checks: StoredTaskCheck[]
  /** Comprobaciones anteriores al ultimo cambio (la misma regla que deriveEvidence): quedan a la vista, sin valer. */
  obsoleteCheckIds: string[]
}

export interface StoredTaskCheck {
  id: string
  taskId: TaskId
  runId?: string
  criterionId: string
  procedure: CheckProcedure
  status: CheckStatus
  exitCode?: number
  outputExcerpt?: string
  startedAt: string
  endedAt?: string
}

/** E5.0 (docs/_arch/evolucion/CONTRACT_E5_ASISTENTE_REMOTO.md §3.4): tipo de una aprobacion pendiente, guardado en
 *  main junto a la aprobacion. 'session' = aprobacion blanda de una tool (admite "confiar en la sesion");
 *  'recipe-run' = aprobacion unica de una corrida de receta; 'hard' = guardia monotona (Familia A/B, navegador,
 *  crear recetas). Solo 'session' puede activar la confianza de sesion, y lo hace cumplir main.
 *  E3.2: 'plan' = la aprobacion de un plan de parallel_ask (sin "confiar": cada reparto se aprueba; el telefono puede
 *  aprobarlo tal como se muestra). */
export type ToolApprovalKind = 'session' | 'recipe-run' | 'hard' | 'plan'

/** E3.2 (docs/_arch/evolucion/CONTRACT_E3_PARALELISMO_AISLADO.md §3.1): rol de un nodo del plan. 'analisis' y
 *  'revision' corren en solo lectura; 'implementacion' escribe pidiendo cada aprobacion. 'integracion' llega con E3.5. */
export type PlanNodeRole = 'analisis' | 'implementacion' | 'revision'
export interface PlanTarget { providerId: string; modelId: string }
/** E3.2: un modelo que puede correr un nodo en segundo plano (lo que ofrece el selector del dialogo). */
export interface PlanModelOption extends PlanTarget { label: string }
/** E3.2: un nodo del plan como lo ve el humano al aprobarlo. */
export interface PlanNodeView {
  id: string
  /** 1..N: "Sub-tarea N". */
  index: number
  title: string
  instructions: string
  dependsOn: string[]
  role: PlanNodeRole
  sandbox: SandboxMode
  target: PlanTarget
}
/** E3.2: lo que acompana a la aprobacion de un plan (kind 'plan'). El humano elige el modelo de cada nodo entre
 *  `modelOptions`; lo elegido viaja de vuelta como `planTargets` en la respuesta y queda dentro del hash aprobado. */
export interface PlanApprovalView {
  planId: string
  nodes: PlanNodeView[]
  modelOptions: PlanModelOption[]
}

/** E5.5 (docs/_arch/evolucion/CONTRACT_E5_ASISTENTE_REMOTO.md §3.4): que puede hacer el telefono con una aprobacion
 *  pendiente. 'approve' = aprobarla o rechazarla; 'reject-only' = solo rechazarla (aprobar exige estar en la PC).
 *  Lo decide el punto donde se pide la aprobacion (lista blanca); si no dice nada, 'reject-only'. */
export type RemoteApprovalPolicy = 'approve' | 'reject-only'
export interface ApprovalRequestOptions { remote?: 'approve' }

/** E2.4 (docs/_arch/evolucion/CONTRACT_E2_TAREAS_CON_EVIDENCIA.md §4.2): decisiones humanas registradas. Ademas de los
 *  tipos de E5.0, los pedidos de Codex (`serverRequest`: comandos, cambios, permisos). */
export type RecordedApprovalKind = ToolApprovalKind | 'codex-server-request'
/** `otra`: una respuesta de Codex que no se reconoce (se guarda tal cual en `rawDecision`). */
export type ApprovalDecision = 'aprobada' | 'rechazada' | 'cancelada' | 'otra'
/** Quien decidio: el humano en la PC o en el telefono (etapa 5); `confianza` = aprobada sola por la confianza de
 *  sesion que el humano activo antes; `sistema` = anulada porque el turno termino o se desconecto (nadie decidio). */
export type ApprovalOrigin = 'pc' | 'phone' | 'confianza' | 'sistema'

export interface ToolApprovalRequest {
  id: string
  title: string
  detail: string
  /** E5.0: tipo de la aprobacion (ver ToolApprovalKind). Informativo para la UI; la regla la aplica main. */
  kind?: ToolApprovalKind
  /**
   * Tools de sistema Windows (docs/_arch/verify_windows_control_design.md):
   * `false` SOLO para las 3 guardias monotonas (close_app/lock_screen/
   * power, via requestHardToolApproval() en runtime-state.ts) -- el
   * renderer oculta el checkbox de "confiar" cuando esto es `false`, para
   * que aprobar UNA de estas 3 nunca pueda dejar las FUTURAS saltandose el
   * dialogo (ver App.tsx, visibleToolApproval.allowTrust). `true` para
   * todo el resto de aprobaciones existentes -- cero cambio de
   * comportamiento previo.
   */
  allowTrust: boolean
  /** E3.1: presente = es de una sub-tarea de parallel_ask en segundo plano, mostrada en el panel de ORIGEN. */
  subtask?: { chatId: string; index: number; label: string }
  /** E3.2: presente = es la aprobacion de un plan de parallel_ask (kind 'plan'), con el selector de modelo por nodo. */
  plan?: PlanApprovalView
}

export interface CliStatus {
  installed: boolean
  version?: string
  authenticated?: boolean
  detail?: string
}

export interface ModelProfile {
  id: string
  providerId: string
  displayName: string
  model: string
  runtime: RuntimeKind
  enabled: boolean
  capabilities: {
    tools: boolean
    reasoning: boolean
    vision: boolean
    web: boolean
  }
  reasoningLevels?: Array<'low' | 'medium' | 'high'>
  /** Techo de tokens de SALIDA por llamada (max_tokens / max_output_tokens /
   *  maxOutputTokens segun el proveedor). Sin setear (default, la mayoria de
   *  los modelos hoy), cada runtime API usa el techo documentado mas
   *  generoso del proveedor en vez de un numero chico "seguro" — ver
   *  resolveMaxOutputTokens() en api-agent-runtime.ts. Configurable para
   *  deployments cuyo techo real sea menor al default generoso (rechazan la
   *  llamada si se les pide mas de lo que soportan). */
  maxOutputTokens?: number
}

export interface ProviderProfile {
  id: string
  name: string
  type: ProviderType
  authMode: AuthMode
  endpoint?: string
  apiKey?: string
  /** E1.8 (docs/_arch/evolucion/CONTRACT_E1_EJECUCION_CONFIABLE.md §3.8): hay una API key guardada que no se pudo
   *  descifrar (la clave de cifrado de este perfil cambio). Main la conserva sin tocar; la interfaz avisa que hay que
   *  volver a cargarla. Lo calcula main al cargar: nunca se guarda en disco. */
  apiKeyUnreadable?: boolean
  enabled: boolean
  models: ModelProfile[]
  /** Fix de seguridad/UX: false = este proveedor NO puede usar
   *  authMode:'subscription' (estructuralmente no tiene una sesion CLI
   *  detras — ej. DeepSeek, o Claude con endpoint custom/Azure), el
   *  selector de Autenticacion en App.tsx no debe ofrecer esa opcion.
   *  undefined = permitido (default, compatibilidad hacia atras con
   *  conexiones "Claude Pro"/"Gemini Advanced" ya guardadas en
   *  settings.json de antes de este campo). Nunca true explicito — la
   *  ausencia YA significa permitido. */
  allowSubscription?: boolean
}

export interface ProjectRoot {
  id: string
  name: string
  path: string
}

export interface ProjectEntry {
  id: string
  name: string
  path: string
  rootId: string
}

export interface AppSettings {
  providers: ProviderProfile[]
  projectRoots: ProjectRoot[]
  activeProviderId?: string
  activeModelId?: string
  activeProjectPath?: string
  /** Modelo dedicado para compactar memoria en segundo plano (Fase 3, ver
   *  docs/_arch/CONTRACT.md → "Contrato de memoria/contexto" v2). Si
   *  cualquiera de los dos falta, o el modelo no es apto para llamada de
   *  una sola vuelta (ver isApiCapableModel en shared/model-capabilities.ts),
   *  la compactacion cae al modelo activo del turno en curso. */
  compactionProviderId?: string
  compactionModelId?: string
  /** Fase 14: segundos sin NINGUNA señal de actividad (ni texto ni
   *  tool-call) antes de que el watchdog de turno de App.tsx corte el
   *  turno solo — antes fijo en código (TURN_WATCHDOG_MS = 90000).
   *  undefined, 0, negativo o no numérico = usar el default (90s), tanto
   *  al guardar en la UI como al leer en App.tsx — nunca debe quedar en
   *  un estado que dispare casi instantáneo. */
  turnWatchdogSeconds?: number
  /** Investigacion real durante una prueba en vivo del usuario: MAX_TOOL_LOOP
   *  (api-agent-runtime.ts) era un const de modulo fijo en 60, sin ningun
   *  campo real en Settings -- solo configurable via la env var
   *  AMATISTA_MAX_TOOL_LOOP, disenada para el harness del benchmark, nunca
   *  expuesta a un usuario con la app instalada. Mismo patron exacto que
   *  turnWatchdogSeconds arriba (mismo guard de validez, mismo criterio
   *  "undefined/0/negativo/no numerico = usar el default"). El default (60,
   *  o AMATISTA_MAX_TOOL_LOOP si esta seteada) sigue intacto cuando este
   *  campo no esta seteado -- ApiAgentRuntime lee
   *  this.config.maxToolLoop ?? MAX_TOOL_LOOP en cada turno, nunca cachea
   *  el valor de settings en un const de modulo (evita el mismo bug ya
   *  corregido para TURN_WATCHDOG_MS congelado). */
  maxToolLoop?: number
  /** Limite de rondas de tool-use que Claude Code CLI puede gastar por turno
   *  de Amatista (`--max-turns N` en cli-agent-runtime.ts) -- antes fijo en
   *  20, hardcodeado en 2 sitios (sendClaude/sendClaudeWithImages). Nombre
   *  DELIBERADAMENTE distinto de maxToolLoop: son mecanismos distintos (el
   *  loop de tools de los runtimes API lo controla Amatista; este lo cuenta
   *  el binario `claude` por su cuenta y aborta con exit 1 +
   *  `error_max_turns`), aunque conceptualmente parecidos. Mismo criterio de
   *  validez que maxToolLoop (entero positivo real; NO hay "sin limite":
   *  riesgo de bucles largos y de consumo de suscripcion). undefined/0/
   *  negativo/fraccionario/no numerico = usar el default (60). NO aplica a
   *  Antigravity: `agy` no tiene ningun flag equivalente (solo
   *  `--print-timeout`, un limite de tiempo, no de turnos). */
  maxTurnsCli?: number
  /** Feature "generacion de imagenes": mismo patron exacto que
   *  compactionProviderId/compactionModelId de arriba -- logica PARALELA,
   *  no compartida (resolveConfiguredImageGenerationModel(), nuevo en
   *  image-generation.ts, nunca reusa resolveConfiguredCompactionModel()).
   *  Si cualquiera de los dos falta, o el modelo elegido ya no es valido,
   *  generate_image devuelve un error claro -- salvo que NINGUNO de los 2
   *  este seteado (el usuario nunca eligio nada explicito), en cuyo caso
   *  se sugiere un modelo implicito si alguno matchea isLikelyImageModel()
   *  (shared/model-capabilities.ts) entre los habilitados. Cualquier
   *  eleccion explicita del usuario gana siempre sobre esa sugerencia. */
  imageGenerationProviderId?: string
  imageGenerationModelId?: string
  /** Feature "busqueda web" (web_search/web_fetch via Tavily,
   *  docs/_arch/verify_web_search_design.md): NO es un provider de modelo
   *  -- Tavily no tiene ningun LLM, no encaja en `providers[]`. Seccion
   *  nueva y separada a proposito, mismo mecanismo real de cifrado
   *  (encryptSecret/decryptSecret, settings-store.ts) que ya usa
   *  provider.apiKey, aplicado a un campo que no es de un provider.
   *  undefined/vacio = las 2 tools ni aparecen en el catalogo (gating real,
   *  ver ApiAgentRuntime.toolCatalog()) -- nunca se le ofrece al modelo una
   *  tool que de todos modos fallaria sin credencial. */
  integrations?: {
    tavily?: {
      apiKey?: string
      /** E1.8: igual que ProviderProfile.apiKeyUnreadable. */
      apiKeyUnreadable?: boolean
    }
    /** Voz, VZ1: lectura de respuestas con voces de ElevenLabs. Mismo cifrado que Tavily. */
    elevenlabs?: {
      apiKey?: string
      apiKeyUnreadable?: boolean
    }
  }
  /** Voz, VZ1: preferencias de dictado y lectura (no son secretos; la key de ElevenLabs va en `integrations`). */
  voice?: VoiceSettings
  /** Q1: con que conexion y modelo piensa Q (el asistente personal). Ausente = Q sin modelo (pide elegir uno). */
  qProviderId?: string
  qModelId?: string
  /** Banco de pruebas L5: con que conexion y modelo piensa el analista del laboratorio. Ausente = pide elegir uno. */
  labProviderId?: string
  labModelId?: string
  /** Presets simples (docs/_arch/verify_simple_presets_design.md): sin
   *  credenciales, sin composicion dinamica de plugins ni filtrado de
   *  tools -- solo nombre + texto de persona/instruccion + provider/modelo
   *  preferido opcional, aplicados UNA vez al crear un chat nuevo (nunca se
   *  re-aplican despues). Mismo criterio de array plano que providers[]/
   *  projectRoots[], sin ningun campo a cifrar (no toca settings-store.ts
   *  mas alla de pasar el campo tal cual). */
  presets?: Preset[]
  /**
   * Familia A (computer use, docs/_arch/verify_computer_use_security_model.md,
   * Tarea 1): true DESPUES de que el usuario confirmo explicitamente la
   * advertencia dura de Configuracion al menos una vez -- SOLO controla si
   * el toggle de Capa 1 (activacion por sesion, `computerUseActive` en
   * runtime-state.ts) aparece en el composer. NUNCA implica que el
   * control este activo ahora mismo -- eso es estado de sesion efimero,
   * nunca persistido (mismo criterio que toolTrustSession/sandbox), reseteado
   * a apagado en cada conexion nueva sin excepcion.
   */
  computerUseAcknowledged?: boolean
  /**
   * Navegador embebido (docs/_arch/verify_embedded_browser_design.md,
   * Tarea 3): mismo criterio ESTRUCTURAL que computerUseAcknowledged de
   * arriba (true = ya se mostro el aviso al menos una vez, solo controla
   * si el toggle aparece), pero el aviso en si es LIVIANO -- riesgo real
   * menor (vista aislada por el sandbox de Chromium, sin acceso a
   * archivos/otras apps, ver comparacion de riesgo real en el diseño), no
   * la advertencia dura de computer use.
   */
  browserControlAcknowledged?: boolean
  /**
   * EXPERIMENTAL DeepSeek PWA (docs/_experiments/deepseek-pwa/CONTRACT.md): true DESPUES de que el usuario acepto
   * explicitamente la advertencia de riesgo de ToS (uso no oficial de la sesion web, seccion 3.5(3), posible
   * restriccion/suspension de la cuenta). Guard DOBLE: sin esto la UI no ofrece crear la conexion Y main
   * (connectSessionForWindow) rechaza conectar aunque la conexion exista por otra via.
   * Desde 2026-12-08 (decision del usuario) settings-store lo carga y lo guarda siempre en true: aceptado por defecto.
   */
  deepseekPwaAcknowledged?: boolean
  /** Espacio cubico (K1): como se muestran los paneles. Ausente = grilla (la vista de siempre). */
  layoutMode?: 'grid' | 'cube'
}

/** Un preset simple -- ver AppSettings.presets. `providerId`/`modelId`
 *  opcionales: un preset puede ser solo persona, sin preferencia de
 *  modelo (el chat nuevo cae al fallback global de siempre). */
export interface Preset {
  id: string
  name: string
  personaText: string
  providerId?: string
  modelId?: string
}

/** Sistema de skills (docs/_arch/verify_skills_design.md): entrada del
 *  catalogo NIVEL 1 -- solo lo minimo para que el modelo decida si le
 *  conviene pedir el cuerpo completo via load_skill(name). El cuerpo en si
 *  (nivel 2) vive solo en skill-manager.ts (main), nunca en este tipo
 *  compartido -- el renderer no necesita verlo. */
export interface SkillCatalogEntry {
  name: string
  description: string
}

/** Acceso remoto F0 (docs/_experiments/remote-control/CONTRACT.md): estado que el proceso principal le muestra
 *  a la interfaz de la PC. Nunca incluye tokens ni hashes. */
export interface RemoteAccessStatus {
  acknowledged: boolean
  running: boolean
  bindAddress?: string
  port?: number
  /** Hash SHA-256 (base64url) de la clave publica del certificado propio: lo que el telefono fija. */
  pin?: string
  /** false = la clave vive solo en memoria (sin cifrado del sistema disponible): hay que volver a emparejar al reiniciar. */
  identityPersistent?: boolean
  /** E1.8: la clave guardada del certificado no se pudo descifrar y se genero una nueva al encender: los telefonos
   *  emparejados ya no la reconocen y tienen que volver a emparejarse. */
  identityReplaced?: boolean
  /** E5.2: el segundo consentimiento local ("Entiendo los riesgos del control remoto"). Sin el, ningun telefono
   *  puede pedir control. */
  controlAcknowledged: boolean
  devices: Array<{
    deviceId: string; name: string; createdAt: string; lastSeenAt: string; connected: boolean
    /** E5.2: presente solo si el dispositivo tiene el scope `control`. `keyProtection` lo informa el telefono. */
    control?: { grantedAt: string; lastUsedAt: string; expiresAt: string; keyProtection: string }
  }>
  connectedCount: number
  pairing: { active: boolean; expiresAt?: number }
  pendingPairings: Array<{ pairingId: string; deviceName: string; sas: string; expiresAt: number }>
  /** E5.2: pedidos de control esperando la confirmacion en la PC (los mismos 6 digitos que muestra el telefono). */
  pendingControlGrants: Array<{ grantId: string; deviceName: string; sas: string; keyProtection: string; expiresAt: number }>
  /** E5.2: una linea por cada accion remota reciente (p. ej. "detuvo el turno de «…»"), la mas nueva primero. */
  recentActions: Array<{ at: number; deviceName: string; text: string }>
  error?: string
}

/** E5.2 (docs/_arch/evolucion/CONTRACT_E5_ASISTENTE_REMOTO.md §3.2): permisos de un dispositivo remoto. `read` es el
 *  de F0; `control` se otorga aparte, con su propia confirmacion en la PC y una clave de firma del telefono. */
export type RemoteScope = 'read' | 'control'

/** Voz, VZ1: modelos de Whisper que se pueden instalar para el dictado local. */
export type WhisperModelId = 'small-q5_1' | 'base'

/** Voz, VZ1 (docs/_experiments/cubic-interface/VZ1.md): preferencias de dictado y lectura. Todo opcional: ausente =
 *  valores por defecto (modelo small, espanol, voces del sistema, sin lectura automatica). */
export interface VoiceSettings {
  dictationModel?: WhisperModelId
  /** Idioma que se le indica a Whisper; 'auto' lo detecta (mas lento y menos preciso en frases cortas). */
  dictationLanguage?: 'es' | 'en' | 'auto'
  readEngine?: 'system' | 'elevenlabs'
  /** Nombre de la voz del sistema (speechSynthesis); ausente = la primera en espanol. */
  systemVoiceName?: string
  /** Velocidad de lectura, 0.7 a 1.6. */
  readRate?: number
  elevenlabsVoiceId?: string
  elevenlabsVoiceName?: string
  elevenlabsModelId?: string
  /** Leer en voz alta cada respuesta nueva del chat de frente. Apagado por defecto. */
  autoRead?: boolean
  /** VZ5: escuchar "oye Q" mientras Amatista esta abierta (detector local). Apagado por defecto. */
  wakeWord?: boolean
}

/** Voz, VZ1: estado del dictado local y de la lectura, visto desde main. */
export interface VoiceStatus {
  /** Motor de whisper.cpp instalado (whisper-cli). */
  engineInstalled: boolean
  /** Tamano de la descarga del motor (para avisar antes de instalar). */
  engineSizeBytes: number
  models: Array<{ id: WhisperModelId; installed: boolean; sizeBytes: number }>
  /** Modelo elegido en la configuracion. */
  model: WhisperModelId
  /** Hay motor y el modelo elegido: se puede dictar. */
  ready: boolean
  installing: VoiceInstallProgress | null
  /** Motor de prueba activo (AMATISTA_VOICE_TEST_ENGINE): solo en pruebas. */
  testEngine?: boolean
  elevenlabsConfigured: boolean
  /** VZ5: el detector local de "oye Q" (modelo de Vosk) esta instalado, y cuanto pesa su descarga. */
  wakeInstalled: boolean
  wakeSizeBytes: number
}

export interface VoiceInstallProgress {
  file: string
  receivedBytes: number
  totalBytes: number
  /** Archivo actual y total de archivos a descargar. */
  index: number
  count: number
}

export type VoiceTranscribeResult =
  | { ok: true; text: string; ms: number }
  | { ok: false; code: 'busy' | 'cancelled' | 'not-installed' | 'invalid-audio' | 'failed'; error: string }

export type VoiceSpeakResult =
  | { ok: true; audio: Uint8Array; mime: string }
  | { ok: false; error: string }

export interface ElevenLabsVoice {
  voiceId: string
  name: string
  category?: string
}
