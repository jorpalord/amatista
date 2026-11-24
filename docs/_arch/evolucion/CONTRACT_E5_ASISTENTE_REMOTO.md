# CONTRACT — Etapa 5: asistente operativo de Windows y control remoto

> **Estado:** diseño, sin implementar. Base: Amatista 0.16.0, `master` @ `6a06a35`.
> **Actualizado (2026-11-23):** `E5.0` hecho (2026-11-11). `E5.2` (2026-11-22), `E5.3`, `E5.4`, `E5.5` y `E5.6` (2026-11-23) hechos en la rama `experiment/amatista-cubic` (detalle en `docs/_arch/CONTRACT.md` → "E5.2" a "E5.6"). `E5.1` la hace el usuario con `docs/_experiments/remote-control/PRUEBA_TELEFONO_FISICO.md`. Decisiones de §5: todas tomadas (2026-11-23). La 4 (pánico remoto) quedó hecha como `E5.7`.
> **Ruta:** [`RUTA_EVOLUCION_AMATISTA.md`](../RUTA_EVOLUCION_AMATISTA.md), etapa 5. **Plan:** [`PLAN.md`](PLAN.md).
> **Depende de:** etapas 1 y 2, y la validación física del acceso remoto. Amplía el experimento F0 ([`docs/_experiments/remote-control/CONTRACT.md`](../../_experiments/remote-control/CONTRACT.md)), que sigue vigente para todo lo que no se cambie acá.

## 1. Objetivo

Que el teléfono controle **la misma tarea** que la PC, con permisos trazables, y que los procedimientos de Windows se declaren completados por una comprobación posterior, no por haber mandado clics o teclas.

## 2. Estado actual verificado

### 2.1 Acceso remoto F0 (solo lectura)

- 5 rutas en lista blanca, todo lo demás 404 (`remote-server.ts:205`, `:242-243`); `Host` exacto, cualquier `Origin` → 403, TLS con el certificado fijado por el teléfono, solo IP privada.
- Token de 256 bits guardado como hash; revocar corta los streams en el mismo ciclo (`remote-server.ts:158-169`); auditoría append-only sin secretos (`remote-devices.ts:44-48`).
- El registro de dispositivo guarda `scopes: ['read']`, pero **el servidor nunca lo comprueba** (`remote-devices.ts:20`). **Corregido en E5.2:** cada ruta comprueba su scope.
- Límite de cuerpo único de 4 KB para todas las rutas (`remote-server.ts:31`).
- De una aprobación pendiente solo viaja el título (`remote-observers.ts:66-69`).
- La app de Android ya tiene un transporte genérico con certificado fijado que admite POST con JSON (`PinnedTransport.kt:52-81`); el token es portador, no una clave de firma.

### 2.2 Hallazgos que cambian el diseño (comprobados en el código)

| # | Hallazgo | Dónde | Consecuencia |
|---|---|---|---|
| R1 | Al responder una aprobación, main activa "confiar en la sesión" si llega `trust`, **sin comprobar** que esa aprobación lo permitía; solo el renderer lo impide escondiendo la casilla | `ipc-agent.ts:1577-1586` | Se corrige en main antes de cualquier control remoto (E5.0) |
| R2 | Las aprobaciones pendientes guardan solo la función que las resuelve, sin tipo: una aprobación dura y una de receta son indistinguibles | `runtime-state.ts:250`, `:974-1019` | Hay que guardar el tipo por aprobación para poder responder solo las blandas |
| R3 | Las aprobaciones de Codex llegan como `agent:event` (`serverRequest`) y se responden por `agent:reply`, fuera del esquema duro/blando; al teléfono ya le llegan con su id (la proyección de "solo título" no las cubre) | `runtime-state.ts:1197`; `remote-observers.ts:67-69`; `ipc-agent.ts:1570-1575` | Clasificarlas o excluirlas explícitamente |
| R4 | Main no emite `turn/started` salvo para Codex; la actividad del teléfono no ve el resto de los turnos | búsqueda en `src/main` | Lo corrige E1.3 |
| R5 | `cancelSessionTurn` no tiene identidad de turno: una cancelación remota tardía podría cortar un turno nuevo iniciado en la PC | `runtime-state.ts:597-617` | Cancelar exige el `runId` del turno (E1) |
| R6 | La cancelación de Codex es destructiva (hay que reconectar) | `ipc-agent.ts:498-503` | Avisarlo en el teléfono |
| R7 | "Apagar el control de escritorio al perder visibilidad" significa que el panel deja de mostrar el chat, no que la ventana se minimice | `runtime-state.ts:496-527` | El teléfono nunca cuenta como visible y nunca arma el control |
| R8 | No hay verificación posterior en el control de escritorio: un clic o tipeo por UI Automation devuelve el elemento encontrado, pero no relee el estado | `resources/flaui-helper/Program.cs:312-320`, `:407-418` | Hace falta un paso de verificación para los procedimientos |
| R9 | `discover` de las recetas solo admite herramientas de lectura de archivos, no de estado de Windows | `composed-tools.ts:289-292`; `explore-tool.ts:40` | Hacen falta herramientas de lectura de Windows para los procedimientos |
| R10 | La clave HMAC de las recetas se guarda en texto plano (hex), no con `safeStorage` | `composed-tools.ts:744-755` | Decidir si se protege antes de iniciar procedimientos remotamente |
| R11 | La documentación dice "sin commit" para F0, pero ya está commiteado (`4f84f91`, `5a1430c`) | `docs/_experiments/remote-control/` | Corregir |

## 3. Diseño

### 3.1 Orden de ampliación (de la ruta)

1. Validar el cliente actual en un teléfono físico.
2. Consultar y cancelar tareas.
3. Enviar instrucciones y responder consultas del agente.
4. Revisar cambios, comprobaciones y resultados.
5. Resolver aprobaciones compatibles con el contrato de permisos.
6. Iniciar procedimientos de Windows previamente definidos.

### 3.2 Permisos del dispositivo

- **Scopes separados:** `read` (actual) y `control`. Se comprueban en cada ruta.
- Otorgar `control` requiere: un segundo consentimiento local ("Entiendo los riesgos del control remoto"), una confirmación en la PC con el código de 6 dígitos y una **clave no extraíble del Keystore** del teléfono (decisión ya tomada en el experimento: `docs/_experiments/remote-control/CONTRACT.md` §4.2): cada pedido de control va firmado (nonce + hora) y main verifica la firma con la clave pública registrada al otorgar el scope.
- Vencimiento: los scopes `control` vencen (propuesta: 30 días sin uso) y se renuevan con una nueva confirmación local. Se implementa también el vencimiento de 30 días de los dispositivos que F0 dejó pendiente.

### 3.3 Rutas nuevas (lista blanca, cada una llama a una función de main; nunca se reenvía IPC)

| Ruta | Llama a | Reglas |
|---|---|---|
| `GET /api/v1/me` | — | `{deviceId, name, scopes}` |
| `GET /api/v1/tasks`, `GET /api/v1/tasks/:id` | etapa 2 | Contrato, estado, ejecuciones, comprobaciones; sin rutas locales ni contenido de archivos. **E5.4**: también los archivos cambiados (relativos al workspace), el procedimiento y la salida de cada comprobación, los errores, el consumo y las notas, sin rutas locales ni secretos; del workspace, solo el nombre |
| `POST /api/v1/chats/:chatId/cancel {runId}` | `cancelSessionTurn` | Solo si `runId` es el de la ejecución en curso; responde si fue destructiva (Codex) |
| `POST /api/v1/chats/:chatId/messages {text, clientRequestId}` | `runTurnForWindow` | Solo si la sesión ya está conectada y libre (si no, 409). Proveedor, modelo, sandbox e historial salen de la sesión: **el teléfono no los elige**. Main guarda el mensaje (E1). Idempotente por `clientRequestId`. Devuelve `runId`. **Hecho en E5.3**: además el esfuerzo es el del último turno de la PC, y el historial, lo guardado del chat |
| `GET /api/v1/chats/:chatId/approvals` | pendientes con tipo | `{id, kind, title, detail, remoteAnswerable}`. **Hecho en E5.5**: `{id, source, kind, title, detail, canApprove, onlyAtPc}`, solo con `control` (el de lectura sigue viendo solo el título por el stream); el detalle sin rutas locales ni secretos |
| `POST /api/v1/chats/:chatId/approvals/:id {approved}` | resolver | Solo `kind: 'session'` (y `'recipe-run'` si se decide). **Nunca** `trust`. `hard` → 403 `local_presence_required`. **Hecho en E5.5**: aprobar solo una `session` de la lista blanca (`tool-registry.ts`, `REMOTE_APPROVABLE`) o un cambio de archivos de Codex; rechazar, cualquiera (decisión 11); `recipe-run`, solo rechazar |
| `POST /api/v1/tasks/:id/accept` | `acceptTask(…, 'phone')` | Solo con scope `control` y firma válida. **Hecho en E5.4**: además acepta solo la versión que el teléfono revisó (`lastChangeAt` y estado; si cambió, 409) y, sin comprobar, solo con `confirmIncomplete`; repetirlo no acepta dos veces |
| `POST /api/v1/procedures/:name/run {inputs, clientRequestId}` | §3.5 | Solo procedimientos marcados como remotos. **Hecho en E5.6, por chat:** `GET /api/v1/chats/:chatId/procedures` (los remotos y válidos del workspace del chat, sin rutas ni secretos, y los últimos resultados) y `POST /api/v1/chats/:chatId/procedures/:name/run {inputs, clientRequestId}` con firma. Por chat porque los procedimientos viven en el workspace y sus aprobaciones son del chat; corre en main, sin modelo, en un chat conectado y libre |

- Cada ruta tiene su propio límite de cuerpo y un límite de frecuencia por dispositivo.
- Todo pedido de control queda en la auditoría: dispositivo, ruta, chat, id y tipo de aprobación, resultado, `clientRequestId`. Nunca tokens, códigos ni secretos.
- La PC muestra un indicador "controlado desde el teléfono" y una línea por cada acción remota.

### 3.4 Aprobaciones

```ts
type ApprovalKind = 'session' | 'recipe-run' | 'hard' | 'codex-server-request' | 'budget'
interface PendingApproval {
  id: string; kind: ApprovalKind; allowTrust: boolean
  title: string; detail: string; requestedAt: string; runId?: RunId
  resolve: (approved: boolean) => void
}
```

- Main guarda el tipo y `allowTrust` por aprobación y **rechaza** `trust` cuando `allowTrust` es falso, venga de donde venga (corrige R1 también para la PC).
- `hard` (Familia A, Familia B, navegador, crear recetas) **nunca** se aprueba desde el teléfono. Rechazar una aprobación dura desde el teléfono va en la dirección segura; si se permite es una decisión (§5).
- `trust` nunca se acepta por la red.

### 3.5 Procedimientos verificables de Windows

Extienden las recetas compuestas, que ya tienen firma, revalidación, plan congelado con huellas y una aprobación única por corrida (`composed-tools.ts:685-732`; `tool-registry.ts:2400-2516`):

```ts
interface WindowsProcedure extends ComposedRecipe {
  preconditions: ProcedureCheck[]        // se comprueban antes de actuar
  scope: { apps: string[]; windows?: string[] }
  verify: ProcedureCheck[]               // se comprueban después; deciden "completado"
  remote: boolean                        // si el teléfono puede iniciarlo
}
type ProcedureCheck =
  | { kind: 'process-running'; name: string; expect: boolean }
  | { kind: 'window-exists'; title: string; expect: boolean }
  | { kind: 'uia-value'; window: string; element: string; expect: string }
  | { kind: 'file-exists'; path: string; expect: boolean }
```

- **Herramientas de lectura de Windows** para `discover`, `preconditions` y `verify`: listar procesos, comprobar ventanas, leer el valor de un elemento por UI Automation (el ayudante FlaUI ya resuelve elementos; falta leer `ValuePattern` sin actuar). Todas de solo lectura.
- **Resolución semántica primero:** UI Automation y DOM; coordenadas solo como respaldo explícito, ya establecido en el código.
- **Si cambia la ventana, el foco o el elemento** entre la resolución y la acción, se vuelve a resolver; si no coincide, el paso falla (no se actúa sobre otro objetivo).
- **"Completado" lo decide `verify`.** Si `verify` falla o no se puede ejecutar, el procedimiento queda `pendiente_de_comprobar` o `fallido`, nunca completado.
- **Remoto:** un procedimiento con pasos de Familia A o B requiere la aprobación dura **en la PC** en cada paso, así que iniciarlo desde el teléfono solo tiene sentido si alguien está frente a la PC. Solo se marcan `remote: true` los procedimientos sin pasos duros.
- **Hecho en E5.6** (`docs/_arch/CONTRACT.md` → "E5.6"):
  - **Forma:** la receta lleva `procedure: {preconditions, scope, verify, verifyWaitSeconds, remote}`, firmado con el resto.
  - **Comprobaciones:** las evalúa Amatista (`procedure-checks.ts`): tasklist, y el helper con dos comandos nuevos de solo lectura, `list_windows` y `get_value`. No entran en `discover`, que sigue siendo de archivos: así el explorador no gana lecturas de Windows.
  - **Remoto:** `remote: true` solo si `apply` edita archivos del workspace.
  - **Objetivo aprobado:** se resuelve antes de pedir la aprobación y se vuelve a resolver en su ventana al actuar. Es la "nueva resolución" del criterio, y vale para todo `mouse_click`/`keyboard_type` con descripción. Lo motivó un hallazgo: al aprobar, la ventana al frente es Amatista.

### 3.6 Garantías que no se debilitan

1. Las aprobaciones duras nunca se saltan: ni por confianza de sesión, ni por "Acceso completo", ni desde el teléfono.
2. El control de escritorio y el navegador solo se arman con el interruptor local, después del reconocimiento local; se desarman al dejar de mostrarse el chat, al cambiar de chat y con la tecla de pánico. El teléfono nunca los arma y nunca cuenta como visible.
3. El overlay y el bloqueo ante UAC siguen activos durante las acciones reales.
4. Exigen presencia en la PC: consentimiento, encendido del servidor, confirmación del emparejamiento y de cada scope `control`, revocación, interruptores de Familia A, tecla de pánico y `needsHuman` de DeepSeek.
5. Revocar un dispositivo corta sus streams y rechaza sus pedidos en el mismo ciclo.
6. La auditoría crece, nunca se reduce.
7. Ningún camino de la red llega a `ipcMain`; `settings:get` y `agent:attach` siguen inalcanzables.
8. El acceso remoto nunca toca `visiblePanelId` ni vacía el `eventLog`.
9. La aprobación única de recetas sigue siendo de un solo uso, exacta, verificada por hash, nunca envuelve una aprobación dura y se revoca en `finally`.
10. Un cambio de identidad TLS obliga a volver a emparejar.

## 4. Incrementos

| Id | Alcance | Prueba específica |
|---|---|---|
| E5.0 | En main: tipo y `allowTrust` por aprobación; rechazar `trust` no permitido (R1, R2); clasificar las de Codex (R3); corregir la documentación de F0 (R11) | Responder con `trust: true` una aprobación dura no activa la confianza |
| E5.1 | Validación con teléfono físico: escanear con la cámara, Keystore en hardware, firewall de Windows, corte real durante un turno real | Lista de comprobación de `docs/_experiments/remote-control/PENDING.md`, ejecutada por el usuario |
| E5.2 | (**hecho**, rama `experiment/amatista-cubic`, 2026-11-22) Scopes, clave de firma del Keystore, vencimiento; consultar tareas y cancelar con `runId` | Cancelación con `runId` viejo rechazada; dispositivo revocado rechazado; firma inválida rechazada |
| E5.3 | (**hecho**, rama `experiment/amatista-cubic`, 2026-11-23) Enviar mensajes y responder consultas. "Responder consultas" = mandar un mensaje al mismo chat: el agente pregunta en el texto de su respuesta; los pedidos de Codex (`serverRequest`) son aprobaciones y quedan para E5.5 | Reconexión del teléfono no repite el envío (idempotencia por `clientRequestId`) |
| E5.4 | (**hecho**, rama `experiment/amatista-cubic`, 2026-11-23) Revisar cambios, comprobaciones y resultados desde el teléfono. Incluye aceptar la tarea: la ruta de §3.3 no tenía un incremento asignado y aceptar cierra la revisión. Correr comprobaciones desde el teléfono no entra | Sin rutas locales ni contenido sensible en las respuestas |
| E5.5 | (**hecho**, rama `experiment/amatista-cubic`, 2026-11-23) Aprobaciones blandas remotas. Lista blanca marcada donde se pide la aprobación; todo lo demás, solo rechazar. Codex: cambiar archivos se aprueba con `accept`, nunca `acceptForSession`; comandos, solo rechazar | Una aprobación dura devuelve 403; nunca se activa la confianza |
| E5.6 | (**hecho**, rama `experiment/amatista-cubic`, 2026-11-23) Procedimientos de Windows verificables y su inicio remoto. Con las decisiones 3 y 5: la corrida de un procedimiento remoto que solo edita archivos se aprueba desde el teléfono, y la clave de las recetas va con `safeStorage` | Procedimiento cuyo `verify` falla queda sin completar; cambio de ventana provoca una nueva resolución |
| E5.7 | (**hecho**, rama `experiment/amatista-cubic`, 2026-11-23) Pánico remoto (decisión 12 del plan, §5.4 de este contrato): `POST /api/v1/panic` detiene todo turno en curso y desarma el control de escritorio y el navegador en todos los chats | Detiene los turnos de cualquier chat y desarma; un pedido repetido (respuesta perdida) no corta un turno nuevo |

## 5. Decisiones abiertas

1. **`run_command` desde el teléfono:** el código lo trata como aprobación blanda (`tool-registry.ts:424-440`), el diseño del acceso Android lo agrupa con las duras (`docs/_arch/verify_android_access_design.md:137`). ¿Blanda o dura para el teléfono? Recomendación: dura (no se aprueba remotamente). **Decidido (2026-11-23): dura para el teléfono**; también `terminal_exec`, la Familia B entera y los comandos de Codex.
2. **Rechazar una aprobación dura desde el teléfono:** ¿permitido (dirección segura) o solo en la PC? Recomendación: permitido. **Decidido (2026-11-23): permitido**; lo mismo para las recetas, que solo se rechazan desde el teléfono (recomendación del punto 3).
3. **Aprobaciones de recetas (`recipe-run`) desde el teléfono:** ¿sí o no? Recomendación: no en el primer paso. **Decidido (2026-11-23, para E5.6): sí, solo la corrida de un procedimiento remoto cuyo plan edita archivos del workspace** (lo mismo que el teléfono ya aprueba de a una). El resto de las corridas, solo rechazar.
4. **"Pánico remoto"** (cancelar todo y desarmar Familia A desde el teléfono): ¿se agrega? Va en la dirección segura. Recomendación: sí. **Decidido (2026-11-23): sí** (hecho como `E5.7`). Detiene todo turno en curso y desarma el control de escritorio **y el navegador** en todos los chats. Pide control y firma, y es idempotente por `clientRequestId`. Volver a armar sigue siendo solo en la PC.
5. **Clave de las recetas:** ¿protegerla con `safeStorage` antes de permitir iniciar procedimientos desde el teléfono? Recomendación: sí. **Decidido (2026-11-23): sí** (hecho en E5.6; la de texto plano se migra sin invalidar las recetas).

## 6. Fuera de alcance

- Transporte fuera de la red local (Tailscale sin `serve`, WireGuard): sigue siendo una opción posterior del experimento F0.
- Aprobar acciones de control de escritorio sin ver la pantalla.
