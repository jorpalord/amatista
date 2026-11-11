# CONTRACT — Etapa 2: tareas con evidencia

> **Estado:** implementado — `E2.1` a `E2.7` hechos, bloque 2 completo (2026-11-11). Base del diseño: Amatista 0.16.0, `master` @ `6a06a35`.
> **Ruta:** [`RUTA_EVOLUCION_AMATISTA.md`](../RUTA_EVOLUCION_AMATISTA.md), etapa 2. **Plan e incrementos:** [`PLAN.md`](PLAN.md).
> **Depende de:** etapa 1 (persistencia desde el motor e identidad de ejecución, [`CONTRACT_E1`](CONTRACT_E1_EJECUCION_CONFIABLE.md)).
> Toda afirmación sobre el código actual cita archivo y línea de `master`. Lo que aparece como "propuesto" no existe todavía.

## 1. Objetivo

Que una tarea se pueda auditar sin releer toda la conversación: qué se pidió, con qué restricciones y criterios, qué ejecuciones la intentaron, qué cambió, qué se comprobó, cuánto consumió y qué decidió el humano. "Terminó de correr" y "cumplió el objetivo" son estados distintos.

## 2. Estado actual verificado

| Necesidad | Qué hay hoy | Dónde |
|---|---|---|
| Entidad "ejecución" | **No existe.** Un turno no tiene id, ni hora de inicio y fin persistidas; nada en disco une mensajes, herramientas, aprobaciones, commits del VCS oculto y consumo | — |
| Identidad del motor | Cada mensaje guarda el proveedor, modelo y runtime **del panel en el momento de guardar**, no los del turno que lo produjo | `src/renderer/src/App.tsx:2102-2114` |
| Pasos de herramientas | `chat_messages.tool_steps`: lista JSON de **textos para mostrar** ("write_file completado (src/x.ts, +3 -1)"), sin argumentos completos, tiempos ni resultados | `src/main/chat-store.ts:75`; `App.tsx:1906`, `:2481-2516` |
| Lista de tareas del modelo | `chat_sessions.todos` (`todo_write`): lista JSON que se reemplaza entera; se inyecta en el contexto pero **la interfaz nunca la muestra** | `chat-store.ts:157`, `:701-703`; `tool-registry.ts:3715-3756`; `context-envelope.ts:134-141` |
| Plan aprobado | `exit_plan_mode` pide aprobación con el plan, pero **el texto aprobado no se guarda** | `tool-registry.ts:3758-3781` |
| Aprobaciones humanas | Solo en memoria (`pendingToolApprovals`); la decisión no se registra | `runtime-state.ts:250`, `:974-1019`; `ipc-agent.ts:1577-1586` |
| Consumo | Tokens solo en runtimes API, en memoria; `ApiAgentResult.usage` lo ignora `ipc-agent.ts` | `api-agent-runtime.ts:1080-1089`, `:1197-1204`; `ipc-agent.ts:751-786` |
| Cambios en archivos | VCS oculto: un commit por `write_file`/`apply_patch`/`revert_file`, con el **nombre de la herramienta como mensaje** y sin vínculo al chat ni al turno | `local-vcs.ts:28-34`, `:203-216`, `:284-297` |
| Comprobaciones | No hay concepto de comprobación. `run_command` deja el código de salida solo dentro del texto | `tool-registry.ts:2091-2117` |
| Registro de una corrida | Lo más parecido: `runComposedTool` (runId, plan congelado con huellas, `outcome`, `lostCoverage`), pero solo vuelve como texto | `tool-registry.ts:2415-2515` |
| Migraciones de la base | `CREATE TABLE IF NOT EXISTS` + `ALTER TABLE … ADD COLUMN` en `try/catch` en cada arranque; sin `user_version` | `chat-store.ts:27-194` |

### 2.1 Qué se puede observar según el runtime

Esta tabla define qué evidencia puede aportar cada motor. La etapa no exige homogeneidad (principio de la ruta): lo que un runtime no expone, Amatista lo comprueba por su cuenta (§4.4) o queda marcado como desconocido.

| Runtime | Herramientas que usa el modelo | Consumo | Tiempos del proveedor | Fuente |
|---|---|---|---|---|
| API (Foundry, Gemini, Anthropic, OpenAI-compatible, OpenRouter) | ✅ `toolStatus` inicio/fin con `ok`, detalle y `lineDiff` | ✅ input/output/cached por vuelta, en memoria | ❌ | `api-agent-runtime.ts:1409-1427`, `:334-389` |
| Claude Code CLI | ❌ `wireCli()` solo reenvía `log` (pendiente abierto). Solo se ven las herramientas propias de Amatista que pasan por el pipe MCP | ⚠️ la salida final trae `usage`, `total_cost_usd` y `modelUsage`, **no se leen** | ⚠️ `duration_api_ms`, no se lee | `runtime-state.ts:1202-1204`; `cli-agent-runtime.ts:752-755`; `docs/_arch/CONTRACT.md:749`; `mcp-approval-pipe.ts:472-499` |
| Antigravity CLI | ❌ igual que Claude Code | ⚠️ `usage` en el sobre final, no se lee | ⚠️ `duration_seconds`, no se lee | `cli-agent-runtime.ts:917-918`, `:1001-1011` |
| Codex | ⚠️ indirecto: `item/completed` (`commandExecution`, `fileChange`) llega al renderer | ⚠️ `thread/tokenUsage/updated` llega y **ningún código lo maneja** | ❌ | `App.tsx:494-514`, `:2574-2582` |
| DeepSeek PWA | ✅ bucle TOOL_CALL en main, `item/toolCall/status` | ⚠️ `accumulated_token_usage` se reconoce y se descarta | ⚠️ `elapsed_secs`, descartado | `ipc-agent.ts:714-716`; `deepseek-pwa-stream.ts:122` |

## 3. Modelo de datos propuesto

Mismo archivo SQLite (`config/amatista.db`) y mismo mecanismo de migración que hoy (`CREATE TABLE IF NOT EXISTS` + `ALTER TABLE … ADD COLUMN`), para no introducir un segundo sistema. Las tablas nuevas no modifican las existentes.

`task_runs` y `run_events` **nacen en la etapa 1** con lo mínimo para identidad y recuperación (`id`, `chat_id`, `engine_json`, `lifecycle`, `started_at`, `ended_at`; y el registro de eventos), ver [`CONTRACT_E1` §3.2](CONTRACT_E1_EJECUCION_CONFIABLE.md). Esta etapa crea `tasks` y `task_checks`, y agrega a `task_runs` las columnas `task_id`, `usage_json`, `error_json`, `workspace_before_json` y `workspace_after_json`. El esquema completo resultante es este:

```sql
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,                -- 'task_<uuid>'
  origin_chat_id TEXT,                -- chat donde se creó (sin FK, igual que parent_chat_id)
  title TEXT NOT NULL,
  contract_json TEXT NOT NULL,        -- TaskContract (§3.1)
  evidence_state TEXT NOT NULL,       -- EvidenceState
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  accepted_at TEXT,                   -- solo lo escribe la aceptación humana
  deleted_at TEXT
);

CREATE TABLE IF NOT EXISTS task_runs (   -- "Ejecución": un intento concreto
  id TEXT PRIMARY KEY,                -- 'run_<uuid>' (el mismo id de ejecución de la etapa 1)
  task_id TEXT,                       -- NULL = turno sin tarea (también se registra)
  chat_id TEXT NOT NULL,
  engine_json TEXT NOT NULL,          -- EngineIdentity (§3.2), tomada de la SESIÓN, no del panel
  lifecycle TEXT NOT NULL,            -- RunLifecycle
  started_at TEXT NOT NULL,
  ended_at TEXT,
  usage_json TEXT,                    -- UsageRecord con procedencia (etapa 4)
  error_json TEXT,                    -- RunError clasificado (etapa 4)
  workspace_before_json TEXT,         -- WorkspaceSnapshot (§4.3)
  workspace_after_json TEXT
);

CREATE TABLE IF NOT EXISTS run_events (  -- registro append-only por ejecución
  run_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  at TEXT NOT NULL,
  kind TEXT NOT NULL,                 -- RunEventKind
  payload_json TEXT NOT NULL,
  PRIMARY KEY (run_id, seq)
);

CREATE TABLE IF NOT EXISTS task_checks (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  run_id TEXT,                        -- ejecución cuyo resultado se comprobó
  criterion_id TEXT NOT NULL,         -- AcceptanceCriterion.id
  procedure_json TEXT NOT NULL,       -- CheckProcedure
  status TEXT NOT NULL,               -- CheckStatus
  exit_code INTEGER,
  output_excerpt TEXT,                -- recortado; nunca secretos
  started_at TEXT NOT NULL,
  ended_at TEXT
);
```

### 3.1 Tipos (propuestos, `src/shared/types.ts`)

```ts
type TaskId = `task_${string}`
type RunId = `run_${string}`

interface TaskContract {
  objective: string
  constraints: string[]
  authorizedResources: { workspaces: string[]; tools?: string[]; network?: boolean }
  acceptance: AcceptanceCriterion[]
  budget?: TaskBudget                     // etapa 4
  evidenceRequired: Array<'diff' | 'checks' | 'human-review'>
}

interface AcceptanceCriterion {
  id: string
  text: string
  check?: CheckProcedure                  // sin procedimiento = se acepta solo por revisión humana
  required: boolean
}

type CheckProcedure =
  | { kind: 'command'; command: string; cwd: 'workspace'; timeoutMs: number; expectExitCode: number }
  | { kind: 'diagnostics'; paths: string[]; maxErrors: number }      // LSP (get_diagnostics)
  | { kind: 'manual'; instructions: string }                         // la marca el humano

type CheckStatus = 'passed' | 'failed' | 'skipped' | 'inconclusive'

type EvidenceState = 'propuesto' | 'implementado' | 'pendiente_de_comprobar' | 'comprobado' | 'aceptado'

type RunLifecycle =
  | 'en_cola' | 'ejecutando' | 'esperando_aprobacion'
  | 'terminado' | 'fallido' | 'cancelado' | 'interrumpido'

type RunEventKind =
  | 'tool_call' | 'file_change' | 'approval_requested' | 'approval_decided'
  | 'check' | 'error' | 'limit' | 'human_note' | 'message_persisted'
```

### 3.2 Identidad del motor (corrige el hallazgo de `App.tsx:2102-2114`)

```ts
interface EngineIdentity {
  providerId: string; providerType: ProviderType; modelId: string; modelString: string
  runtime: string             // SessionRuntimeState.activeRuntime
  sandbox: SandboxMode; effort?: string
  planMode: { active: boolean; enforced: boolean }
  runtimeVersion?: string      // versión del CLI / app-server cuando se conozca
}
```

Se toma de la sesión en el instante en que empieza la ejecución (`runTurnForWindow`, `ipc-agent.ts:307-383`), no del panel al guardar.

## 4. Reglas del contrato

### 4.1 Estados

- `EvidenceState` describe evidencia y aceptación; `RunLifecycle` describe la operación. Son columnas distintas y nunca se infieren una de otra.
- Transiciones de evidencia (monótonas salvo invalidación explícita):
  - `propuesto` → `implementado`: existe al menos una ejecución `terminado` con cambios o acciones registrados.
  - `implementado` → `pendiente_de_comprobar`: hay criterios `required` con procedimiento sin resultado, o falta un acceso necesario.
  - → `comprobado`: **todos** los criterios `required` con procedimiento tienen un `task_checks` `passed` posterior al último cambio registrado.
  - → `aceptado`: solo por la acción humana explícita "Aceptar" (PC; teléfono recién en la etapa 5, con scope `control`).
- Un cambio registrado después de una comprobación devuelve la tarea a `implementado` (la comprobación quedó obsoleta), y queda visible en el historial.
  - **Lectura adoptada (E2.1, 2026-11-11).** La regla de arriba, al pie de la letra, haría que `implementado` no se vea nunca (apenas hay cambios faltan resultados) y choca con "un cambio posterior devuelve la tarea a `implementado`". Se implementa así (`deriveEvidence`, `src/main/task-store.ts`):
    - `implementado`: hay trabajo hecho y, desde el último cambio, no corrió ninguna comprobación de un criterio obligatorio. También cuando no hay criterios obligatorios con comprobación (se acepta solo por revisión humana).
    - `pendiente_de_comprobar`: desde el último cambio corrió al menos una de esas comprobaciones, o alguna no puede correr (falta acceso: un comando con el sandbox `read-only`), y no todas pasaron.
    - `comprobado`: hay **al menos un** criterio obligatorio con comprobación y **todos** pasaron después del último cambio. Nunca es vacío: una tarea sin comprobaciones no queda "comprobada" sin haber comprobado nada.
    - `aceptado`: aceptación humana sin cambios posteriores; un cambio posterior la deja obsoleta (`acceptanceStale`) y la tarea vuelve a derivarse de sus hechos.
    - De cada criterio manda su **última** comprobación posterior al último cambio; `inconclusive` y `skipped` no cuentan como pasado. Lo que falta se informa por criterio (`sin_resultado`, `fallo`, `inconcluso`, `omitido`, `sin_acceso`).
- Un revisor automático (otro modelo) agrega `human_note`/hallazgos; **nunca** cambia `evidence_state` a `aceptado`.

### 4.2 Registro de eventos de una ejecución

- Un solo punto de enganche en el flujo de eventos de sesión, con el mismo patrón que `fanOutToRemote` (`runtime-state.ts:443`, en `try/catch`, nunca rompe el flujo): cada `item/toolCall/status`, error y decisión de aprobación de un chat con una ejecución abierta se agrega a `run_events`.
- **Nunca** se guardan secretos (API keys, tokens), contenidos `data:` ni archivos completos: se reutiliza el filtrado de `remote-observers.ts:47-65` (claves prohibidas, recortes de 4.000 caracteres).
  - **Ajuste (E2.2):** no se reutiliza ese filtro sino una **proyección armada a mano** (`projectRunEvents`, `run-store.ts`): herramienta, resultado, destino, `+/-` líneas, error recortado. Motivo: el filtro remoto descarta `path` (bien para el teléfono), y la ruta del archivo cambiado es justamente la evidencia; además, armar la proyección deja afuera por construcción todo lo que no se nombra (el `content` de `write_file`, el texto de `keyboard_type`, cualquier `data:`), en vez de depender de una lista de claves prohibidas.
- Las decisiones humanas (`approval_decided`) guardan id, tipo de aprobación (requiere la clasificación de la etapa 5, §E5.0), título, decisión, hora y origen (`pc` | `phone`).
  - **Implementado en E2.4:** decisión `aprobada`/`rechazada`/`cancelada`/`otra`; origen `pc`/`phone` (el humano), `confianza` (aprobada sola por la confianza de sesión que el humano activó antes) o `sistema` (anulada al cancelarse el turno, al desconectarse o al terminar el turno con un pedido de Codex sin responder, con su motivo); si se pidió confiar en la sesión, si la confianza quedó `activada` o `ignorada` (E5.0); `waitedMs` (espera de la respuesta humana). Los pedidos de Codex (`codex-server-request`) también. Reemplaza a `approval_resolved` de E1.6 (la recuperación reconoce los dos).

### 4.3 Cambios: Amatista los mide, no el modelo

Como los CLI y Codex editan sin pasar por `tool-registry.ts` (sin TOCTOU ni VCS oculto), la evidencia de cambios no puede depender de los eventos del modelo:

- **Si el workspace es un repo Git:** `WorkspaceSnapshot = { head, statusPorcelain, diffHash }` al empezar y al terminar la ejecución (`git rev-parse HEAD`, `git status --porcelain`, hash de `git diff`). La diferencia entre ambos es el cambio de esa ejecución. El diff completo se recalcula a pedido, no se copia a la base.
- **Si no es Git:** lista de rutas tocadas según los eventos (`write_file`/`apply_patch`, Codex `fileChange`) + commits del VCS oculto en esa ventana de tiempo. Se marca como `parcial` en la evidencia.
- **Implementado en E2.5 (`workspace-snapshot.ts`), con dos ajustes.** (1) La foto Git guarda, además de `HEAD`, cada archivo de `git status --porcelain` con una **huella de su contenido** (no un `diffHash` único): así la comparación dice qué archivos cambió la ejecución, incluido uno que ya estaba modificado antes y se volvió a tocar, y suma los archivos de los commits nuevos. (2) Se miden **solo las ejecuciones de una tarea** (la evidencia es de las tareas, y `git status` en un repo grande puede tardar); cada comando git tiene tiempo máximo y medir nunca rompe un turno. Sin Git, `measured: false` y `partial: true` (la evidencia usa los eventos de la ejecución); el VCS oculto no se consulta todavía.
- Ejecuciones concurrentes en el mismo workspace hacen ambigua la atribución: se registra `ambiguous: true` (lo resuelve el aislamiento de la etapa 3).

### 4.4 Comprobaciones

- Las corre **Amatista**, no el modelo: un `CheckRunner` en main ejecuta el procedimiento en el workspace de la tarea y guarda código de salida estructurado, duración y un extracto de salida.
- Corren con el sandbox de la tarea: en `read-only` solo `diagnostics` y `manual`.
- Fallidas, omitidas o inconclusas quedan visibles; nunca se borran ni se reemplazan en silencio por una corrida posterior (se agregan).

### 4.5 Relación con lo existente

- `todos` sigue siendo la lista de trabajo del modelo dentro de un chat. Una tarea puede **importar** esos ítems como borrador de subtareas (etapa 3), pero no se sincronizan solos.
- `parent_chat_id` sigue siendo el linaje visual de paneles; la relación tarea → ejecuciones vive en `task_runs`.
- El plan aprobado por `exit_plan_mode` se guarda como `human_note` de la ejecución (corrige que hoy se pierde).

## 5. Funciones a diseñar (firmas tentativas)

```ts
createTask(contract: TaskContract, originChatId?: string): TaskId
beginRun(chatId: string, taskId?: TaskId): RunId          // nace en la etapa 1 (runTurnForWindow); acá suma taskId
appendRunEvent(runId: RunId, kind: RunEventKind, payload: unknown): void
endRun(runId: RunId, lifecycle: RunLifecycle, error?: RunError): void
runCheck(taskId: TaskId, criterionId: string, runId?: RunId): Promise<CheckStatus>
acceptTask(taskId: TaskId, source: 'pc' | 'phone'): void   // único escritor de 'aceptado'
getTaskEvidence(taskId: TaskId): TaskEvidence               // pedido, cambios, comprobaciones, faltantes
```

## 6. Incrementos

| Id | Alcance | Prueba específica | Criterio de cierre |
|---|---|---|---|
| E2.1 | `task-store.ts`: tablas, tipos y funciones puras de transición de estado (**hecho**) | Tests de transiciones (incluida la invalidación por cambio posterior) y de migración idempotente sobre una base existente | Arranca sobre una copia de la base real sin tocar las tablas actuales |
| E2.2 | Asociar ejecuciones a tareas (`task_id`) sobre las ejecuciones que ya abre la etapa 1 (E1.3); ampliar `run_events` con llamadas a herramientas, cambios y errores (**hecho**) | Test con la PWA falsa y con un runtime API simulado: las ejecuciones de una tarea quedan unidas a ella con la identidad correcta aunque el panel cambie de modelo | Cambiar de modelo en el panel no altera la identidad de una ejecución pasada |
| E2.3 | Consumo reportado por runtime, con procedencia (detalle en etapa 4, §E4.1) (**hecho**; falta la salida real de un turno exitoso de Claude CLI) | Fixtures reales de salida de Claude CLI, Antigravity, Codex y DeepSeek | Lo no informado queda `unknown`, nunca 0 |
| E2.4 | Registro de decisiones humanas (depende de la clasificación de aprobaciones, E5.0) (**hecho**) | Aprobar, rechazar y cancelar dejan un `approval_decided` con tipo y origen | — |
| E2.5 | `WorkspaceSnapshot` antes/después (**hecho**) | Repo temporal: un CLI simulado edita sin pasar por tools → el cambio aparece igual | Cambios de CLI/Codex visibles en la evidencia |
| E2.6 | `CheckRunner` + `task_checks` (**hecho**) | Comando que pasa, que falla, que excede el tiempo; diagnóstico LSP | Código de salida estructurado; nada se oculta |
| E2.7 | Interfaz mínima: tarjeta de tarea con contrato, estado, ejecuciones, comprobaciones y botón "Aceptar" (**hecho**) | Verificación real con la app (storage aislado) | Una tarea se audita sin leer el chat |

## 7. Decisiones abiertas

1. **Cómo nace una tarea:** ¿solo por acción explícita del humano (botón "Nueva tarea" con el formulario del contrato) o también propuesta por el modelo y confirmada por el humano? Recomendación: ambas, pero el modelo solo propone; la tarea existe recién al confirmar. **Decidido por el usuario (2026-11-11): ambas; el modelo solo propone y la tarea existe recién al confirmar.**
2. **Turnos sin tarea:** ¿registrar ejecuciones para todos los turnos (recomendado: sí, `task_id` NULL, sirve para la etapa 4) o solo para los que pertenecen a una tarea? **Decidido por el usuario (2026-11-11): todos** (además, la recuperación tras un cierre y el diario de acciones de E1.6 dependen de eso).
3. **Retención:** ¿cuánto tiempo se guardan `run_events` de turnos sin tarea? Propuesta: 30 días, con purga manual. **Decidido por el usuario (2026-11-11): 30 días, con purga manual.** Solo el registro interno de las ejecuciones; los mensajes del chat no se tocan. Implementado en `E2.2`: al arrancar se borran los eventos de las ejecuciones sin tarea cerradas hace más de 30 días, y Configuración → "Registro de ejecuciones" tiene la purga manual (todas las cerradas). Nunca la evidencia de una tarea ni una ejecución en curso; la fila de cada ejecución queda.

## 8. Fuera de alcance

- Paralelismo, dependencias e integración (etapa 3).
- Presupuestos y comparación de estrategias (etapa 4).
- Control remoto de tareas (etapa 5).
