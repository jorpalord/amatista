package com.amatista.remote

import android.Manifest
import android.content.Intent
import android.graphics.BitmapFactory
import android.os.Build
import android.os.Bundle
import android.util.Log
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.content.ContextCompat
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanOptions
import java.io.File

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        RemoteSession.init(applicationContext)
        handleDebugIntent(intent)
        setContent {
            MaterialTheme(colorScheme = darkColorScheme()) {
                Surface(modifier = Modifier.fillMaxSize()) { ViewerApp(onQrText = ::onQrText) }
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handleDebugIntent(intent)
    }

    private fun onQrText(text: String) {
        val link = PairingLink.parse(text)
        if (link == null) {
            Log.w(TAG, "QR: el contenido no es un QR de emparejamiento de Amatista")
            return
        }
        RemoteSession.startPairing(link, "${Build.MANUFACTURER} ${Build.MODEL}")
    }

    /**
     * Solo en builds de depuracion, para la verificacion automatizada en el emulador (sin camara real):
     * `--es qr_image <archivo>` decodifica una CAPTURA del QR real (dejada en la carpeta propia de la app) con el mismo
     * decodificador que "Elegir una imagen del QR"; `--es qr_text <url>` usa el texto ya leido.
     */
    private fun handleDebugIntent(intent: Intent?) {
        if (!BuildConfig.DEBUG || intent == null) return
        intent.getStringExtra("qr_image")?.let { name ->
            val file = File(getExternalFilesDir(null), name)
            val bitmap = BitmapFactory.decodeFile(file.absolutePath)
            val text = bitmap?.let { QrDecoder.decode(it) }
            Log.i(TAG, "QR (depuracion): imagen ${file.name} ${if (bitmap == null) "no se pudo leer" else "${bitmap.width}x${bitmap.height}"} -> ${if (text == null) "sin QR" else "QR decodificado"}")
            text?.let { onQrText(it) }
        }
        intent.getStringExtra("qr_text")?.let { onQrText(it) }
        // E5.3: la proxima respuesta a un envio se pierde (como un corte justo despues de que la PC lo recibio).
        if (intent.getBooleanExtra("lose_next_send_response", false)) {
            RemoteSession.loseNextSendResponse = true
            Log.i(TAG, "DEPURACION: la proxima respuesta a un envio se va a descartar")
        }
    }
}

@Composable
private fun ViewerApp(onQrText: (String) -> Unit) {
    val phase by RemoteSession.phase.collectAsState()
    when (phase) {
        is Phase.Paired -> PairedApp()
        else -> PairScreen(phase, onQrText)
    }
}

// ------------------------------------------------------------------------------------------------ emparejar
@Composable
private fun PairScreen(phase: Phase, onQrText: (String) -> Unit) {
    val context = androidx.compose.ui.platform.LocalContext.current
    val scan = rememberLauncherForActivityResult(ScanContract()) { result -> result.contents?.let(onQrText) }
    val pick = rememberLauncherForActivityResult(ActivityResultContracts.PickVisualMedia()) { uri ->
        uri ?: return@rememberLauncherForActivityResult
        val bitmap = context.contentResolver.openInputStream(uri)?.use { BitmapFactory.decodeStream(it) }
        bitmap?.let { QrDecoder.decode(it) }?.let(onQrText)
    }
    Column(Modifier.fillMaxSize().safeDrawingPadding().padding(24.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) {
        Text("Amatista", style = MaterialTheme.typography.headlineMedium)
        Text("Ver los chats de tu PC desde el teléfono. Al emparejar es solo lectura (también las tareas, con sus cambios y comprobaciones); mandar mensajes, detener un turno, aceptar tareas y responder aprobaciones es un permiso aparte, que se pide después y se confirma en la PC.", color = Color(0xFFB0B0B0))
        when (phase) {
            is Phase.Verifying -> Row(verticalAlignment = androidx.compose.ui.Alignment.CenterVertically) {
                CircularProgressIndicator(Modifier.padding(end = 12.dp)); Text(phase.detail)
            }
            is Phase.AwaitingConfirmation -> {
                Text("Confirmá en la PC que ves este mismo código:")
                Text("${phase.sas.take(3)} ${phase.sas.drop(3)}", fontSize = 44.sp, fontFamily = FontFamily.Monospace, color = Color(0xFFF0C48A))
                Row(verticalAlignment = androidx.compose.ui.Alignment.CenterVertically) {
                    CircularProgressIndicator(Modifier.padding(end = 12.dp)); Text("Esperando la confirmación en la PC…")
                }
            }
            is Phase.Failed -> {
                Text(phase.message, color = Color(0xFFFF8A80))
                TextButton(onClick = { RemoteSession.resetPairingError() }) { Text("Volver a intentar") }
            }
            else -> {
                Text("En la PC: Configuración → Acceso remoto → Emparejar teléfono. Después escaneá el QR.", color = Color(0xFFB0B0B0))
                Button(onClick = {
                    scan.launch(ScanOptions().setDesiredBarcodeFormats(ScanOptions.QR_CODE).setPrompt("Escaneá el QR que muestra Amatista").setBeepEnabled(false).setOrientationLocked(false))
                }, modifier = Modifier.fillMaxWidth()) { Text("Escanear el QR de Amatista") }
                OutlinedButton(onClick = { pick.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly)) }, modifier = Modifier.fillMaxWidth()) {
                    Text("Elegir una imagen del QR")
                }
            }
        }
    }
}

// ------------------------------------------------------------------------------------------------ emparejado
@Composable
private fun PairedApp() {
    val context = androidx.compose.ui.platform.LocalContext.current
    val notificationPermission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { }
    LaunchedEffect(Unit) {
        if (Build.VERSION.SDK_INT >= 33 && ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) != android.content.pm.PackageManager.PERMISSION_GRANTED) {
            notificationPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
        }
        ContextCompat.startForegroundService(context, Intent(context, ViewerService::class.java))
        RemoteSession.startStream()
    }
    var openChat by remember { mutableStateOf<String?>(null) }
    var tasksOpen by remember { mutableStateOf(false) }
    var openTask by remember { mutableStateOf<String?>(null) }
    var proceduresOpen by remember { mutableStateOf(false) }
    val chat = openChat
    val task = openTask
    when {
        task != null -> TaskScreen(task, onBack = { openTask = null })
        tasksOpen -> TasksScreen(onOpen = { openTask = it }, onBack = { tasksOpen = false })
        chat != null && proceduresOpen -> ProceduresScreen(chat, onBack = { proceduresOpen = false })
        chat != null -> ChatScreen(chat, onBack = { openChat = null }, onProcedures = { proceduresOpen = true })
        else -> ChatListScreen(onOpen = { openChat = it }, onTasks = { tasksOpen = true })
    }
}

// ------------------------------------------------------------------------------------------------ E5.2: control
@Composable
private fun ControlCard() {
    val me by RemoteSession.me.collectAsState()
    val control by RemoteSession.control.collectAsState()
    val info = me ?: return // PC sin /api/v1: solo lectura, sin nada que mostrar
    Column(Modifier.fillMaxWidth().padding(top = 8.dp).background(Color(0xFF2B2420), RoundedCornerShape(10.dp)).padding(10.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        when {
            info.hasControl -> {
                Text("Control activo: podés mandar mensajes a un chat conectado, detener turnos, aceptar tareas, responder aprobaciones e iniciar procedimientos desde acá.", color = Color(0xFFE8B9A4))
                PanicButton()
                Text("Vence el ${info.controlExpiresAt?.take(10) ?: "?"} si no se usa · firma: ${info.keyProtection ?: "?"}", color = Color(0xFF9E9E9E), fontSize = 12.sp)
            }
            !info.controlEnabled -> Text(
                "Control: la PC no lo permite. Se habilita en la PC: Configuración → Acceso remoto → Control desde el teléfono.",
                color = Color(0xFF9E9E9E), fontSize = 12.sp
            )
            else -> when (val phase = control) {
                is ControlPhase.AwaitingConfirmation -> {
                    Text("Confirmá en la PC que ves este mismo código:")
                    Text("${phase.sas.take(3)} ${phase.sas.drop(3)}", fontSize = 36.sp, fontFamily = FontFamily.Monospace, color = Color(0xFFF0C48A))
                    Row(verticalAlignment = androidx.compose.ui.Alignment.CenterVertically) {
                        CircularProgressIndicator(Modifier.padding(end = 12.dp)); Text("Esperando la confirmación en la PC…")
                    }
                }
                is ControlPhase.Requesting -> Text("Pidiendo control…")
                is ControlPhase.Failed -> {
                    Text(phase.message, color = Color(0xFFFF8A80))
                    TextButton(onClick = { RemoteSession.resetControlError() }) { Text("Volver a intentar") }
                }
                ControlPhase.Idle -> {
                    Text("Con control podés mandar mensajes a un chat conectado en la PC, detener un turno en curso, aceptar una tarea que revisaste, responder aprobaciones (aprobar solo las blandas; rechazar cualquiera) e iniciar los procedimientos que la PC marcó como remotos. Se confirma en la PC con 6 dígitos y cada pedido va firmado con una clave que no sale del teléfono.", color = Color(0xFF9E9E9E), fontSize = 12.sp)
                    OutlinedButton(onClick = { RemoteSession.requestControl() }, modifier = Modifier.fillMaxWidth()) { Text("Pedir control") }
                }
            }
        }
        if (control !is ControlPhase.AwaitingConfirmation) {
            TextButton(onClick = { RemoteSession.refreshMeAsync() }) { Text("Actualizar") }
        }
    }
}

// ------------------------------------------------------------------------------------------------ decision 12: panico
/** Detener todo en la PC, con confirmacion: todos los turnos en curso y el control de escritorio y el navegador. */
@Composable
private fun PanicButton() {
    val request by RemoteSession.panicRequest.collectAsState()
    val notice by RemoteSession.panicNotice.collectAsState()
    var confirm by remember { mutableStateOf(false) }
    Button(
        onClick = { confirm = true },
        enabled = request?.sending != true,
        colors = androidx.compose.material3.ButtonDefaults.buttonColors(containerColor = Color(0xFFB3261E), contentColor = Color.White),
        modifier = Modifier.fillMaxWidth()
    ) { Text("Pánico: detener todo en la PC") }
    notice?.let { Text(it, color = Color(0xFFE8B9A4), fontSize = 12.sp) }
    if (request?.unknown == true) TextButton(onClick = { RemoteSession.retryPanic() }) { Text("Reintentar el pánico") }
    if (confirm) AlertDialog(
        onDismissRequest = { confirm = false },
        title = { Text("¿Detener todo en la PC?") },
        text = { Text("Detiene todos los turnos que estén trabajando en la PC, en cualquier chat, y desarma el control de escritorio y el navegador. Volver a armarlos es solo en la PC.") },
        confirmButton = { Button(onClick = { confirm = false; RemoteSession.panic() }) { Text("Detener todo") } },
        dismissButton = { TextButton(onClick = { confirm = false }) { Text("Cancelar") } }
    )
}

// ------------------------------------------------------------------------------------------------ E5.2: tareas
@Composable
private fun TasksScreen(onOpen: (String) -> Unit, onBack: () -> Unit) {
    BackHandler(onBack = onBack)
    val tasks by RemoteSession.tasks.collectAsState()
    LaunchedEffect(Unit) { RemoteSession.refreshTasks() }
    Column(Modifier.fillMaxSize().safeDrawingPadding().padding(16.dp)) {
        Row(verticalAlignment = androidx.compose.ui.Alignment.CenterVertically) {
            TextButton(onClick = onBack) { Text("← Chats") }
            Text("Tareas", style = MaterialTheme.typography.titleMedium)
        }
        val list = tasks
        when {
            list == null -> Text("Cargando…", color = Color(0xFF9E9E9E))
            list.isEmpty() -> Text("No hay tareas en la PC.", color = Color(0xFF9E9E9E))
            else -> LazyColumn(Modifier.weight(1f)) {
                items(list, key = { it.id }) { task ->
                    Column(Modifier.fillMaxWidth().clickable { onOpen(task.id) }.padding(vertical = 10.dp)) {
                        Text(task.title, fontWeight = FontWeight.SemiBold)
                        Text("${RemoteSession.evidenceLabel(task.evidenceState)} · ${task.updatedAt.take(16).replace('T', ' ')}", color = Color(0xFF9E9E9E), fontSize = 12.sp)
                    }
                    HorizontalDivider()
                }
            }
        }
    }
}

@Composable
private fun TaskScreen(taskId: String, onBack: () -> Unit) {
    BackHandler(onBack = onBack)
    val task by RemoteSession.task.collectAsState()
    val me by RemoteSession.me.collectAsState()
    val notice by RemoteSession.taskNotice.collectAsState()
    var confirm by remember { mutableStateOf(false) }
    LaunchedEffect(taskId) { RemoteSession.openTask(taskId) }
    Column(Modifier.fillMaxSize().safeDrawingPadding().padding(16.dp)) {
        Row(verticalAlignment = androidx.compose.ui.Alignment.CenterVertically) {
            TextButton(onClick = onBack) { Text("← Tareas") }
            Spacer(Modifier.weight(1f))
            TextButton(onClick = { RemoteSession.openTask(taskId, keep = true) }) { Text("Actualizar") }
        }
        val t = task?.takeIf { it.id == taskId }
        if (t == null) {
            Text(notice ?: "Cargando…", color = Color(0xFF9E9E9E))
            return@Column
        }
        val stateLabel = RemoteSession.evidenceLabel(t.evidenceState)
        LazyColumn(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            item { Text(t.title, style = MaterialTheme.typography.titleMedium) }
            item { Text("Estado: $stateLabel${if (t.gaps > 0) " · faltan ${t.gaps} comprobaciones" else ""}", color = Color(0xFFC5935F)) }
            t.acceptedAt?.let { at ->
                item {
                    Text("Aceptada el ${RemoteSession.localTime(at)} desde ${if (t.acceptedSource == "phone") "el teléfono" else "la PC"}." +
                        if (t.acceptanceStale) " El trabajo cambió después: esa aceptación ya no vale." else "",
                        color = if (t.acceptanceStale) Color(0xFFFF8A80) else Color(0xFF9E9E9E), fontSize = 12.sp)
                }
            }
            if (t.workspaceNames.isNotEmpty()) item { Text("Workspace: ${t.workspaceNames.joinToString(", ")}", color = Color(0xFF9E9E9E), fontSize = 12.sp) }
            item { Text("Objetivo: ${t.objective}") }
            if (t.constraints.isNotEmpty()) item { Text("Restricciones: ${t.constraints.joinToString("; ")}", color = Color(0xFF9E9E9E), fontSize = 13.sp) }
            item { Text("Criterios", fontWeight = FontWeight.SemiBold) }
            if (t.criteria.isEmpty()) item { Text("Sin criterios: se acepta solo por revisión humana.", color = Color(0xFF9E9E9E), fontSize = 13.sp) }
            items(t.criteria, key = { "c-" + it.id }) { c ->
                val latest = t.checks.lastOrNull { it.criterionId == c.id }
                Column {
                    Text("• ${c.text} (${if (c.required) "obligatorio" else "opcional"})" +
                        (latest?.let { " — ${RemoteSession.checkLabel(it.status)}${if (it.obsolete) " (obsoleta)" else ""}" } ?: ""), fontSize = 13.sp)
                    Text(c.procedure, color = Color(0xFF9E9E9E), fontSize = 12.sp)
                }
            }
            item { Text("Ejecuciones (${t.runs.size})", fontWeight = FontWeight.SemiBold) }
            if (t.runs.isEmpty()) item { Text("Ninguna todavía.", color = Color(0xFF9E9E9E), fontSize = 13.sp) }
            items(t.runs.withIndex().reversed().toList(), key = { "r-" + it.value.id }) { (index, run) -> RunCard(run, index + 1) }
            item { Text("Comprobaciones (${t.checks.size})", fontWeight = FontWeight.SemiBold) }
            if (t.checks.isEmpty()) item { Text("Ninguna todavía.", color = Color(0xFF9E9E9E), fontSize = 13.sp) }
            items(t.checks.reversed(), key = { "k-" + it.id }) { check ->
                CheckCard(check, t.criteria.firstOrNull { it.id == check.criterionId }?.text ?: check.criterionId)
            }
            if (!t.detailed) item { Text("Esta PC no manda los archivos cambiados ni las salidas: hace falta actualizar Amatista.", color = Color(0xFF9E9E9E), fontSize = 12.sp) }
            item {
                Column(Modifier.padding(top = 8.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    notice?.let { Text(it, color = Color(0xFFC5935F), fontSize = 13.sp) }
                    when {
                        t.evidenceState == "aceptado" -> Text("Aceptada.", color = Color(0xFF81C784))
                        me?.hasControl == true && t.detailed -> Button(onClick = { confirm = true }) { Text("Aceptar la tarea") }
                        me?.hasControl == true -> Text("Esta PC todavía no acepta tareas desde el teléfono.", color = Color(0xFF9E9E9E), fontSize = 12.sp)
                        else -> Text("Para aceptarla desde el teléfono hace falta el control (Pedir control, en la lista de chats).", color = Color(0xFF9E9E9E), fontSize = 12.sp)
                    }
                }
            }
        }
        if (confirm) {
            val incomplete = t.evidenceState != "comprobado"
            AlertDialog(
                onDismissRequest = { confirm = false },
                title = { Text("¿Aceptar la tarea?") },
                text = {
                    Text(if (incomplete) "La tarea está en «$stateLabel»${if (t.gaps > 0) " y faltan ${t.gaps} comprobación(es) obligatoria(s)" else ""}. ¿Aceptarla igual? La aceptación queda registrada con ese estado."
                        else "Todas las comprobaciones obligatorias pasaron. La aceptación queda registrada desde este teléfono.")
                },
                confirmButton = { TextButton(onClick = { confirm = false; RemoteSession.acceptTask(incomplete) }) { Text(if (incomplete) "Aceptar igual" else "Aceptar") } },
                dismissButton = { TextButton(onClick = { confirm = false }) { Text("Cancelar") } }
            )
        }
    }
}

/** E5.4: una ejecucion; tocarla muestra el detalle (modelo, consumo, archivos cambiados, errores y notas). */
@Composable
private fun RunCard(run: RunView, number: Int) {
    // rememberSaveable: una fila que sale de la pantalla se descarta; con remember se volvia a cerrar al bajar.
    var open by rememberSaveable(run.id) { mutableStateOf(false) }
    val hasErrors = run.errors.isNotEmpty() || run.error != null
    Column(Modifier.fillMaxWidth().background(Color(0xFF1E1E1E), RoundedCornerShape(8.dp)).clickable { open = !open }.padding(10.dp),
        verticalArrangement = Arrangement.spacedBy(3.dp)) {
        Text("Ejecución $number · ${RemoteSession.lifecycleLabel(run.lifecycle)} ${if (open) "▾" else "▸"}", fontWeight = FontWeight.SemiBold, fontSize = 14.sp)
        Text("${RemoteSession.localTime(run.startedAt)} · ${RemoteSession.durationText(run.startedAt, run.endedAt)} · ${run.changedFiles} archivo(s)${if (hasErrors) " · con errores" else ""}",
            color = Color(0xFF9E9E9E), fontSize = 12.sp)
        if (open) {
            if (run.engine.isNotEmpty()) Text(run.engine, color = Color(0xFFB0B0B0), fontSize = 12.sp)
            Text("${run.usage} · ${run.tools} · ${run.approvals}", color = Color(0xFFB0B0B0), fontSize = 12.sp)
            run.workspace?.let { Text(it, color = Color(0xFFB0B0B0), fontSize = 12.sp) }
            if (run.changedPaths.isNotEmpty()) {
                Text("Archivos cambiados (${run.changedFiles})", fontWeight = FontWeight.SemiBold, fontSize = 13.sp)
                run.changedPaths.forEach { Text(it, fontFamily = FontFamily.Monospace, fontSize = 12.sp) }
            }
            run.error?.let { Text(it, color = Color(0xFFFF8A80), fontSize = 12.sp) }
            run.errors.forEach { Text("Error: $it", color = Color(0xFFFF8A80), fontSize = 12.sp) }
            run.notes.forEach { (kind, text) ->
                Text(kind, color = Color(0xFF9E9E9E), fontSize = 11.sp)
                Text(text, fontSize = 12.sp)
            }
        }
    }
}

/** E5.4: una comprobacion; tocarla muestra su salida. */
@Composable
private fun CheckCard(check: CheckView, criterion: String) {
    var open by rememberSaveable(check.id) { mutableStateOf(false) }
    val color = when (check.status) { "passed" -> Color(0xFF81C784); "failed" -> Color(0xFFFF8A80); else -> Color(0xFFFFD54F) }
    Column(Modifier.fillMaxWidth().background(Color(0xFF1E1E1E), RoundedCornerShape(8.dp)).clickable(enabled = check.output != null) { open = !open }.padding(10.dp),
        verticalArrangement = Arrangement.spacedBy(3.dp)) {
        Row {
            Text(RemoteSession.checkLabel(check.status), color = color, fontWeight = FontWeight.SemiBold, fontSize = 13.sp)
            Text("  $criterion", fontSize = 13.sp)
        }
        Text("${RemoteSession.localTime(check.at)}${check.exitCode?.let { " · código $it" } ?: ""}${if (check.obsolete) " · obsoleta: el trabajo cambió después" else ""}" +
            if (check.output != null) (if (open) " ▾" else " · salida ▸") else "", color = Color(0xFF9E9E9E), fontSize = 12.sp)
        if (open && check.output != null) Text(check.output, fontFamily = FontFamily.Monospace, fontSize = 11.sp, color = Color(0xFFD0D0D0))
    }
}

/** E5.5: una aprobacion pendiente. Aprobar solo si la PC lo permite; rechazar siempre. */
@Composable
private fun ApprovalCard(chatId: String, approval: ApprovalView, busy: Boolean) {
    var open by rememberSaveable(approval.id) { mutableStateOf(false) }
    // Una blanda dice solo "Pide aprobación"; las demas, de que tipo son.
    val kindLabel = when (approval.kind) {
        "hard" -> " (acción dura)"
        "recipe-run" -> " (receta)"
        "codex-server-request" -> " (Codex)"
        else -> ""
    }
    Column(Modifier.fillMaxWidth().padding(top = 6.dp).background(Color(0xFF332B16), RoundedCornerShape(10.dp)).padding(10.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Text("Pide aprobación$kindLabel", color = Color(0xFFFFD54F), fontSize = 12.sp)
        Text(approval.title, fontWeight = FontWeight.SemiBold)
        if (approval.detail.isNotBlank()) {
            Text(if (open) "Ocultar detalle ▾" else "Ver detalle ▸", color = Color(0xFFB0B0B0), fontSize = 12.sp,
                modifier = Modifier.clickable { open = !open })
            if (open) Text(approval.detail, fontFamily = FontFamily.Monospace, fontSize = 11.sp, color = Color(0xFFD0D0D0),
                modifier = Modifier.heightIn(max = 260.dp).verticalScroll(rememberScrollState()))
        }
        approval.onlyAtPc?.let { Text(it, color = Color(0xFF9E9E9E), fontSize = 12.sp) }
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            if (approval.canApprove) Button(enabled = !busy, onClick = { RemoteSession.answerApproval(chatId, approval, true) }) { Text("Aprobar") }
            OutlinedButton(enabled = !busy, onClick = { RemoteSession.answerApproval(chatId, approval, false) }) { Text("Rechazar") }
        }
    }
}

@Composable
private fun LinkBadge() {
    val link by RemoteSession.link.collectAsState()
    val (text, color) = when (link) {
        LinkState.CONNECTED -> "● Conectado" to Color(0xFF81C784)
        LinkState.CONNECTING -> "● Conectando…" to Color(0xFFFFD54F)
        LinkState.RECONNECTING -> "● Reconectando…" to Color(0xFFFFD54F)
        LinkState.PIN_MISMATCH -> "● Certificado distinto: conexión bloqueada" to Color(0xFFFF8A80)
        LinkState.REVOKED -> "● Revocado por la PC" to Color(0xFFFF8A80)
        LinkState.STOPPED -> "● Detenido" to Color(0xFF9E9E9E)
    }
    Text(text, color = color, fontSize = 13.sp)
}

@Composable
private fun ChatListScreen(onOpen: (String) -> Unit, onTasks: () -> Unit) {
    val chats by RemoteSession.chats.collectAsState()
    val activity by RemoteSession.activity.collectAsState()
    val approvals by RemoteSession.approvals.collectAsState()
    val projects by RemoteSession.projects.collectAsState()
    val keyProtection by RemoteSession.keyProtection.collectAsState()
    val me by RemoteSession.me.collectAsState()
    val pc = RemoteSession.pairedPc()
    // La PC no avisa cuando cambia un permiso (dar, quitar o retirar el control): se vuelve a mirar cada 20 s.
    LaunchedEffect(Unit) {
        while (true) {
            RemoteSession.refreshMeAsync()
            kotlinx.coroutines.delay(20_000)
        }
    }
    Column(Modifier.fillMaxSize().safeDrawingPadding().padding(16.dp)) {
        Text(if (me?.hasControl == true) "Amatista · con control" else "Amatista · solo lectura", style = MaterialTheme.typography.titleLarge)
        LinkBadge()
        Text("PC ${pc?.host}:${pc?.port} · token en Keystore: ${keyProtection ?: "…"}", color = Color(0xFF9E9E9E), fontSize = 12.sp)
        if (projects.isNotEmpty()) Text("Proyectos: ${projects.joinToString(", ")}", color = Color(0xFF9E9E9E), fontSize = 12.sp)
        if (activity.isNotEmpty()) Text("${activity.size} trabajando en la PC ahora", color = Color(0xFFC5935F), modifier = Modifier.padding(top = 6.dp))
        ControlCard()
        if (me != null) TextButton(onClick = onTasks) { Text("Tareas →") }
        Spacer(Modifier.height(8.dp))
        LazyColumn(Modifier.weight(1f)) {
            items(chats, key = { it.id }) { chat ->
                Column(Modifier.fillMaxWidth().clickable { onOpen(chat.id) }.padding(vertical = 10.dp)) {
                    Text(chat.title, fontWeight = FontWeight.SemiBold)
                    Text(listOfNotNull(chat.project, chat.updatedAt.take(16).replace('T', ' ')).joinToString(" · "), color = Color(0xFF9E9E9E), fontSize = 12.sp)
                    if (activity.containsKey(chat.id)) Text("● trabajando en la PC", color = Color(0xFFC5935F), fontSize = 12.sp)
                    approvals[chat.id]?.let { Text("Aprobación pendiente en la PC: $it", color = Color(0xFFFFD54F), fontSize = 12.sp) }
                }
                HorizontalDivider()
            }
        }
        TextButton(onClick = { RemoteSession.forget() }) { Text("Olvidar esta PC") }
    }
}

@Composable
private fun ChatScreen(chatId: String, onBack: () -> Unit, onProcedures: () -> Unit) {
    BackHandler(onBack = onBack)
    val chats by RemoteSession.chats.collectAsState()
    val messages by RemoteSession.messages.collectAsState()
    val live by RemoteSession.live.collectAsState()
    val approvals by RemoteSession.approvals.collectAsState()
    val pendingApprovals by RemoteSession.pendingApprovals.collectAsState()
    val answering by RemoteSession.answering.collectAsState()
    val flags by RemoteSession.flags.collectAsState()
    val activity by RemoteSession.activity.collectAsState()
    val me by RemoteSession.me.collectAsState()
    val notices by RemoteSession.notices.collectAsState()
    val outbox by RemoteSession.outbox.collectAsState()
    val link by RemoteSession.link.collectAsState()
    val chat = chats.firstOrNull { it.id == chatId }
    val list = messages[chatId].orEmpty()
    val turn = live[chatId]
    val pending = outbox.filter { it.chatId == chatId }
    var draft by rememberSaveable(chatId) { mutableStateOf("") }
    val focusManager = LocalFocusManager.current
    val keyboard = LocalSoftwareKeyboardController.current
    LaunchedEffect(chatId) { RemoteSession.refreshChatsAsync(); RemoteSession.refreshApprovalsAsync(chatId) } // conectado o no, al dia
    Column(Modifier.fillMaxSize().safeDrawingPadding().padding(16.dp)) {
        Row(verticalAlignment = androidx.compose.ui.Alignment.CenterVertically) {
            TextButton(onClick = onBack) { Text("← Chats") }
            Text(chat?.title ?: chatId, style = MaterialTheme.typography.titleMedium, modifier = Modifier.weight(1f))
            // E5.6: los procedimientos remotos de este chat (solo con control).
            if (me?.hasControl == true) TextButton(onClick = onProcedures) { Text("Procedimientos") }
        }
        LinkBadge()
        flags[chatId]?.let { Text(it, color = Color(0xFFFF8A80), fontSize = 12.sp) }
        // E5.5: con control, cada pendiente con su detalle y sus botones (hasta 2; las demas, por numero). Sin control,
        // el titulo que llega por el stream, como en F0.
        val detailed = pendingApprovals[chatId].orEmpty()
        if (me?.hasControl == true && detailed.isNotEmpty()) {
            detailed.take(2).forEach { ApprovalCard(chatId, it, it.id in answering) }
            if (detailed.size > 2) Text("Y ${detailed.size - 2} más pendiente(s).", color = Color(0xFFFFD54F), fontSize = 12.sp)
        } else approvals[chatId]?.let { Text("Aprobación pendiente en la PC: $it (se responde en la PC)", color = Color(0xFFFFD54F), fontSize = 13.sp) }
        // E5.2: Detener, solo con el scope `control` y con un turno en curso del que la PC anuncio el runId.
        if (me?.hasControl == true && activity[chatId] != null) {
            OutlinedButton(onClick = { RemoteSession.cancelTurn(chatId) }, modifier = Modifier.fillMaxWidth().padding(top = 6.dp)) { Text("Detener en la PC") }
        }
        notices[chatId]?.let { Text(it, color = Color(0xFFE8B9A4), fontSize = 13.sp) }
        LazyColumn(Modifier.weight(1f).padding(top = 8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            items(list, key = { it.id }) { message -> MessageBubble(message.role, message.text, message.attachments, message.fromPhone) }
            // E5.3: lo escrito aca que la PC todavia no acepto (mismo id en cada reintento).
            items(pending, key = { "outbox-" + it.clientRequestId }) { item ->
                Column(Modifier.fillMaxWidth().background(Color(0xFF26303A), RoundedCornerShape(10.dp)).padding(10.dp)) {
                    Text("Vos · desde este teléfono", color = Color(0xFF9E9E9E), fontSize = 12.sp)
                    Text(item.text)
                    if (item.failed) {
                        Text(item.error ?: "La PC no lo mandó.", color = Color(0xFFFF8A80), fontSize = 12.sp)
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            TextButton(onClick = { RemoteSession.retrySend(item.clientRequestId) }) { Text("Reintentar") }
                            TextButton(onClick = { RemoteSession.discardSend(item.clientRequestId) }) { Text("Descartar") }
                        }
                    } else {
                        Text(if (item.waitingNetwork || link != LinkState.CONNECTED) "Pendiente: se manda solo al volver la conexión." else "Enviando…", color = Color(0xFFC5935F), fontSize = 12.sp)
                    }
                }
            }
            if (turn != null && (turn.running || turn.text.isNotEmpty())) {
                item(key = "live") {
                    Column(Modifier.fillMaxWidth().background(Color(0xFF2B2520), RoundedCornerShape(10.dp)).padding(10.dp)) {
                        Text(if (turn.running) "En curso en la PC…" else "Recién terminado (se ve completo cuando la PC lo guarde)", color = Color(0xFFC5935F), fontSize = 12.sp)
                        turn.status?.let { Text(it, color = Color(0xFF9E9E9E), fontSize = 12.sp) }
                        if (turn.text.isNotEmpty()) Text(turn.text)
                    }
                }
            }
        }
        // E5.3: escribir en el chat, solo con control. La PC usa el modelo y el historial de ese chat.
        if (me?.hasControl == true) {
            val connected = chat?.connected == true
            val busy = activity[chatId] != null
            val waiting = pending.any { !it.failed }
            val hint = when {
                !connected -> "Este chat no está conectado en la PC: para escribirle, conectalo allá."
                busy -> "Trabajando en la PC: podés escribir cuando termine."
                waiting -> "Esperando que la PC acepte el mensaje anterior."
                else -> null
            }
            hint?.let { Text(it, color = Color(0xFF9E9E9E), fontSize = 12.sp, modifier = Modifier.padding(top = 6.dp)) }
            if (!connected) TextButton(onClick = { RemoteSession.refreshChatsAsync() }) { Text("Actualizar") }
            Row(Modifier.fillMaxWidth().padding(top = 6.dp), verticalAlignment = androidx.compose.ui.Alignment.CenterVertically) {
                OutlinedTextField(
                    value = draft,
                    onValueChange = { draft = it.take(RemoteSession.MAX_MESSAGE_CHARS) },
                    label = { Text("Mensaje para la PC") },
                    modifier = Modifier.weight(1f),
                    maxLines = 4
                )
                Button(
                    // E5.5: al mandar se cierra el teclado; si no, empuja hacia arriba la cabecera del chat y una aprobacion
                    // que llegue no se ve hasta cerrarlo a mano.
                    onClick = { RemoteSession.sendMessage(chatId, draft); draft = ""; focusManager.clearFocus(); keyboard?.hide() },
                    enabled = draft.isNotBlank() && connected && !busy && !waiting,
                    modifier = Modifier.padding(start = 8.dp)
                ) { Text("Enviar") }
            }
        }
    }
}

// ------------------------------------------------------------------------------------------------ E5.6: procedimientos
/** Los procedimientos remotos de un chat: que comprueban antes y despues, que hacen, sus datos e Iniciar; las aprobaciones
 *  del chat (la corrida de uno que solo edita archivos se aprueba desde aca) y los ultimos resultados, que decide la
 *  comprobacion de despues, nunca haber hecho los pasos. */
@Composable
private fun ProceduresScreen(chatId: String, onBack: () -> Unit) {
    BackHandler(onBack = onBack)
    val chats by RemoteSession.chats.collectAsState()
    val procedures by RemoteSession.procedures.collectAsState()
    val requests by RemoteSession.procedureRequests.collectAsState()
    val pendingApprovals by RemoteSession.pendingApprovals.collectAsState()
    val answering by RemoteSession.answering.collectAsState()
    val activity by RemoteSession.activity.collectAsState()
    val notices by RemoteSession.notices.collectAsState()
    val chat = chats.firstOrNull { it.id == chatId }
    val state = procedures[chatId]
    val request = requests[chatId]
    val busy = activity[chatId] != null || state?.runningRunId != null
    val focusManager = LocalFocusManager.current
    val keyboard = LocalSoftwareKeyboardController.current
    LaunchedEffect(chatId) { RemoteSession.refreshProceduresAsync(chatId); RemoteSession.refreshApprovalsAsync(chatId) }
    Column(Modifier.fillMaxSize().safeDrawingPadding().padding(16.dp)) {
        Row(verticalAlignment = androidx.compose.ui.Alignment.CenterVertically) {
            TextButton(onClick = onBack) { Text("← Chat") }
            Text("Procedimientos", style = MaterialTheme.typography.titleMedium)
        }
        Text(chat?.title ?: chatId, color = Color(0xFF9E9E9E), fontSize = 12.sp)
        LinkBadge()
        pendingApprovals[chatId].orEmpty().take(2).forEach { ApprovalCard(chatId, it, it.id in answering) }
        if (busy) {
            Text("Trabajando en la PC…", color = Color(0xFFC5935F), fontSize = 13.sp, modifier = Modifier.padding(top = 6.dp))
            OutlinedButton(onClick = { RemoteSession.cancelTurn(chatId) }, modifier = Modifier.fillMaxWidth()) { Text("Detener en la PC") }
        }
        notices[chatId]?.let { Text(it, color = Color(0xFFE8B9A4), fontSize = 13.sp) }
        if (request?.unknown == true) Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            TextButton(onClick = { RemoteSession.retryProcedure(chatId) }) { Text("Reintentar «${request.name}»") }
            TextButton(onClick = { RemoteSession.discardProcedureRequest(chatId) }) { Text("Descartar") }
        }
        LazyColumn(Modifier.weight(1f).padding(top = 8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            when {
                state == null -> item { Text("Cargando…", color = Color(0xFF9E9E9E)) }
                !state.connected -> item { Text("Este chat no está conectado en la PC: para iniciar un procedimiento, conectalo allá.", color = Color(0xFF9E9E9E)) }
                state.procedures.isEmpty() -> item {
                    Text("Este proyecto no tiene procedimientos que se puedan iniciar desde el teléfono. Se crean en la PC y se marcan como remotos al aprobarlos.", color = Color(0xFF9E9E9E))
                }
            }
            if (state != null && state.connected) items(state.procedures, key = { "p-" + it.name }) { procedure ->
                ProcedureCard(chatId, procedure, last = state.runs.firstOrNull { it.name == procedure.name }, enabled = !busy && request?.sending != true,
                    onStart = { focusManager.clearFocus(); keyboard?.hide() })
            }
            if (state != null && state.runs.isNotEmpty()) {
                item { Text("Últimos resultados", fontWeight = FontWeight.SemiBold, modifier = Modifier.padding(top = 6.dp)) }
                items(state.runs, key = { "r-" + it.runId + it.endedAt }) { run -> ProcedureRunCard(run) }
            }
            item { TextButton(onClick = { RemoteSession.refreshProceduresAsync(chatId) }) { Text("Actualizar") } }
        }
    }
}

@Composable
private fun ProcedureCard(chatId: String, procedure: ProcedureView, last: ProcedureRunInfo?, enabled: Boolean, onStart: () -> Unit) {
    var open by rememberSaveable(chatId, procedure.name) { mutableStateOf(false) }
    val values = remember(chatId, procedure.name) { mutableStateOf(procedure.inputs.associate { it.first to "" }) }
    Column(Modifier.fillMaxWidth().background(Color(0xFF242A30), RoundedCornerShape(10.dp)).padding(10.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Text(procedure.name, fontWeight = FontWeight.SemiBold)
        if (procedure.description.isNotBlank()) Text(procedure.description, fontSize = 13.sp)
        Text("Queda completado si: ${procedure.verify.joinToString("; ")}", color = Color(0xFFA5D6A7), fontSize = 12.sp)
        // El ultimo resultado, al lado del boton: lo decidio la comprobacion de despues.
        last?.let { Text("Último: ${RemoteSession.procedureStatusLabel(it.status)} — ${it.reason}", color = statusColor(it.status), fontSize = 12.sp) }
        Text(if (open) "Ocultar detalle ▾" else "Ver detalle ▸", color = Color(0xFFB0B0B0), fontSize = 12.sp, modifier = Modifier.clickable { open = !open })
        if (open) {
            if (procedure.preconditions.isNotEmpty()) Text("Antes comprueba: ${procedure.preconditions.joinToString("; ")}", color = Color(0xFF9E9E9E), fontSize = 12.sp)
            Text(if (procedure.actions.isEmpty()) "No hace nada: solo comprueba." else "Hace: ${procedure.actions.joinToString("; ")}", color = Color(0xFF9E9E9E), fontSize = 12.sp)
            Text("Espera el resultado hasta ${procedure.verifyWaitSeconds} s.", color = Color(0xFF9E9E9E), fontSize = 12.sp)
        }
        procedure.inputs.forEach { (name, description) ->
            OutlinedTextField(
                value = values.value[name].orEmpty(),
                onValueChange = { text -> values.value = values.value + (name to text.take(1000)) },
                label = { Text(description.ifBlank { name }) },
                modifier = Modifier.fillMaxWidth(),
                maxLines = 3
            )
        }
        Button(
            enabled = enabled && procedure.inputs.all { values.value[it.first].orEmpty().isNotBlank() },
            onClick = { onStart(); RemoteSession.startProcedure(chatId, procedure.name, values.value) }
        ) { Text("Iniciar en la PC") }
    }
}

@Composable
private fun ProcedureRunCard(run: ProcedureRunInfo) {
    var open by rememberSaveable(run.runId + run.endedAt) { mutableStateOf(false) }
    val color = statusColor(run.status)
    Column(Modifier.fillMaxWidth().background(Color(0xFF242424), RoundedCornerShape(10.dp)).padding(10.dp).clickable { open = !open },
        verticalArrangement = Arrangement.spacedBy(2.dp)) {
        Text("${run.name} · ${RemoteSession.procedureStatusLabel(run.status)}", color = color, fontWeight = FontWeight.SemiBold)
        Text(run.reason, fontSize = 12.sp)
        Text("${run.endedAt.take(16).replace('T', ' ')} · acciones ${run.actionsDone}/${run.actionsTotal}${if (run.checks.isEmpty()) "" else if (open) " ▾" else " ▸"}", color = Color(0xFF9E9E9E), fontSize = 12.sp)
        if (open) run.checks.forEach { check ->
            val mark = when (check.outcome) { "ok" -> "✓"; "fail" -> "✗"; else -> "?" }
            Text("$mark ${if (check.phase == "pre") "Antes" else "Después"}: ${check.label} — ${check.detail}", fontSize = 12.sp, color = Color(0xFFD0D0D0))
        }
    }
}

private fun statusColor(status: String): Color = when (status) {
    "completado" -> Color(0xFF81C784)
    "fallido" -> Color(0xFFFF8A80)
    "pendiente_de_comprobar" -> Color(0xFFFFD54F)
    else -> Color(0xFF9E9E9E)
}

@Composable
private fun MessageBubble(role: String, text: String, attachments: List<String>, fromPhone: String? = null) {
    val mine = role == "user"
    Column(Modifier.fillMaxWidth().background(if (mine) Color(0xFF26303A) else Color(0xFF242424), RoundedCornerShape(10.dp)).padding(10.dp)) {
        val who = when {
            mine && fromPhone != null -> "Vos · desde el teléfono «$fromPhone»"
            mine -> "Vos"
            role == "assistant" -> "Amatista"
            else -> role
        }
        Text(who, color = Color(0xFF9E9E9E), fontSize = 12.sp)
        Text(text)
        if (attachments.isNotEmpty()) Text("Adjuntos: ${attachments.joinToString(", ")}", color = Color(0xFF9E9E9E), fontSize = 12.sp)
    }
}
