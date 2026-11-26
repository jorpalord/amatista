// Mensajeria entre ventanas, Paso 2: el motor que corre un turno real en
// OTRO panel desde el proceso main, y entrega el resultado al panel de
// origen. El mensaje se persiste como un mensaje de asistente normal, con
// el providerId/modelId/runtime reales de quien lo genero (mismos campos
// que ya usa cualquier mensaje guardado desde el flujo normal del
// renderer).
//
// Fase Paneles-1: todos los identificadores pasan de `windowId: number`
// (BrowserWindow.id) a `panelId: string` (crypto.randomUUID(), generado
// por el renderer) -- mismo cambio de tipo que ipc-agent.ts/runtime-state.ts.
import { randomUUID } from 'node:crypto'
import { findChatSessionByPanelAlias, findChatSessionByTitle, getChatSessionMeta, getChatTitle, saveChatMessage } from './chat-store'
import { isQChat, Q_CHAT_ID } from '../shared/q-assistant'
import { isLabChat } from '../shared/lab-assistant'
import { cancelSessionTurn, getSession, sendToChatWindow, sendToShell, sessionRegistry, waitForChatVisible } from './runtime-state'
import { runTurnForWindow, type RunTurnPayload } from './ipc-agent'
import type { CrossWindowMeta, ProviderType } from '../shared/types'

/** Fase Paneles-3: resultado real del handshake de auto-open+connect --
 *  objeto, no booleano (confirmado en la investigacion que
 *  requestSessionToolApproval(), el unico precedente real de "main pide
 *  algo al renderer y espera respuesta correlacionada", resuelve con un
 *  simple `boolean` porque una aprobacion ES sí/no -- este pedido necesita
 *  como minimo el `panelId` real que el renderer termino usando). */
export interface PanelOpenAndConnectResult {
  success: boolean
  panelId?: string
  error?: string
}

/** Fase Paneles-3: mapa de correlacion GLOBAL, a nivel de modulo -- NO
 *  dentro de `SessionRuntimeState` (a diferencia de `pendingToolApprovals`)
 *  porque el panel destino de este pedido TODAVIA NO EXISTE cuando se
 *  dispara -- no hay ninguna sesion real donde guardarlo. Confirmado en la
 *  investigacion (docs/_arch/verify_panels_scope.md, Paneles-3 Tarea 2)
 *  que `requestSessionToolApproval()` no es reusable tal cual por este
 *  mismo motivo. */
const pendingPanelOpenRequests = new Map<string, (result: PanelOpenAndConnectResult) => void>()

/**
 * Fase Paneles-3: timeout real, no arbitrario -- margen sobre el peor caso
 * YA MEDIDO en este codebase para "arrancar un proceso real y esperar un
 * handshake" (LSP cold-start, ~2.7-3.7s medido en frio, ver
 * docs/_arch/CONTRACT.md -> Fase 20; ese mismo numero base es la
 * justificacion de DIAGNOSTICS_WAIT_TIMEOUT_MS = 5000 en lsp-manager.ts).
 * Este flujo es una operacion equivalente o mas lenta, nunca mas rapida:
 * ademas de conectar un runtime real (Codex/Gemini pueden implicar
 * spawnear un proceso, igual que el language server; las conexiones API
 * son tipicamente rapidas pero no todos los runtimes lo son), agrega un
 * roundtrip de React completo ANTES de empezar (montar/reusar el panel)
 * que el timeout de LSP no tenia que cubrir. 8s = mas del doble del peor
 * caso medido de un solo componente de esta cadena (LSP), dejando margen
 * real para la suma de los 2 pasos (abrir + conectar), no solo uno.
 */
const PANEL_OPEN_AND_CONNECT_TIMEOUT_MS = 8000

/** Fase Paneles-3: resuelve el pedido pendiente -- llamado desde el
 *  handler IPC real (`panel:openAndConnectResponse`, ipc-agent.ts) cuando
 *  el renderer termina el handshake de 2 pasos (abrir via
 *  openChatInPanel() real + conectar). No-op si el `requestId` ya no esta
 *  pendiente (el timeout ya disparo, o una respuesta duplicada). */
export function resolvePanelOpenAndConnectRequest(requestId: string, result: PanelOpenAndConnectResult): void {
  const resolve = pendingPanelOpenRequests.get(requestId)
  if (!resolve) return
  pendingPanelOpenRequests.delete(requestId)
  resolve(result)
}

/** Fase Paneles-3: le pide al SHELL (App(), nunca a un panel puntual --
 *  ninguno existe todavia para este chat) que abra un panel real para
 *  `chatId` y lo conecte, y espera el resultado real o el timeout. Nunca
 *  escribe ningun estado de paneles el mismo -- delega 100% en el
 *  renderer, que a su vez tiene que pasar por openChatInPanel() real
 *  (confirmado en la investigacion como el UNICO punto que preserva la
 *  proteccion de no-duplicados; este modulo no tiene forma de forzarlo,
 *  solo de pedirlo y confiar en que quien implemente el listener de
 *  App() lo use, ver docs/_arch/verify_panels_scope.md Paneles-3 Tarea 4). */
function requestPanelOpenAndConnect(chatId: string, connect: boolean): Promise<PanelOpenAndConnectResult> {
  const requestId = randomUUID()
  return new Promise(resolve => {
    pendingPanelOpenRequests.set(requestId, resolve)

    // E1.1: `connect: false` = el chat ya tiene una sesion conectada en segundo plano; el renderer solo abre el
    // panel (sin connectAgent(), que empieza con disconnectSession() y le borraria hilo, confianza y modo plan).
    const sent = sendToShell('panel:openAndConnectRequest', { requestId, chatId, connect })
    if (!sent) {
      pendingPanelOpenRequests.delete(requestId)
      resolve({ success: false, error: 'No se pudo pedirle a la ventana que abra el panel (ventana no disponible).' })
      return
    }

    setTimeout(() => {
      if (!pendingPanelOpenRequests.has(requestId)) return
      pendingPanelOpenRequests.delete(requestId)
      resolve({ success: false, error: `El panel no confirmo conexion en ${PANEL_OPEN_AND_CONNECT_TIMEOUT_MS / 1000}s.` })
    }, PANEL_OPEN_AND_CONNECT_TIMEOUT_MS)
  })
}

/** Canal nuevo, deliberadamente NO reusa 'agent:event'. Investigado antes
 *  de elegir: handleAgentEvent() (App.tsx) esta armado enteramente
 *  alrededor de "esto es MI turno en curso" -- arranca/actualiza
 *  turnActive, acumula deltas por itemId, cierra el watchdog en
 *  turn/completed, decide agentState segun el tipo de evento, etc.
 *  Forzar un mensaje ya-completo por ese canal significaria fingir un
 *  ciclo de vida entero de turno (turn/started, deltas falsos,
 *  turn/completed) para un mensaje que en ESTE panel nunca corrio
 *  ningun turno propio -- alto riesgo de pisar el estado de un turno
 *  REAL que ese panel si tenga en vuelo. Canal separado, payload
 *  minimo: el StoredChatMessage ya persistido tal cual, el panel de
 *  origen no necesita reconstruir nada, solo mostrarlo. */
export const INCOMING_MESSAGE_CHANNEL = 'chat:incomingMessage'

export interface DeliverResultParams {
  originPanelId: string
  originChatId: string
  text: string
  providerId?: string
  modelId?: string
  runtime?: string
  /** Mensajeria entre ventanas, Paso 3, Tarea 4: presente SOLO cuando este
   *  mensaje llega via la tool send_to_window -- ver CrossWindowMeta
   *  (shared/types.ts). Un mensaje de un panel desconectando/eventos
   *  varios no persistidos por esta funcion nunca lo tiene. */
  crossWindow?: CrossWindowMeta
}

/** Mensajeria entre ventanas, Paso 2, Tarea 2: persiste el resultado de un
 *  turno cross-window como mensaje real (saveChatMessage, invocable
 *  directo desde main, confirmado en la investigacion previa -- sin pasar
 *  por el IPC chats:saveMessage) en el chat del panel de ORIGEN, y le
 *  avisa a ese panel que le llego un mensaje nuevo que no es de su
 *  propio turno. Devuelve el mensaje persistido tal cual quedo en SQLite
 *  -- mismo objeto que se manda por el canal, para que quien llame pueda
 *  confirmar sin tener que releer la base. */
export function deliverResultToOriginWindow(params: DeliverResultParams): ReturnType<typeof saveChatMessage> {
  const message = saveChatMessage({
    id: randomUUID(),
    chatId: params.originChatId,
    role: 'assistant',
    text: params.text,
    providerId: params.providerId,
    modelId: params.modelId,
    runtime: params.runtime,
    crossWindow: params.crossWindow
  })
  // F0 del rediseño de sesiones en segundo plano: `params.originPanelId`
  // ES, post-rekey, la MISMA identidad que `params.originChatId` (ambos
  // vienen del `chatId` de la sesion de origen en ipc-agent.ts -- ya no
  // hay un panelId FISICO distinto que capturar ahi). `sendToWindow()`
  // (a diferencia de sendToChatWindow(), a proposito NO usado aca -- este
  // canal sigue fuera de alcance de F0/buffer, ver comentario de
  // INCOMING_MESSAGE_CHANNEL) exige el panelId FISICO real para que el
  // filtro fijo del preload matchee -- se resuelve aca desde
  // session.visiblePanelId. Si el panel de origen ya no muestra ese chat
  // (cambio de chat mientras esperaba la respuesta cross-window), no hay
  // a quien entregarselo en vivo -- el mensaje ya quedo persistido arriba
  // igual, solo se pierde el aviso en tiempo real.
  // E1.5: por sendToChatWindow -- lleva numero de secuencia y, si el chat de origen no se ve, queda en su eventLog
  // (antes, sin panel visible, el aviso en vivo se perdia; el mensaje ya estaba guardado igual).
  sendToChatWindow(params.originChatId, INCOMING_MESSAGE_CHANNEL, message as unknown as Record<string, unknown>)
  return message
}

export interface SendMessageToWindowParams {
  destinationPanelId: string
  message: RunTurnPayload
  originPanelId: string
  originChatId: string
  /** Mensajeria entre ventanas, Paso 3: reenviado tal cual a
   *  deliverResultToOriginWindow() -- ver DeliverResultParams. */
  crossWindow?: CrossWindowMeta
  /** Q2: en vez de la respuesta completa, al chat de origen le llega esta tarjeta (la respuesta queda en el panel). */
  cardText?: string
}

/** Mensajeria entre ventanas, Paso 2, Tarea 3: el motor completo. Dispara
 *  un turno real en el panel destino (runTurnForWindow) y, cuando completa
 *  con texto real, entrega el resultado al panel de origen (Tarea 2). Si
 *  el turno no devuelve texto (cancelado sin texto parcial, por ejemplo)
 *  no entrega nada -- no tiene sentido persistir un mensaje vacio. */
export async function sendMessageToWindow(params: SendMessageToWindowParams): Promise<{ fullText: string } | null> {
  const result = await runTurnForWindow(params.destinationPanelId, params.message)
  if (!result.success || !result.text) return null

  const destinationSession = getSession(params.destinationPanelId)
  deliverResultToOriginWindow({
    originPanelId: params.originPanelId,
    originChatId: params.originChatId,
    text: params.cardText ?? result.text,
    providerId: destinationSession.provider?.id,
    modelId: destinationSession.model?.id,
    runtime: destinationSession.activeRuntime ?? undefined,
    crossWindow: params.crossWindow
  })
  return { fullText: result.text }
}

/** Fase Paneles-1, CASO ESPECIAL: reemplaza resolveOrOpenWindowForChat()
 *  (Paso 3, que llamaba createAppWindow() para abrir una BrowserWindow
 *  nueva cuando el destino no estaba abierto en ninguna). Bajo el modelo
 *  de paneles, main YA NO PUEDE "abrir un panel nuevo" -- un panel es un
 *  nodo del arbol de React de la UNICA pagina que ya existe, no algo que
 *  main pueda crear con un constructor. Abrir uno desde main real
 *  requeriria un handshake asincrono con el renderer (pedir, esperar a que
 *  el renderer lo monte y se registre) -- eso es Paneles-3, sin diseñar
 *  todavia (ver docs/_arch/verify_panels_scope.md, Parte C).
 *
 *  REGRESION TEMPORAL CONOCIDA, documentada, no silenciosa: por ahora, el
 *  UNICO destino alcanzable es un chat que YA tiene un panel conectado EN
 *  VIVO -- se busca escaneando `sessionRegistry` directo (el propio
 *  `activeChatId` de cada sesion), sin ningun registro aparte. El registro
 *  que existia para esto (`WindowEntry.chatId`, actualizado via
 *  `window:setActiveChatId`, el entregable de Mensajeria Paso 1) se retiro
 *  en esta misma fase por depender de `windowRegistry` (ver Tarea 5) -- no
 *  hay reemplazo funcional todavia, asi que esta busqueda puede no
 *  encontrar un panel que el usuario SI tiene abierto si cambio de chat
 *  dentro de esa sesion sin reconectar (`session.activeChatId` solo se
 *  actualiza en `agent:connect`, no en cada cambio de chat en pantalla --
 *  mismo caveat que ya existia antes de esta fase, no introducido aca).
 *
 *  El guard viejo de "provider_id/model_id NULL en la DB" (Paso 3) queda
 *  SUBSUMIDO por este: sin auto-apertura, lo unico que importa es si hay
 *  un panel EN VIVO conectado a ese chat ahora mismo -- un chat con
 *  provider/model persistidos de un turno viejo pero sin ningun panel
 *  conectado hoy es, de todas formas, inalcanzable. */
function findConnectedVisibleChat(chatId: string): string | null {
  // Desde F0 sessionRegistry se indexa por chatId: lo que devuelve es el chatId del destino (la clave con la que
  // runTurnForWindow()/getSession() lo encuentran), no un panel fisico.
  for (const [registryChatId, session] of sessionRegistry) {
    // F0 del rediseño de sesiones en segundo plano: se agrega el chequeo
    // de session.visiblePanelId a proposito -- sin el, esto encontraria
    // CUALQUIER chat con una sesion viva, incluidos los que corren en
    // segundo plano sin ningun panel mostrandolos, adelantando sin querer
    // la orquestacion cross-chat hacia sesiones en background (F2,
    // explicitamente fuera de alcance de F0 todavia). send_to_window sigue
    // exigiendo un panel VISIBLE como destino, mismo criterio que antes de
    // este rediseño.
    if (session.activeChatId === chatId && session.activeRuntime && session.visiblePanelId) return registryChatId
  }
  return null
}

export interface SendToWindowByTitleParams {
  originPanelId: string
  destinationTitle: string
  message: string
}

export type SendToWindowByTitleResult =
  | { ok: true; text: string }
  | { ok: false; error: string }

/** Mensajeria entre ventanas, Paso 3 (ajustada para el CASO ESPECIAL de
 *  Paneles-1): orquesta todo lo que la tool send_to_window necesita
 *  DESPUES de que ya se aprobo el envio (tool-registry.ts llama a
 *  ctx.confirm() ANTES de invocar esto -- esta funcion nunca vuelve a
 *  pedir aprobacion). */
export async function sendToWindowByTitle(params: SendToWindowByTitleParams): Promise<SendToWindowByTitleResult> {
  const originSession = getSession(params.originPanelId)
  if (!originSession.activeChatId) {
    return { ok: false, error: 'La ventana de origen no tiene un chat activo para recibir la respuesta.' }
  }
  // E3.0 (docs/_arch/evolucion/CONTRACT_E3_PARALELISMO_AISLADO.md, H6): la senal del turno de ORIGEN, tomada al
  // empezar (la de ESTE turno). Cancelar el origen cancela el turno que se despacho en el destino.
  const originSignal = originSession.turnAbortSignal?.signal
  if (originSignal?.aborted) return { ok: false, error: CANCELLED_BEFORE_DISPATCH }

  // Feature "Panel N": si `destinationTitle` es un alias corto ("Panel 2",
  // "2", "principal", "1"), se resuelve PRIMERO contra el mismo grupo de
  // workspace que el chat de ORIGEN (originSession.activeWorkspace, ya
  // seteado por agent:connect -- mismo valor real que el workspace_path
  // guardado del chat, sin round-trip nuevo al renderer). Si el alias no
  // matchea ningun patron, o no hay match dentro del grupo, cae al camino
  // existente de titulo exacto -- sin cambio de comportamiento previo.
  const match =
    (originSession.activeWorkspace
      ? findChatSessionByPanelAlias(params.destinationTitle, originSession.activeWorkspace)
      : null) ?? findChatSessionByTitle(params.destinationTitle)
  if (!match) {
    return { ok: false, error: `No existe ningun chat con el titulo "${params.destinationTitle}".` }
  }
  // UI Paso 1: proteccion de auto-envio -- en el punto MAS TEMPRANO posible
  // (recien se conoce match.id, ningun efecto secundario disparado
  // todavia). Comparacion de chatId, no de titulo -- mismo chat puede
  // tener duplicados de titulo (findChatSessionByTitle() ya resuelve al
  // mas reciente), asi que comparar por id es la unica forma correcta de
  // detectar "es MI propio chat".
  if (match.id === originSession.activeChatId) {
    return { ok: false, error: 'No podes mandarte un mensaje a tu propio chat.' }
  }
  return dispatchToChat(params.originPanelId, match, params.destinationTitle, params.message, null)
}

export type DelegateFromQResult = { ok: true; text: string; title: string } | { ok: false; error: string }

/**
 * Q2 (docs/_experiments/cubic-interface/Q2.md): Q le pasa un pedido a un chat del taller, por id (Q no tiene workspace
 * ni alias de panel). Mismo camino que send_to_window (abrir y conectar si hace falta, cancelar en cascada si Q cancela),
 * pero al chat de Q no le llega la respuesta completa: una tarjeta con el enlace al panel, y Q la resume. La aprobacion
 * se pidio antes (q_delegar): esto nunca vuelve a preguntar.
 */
export async function delegateFromQ(params: { destinationChatId: string; message: string }): Promise<DelegateFromQResult> {
  const originSession = getSession(Q_CHAT_ID)
  if (!isQChat(originSession.activeChatId)) return { ok: false, error: 'Q no esta conectado.' }
  if (originSession.turnAbortSignal?.signal.aborted) return { ok: false, error: CANCELLED_BEFORE_DISPATCH }
  if (isQChat(params.destinationChatId)) return { ok: false, error: 'Q no se delega a si mismo.' }
  if (isLabChat(params.destinationChatId)) return { ok: false, error: 'El analista del laboratorio no recibe pedidos de otros chats.' }
  const match = getChatSessionMeta(params.destinationChatId)
  if (!match) return { ok: false, error: 'Ese chat del taller ya no existe.' }
  const result = await dispatchToChat(Q_CHAT_ID, match, match.title, params.message, `Respuesta completa en «${match.title}».`)
  return result.ok ? { ok: true, text: result.text, title: match.title } : result
}

/** Lo comun a send_to_window y a Q: abrir y conectar el destino si hace falta, correr el turno y entregar el resultado.
 *  `cardText` (Q2): al origen le llega esa tarjeta, con el enlace al chat destino, en vez de la respuesta completa. */
async function dispatchToChat(
  originPanelId: string,
  match: { id: string; providerId?: string; modelId?: string },
  destinationTitle: string,
  messageText: string,
  cardText: string | null
): Promise<SendToWindowByTitleResult> {
  const params = { destinationTitle, message: messageText }
  const originSession = getSession(originPanelId)
  const originChatId = originSession.activeChatId
  if (!originChatId) return { ok: false, error: 'La ventana de origen no tiene un chat activo para recibir la respuesta.' }
  const originSignal = originSession.turnAbortSignal?.signal

  // Fase Paneles-3: reemplaza el CASO ESPECIAL de Paneles-1 (fallo limpio
  // incondicional cuando no hay panel conectado en vivo) por un intento
  // real de auto-open+connect ANTES de rendirse. `findConnectedVisibleChat`
  // sigue siendo el camino feliz (destino ya conectado, cero espera).
  //
  // E1.1 (docs/_arch/evolucion/CONTRACT_E1_EJECUCION_CONFIABLE.md §2.5, §3.7): la clave de la sesion destino es
  // SIEMPRE el chatId. Antes, tras la auto-apertura se usaba el id del panel FISICO que devuelve el renderer:
  // getSession(panelId) creaba una sesion vacia y el turno fallaba con "Agente no conectado.".
  let targetChatId = findConnectedVisibleChat(match.id)

  if (!targetChatId) {
    // E1.1: un destino ya conectado en segundo plano (sin panel) no se reconecta. La conexion automatica del panel
    // empieza con disconnectSession(), que cortaria un turno en curso y borraria hilo/confianza/modo plan.
    const background = sessionRegistry.get(match.id)
    const reuseBackground = Boolean(background?.activeRuntime)
    if (reuseBackground && background!.turnInFlight) {
      return {
        ok: false,
        error:
          `El chat "${params.destinationTitle}" esta trabajando en segundo plano (tiene un turno en curso). ` +
          'Espera a que termine antes de mandarle otro mensaje.'
      }
    }

    // El guard de "nunca usado" (Paso 3 original, subsumido por Paneles-1
    // -- restaurado aca explicito): si el chat destino no tiene provider/
    // modelo conocido, no hay CON QUE conectarlo -- fallar limpio de una,
    // sin gastar el timeout del handshake en un pedido que no puede tener
    // exito nunca. No aplica si ya tiene una sesion conectada.
    if (!reuseBackground && (!match.providerId || !match.modelId)) {
      return {
        ok: false,
        error:
          `El chat "${params.destinationTitle}" nunca se uso (no tiene un modelo configurado) -- ` +
          'no se puede auto-conectar. Abrilo vos y elegi un modelo primero.'
      }
    }

    const autoOpen = await requestPanelOpenAndConnect(match.id, !reuseBackground)
    if (!autoOpen.success || !autoOpen.panelId) {
      return {
        ok: false,
        error:
          `El chat "${params.destinationTitle}" no estaba abierto en ningun panel activo, ` +
          `y no se pudo abrir automaticamente: ${autoOpen.error ?? 'motivo desconocido'}.`
      }
    }
    // Con `connect: false` el renderer responde apenas abre el panel; el panel queda mostrando el chat recien
    // cuando su agent:attach llega a main. Se espera ese momento (por evento) antes de despachar.
    if (!(await waitForChatVisible(match.id, PANEL_OPEN_AND_CONNECT_TIMEOUT_MS))) {
      return { ok: false, error: `Se abrio un panel para "${params.destinationTitle}", pero no llego a mostrar el chat a tiempo.` }
    }
    if (!sessionRegistry.get(match.id)?.activeRuntime) {
      return { ok: false, error: `Se abrio el chat "${params.destinationTitle}", pero su agente no quedo conectado.` }
    }
    targetChatId = match.id
  }

  const destinationSession = getSession(targetChatId)
  const providerType: ProviderType | undefined = destinationSession.provider?.type

  // E3.0 (H6): lo que tardo la apertura del panel pudo coincidir con una cancelacion del origen: no se despacha nada.
  if (originSignal?.aborted) return { ok: false, error: CANCELLED_BEFORE_DISPATCH }
  const destinationChatId = targetChatId
  let dispatchSettled = false
  const onOriginAbort = (): void => { void cancelDestinationTurn(destinationChatId, () => dispatchSettled) }
  originSignal?.addEventListener('abort', onOriginAbort, { once: true })

  try {
    const delivered = await sendMessageToWindow({
      destinationPanelId: targetChatId,
      originPanelId,
      originChatId,
      message: {
        text: params.message,
        chatId: match.id,
        providerId: destinationSession.provider?.id ?? '',
        modelId: destinationSession.model?.id ?? '',
        sandbox: 'workspace-write',
        // E1.4: main guarda el pedido en el chat destino, marcado con el chat que lo mando.
        injectedBy: { fromLabel: getChatTitle(originChatId) ?? 'otro chat' }
      },
      crossWindow: {
        direction: 'received',
        windowLabel: params.destinationTitle,
        providerType,
        ...(cardText ? { chatId: match.id } : {})
      },
      ...(cardText ? { cardText } : {})
    })
    if (originSignal?.aborted) {
      return { ok: false, error: `Cancelado: se cancelo el turno que mando el mensaje, y con el el turno en "${params.destinationTitle}".` }
    }
    if (!delivered) {
      return { ok: false, error: 'El turno en la ventana destino no devolvio texto (pudo haberse cancelado).' }
    }
    return { ok: true, text: delivered.fullText }
  } catch (error) {
    return { ok: false, error: `Fallo el turno en la ventana destino: ${error instanceof Error ? error.message : String(error)}` }
  } finally {
    dispatchSettled = true
    originSignal?.removeEventListener('abort', onOriginAbort)
  }
}

const CANCELLED_BEFORE_DISPATCH = 'Cancelado: se cancelo el turno que mandaba el mensaje; no se mando nada.'

/** E3.0 (H6): cancela el turno despachado en el destino. En sus primeros instantes el runtime todavia no instalo su
 *  forma de cortar (cancelSessionTurn devuelve false): se reintenta hasta lograrlo o hasta que el despacho termine. */
async function cancelDestinationTurn(chatId: string, dispatchSettled: () => boolean): Promise<void> {
  while (!dispatchSettled()) {
    if (cancelSessionTurn(chatId)) return
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}
