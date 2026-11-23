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
import org.json.JSONObject
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URLEncoder
import java.security.MessageDigest
import java.security.SecureRandom

data class ChatSummary(val id: String, val title: String, val project: String?, val updatedAt: String)
data class ChatMessage(val id: String, val role: String, val text: String, val createdAt: String, val attachments: List<String>)
/** E5.2: `runId` = la ejecucion en curso; cancelar la exige (una cancelacion tardia nunca corta un turno nuevo). */
data class ActivityInfo(val title: String, val startedAt: Long, val runId: String? = null)
data class LiveTurn(val text: String = "", val status: String? = null, val running: Boolean = true)

/** E5.2: lo que la PC dice de este telefono (GET /api/v1/me). */
data class MeInfo(val scopes: List<String>, val controlEnabled: Boolean, val controlExpiresAt: String?, val keyProtection: String?) {
    val hasControl: Boolean get() = "control" in scopes
}
data class TaskSummary(val id: String, val title: String, val evidenceState: String, val updatedAt: String)
data class TaskView(val id: String, val title: String, val objective: String, val evidenceState: String, val constraints: List<String>,
                    val criteria: List<String>, val runs: List<String>, val checks: List<String>, val gaps: Int)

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
    private val _notices = MutableStateFlow<Map<String, String>>(emptyMap())
    val notices: StateFlow<Map<String, String>> = _notices
    /** Hora de la PC menos la del telefono: la firma lleva la hora y la PC la acepta con ±2 min. */
    @Volatile private var clockOffsetMs = 0L

    fun init(appContext: Context) {
        if (::context.isInitialized) return
        context = appContext.applicationContext
        store = SecureStore(context)
        createChannels()
        if (store.pairing() != null && store.token() != null) {
            _phase.value = Phase.Paired
            _keyProtection.value = runCatching { store.keyProtection() }.getOrNull()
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
            ChatSummary(s.getString("id"), s.optString("title", "(sin titulo)"), s.optString("workspaceName").ifEmpty { null }, s.optString("updatedAt"))
        }.sortedByDescending { it.updatedAt }
        val byChat = json.getJSONObject("messages")
        val messages = byChat.keys().asSequence().associateWith { chatId ->
            val arr = byChat.getJSONArray(chatId)
            (0 until arr.length()).map { i ->
                val m = arr.getJSONObject(i)
                val attachments = m.optJSONArray("attachments")?.let { a -> (0 until a.length()).map { a.getJSONObject(it).optString("name") } } ?: emptyList()
                ChatMessage(m.getString("id"), m.optString("role"), m.optString("text"), m.optString("createdAt"), attachments)
            }
        }
        _chats.value = list
        _messages.value = messages
        Log.i(TAG, "CHATS: ${list.size} chats leidos (${messages.values.sumOf { it.size }} mensajes)")
        val (pcode, ptext) = transport.request("GET", "/api/v0/projects", mapOf("Authorization" to "Bearer $token"))
        if (pcode == 200) {
            val arr = JSONObject(ptext).getJSONArray("projects")
            _projects.value = (0 until arr.length()).map { arr.getString(it) }
        }
    }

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
                    "turn/started" -> LiveTurn(running = true)
                    "item/agentMessage/delta" -> current.copy(text = current.text + params?.optString("delta").orEmpty())
                    "item/toolCall/status" -> {
                        val name = params?.optString("name").orEmpty()
                        current.copy(status = if (params?.optString("phase") == "start") "Usando $name…" else "$name ${if (params?.optBoolean("ok") == true) "✓" else "✗"}")
                    }
                    "turn/completed", "turn/cancelled" -> {
                        scheduleRefresh()
                        _approvals.value = _approvals.value - chatId
                        current.copy(running = false, status = if (method == "turn/cancelled") "Cancelado en la PC" else null)
                    }
                    else -> current
                }
                _live.value = _live.value + (chatId to updated)
            }
            "agent:toolApproval" -> if (chatId != null) {
                _approvals.value = _approvals.value + (chatId to payload?.optString("title").orEmpty())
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
        store.clear()
        clearControlState()
        _phase.value = Phase.Failed("Esta PC revoco el acceso de este telefono. Para volver, emparejalo de nuevo.")
    }

    fun forget() {
        stopStream()
        store.clear()
        _chats.value = emptyList(); _messages.value = emptyMap(); _activity.value = emptyMap(); _live.value = emptyMap()
        _approvals.value = emptyMap(); _flags.value = emptyMap(); _projects.value = emptyList()
        clearControlState()
        _phase.value = Phase.Unpaired
    }

    private fun clearControlState() {
        _me.value = null; _control.value = ControlPhase.Idle; _tasks.value = null; _task.value = null; _notices.value = emptyMap()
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

    fun openTask(taskId: String) {
        _task.value = null
        scope.launch {
            try {
                val transport = transport() ?: return@launch
                val token = store.token() ?: return@launch
                val (code, text) = transport.request("GET", "/api/v1/tasks/" + URLEncoder.encode(taskId, "UTF-8"), auth(token))
                if (code == 401) { onRevoked(); return@launch }
                if (code != 200) { Log.w(TAG, "TAREA: HTTP $code"); return@launch }
                val json = JSONObject(text)
                val task = json.getJSONObject("task")
                val evidence = json.getJSONObject("evidence")
                fun strings(name: String) = task.optJSONArray(name)?.let { a -> (0 until a.length()).map { a.getString(it) } } ?: emptyList()
                val criteria = task.optJSONArray("acceptance")?.let { a ->
                    (0 until a.length()).map { i ->
                        val c = a.getJSONObject(i)
                        val check = if (c.isNull("check")) "revisión humana" else "comprobación: ${c.optString("check")}"
                        "${c.optString("text")} (${if (c.optBoolean("required")) "obligatorio" else "opcional"}, $check)"
                    }
                } ?: emptyList()
                val runs = json.optJSONArray("runs")?.let { a ->
                    (0 until a.length()).map { i ->
                        val r = a.getJSONObject(i)
                        val engine = r.optJSONObject("engine")
                        "${r.optString("lifecycle")} · ${engine?.optString("modelId").orEmpty()} · ${r.optString("startedAt").take(16).replace('T', ' ')} · ${r.optInt("changedFiles")} archivos"
                    }
                } ?: emptyList()
                val checks = json.optJSONArray("checks")?.let { a ->
                    (0 until a.length()).map { i ->
                        val c = a.getJSONObject(i)
                        "${c.optString("criterionId")}: ${c.optString("status")}${if (c.optBoolean("obsolete")) " (obsoleta)" else ""}"
                    }
                } ?: emptyList()
                _task.value = TaskView(
                    task.getString("id"), task.optString("title"), task.optString("objective"), evidence.optString("state"),
                    strings("constraints"), criteria, runs, checks, evidence.optJSONArray("gaps")?.length() ?: 0
                )
                Log.i(TAG, "TAREA: ${task.optString("title")} -- ${evidence.optString("state")}, ${criteria.size} criterios")
            } catch (e: Exception) {
                Log.w(TAG, "TAREA fallo: ${e.javaClass.simpleName}: ${e.message}")
            }
        }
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
