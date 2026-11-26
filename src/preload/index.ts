import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from 'electron'
import type {
  AppSettings,
  ChatAttachSnapshot,
  ChatOverview,
  ChatAttachment,
  ChatDatabaseSnapshot,
  ConversationMessage,
  ConversationRole,
  ElevenLabsVoice,
  PlanTarget,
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

/**
 * Fase Paneles-1: wrapper que devuelve las funciones relacionadas a UNA
 * sesion/panel, con `panelId` ya inyectado en cada invoke y ya usado para
 * filtrar cada evento entrante ANTES de invocar el callback del panel --
 * evita que los 58 call sites de App.tsx (Paneles-2 en adelante) tengan
 * que agregar `panelId` a mano en cada payload (estructuralmente imposible
 * olvidarlo) y de paso resuelve el dispatcher de eventos sin necesitar una
 * tabla de ruteo separada del lado renderer: cada panel se suscribe con su
 * propio listener ya pre-filtrado (N paneles x M canales = N*M
 * `ipcRenderer.on()`, costo irrelevante para 1-4 paneles).
 *
 * Mismo mecanismo que ya prueba `onAgentEvent`/etc. de mas abajo: una
 * funcion puede devolver otra funcion/objeto a traves del context bridge
 * sin problema (confirmado en produccion, no solo supuesto).
 */
function forPanel(panelId: string) {
  function filteredListener<T>(channel: string, callback: (data: T) => void) {
    const listener = (_event: IpcRendererEvent, data: T) => {
      if ((data as { panelId?: string } | null)?.panelId === panelId) callback(data)
    }
    ipcRenderer.on(channel, listener)
    return () => ipcRenderer.removeListener(channel, listener)
  }

  return {
    // F0 del rediseño de sesiones en segundo plano (docs/_arch/verify_background_sessions_redesign.md):
    // deja de aceptar `panelClosing` -- ya NO es destructivo distinguir
    // "el panel nunca vuelve" de "sigue vivo y va a reconectar", porque
    // ESTE canal ya no destruye nada por si mismo. Sigue siendo una
    // desconexion REAL (cambio de proveedor/modelo/sandbox/catalogo,
    // workspace reasignado) -- el panel se queda mostrando el MISMO chat,
    // listo para reconectar. "El panel deja de mostrar este chat" (cambio
    // de chat/proyecto, o cierre real de panel) usa detachFromChat() de
    // abajo en su lugar -- nunca destructivo.
    disconnectAgent: () =>
      ipcRenderer.invoke('agent:disconnect', { panelId }),

    /** F0: el panel deja de mostrar el chat que tenia (cambio de chat/
     *  proyecto en el mismo panel, o cierre de panel) -- nunca destructivo,
     *  ver detachPanelFromChat() (runtime-state.ts). */
    detachFromChat: () =>
      ipcRenderer.invoke('agent:detach', { panelId }),

    /** F0: el panel empieza a mostrar `chatId` -- devuelve lo que necesita
     *  para ponerse al dia con lo que haya pasado en segundo plano (ver
     *  attachPanelToChat(), runtime-state.ts). Llamar SIEMPRE antes de
     *  cualquier agent:send/agent:connect real para ese chatId. E1.5: es una
     *  foto (mensajes de la base + estado vivo), ya no una lista de eventos. */
    attachToChat: (chatId: string): Promise<ChatAttachSnapshot> =>
      ipcRenderer.invoke('agent:attach', { panelId, chatId }),

    connectAgent: (payload: {
      providerId: string
      modelId: string
      workspace?: string
      chatId?: string
      sandbox: SandboxMode
    }) =>
      ipcRenderer.invoke('agent:connect', { ...payload, panelId }),

    sendMessage: (payload: {
      text: string
      chatId?: string
      attachments?: ChatAttachment[]
      history: ConversationMessage[]
      modelId: string
      providerId: string
      sandbox: SandboxMode
      /** Fase 13: nivel de esfuerzo/razonamiento, SOLO claude-cli/codex-* —
       *  undefined = no mandar ningun flag/campo, usar el default del
       *  runtime. String libre (no un union type acotado): claude-cli usa 5
       *  niveles fijos del CLI, codex usa el catalogo real sincronizado por
       *  modelo — cada runtime ignora el campo si no le corresponde. */
      effort?: string
    }) =>
      ipcRenderer.invoke('agent:send', { ...payload, panelId }),

    cancelAgent: (): Promise<{ success: boolean; cancelled: boolean }> =>
      ipcRenderer.invoke('agent:cancel', { panelId }),

    replyToAgent: (requestId: number | string, result: unknown) =>
      ipcRenderer.invoke('agent:reply', { panelId, requestId, result }),

    onAgentEvent: (callback: (event: unknown) => void) =>
      filteredListener('agent:event', callback),

    // Mensajeria entre ventanas, Paso 2: mensaje que llego a ESTE panel
    // desde el turno de OTRO panel (cross-window-messaging.ts, canal
    // 'chat:incomingMessage', deliberadamente separado de agent:event --
    // ver justificacion en ese archivo).
    onIncomingMessage: (callback: (message: unknown) => void) =>
      filteredListener('chat:incomingMessage', callback),

    onToolApprovalRequest: (callback: (request: ToolApprovalRequest) => void) =>
      filteredListener('agent:toolApproval', callback),

    // E3.2: `planTargets` = el modelo elegido para cada nodo, solo al aprobar un plan de parallel_ask.
    respondToolApproval: (id: string, approved: boolean, trust?: boolean, planTargets?: Record<string, PlanTarget>): Promise<{ success: boolean; trustIgnored?: boolean }> =>
      ipcRenderer.invoke('agent:toolApproval:respond', { panelId, id, approved, trust, ...(planTargets ? { planTargets } : {}) }),

    // E5.5: una aprobacion o un pedido de Codex dejo de estar pendiente (por ejemplo, lo respondio el telefono).
    onToolApprovalResolved: (callback: (event: { id: string; approved: boolean; origin: string }) => void) =>
      filteredListener('agent:toolApprovalResolved', callback),

    onServerRequestResolved: (callback: (event: { requestId: string; origin: string }) => void) =>
      filteredListener('agent:serverRequestResolved', callback),

    onToolTrustChanged: (callback: (state: { active: boolean }) => void) =>
      filteredListener('agent:toolTrust', callback),

    disableToolTrust: (): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('agent:toolTrust:disable', { panelId }),

    // "Modo plan" (docs/_arch/verify_plan_mode_design.md) -- mismo patron
    // exacto que onToolTrustChanged/disableToolTrust de arriba.
    enablePlanMode: (enforced: boolean): Promise<{ success: boolean; error?: string }> =>
      ipcRenderer.invoke('agent:planMode:enable', { panelId, enforced }),

    disablePlanMode: (): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('agent:planMode:disable', { panelId }),

    onPlanModeChanged: (callback: (state: { active: boolean; enforced: boolean }) => void) =>
      filteredListener('agent:planMode', callback),

    // Familia A (computer use, docs/_arch/verify_computer_use_security_model.md)
    // -- mismo patron exacto que onToolTrustChanged/disableToolTrust arriba.
    setComputerUseActive: (active: boolean): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('agent:computerUse:set', { panelId, active }),

    /** Espacio cubico, K2: el panel esta de frente (visible) o en otra cara del cubo / la vista general. */
    setSpatialVisibility: (visible: boolean): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('agent:spatialVisibility:set', { panelId, visible }),

    onComputerUseChanged: (callback: (state: { active: boolean }) => void) =>
      filteredListener('agent:computerUse', callback),

    // Navegador embebido (docs/_arch/verify_embedded_browser_design.md) --
    // mismo patron exacto que setComputerUseActive/onComputerUseChanged.
    setBrowserControlActive: (active: boolean): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('agent:browserControl:set', { panelId, active }),

    onBrowserControlChanged: (callback: (state: { active: boolean }) => void) =>
      filteredListener('agent:browserControl', callback),

    /** Rectangulo real del contenedor del navegador embebido (ResizeObserver,
     *  App.tsx) -- geometria pura, no pasa por ningun gate de seguridad. */
    setBrowserViewBounds: (bounds: { x: number; y: number; width: number; height: number }): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('browser:setBounds', { panelId, ...bounds }),

    /** EXPERIMENTAL DeepSeek PWA -- "Ver DeepSeek": muestra la vista real de la PWA en este rectangulo, o la oculta
     *  (null). Geometria pura; main solo la aplica si este panel es el que muestra el chat ahora. */
    setDeepseekPwaView: (bounds: { x: number; y: number; width: number; height: number } | null): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('deepseekPwa:setView', { panelId, bounds }),

    // F0 del rediseño de sesiones en segundo plano: `chatId` explicito --
    // ver el comentario del handler real (ipc-projects-workspace.ts) sobre
    // por que no se resuelve via panelToChatId aca.
    openWorkspace: (chatId: string, workspacePath: string) =>
      ipcRenderer.invoke('workspace:open', { panelId, chatId, workspacePath }),

    refreshWorkspace: () =>
      ipcRenderer.invoke('workspace:refresh', { panelId }),

    readFile: (filePath: string) =>
      ipcRenderer.invoke('workspace:readFile', { panelId, filePath }),

    saveFile: (filePath: string, content: string) =>
      ipcRenderer.invoke('workspace:saveFile', { panelId, path: filePath, content }),

    getAgentsMdStatus: (): Promise<{ exists: boolean; lineCount: number; oversized: boolean }> =>
      ipcRenderer.invoke('agentsMd:status', { panelId }),

    openOrCreateAgentsMd: (): Promise<{ success: boolean; created: boolean }> =>
      ipcRenderer.invoke('agentsMd:openOrCreate', { panelId }),

    getMcpStatus: (): Promise<{ exists: boolean; serverCount: number }> =>
      ipcRenderer.invoke('mcp:status', { panelId }),

    openOrCreateMcpConfig: (): Promise<{ success: boolean; created: boolean }> =>
      ipcRenderer.invoke('mcp:openOrCreate', { panelId }),

    configureMarkitdown: (): Promise<{ success: boolean; message: string }> =>
      ipcRenderer.invoke('mcp:configureMarkitdown', { panelId })
  }
}

const api = {
  getSettings: (): Promise<AppSettings> =>
    ipcRenderer.invoke('settings:get'),

  saveSettings: (settings: AppSettings) =>
    ipcRenderer.invoke('settings:save', settings),

  resetLocalState: (): Promise<AppSettings> =>
    ipcRenderer.invoke('settings:resetLocalState'),
  /** E2.2: borra el registro interno de los turnos sin tarea ya terminados (no toca los mensajes). */
  purgeTasklessRunEvents: (): Promise<{ runs: number; events: number }> =>
    ipcRenderer.invoke('runs:purgeTaskless'),

  // E2.7: tareas con evidencia (ipc-tasks.ts). Cada canal devuelve { ok, value } o { ok: false, error }.
  listTasks: (): Promise<TaskResult<StoredTask[]>> =>
    ipcRenderer.invoke('tasks:list'),
  createTask: (payload: { title: string; contract: TaskContract; chatId?: string; activate?: boolean }): Promise<TaskResult<TaskDetail>> =>
    ipcRenderer.invoke('tasks:create', payload),
  setActiveTask: (chatId: string, taskId: string | null): Promise<TaskResult<null>> =>
    ipcRenderer.invoke('tasks:setActive', { chatId, taskId }),
  activeTaskForChat: (chatId: string): Promise<TaskResult<TaskDetail | null>> =>
    ipcRenderer.invoke('tasks:activeForChat', chatId),
  /** Espacio cubico, K3: todo_write, memoria de la compactacion, conexion y permisos de un chat (solo lectura). */
  chatOverview: (chatId: string): Promise<ChatOverview | null> =>
    ipcRenderer.invoke('chat:overview', chatId),
  taskDetail: (taskId: string): Promise<TaskResult<TaskDetail>> =>
    ipcRenderer.invoke('tasks:detail', taskId),
  runTaskChecks: (taskId: string): Promise<TaskResult<TaskDetail>> =>
    ipcRenderer.invoke('tasks:runChecks', taskId),
  runTaskCheck: (payload: { taskId: string; criterionId: string; manual?: { passed: boolean; note?: string } }): Promise<TaskResult<TaskDetail>> =>
    ipcRenderer.invoke('tasks:runCheck', payload),
  acceptTask: (taskId: string): Promise<TaskResult<TaskDetail>> =>
    ipcRenderer.invoke('tasks:accept', taskId),
  deleteTask: (taskId: string): Promise<TaskResult<null>> =>
    ipcRenderer.invoke('tasks:delete', taskId),

  loadChats: (): Promise<ChatDatabaseSnapshot> =>
    ipcRenderer.invoke('chats:load'),

  ensureChatSession: (payload: {
    id: string
    title: string
    workspacePath?: string
    workspaceName?: string
    providerId?: string
    modelId?: string
    runtime?: string
    parentChatId?: string
    /** Presets simples (docs/_arch/verify_simple_presets_design.md): SOLO
     *  relevante al crear (createBlankChat() lo pasa una unica vez si el
     *  usuario eligio un preset) -- ensureChatSession() (chat-store.ts)
     *  nunca lo toca en la rama UPDATE. */
    personaText?: string
  }): Promise<StoredChatSession> =>
    ipcRenderer.invoke('chats:ensureSession', payload),

  renameChatSession: (chatId: string, title: string): Promise<{ success: boolean }> =>
    ipcRenderer.invoke('chats:renameSession', { chatId, title }),

  deleteChatSession: (chatId: string): Promise<{ success: boolean }> =>
    ipcRenderer.invoke('chats:deleteSession', chatId),

  restoreChatSession: (chatId: string): Promise<{ success: boolean }> =>
    ipcRenderer.invoke('chats:restoreSession', chatId),

  purgeChatSession: (chatId: string): Promise<{ success: boolean }> =>
    ipcRenderer.invoke('chats:purgeSession', chatId),

  listDeletedChatSessions: (): Promise<Array<{ id: string; title: string; deletedAt: string }>> =>
    ipcRenderer.invoke('chats:listDeleted'),

  saveChatMessage: (payload: {
    id: string
    chatId: string
    role: ConversationRole
    text: string
    attachments?: ChatAttachment[]
    providerId?: string
    modelId?: string
    runtime?: string
    toolSteps?: string[]
  }): Promise<StoredChatMessage> =>
    ipcRenderer.invoke('chats:saveMessage', payload),

  deleteChatMessagesFrom: (chatId: string, fromMessageId: string): Promise<{ success: boolean }> =>
    ipcRenderer.invoke('chats:deleteMessagesFrom', { chatId, fromMessageId }),

  getFullscreen: (): Promise<boolean> =>
    ipcRenderer.invoke('window:getFullscreen'),

  setFullscreen: (value: boolean): Promise<boolean> =>
    ipcRenderer.invoke('window:setFullscreen', value),

  openExternal: (url: string): Promise<{ success: boolean }> =>
    ipcRenderer.invoke('window:openExternal', url),

  onFullscreenChanged: (callback: (value: boolean) => void) => {
    const listener = (_event: IpcRendererEvent, value: boolean) => callback(value)
    ipcRenderer.on('window:fullscreenChanged', listener)
    return () => ipcRenderer.removeListener('window:fullscreenChanged', listener)
  },

  getCliStatus: () =>
    ipcRenderer.invoke('cli:status'),

  installClaudeCli: () =>
    ipcRenderer.invoke('cli:installClaude'),

  installAntigravityCli: () =>
    ipcRenderer.invoke('cli:installAntigravity'),

  openCliLogin: (providerType: string) =>
    ipcRenderer.invoke('auth:openCliLogin', providerType),

  readCodexAccount: () =>
    ipcRenderer.invoke('codex:accountRead'),

  loginCodexAccount: () =>
    ipcRenderer.invoke('codex:login'),

  logoutCodexAccount: () =>
    ipcRenderer.invoke('codex:logout'),

  listCodexModels: () =>
    ipcRenderer.invoke('codex:modelList'),

  refreshClaudeModels: (existingModelValues: string[]) =>
    ipcRenderer.invoke('models:refreshClaude', existingModelValues),

  refreshAntigravityModels: (existingModelValues: string[]) =>
    ipcRenderer.invoke('models:refreshAntigravity', existingModelValues),

  listOpenAiChatModels: (endpoint: string, apiKey: string) =>
    ipcRenderer.invoke('openaiChat:listModels', { endpoint, apiKey }),

  listFoundryModels: (endpoint: string, apiKey: string) =>
    ipcRenderer.invoke('foundry:listModels', { endpoint, apiKey }),

  listGeminiModels: (apiKey: string) =>
    ipcRenderer.invoke('gemini:listModels', { apiKey }),

  addProjectRoot: () =>
    ipcRenderer.invoke('projects:addRoot'),

  removeProjectRoot: (rootId: string) =>
    ipcRenderer.invoke('projects:removeRoot', rootId),

  listProjects: () =>
    ipcRenderer.invoke('projects:list'),

  getDefaultWorkspace: (): Promise<{ path: string; name: string }> =>
    ipcRenderer.invoke('workspace:default'),

  pickAttachments: (): Promise<ChatAttachment[]> =>
    ipcRenderer.invoke('attachments:pick'),

  attachmentsFromPaths: (filePaths: string[]): Promise<ChatAttachment[]> =>
    ipcRenderer.invoke('attachments:fromPaths', filePaths),

  attachmentFromDataUrl: (payload: { name: string; dataUrl: string }): Promise<ChatAttachment> =>
    ipcRenderer.invoke('attachments:fromDataUrl', payload),

  previewImagePath: (filePath: string): Promise<string> =>
    ipcRenderer.invoke('attachments:previewImagePath', filePath),

  filePathForDroppedFile: (file: File): string =>
    webUtils.getPathForFile(file),

  /** Fase Paneles-3: evento dirigido al SHELL (App()), no a un panel
   *  puntual -- a proposito NO vive dentro de forPanel(): pedirle a la app
   *  que ABRA un panel no tiene ningun panelId existente que filtrar
   *  (confirmado en la investigacion, ver docs/_arch/verify_panels_scope.md
   *  Paneles-3 Tarea 2). Mismo patron de listener que onFullscreenChanged
   *  de arriba -- un solo listener real, App() esta siempre montado. */
  onPanelOpenAndConnectRequest: (callback: (payload: { requestId: string; chatId: string; connect?: boolean }) => void) => {
    const listener = (_event: IpcRendererEvent, data: { requestId: string; chatId: string; connect?: boolean }) => callback(data)
    ipcRenderer.on('panel:openAndConnectRequest', listener)
    return () => ipcRenderer.removeListener('panel:openAndConnectRequest', listener)
  },

  /** Fase Paneles-3: respuesta real del handshake de 2 pasos (abrir +
   *  conectar) -- ver handlePanelOpenAndConnectRequest() en App.tsx. */
  respondPanelOpenAndConnect: (result: { requestId: string; success: boolean; panelId?: string; error?: string }): Promise<{ success: boolean }> =>
    ipcRenderer.invoke('panel:openAndConnectResponse', result),

  /** F0 del rediseño de sesiones en segundo plano: desconexion REAL a nivel
   *  de CHAT, no de panel (el chat puede no tener ningun panel mostrandolo
   *  ahora mismo) -- a proposito FUERA de forPanel(), mismo criterio que
   *  onPanelOpenAndConnectRequest de arriba. Unico caller real: deleteChat()
   *  (App.tsx). */
  disconnectChat: (chatId: string): Promise<{ success: boolean }> =>
    ipcRenderer.invoke('chat:disconnect', chatId),

  /** F1 del rediseño de sesiones en segundo plano: evento dirigido al SHELL
   *  (App()), no a un panel puntual -- mismo patron exacto que
   *  onPanelOpenAndConnectRequest de arriba (a proposito FUERA de forPanel()).
   *  Payload completo (no un diff) -- ver broadcastBackgroundActivity()
   *  en runtime-state.ts, unico emisor real. */
  onBackgroundActivityChanged: (
    callback: (payload: { chats: Record<string, { chatTitle: string; startedAt: number }> }) => void
  ) => {
    const listener = (_event: IpcRendererEvent, data: { chats: Record<string, { chatTitle: string; startedAt: number }> }) => callback(data)
    ipcRenderer.on('background:activity', listener)
    return () => ipcRenderer.removeListener('background:activity', listener)
  },

  /** E3.1: main creo (o termino) el chat hijo de una sub-tarea en segundo plano (parallel_ask). Evento de SHELL, como
   *  onBackgroundActivityChanged: la lista de chats se relee de la base. */
  onChatsChanged: (callback: (payload: { chatId: string; parentChatId: string }) => void) => {
    const listener = (_event: IpcRendererEvent, data: { chatId: string; parentChatId: string }) => callback(data)
    ipcRenderer.on('chats:changed', listener)
    return () => ipcRenderer.removeListener('chats:changed', listener)
  },

  // Acceso remoto F0 (docs/_experiments/remote-control/CONTRACT.md): administracion LOCAL del puente de red.
  getRemoteAccessStatus: (): Promise<RemoteAccessStatus> => ipcRenderer.invoke('remote:getStatus'),
  acknowledgeRemoteAccess: (): Promise<RemoteAccessStatus> => ipcRenderer.invoke('remote:acknowledge'),
  setRemoteAccessEnabled: (enabled: boolean): Promise<{ success: boolean; error?: string; status: RemoteAccessStatus }> =>
    ipcRenderer.invoke('remote:setEnabled', { enabled }),
  startRemotePairing: (): Promise<{ success: boolean; url?: string; svg?: string; expiresAt?: number; error?: string }> =>
    ipcRenderer.invoke('remote:startPairing'),
  cancelRemotePairing: (): Promise<{ success: boolean }> => ipcRenderer.invoke('remote:cancelPairing'),
  confirmRemotePairing: (pairingId: string, accept: boolean): Promise<{ success: boolean }> =>
    ipcRenderer.invoke('remote:confirmPairing', { pairingId, accept }),
  revokeRemoteDevice: (deviceId: string): Promise<{ success: boolean }> => ipcRenderer.invoke('remote:revokeDevice', { deviceId }),
  revokeAllRemoteDevices: (): Promise<{ success: boolean; revoked: number }> => ipcRenderer.invoke('remote:revokeAll'),
  // E5.2: control desde el telefono (consentimiento, confirmacion con 6 digitos y retiro, solo desde la PC).
  acknowledgeRemoteControl: (): Promise<RemoteAccessStatus> => ipcRenderer.invoke('remote:acknowledgeControl'),
  withdrawRemoteControl: (): Promise<{ success: boolean; devices: number }> => ipcRenderer.invoke('remote:withdrawControl'),
  confirmRemoteControl: (grantId: string, accept: boolean): Promise<{ success: boolean }> =>
    ipcRenderer.invoke('remote:confirmControl', { grantId, accept }),
  removeRemoteControl: (deviceId: string): Promise<{ success: boolean }> => ipcRenderer.invoke('remote:removeControl', { deviceId }),
  onRemoteAccessStatus: (callback: (status: RemoteAccessStatus) => void) => {
    const listener = (_event: IpcRendererEvent, data: RemoteAccessStatus) => callback(data)
    ipcRenderer.on('remote:status', listener)
    return () => ipcRenderer.removeListener('remote:status', listener)
  },

  // Voz, VZ1 (docs/_experiments/cubic-interface/VZ1.md): dictado local y lectura en voz alta (ipc-voice.ts).
  voiceStatus: (): Promise<VoiceStatus> => ipcRenderer.invoke('voice:status'),
  voiceInstall: (model?: WhisperModelId): Promise<{ ok: boolean; error?: string }> => ipcRenderer.invoke('voice:install', model),
  voiceCancelInstall: (): Promise<{ ok: boolean }> => ipcRenderer.invoke('voice:cancelInstall'),
  voiceUninstall: (): Promise<{ ok: boolean; error?: string }> => ipcRenderer.invoke('voice:uninstall'),
  // VZ5: el detector local de "oye Q" y el aviso de la PC bloqueada.
  voiceWakeInstall: (): Promise<{ ok: boolean; error?: string }> => ipcRenderer.invoke('voice:wakeInstall'),
  voiceWakeUninstall: (): Promise<{ ok: boolean; error?: string }> => ipcRenderer.invoke('voice:wakeUninstall'),
  voiceScreenLocked: (): Promise<boolean> => ipcRenderer.invoke('voice:screenLocked'),
  voiceWakeBackground: (active: boolean): Promise<boolean> => ipcRenderer.invoke('voice:wakeBackground', active),
  // Banco de pruebas, L1: la VM del laboratorio. La muestra se elige en un dialogo de main; aca solo viajan ids.
  labStatus: (): Promise<LabStatus> => ipcRenderer.invoke('lab:status'),
  labSamples: (): Promise<LabSample[]> => ipcRenderer.invoke('lab:samples'),
  labImportSample: (): Promise<{ ok: true; sample: LabSample } | { ok: false; error?: string; cancelled?: boolean }> => ipcRenderer.invoke('lab:importSample'),
  labRemoveSample: (sha256: string): Promise<{ ok: boolean }> => ipcRenderer.invoke('lab:removeSample', sha256),
  labRun: (sha256: string, request?: { ejecutar?: boolean; segundos?: number; redSimulada?: boolean }): Promise<LabCycleResult> => ipcRenderer.invoke('lab:run', sha256, request),
  labReports: (sha256?: string): Promise<LabReportSummary[]> => ipcRenderer.invoke('lab:reports', sha256),
  labReport: (id: string): Promise<LabReportRecord | null> => ipcRenderer.invoke('lab:report', id),
  labScreenshot: (name: string): Promise<string | null> => ipcRenderer.invoke('lab:screenshot', name),
  labManual: (sha256: string): Promise<{ ok: boolean; error?: string; cancelled?: boolean }> => ipcRenderer.invoke('lab:manual', sha256),
  labPrepareChat: (providerId?: string, modelId?: string): Promise<{ workspacePath: string }> => ipcRenderer.invoke('lab:prepareChat', { providerId, modelId }),
  onVoiceScreenLock: (callback: (event: { locked: boolean }) => void) => {
    const listener = (_event: IpcRendererEvent, data: { locked: boolean }) => callback(data)
    ipcRenderer.on('voice:screenLock', listener)
    return () => ipcRenderer.removeListener('voice:screenLock', listener)
  },
  onVoiceInstallProgress: (callback: (progress: VoiceInstallProgress | null) => void) => {
    const listener = (_event: IpcRendererEvent, data: VoiceInstallProgress | null) => callback(data)
    ipcRenderer.on('voice:installProgress', listener)
    return () => ipcRenderer.removeListener('voice:installProgress', listener)
  },
  voiceTranscribe: (wav: Uint8Array, partial: boolean): Promise<VoiceTranscribeResult> =>
    ipcRenderer.invoke('voice:transcribe', { wav, partial }),
  voiceCancelTranscription: (): Promise<{ ok: boolean }> => ipcRenderer.invoke('voice:cancelTranscription'),
  voiceSpeak: (text: string): Promise<VoiceSpeakResult> => ipcRenderer.invoke('voice:speak', text),
  voiceCancelSpeak: (): Promise<{ ok: boolean }> => ipcRenderer.invoke('voice:cancelSpeak'),
  // VZ2: resumen hablado de una respuesta larga (modelo barato; sin el, el renderer lee un extracto).
  voiceSummarize: (chatId: string, markdown: string): Promise<VoiceSummaryResult> => ipcRenderer.invoke('voice:summarize', { chatId, markdown }),
  voiceElevenLabsVoices: (): Promise<{ ok: true; voices: ElevenLabsVoice[] } | { ok: false; error: string }> =>
    ipcRenderer.invoke('voice:elevenlabsVoices'),

  // Q1 (docs/_experiments/cubic-interface/Q1.md): el chat de Q y la vista de su memoria (ipc-q.ts).
  qPrepare: (providerId?: string, modelId?: string): Promise<{ workspacePath: string }> =>
    ipcRenderer.invoke('q:prepare', { providerId, modelId }),
  qMemoryList: (): Promise<QMemoryItem[]> => ipcRenderer.invoke('q:memory:list'),
  qMemoryAdd: (text: string, kind: QMemoryKind): Promise<QMemoryResult<QMemoryItem>> => ipcRenderer.invoke('q:memory:add', { text, kind }),
  qMemoryUpdate: (id: string, text: string, kind: QMemoryKind): Promise<QMemoryResult<QMemoryItem>> =>
    ipcRenderer.invoke('q:memory:update', { id, text, kind }),
  qMemoryDelete: (id: string): Promise<QMemoryResult<boolean>> => ipcRenderer.invoke('q:memory:delete', id),
  qMemoryExport: (): Promise<{ ok: boolean; path?: string; cancelled?: boolean }> => ipcRenderer.invoke('q:memory:export'),
  onQMemoryChanged: (callback: () => void) => {
    const listener = (): void => callback()
    ipcRenderer.on('q:memory:changed', listener)
    return () => ipcRenderer.removeListener('q:memory:changed', listener)
  },

  // Fase Paneles-1: unica forma de llegar a las funciones de sesion -- ver
  // forPanel() arriba.
  forPanel
}

contextBridge.exposeInMainWorld('universalAgent', api)
