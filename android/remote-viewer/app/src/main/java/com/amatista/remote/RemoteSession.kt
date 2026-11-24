package com.amatista.remote

import android.Manifest
import android.annotation.SuppressLint
import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.util.Base64
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URLEncoder
import java.security.MessageDigest
import java.security.SecureRandom
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.UUID

/** E5.3: `connected` = el chat tiene un agente conectado en la PC (solo a esos se les puede escribir). */
data class ChatSummary(val id: String, val title: String, val project: String?, val updatedAt: String, val connected: Boolean = false)
/** E5.3: `fromPhone` = nombre del telefono que lo mando (null si se escribio en la PC). */
data class ChatMessage(val id: String, val role: String, val text: String, val createdAt: String, val attachments: List<String>, val fromPhone: String? = null)

/**
 * E5.3: un mensaje escrito en el telefono, hasta que la PC lo acepta. `clientRequestId` se crea UNA vez y viaja igual
 * en cada reintento: si la PC ya lo habia recibido (se corto la conexion antes de la respuesta), lo reconoce y no lo
 * manda dos veces. `failed` = la PC lo rechazo sin mandarlo (chat ocupado, no conectado...): Reintentar o Descartar.
 */
data class OutboxItem(val clientRequestId: String, val chatId: String, val text: String, val createdAt: Long, val failed: Boolean = false, val error: String? = null,
                      /** El ultimo intento no llego a la PC (sin conexion): se reintenta solo, con el mismo id. */
                      val waitingNetwork: Boolean = false)
/** E5.2: `runId` = la ejecucion en curso; cancelar la exige (una cancelacion tardia nunca corta un turno nuevo). */
data class ActivityInfo(val title: String, val startedAt: Long, val runId: String? = null)
data class LiveTurn(val text: String = "", val status: String? = null, val running: Boolean = true)

/** E5.2: lo que la PC dice de este telefono (GET /api/v1/me). */
data class MeInfo(val scopes: List<String>, val controlEnabled: Boolean, val controlExpiresAt: String?, val keyProtection: String?) {
    val hasControl: Boolean get() = "control" in scopes
}
data class TaskSummary(val id: String, val title: String, val evidenceState: String, val updatedAt: String)
/** E5.5: una aprobacion pendiente, con su detalle (sin rutas locales ni secretos: los saca la PC). `canApprove` lo
 *  decide la PC (lista blanca); rechazar se puede siempre. */
data class ApprovalView(val id: String, val source: String, val kind: String, val title: String, val detail: String,
                        val canApprove: Boolean, val onlyAtPc: String?)

/** E5.4: un criterio con su procedimiento ya en texto (comando, diagnosticos o instrucciones, limpios en la PC). */
data class CriterionView(val id: String, val text: String, val required: Boolean, val procedure: String)
// E5.6: procedimientos de Windows verificables de un chat (solo los marcados remotos) y sus ultimos resultados.
data class ProcedureView(val name: String, val description: String, val inputs: List<Pair<String, String>>, val preconditions: List<String>,
                         val verify: List<String>, val actions: List<String>, val verifyWaitSeconds: Int)
data class ProcedureCheckInfo(val phase: String, val label: String, val outcome: String, val detail: String)
data class ProcedureRunInfo(val runId: String, val name: String, val status: String, val reason: String, val startedAt: String, val endedAt: String,
                            val actionsDone: Int, val actionsTotal: Int, val checks: List<ProcedureCheckInfo>)
data class ProceduresState(val connected: Boolean, val runningRunId: String?, val procedures: List<ProcedureView>, val runs: List<ProcedureRunInfo>)
/** Un pedido de iniciar: el `clientRequestId` se crea UNA vez; si no se supo la respuesta, reintentar lo reusa y la PC no
 *  corre el procedimiento dos veces. */
data class ProcedureRequest(val chatId: String, val name: String, val inputs: Map<String, String>, val clientRequestId: String,
                            val sending: Boolean = true, val unknown: Boolean = false)
/** Decision 12: un pedido de panico. El id se crea UNA vez; reintentar lo reusa y la PC no detiene nada dos veces. */
data class PanicRequest(val clientRequestId: String, val sending: Boolean = true, val unknown: Boolean = false)
/** E5.4: una ejecucion de la tarea: cambios (archivos relativos al workspace) y resultados (consumo, errores, notas). */
data class RunView(
    val id: String, val lifecycle: String, val startedAt: String, val endedAt: String?, val engine: String, val usage: String, val tools: String,
    val approvals: String, val changedFiles: Int, val changedPaths: List<String>, val workspace: String?, val errors: List<String>,
    val error: String?, val notes: List<Pair<String, String>>
)
/** E5.4: una comprobacion con su salida (sin rutas locales ni secretos: los saca la PC). */
data class CheckView(val id: String, val criterionId: String, val status: String, val exitCode: Int?, val at: String, val obsolete: Boolean, val output: String?)
data class TaskView(
    val id: String, val title: String, val objective: String, val evidenceState: String, val constraints: List<String>,
    val criteria: List<CriterionView>, val runs: List<RunView>, val checks: List<CheckView>, val gaps: Int,
    /** La version del trabajo que se reviso: Aceptar la manda y la PC rechaza si cambio. */
    val lastChangeAt: String?, val workspaceNames: List<String>, val acceptedAt: String?, val acceptedSource: String?,
    val acceptanceStale: Boolean,
    /** La PC manda los detalles de E5.4; una PC anterior solo el estado. */
    val detailed: Boolean
)

sealed interface ControlPhase {
    data object Idle : ControlPhase
    data object Requesting : ControlPhase
    data class AwaitingConfirmation(val sas: String) : ControlPhase
    data class Failed(val message: String) : ControlPhase
}

sealed interface Phase {
    data object Unpaired : Phase
    data class Verifying(val detail: String) : Phase
    data class AwaitingConfirmation(val sas: String) : Phase
    data class Failed(val message: String) : Phase
    data object Paired : Phase
}

enum class LinkState { STOPPED, CONNECTING, CONNECTED, RECONNECTING, PIN_MISMATCH, REVOKED }

/**
 * Estado del visor + la conexion con la PC. Un solo objeto para la app y el servicio en segundo plano.
 * Lectura: el emparejamiento, GET /api/v0/chats, GET /api/v0/projects, el stream GET /api/v0/events (CONTRACT.md §8 de
 * la PC) y, desde E5.2, GET /api/v1/me y las tareas. Lo unico que cambia algo en la PC es Detener (E5.2), y solo con el
 * scope `control`: pedido firmado con la clave del Keystore y el runId de la ejecucion en curso.
 */
@SuppressLint("StaticFieldLeak") // guarda el applicationContext, nunca una Activity
object RemoteSession {
    private lateinit var context: Context
    private lateinit var store: SecureStore
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private var streamJob: Job? = null
    private var refreshJob: Job? = null

    private val _phase = MutableStateFlow<Phase>(Phase.Unpaired)
    val phase: StateFlow<Phase> = _phase
    private val _link = MutableStateFlow(LinkState.STOPPED)
    val link: StateFlow<LinkState> = _link
    private val _chats = MutableStateFlow<List<ChatSummary>>(emptyList())
    val chats: StateFlow<List<ChatSummary>> = _chats
    private val _messages = MutableStateFlow<Map<String, List<ChatMessage>>>(emptyMap())
    val messages: StateFlow<Map<String, List<ChatMessage>>> = _messages
    private val _projects = MutableStateFlow<List<String>>(emptyList())
    val projects: StateFlow<List<String>> = _projects
    private val _activity = MutableStateFlow<Map<String, ActivityInfo>>(emptyMap())
    val activity: StateFlow<Map<String, ActivityInfo>> = _activity
    private val _live = MutableStateFlow<Map<String, LiveTurn>>(emptyMap())
    val live: StateFlow<Map<String, LiveTurn>> = _live
    private val _approvals = MutableStateFlow<Map<String, String>>(emptyMap())
    val approvals: StateFlow<Map<String, String>> = _approvals
    /** E5.5: las pendientes de cada chat con su detalle (solo con control) y las que se estan respondiendo. */
    private val _pendingApprovals = MutableStateFlow<Map<String, List<ApprovalView>>>(emptyMap())
    val pendingApprovals: StateFlow<Map<String, List<ApprovalView>>> = _pendingApprovals
    private val _answering = MutableStateFlow<Set<String>>(emptySet())
    val answering: StateFlow<Set<String>> = _answering
    /** E5.6: los procedimientos remotos de cada chat abierto, y el pedido de iniciar de cada chat (en vuelo o sin respuesta). */
    private val _procedures = MutableStateFlow<Map<String, ProceduresState>>(emptyMap())
    val procedures: StateFlow<Map<String, ProceduresState>> = _procedures
    private val _procedureRequests = MutableStateFlow<Map<String, ProcedureRequest>>(emptyMap())
    val procedureRequests: StateFlow<Map<String, ProcedureRequest>> = _procedureRequests
    /** Decision 12: el ultimo pedido de panico (en vuelo o sin respuesta, para reintentarlo con el MISMO id) y su aviso. */
    private val _panicRequest = MutableStateFlow<PanicRequest?>(null)
    val panicRequest: StateFlow<PanicRequest?> = _panicRequest
    private val _panicNotice = MutableStateFlow<String?>(null)
    val panicNotice: StateFlow<String?> = _panicNotice
    private val _flags = MutableStateFlow<Map<String, String>>(emptyMap())
    val flags: StateFlow<Map<String, String>> = _flags
    private val _keyProtection = MutableStateFlow<String?>(null)
    val keyProtection: StateFlow<String?> = _keyProtection
    // E5.2
    private val _me = MutableStateFlow<MeInfo?>(null)
    val me: StateFlow<MeInfo?> = _me
    private val _control = MutableStateFlow<ControlPhase>(ControlPhase.Idle)
    val control: StateFlow<ControlPhase> = _control
    private val _tasks = MutableStateFlow<List<TaskSummary>?>(null)
    val tasks: StateFlow<List<TaskSummary>?> = _tasks
    private val _task = MutableStateFlow<TaskView?>(null)
    val task: StateFlow<TaskView?> = _task
    /** E5.4: lo que paso con el ultimo pedido sobre la tarea abierta (aceptar, actualizar). */
    private val _taskNotice = MutableStateFlow<String?>(null)
    val taskNotice: StateFlow<String?> = _taskNotice
    private val _notices = MutableStateFlow<Map<String, String>>(emptyMap())
    val notices: StateFlow<Map<String, String>> = _notices
    /** Hora de la PC menos la del telefono: la firma lleva la hora y la PC la acepta con ±2 min. */
    @Volatile private var clockOffsetMs = 0L
    // E5.3
    private val _outbox = MutableStateFlow<List<OutboxItem>>(emptyList())
    val outbox: StateFlow<List<OutboxItem>> = _outbox
    private val sendMutex = Mutex()
    private val outboxLock = Any()
    private var outboxRetryJob: Job? = null
    @Volatile private var outboxBackoffMs = 2_000L
    /** Solo depuracion (verificacion en el emulador): la proxima respuesta de la PC a un envio se descarta, como si la
     *  conexion se cortara justo despues de que la PC lo recibio. */
    @Volatile var loseNextSendResponse = false

    fun init(appContext: Context) {
        if (::context.isInitialized) return
        context = appContext.applicationContext
        store = SecureStore(context)
        createChannels()
        if (store.pairing() != null && store.token() != null) {
            _phase.value = Phase.Paired
            _keyProtection.value = runCatching { store.keyProtection() }.getOrNull()
            _outbox.value = loadOutbox()
        }
    }

    fun pairedPc(): SecureStore.Pairing? = store.pairing()

    // ---------------------------------------------------------------- emparejamiento
    fun startPairing(link: PairingLink, deviceName: String) {
        scope.launch {
            try {
                _phase.value = Phase.Verifying("Verificando el certificado de la PC…")
                Log.i(TAG, "EMPAREJAR: QR leido -> ${link.host}:${link.port}, pin ${link.pin}")
                val transport = PinnedTransport(link.host, link.port, link.pin)
                // El primer pedido ya va por TLS con el pin: si el certificado no es el del QR, el handshake falla
                // y el codigo de un solo uso nunca sale del telefono.
                val body = JSONObject().put("code", link.code).put("deviceName", deviceName).toString()
                val (code, text) = transport.request("POST", "/api/v0/pair", body = body)
                if (code != 200) {
                    _phase.value = Phase.Failed("La PC rechazo el codigo (${JSONObject(text).optString("error", "HTTP $code")}). Pedi un QR nuevo.")
                    return@launch
                }
                val answer = JSONObject(text)
                val secret = answer.getString("pairingSecret")
                val sas = answer.getString("sas")
                Log.i(TAG, "EMPAREJAR: codigo aceptado, 6 digitos = $sas -- esperando confirmacion en la PC")
                _phase.value = Phase.AwaitingConfirmation(sas)
                val deadline = System.currentTimeMillis() + 150_000
                while (System.currentTimeMillis() < deadline) {
                    delay(1_500)
                    val (pc, pt) = transport.request("GET", "/api/v0/pair/status", mapOf("Authorization" to "Pairing $secret"))
                    val status = if (pc == 200) JSONObject(pt).optString("status") else "unknown"
                    when (status) {
                        "awaiting-confirmation" -> continue
                        "approved" -> {
                            val result = JSONObject(pt)
                            val token = result.getString("token")
                            store.savePairing(SecureStore.Pairing(link.host, link.port, link.pin, result.getString("deviceId")), token)
                            _keyProtection.value = runCatching { store.keyProtection() }.getOrNull()
                            if (BuildConfig.DEBUG) Log.d(TAG, "EMPAREJAR: token guardado cifrado; sha256 del token = ${sha256Hex(token).take(16)}…")
                            Log.i(TAG, "EMPAREJAR: confirmado en la PC. Clave del Keystore: ${_keyProtection.value}")
                            _phase.value = Phase.Paired
                            refreshChats()
                            runCatching { refreshMe() }
                            startStream()
                            return@launch
                        }
                        "rejected" -> { _phase.value = Phase.Failed("La PC rechazo el emparejamiento."); return@launch }
                        else -> { _phase.value = Phase.Failed("La solicitud vencio o no existe. Pedi un QR nuevo."); return@launch }
                    }
                }
                _phase.value = Phase.Failed("No se confirmo a tiempo en la PC. Pedi un QR nuevo.")
            } catch (e: Exception) {
                if (PinnedTransport.isPinMismatch(e)) {
                    _phase.value = Phase.Failed("El certificado de la PC NO coincide con el del QR. No se envio nada.")
                } else {
                    Log.w(TAG, "EMPAREJAR fallo: ${e.javaClass.simpleName}: ${e.message}")
                    _phase.value = Phase.Failed("No se pudo conectar con la PC (${e.javaClass.simpleName}). ¿Estan en la misma red Wi-Fi?")
                }
            }
        }
    }

    fun resetPairingError() {
        if (_phase.value is Phase.Failed) _phase.value = Phase.Unpaired
    }

    // ---------------------------------------------------------------- lecturas (los 2 endpoints permitidos)
    private fun transport(): PinnedTransport? = store.pairing()?.let { PinnedTransport(it.host, it.port, it.pin) }

    fun refreshChats() {
        val transport = transport() ?: return
        val token = store.token() ?: return
        val (code, text) = transport.request("GET", "/api/v0/chats", mapOf("Authorization" to "Bearer $token"))
        if (code == 401) { onRevoked(); return }
        if (code != 200) throw IOException("GET /api/v0/chats -> HTTP $code")
        val json = JSONObject(text)
        val sessions = json.getJSONArray("sessions")
        val list = (0 until sessions.length()).map { i ->
            val s = sessions.getJSONObject(i)
            ChatSummary(s.getString("id"), s.optString("title", "(sin titulo)"), s.optString("workspaceName").ifEmpty { null }, s.optString("updatedAt"), s.optBoolean("connected"))
        }.sortedByDescending { it.updatedAt }
        val byChat = json.getJSONObject("messages")
        val messages = byChat.keys().asSequence().associateWith { chatId ->
            val arr = byChat.getJSONArray(chatId)
            (0 until arr.length()).map { i -> parseMessage(arr.getJSONObject(i)) }
        }
        _chats.value = list
        _messages.value = messages
        // Un turno ya terminado ya esta en la foto (lo guardo la PC): su caja "en vivo" repetiria la respuesta.
        _live.value = _live.value.filterValues { it.running }
        Log.i(TAG, "CHATS: ${list.size} chats leidos (${messages.values.sumOf { it.size }} mensajes)")
        val (pcode, ptext) = transport.request("GET", "/api/v0/projects", mapOf("Authorization" to "Bearer $token"))
        if (pcode == 200) {
            val arr = JSONObject(ptext).getJSONArray("projects")
            _projects.value = (0 until arr.length()).map { arr.getString(it) }
        }
    }

    private fun parseMessage(m: JSONObject): ChatMessage {
        val attachments = m.optJSONArray("attachments")?.let { a -> (0 until a.length()).map { a.getJSONObject(it).optString("name") } } ?: emptyList()
        val crossWindow = m.optJSONObject("crossWindow")
        val fromPhone = if (crossWindow?.optString("source") == "phone") crossWindow.optString("windowLabel") else null
        return ChatMessage(m.getString("id"), m.optString("role"), m.optString("text"), m.optString("createdAt"), attachments, fromPhone)
    }

    /** E5.3: la PC no avisa cuando conecta o desconecta un chat; al abrirlo (o con "Actualizar") se vuelve a mirar. */
    fun refreshChatsAsync() { scope.launch { runCatching { refreshChats() } } }

    private fun scheduleRefresh() {
        refreshJob?.cancel()
        refreshJob = scope.launch { delay(1_500); runCatching { refreshChats() } }
    }

    // ---------------------------------------------------------------- stream de eventos (SSE)
    fun startStream() {
        if (streamJob?.isActive == true) return
        streamJob = scope.launch { streamLoop() }
    }

    fun stopStream() {
        streamJob?.cancel()
        streamJob = null
        _link.value = LinkState.STOPPED
    }

    private suspend fun streamLoop() {
        var backoff = 1_000L
        while (kotlin.coroutines.coroutineContext.isActive) {
            val pairing = store.pairing() ?: return
            val token = store.token() ?: return
            val transport = PinnedTransport(pairing.host, pairing.port, pairing.pin)
            try {
                if (_chats.value.isEmpty()) refreshChats()
                val ids = _chats.value.take(50).map { it.id }
                val query = ids.joinToString("&") { "chat=" + URLEncoder.encode(it, "UTF-8") }
                val path = "/api/v0/events" + if (query.isEmpty()) "" else "?$query"
                val headers = mutableMapOf("Authorization" to "Bearer $token", "Accept" to "text/event-stream")
                val resumeFrom = store.lastEventId
                if (resumeFrom != null) {
                    headers["Last-Event-ID"] = resumeFrom
                    Log.i(TAG, "RECONEXION: pidiendo lo posterior a Last-Event-ID=$resumeFrom")
                    _link.value = LinkState.RECONNECTING
                } else {
                    Log.i(TAG, "CONEXION nueva (sin Last-Event-ID)")
                    _link.value = LinkState.CONNECTING
                }
                val conn = transport.open("GET", path, headers, readTimeoutMs = 70_000) // latido cada 25 s: 70 s sin nada = conexion muerta
                val code = conn.responseCode
                if (code == 401) { conn.disconnect(); onRevoked(); return }
                if (code != 200) { conn.disconnect(); throw IOException("HTTP $code") }
                _link.value = LinkState.CONNECTED
                backoff = 1_000L
                runCatching { refreshMe() } // permisos y desfase de reloj al dia en cada conexion
                if (_outbox.value.any { !it.failed }) scope.launch { flushOutbox() } // E5.3: lo que quedo sin entregar
                readEvents(conn)
                conn.disconnect()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (PinnedTransport.isPinMismatch(e)) {
                    Log.w(TAG, "STREAM: certificado distinto al emparejado -- conexion bloqueada, no se envio el token")
                    _link.value = LinkState.PIN_MISMATCH
                    delay(10_000)
                    continue
                }
                Log.w(TAG, "STREAM cortado: ${e.javaClass.simpleName}: ${e.message}")
                _link.value = LinkState.RECONNECTING
            }
            delay(backoff)
            backoff = (backoff * 2).coerceAtMost(15_000L)
        }
    }

    /** Lee eventos hasta que el stream se corta. Un "resync" corta a proposito para volver a pedir la foto. */
    private fun readEvents(conn: HttpURLConnection) {
        val reader = conn.inputStream.bufferedReader(Charsets.UTF_8)
        var id: String? = null
        var event = "message"
        val data = StringBuilder()
        while (true) {
            val line = reader.readLine() ?: return
            if (line.isEmpty()) {
                if (data.isNotEmpty() || event != "message") {
                    if (dispatch(id, event, data.toString())) return
                }
                id = null; event = "message"; data.setLength(0)
                continue
            }
            when {
                line.startsWith(":") -> Unit // latido
                line.startsWith("id: ") -> id = line.substring(4)
                line.startsWith("event: ") -> event = line.substring(7)
                line.startsWith("data: ") -> { if (data.isNotEmpty()) data.append('\n'); data.append(line.substring(6)) }
            }
        }
    }

    /** true = la PC pidio "resync": se descarta el Last-Event-ID y se vuelve a conectar desde la foto actual. */
    private fun dispatch(id: String?, event: String, data: String): Boolean {
        when (event) {
            "hello" -> {
                val json = JSONObject(data)
                _activity.value = parseActivity(json.optJSONObject("activity"))
                Log.i(TAG, "HELLO: arranque ${json.optString("bootId")} en la secuencia ${json.optLong("seq")}")
            }
            "resync" -> {
                Log.i(TAG, "RESYNC: la PC no puede reanudar desde ${store.lastEventId} (reinicio o hueco) -- se recarga todo")
                store.lastEventId = null
                runCatching { refreshChats() }
                return true
            }
            "backlog" -> {
                val json = JSONObject(data)
                applyEvent(json.getString("chatId"), json.getString("channel"), json.optJSONObject("payload"), "backlog")
            }
            else -> {
                val json = JSONObject(data)
                val chatId = if (json.isNull("chatId")) null else json.optString("chatId")
                applyEvent(chatId, event, json.optJSONObject("payload"), id)
                if (id != null) store.lastEventId = id
            }
        }
        return false
    }

    private fun parseActivity(chats: JSONObject?): Map<String, ActivityInfo> {
        if (chats == null) return emptyMap()
        return chats.keys().asSequence().associateWith { key ->
            val info = chats.getJSONObject(key)
            ActivityInfo(info.optString("chatTitle", key), info.optLong("startedAt"), info.optString("runId").ifEmpty { null })
        }
    }

    private fun applyEvent(chatId: String?, channel: String, payload: JSONObject?, id: String?) {
        val method = payload?.optString("method").orEmpty()
        val params = payload?.optJSONObject("params")
        Log.i(TAG, "EVENTO id=$id canal=$channel chat=$chatId metodo=$method delta=${params?.optString("delta").orEmpty()}")
        when (channel) {
            "remote:activity" -> {
                val next = parseActivity(payload?.optJSONObject("chats"))
                val finished = _activity.value.filterKeys { it !in next.keys }
                _activity.value = next
                finished.forEach { (chat, info) -> notifyFinished(chat, info.title) }
            }
            "agent:event" -> {
                if (chatId == null) return
                val current = _live.value[chatId] ?: LiveTurn()
                val updated = when (method) {
                    "turn/started", "run/started" -> {
                        if (method == "run/started" && _procedures.value.containsKey(chatId)) refreshProceduresAsync(chatId) // E5.6
                        if (method == "run/started" || !current.running) LiveTurn(running = true) else current
                    }
                    "item/agentMessage/delta" -> current.copy(text = current.text + params?.optString("delta").orEmpty())
                    "item/toolCall/status" -> {
                        val name = params?.optString("name").orEmpty()
                        current.copy(status = if (params?.optString("phase") == "start") "Usando $name…" else "$name ${if (params?.optBoolean("ok") == true) "✓" else "✗"}")
                    }
                    "turn/completed", "turn/cancelled" -> {
                        scheduleRefresh()
                        _approvals.value = _approvals.value - chatId
                        _pendingApprovals.value = _pendingApprovals.value - chatId
                        current.copy(running = false, status = if (method == "turn/cancelled") "Cancelado en la PC" else null)
                    }
                    // E1.3/E5.3: el fin de la ejecucion lo anuncia main para todos los motores (tambien si fallo).
                    "run/finished" -> {
                        scheduleRefresh()
                        if (_procedures.value.containsKey(chatId)) refreshProceduresAsync(chatId) // E5.6: el resultado ya quedo guardado
                        current.copy(running = false, status = if (params?.optString("lifecycle") == "fallido") "Terminó con error en la PC" else current.status)
                    }
                    "error" -> current.copy(status = "Error en la PC: ${params?.optString("error").orEmpty().take(200)}")
                    else -> {
                        // E5.5: un pedido de Codex (la PC solo manda que existe): con control, se pide la lista.
                        if (payload?.optString("kind") == "serverRequest") {
                            _approvals.value = _approvals.value + (chatId to payload.optString("title"))
                            refreshApprovalsAsync(chatId)
                        }
                        current
                    }
                }
                _live.value = _live.value + (chatId to updated)
            }
            // E5.3: un mensaje que guardo main (el que mando este telefono, o el de otro chat): se ve sin recargar.
            "chat:incomingMessage" -> if (chatId != null && payload != null && payload.has("id")) {
                val message = parseMessage(payload)
                val current = _messages.value[chatId].orEmpty()
                if (current.none { it.id == message.id }) _messages.value = _messages.value + (chatId to current + message)
                if (_procedures.value.containsKey(chatId)) refreshProceduresAsync(chatId) // E5.6: el aviso de como termino
            }
            "agent:toolApproval" -> if (chatId != null) {
                _approvals.value = _approvals.value + (chatId to payload?.optString("title").orEmpty())
                refreshApprovalsAsync(chatId)
            }
            // E5.5: una dejo de estar pendiente (la respondio la PC o este telefono, o se anulo).
            "agent:toolApprovalResolved", "agent:serverRequestResolved" -> if (chatId != null) {
                _approvals.value = _approvals.value - chatId
                refreshApprovalsAsync(chatId)
            }
            "agent:computerUse", "agent:browserControl", "agent:planMode", "agent:toolTrust" -> if (chatId != null) {
                val active = payload?.optBoolean("active") ?: payload?.optBoolean("enabled") ?: false
                val label = when (channel) {
                    "agent:computerUse" -> "Control de escritorio"
                    "agent:browserControl" -> "Navegador"
                    "agent:planMode" -> "Modo plan"
                    else -> "Confianza de sesion"
                }
                _flags.value = if (active) _flags.value + (chatId to "$label activo en la PC") else _flags.value - chatId
            }
        }
    }

    private fun onRevoked() {
        Log.w(TAG, "REVOCADO: la PC rechazo el token (401) -- se borran las credenciales locales")
        _link.value = LinkState.REVOKED
        store.clear() // tambien la bandeja de salida: sin acceso ya no se puede entregar
        _outbox.value = emptyList()
        clearControlState()
        _phase.value = Phase.Failed("Esta PC revoco el acceso de este telefono. Para volver, emparejalo de nuevo.")
    }

    fun forget() {
        stopStream()
        store.clear()
        _chats.value = emptyList(); _messages.value = emptyMap(); _activity.value = emptyMap(); _live.value = emptyMap()
        _approvals.value = emptyMap(); _pendingApprovals.value = emptyMap(); _answering.value = emptySet(); _flags.value = emptyMap(); _projects.value = emptyList(); _outbox.value = emptyList()
        _procedures.value = emptyMap(); _procedureRequests.value = emptyMap()
        clearControlState()
        _phase.value = Phase.Unpaired
    }

    private fun clearControlState() {
        _me.value = null; _control.value = ControlPhase.Idle; _tasks.value = null; _task.value = null; _taskNotice.value = null; _notices.value = emptyMap()
        _procedures.value = emptyMap(); _procedureRequests.value = emptyMap(); _panicRequest.value = null; _panicNotice.value = null
    }

    // ---------------------------------------------------------------- E5.2: permisos, control, Detener y tareas
    private fun auth(token: String) = mapOf("Authorization" to "Bearer $token")
    private fun errorOf(text: String, code: Int): String = runCatching { JSONObject(text).optString("error") }.getOrNull()?.ifEmpty { null } ?: "HTTP $code"

    /** GET /api/v1/me: scopes, si la PC permite el control y la hora de la PC (para firmar con la hora de ella). */
    fun refreshMe() {
        val transport = transport() ?: return
        val token = store.token() ?: return
        val (code, text) = transport.request("GET", "/api/v1/me", auth(token))
        if (code == 401) { onRevoked(); return }
        if (code == 404) { _me.value = null; Log.i(TAG, "ME: esta PC no tiene /api/v1 (version anterior): solo lectura"); return }
        if (code != 200) return
        val json = JSONObject(text)
        clockOffsetMs = json.optLong("serverTime", System.currentTimeMillis()) - System.currentTimeMillis()
        val scopes = json.optJSONArray("scopes")?.let { a -> (0 until a.length()).map { a.getString(it) } } ?: listOf("read")
        val control = json.optJSONObject("control")
        _me.value = MeInfo(scopes, json.optBoolean("controlEnabled"), control?.optString("expiresAt"), control?.optString("keyProtection"))
        Log.i(TAG, "ME: scopes=$scopes controlEnabled=${json.optBoolean("controlEnabled")} desfase de reloj=$clockOffsetMs ms")
    }

    fun refreshMeAsync() { scope.launch { runCatching { refreshMe() } } }

    /** Los 6 digitos que muestra el telefono: SHA-256 de SU clave publica y del nonce de la PC. Si la PC hubiera
     *  registrado otra clave, los de las dos pantallas no coinciden. */
    private fun controlSas(spki: ByteArray, nonce: String): String {
        val d = MessageDigest.getInstance("SHA-256").apply { update(spki); update(nonce.toByteArray(Charsets.UTF_8)) }.digest()
        val value = ((d[0].toLong() and 0xff) shl 24) or ((d[1].toLong() and 0xff) shl 16) or ((d[2].toLong() and 0xff) shl 8) or (d[3].toLong() and 0xff)
        return (value % 1_000_000).toString().padStart(6, '0')
    }

    /** Pedir el scope `control`: manda la clave publica (la privada no sale del Keystore) y espera la confirmacion en la PC. */
    fun requestControl() {
        if (_control.value is ControlPhase.Requesting || _control.value is ControlPhase.AwaitingConfirmation) return
        scope.launch {
            try {
                _control.value = ControlPhase.Requesting
                val transport = transport() ?: return@launch
                val token = store.token() ?: return@launch
                val publicKey = store.controlPublicKey()
                val protection = runCatching { store.controlKeyProtection() }.getOrDefault("desconocida")
                val body = JSONObject().put("publicKey", publicKey).put("keyProtection", protection).toString()
                val (code, text) = transport.request("POST", "/api/v1/control/request", auth(token), body)
                if (code == 401) { onRevoked(); return@launch }
                if (code != 200) {
                    val error = errorOf(text, code)
                    Log.w(TAG, "CONTROL: la PC rechazo el pedido ($error)")
                    _control.value = ControlPhase.Failed(when (error) {
                        "control_not_enabled" -> "La PC no permite el control. En la PC: Configuración → Acceso remoto → Control desde el teléfono."
                        "rate_limited" -> "Demasiados pedidos seguidos: esperá un minuto."
                        else -> "La PC rechazó el pedido ($error)."
                    })
                    return@launch
                }
                val answer = JSONObject(text)
                val grantId = answer.getString("grantId")
                val sas = controlSas(Base64.decode(publicKey, Base64.NO_WRAP), answer.getString("nonce"))
                _control.value = ControlPhase.AwaitingConfirmation(sas)
                Log.i(TAG, "CONTROL: pedido enviado (clave de firma: $protection), 6 digitos = $sas -- esperando la confirmacion en la PC")
                val deadline = System.currentTimeMillis() + 150_000
                while (System.currentTimeMillis() < deadline) {
                    delay(1_500)
                    val (sc, st) = transport.request("GET", "/api/v1/control/status?grant=$grantId", auth(token))
                    if (sc == 401) { onRevoked(); return@launch }
                    when (if (sc == 200) JSONObject(st).optString("status") else "unknown") {
                        "awaiting-confirmation" -> continue
                        "approved" -> {
                            refreshMe()
                            _control.value = ControlPhase.Idle
                            Log.i(TAG, "CONTROL: concedido en la PC")
                            return@launch
                        }
                        "rejected" -> { _control.value = ControlPhase.Failed("La PC rechazó el pedido de control."); return@launch }
                        else -> { _control.value = ControlPhase.Failed("El pedido venció o ya no existe. Pedilo de nuevo."); return@launch }
                    }
                }
                _control.value = ControlPhase.Failed("No se confirmó a tiempo en la PC. Pedilo de nuevo.")
            } catch (e: Exception) {
                Log.w(TAG, "CONTROL fallo: ${e.javaClass.simpleName}: ${e.message}")
                _control.value = ControlPhase.Failed(
                    if (PinnedTransport.isPinMismatch(e)) "El certificado de la PC no coincide: no se envió nada."
                    else "No se pudo hablar con la PC (${e.javaClass.simpleName})."
                )
            }
        }
    }

    fun resetControlError() {
        if (_control.value is ControlPhase.Failed) _control.value = ControlPhase.Idle
    }

    /** Encabezados de un pedido de control: hora (de la PC), nonce de un solo uso y firma ECDSA del Keystore sobre
     *  dispositivo, metodo, ruta, hora, nonce y SHA-256 del cuerpo (la misma cadena que arma la PC). */
    private fun signedHeaders(method: String, path: String, body: String): Map<String, String> {
        val pairing = store.pairing() ?: throw IOException("sin emparejar")
        val token = store.token() ?: throw IOException("sin token")
        val time = (System.currentTimeMillis() + clockOffsetMs).toString()
        val nonce = ByteArray(18).also { SecureRandom().nextBytes(it) }.let { Base64.encodeToString(it, Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING) }
        val canonical = listOf("amatista-control-v1", pairing.deviceId, method, path, time, nonce, sha256Hex(body)).joinToString("\n")
        return mapOf(
            "Authorization" to "Bearer $token",
            "X-Amatista-Time" to time,
            "X-Amatista-Nonce" to nonce,
            "X-Amatista-Signature" to store.signControl(canonical.toByteArray(Charsets.UTF_8))
        )
    }

    private fun setNotice(chatId: String, message: String) {
        _notices.value = _notices.value + (chatId to message)
    }

    /** Detener el turno en curso de un chat: el mismo mecanismo que el boton Detener de la PC, atado a su runId. */
    fun cancelTurn(chatId: String) {
        val runId = _activity.value[chatId]?.runId
        if (runId == null) { setNotice(chatId, "Todavía no se sabe qué ejecución cortar: esperá a que la PC la anuncie."); return }
        setNotice(chatId, "Pidiendo a la PC que lo detenga…")
        scope.launch {
            try {
                val transport = transport() ?: return@launch
                val path = "/api/v1/chats/" + URLEncoder.encode(chatId, "UTF-8") + "/cancel"
                val body = JSONObject().put("runId", runId).toString()
                val (code, text) = transport.request("POST", path, signedHeaders("POST", path, body), body)
                val error = errorOf(text, code)
                Log.i(TAG, "DETENER: chat=$chatId runId=$runId -> HTTP $code${if (code == 200) "" else " ($error)"}")
                val message = when (code) {
                    200 -> if (JSONObject(text).optBoolean("destructive")) "Detenido. Era Codex: hay que reconectarlo en la PC." else "Detenido en la PC."
                    401 -> when (error) {
                        "unauthorized" -> { onRevoked(); return@launch }
                        "stale" -> { refreshMe(); "La hora del teléfono no coincidía con la de la PC; ya se ajustó: probá de nuevo." }
                        else -> "La PC rechazó la firma ($error)."
                    }
                    403 -> { refreshMe(); "Este teléfono ya no tiene control. Pedilo de nuevo." }
                    409 -> when (error) {
                        "stale_run" -> "Ese turno ya había terminado: no se cortó el que empezó después."
                        "no_turn" -> "No hay un turno en curso."
                        else -> "No se pudo detener ($error)."
                    }
                    429 -> "Demasiados pedidos seguidos: esperá un minuto."
                    else -> "La PC respondió HTTP $code."
                }
                setNotice(chatId, message)
            } catch (e: Exception) {
                Log.w(TAG, "DETENER fallo: ${e.javaClass.simpleName}: ${e.message}")
                setNotice(chatId, if (PinnedTransport.isPinMismatch(e)) "El certificado de la PC no coincide: no se envió nada." else "No se pudo hablar con la PC.")
            }
        }
    }

    // ---------------------------------------------------------------- E5.3: mandar mensajes
    private fun loadOutbox(): List<OutboxItem> = runCatching {
        val arr = JSONArray(store.outbox() ?: "[]")
        (0 until arr.length()).map { i ->
            val o = arr.getJSONObject(i)
            OutboxItem(o.getString("clientRequestId"), o.getString("chatId"), o.getString("text"), o.optLong("createdAt"), o.optBoolean("failed"),
                if (o.isNull("error")) null else o.optString("error"), o.optBoolean("waitingNetwork"))
        }
    }.getOrDefault(emptyList())

    /** Cambia la bandeja y la guarda (cifrada, sincronica) antes de seguir. */
    private fun mutateOutbox(change: (List<OutboxItem>) -> List<OutboxItem>) {
        synchronized(outboxLock) {
            val next = change(_outbox.value)
            val arr = JSONArray()
            next.forEach {
                arr.put(JSONObject().put("clientRequestId", it.clientRequestId).put("chatId", it.chatId).put("text", it.text)
                    .put("createdAt", it.createdAt).put("failed", it.failed).put("error", it.error ?: JSONObject.NULL).put("waitingNetwork", it.waitingNetwork))
            }
            store.saveOutbox(arr.toString())
            _outbox.value = next
        }
    }

    /** Escribir en un chat de la PC. El id del pedido se crea aca, una sola vez, y queda guardado antes de mandarlo. */
    fun sendMessage(chatId: String, text: String) {
        val trimmed = text.trim()
        if (trimmed.isEmpty() || trimmed.length > MAX_MESSAGE_CHARS) return
        val item = OutboxItem(UUID.randomUUID().toString(), chatId, trimmed, System.currentTimeMillis())
        scope.launch {
            mutateOutbox { it + item }
            Log.i(TAG, "ENVIAR: guardado en la bandeja de salida (clientRequestId=${item.clientRequestId}, ${trimmed.length} caracteres)")
            flushOutbox()
        }
    }

    /** Reintentar lo que la PC rechazo (chat ocupado, no conectado): con el MISMO id. */
    fun retrySend(clientRequestId: String) {
        scope.launch {
            mutateOutbox { list -> list.map { if (it.clientRequestId == clientRequestId) it.copy(failed = false, error = null, waitingNetwork = false) else it } }
            Log.i(TAG, "ENVIAR: reintento pedido por el usuario (clientRequestId=$clientRequestId)")
            flushOutbox()
        }
    }

    fun discardSend(clientRequestId: String) {
        scope.launch {
            mutateOutbox { list -> list.filterNot { it.clientRequestId == clientRequestId } }
            Log.i(TAG, "ENVIAR: descartado por el usuario (clientRequestId=$clientRequestId)")
        }
    }

    private sealed interface SendOutcome {
        data class Delivered(val runId: String, val duplicate: Boolean) : SendOutcome
        data object Retry : SendOutcome
        data class Rejected(val message: String) : SendOutcome
        data object Revoked : SendOutcome
    }

    /** Entrega en orden lo pendiente. Un corte deja el mensaje pendiente (se reintenta solo, con el MISMO id). */
    private suspend fun flushOutbox() {
        sendMutex.withLock {
            while (true) {
                val item = _outbox.value.firstOrNull { !it.failed } ?: return
                when (val outcome = deliver(item, allowClockRetry = true)) {
                    is SendOutcome.Delivered -> {
                        mutateOutbox { list -> list.filterNot { it.clientRequestId == item.clientRequestId } }
                        outboxBackoffMs = 2_000L
                        setNotice(item.chatId, if (outcome.duplicate) "La PC ya lo había recibido: no se mandó dos veces." else "Enviado a la PC.")
                        scheduleRefresh()
                    }
                    is SendOutcome.Rejected -> mutateOutbox { list ->
                        list.map { if (it.clientRequestId == item.clientRequestId) it.copy(failed = true, error = outcome.message) else it }
                    }
                    SendOutcome.Retry -> {
                        mutateOutbox { list -> list.map { if (it.clientRequestId == item.clientRequestId) it.copy(waitingNetwork = true) else it } }
                        scheduleOutboxRetry()
                        return
                    }
                    SendOutcome.Revoked -> return
                }
            }
        }
    }

    private fun scheduleOutboxRetry() {
        outboxRetryJob?.cancel()
        val wait = outboxBackoffMs
        outboxBackoffMs = (outboxBackoffMs * 2).coerceAtMost(30_000L)
        outboxRetryJob = scope.launch { delay(wait); flushOutbox() }
    }

    private fun deliver(item: OutboxItem, allowClockRetry: Boolean): SendOutcome {
        val transport = transport() ?: return SendOutcome.Retry
        val path = "/api/v1/chats/" + URLEncoder.encode(item.chatId, "UTF-8") + "/messages"
        val body = JSONObject().put("text", item.text).put("clientRequestId", item.clientRequestId).toString()
        val (code, text) = try {
            transport.request("POST", path, signedHeaders("POST", path, body), body)
        } catch (e: Exception) {
            if (PinnedTransport.isPinMismatch(e)) return SendOutcome.Rejected("El certificado de la PC no coincide: no se envió nada.")
            Log.i(TAG, "ENVIAR: sin conexion (${e.javaClass.simpleName}) -- queda pendiente con el mismo clientRequestId=${item.clientRequestId}")
            return SendOutcome.Retry
        }
        if (BuildConfig.DEBUG && loseNextSendResponse) {
            loseNextSendResponse = false
            Log.i(TAG, "DEPURACION: la PC respondio HTTP $code pero se descarta la respuesta (como un corte justo despues de enviar); se reintenta con el mismo clientRequestId=${item.clientRequestId}")
            return SendOutcome.Retry
        }
        val error = errorOf(text, code)
        if (code == 200) {
            val json = JSONObject(text)
            Log.i(TAG, "ENVIAR: chat=${item.chatId} clientRequestId=${item.clientRequestId} -> HTTP 200 runId=${json.optString("runId")} duplicado=${json.optBoolean("duplicate")}")
            return SendOutcome.Delivered(json.optString("runId"), json.optBoolean("duplicate"))
        }
        Log.i(TAG, "ENVIAR: chat=${item.chatId} clientRequestId=${item.clientRequestId} -> HTTP $code ($error)")
        return when (code) {
            401 -> when (error) {
                "unauthorized" -> { onRevoked(); SendOutcome.Revoked }
                "stale" -> { refreshMe(); if (allowClockRetry) deliver(item, allowClockRetry = false) else SendOutcome.Rejected("La hora del teléfono no coincide con la de la PC.") }
                else -> SendOutcome.Rejected("La PC rechazó la firma ($error).")
            }
            403 -> { refreshMe(); SendOutcome.Rejected("Este teléfono ya no tiene control. Pedilo de nuevo.") }
            404 -> SendOutcome.Rejected("Ese chat ya no existe en la PC.")
            409 -> SendOutcome.Rejected(when (error) {
                "busy" -> "El chat está trabajando en la PC: esperá a que termine y reintentá."
                "not_connected" -> "Ese chat no está conectado en la PC: conectalo allá y reintentá."
                "request_id_conflict" -> "La PC ya tiene otro mensaje con este mismo id: descartalo."
                else -> "La PC no lo mandó ($error)."
            })
            400, 413 -> SendOutcome.Rejected("La PC no aceptó el mensaje ($error).")
            else -> SendOutcome.Retry // 429, 5xx: se reintenta con el mismo id
        }
    }

    const val MAX_MESSAGE_CHARS = 4000

    private val EVIDENCE_LABEL = mapOf(
        "propuesto" to "propuesta", "implementado" to "implementada", "pendiente_de_comprobar" to "pendiente de comprobar",
        "comprobado" to "comprobada", "aceptado" to "aceptada"
    )
    fun evidenceLabel(state: String): String = EVIDENCE_LABEL[state] ?: state

    /** GET /api/v1/tasks: solo lectura (estado de evidencia), sin rutas ni comandos. */
    fun refreshTasks() {
        scope.launch {
            try {
                val transport = transport() ?: return@launch
                val token = store.token() ?: return@launch
                val (code, text) = transport.request("GET", "/api/v1/tasks", auth(token))
                if (code == 401) { onRevoked(); return@launch }
                if (code != 200) { Log.w(TAG, "TAREAS: HTTP $code"); _tasks.value = emptyList(); return@launch }
                val arr = JSONObject(text).getJSONArray("tasks")
                _tasks.value = (0 until arr.length()).map { i ->
                    val t = arr.getJSONObject(i)
                    TaskSummary(t.getString("id"), t.optString("title"), t.optString("evidenceState"), t.optString("updatedAt"))
                }
                Log.i(TAG, "TAREAS: ${_tasks.value?.size} leidas")
            } catch (e: Exception) {
                Log.w(TAG, "TAREAS fallo: ${e.javaClass.simpleName}: ${e.message}")
            }
        }
    }

    /** GET /api/v1/tasks/:id. `keep`: actualizar la que esta abierta sin pasar por "Cargando…". */
    fun openTask(taskId: String, keep: Boolean = false) {
        if (!keep || _task.value?.id != taskId) { _task.value = null; _taskNotice.value = null }
        scope.launch {
            try {
                val transport = transport() ?: return@launch
                val token = store.token() ?: return@launch
                val (code, text) = transport.request("GET", "/api/v1/tasks/" + URLEncoder.encode(taskId, "UTF-8"), auth(token))
                if (code == 401) { onRevoked(); return@launch }
                if (code == 404) { _taskNotice.value = "La tarea ya no existe en la PC."; return@launch }
                if (code != 200) { Log.w(TAG, "TAREA: HTTP $code"); return@launch }
                val view = parseTask(JSONObject(text))
                _task.value = view
                Log.i(TAG, "TAREA: ${view.title} -- ${view.evidenceState}, ${view.criteria.size} criterios, ${view.runs.size} ejecuciones, ${view.checks.size} comprobaciones, ${view.runs.sumOf { it.changedPaths.size }} archivos")
            } catch (e: Exception) {
                Log.w(TAG, "TAREA fallo: ${e.javaClass.simpleName}: ${e.message}")
            }
        }
    }

    private fun JSONObject.textOrNull(name: String): String? = if (!has(name) || isNull(name)) null else optString(name)
    private fun JSONObject.stringList(name: String): List<String> = optJSONArray(name)?.let { a -> (0 until a.length()).map { a.optString(it) } } ?: emptyList()
    private fun JSONArray?.objects(): List<JSONObject> = if (this == null) emptyList() else (0 until length()).mapNotNull { optJSONObject(it) }
    private fun JSONArray?.strings(): List<String> = if (this == null) emptyList() else (0 until length()).map { optString(it) }

    private fun parseTask(json: JSONObject): TaskView {
        val task = json.getJSONObject("task")
        val evidence = json.getJSONObject("evidence")
        val criteria = task.optJSONArray("acceptance").objects().map { c ->
            CriterionView(c.optString("id"), c.optString("text"), c.optBoolean("required"), procedureText(c))
        }
        val runs = json.optJSONArray("runs").objects().map { r ->
            val engine = r.optJSONObject("engine")
            val chat = r.textOrNull("chatTitle")
            RunView(
                id = r.optString("id"), lifecycle = r.optString("lifecycle"), startedAt = r.optString("startedAt"), endedAt = r.textOrNull("endedAt"),
                engine = listOfNotNull(
                    engine?.textOrNull("modelString")?.ifEmpty { null } ?: engine?.textOrNull("modelId"), engine?.textOrNull("runtime"),
                    engine?.textOrNull("sandbox")?.let { "sandbox $it" }, chat?.let { "chat «$it»" }
                ).joinToString(" · "),
                usage = usageText(r.optJSONObject("usage")),
                tools = "herramientas: ${r.optInt("toolCalls")}${r.optInt("failedToolCalls").let { if (it > 0) " ($it con error)" else "" }}",
                approvals = approvalsText(r.optJSONObject("approvals")),
                changedFiles = r.optInt("changedFiles"), changedPaths = r.stringList("changedPaths"),
                workspace = workspaceText(r.optJSONObject("workspaceChange")),
                errors = r.stringList("errorMessages"),
                error = r.optJSONObject("error")?.let { e ->
                    "Error clasificado: ${e.optString("kind")}${if (e.has("httpStatus")) " (HTTP ${e.optInt("httpStatus")})" else ""}${e.textOrNull("excerpt")?.let { ": $it" } ?: ""}"
                } ?: r.textOrNull("errorKind")?.let { "Error clasificado: $it" },
                notes = r.optJSONArray("notes").objects().map { it.optString("kind") to it.optString("text") }
            )
        }
        val checks = json.optJSONArray("checks").objects().map { c ->
            CheckView(c.optString("id"), c.optString("criterionId"), c.optString("status"), if (c.has("exitCode")) c.optInt("exitCode") else null,
                c.textOrNull("endedAt") ?: c.optString("startedAt"), c.optBoolean("obsolete"), c.textOrNull("output"))
        }
        return TaskView(
            id = task.getString("id"), title = task.optString("title"), objective = task.optString("objective"), evidenceState = evidence.optString("state"),
            constraints = task.stringList("constraints"), criteria = criteria, runs = runs, checks = checks, gaps = evidence.optJSONArray("gaps")?.length() ?: 0,
            lastChangeAt = json.textOrNull("lastChangeAt"), workspaceNames = task.stringList("workspaceNames"),
            acceptedAt = task.textOrNull("acceptedAt"), acceptedSource = task.textOrNull("acceptedSource"),
            acceptanceStale = evidence.optBoolean("acceptanceStale"),
            detailed = task.has("workspaceNames")
        )
    }

    private fun procedureText(c: JSONObject): String {
        val p = c.optJSONObject("procedure")
        if (p == null) return if (c.textOrNull("check") == null) "Sin comprobación: se acepta solo por revisión humana." else "Comprobación: ${c.optString("check")}"
        return when (p.optString("kind")) {
            "command" -> "Comando: ${p.optString("command")} (código esperado ${p.optInt("expectExitCode")}, máximo ${p.optInt("timeoutSeconds")} s)"
            "diagnostics" -> "Diagnósticos de ${p.stringList("paths").joinToString(", ")} (máximo ${p.optInt("maxErrors")} error(es))"
            else -> "Manual: ${p.optString("instructions")}"
        }
    }

    /** Lo que se informo, y "desconocido" cuando no (nunca 0 inventado): lo mismo que la tarjeta de la PC. */
    private fun usageText(u: JSONObject?): String {
        if (u == null || u.optString("tokenSource") == "unknown") return "tokens: desconocido"
        val parts = listOfNotNull(
            if (u.has("inputTokens")) "entrada ${u.optLong("inputTokens")}" else null,
            if (u.has("outputTokens")) "salida ${u.optLong("outputTokens")}" else null,
            if (u.has("cachedTokens")) "caché ${u.optLong("cachedTokens")}" else null,
            if (u.has("reasoningTokens")) "razonamiento ${u.optLong("reasoningTokens")}" else null
        )
        val cost = if (u.has("costUsd")) " · costo USD ${"%.4f".format(u.optDouble("costUsd"))} (${u.optString("costSource")})" else ""
        val tokens = parts.joinToString(", ").ifEmpty { if (u.has("totalTokens")) "total ${u.optLong("totalTokens")}" else "desconocido" }
        return "tokens: $tokens$cost"
    }

    private fun approvalsText(a: JSONObject?): String {
        if (a == null) return "sin aprobaciones"
        val yes = a.optInt("aprobadas"); val no = a.optInt("rechazadas"); val cancelled = a.optInt("canceladas"); val trust = a.optInt("porConfianza")
        if (yes + no + cancelled == 0) return "sin aprobaciones"
        return "aprobaciones: $yes aprobadas${if (trust > 0) " ($trust por confianza)" else ""}, $no rechazadas, $cancelled canceladas"
    }

    private fun workspaceText(w: JSONObject?): String? {
        if (w == null) return null
        if (!w.optBoolean("measured")) return "El workspace no se pudo medir (no es Git o falló la foto): la evidencia de cambios es parcial."
        val commits = w.stringList("commitPaths")
        return "Workspace medido: ${if (w.optBoolean("changed")) "con cambios" else "sin cambios"}" +
            (if (w.optBoolean("headMoved")) ", hubo commits nuevos${if (commits.isNotEmpty()) " (${commits.joinToString(", ")})" else ""}" else "") +
            (if (w.optBoolean("partial")) " (medición parcial)" else "") +
            (if (w.optBoolean("ambiguous")) " (otra ejecución trabajó a la vez: atribución no segura)" else "")
    }

    /** E5.4: aceptar la tarea abierta. Va firmada, con la version que se reviso (lastChangeAt y estado): si el trabajo
     *  cambio, la PC responde 409 y se vuelve a cargar. Sin comprobar, solo con `confirmIncomplete` (la pantalla lo
     *  pregunta antes, como la PC). Si la respuesta se pierde, repetirlo no la acepta dos veces. */
    fun acceptTask(confirmIncomplete: Boolean) {
        val t = _task.value ?: return
        _taskNotice.value = "Pidiendo a la PC que la acepte…"
        scope.launch {
            try {
                val transport = transport() ?: return@launch
                val path = "/api/v1/tasks/" + URLEncoder.encode(t.id, "UTF-8") + "/accept"
                val body = JSONObject().put("lastChangeAt", t.lastChangeAt ?: JSONObject.NULL).put("evidenceState", t.evidenceState)
                    .put("confirmIncomplete", confirmIncomplete).toString()
                val (code, text) = transport.request("POST", path, signedHeaders("POST", path, body), body)
                if (BuildConfig.DEBUG && loseNextSendResponse) {
                    loseNextSendResponse = false
                    Log.i(TAG, "DEPURACION: la PC respondio HTTP $code a Aceptar pero se descarta la respuesta (como un corte justo despues de enviar)")
                    throw IOException("respuesta descartada (depuracion)")
                }
                val error = errorOf(text, code)
                Log.i(TAG, "ACEPTAR: tarea=${t.id} estado=${t.evidenceState} confirmIncomplete=$confirmIncomplete -> HTTP $code${if (code == 200) " duplicado=${runCatching { JSONObject(text).optBoolean("duplicate") }.getOrDefault(false)}" else " ($error)"}")
                val message = when (code) {
                    200 -> {
                        val json = JSONObject(text)
                        if (json.optBoolean("duplicate")) "Ya estaba aceptada (desde ${if (json.optString("acceptedSource") == "phone") "el teléfono" else "la PC"}): no se registró otra vez."
                        else "Aceptada. Queda registrada desde este teléfono."
                    }
                    401 -> when (error) {
                        "unauthorized" -> { onRevoked(); return@launch }
                        "stale" -> { refreshMe(); "La hora del teléfono no coincidía con la de la PC; ya se ajustó: probá de nuevo." }
                        else -> "La PC rechazó la firma ($error)."
                    }
                    403 -> { refreshMe(); "Este teléfono ya no tiene control. Pedilo de nuevo." }
                    404 -> "La tarea ya no existe en la PC."
                    409 -> when (error) {
                        "task_changed" -> "El trabajo o su estado cambiaron desde que la abriste: revisala de nuevo antes de aceptar. No se aceptó."
                        "confirmation_required" -> "La tarea no está comprobada: hay que confirmar que la aceptás igual. No se aceptó."
                        else -> "No se aceptó ($error)."
                    }
                    429 -> "Demasiados pedidos seguidos: esperá un minuto."
                    else -> "La PC respondió HTTP $code. No se aceptó."
                }
                _taskNotice.value = message
                openTask(t.id, keep = true)
            } catch (e: Exception) {
                Log.w(TAG, "ACEPTAR fallo: ${e.javaClass.simpleName}: ${e.message}")
                if (PinnedTransport.isPinMismatch(e)) { _taskNotice.value = "El certificado de la PC no coincide: no se envió nada."; return@launch }
                _taskNotice.value = "No se supo la respuesta de la PC. Si el pedido llegó, la tarea se ve aceptada al actualizar; repetirlo no la acepta dos veces."
                openTask(t.id, keep = true)
            }
        }
    }

    private val LIFECYCLE_LABEL = mapOf(
        "en_cola" to "en cola", "ejecutando" to "ejecutando", "esperando_aprobacion" to "esperando aprobación", "terminado" to "terminó",
        "fallido" to "falló", "cancelado" to "cancelada", "interrumpido" to "interrumpida"
    )
    fun lifecycleLabel(value: String): String = LIFECYCLE_LABEL[value] ?: value
    private val CHECK_LABEL = mapOf("passed" to "pasó", "failed" to "falló", "skipped" to "omitida", "inconclusive" to "no concluyó")
    fun checkLabel(value: String): String = CHECK_LABEL[value] ?: value

    /** Hora local del telefono (la PC manda ISO en UTC). */
    fun localTime(iso: String?): String = if (iso.isNullOrEmpty()) "—" else runCatching {
        Instant.parse(iso).atZone(ZoneId.systemDefault()).format(DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm"))
    }.getOrDefault(iso.take(16).replace('T', ' '))

    fun durationText(startedAt: String, endedAt: String?): String {
        if (endedAt == null) return "en curso"
        val seconds = runCatching { ((Instant.parse(endedAt).toEpochMilli() - Instant.parse(startedAt).toEpochMilli()) / 1000).coerceAtLeast(0) }.getOrNull() ?: return "—"
        return if (seconds < 60) "$seconds s" else "${seconds / 60} min ${seconds % 60} s"
    }

    // ---------------------------------------------------------------- E5.5: aprobaciones
    /** GET /api/v1/chats/:id/approvals: solo con control (sin control la PC responde 403 y queda el titulo del stream). */
    fun refreshApprovalsAsync(chatId: String) {
        if (_me.value?.hasControl != true) return
        scope.launch {
            try {
                val transport = transport() ?: return@launch
                val token = store.token() ?: return@launch
                val (code, text) = transport.request("GET", "/api/v1/chats/" + URLEncoder.encode(chatId, "UTF-8") + "/approvals", auth(token))
                if (code == 401) { onRevoked(); return@launch }
                if (code == 403) { _pendingApprovals.value = _pendingApprovals.value - chatId; return@launch }
                if (code != 200) { Log.w(TAG, "APROBACIONES: HTTP $code"); return@launch }
                val list = JSONObject(text).optJSONArray("approvals").objects().map { a ->
                    ApprovalView(a.optString("id"), a.optString("source"), a.optString("kind"), a.optString("title"), a.optString("detail"),
                        a.optBoolean("canApprove"), a.textOrNull("onlyAtPc"))
                }
                _pendingApprovals.value = if (list.isEmpty()) _pendingApprovals.value - chatId else _pendingApprovals.value + (chatId to list)
                if (list.isEmpty()) _approvals.value = _approvals.value - chatId
                Log.i(TAG, "APROBACIONES: chat=$chatId ${list.size} pendiente(s): ${list.joinToString { "${it.kind}/${if (it.canApprove) "aprobable" else "solo-rechazar"}" }}")
            } catch (e: Exception) {
                Log.w(TAG, "APROBACIONES fallo: ${e.javaClass.simpleName}: ${e.message}")
            }
        }
    }

    /** Responder una aprobacion. Va firmada; la PC nunca activa la confianza de sesion por la red. Una respuesta perdida
     *  se puede repetir: la PC devuelve lo que paso, no la responde dos veces. */
    fun answerApproval(chatId: String, approval: ApprovalView, approved: Boolean) {
        if (approval.id in _answering.value) return
        _answering.value = _answering.value + approval.id
        setNotice(chatId, if (approved) "Aprobando en la PC…" else "Rechazando en la PC…")
        scope.launch {
            try {
                val transport = transport() ?: return@launch
                val path = "/api/v1/chats/" + URLEncoder.encode(chatId, "UTF-8") + "/approvals/" + URLEncoder.encode(approval.id, "UTF-8")
                val body = JSONObject().put("approved", approved).toString()
                val (code, text) = transport.request("POST", path, signedHeaders("POST", path, body), body)
                if (BuildConfig.DEBUG && loseNextSendResponse) {
                    loseNextSendResponse = false
                    Log.i(TAG, "DEPURACION: la PC respondio HTTP $code a la aprobacion pero se descarta la respuesta")
                    throw IOException("respuesta descartada (depuracion)")
                }
                val error = errorOf(text, code)
                Log.i(TAG, "APROBAR: chat=$chatId id=${approval.id} tipo=${approval.kind} aprobar=$approved -> HTTP $code${if (code == 200) " duplicado=${runCatching { JSONObject(text).optBoolean("duplicate") }.getOrDefault(false)}" else " ($error)"}")
                val message = when (code) {
                    200 -> when {
                        JSONObject(text).optBoolean("duplicate") -> "La PC ya lo tenía: no se respondió dos veces."
                        approved -> "Aprobado en la PC."
                        else -> "Rechazado en la PC."
                    }
                    401 -> when (error) {
                        "unauthorized" -> { onRevoked(); return@launch }
                        "stale" -> { refreshMe(); "La hora del teléfono no coincidía con la de la PC; ya se ajustó: probá de nuevo." }
                        else -> "La PC rechazó la firma ($error)."
                    }
                    403 -> if (error == "local_presence_required") "Esto se aprueba solo en la PC. Desde acá se puede rechazar."
                        else { refreshMe(); "Este teléfono ya no tiene control. Pedilo de nuevo." }
                    404 -> "Esa aprobación ya no está pendiente."
                    409 -> {
                        val resolved = runCatching { JSONObject(text).optJSONObject("resolved") }.getOrNull()
                        val by = if (resolved?.optString("origin") == "phone") "desde un teléfono" else if (resolved?.optString("origin") == "pc") "en la PC" else ""
                        "Ya estaba respondida${if (by.isEmpty()) "" else " $by"}${resolved?.optString("decision")?.let { if (it.isEmpty()) "" else " ($it)" } ?: ""}."
                    }
                    429 -> "Demasiados pedidos seguidos: esperá un minuto."
                    else -> "La PC respondió HTTP $code."
                }
                setNotice(chatId, message)
            } catch (e: Exception) {
                Log.w(TAG, "APROBAR fallo: ${e.javaClass.simpleName}: ${e.message}")
                setNotice(chatId, if (PinnedTransport.isPinMismatch(e)) "El certificado de la PC no coincide: no se envió nada."
                    else "No se supo la respuesta de la PC. Al actualizar se ve si quedó respondida; repetirlo no la responde dos veces.")
            } finally {
                _answering.value = _answering.value - approval.id
                refreshApprovalsAsync(chatId)
            }
        }
    }

    // ---------------------------------------------------------------- E5.6: procedimientos
    /** GET /api/v1/chats/:id/procedures: solo con control. Los procedimientos remotos del workspace del chat (con sus
     *  comprobaciones en texto, sin rutas ni secretos), la ejecucion en curso y los ultimos resultados. */
    fun refreshProceduresAsync(chatId: String) {
        if (_me.value?.hasControl != true) return
        scope.launch {
            try {
                val transport = transport() ?: return@launch
                val token = store.token() ?: return@launch
                val (code, text) = transport.request("GET", "/api/v1/chats/" + URLEncoder.encode(chatId, "UTF-8") + "/procedures", auth(token))
                if (code == 401) { onRevoked(); return@launch }
                if (code == 403) { _procedures.value = _procedures.value - chatId; return@launch }
                if (code != 200) { Log.w(TAG, "PROCEDIMIENTOS: HTTP $code"); return@launch }
                val json = JSONObject(text)
                val list = json.optJSONArray("procedures").objects().map { p ->
                    ProcedureView(
                        p.optString("name"), p.optString("description"),
                        p.optJSONArray("inputs").objects().map { it.optString("name") to it.optString("description") },
                        p.optJSONArray("preconditions").strings(), p.optJSONArray("verify").strings(), p.optJSONArray("actions").strings(),
                        p.optInt("verifyWaitSeconds")
                    )
                }
                val runs = json.optJSONArray("runs").objects().map { r ->
                    ProcedureRunInfo(
                        r.optString("runId"), r.optString("name"), r.optString("status"), r.optString("reason"), r.optString("startedAt"), r.optString("endedAt"),
                        r.optInt("actionsDone"), r.optInt("actionsTotal"),
                        r.optJSONArray("checks").objects().map { ProcedureCheckInfo(it.optString("phase"), it.optString("label"), it.optString("outcome"), it.optString("detail")) }
                    )
                }
                val running = json.optJSONObject("running")?.optString("runId")?.ifEmpty { null }
                _procedures.value = _procedures.value + (chatId to ProceduresState(json.optBoolean("connected"), running, list, runs))
                Log.i(TAG, "PROCEDIMIENTOS: chat=$chatId ${list.size} remoto(s); ultimo=${runs.firstOrNull()?.let { "${it.name}/${it.status}" } ?: "ninguno"}; en curso=${running ?: "no"}")
            } catch (e: Exception) {
                Log.w(TAG, "PROCEDIMIENTOS fallo: ${e.javaClass.simpleName}: ${e.message}")
            }
        }
    }

    fun startProcedure(chatId: String, name: String, inputs: Map<String, String>) {
        if (_procedureRequests.value[chatId]?.sending == true) return
        val request = ProcedureRequest(chatId, name, inputs, UUID.randomUUID().toString())
        Log.i(TAG, "PROCEDIMIENTO: iniciar $name en chat=$chatId (clientRequestId=${request.clientRequestId})")
        sendProcedure(request)
    }

    /** El mismo pedido otra vez (mismo clientRequestId): si la PC ya lo habia recibido, devuelve la misma ejecucion. */
    fun retryProcedure(chatId: String) {
        val request = _procedureRequests.value[chatId] ?: return
        if (request.sending) return
        Log.i(TAG, "PROCEDIMIENTO: reintento pedido por el usuario (clientRequestId=${request.clientRequestId})")
        sendProcedure(request)
    }

    fun discardProcedureRequest(chatId: String) { _procedureRequests.value = _procedureRequests.value - chatId }

    private fun sendProcedure(request: ProcedureRequest) {
        val chatId = request.chatId
        _procedureRequests.value = _procedureRequests.value + (chatId to request.copy(sending = true, unknown = false))
        setNotice(chatId, "Iniciando «${request.name}» en la PC…")
        scope.launch {
            try {
                val transport = transport() ?: return@launch
                val path = "/api/v1/chats/" + URLEncoder.encode(chatId, "UTF-8") + "/procedures/" + URLEncoder.encode(request.name, "UTF-8") + "/run"
                val inputs = JSONObject().apply { request.inputs.forEach { (key, value) -> put(key, value) } }
                val body = JSONObject().put("inputs", inputs).put("clientRequestId", request.clientRequestId).toString()
                val (code, text) = transport.request("POST", path, signedHeaders("POST", path, body), body)
                if (BuildConfig.DEBUG && loseNextSendResponse) {
                    loseNextSendResponse = false
                    Log.i(TAG, "DEPURACION: la PC respondio HTTP $code al procedimiento pero se descarta la respuesta; se puede reintentar con el mismo clientRequestId=${request.clientRequestId}")
                    throw IOException("respuesta descartada (depuracion)")
                }
                val error = errorOf(text, code)
                Log.i(TAG, "PROCEDIMIENTO: ${request.name} chat=$chatId clientRequestId=${request.clientRequestId} -> HTTP $code${if (code == 200) " runId=${runCatching { JSONObject(text).optString("runId") }.getOrDefault("")} duplicado=${runCatching { JSONObject(text).optBoolean("duplicate") }.getOrDefault(false)}" else " ($error)"}")
                val message = when (code) {
                    200 -> if (JSONObject(text).optBoolean("duplicate")) "La PC ya lo tenía: no se inició dos veces." else "Iniciado en la PC. Si tiene acciones, pide una aprobación."
                    400 -> if (error == "bad_inputs") "Faltan o sobran datos del procedimiento." else "La PC no entendió el pedido ($error)."
                    401 -> when (error) {
                        "unauthorized" -> { onRevoked(); return@launch }
                        "stale" -> { refreshMe(); "La hora del teléfono no coincidía con la de la PC; ya se ajustó: probá de nuevo." }
                        else -> "La PC rechazó la firma ($error)."
                    }
                    403 -> if (error == "not_remote") "Ese procedimiento no se puede iniciar desde el teléfono." else { refreshMe(); "Este teléfono ya no tiene control. Pedilo de nuevo." }
                    404 -> "Ese procedimiento ya no está en la PC (o se editó fuera de Amatista)."
                    409 -> when (error) {
                        "busy" -> "Ese chat está trabajando en la PC: probá cuando termine."
                        "not_connected" -> "Este chat no está conectado en la PC: conectalo allá."
                        "no_workspace" -> "Este chat no tiene un proyecto abierto en la PC."
                        "invalid_procedure" -> "El procedimiento ya no es válido en la PC: hay que volver a crearlo allá."
                        "request_id_conflict" -> "La PC ya usó ese pedido para otra cosa."
                        else -> "La PC no lo inició ($error)."
                    }
                    413 -> "Los datos son demasiado largos."
                    429 -> "Demasiados pedidos seguidos: esperá un minuto."
                    else -> "La PC respondió HTTP $code."
                }
                _procedureRequests.value = _procedureRequests.value - chatId
                setNotice(chatId, message)
            } catch (e: Exception) {
                Log.w(TAG, "PROCEDIMIENTO fallo: ${e.javaClass.simpleName}: ${e.message}")
                _procedureRequests.value = _procedureRequests.value + (chatId to request.copy(sending = false, unknown = true))
                setNotice(chatId, if (PinnedTransport.isPinMismatch(e)) "El certificado de la PC no coincide: no se envió nada."
                    else "No se supo si la PC lo recibió. Reintentar usa el mismo pedido: no lo inicia dos veces.")
            } finally {
                refreshProceduresAsync(chatId)
            }
        }
    }

    // ---------------------------------------------------------------- decision 12: panico remoto
    /** Detener todo en la PC y desarmar el control de escritorio y el navegador. Con control y firma. */
    fun panic() {
        if (_panicRequest.value?.sending == true) return
        val request = PanicRequest(UUID.randomUUID().toString())
        Log.i(TAG, "PANICO: pedido (clientRequestId=${request.clientRequestId})")
        sendPanic(request)
    }

    fun retryPanic() {
        val request = _panicRequest.value ?: return
        if (request.sending) return
        Log.i(TAG, "PANICO: reintento con el mismo id (clientRequestId=${request.clientRequestId})")
        sendPanic(request)
    }

    private fun sendPanic(request: PanicRequest) {
        _panicRequest.value = request.copy(sending = true, unknown = false)
        _panicNotice.value = "Deteniendo todo en la PC…"
        scope.launch {
            try {
                val transport = transport() ?: return@launch
                val path = "/api/v1/panic"
                val body = JSONObject().put("clientRequestId", request.clientRequestId).toString()
                val (code, text) = transport.request("POST", path, signedHeaders("POST", path, body), body)
                if (BuildConfig.DEBUG && loseNextSendResponse) {
                    loseNextSendResponse = false
                    Log.i(TAG, "DEPURACION: la PC respondio HTTP $code al panico pero se descarta la respuesta; se puede reintentar con el mismo clientRequestId=${request.clientRequestId}")
                    throw IOException("respuesta descartada (depuracion)")
                }
                val error = errorOf(text, code)
                val json = runCatching { JSONObject(text) }.getOrNull()
                Log.i(TAG, "PANICO: clientRequestId=${request.clientRequestId} -> HTTP $code${if (code == 200) " detenidos=${json?.optInt("cancelled")} codex=${json?.optInt("destructive")} escritorio=${json?.optInt("disarmedDesktop")} navegador=${json?.optInt("disarmedBrowser")} duplicado=${json?.optBoolean("duplicate")}" else " ($error)"}")
                _panicNotice.value = when (code) {
                    200 -> {
                        val cancelled = json?.optInt("cancelled") ?: 0
                        val codex = json?.optInt("destructive") ?: 0
                        val desktop = json?.optInt("disarmedDesktop") ?: 0
                        val browser = json?.optInt("disarmedBrowser") ?: 0
                        val head = if (json?.optBoolean("duplicate") == true) "La PC ya lo había hecho (no se repitió): " else "Hecho: "
                        head + "se detuvieron $cancelled turno(s)" +
                            (if (codex > 0) " ($codex de Codex: hay que reconectarlos en la PC)" else "") +
                            "; control de escritorio desarmado en $desktop chat(s) y navegador en $browser. Volver a armarlos es en la PC."
                    }
                    401 -> when (error) {
                        "unauthorized" -> { onRevoked(); return@launch }
                        "stale" -> { refreshMe(); "La hora del teléfono no coincidía con la de la PC; ya se ajustó: probá de nuevo." }
                        else -> "La PC rechazó la firma ($error)."
                    }
                    403 -> { refreshMe(); "Este teléfono ya no tiene control. Pedilo de nuevo." }
                    429 -> "Demasiados pedidos seguidos: esperá un minuto."
                    else -> "La PC respondió HTTP $code ($error)."
                }
                _panicRequest.value = null
            } catch (e: Exception) {
                Log.w(TAG, "PANICO fallo: ${e.javaClass.simpleName}: ${e.message}")
                _panicRequest.value = request.copy(sending = false, unknown = true)
                _panicNotice.value = if (PinnedTransport.isPinMismatch(e)) "El certificado de la PC no coincide: no se envió nada."
                    else "No se supo si la PC lo recibió. Reintentar usa el mismo pedido: no detiene nada dos veces."
            }
        }
    }

    fun procedureStatusLabel(status: String): String = when (status) {
        "completado" -> "Completado"
        "pendiente_de_comprobar" -> "Pendiente de comprobar"
        "fallido" -> "Fallido"
        "no_iniciado" -> "No iniciado (no se hizo nada)"
        "cancelado" -> "Cancelado"
        else -> status
    }

    // ---------------------------------------------------------------- notificaciones
    const val CHANNEL_TURNS = "turnos"
    const val CHANNEL_SERVICE = "conexion"

    private fun createChannels() {
        if (Build.VERSION.SDK_INT < 26) return
        val manager = context.getSystemService(NotificationManager::class.java)
        manager.createNotificationChannel(NotificationChannel(CHANNEL_TURNS, "Turnos terminados", NotificationManager.IMPORTANCE_DEFAULT))
        manager.createNotificationChannel(NotificationChannel(CHANNEL_SERVICE, "Conexion con la PC", NotificationManager.IMPORTANCE_LOW))
    }

    private fun notifyFinished(chatId: String, title: String) {
        Log.i(TAG, "NOTIFICACION: termino \"$title\"")
        if (Build.VERSION.SDK_INT >= 33 && ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) return
        val notification = NotificationCompat.Builder(context, CHANNEL_TURNS)
            .setSmallIcon(android.R.drawable.stat_notify_chat)
            .setContentTitle("Termino en la PC")
            .setContentText(title)
            .setAutoCancel(true)
            .build()
        NotificationManagerCompat.from(context).notify(chatId.hashCode(), notification)
    }

    private fun sha256Hex(value: String): String =
        MessageDigest.getInstance("SHA-256").digest(value.toByteArray(Charsets.UTF_8)).joinToString("") { "%02x".format(it) }
}
