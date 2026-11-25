# PLAN — Implementación de la ruta de evolución de Amatista

> **Estado:** propuesta de implementación, pendiente de que el usuario resuelva las decisiones de §4; **nada implementado**. Base: Amatista 0.16.0, `master` @ `6a06a35`.
> **Ruta (qué y por qué):** [`RUTA_EVOLUCION_AMATISTA.md`](../RUTA_EVOLUCION_AMATISTA.md).
> **Contratos (cómo):** uno por etapa, en esta carpeta. Cada contrato parte del código real, citado por archivo y línea.

## 1. Contratos

| Etapa | Contrato | Entrega principal |
|---|---|---|
| 1 | [`CONTRACT_E1_EJECUCION_CONFIABLE.md`](CONTRACT_E1_EJECUCION_CONFIABLE.md) | El motor guarda lo que produce un turno; identidad de ejecución; reproducción sin pérdida; recuperación tras un cierre; arreglo de `send_to_window` |
| 2 | [`CONTRACT_E2_TAREAS_CON_EVIDENCIA.md`](CONTRACT_E2_TAREAS_CON_EVIDENCIA.md) | Tarea → ejecuciones → cambios → comprobaciones → aceptación humana |
| 3 | [`CONTRACT_E3_PARALELISMO_AISLADO.md`](CONTRACT_E3_PARALELISMO_AISLADO.md) | Plan con dependencias, sesiones de sub-tarea, worktrees, integración revisable |
| 4 | [`CONTRACT_E4_EFICIENCIA_MEDIBLE.md`](CONTRACT_E4_EFICIENCIA_MEDIBLE.md) | Consumo con procedencia, métricas para suscripciones, presupuestos, contexto con manifiesto, experimento |
| 5 | [`CONTRACT_E5_ASISTENTE_REMOTO.md`](CONTRACT_E5_ASISTENTE_REMOTO.md) | Control desde el teléfono con scopes y firma; procedimientos de Windows verificables |

## 2. Hallazgos que ajustan la ruta

Encontrados al revisar el código para escribir los contratos. No cambian el orden de la ruta; agregan trabajo o condiciones.

1. **Costo con suscripciones.** Las 4 conexiones que se usan hoy son por suscripción y no cobran por token; no hay tabla de precios en el código. El objetivo "menor costo por tarea aceptada" se mide con métricas sustitutas (tiempo hasta aceptar, ejecuciones, correcciones, intervenciones, límites) y tokens cuando se informan (E4 §3.2).
2. **Evidencia según el runtime.** Amatista no ve las herramientas que usan los CLI ni Codex; por eso los cambios los mide Amatista con instantáneas del workspace y las comprobaciones las corre Amatista (E2 §2.1, §4.3, §4.4).
3. **Ids de mensaje por hora.** `` `${runtime}-${Date.now()}` `` + un upsert que no comprueba el chat pueden hacer que un turno pise el mensaje de otro chat (E1 §2.2).
4. **Pérdidas en la reproducción.** El `eventLog` se vacía al reconectar aunque el renderer descarte los eventos, y el texto parcial se pierde al cerrar (E1 §2.3, §2.4).
5. **`trust` no se valida en main.** Una respuesta con `trust` activa la confianza de sesión aunque la aprobación no lo permitiera (E5 R1). Es un arreglo de seguridad que conviene hacer ya, independiente del acceso remoto.
6. **El paralelismo depende de F2.** Repartir trabajo sin un panel visible por destino es la orquestación hacia sesiones en segundo plano (E3 §3.2). Decidida y hecha en `E3.1` (2026-11-23).

## 3. Incrementos y orden

Disciplina de cada incremento (de la ruta): **hallazgo o necesidad → contrato → cambio acotado → prueba específica → no regresión → nueva auditoría.** Cada uno cierra con la suite completa en verde con storage aislado, `npm run typecheck` y `npm run build` limpios, y su registro en `HISTORY.md`/`CONTRACT.md`. Sin fechas ni versiones hasta dimensionar cada uno.

### Bloque 0 — chicos e independientes (se pueden empezar ya)

| Id | Qué | Contrato | Estado |
|---|---|---|---|
| E1.1 | `send_to_window`: clave de sesión correcta tras la autoapertura; no cortar un destino en segundo plano | E1 §3.7 | **hecho** (2026-11-11) |
| E1.2 | Ids de mensaje únicos desde main; upsert atado al chat; transacción | E1 §3.1 | **hecho** (2026-11-11) |
| E5.0 | Tipo y `allowTrust` por aprobación en main; rechazar `trust` no permitido; clasificar aprobaciones de Codex | E5 §3.4 | **hecho** (2026-11-11) |
| E3.0a | Descripción MCP de `parallel_ask` desactualizada sobre la cancelación | E3 H4 | **hecho** (2026-11-11) |
| E5.1 | Prueba con teléfono físico (la ejecuta el usuario) | E5 §4 | pendiente (guía: `docs/_experiments/remote-control/PRUEBA_TELEFONO_FISICO.md`, 2026-11-22) |

### Bloque 1 — ejecución confiable

`E1.3` (ejecuciones y `run/started`/`run/finished` para todos; **hecho**, 2026-11-11) → `E1.4` (main guarda la salida, doble escritura; **hecho**, 2026-11-11) → `E1.5` (el renderer deja de escribir; eventos con secuencia; foto al conectar; **hecho**, 2026-11-11) → `E1.6` (recuperación y cierre; **hecho**, 2026-11-11). `E1.7` (investigación de `safeStorage`/`Local State`; **hecho**, 2026-11-11) → `E1.8` (guardia del primer cifrado y detección sin destrucción de claves ilegibles; **hecho**, 2026-11-11). **Bloque 1 completo.**

### Bloque 2 — tareas con evidencia

`E2.1` (tablas, tipos y estado de evidencia; **hecho**, 2026-11-11) → `E2.2` (ejecuciones unidas a su tarea, registro ampliado, evidencia derivada al terminar cada ejecución, retención de 30 días; **hecho**, 2026-11-11) → `E2.3` (consumo con procedencia de los 5 runtimes, con salidas reales; comparte trabajo con `E4.1`; **hecho**, 2026-11-11) → `E2.4` (decisiones humanas con tipo y origen, plan aprobado como nota; **hecho**, 2026-11-11) → `E2.5` (foto del workspace antes y después: los cambios de los CLI y de Codex entran en la evidencia; **hecho**, 2026-11-11) → `E2.6` (Amatista corre las comprobaciones: comando, diagnósticos, manual; **hecho**, 2026-11-11) → `E2.7` (interfaz mínima: la tarjeta de la tarea para auditarla sin leer el chat, comprobaciones y Aceptar; **hecho**, verificado en la app real con storage aislado, 2026-11-11). **Bloque 2 completo.**

### Bloque 3 — paralelismo aislado

`E3.0` (resto de correcciones previas: H3, H5, H6, H8; **hecho**, 2026-11-11) → **decisión F2** (decisiones 5 a 7, **tomadas** el 2026-11-23, con las de E3 §6.4 y §6.5) → `E3.1` (sub-tareas de `parallel_ask` en chats hijos, en segundo plano; **hecho en la rama `experiment/amatista-cubic`**, 2026-11-23) → `E3.2` (el plan guardado en main y aprobado entero, con el modelo de cada nodo elegido en el diálogo, atado a su hash también por el pipe de los CLI, y la ejecución con dependencias; **hecho en la misma rama**, 2026-11-23) → `E3.3` (lo que queda: estados por nodo, tiempo máximo por nodo, grafo de 4) → `E3.4` → `E3.5`.

### Bloque 4 — eficiencia medible

`E4.1` y `E4.2` pueden empezar después de `E2.2`. `E4.2` (errores y límites clasificados, `RunError`; **hecho**, 2026-11-11); `E4.1` completo: el consumo de `explore` y de la compactación (**hecho**, 2026-11-11). `E4.3` (costo por una tabla de precios versionada, solo conexiones por API key; **hecho**, 2026-11-11; la tabla está vacía hasta que el usuario confirme los precios). Sigue `E4.4`, que necesita la decisión 9. `E4.3` → `E4.4` → `E4.5`. `E4.6` (experimento) al final; la estrategia en paralelo necesita el bloque 3.

### Bloque 5 — control remoto y procedimientos

Después de los bloques 1 y 2 y de `E5.1`: `E5.2` → `E5.3` → `E5.4` → `E5.5` → `E5.6`. **`E5.2` hecho en la rama `experiment/amatista-cubic`** (2026-11-22; lo necesitan X2 y VZ4 del espacio cúbico, por decisión del usuario), antes de `E5.1`: la prueba con el teléfono físico la hace el usuario con la guía nueva, que ya incluye lo de `E5.2`. **`E5.3` también hecho en esa rama** (2026-11-23): mandar mensajes desde el teléfono, idempotente por `clientRequestId`; la guía suma su Parte C. **`E5.4` también** (2026-11-23): revisar desde el teléfono los cambios, las comprobaciones y los resultados de una tarea, sin rutas locales ni secretos, y aceptarla sobre la versión revisada; la guía suma su Parte D. **`E5.5` también** (2026-11-23), con las decisiones 10 y 11 tomadas: el teléfono aprueba solo las aprobaciones blandas de una lista blanca y rechaza cualquiera; nunca activa la confianza de sesión. La guía suma su Parte E. **`E5.6` también** (2026-11-23), con las decisiones 3 y 5 del contrato E5 tomadas por el usuario: procedimientos de Windows verificables ("completado" lo decide la comprobación de después; un cambio de ventana entre la aprobación y la acción provoca una nueva resolución) y su inicio desde el teléfono; la corrida de uno remoto que solo edita archivos se aprueba desde el teléfono, y la clave de las recetas va cifrada con `safeStorage`. La guía suma su Parte F. **`E5.7`, el pánico remoto** (decisión 12, 2026-11-23): el teléfono detiene todo turno en curso y desarma el control de escritorio y el navegador. La guía suma su Parte G. **Bloque 5 completo**, salvo `E5.1` (el usuario, con la guía).

## 4. Decisiones abiertas del usuario (consolidadas)

| # | Decisión | Contrato | Recomendación |
|---|---|---|---|
| 1 | Diálogo al cerrar con turnos trabajando | E1 §6.1 | Sí — **decidido: sí** (2026-11-11) |
| 2 | Frecuencia de guardado del texto en streaming | E1 §6.2 | Como mucho cada 2 s y al terminar cada ítem |
| 3 | Cómo nace una tarea | E2 §7.1 | El humano la crea; el modelo puede proponerla — **decidido: así** (2026-11-11) |
| 4 | Registrar ejecuciones de turnos sin tarea | E2 §7.2 | Sí — **decidido: sí**, con retención de 30 días + purga manual para sus eventos (E2 §7.3) (2026-11-11) |
| 5 | F2: aprobaciones, entrega de resultados y tope de sub-tareas | E3 §6.1 | Aprobaciones en el chat de origen, entrega por persistencia, tope propio de 4 — **decidido: así** (2026-11-23, hecho como `E3.1`) |
| 6 | Cambios sin commitear al crear worktrees | E3 §6.2 | Exigir árbol limpio por defecto — **decidido: así** (2026-11-23) |
| 7 | Sandbox de implementadores CLI en worktrees | E3 §6.3 | Forzar `workspace-write` — **decidido: así** (2026-11-23; `E3.1` ya lo aplica a toda sub-tarea) |
| 8 | Tareas del experimento | E4 §5.1 | 5 tareas reales en copias temporales |
| 9 | Política al alcanzar un presupuesto | E4 §5.2 | Pausar |
| 10 | `run_command` desde el teléfono | E5 §5.1 | Tratarlo como aprobación dura — **decidido: así** (2026-11-23) |
| 11 | Rechazar aprobaciones duras desde el teléfono | E5 §5.2 | Permitido — **decidido: permitido** (2026-11-23) |
| 12 | Pánico remoto | E5 §5.4 | Sí — **decidido: sí** (2026-11-23, hecho como `E5.7`) |
| 13 | Aprobar la corrida de una receta desde el teléfono | E5 §5.3 | No en el primer paso — **decidido (2026-11-23): solo la de un procedimiento remoto que edita archivos** |
| 14 | Clave de las recetas con `safeStorage` | E5 §5.5 | Sí — **decidido: sí** (2026-11-23) |

## 5. Primer paso recomendado

Bloque 0, empezando por `E1.1` (`send_to_window`) y `E5.0` (validación de `trust` en main): son chicos, cada uno tiene una prueba en rojo clara y no dependen de ninguna decisión abierta. **Hechos el 2026-11-11.** `E1.2` y `E3.0a` también hechos. Del bloque 0 solo queda `E5.1` (prueba con teléfono físico, la hace el usuario). `E1.3` a `E1.6` hechos; la decisión 1 de §4 la tomó el usuario (sí al diálogo). `E1.7` hecho: la decisión con evidencia está en el contrato E1 §3.8. `E1.8` (la mitigación que propuso E1.7) también hecho: el bloque 1 está completo. Las decisiones 3 y 4 (y la retención, E2 §7.3) las tomó el usuario: el bloque 2 puede empezar por `E2.1`. **El bloque 2 está completo** (`E2.1` a `E2.7`). Sin decisiones pendientes se puede seguir con `E3.0` o con `E4.1`/`E4.2`; el resto del bloque 3 espera la decisión F2 (5 a 7) y el bloque 5 espera `E5.1`. `E3.0` hecho (2026-11-11): sin decisiones pendientes queda `E4.1`/`E4.2`. La decisión F2 (5 a 7) la tomó el usuario el 2026-11-23 y `E3.1` y `E3.2` están hechos en la rama `experiment/amatista-cubic`: sigue `E3.3`.
