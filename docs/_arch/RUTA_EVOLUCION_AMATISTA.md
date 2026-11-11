# Ruta de evolución de Amatista

Fecha: 2026-11-10  
Base de referencia: Amatista 0.16.0, commit `6a06a35`  
Estado: propuesta de producto y arquitectura; no constituye un registro de implementación ni de validación.

## Objetivo

Convertir Amatista en un entorno donde una persona pueda dirigir varios modelos, conservar la continuidad del trabajo, comprobar sus resultados y controlar contexto, consumo y ejecución desde Windows o el teléfono.

La ventaja que se busca demostrar es **menor costo y tiempo por tarea aceptada, manteniendo la calidad, la trazabilidad y el control humano**. La superioridad competitiva es una hipótesis que debe medirse sobre tareas equivalentes; esta ruta no afirma que ya exista.

Las tres prioridades forman parte del mismo objetivo:

1. Calidad y eficiencia económica con resultados verificables.
2. Trabajo paralelo entre modelos, con aislamiento y revisión.
3. Asistente personal con operación de Windows y acceso remoto.

## Principios que se conservan

- El humano sigue siendo arquitecto y orquestador por decisión de diseño.
- `Modelo != Proveedor != Credencial != Runtime != Workspace`.
- La continuidad y las herramientas pertenecen al entorno.
- Cada runtime conserva sus capacidades propias. Las diferencias entre herramientas API, CLI y PWA se documentan; no se exige una homogeneidad artificial.
- Los roles no se asignan permanentemente por marca de modelo ni por el reparto personal del usuario.
- Las aprobaciones, cancelación, confinamiento y recuperación existentes deben preservarse al ampliar capacidades.
- Las limitaciones experimentales y los datos desconocidos se muestran explícitamente.
- Un resultado declarado por un modelo se distingue de una comprobación ejecutada y de la aceptación humana.

## Referencias de partida

Leer los contratos y pendientes vigentes antes de implementar cada etapa. Los documentos históricos pueden contener descripciones superadas.

- [Origen y propósito](../../ORIGEN.md).
- [Arquitectura original](../ARCHITECTURE_V02.md).
- [Contratos y verificaciones](CONTRACT.md).
- [Historia de cambios](HISTORY.md).
- [Pendientes de la aplicación](PENDING.md).
- [Contrato de acceso remoto](../_experiments/remote-control/CONTRACT.md).
- [Pendientes de acceso remoto](../_experiments/remote-control/PENDING.md).

La base ya incluye sesiones independientes de los paneles, herramientas multimodales, recetas compuestas, runtimes heterogéneos, control de Windows y un cliente Android de lectura. Esta ruta amplía esa base; no propone reconstruirla desde cero.

## Secuencia y dependencias

| Etapa | Entrega principal | Dependencia | Condición para avanzar |
|---|---|---|---|
| 1. Ejecución confiable | Persistencia desde el motor, identidad correcta y recuperación | Base actual | Los cambios de interfaz no mezclan ni pierden resultados confirmados |
| 2. Tareas con evidencia | Objetivo, criterios, ejecuciones y comprobaciones trazables | Etapa 1 | Una tarea se puede auditar sin reconstruir toda la conversación |
| 3. Paralelismo aislado | Dependencias, espacios separados y revisión de integración | Etapas 1 y 2 | Varios modelos producen cambios integrables sin pisarse |
| 4. Eficiencia medible | Contexto selectivo, presupuestos y comparación de estrategias | Registro de la etapa 2; comparación paralela tras etapa 3 | Las decisiones económicas se apoyan en mediciones comparables |
| 5. Asistente operativo y remoto | Procedimientos verificables de Windows y control desde Android | Etapas 1 y 2; validación física del acceso remoto | PC y teléfono operan la misma tarea con permisos trazables |

La medición debe comenzar en la etapa 2. Las pruebas físicas del acceso remoto pueden avanzar en paralelo, sin anticipar el control remoto de acciones.

## Etapa 1 — Ejecución confiable

### Cambios propuestos

- Investigar y corregir el uso de identidad de panel físico en el camino de autoapertura de `send_to_window`, documentado en `PENDING.md`. Las sesiones se resuelven por `chatId`.
- Hacer que el motor sea responsable de persistir mensajes, eventos relevantes y resultados. La interfaz de escritorio y Android consumen esa misma fuente de verdad.
- Diseñar identificadores de ejecución y eventos que permitan deduplicar escritura y reproducción de eventos al reconectar.
- Separar recuperación del estado de repetición de acciones. Una acción cuyo resultado se desconoce no debe repetirse automáticamente.
- Conservar límites de concurrencia, apagado del control de escritorio al perder visibilidad y comportamiento de aprobaciones pendientes, salvo un cambio de contrato explícito.
- Investigar el pendiente de `safeStorage`/`Local State` en perfiles nuevos antes de ampliar el acceso remoto.

### Criterios de aceptación

- Cambiar de chat o panel no cambia el destinatario de una respuesta ni el historial al que se persiste.
- La autoapertura de un destino despacha a la sesión correcta y rechaza destinos ocupados o incompatibles.
- Reconectar una vista no duplica mensajes ni resultados.
- Tras un cierre inesperado se recupera lo persistido y se identifica el trabajo interrumpido, sin anunciarlo como completado.
- Una acción externa interrumpida queda marcada como pendiente de conciliación si no se conoce su resultado.
- La suite de regresión pertinente pasa usando almacenamiento aislado.

## Etapa 2 — Tareas con evidencia

### Contrato mínimo de una tarea

`Objetivo -> restricciones -> recursos autorizados -> criterios de aceptación -> presupuesto -> evidencia requerida`.

Separar las entidades siguientes:

| Entidad | Responsabilidad |
|---|---|
| Chat | Conversación persistente |
| Sesión | Conexión con un runtime |
| Tarea | Objetivo que puede atravesar varias sesiones |
| Ejecución | Intento concreto de realizar una tarea |
| Comprobación | Procedimiento ejecutado y resultado observado |
| Panel o teléfono | Vista y control del trabajo |

Registrar por ejecución identidad del motor, tiempos, recursos afectados, cambios, comprobaciones, consumo disponible, errores y decisiones humanas. Los registros no deben almacenar secretos ni copiar contenido sensible sin necesidad.

### Estados visibles del resultado

| Estado | Significado |
|---|---|
| Propuesto | Existe una solución planteada |
| Implementado | Existen cambios o acciones concretos |
| Pendiente de comprobar | Falta una comprobación o un acceso necesario |
| Comprobado | Se ejecutaron las verificaciones definidas y quedó evidencia |
| Aceptado | El humano aceptó el resultado |

Estos estados describen evidencia y aceptación. El ciclo operativo —en cola, ejecutando, esperando aprobación, fallido, cancelado o interrumpido— debe modelarse aparte para evitar confundir «terminó de correr» con «cumplió el objetivo».

### Criterios de aceptación

- El estado «comprobado» referencia procedimientos y resultados; no depende solo del texto final del modelo.
- Las verificaciones fallidas, omitidas o inconclusas siguen visibles.
- Un revisor automático aporta hallazgos; no concede la aceptación humana.
- La evidencia permite reconstruir qué se pidió, qué cambió y qué falta.

## Etapa 3 — Paralelismo aislado e integración

### Cambios propuestos

- Representar el plan aprobado como una red de subtareas con dependencias explícitas y detección de ciclos.
- Usar worktrees o checkouts separados para implementadores que trabajen sobre un mismo repositorio Git.
- Permitir compartir una base de lectura para tareas analíticas. Para escrituras compartidas, exigir aislamiento o exclusión explícita.
- Conservar las guardas de identidad aprobada, ocupación, confinamiento y escrituras obsoletas.
- Integrar cambios mediante diferencias revisables y pruebas sobre el resultado combinado.
- Propagar cancelación y distinguir fallos, subtareas bloqueadas y resultados parciales.
- Diseñar aparte la orquestación hacia sesiones no visibles. Corregir la autoapertura de la etapa 1 no implica habilitarla automáticamente.

### Criterios de aceptación

- Dos implementadores no modifican accidentalmente el mismo checkout.
- Una subtarea no arranca antes de satisfacer sus dependencias.
- Cambiar proveedor, modelo o workspace durante la aprobación no redirige trabajo silenciosamente.
- Los conflictos de integración se presentan como conflictos, sin descartar cambios para aparentar éxito.
- Cancelar el origen no deja subtareas o procesos sin control.
- La integración conserva atribución de cambios y pasa las comprobaciones acordadas.

## Etapa 4 — Eficiencia económica y contexto selectivo

### Cambios propuestos

- Registrar tiempo total, espera del proveedor, tokens y costo reportados, reintentos, errores e intervenciones humanas.
- Diferenciar costo observado, estimación y dato desconocido. Una suscripción o PWA sin medición no se etiqueta como costo cero.
- Proponer presupuestos de tiempo, consumo y concurrencia con reglas explícitas al alcanzarlos. Ampliar un presupuesto requiere una decisión humana.
- Preparar contexto por subtarea: objetivo, restricciones, símbolos LSP relevantes, fragmentos necesarios, decisiones vigentes y diferencias desde la revisión anterior.
- Mantener acceso a las fuentes completas y registrar qué información se incluyó u omitió.
- Informar al humano sobre capacidades y resultados históricos; no cambiar automáticamente responsables o proveedores sin una política elegida por él.

### Experimento inicial

Elegir cinco tareas representativas del trabajo real y comparar:

1. Un modelo trabajando individualmente.
2. Implementación con revisión independiente.
3. Subtareas en paralelo con integración.

Usar los mismos criterios de aceptación y puntos de partida comparables. Conservar diferencias de modelo, configuración y asistencia humana. Las muestras pequeñas orientan decisiones; no prueban superioridad general.

### Criterios de aceptación

- Se puede comparar costo y tiempo hasta una tarea aceptada, incluyendo correcciones y coordinación.
- El consumo desconocido permanece identificado como desconocido.
- Una reducción de contexto no se declara mejora si deteriora la calidad o eleva reintentos.
- Los límites detienen o pausan trabajo según la política aprobada; no se exceden silenciosamente.

## Etapa 5 — Asistente operativo de Windows y control remoto

### Orden de ampliación

1. Validar el cliente actual en teléfono físico: QR, Keystore, firewall, cortes y reconexión.
2. Consultar y cancelar tareas desde Android.
3. Enviar instrucciones y responder consultas del agente.
4. Revisar cambios, comprobaciones y resultados.
5. Resolver aprobaciones compatibles con el contrato de permisos.
6. Iniciar procedimientos de Windows previamente definidos.

Reutilizar UI Automation, DOM y recetas existentes. Cada procedimiento declara precondiciones, alcance, acciones y comprobación posterior. Usar coordenadas como respaldo explícito cuando no exista una identificación semántica viable.

El teléfono controla la misma tarea que la PC. Registrar el dispositivo que autoriza cada acción, permitir revocación y diseñar vencimiento de autorizaciones. Las acciones que requieran presencia local no deben habilitarse remotamente por herencia accidental de permisos.

### Criterios de aceptación

- Una reconexión del teléfono no repite comandos ni aprobaciones.
- Revocar un dispositivo impide nuevas acciones desde él.
- Cancelar desde Android utiliza la cancelación real del motor.
- Los cambios de ventana, foco o identidad del objetivo se detectan o provocan una nueva resolución del control.
- Un procedimiento se declara completado por su comprobación posterior, no solo por haber enviado clicks o teclas.
- La interfaz remota distingue datos persistidos, actividad en vuelo y estados interrumpidos.

## Anatomía técnica propuesta

Estas decisiones orientan el diseño; no describen código nuevo ya implementado.

- **Patrones:** máquina de estados para la ejecución, registro durable de eventos relevantes, adaptadores por runtime y separación entre motor y vistas. No se exige una migración completa a event sourcing.
- **Tipos:** identificadores de chat, sesión, tarea y ejecución diferenciados; estados mediante uniones discriminadas; costos y consumos opcionales con procedencia; fechas serializadas de forma consistente.
- **Bucles:** recorrido de dependencias para encontrar subtareas elegibles; ejecución asíncrona con concurrencia acotada; secuencia ordenada cuando hay dependencia de efectos. Evitar sondeo continuo si existen eventos.
- **Control:** condiciones de elegibilidad antes del despacho, rechazo de identidades obsoletas y bloques `try/finally` para liberar recursos y permisos temporales.
- **Funciones a diseñar:** creación de tarea a partir de su contrato; inicio de ejecución con identidad y presupuesto; registro de evidencia; consulta de estado; cancelación por identificador de ejecución. Las firmas concretas se definen tras inspeccionar los contratos vigentes.

## Disciplina de implementación

Para cada incremento: **hallazgo o necesidad -> contrato -> cambio acotado -> prueba específica -> no regresión -> nueva auditoría**.

Primer incremento recomendado: identidad chat/panel, diseño de persistencia desde el motor y pruebas de recuperación. Después: tareas con evidencia, paralelismo aislado y ampliaciones económicas y remotas.

No asignar fechas ni versiones de lanzamiento hasta dimensionar cada incremento. Documentar cambios implementados en `HISTORY.md` y `CONTRACT.md`, y actualizar pendientes con evidencia. La existencia de esta ruta no cierra ninguno de ellos.

## Referencias competitivas consultadas

Documentación consultada el 2026-11-10; las capacidades de terceros pueden cambiar.

- [Codex: worktrees](https://learn.chatgpt.com/docs/environments/git-worktrees).
- [Cursor: agentes y coordinación mediante Projects](https://cursor.com/docs/agent/overview).
- [Claude Code: workflows dinámicos](https://code.claude.com/docs/en/workflows).

La diferenciación propuesta reside en la integración de continuidad, motores heterogéneos, evidencia, eficiencia y operación local bajo dirección humana. Debe demostrarse con resultados reproducibles.
