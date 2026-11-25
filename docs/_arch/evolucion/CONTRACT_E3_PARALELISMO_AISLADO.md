# CONTRACT — Etapa 3: paralelismo aislado e integración

> **Estado:** en implementación — `E3.0` hecho (correcciones previas, 2026-11-11). **F2 decidida** (decisiones 5 a 7 del plan, el usuario aceptó las recomendaciones el 2026-11-23) y **`E3.1` hecho** en la rama `experiment/amatista-cubic` (2026-11-23): las sub-tareas de `parallel_ask` corren en chats hijos, en segundo plano (§3.2). **`E3.2` hecho** en la misma rama (2026-11-23): el reparto es un plan guardado en main y aprobado entero, con el modelo de cada nodo elegido por el humano, atado a su hash, y ya respeta las dependencias (§3.1; adelanta el centro de E3.3). Sigue `E3.3`. Base del diseño: Amatista 0.16.0, `master` @ `6a06a35`.
> **Ruta:** [`RUTA_EVOLUCION_AMATISTA.md`](../RUTA_EVOLUCION_AMATISTA.md), etapa 3. **Plan:** [`PLAN.md`](PLAN.md).
> **Depende de:** etapa 1 (identidad por `chatId`, persistencia desde el motor) y etapa 2 (tareas, ejecuciones, comprobaciones). **Requiere decidir F2** (orquestación hacia sesiones en segundo plano, `docs/_arch/PENDING.md`).
> Nota de nombres: desde F0, `sessionRegistry` se indexa por `chatId`. Desde E3.1, `ParallelSubtaskAssignment` ya no tiene `panelId`: lleva `originChatId` (el chat de origen) y cada sub-tarea crea su chat. El pipe de los CLI sigue llamando `panelId` al chat de origen del pedido.

## 1. Objetivo

Que varios modelos trabajen a la vez sobre partes de una misma tarea, cada uno aislado, y que sus cambios se integren de forma revisable, sin pisarse y sin aparentar éxito.

## 2. Estado actual verificado

### 2.1 `parallel_ask` antes de E3.1

> Estado al diseñar la etapa (2026-11-11). E3.1 reemplazó el reparto entre chats visibles por chats hijos en segundo plano (§3.2); se deja como registro de lo que se cambió.

- **Reparto plano por turnos:** cada sub-tarea va, en round-robin, a un chat **ya conectado, inactivo y visible** distinto del origen (`parallel-orchestrator.ts:77-95`, `:126-127`). No crea chats ni sesiones.
- **Tope real:** el destino debe estar en un panel visible y la interfaz admite 4 paneles (`App.tsx:322`), así que hay como máximo **3 destinos**. `MAX_CONCURRENT_SESSIONS = 8` solo se aplica al conectar (`runtime-state.ts:395`; `ipc-agent.ts:993-998`).
- **Sin historial ni registro de la sub-tarea:** el pedido viaja sin `history` ni `chatId` (`parallel-orchestrator.ts:256-267`), así que los runtimes API no ven la conversación previa del destino, y main no guarda el pedido como mensaje del chat destino.
- **Mismo workspace, sin aislamiento:** cada sub-tarea corre en el workspace y sandbox vivos del destino; no se comprueba que coincida con el del origen.
- **Guardas que sí existen y se reutilizan:** identidad aprobada (chat, workspace, proveedor, modelo) revalidada justo antes de despachar, con mensajes distintos para "ocupado" y "cambió la identidad" (`parallel-orchestrator.ts:212-253`); `runTurnForWindow` rechaza un turno si ya hay otro en vuelo (`ipc-agent.ts:318-320`).
- **Cancelación en cascada:** abortar el origen cancela los destinos en curso y marca canceladas las que no arrancaron (`parallel-orchestrator.ts:183-199`).
- **Resultados:** vuelven como texto de la herramienta del turno de origen (`tool-registry.ts:495-504`).

### 2.2 Huecos y errores conocidos que afectan a esta etapa

| # | Hallazgo | Dónde |
|---|---|---|
| H1 | La autoapertura de `send_to_window` usa el id del panel físico como clave de sesión → "Agente no conectado" (se corrige en E1.1) | `cross-window-messaging.ts:311-314`; `App.tsx:4913-4918` |
| H2 | En el camino CLI, main no recuerda qué plan se aprobó: el proceso MCP reenvía las asignaciones y el pipe solo verifica que sea un array | `mcp-approval-pipe.ts:344-348` |
| H3 | En el camino API, "solo el chat principal puede orquestar" se cumple **escondiendo** la herramienta del catálogo; el ejecutor no vuelve a comprobarlo | `api-agent-runtime.ts:1269-1306`; `tool-registry.ts:3602-3637` |
| H4 | La descripción MCP de `parallel_ask` dice que cancelar no cancela las sub-tareas; el código ya las cancela | `mcp-lsp-server.ts:482-484` vs `parallel-orchestrator.ts:183-186` |
| H5 | Codex: al vencer `CODEX_TURN_TIMEOUT_MS` (120 s) el turno se da por terminado pero el app-server sigue trabajando; el destino parece libre | `ipc-agent.ts:462-564` |
| H6 | `send_to_window` no cancela el turno destino si se cancela el origen | `cross-window-messaging.ts` (sin `AbortSignal`) |
| H7 | Protección contra escrituras obsoletas (hash por sesión) solo para runtimes API y DeepSeek PWA; las ediciones nativas de CLI y Codex, `run_command`, `terminal_exec` y el editor de la interfaz no la tienen | `tool-registry.ts:2328-2375`, `:2892-3005`; `ipc-projects-workspace.ts:128-133` |
| H8 | No hay pruebas de `send_to_window`, de `runParallelAsk` por el pipe, de la cascada de cancelación ni del timeout de Codex | `tests/regression/` |
| H9 | No hay ningún código de ramas, checkouts ni worktrees | búsqueda en `src/` |

### 2.3 Lo que complica usar worktrees

- El VCS oculto se indexa por la **ruta** del workspace (`local-vcs.ts:48-57`): cada worktree tiene su propio historial oculto.
- La agrupación de paneles, los alias "Panel N" y la resolución de `send_to_window` dependen de compartir `workspace_path` (`chat-store.ts:372-389`; `App.tsx:4763-4802`; `cross-window-messaging.ts:264-267`).
- Cambiar el workspace de una sesión obliga a reconectar (`ipc-agent.ts:1015`), lo que reinicia MCP, el hilo de Codex, el modo plan y la confianza.
- Por worktree hay un `LspManager`, un `TerminalManager` y un `McpManager` propios (`ipc-agent.ts:1121`; `terminal-manager.ts:94-95`; `mcp-client.ts:73`).
- `AGENTS.md`, `.skills/` y `.amatista/composed-tools/` tienen que existir en cada worktree; los worktrees heredan los archivos versionados, no los ignorados.
- Un worktree **dentro** de la raíz del proyecto queda dentro del confinamiento de las sesiones del checkout principal, que podrían escribir en él.
- En "Acceso completo", los CLI no están confinados de verdad (`--add-dir` solo agrega una carpeta; `cli-agent-runtime.ts:584-627`).

## 3. Diseño

### 3.1 Plan como red de dependencias

```ts
interface SubtaskNode {
  id: string
  title: string
  instructions: string
  dependsOn: string[]
  role: 'analisis' | 'implementacion' | 'revision' | 'integracion'
  target: { providerId: string; modelId: string }       // elegido por el humano o por su política
  isolation: 'lectura-compartida' | 'worktree' | 'exclusivo'
  acceptance: string[]                                    // ids de criterios de la tarea (etapa 2)
  timeoutMs: number
}

interface ParallelPlan {
  planId: string                 // generado y guardado por main
  taskId: TaskId
  baseCommit?: string
  nodes: SubtaskNode[]
  contentHash: string            // sha256 del plan canónico; lo que aprobó el humano
}
```

- **Validación antes de mostrar la aprobación:** ids únicos, dependencias existentes, **sin ciclos** (orden topológico de Kahn: si al vaciar la cola quedan nodos con grado de entrada > 0, hay ciclo y el plan se rechaza con los nodos involucrados), tope de nodos (propuesta: 12).
- **La aprobación se ata al plan, no a lo que reenvíe el modelo:** main guarda `ParallelPlan` y la aprobación cubre exactamente `planId` + `contentHash`. El camino CLI manda solo `planId` (corrige H2). Cualquier diferencia → rechazo.
- La aprobación sigue siendo incondicional (`ctx.confirm`, hoy `tool-registry.ts:3602-3637`) y muestra el grafo completo: nodos, dependencias, destino, aislamiento y tiempo máximo.

**Lo construido en E3.2** (`parallel-plan.ts`, nuevo; `parallel-orchestrator.ts`; decisiones del usuario del 2026-11-23: ejecutar las dependencias ya, el modelo de cada nodo lo elige el humano en el diálogo, un plan nunca lo cubre "confiar"):

- **Lo que pide el modelo:** `subtasks` (textos independientes) o `nodes` (`id`, `title`, `instructions`, `dependsOn`, `role` opcionales). Main valida: ids únicos y válidos (los que faltan se asignan `n1`, `n2`…), dependencias que existen y no propias, **sin ciclos** (Kahn; el error nombra los nodos que no se pudieron ordenar), rol `analisis` | `implementacion` | `revision` (`integracion` se rechaza hasta E3.5), como mucho 12 nodos, instrucciones de hasta 20 000 caracteres.
- **El nodo construido:** lo de arriba más `index`, `target` (proveedor y modelo) y `sandbox`. Análisis y revisión corren en **solo lectura** (la regla de `lectura-compartida` de §3.3); implementación, con el sandbox del origen pero nunca "Acceso completo". Todavía no hay `isolation`, `acceptance`, `timeoutMs`, `taskId` ni `baseCommit`: llegan con E3.3 a E3.5.
- **Guardado en main:** tabla `parallel_plans` (`plan_id`, `origin_chat_id`, `status`, `plan_json`, `content_hash`, fechas, `outcome_json`). Estados `borrador` → `aprobado` | `rechazado` → `ejecutando` → `terminado` | `cancelado`, más `vencido`. Cada cambio es condicional al estado anterior (un `UPDATE … WHERE status = ?`): dos pedidos a la vez no pasan los dos.
- **Aprobación** (`approveParallelPlan`): tipo nuevo `plan` (`requestPlanApproval`), sin "confiar" (ni con la confianza activa) y aprobable desde el teléfono tal como se muestra. El diálogo de la PC muestra cada nodo con su rol, sus permisos, sus dependencias y un **selector de modelo** (los habilitados que pueden correr en segundo plano: no Codex, cuyas aprobaciones todavía no llegan al origen, ni DeepSeek PWA, ni locales sin soporte, ni de imágenes). Lo elegido vuelve como `planTargets`; un modelo fuera de las opciones o un nodo que no existe rechaza el plan entero. Se guarda el plan final y su `contentHash` (sha256 del plan canónico: origen, carpeta y cada nodo con su texto, dependencias, rol, permisos y modelo).
- **Correr** (`runApprovedPlan`, solo por `planId`): solo un plan `aprobado`, del mismo chat, aprobado hace menos de 10 minutos, cuyo hash recalculado sea el guardado, con el origen en la misma carpeta y con permisos que den los mismos de cada nodo, y con cada modelo elegido todavía disponible. Si algo falla no corre ninguno (y queda `cancelado` o `vencido`). Pasa a `ejecutando` antes de arrancar: corre una sola vez.
- **Dependencias** (adelantado de E3.3, decisión del usuario): cada nodo espera a los suyos encadenado a sus promesas (sin sondeo) y recibe sus respuestas (hasta 4000 caracteres cada una) al final de su pedido. Si uno falla o se cancela, los que dependen de él quedan **bloqueados** sin correr ni crear chat; los independientes terminan. Todos comparten el tope de 4.
- **Pipe de los CLI:** `planParallelAsk` devuelve solo el `planId`; `approveParallelPlan {planId}` muestra el diálogo armado por main; `runParallelAsk {planId}` corre el plan guardado. Las `assignments` de antes ya no se leen, y un `confirm` con `toolName: 'parallel_ask'` se rechaza. Cierra H2.
- **Camino API:** la herramienta hace lo mismo (`planParallelAsk` → `approveParallelPlan` → `runParallelAsk(planId)`), sin `ctx.confirm`.

### 3.2 Sesiones de sub-tarea (F2 decidida; hecho en E3.1)

Antes, las sub-tareas se "prestaban" a chats visibles del usuario. Se propuso que **main cree sesiones dedicadas** (lo que sigue es la propuesta; lo construido, al final de la sección):

- Cada nodo crea un chat hijo (`parent_chat_id` = chat de origen) con el pedido persistido como mensaje de usuario por main (requiere E1).
- Esas sesiones corren en segundo plano: no ocupan paneles y se pueden abrir para mirar.
- Respuestas a las 3 preguntas abiertas de F2 (a confirmar, §6):
  1. **Aprobación:** las aprobaciones de una sub-tarea se muestran en el chat de **origen** (que tiene panel), con la etiqueta del nodo. Si el origen tampoco está visible, quedan pendientes en el aviso fijo de la ventana (mismo patrón que la confirmación de emparejamiento).
  2. **Entrega de resultados:** por la persistencia desde el motor (E1), no por `chat:incomingMessage`.
  3. **Tope:** contador propio de sub-tareas (propuesta: 4 en paralelo), separado de las 8 sesiones del usuario.

**Lo construido en E3.1** (decisión 5 = las 3 respuestas de arriba; `parallel-orchestrator.ts`, `runtime-state.ts`, `ipc-agent.ts`):

- **Un chat hijo por sub-tarea**, `sub_<uuid>`, título `Sub-tarea N · <primeros 50 caracteres>`, `parent_chat_id` = origen. Main lo crea antes del turno, guarda el pedido (marcado con el título del origen, E1.4) y la respuesta. Aparece anidado bajo el origen en la barra lateral (`chats:changed`) y se puede abrir mientras corre.
- **Con qué corre:** el proveedor, el modelo y la carpeta del origen. El sandbox es el del origen pero **nunca "Acceso completo"** (se topa a `workspace-write`: cada escritura pide aprobación; decisión 7 aplicada desde ya a todas las sub-tareas). **Desde E3.2** el modelo de cada nodo lo elige el humano al aprobar el plan (el del origen es la propuesta), y análisis y revisión corren en solo lectura (§3.1). DeepSeek PWA y Codex no corren como origen (el primero necesita su vista; el segundo no tiene `parallel_ask`).
- **Tope:** `MAX_CONCURRENT_SUBTASKS = 4` en toda la app; las demás esperan su lugar sin sondeo. No cuentan en las 8 sesiones del usuario ni cambian el proveedor o el modelo sugeridos. Hasta 12 sub-tareas por llamada.
- **Aprobaciones en el origen:** cada una se ve en el panel del origen con "Sub-tarea N: …", sin "confiar", y se contesta desde ahí (solo el panel de **ese** origen). En el panel aparece una cola: varias a la vez no se pisan. Si el origen no está a la vista, quedan en su chat (al abrirlo, la foto las trae) y el chat figura trabajando en segundo plano; el aviso fijo de la ventana no se hizo (`PENDING.md`). El teléfono ve el chat hijo (con su `parentChatId`) y la contesta ahí, con las reglas de E5.5.
- **Entrega:** sincrónica, como resultado de la herramienta del turno que la llamó, con el chat donde quedó cada una (decisión 5: por la persistencia, nunca `chat:incomingMessage`).
- **Al terminar:** la sesión de la sub-tarea se desconecta; si nadie la mira, su estado vivo se descarta. El chat queda.
- **Lo aprobado es lo que corre:** en E3.1, main volvía a planificar con los mismos textos entre la aprobación y el arranque (`confirmApprovedPlan`). **E3.2 lo reemplazó** por el plan guardado y atado a su hash, que es lo único que corre (§3.1).
- **Un chat hijo nunca orquesta** (`isPrincipalChat` es `false` si tiene padre). Cancelar el origen cancela las que corren y las que esperan no arrancan.

### 3.3 Aislamiento

| `isolation` | Uso | Regla |
|---|---|---|
| `lectura-compartida` | análisis, revisión | Sandbox forzado a `read-only` para ese nodo; comparte el workspace |
| `worktree` | implementación en un repo Git | Worktree propio **fuera** de la raíz del proyecto: `<STORAGE_ROOT>/worktrees/<repoId>/<planId>/<nodeId>`, rama `amatista/<taskId>/<nodeId>` desde `baseCommit` |
| `exclusivo` | escrituras en un workspace que no es Git | Un solo nodo con escritura a la vez sobre ese workspace (cerrojo en main); los demás esperan |

- El `baseCommit` se fija al aprobar. Qué hacer con cambios sin commitear del usuario es una decisión abierta (§6).
- El worktree se crea y se borra con `git worktree add` / `git worktree remove` sobre el repo real. Main nunca hace `push`, nunca reescribe ramas del usuario y nunca borra ramas `amatista/*` con cambios sin integrar sin preguntar.
- El VCS oculto de cada worktree es independiente; se documenta y se acepta.

### 3.4 Despacho

- **Bucle de despacho:** mientras haya nodos sin terminar, se toman los "elegibles" (todas sus dependencias `terminado` y comprobadas) hasta el tope de concurrencia; se despachan con la misma revalidación de identidad de hoy y se espera el primer final (`Promise.race` sobre los nodos en curso), sin sondeo.
- **Estados por nodo:** `en_cola`, `bloqueado` (una dependencia falló o fue cancelada), `ejecutando`, `esperando_aprobacion`, `terminado`, `fallido`, `cancelado`, `interrumpido`, `excedio_tiempo`.
- Un fallo nunca aborta a los hermanos independientes; bloquea solo a sus dependientes.
- Tiempo máximo por nodo; al vencer se usa la cancelación real del runtime (corrige que Codex quede corriendo, H5).
- Cancelar el origen cancela los nodos en curso y deja los pendientes en `cancelado`; no quedan procesos sin control (reutiliza `killProcessTree`).

### 3.5 Integración

- Un nodo `integracion` crea su propio worktree desde `baseCommit` y aplica las ramas de los nodos en orden topológico con `git merge --no-ff --no-commit` + commit con atribución (`Nodo <id> (<modelo>)`).
- **Un conflicto es un resultado, no un error a esconder:** se detiene, se reporta con los archivos en conflicto y se ofrece resolverlo (humano o un nodo de resolución aprobado aparte). Nunca se descartan cambios para aparentar éxito.
- Sobre el resultado combinado corren las comprobaciones de la tarea (etapa 2).
- **Llevar el resultado al checkout del usuario requiere aceptación humana** y se hace sin reescribir historia: fast-forward si es posible; si no, se muestra el diff y el humano decide.

## 4. Invariantes (lo que las pruebas tienen que demostrar)

1. Dos implementadores nunca escriben en el mismo checkout.
2. Un nodo no arranca antes de que sus dependencias estén `terminado`. — **Cumple desde E3.2** (`subtask-sessions.test.ts`, dependencias).
3. Cambiar proveedor, modelo o workspace de un destino durante la aprobación no redirige el trabajo (guarda de identidad actual, extendida a nodos). — **Cumple desde E3.2**: el modelo de cada nodo queda en el plan aprobado; la carpeta y los permisos del origen se comprueban antes de correr (`parallel-ask-identity.test.ts`).
4. Lo que se ejecuta es exactamente el plan aprobado (`planId` + `contentHash`). — **Cumple desde E3.2** (`parallel-ask-identity.test.ts`, `parallel-ask-pipe.test.ts`).
5. Un conflicto aparece como conflicto.
6. Cancelar el origen no deja nodos ni procesos huérfanos.
7. La integración conserva la atribución por nodo y pasa las comprobaciones acordadas antes de ofrecerse para aceptar.

## 5. Incrementos

| Id | Alcance | Prueba específica |
|---|---|---|
| E3.0 | Correcciones previas: H3 (comprobar "chat principal" también al ejecutar), H4 (descripción MCP), H5 (timeout de Codex: cortar o marcar `interrumpido`), H6 (cascada de cancelación en `send_to_window`), H8 (pruebas que faltan). H1 se corrige en E1.1 (**hecho**; H4 ya estaba en E3.0a) | Una prueba por hallazgo, en rojo antes y en verde después |
| E3.1 | Decisión F2 y sesiones de sub-tarea en segundo plano (**hecho**, 2026-11-23) | Una sub-tarea corre sin panel, su pedido y su respuesta quedan persistidos, la aprobación aparece en el origen |
| E3.2 | `ParallelPlan`: validación (ciclos), guardado en main, aprobación atada a `planId` + hash, también por el pipe CLI (**hecho**, 2026-11-23; además, por decisión del usuario, el modelo de cada nodo elegido en el diálogo y la ejecución con dependencias) | Plan con ciclo rechazado; plan alterado por el pipe rechazado |
| E3.3 | Despachador con dependencias, estados, tope y tiempo por nodo. Desde E3.2 ya corren las dependencias (con bloqueo al fallar) y el tope; queda: los estados por nodo guardados y visibles, el tiempo máximo por nodo y la prueba del grafo de 4 | Grafo de 4 nodos con una dependencia fallida: los independientes terminan, el dependiente queda `bloqueado` |
| E3.4 | Worktrees: crear, conectar la sesión del nodo, limpiar | Repo temporal: 2 implementadores en paralelo sin tocar el checkout principal |
| E3.5 | Integración, conflictos, comprobaciones combinadas y aceptación | Conflicto real reportado como conflicto; integración limpia con atribución |

## 6. Decisiones abiertas

1. **F2:** ¿se aprueban las respuestas de §3.2 (aprobaciones en el origen, entrega por persistencia, tope propio de 4)? — **Decidido: sí** (2026-11-23, hecho en E3.1).
2. **Cambios sin commitear del usuario al crear worktrees:** (a) exigir árbol limpio, (b) partir de `HEAD` e ignorarlos avisando, o (c) copiarlos al worktree. Recomendación: (a) por defecto, con (b) como opción explícita. — **Decidido: (a), exigir árbol limpio** (2026-11-23; se aplica en E3.4).
3. **Sandbox de implementadores CLI en worktrees:** en "Acceso completo" los CLI no están confinados. ¿Se fuerza `workspace-write` para los nodos de implementación, o se acepta el riesgo? — **Decidido: se fuerza `workspace-write`** (2026-11-23). E3.1 ya lo aplica a toda sub-tarea.
4. **Codex como destino:** el timeout de 120 s y la cancelación destructiva lo hacen frágil. ¿Se lo admite como nodo desde el principio o después de E3.0? — **Admitido** (2026-11-23; E3.0 ya corrigió el timeout, H5). En E3.1 ningún nodo es Codex: cada sub-tarea usa el modelo del origen, y Codex no llama a `parallel_ask`.
5. **Quién elige el modelo de cada nodo:** el humano en el plan (recomendado para empezar) o una política suya de reparto (etapa 4). — **Decidido: el humano, en el plan** (2026-11-23; hecho en E3.2: un selector por nodo en el diálogo).

Decididas al empezar E3.2 (2026-11-23, el usuario aceptó las recomendaciones): las dependencias se ejecutan ya en E3.2; el modelo de cada nodo se elige con un selector en el diálogo (el teléfono aprueba lo que se muestra); la aprobación de un plan nunca la cubre "confiar".

## 7. Fuera de alcance

- Orquestación automática sin aprobación humana.
- `push`, PRs o publicación de ramas: siempre manual.
