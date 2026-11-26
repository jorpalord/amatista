import type {
  AppSettings,
  ChatAttachSnapshot,
  ChatOverview,
  ChatAttachment,
  ChatDatabaseSnapshot,
  CliStatus,
  ConversationMessage,
  ConversationRole,
  ElevenLabsVoice,
  PlanTarget,
  ProjectEntry,
  ProjectRoot,
  RemoteAccessStatus,
  SandboxMode,
  StoredChatMessage,
  StoredChatSession,
  StoredTask,
  TaskContract,
  TaskDetail,
  TaskResult,
  ToolApprovalRequest,
  VoiceInstallProgress,
  VoiceSpeakResult,
  VoiceStatus,
  VoiceTranscribeResult,
  WhisperModelId
} from '../shared/types'
import type { QMemoryItem, QMemoryKind } from '../shared/q-assistant'
import type { VoiceSummaryResult } from '../shared/voice-conversation'
import type { LabCycleResult, LabReportRecord, LabReportSummary, LabSample, LabStatus } from '../shared/lab'

type QMemoryResult<T> = { ok: true; value: T } | { ok: false; error: string }

export {}

/**
 * Fase Paneles-1: funciones relacionadas a UNA sesion/panel -- panelId
 * (crypto.randomUUID(), generado por el renderer al crear el panel) ya
 * viaja inyectado en cada invoke/embebido en cada evento filtrado, nunca
 * expuesto en la firma de estos metodos (lo agrega forPanel() del lado
 * preload). Antes de esta fase, esta identidad se resolvia gratis via
 * event.sender (BrowserWindow.fromWebContents) -- dejo de servir porque
 * todos los paneles de una ventana comparten el mismo webContents/canal
 * IPC (ver docs/_arch/verify_panels_scope.md).
 */
interface PanelApi {
  /** F0 del rediseño de sesiones en segundo plano (docs/_arch/verify_background_sessions_redesign.md):
   *  desconexion REAL y deliberada de la sesion que este panel muestra
   *  ahora (cambio de proveedor/modelo/sandbox/catalogo, workspace
   *  reasignado) -- el panel se queda mostrando el MISMO chat, listo para
   *  reconectar. Ya NO destruye nada por "el panel deja de mostrar este
   *  chat" (eso es detachFromChat(), abajo, nunca destructivo). */
  disconnectAgent(): Promise<{ success: boolean }>

  /** F0: el panel deja de mostrar el chat que tenia -- cambio de chat/
   *  proyecto en el mismo panel, o cierre real de panel. Apaga Familia A de
   *  inmediato si estaba prendida; el turno, si habia uno en curso, sigue
   *  corriendo en segundo plano. */
  detachFromChat(): Promise<{ success: boolean }>

  /** F0: el panel empieza a mostrar `chatId` -- SIEMPRE antes de cualquier
   *  connectAgent()/sendMessage() real para ese chatId. E1.5: devuelve una
   *  foto -- los mensajes del chat leidos de la base (main guarda la salida
   *  de los turnos) y el estado vivo (turno en curso, aprobaciones, plan),
   *  con `seq` = ultimo evento ya reflejado en ella. */
  attachToChat(chatId: string): Promise<ChatAttachSnapshot>

  connectAgent(payload: {
    providerId: string
    modelId: string
    workspace?: string
    chatId?: string
    sandbox: SandboxMode
  }): Promise<{
    connected: boolean
    runtime: string
    workspace: string
    workspaceIsDefault: boolean
    /** Aviso (Fase 7, Tarea 3) si AGENTS.md del workspace supera el umbral
     *  de lineas recomendado — nunca implica que se truncó, solo sugiere
     *  acortarlo. undefined = no existe AGENTS.md o esta dentro del umbral. */
    agentsMdWarning?: string
  }>

  sendMessage(payload: {
    text: string
    chatId?: string
    attachments?: ChatAttachment[]
    history: ConversationMessage[]
    modelId: string
    providerId: string
    sandbox: SandboxMode
    effort?: string
  }): Promise<unknown>

  cancelAgent(): Promise<{ success: boolean; cancelled: boolean }>

  replyToAgent(
    requestId: number | string,
    result: unknown
  ): Promise<{ success: boolean }>

  onAgentEvent(callback: (event: unknown) => void): () => void

  /** Mensajeria entre ventanas, Paso 2: mensaje que llego a ESTE panel desde
   *  el turno de OTRO panel (chat:incomingMessage). Filtrado por panelId
   *  del lado preload -- el callback solo se invoca para eventos de ESTE
   *  panel. */
  onIncomingMessage(callback: (message: unknown) => void): () => void

  onToolApprovalRequest(callback: (request: ToolApprovalRequest) => void): () => void
  /** E3.2: `planTargets` = el modelo elegido para cada nodo, solo al aprobar un plan de parallel_ask. */
  respondToolApproval(id: string, approved: boolean, trust?: boolean, planTargets?: Record<string, PlanTarget>): Promise<{ success: boolean; trustIgnored?: boolean }>
  /** E5.5: una aprobacion dejo de estar pendiente (la respondio la PC, el telefono o se anulo). */
  onToolApprovalResolved(callback: (event: { id: string; approved: boolean; origin: string }) => void): () => void
  /** E5.5: un pedido de Codex dejo de estar pendiente. */
  onServerRequestResolved(callback: (event: { requestId: string; origin: string }) => void): () => void
  onToolTrustChanged(callback: (state: { active: boolean }) => void): () => void
  disableToolTrust(): Promise<{ success: boolean }>

  /** "Modo plan" (docs/_arch/verify_plan_mode_design.md) -- mismo patron
   *  exacto que onToolTrustChanged/disableToolTrust de arriba. */
  enablePlanMode(enforced: boolean): Promise<{ success: boolean; error?: string }>
  disablePlanMode(): Promise<{ success: boolean }>
  onPlanModeChanged(callback: (state: { active: boolean; enforced: boolean }) => void): () => void
  setComputerUseActive(active: boolean): Promise<{ success: boolean }>
  /** Espacio cubico, K2: el panel esta de frente (true) o en otra cara del cubo / la vista general (false). */
  setSpatialVisibility(visible: boolean): Promise<{ success: boolean }>
  onComputerUseChanged(callback: (state: { active: boolean }) => void): () => void
  setBrowserControlActive(active: boolean): Promise<{ success: boolean }>
  onBrowserControlChanged(callback: (state: { active: boolean }) => void): () => void
  setBrowserViewBounds(bounds: { x: number; y: number; width: number; height: number }): Promise<{ success: boolean }>
  /** EXPERIMENTAL DeepSeek PWA -- "Ver DeepSeek" (ver preload/index.ts). */
  setDeepseekPwaView(bounds: { x: number; y: number; width: number; height: number } | null): Promise<{ success: boolean }>

  /** F0: `chatId` explicito -- ver el comentario del handler real
   *  (ipc-projects-workspace.ts) sobre por que no se resuelve del lado de
   *  main via panelToChatId aca. */
  openWorkspace(chatId: string, workspacePath: string): Promise<{
    path: string
    tree: unknown[]
  }>
  refreshWorkspace(): Promise<unknown[]>
  readFile(filePath: string): Promise<string>
  saveFile(filePath: string, content: string): Promise<{ success: boolean }>

  getAgentsMdStatus(): Promise<{ exists: boolean; lineCount: number; oversized: boolean }>
  openOrCreateAgentsMd(): Promise<{ success: boolean; created: boolean }>

  getMcpStatus(): Promise<{ exists: boolean; serverCount: number }>
  openOrCreateMcpConfig(): Promise<{ success: boolean; created: boolean }>

  /** Feature "Configurar MarkItDown" (docs/_arch/verify_markitdown_config_button_design.md):
   *  escribe la entrada real de MarkItDown (Docker) en .mcp.json del
   *  workspace activo (Claude Code CLI) y ~/.codex/config.toml (Codex,
   *  global) -- fusion real, preserva cualquier config existente en
   *  ambos. Corta sin escribir nada si Docker no esta en PATH. */
  configureMarkitdown(): Promise<{ success: boolean; message: string }>
}

interface UniversalAgentApi {
  getSettings(): Promise<AppSettings>
  saveSettings(settings: AppSettings): Promise<{ success: boolean }>
  resetLocalState(): Promise<AppSettings>
  /** E2.2: borra el registro interno de los turnos sin tarea ya terminados (no toca los mensajes). */
  purgeTasklessRunEvents(): Promise<{ runs: number; events: number }>

  // E2.7: tareas con evidencia (ipc-tasks.ts). Cada canal devuelve { ok, value } o { ok: false, error }.
  listTasks(): Promise<TaskResult<StoredTask[]>>
  createTask(payload: { title: string; contract: TaskContract; chatId?: string; activate?: boolean }): Promise<TaskResult<TaskDetail>>
  setActiveTask(chatId: string, taskId: string | null): Promise<TaskResult<null>>
  activeTaskForChat(chatId: string): Promise<TaskResult<TaskDetail | null>>
  /** Espacio cubico, K3: todo_write, memoria de la compactacion, conexion y permisos de un chat (solo lectura). */
  chatOverview(chatId: string): Promise<ChatOverview | null>
  taskDetail(taskId: string): Promise<TaskResult<TaskDetail>>
  runTaskChecks(taskId: string): Promise<TaskResult<TaskDetail>>
  runTaskCheck(payload: { taskId: string; criterionId: string; manual?: { passed: boolean; note?: string } }): Promise<TaskResult<TaskDetail>>
  acceptTask(taskId: string): Promise<TaskResult<TaskDetail>>
  deleteTask(taskId: string): Promise<TaskResult<null>>

  loadChats(): Promise<ChatDatabaseSnapshot>
  ensureChatSession(payload: {
    id: string
    title: string
    workspacePath?: string
    workspaceName?: string
    providerId?: string
    modelId?: string
    runtime?: string
    parentChatId?: string
    personaText?: string
  }): Promise<StoredChatSession>
  renameChatSession(chatId: string, title: string): Promise<{ success: boolean }>
  deleteChatSession(chatId: string): Promise<{ success: boolean }>
  restoreChatSession(chatId: string): Promise<{ success: boolean }>
  purgeChatSession(chatId: string): Promise<{ success: boolean }>
  listDeletedChatSessions(): Promise<Array<{ id: string; title: string; deletedAt: string }>>
  saveChatMessage(payload: {
    id: string
    chatId: string
    role: ConversationRole
    text: string
    attachments?: ChatAttachment[]
    providerId?: string
    modelId?: string
    runtime?: string
    toolSteps?: string[]
  }): Promise<StoredChatMessage>

  deleteChatMessagesFrom(chatId: string, fromMessageId: string): Promise<{ success: boolean }>

  getFullscreen(): Promise<boolean>
  setFullscreen(value: boolean): Promise<boolean>
  onFullscreenChanged(callback: (value: boolean) => void): () => void
  openExternal(url: string): Promise<{ success: boolean }>

  installClaudeCli(): Promise<{
    success: boolean
    stdout?: string
    stderr?: string
    status?: CliStatus
  }>

  installAntigravityCli(): Promise<{
    success: boolean
    stdout?: string
    stderr?: string
    status?: CliStatus
  }>

  getCliStatus(): Promise<{
    codex: CliStatus
    claude: CliStatus
    antigravity: CliStatus
  }>

  openCliLogin(providerType: string): Promise<{ started: boolean }>

  readCodexAccount(): Promise<unknown>

  loginCodexAccount(): Promise<{
    loginId?: string
    authUrl?: string
    type?: string
  }>

  logoutCodexAccount(): Promise<{ success: boolean }>

  listCodexModels(): Promise<Array<{
    id: string
    displayName: string
    supportedReasoningEfforts: string[]
    raw: unknown
  }>>

  /** Boton "Actualizar modelos" (docs/_arch/verify_model_refresh_design.md)
   *  -- `existingModelValues` son los `model.model` (no id) que la conexion
   *  YA tiene, para que el proceso main no gaste turnos reales verificando
   *  algo que el usuario ya tiene agregado. Devuelve SOLO candidatos nuevos
   *  ya confirmados reales -- el merge "solo agregar" lo hace el renderer. */
  refreshClaudeModels(existingModelValues: string[]): Promise<Array<{ displayName: string; model: string }>>
  refreshAntigravityModels(existingModelValues: string[]): Promise<Array<{ displayName: string; model: string }>>

  listOpenAiChatModels(endpoint: string, apiKey: string): Promise<Array<{
    id: string
    displayName: string
    contextLength?: number
    maxOutputTokens?: number
    supportsTools: boolean
    supportsVision: boolean
  }>>

  /** Catalogo real de deployments de Foundry -- GET <endpoint>/models real
   *  (api-key header, no Bearer) contra la superficie v1 de Azure OpenAI/
   *  AI Foundry. Ver foundry-catalog.ts. */
  listFoundryModels(endpoint: string, apiKey: string): Promise<Array<{ id: string; displayName: string }>>

  /** Catalogo real de modelos de Google/Gemini -- GET /v1beta/models real
   *  (header x-goog-api-key, ni api-key generico ni Bearer), filtrado por
   *  supportedGenerationMethods + verificacion real por candidato
   *  (generateContent minimo, tri-estado real por status -- 200=confirmed,
   *  404 exacto=unavailable/retirado, cualquier otro no-200
   *  (429/503/500/403/400/timeout/red)=inconclusive con reintento acotado,
   *  Hallazgo 5 de la 4ta revision externa). Ver gemini-catalog.ts. */
  listGeminiModels(apiKey: string): Promise<{
    confirmed: Array<{ id: string; displayName: string }>
    unavailableCount: number
    inconclusive: Array<{ id: string; displayName: string; status?: number }>
  }>

  addProjectRoot(): Promise<ProjectRoot | null>
  removeProjectRoot(rootId: string): Promise<AppSettings>
  listProjects(): Promise<ProjectEntry[]>

  getDefaultWorkspace(): Promise<{ path: string; name: string }>

  pickAttachments(): Promise<ChatAttachment[]>
  attachmentsFromPaths(filePaths: string[]): Promise<ChatAttachment[]>
  attachmentFromDataUrl(payload: { name: string; dataUrl: string }): Promise<ChatAttachment>
  previewImagePath(filePath: string): Promise<string>
  filePathForDroppedFile(file: File): string

  /** Fase Paneles-3: evento dirigido al SHELL (App()), no a un panel
   *  puntual -- ver el mismo comentario en preload/index.ts. */
  onPanelOpenAndConnectRequest(callback: (payload: { requestId: string; chatId: string; connect?: boolean }) => void): () => void
  respondPanelOpenAndConnect(result: { requestId: string; success: boolean; panelId?: string; error?: string }): Promise<{ success: boolean }>

  /** F0 del rediseño de sesiones en segundo plano: desconexion REAL a nivel
   *  de CHAT, no de panel -- unico caller real: deleteChat() (App.tsx). */
  disconnectChat(chatId: string): Promise<{ success: boolean }>

  /** F1 del rediseño de sesiones en segundo plano: evento dirigido al SHELL
   *  (App()), no a un panel puntual -- ver el mismo comentario en
   *  preload/index.ts. Payload completo (no un diff). */
  onBackgroundActivityChanged(
    callback: (payload: { chats: Record<string, { chatTitle: string; startedAt: number }> }) => void
  ): () => void

  /** E3.1: main creo (o termino) el chat hijo de una sub-tarea en segundo plano (ver preload/index.ts). */
  onChatsChanged(callback: (payload: { chatId: string; parentChatId: string }) => void): () => void

  /** Acceso remoto F0: administracion LOCAL del puente de red (ver preload/index.ts). */
  getRemoteAccessStatus(): Promise<RemoteAccessStatus>
  acknowledgeRemoteAccess(): Promise<RemoteAccessStatus>
  setRemoteAccessEnabled(enabled: boolean): Promise<{ success: boolean; error?: string; status: RemoteAccessStatus }>
  startRemotePairing(): Promise<{ success: boolean; url?: string; svg?: string; expiresAt?: number; error?: string }>
  cancelRemotePairing(): Promise<{ success: boolean }>
  confirmRemotePairing(pairingId: string, accept: boolean): Promise<{ success: boolean }>
  revokeRemoteDevice(deviceId: string): Promise<{ success: boolean }>
  revokeAllRemoteDevices(): Promise<{ success: boolean; revoked: number }>
  acknowledgeRemoteControl(): Promise<RemoteAccessStatus>
  withdrawRemoteControl(): Promise<{ success: boolean; devices: number }>
  confirmRemoteControl(grantId: string, accept: boolean): Promise<{ success: boolean }>
  removeRemoteControl(deviceId: string): Promise<{ success: boolean }>
  onRemoteAccessStatus(callback: (status: RemoteAccessStatus) => void): () => void

  /** Voz, VZ1: dictado local (whisper.cpp) y lectura en voz alta (ElevenLabs), ver ipc-voice.ts. */
  voiceStatus(): Promise<VoiceStatus>
  voiceInstall(model?: WhisperModelId): Promise<{ ok: boolean; error?: string }>
  voiceCancelInstall(): Promise<{ ok: boolean }>
  voiceUninstall(): Promise<{ ok: boolean; error?: string }>
  /** VZ5: el detector local de "oye Q" (modelo de Vosk) y el aviso de la PC bloqueada. */
  voiceWakeInstall(): Promise<{ ok: boolean; error?: string }>
  voiceWakeUninstall(): Promise<{ ok: boolean; error?: string }>
  voiceScreenLocked(): Promise<boolean>
  /** VZ5: con "oye Q" prendido, la ventana minimizada no frena sus temporizadores (true); apagado, si (false). */
  voiceWakeBackground(active: boolean): Promise<boolean>
  /** Banco de pruebas, L1: la VM del laboratorio. */
  labStatus(): Promise<LabStatus>
  labSamples(): Promise<LabSample[]>
  labImportSample(): Promise<{ ok: true; sample: LabSample } | { ok: false; error?: string; cancelled?: boolean }>
  labRemoveSample(sha256: string): Promise<{ ok: boolean }>
  /** L3: con { ejecutar: true } main pide la aprobacion dura (dialogo nativo) antes de ejecutar la muestra en la VM. */
  labRun(sha256: string, request?: { ejecutar?: boolean; segundos?: number; redSimulada?: boolean }): Promise<LabCycleResult>
  /** L6: informes guardados, uno (validado otra vez al leerlo), una captura (PNG como data URL) y el modo manual. */
  labReports(sha256?: string): Promise<LabReportSummary[]>
  labReport(id: string): Promise<LabReportRecord | null>
  labScreenshot(name: string): Promise<string | null>
  labManual(sha256: string): Promise<{ ok: boolean; error?: string; cancelled?: boolean }>
  labPrepareChat(providerId?: string, modelId?: string): Promise<{ workspacePath: string }>
  onVoiceScreenLock(callback: (event: { locked: boolean }) => void): () => void
  onVoiceInstallProgress(callback: (progress: VoiceInstallProgress | null) => void): () => void
  voiceTranscribe(wav: Uint8Array, partial: boolean): Promise<VoiceTranscribeResult>
  voiceCancelTranscription(): Promise<{ ok: boolean }>
  voiceSpeak(text: string): Promise<VoiceSpeakResult>
  voiceCancelSpeak(): Promise<{ ok: boolean }>
  voiceSummarize(chatId: string, markdown: string): Promise<VoiceSummaryResult>
  voiceElevenLabsVoices(): Promise<{ ok: true; voices: ElevenLabsVoice[] } | { ok: false; error: string }>

  /** Q1: el chat de Q y la vista de su memoria (ipc-q.ts). */
  qPrepare(providerId?: string, modelId?: string): Promise<{ workspacePath: string }>
  qMemoryList(): Promise<QMemoryItem[]>
  qMemoryAdd(text: string, kind: QMemoryKind): Promise<QMemoryResult<QMemoryItem>>
  qMemoryUpdate(id: string, text: string, kind: QMemoryKind): Promise<QMemoryResult<QMemoryItem>>
  qMemoryDelete(id: string): Promise<QMemoryResult<boolean>>
  qMemoryExport(): Promise<{ ok: boolean; path?: string; cancelled?: boolean }>
  onQMemoryChanged(callback: () => void): () => void

  /** Fase Paneles-1: unica forma de llegar a las funciones de sesion --
   *  panelId lo genera el renderer (crypto.randomUUID()) al crear cada
   *  panel, una vez, y se reusa para todas sus llamadas. */
  forPanel(panelId: string): PanelApi
}

declare global {
  interface Window {
    universalAgent: UniversalAgentApi
  }
}
