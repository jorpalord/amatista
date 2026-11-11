# CONTRACT — Etapa 4: eficiencia económica y contexto selectivo

> **Estado:** en implementación — `E4.1` completo (la captura por runtime se hizo en E2.3; `explore` y compactación el 2026-11-11), `E4.2` hecho (2026-11-11) y `E4.3` hecho (2026-11-11; la tabla del repo está vacía hasta que el usuario confirme los precios). Base del diseño: Amatista 0.16.0, `master` @ `6a06a35`.
> **Ruta:** [`RUTA_EVOLUCION_AMATISTA.md`](../RUTA_EVOLUCION_AMATISTA.md), etapa 4. **Plan:** [`PLAN.md`](PLAN.md).
> **Depende de:** el registro de ejecuciones de la etapa 2 (la medición empieza ahí); la comparación con trabajo en paralelo, de la etapa 3.

## 1. Objetivo

Poder decir, con datos comparables, cuánto tiempo y cuánto consumo cuesta llegar a una **tarea aceptada** con cada estrategia (un modelo solo, implementación + revisión, sub-tareas en paralelo), sin confundir costo observado, estimado y desconocido, y sin declarar mejoras que empeoren la calidad.

## 2. Estado actual verificado

### 2.1 Consumo

| Runtime | Qué informa hoy | Qué hace Amatista | Dónde |
|---|---|---|---|
| API | input, output y cached por vuelta | Lo acumula en memoria; el evento `usage` lleva solo el total; `ApiAgentResult.usage` lo ignora `ipc-agent.ts`. Solo el benchmark lo lee | `api-agent-runtime.ts:334-389`, `:1080-1089`, `:1188`, `:1197-1204`; `ipc-agent.ts:751-786` |
| Claude Code CLI | `usage`, `total_cost_usd`, `modelUsage`, `duration_api_ms` en la salida final | No los lee | `cli-agent-runtime.ts:752-755`; `docs/_arch/CONTRACT.md:749` |
| Antigravity CLI | `usage`, `duration_seconds`, `num_turns` | No los lee | `cli-agent-runtime.ts:917-918`, `:1001-1011` |
| Codex | `thread/tokenUsage/updated` (total y último) | Ningún código lo maneja | búsqueda de `tokenUsage` en `src/`: 0 resultados |
| DeepSeek PWA | `accumulated_token_usage`, `elapsed_secs` | Los reconoce y los descarta; mide caracteres con el termómetro | `deepseek-pwa-stream.ts:122`; `deepseek-pwa-thermometer.ts` |
| `explore` y compactación | consumo del modelo barato | No se cuenta | `explore-tool.ts`; `compaction-engine.ts` |

- **No hay ninguna tabla de precios** en el código.
- Las 4 conexiones que usa hoy el usuario son por **suscripción** (Claude Pro, Antigravity, Codex, DeepSeek PWA): ninguna cobra por token. Para ellas el "costo por tarea" en dinero no existe como dato.

### 2.2 Límites y errores

- Runtimes API: cualquier respuesta no exitosa se lanza como texto `"<X> fallo <status>: <body>"`, sin clasificar 429 ni reintentar (`api-agent-runtime.ts:1629-1631`, `:1709-1711`, `:1837-1839`, `:2002-2004`).
- Claude CLI: las líneas `rate_limit_event` se descartan (`cli-agent-runtime.ts:774`, `:842-852`); `error_max_turns` tiene mensaje propio (`:149-181`).
- DeepSeek PWA: `classifyDeepSeekLimit()` distingue frecuencia y longitud (`deepseek-pwa-stream.ts:187-197`), con el termómetro de longitud.
- Tope de rondas: `MAX_TOOL_LOOP` (60 por defecto, `api-agent-runtime.ts:115`) y `maxToolLoop` en la configuración.

### 2.3 Banco de pruebas existente

`benchmark/` (SWE-Bench ProMax, fases 1 a 3, `docs/_arch/CONTRACT.md:2211-2384`): clona el repo de la instancia, corre un runtime API con `danger-full-access`, guarda `result.json` (latencia, `usage`, conteo de herramientas, parche) y evalúa con el arnés oficial en Docker. **Solo admite `foundry`, `anthropic-api` y `openai-chat`** (`benchmark/run-instance.ts:114`); no CLI, Codex ni DeepSeek.

## 3. Diseño

### 3.1 Registro de consumo con procedencia

```ts
interface UsageRecord {
  inputTokens?: number; outputTokens?: number; cachedTokens?: number
  providerDurationMs?: number                  // tiempo informado por el proveedor
  costUsd?: number
  costSource: 'observed' | 'provider-estimate' | 'price-table' | 'unknown'
  tokenSource: 'reported' | 'unknown'
  sources: string[]                            // p. ej. ['claude-cli:result.usage']
}
```

- Lo que no se informa queda `undefined` con `…Source: 'unknown'`; **nunca 0**.
- `total_cost_usd` de Claude CLI se registra como `provider-estimate` hasta verificar si, con una cuenta de suscripción, representa un cargo real o un equivalente calculado por el CLI.
- `price-table`: tabla de precios versionada en el repo (`modelo → precio por millón de tokens`, con fecha y fuente). Solo se aplica a conexiones por API key.

### 3.2 Métricas que sí se pueden medir con suscripciones

Para cada tarea y para cada estrategia:

| Métrica | Fuente |
|---|---|
| Tiempo hasta la aceptación humana | etapa 2 (`created_at` → `accepted_at`) |
| Tiempo de ejecución de los turnos | `task_runs.started_at`/`ended_at` |
| Ejecuciones, reintentos y correcciones hasta aceptar | `task_runs` por tarea |
| Intervenciones humanas (mensajes de corrección, aprobaciones) | `run_events` |
| Comprobaciones fallidas antes de la primera que pasa | `task_checks` |
| Límites alcanzados (frecuencia, longitud, tope de rondas) | `RunError` clasificado (§3.3) |
| Tokens, cuando el runtime los informa | `UsageRecord` |

Estas son las métricas sustitutas del costo para las suscripciones. El informe nunca muestra "costo 0" para una suscripción: muestra "costo desconocido" junto a estas métricas.

### 3.3 Errores y límites clasificados

```ts
type RunErrorKind =
  | 'rate_limit' | 'context_length' | 'max_turns' | 'max_tool_loop'
  | 'timeout' | 'cancelled' | 'auth' | 'http' | 'network' | 'unknown'
interface RunError { kind: RunErrorKind; provider: string; httpStatus?: number; excerpt: string }
```

Fuentes: estado HTTP de los runtimes API (429 → `rate_limit`), `rate_limit_event` y `error_max_turns` de Claude CLI, `classifyDeepSeekLimit()`, el corte de `MAX_TOOL_LOOP`, el respaldo de tiempo de `runTurnForWindow`.

### 3.4 Presupuestos

```ts
interface TaskBudget {
  maxWallMs?: number; maxRuns?: number; maxToolRounds?: number
  maxTokens?: number; maxCostUsd?: number          // solo si el dato es observable
  maxConcurrency?: number
  onLimit: 'pausar' | 'detener'
}
```

- Al alcanzar un límite la ejecución se pausa o se detiene según la política; **ampliar el presupuesto requiere una decisión humana** (una aprobación de tipo `presupuesto`).
- Un límite basado en un dato desconocido no se puede configurar (la interfaz no lo ofrece para esa conexión).

### 3.5 Contexto selectivo

- Para cada sub-tarea se arma un **paquete de contexto**: objetivo, restricciones, decisiones vigentes, símbolos relevantes por LSP (`list_symbols`, `find_references`), fragmentos necesarios y diferencias desde la última revisión.
- Cada paquete guarda un **manifiesto**: qué se incluyó, qué se omitió y por qué. El modelo conserva acceso a las fuentes completas mediante herramientas.
- Una reducción de contexto se compara contra el contexto completo sobre las mismas tareas; **no se declara mejora** si sube la cantidad de ejecuciones o correcciones, o si baja la tasa de aceptación.

### 3.6 Experimento inicial

- **5 tareas representativas** del trabajo real, cada una con su contrato de la etapa 2 (mismos criterios de aceptación y mismo punto de partida: commit base o copia de la carpeta).
- **3 estrategias:** (1) un modelo solo; (2) implementación + revisión independiente; (3) sub-tareas en paralelo con integración (requiere la etapa 3).
- **Registro:** las métricas de §3.2, con modelo, configuración y nivel de ayuda humana de cada corrida.
- **Lugar:** siempre en copias temporales, nunca en el proyecto real del usuario.
- **Conclusión acotada:** con 5 tareas el resultado orienta decisiones; no prueba superioridad general.

## 4. Incrementos

| Id | Alcance | Prueba específica |
|---|---|---|
| E4.1 | (**Captura por runtime hecha en E2.3**, 2026-11-11: API, Claude CLI, Antigravity, Codex y DeepSeek; `explore` y compactación: **hecho**, 2026-11-11.) Captura de consumo y tiempos por runtime en `UsageRecord`: `ApiAgentResult.usage`, `usage`/`total_cost_usd`/`duration_api_ms` de Claude, `usage` de Antigravity, `thread/tokenUsage/updated` de Codex, `accumulated_token_usage`/`elapsed_secs` de DeepSeek, consumo de `explore` y compactación | Fixtures con salidas reales de cada runtime; lo no informado queda `unknown` |
| E4.2 | Clasificación de errores y límites (`RunError`) (**hecho**) | Un fixture por tipo (429, longitud, tope de rondas, tiempo, cancelación) |
| E4.3 | Tabla de precios versionada para conexiones por API key (**hecho**; tabla vacía hasta confirmar precios) | Cálculo con una tabla de prueba; una conexión por suscripción nunca recibe precio |
| E4.4 | Presupuestos por tarea y política al alcanzarlos | Tope de rondas alcanzado → pausa; ampliar exige aprobación |
| E4.5 | Paquete de contexto con manifiesto | El manifiesto lista lo omitido; el modelo puede pedir el resto |
| E4.6 | Experimento de 5 tareas × 3 estrategias e informe | Corridas reproducibles en copias temporales |

## 5. Decisiones abiertas

1. **Tareas del experimento:** (a) 5 tareas reales de Amatista (o de otro repo tuyo) en copias temporales, (b) reutilizar SWE-Bench ProMax (solo runtimes API hoy), o (c) ambas. Recomendación: (a), porque mide tu trabajo real y tus conexiones por suscripción.
2. **Política por defecto al alcanzar un presupuesto:** `pausar` (recomendado) o `detener`.
3. **`total_cost_usd` de Claude CLI con suscripción:** verificar qué representa antes de mostrarlo como costo.
4. **Extender el banco de pruebas** a runtimes CLI: depende de E4.1 y de cuánto consumo de tu cuenta aceptes gastar en mediciones.

## 6. Fuera de alcance

- Cambiar responsables o proveedores automáticamente: la etapa informa capacidades e historial; elegir sigue siendo del humano o de una política que él define.
