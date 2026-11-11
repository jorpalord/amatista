// Canales IPC de persistencia de chats (delegan directo a chat-store.ts).
import { ipcMain } from 'electron'
import {
  deleteChatMessagesFrom,
  deleteChatSession,
  ensureChatSession,
  getChatMessageCreatedAt,
  listDeletedChatSessions,
  loadChatSnapshot,
  purgeChatSession,
  renameChatSession,
  restoreChatSession,
  saveChatMessage
} from './chat-store'
import { cancelTurnAndWait, sessionRegistry } from './runtime-state'
import { discardRunsSince, purgeTasklessRunEvents } from './run-store'
import type { ChatAttachment, ConversationRole } from '../shared/types'

/** E1.6: cuanto se espera a que termine el turno cancelado antes de borrar (despues se descarta igual). */
const REWRITE_TURN_WAIT_MS = 10_000

/**
 * E1.6 (docs/_arch/evolucion/CONTRACT_E1_EJECUCION_CONFIABLE.md §3.2, regla 6): editar o regenerar. Antes se borraba
 * en el acto: si el chat tenia un turno en curso, su texto parcial (que guarda main) podia llegar DESPUES del borrado
 * y volver a insertar un mensaje pasado el punto de edicion. Ahora: se cancela el turno de ese chat y se espera a que
 * termine (como mucho `waitMs`); si no termina, se lo descarta (lo que intente guardar despues se ignora). Recien
 * entonces se borra, y las ejecuciones que pudieron escribir desde ese punto quedan marcadas `run_discarded`.
 */
export async function deleteMessagesFromStoppingTurn(
  chatId: string,
  fromMessageId: string,
  waitMs: number = REWRITE_TURN_WAIT_MS
): Promise<{ success: boolean; turnStillRunning: boolean }> {
  const cutoff = getChatMessageCreatedAt(chatId, fromMessageId)
  const settled = await cancelTurnAndWait(chatId, waitMs)
  if (!settled) {
    const session = sessionRegistry.get(chatId)
    if (session) {
      session.currentRunDiscarded = true
      session.currentOutput?.discard()
    }
  }
  deleteChatMessagesFrom(chatId, fromMessageId)
  if (cutoff) discardRunsSince(chatId, cutoff, fromMessageId)
  return { success: true, turnStillRunning: !settled }
}

export function registerChatsIpc(): void {
  ipcMain.handle('chats:load', () => loadChatSnapshot())

  ipcMain.handle('chats:ensureSession', (_event, payload: {
    id: string
    title: string
    workspacePath?: string
    workspaceName?: string
    providerId?: string
    modelId?: string
    runtime?: string
    parentChatId?: string
    personaText?: string
  }) => ensureChatSession(payload))

  ipcMain.handle('chats:renameSession', (_event, payload: { chatId: string; title: string }) => {
    renameChatSession(payload.chatId, payload.title)
    return { success: true }
  })

  ipcMain.handle('chats:deleteSession', (_event, chatId: string) => {
    deleteChatSession(chatId)
    return { success: true }
  })

  // Papelera real (soft-delete): restaurar vuelve deleted_at a NULL,
  // purgar es el DELETE real (unico punto donde dispara el FK cascade de
  // mensajes/adjuntos) -- ver comentarios de las 3 funciones en chat-store.ts.
  ipcMain.handle('chats:restoreSession', (_event, chatId: string) => {
    restoreChatSession(chatId)
    return { success: true }
  })

  ipcMain.handle('chats:purgeSession', (_event, chatId: string) => {
    purgeChatSession(chatId)
    return { success: true }
  })

  ipcMain.handle('chats:listDeleted', () => listDeletedChatSessions())

  ipcMain.handle('chats:saveMessage', (_event, payload: {
    id: string
    chatId: string
    role: ConversationRole
    text: string
    attachments?: ChatAttachment[]
    providerId?: string
    modelId?: string
    runtime?: string
    toolSteps?: string[]
  }) => saveChatMessage(payload))

  ipcMain.handle('chats:deleteMessagesFrom', (_event, payload: { chatId: string; fromMessageId: string }) =>
    deleteMessagesFromStoppingTurn(payload.chatId, payload.fromMessageId))

  // E2.2 (decision del usuario, contrato E2 §7.3): purga manual del registro interno de los turnos sin tarea ya
  // terminados (la automatica, a los 30 dias, corre al arrancar). Los mensajes del chat no se tocan.
  ipcMain.handle('runs:purgeTaskless', () => purgeTasklessRunEvents(0))
}
