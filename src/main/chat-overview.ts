// Espacio cubico, K3 (docs/_experiments/cubic-interface/DISENO_V2_PANELES_Y_XR.md, D2 y §4.1): el adaptador de datos de
// las caras de arriba y abajo. Lee lo que ya existe y no depende del cubo (sirve igual para otro dispositivo):
// - la lista de `todo_write` del chat (chat_sessions.todos);
// - el resumen y los temas de la compactacion (chat_sessions.summary / structured_memory);
// - la conexion y los permisos de su sesion, si la hay.
// Solo lectura, y nunca secretos: de la conexion salen el nombre del proveedor y del modelo y el tipo de autenticacion,
// jamas la API key ni el endpoint.
import type { ChatOverview } from '../shared/types'
import { getChatSummaryState, getTodos } from './chat-store'
import { sessionRegistry } from './runtime-state'

export function chatOverview(chatId: string): ChatOverview {
  const summary = getChatSummaryState(chatId)
  // sessionRegistry.get, no getSession(): mirar un chat no le crea una sesion (el registro esta acotado).
  const session = sessionRegistry.get(chatId)
  const connected = Boolean(session?.activeRuntime)
  return {
    chatId,
    todos: getTodos(chatId),
    memory: summary ? { summary: summary.summary, topics: summary.topics } : null,
    system: {
      hasSession: Boolean(session),
      connected,
      runtime: session?.activeRuntime ?? null,
      providerName: connected ? session?.provider?.name ?? null : null,
      modelName: connected ? session?.model?.displayName || session?.model?.model || null : null,
      authMode: connected ? session?.provider?.authMode ?? null : null,
      workspace: session?.activeWorkspace ?? null,
      sandbox: session ? session.sandbox : null,
      planMode: { active: session?.planModeActive ?? false, enforced: session?.planModeEnforced ?? false },
      toolTrust: session?.toolTrustSession ?? false,
      computerUse: session?.computerUseActive ?? false,
      browserControl: session?.browserControlActive ?? false,
      turnInFlight: session?.turnInFlight ?? false
    }
  }
}
