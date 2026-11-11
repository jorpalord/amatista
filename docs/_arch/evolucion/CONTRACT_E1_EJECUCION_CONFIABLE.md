# CONTRACT — Etapa 1: ejecución confiable

> **Estado:** diseño, sin implementar. Base: Amatista 0.16.0, `master` @ `6a06a35`.
> **Ruta:** [`RUTA_EVOLUCION_AMATISTA.md`](../RUTA_EVOLUCION_AMATISTA.md), etapa 1. **Plan e incrementos:** [`PLAN.md`](PLAN.md).
> **Depende de:** la base actual. Todas las etapas siguientes dependen de esta.
> Toda afirmación sobre el código actual cita archivo y línea de `master`. Lo que aparece como "propuesto" no existe todavía.

## 1. Objetivo

Que ningún resultado confirmado se mezcle ni se pierda por cambios de interfaz, reconexiones o cierres, y que tras un cierre inesperado se sepa qué quedó a medias sin anunciarlo como terminado. El motor (proceso principal) pasa a ser la fuente de verdad de lo que produce un turno; la interfaz de escritorio y Android consumen esa misma fuente.

## 2. Estado actual verificado

### 2.1 Quién escribe los datos de un chat

**El renderer escribe la mayoría de los mensajes, pero no es el único escritor.**

| Escritor | Qué escribe | Dónde |
|---|---|---|
| Renderer | Mensaje del usuario (id `crypto.randomUUID()`), texto del asistente en cada delta y al terminar, texto parcial al cancelar, mensajes de sistema (watchdog, errores, avisos) | `App.tsx:2102-2114` (`persistChatMessage`), `:2147-2194`, `:2556-2660`, `:2923-2924` |
| Renderer | Sesión del chat (`ensureChatSession`), título, borrado desde un mensaje (editar/regenerar), papelera | `App.tsx:2037-2077`, `:2919-2921`, `:3019-3045`, `:4630-4642`, `:5823-5865` |
| Main | Resultado de `send_to_window` en el chat de origen (id `randomUUID()` de main) | `cross-window-messaging.ts:132-142` |
| Main | Resumen, marca de agua y memoria estructurada (compactación) | `compaction-engine.ts:445` |
| Main | `todos` (`todo_write`), id de conversación de DeepSeek | `ipc-agent.ts:204`, `:1254`, `:657`, `:730` |
| Main | Columnas nuevas y reparación de `workspace_name` en cada arranque | `chat-store.ts:74-194`, `:209-232` |

Características de la escritura del renderer:
- **Sin esperar ni manejar errores:** cada llamada es `void window.universalAgent.X(...)`; un fallo de IPC se pierde.
- **Metadatos del panel, no del turno:** proveedor, modelo y runtime salen del estado del panel al guardar (`App.tsx:2109-2111`).
- El guardado corre dentro de un actualizador de estado de React (`App.tsx:2134-2177`).

### 2.2 Identificadores de mensajes

- El id del mensaje del asistente lo genera **main** como `` `${session.activeRuntime}-${Date.now()}` `` (API y CLI, `ipc-agent.ts:753`, `:835`) o `` `deepseek-pwa-${Date.now()}` `` (`ipc-agent.ts:581`). Codex usa el id de turno de su protocolo. Si no llega ninguno, el renderer usa la constante `'assistant-current'` (`App.tsx:2526`). (El comentario de `chat-store.ts:766-770` que dice que los ids son `randomUUID()` del renderer está desactualizado.)
- `chat_messages.id` es clave primaria **global** y `saveChatMessage` es un upsert que pisa `text` pero **nunca** `chat_id` (`chat-store.ts:834-846`).
- **Riesgo real:** dos turnos del mismo runtime que terminan en el mismo milisegundo en chats distintos (`parallel_ask`) generan el mismo id; el segundo guardado sobrescribe el texto del primer chat y el segundo chat se queda sin mensaje.
- `saveChatMessage` no usa transacción: upsert, borrado de adjuntos, inserción de adjuntos y `updated_at` son 4 sentencias separadas (`chat-store.ts:812-895`).
- Un guardado tardío de un id ya borrado (por editar o regenerar mientras llega un evento) vuelve a insertarlo al final del chat.

### 2.3 Flujo de eventos y reproducción

- `sendSessionEvent` → `sendToChatWindow` (`runtime-state.ts:578-585`, `:440-453`): si el chat tiene panel visible, se envía; si no, se agrega a `session.eventLog` (máximo 500, se descarta el más viejo, `:431`, `:451-452`).
- Al conectar un panel, `attachPanelToChat` **vacía** el `eventLog` y lo devuelve (`runtime-state.ts:481-482`). Si el panel cambió de chat antes de recibir la respuesta, el renderer descarta esos eventos (`App.tsx:2764`): **se pierden**.
- Los eventos no tienen número de secuencia (el anillo del acceso remoto sí, `remote-observers.ts:26`, `:73-78`). La única deduplicación es un `turn/started` sintético al reconectar (`runtime-state.ts:483-485`).
- **Main no emite `turn/started` para los turnos API, CLI ni DeepSeek PWA**; solo llega desde Codex. Los errores tampoco emiten `turn/completed` (`ipc-agent.ts:806`, `:349-353`).
- `chat:incomingMessage` (resultado de `send_to_window`) no pasa por `sendToChatWindow`: no se guarda en el `eventLog` ni llega al acceso remoto (`cross-window-messaging.ts:155-158`).

### 2.4 Cierre y caída con turnos en curso

- `window-all-closed` → `disconnectAllSessions()` → `waitForProcessTreeKills(3000)` → `app.quit()` (`index.ts:110-119`); sin diálogo de confirmación.
- El turno cancelado emite `turn/cancelled` con el texto parcial hacia un panel que ya no existe: **ese texto se pierde**.
- Los runtimes API y CLI entregan el texto recién al final; un turno a medias solo deja guardado el mensaje del usuario. DeepSeek PWA guarda deltas cada ~120 ms; Codex, solo al terminar.
- La salida de un turno en segundo plano vive solo en el `eventLog` hasta que un panel lo muestra; si la app se cierra antes, se pierde.
- Si el renderer se cae o recarga, los eventos emitidos hasta la nueva conexión se pierden.
- La base nunca se cierra explícitamente; no se configura `busy_timeout` ni `synchronous` (`chat-store.ts:18-25`).

### 2.5 `send_to_window` con autoapertura (pendiente abierto en `PENDING.md`)

Confirmado leyendo el código:
1. `findConnectedPanelForChat` recorre `sessionRegistry`, indexado por `chatId`, así que devuelve un **chatId** aunque la variable se llame `panelId` (`cross-window-messaging.ts:221-234`).
2. La autoapertura le pide al renderer abrir el chat y conectarlo; el renderer responde con el id del **panel físico** (`App.tsx:4905-4919`).
3. `targetPanelId = autoOpen.panelId` (`cross-window-messaging.ts:311`) → `getSession(targetPanelId)` crea una sesión vacía → `runTurnForWindow` lanza "Agente no conectado." (`ipc-agent.ts:307-309`).
4. Riesgos adicionales: si el destino tenía una sesión en segundo plano, la conexión automática ejecuta `disconnectSession` y corta el turno que estuviera corriendo (`ipc-agent.ts:1015`); si la conexión termina después de los 8 s de espera, el panel queda conectado pero la herramienta ya informó fallo.

### 2.6 Pruebas

No hay pruebas de `chat-store.ts` (upsert, migraciones, adjuntos, orden), de `send_to_window`, de la reproducción al reconectar ni del cierre. Sí existen `session-registry-bound`, `parallel-ask-identity`, `remote-access`, `deepseek-pwa-loop` y `composed-tools-cli-pipe`, que sirven de base (por ejemplo, `setMainWindow` y `resolvePanelOpenAndConnectRequest` están exportados y permiten una ventana falsa).

## 3. Diseño

### 3.1 Identidades

| Identidad | Formato | Quién la genera |
|---|---|---|
| Chat | `chatId` actual | sin cambios |
| Ejecución (un turno) | `run_<uuid>` | main, en `runTurnForWindow` |
| Mensaje del asistente | `msg_<uuid>` | main, una por ejecución (y por ítem en Codex) |
| Mensaje del usuario | el `randomUUID()` actual del renderer, o `msg_<uuid>` si el turno lo inicia main | quien origina el turno |
| Evento | `(chatId, seq)` con `seq` creciente por chat | main |

- Se elimina `` `${runtime}-${Date.now()}` `` y la constante `'assistant-current'` como ids de mensaje.
- El upsert de `saveChatMessage` solo actualiza si coincide el chat (`… DO UPDATE … WHERE chat_messages.chat_id = excluded.chat_id`); si no coincide, falla con un error explícito en vez de pisar otro chat. Todo el guardado de un mensaje va en una transacción.

### 3.2 El motor guarda lo que produce un turno

Tabla mínima de ejecuciones, creada en esta etapa y extendida en la etapa 2:

```sql
CREATE TABLE IF NOT EXISTS task_runs (
  id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, engine_json TEXT NOT NULL,
  lifecycle TEXT NOT NULL, started_at TEXT NOT NULL, ended_at TEXT
);
CREATE TABLE IF NOT EXISTS run_events (
  run_id TEXT NOT NULL, seq INTEGER NOT NULL, at TEXT NOT NULL,
  kind TEXT NOT NULL, payload_json TEXT NOT NULL, PRIMARY KEY (run_id, seq)
);
```

Reglas:
1. `runTurnForWindow` abre la ejecución (`lifecycle = 'ejecutando'`) **antes** de llamar al runtime, guarda la identidad del motor tomada de la sesión, emite `run/started` con `runId` para **todos** los runtimes, y la cierra en el `finally` con `terminado`, `cancelado` o `fallido` (más `run/finished` con el ciclo). **Ajuste de implementación (E1.3):** eventos propios `run/*` en vez de `turn/*`, porque el renderer usa los `turn/*` de cada runtime para su estado de turno y un `turn/completed` extra marcaría "el turno terminó sin texto"; los `turn/*` de cada runtime quedan intactos.
2. **Mensaje del usuario:** si el turno lo inicia main (`send_to_window`, `parallel_ask`, el teléfono en la etapa 5), main lo guarda en el chat destino antes de ejecutar. Si lo inicia el renderer, el renderer lo sigue guardando con su id (ya existe y es único).
3. **Texto del asistente:** main acumula el texto de la ejecución y lo guarda con su `msg_<uuid>`:
   - al terminar cada ítem y al terminar el turno;
   - al cancelar, con el texto parcial y la marca de detenido;
   - durante el streaming (DeepSeek PWA, Codex), como mucho cada 2 s.
4. **Mensajes de sistema que emite main** (watchdog, errores, límites) los guarda main. Desde E1.5 también los avisos que la interfaz deriva de un evento de main ("Turno detenido por el usuario.", `ERROR CODEX`, `ERROR AGENTE` sin id, "El agente requiere aprobacion"): main los guarda al emitir el evento, con el texto exacto, y manda los ids en `noticeIds` (`eventSystemNotices`, `src/shared/agent-event-text.ts`). Los avisos que nacen solo en la interfaz (vigilancia del turno, avisos al conectar, error al enviar) los sigue guardando el renderer, únicamente con rol `system` (decisión 3, recomendación por defecto).
5. **Transición sin regresiones (doble escritura):** primero main guarda y el renderer sigue guardando con **el mismo id** (el upsert lo vuelve idempotente); recién cuando las pruebas lo confirman, el renderer deja de escribir la salida de los turnos.
6. **Editar o regenerar:** `chats:deleteMessagesFrom` pasa a cancelar la ejecución en curso de ese chat, esperar a que termine (con tiempo máximo) y marcar como descartadas las ejecuciones posteriores al punto de borrado. Un guardado de una ejecución descartada se ignora: no puede volver a insertar mensajes borrados.

### 3.3 Eventos con secuencia y reproducción sin pérdida

**Implementado en E1.5 con un ajuste** (ver `docs/_arch/CONTRACT.md` → "E1.5"):

- Cada evento de sesión lleva `chatId` y `eventSeq` (contador único del proceso, creciente: una sesión que se descarta y se vuelve a crear nunca repite números). La interfaz aplica cada `(chatId, eventSeq)` una sola vez (`SessionEventGate`, `src/shared/session-event-gate.ts`). El `runId` va en `run/started`/`run/finished` (E1.3) y en la foto.
- **Ajuste:** en lugar de que el renderer pida "lo posterior" a un anillo, al conectar main devuelve una **foto**: los mensajes del chat leídos de la base (antes fuerza el guardado del texto en streaming) y el estado vivo (turno en curso con sus pasos y la herramienta corriendo, aprobaciones pendientes, pedido de Codex sin responder, modo plan), con `seq` = último evento reflejado. Los eventos que llegan mientras se espera la foto se encolan y se aplican después, solo los posteriores. Motivo: con el texto ya guardado por main, la base es la única fuente de verdad del texto y la foto no depende del tamaño de ningún anillo.
- El `eventLog` se sigue vaciando al conectar: el acceso remoto lo usa como "lo que todavía no vio la PC", y todo lo que contenía ya está en la base o en la foto.
- El resultado de `send_to_window` y el pedido inyectado se publican por `sendToChatWindow` (numerados; si el chat no se ve, quedan en el `eventLog`), además de guardarse. **No** llegan al acceso remoto: `chat:incomingMessage` no está en su lista blanca, y agregarlo es una decisión de la etapa 5.

### 3.4 Recuperación tras un cierre inesperado

- **Al arrancar:** toda ejecución con `lifecycle` `ejecutando` o `esperando_aprobacion` sin `ended_at` pasa a `interrumpido`, y main guarda en ese chat un mensaje de sistema: "Este turno se interrumpió por un cierre de la app; no se completó." Nunca se muestra como terminado.
- **Acciones con efectos cuyo resultado se desconoce:** antes de ejecutar una herramienta con efectos (`write_file`, `apply_patch`, `revert_file`, `run_command`, `terminal_exec`, Familia A/B, pasos `apply` de recetas, `send_to_window`, `parallel_ask`), main registra `action_started` en `run_events`; al terminar, `action_finished` con el resultado. Un `action_started` sin su `action_finished` queda como **pendiente de conciliación**, visible en el chat. **Nunca se repite automáticamente.**
- Las herramientas que el modelo ejecuta por su cuenta (CLI, Codex) no pasan por main; para ellas solo se registra que la ejecución quedó interrumpida.

### 3.5 Cierre con turnos en curso

- Antes de cerrar, si hay ejecuciones en curso, se pregunta: "Hay N turnos trabajando. ¿Cerrar igual?" (resuelve el pendiente "qué pasa visualmente si se cierra la app con turnos de fondo corriendo"; decisión §6.1).
- Al confirmar: se cancelan, main guarda el texto parcial de cada una (ya lo tiene, §3.2) y marca `cancelado`. Después se cierra la base.

### 3.6 Durabilidad de la base

- `PRAGMA busy_timeout` explícito y cierre de la base al salir.
- El nivel `synchronous` en WAL se mide antes de fijarlo (decide qué se pierde ante un corte de luz); se documenta el valor elegido.
- **Implementado en E1.6:** `busy_timeout = 5000` y `synchronous = FULL`. Medición (WAL, guardado transaccional de ~1,5 KB, en el mismo disco que la base real): FULL ~0,6 ms por guardado (p99 ≤ 2 ms), NORMAL ~0,03 ms; el valor por defecto ya era FULL (2). Con un guardado cada ≤ 2 s por turno, FULL no se nota, y con él toda transacción confirmada sobrevive a un corte de luz. La base se cierra en `will-quit`; una escritura tardía falla con un error claro en vez de reabrirla.

### 3.7 `send_to_window`

- Después de la autoapertura, la clave de sesión es `match.id` (el chat), no el panel físico. La variable se renombra `targetChatId`.
- Si el chat destino tiene una sesión conectada en segundo plano con un turno en curso, se informa "ocupado" en vez de reconectar (hoy se cortaría ese turno).
- Si el destino tiene sesión conectada en segundo plano y libre, se lo abre sin reconectar (se adjunta el panel), conservando su hilo y sus banderas.

### 3.8 `safeStorage` y `Local State`

Investigación, sin código, antes de ampliar el acceso remoto (pendiente abierto en `docs/_experiments/remote-control/PENDING.md`): en un perfil nuevo, Chromium guarda la clave maestra de `safeStorage` en `Local State` recién al cerrar ordenadamente. Hipótesis a probar en un perfil temporal, con cierre abrupto: (a) que forzar la escritura del almacenamiento de la sesión tras el primer cifrado alcance; (b) que un reinicio controlado tras el primer cifrado alcance; (c) si ninguna alcanza, detectar el caso al arrancar y avisar con claridad (API keys y emparejamientos a rehacer) en vez de fallar en silencio.

**Resultado (E1.7, 2026-11-11):** experimento reproducible en [`experimentos/e17-safestorage/`](experimentos/e17-safestorage/run.cjs) (Electron 43.2.0 del proyecto, sin ventanas, perfiles temporales, cierre abrupto con `taskkill /T /F` solo sobre los PID propios).

| Escenario (perfil nuevo en cada corrida) | Qué hace | Resultado |
|---|---|---|
| P — sondeo | Arranca y **no cifra nada**; mira `Local State` cada 50 ms | La clave (`os_crypt.encrypted_key`) aparece sola a los **9,94–10,07 s** del arranque (4/4): se crea al arrancar, no al cifrar |
| S0 — cierre abrupto enseguida | Cifra y muere a los 300 ms (`taskkill /T /F`) | Se pierde: "Error while decrypting…" (4/4). Reproduce el hallazgo |
| A — hipótesis (a) | Cifra, `session.flushStorageData()` + `cookies.flushStore()`, muere a los 300 ms | Se pierde (4/4): no escriben `Local State` |
| B — hipótesis (b) | Cifra, `app.relaunch()` + `app.quit()` (cierre ordenado), la instancia nueva muere a los 300 ms | Se conserva (4/4; en 3 se verificó también desde la instancia relanzada) |
| T — esperar la escritura | Cifra, espera a que la clave esté en disco (~10 s), muere | Se conserva (4/4) |
| L — cifrar tarde | Cifra recién a los 12 s del primer arranque y muere a los 300 ms | Se conserva (3/3) |

**Decisión (E1.7):**
- **(a) descartada:** forzar la escritura del almacenamiento de la sesión no toca `Local State`.
- **(b) funciona pero no hace falta:** un reinicio ordenado escribe la clave, pero cuesta un reinicio visible en el primer arranque, y la medición muestra que Chromium la escribe solo a los ~10 s.
- **La ventana de riesgo real es angosta:** los primeros ~10 s del **primer** arranque de un perfil nuevo. Lo cifrado en esa ventana se pierde si el proceso muere antes; pasada esa ventana, la clave ya está en disco para siempre y un cierre abrupto no pierde nada. Una instalación en uso (como la del usuario, cuyas API keys hoy se descifran) ya está fuera de la ventana.
- **Se adopta, como incremento aparte (`E1.8`; aprobado por el usuario e implementado el 2026-11-11, ver `docs/_arch/CONTRACT.md` → "E1.8"):**
  1. **Guardia del primer cifrado:** antes de cifrar, si `Local State` todavía no tiene la clave, esperar a que aparezca (como mucho 15 s). Solo puede pasar en esa ventana; en cualquier otro caso no espera nada. Si el archivo no se puede leer, se cifra igual: nunca bloquea, y lo cubre el punto 2.
  2. **(c) Detectar sin destruir:** hoy, si un valor cifrado no se puede descifrar, `decryptSecret` devuelve `undefined` en silencio y el `saveSettings` del arranque (`index.ts`) **borra el cifrado del `settings.json`** (comprobado en el código; lo mismo con la clave de Tavily). Pasa a: conservar el cifrado, marcar la conexión como "clave ilegible" y avisar en la interfaz con la causa probable y qué hacer (volver a cargar la API key; para el acceso remoto, volver a emparejar). Cubre también las otras causas (perfil copiado a otra cuenta o PC, `Local State` borrado o dañado).

## 4. Invariantes que se conservan

- Tope de 8 sesiones conectadas (`runtime-state.ts:395`).
- El control de escritorio y el navegador se apagan cuando el chat deja de mostrarse en un panel (`runtime-state.ts:519-521`).
- Las aprobaciones pendientes se resuelven como rechazadas al cancelar o desconectar (`runtime-state.ts:614-615`, `:1084-1085`).
- El acceso remoto nunca cuenta como panel visible ni vacía el `eventLog` (`remote-observers.ts:4-8`).
- Solo cambia con una decisión explícita registrada en este contrato.

## 5. Incrementos

| Id | Alcance | Prueba específica (en rojo antes, en verde después) | Criterio de cierre |
|---|---|---|---|
| E1.1 | `send_to_window`: clave de sesión correcta tras la autoapertura, no reconectar un destino en segundo plano | Ventana falsa + runtime falso: autoapertura entrega el turno a la sesión correcta; destino ocupado en segundo plano → "ocupado"; el turno en curso no se corta | Cerrar el pendiente "`send_to_window` falla con 'Agente no conectado'" |
| E1.2 | Ids `msg_<uuid>` desde main; upsert atado al chat; transacción en `saveChatMessage` | Pruebas nuevas de `chat-store.ts`: mismo id en 2 chats falla en vez de pisar; adjuntos y texto se guardan juntos o nada | Ningún camino genera ids por hora |
| E1.3 | `task_runs` y `run_events` mínimos; `run/started`/`run/finished` desde main para todos los runtimes (**hecho**) | PWA falsa y runtime API simulado: cada turno abre y cierra su ejecución; un error cierra como `fallido` | La actividad del acceso remoto se ve también para turnos no Codex |
| E1.4 | Main guarda la salida del turno (doble escritura, mismo id) (**hecho**) | Turno en segundo plano sin panel: al abrir el chat, el mensaje ya está en la base; cancelación guarda el parcial | Nada de la salida depende de que haya un panel |
| E1.5 | El renderer deja de escribir la salida; eventos con `seq`; foto al conectar en vez de reproducción (§3.3, ajustado); deduplicación (**hecho**) | Cambiar de chat durante la reproducción no pierde eventos; reconectar no duplica mensajes | Desaparece el camino de pérdida de `App.tsx:2764` |
| E1.6 | Recuperación al arrancar (interrumpidos, pendientes de conciliación); diálogo al cerrar con turnos en curso; editar/regenerar sin pisar un turno (regla 6 de §3.2); durabilidad de la base (§3.6) (**hecho**) | Proceso hijo con un turno en curso matado a la fuerza → al arrancar, el turno figura interrumpido y la acción a medias, pendiente | Nada interrumpido se anuncia como completado |
| E1.7 | Investigación de `safeStorage`/`Local State` (§3.8) (**hecho**) | Perfil temporal con cierre abrupto, 3 hipótesis | Decisión documentada con evidencia |
| E1.8 | Guardia del primer cifrado y detección sin destrucción de claves ilegibles (§3.8, decisión de E1.7) (**hecho**) | Perfil nuevo muerto dentro de la ventana: nada cifrado se pierde; un cifrado ilegible no se borra del `settings.json` y se avisa | Ninguna clave se pierde en silencio |

Cada incremento termina con la suite de regresión completa en verde (`npm run test:regression`, storage aislado por archivo), `npm run typecheck` y `npm run build` limpios.

## 6. Decisiones abiertas

1. **Diálogo al cerrar con turnos en curso** (§3.5): recomendación, sí. **Decidido por el usuario (2026-11-11): sí.** Implementado en E1.6.
2. **Frecuencia de guardado del texto en streaming:** propuesta, como mucho cada 2 s y siempre al terminar cada ítem.
3. **Avisos que nacen solo en la interfaz** (errores de conexión, por ejemplo): ¿se siguen guardando como mensajes de sistema o solo se muestran? Recomendación: guardarlos, con rol `system`, como hoy.

## 7. Fuera de alcance

- Tareas, criterios y comprobaciones (etapa 2).
- Orquestación hacia sesiones sin panel (etapa 3, F2).
- Control desde el teléfono (etapa 5).
