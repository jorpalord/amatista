# Espacio cúbico — Diseño v2: los paneles son las caras, pensado para VR y lentes

Fecha: 2026-11-11. Estado: diseño decidido, sin implementar. Reemplaza el reparto de caras de [SPEC.md](SPEC.md); el resto de SPEC.md y de [CONTRACT.md](CONTRACT.md) sigue vigente salvo donde este documento lo cambia.

Origen: la variante de la rama `codex/amatista-cubic-interface` (un worktree aparte, base `6a06a35`). Se trajo a una rama propia, `experiment/amatista-cubic`, creada desde `master` (`d3b49c7`, con E1 a E4.3), porque la integración se hace sobre el código actual, no sobre la base vieja. El worktree y su rama se quitaron (no tenían commits propios).

## 1. Decisiones (el usuario delegó el reparto: "como mejor se disponga"; objetivo a futuro: manejarlo con VR o lentes inteligentes)

| # | Decisión | Por qué |
|---|---|---|
| D1 | **Las 4 caras laterales son los paneles abiertos** (1 a 4, `MAX_PANELS = 4`); una cara lateral sin panel muestra "+ abrir chat" | Idea del usuario: las caras son los paneles, sea uno (un modelo) o varios. El tope actual de paneles coincide con el anillo lateral del cubo |
| D2 | **Arriba: tareas y evidencia del chat de frente** (E2: tarea activa, ejecuciones, comprobaciones, Aceptar; y la lista de `todo_write`). **Abajo: memoria y sistema del chat de frente** (resumen y decisiones de la compactación, conexión y permisos) | Son vistas derivadas: al girar el anillo, arriba y abajo siguen al chat que queda de frente |
| D3 | **Visible = la cara de frente alineada, o la enfocada.** Las laterales que se ven en perspectiva no cuentan | Es lo que usan el desarme del control de escritorio (Familia A), la vista nativa del navegador y el aviso de "chat a la vista". Un panel en otra cara sigue trabajando en segundo plano, como hoy |
| D4 | **La grilla clásica se conserva**: un interruptor grilla / cubo, guardado como preferencia | Salida segura si el 3D no rinde o no conviene; criterio C6 del contrato |
| D5 | **Se escribe solo en la cara de frente alineada.** Un click en otra cara la trae al frente (o al enfoque) | En un plano inclinado el texto, la selección y el cursor quedan deformados |
| D6 | **Al soltar el arrastre, el cubo se alinea a la cara más cercana** | La cara de frente queda plana: se puede usar normalmente y su rectángulo en pantalla es real (ver §3, vista nativa) |
| D7 | **"Desarrollo" (editor, diff, terminal) queda fuera del primer alcance** | No hay interfaz para eso en el producto hoy (Monaco está configurado pero ningún componente lo usa). Es un incremento propio, más adelante |

Lo esencial de C2 sigue: **la cara no es la identidad del chat**. Qué chat tiene cada panel vive donde vive hoy (`openPanels` en `App.tsx`); el cubo solo decide dónde se dibuja cada panel.

## 2. Reparto de caras

```
              ┌────────────┐
              │   ARRIBA   │  tareas + evidencia del chat de frente
┌──────────┬──┴────────────┴──┬──────────┐
│ panel 4  │    panel 1      │ panel 2  │  anillo lateral: los paneles (1 a 4)
│          │ (de frente)     │          │  girar horizontal = pasar de panel
└──────────┴──┬────────────┬──┴──────────┘
              │   ABAJO    │  memoria + sistema del chat de frente
              └────────────┘          panel 3: atrás
```

- Un panel: de frente ese chat; las otras 3 laterales, "+ abrir chat".
- Varios paneles: uno por cara lateral, en el orden de `openPanels`.
- Las vistas de arriba y abajo nunca muestran un chat distinto del de frente.

## 3. Lo que hay que respetar del código actual

- **Una instancia de `ChatPanel` por panel, como hoy.** La grilla ya monta un `ChatPanel` por panel (`openPanels.map`, `key = panelId`); el cubo usa esas mismas instancias. No se monta otra copia para la vista previa ni para el enfoque: el enfoque presenta la misma instancia, ampliada.
- **Cambiar de vista no remonta.** Si el elemento que envuelve a los paneles cambia de tipo, React los vuelve a montar y cada panel se desconecta y se reconecta. Las dos vistas comparten la misma estructura (un contenedor y una ranura por panel) y cambian solo clases y estilos.
- **Vista nativa del navegador (`WebContentsView`).** Su lugar sale de `getBoundingClientRect()` del contenedor; bajo una rotación 3D eso es el rectángulo proyectado, no la cara. Solo se muestra en la cara de frente alineada (D6) o en el enfoque; en cualquier otra posición se oculta y la cara muestra un estado explícito ("navegador abierto: traé esta cara al frente").
- **Visibilidad (D3)**: el estado que hoy marca qué panel muestra qué chat (`visiblePanelId`) no cambia de significado para main; el cubo agrega la regla de qué cara cuenta como mirada, y el control de escritorio se desarma cuando su panel deja de estar de frente.
- **Aprobaciones**: una aprobación de un panel de atrás no puede quedar escondida: el cubo indica en qué cara está y la trae al frente al tocar el aviso. Nunca se aprueba sola.
- **Caras de atrás fuera del teclado**: atributo `inert`, para que Tab no recorra controles que no se ven.
- **Fluidez**: durante el arrastre, las caras no frontales pueden mostrarse como resumen liviano; medir antes de fijar un presupuesto.

## 4. Pensado para VR y lentes inteligentes

### 4.1 Qué se puede llevar y qué no

- **El CSS 3D no es VR.** Es una proyección en una ventana plana. En una escena WebXR no hay DOM: el `ChatPanel` no entra tal cual; el chat se vuelve a dibujar (texto en texturas) o se usan ventanas 2D del propio visor.
- **Lo que sí se lleva** (y por eso se diseña aparte desde el primer incremento):
  1. **El modelo espacial**: qué contenido va en qué cara, cuál está de frente, cuál está enfocada, qué cuenta como visible. Una estructura y funciones puras, sin DOM: `SpatialLayout`.
  2. **Los adaptadores de datos** de cada cara (chat, tareas y evidencia, memoria, sistema), que leen las fuentes que ya existen y no dependen del cubo.
  3. **Las interacciones como intenciones**: girar a la cara siguiente, traer una cara al frente, enfocar, salir, aprobar, cancelar. Hoy las disparan el mouse y el teclado; después, mandos, manos, mirada o voz.

### 4.2 Tres tipos de dispositivo, tres caminos

| Dispositivo | Qué es | Camino |
|---|---|---|
| **Lentes de pantalla** (tipo Xreal, Viture, Rokid) | Un monitor externo por USB-C | Funciona sin desarrollo: Amatista se ve en los lentes. Requisito: legibilidad (el fondo oscuro del cubo ayuda) |
| **Visores autónomos** (tipo Quest, Vision Pro, Android XR) | Tienen su propio navegador con WebXR | **Un cliente remoto**, como el teléfono: se conecta al puente HTTPS de la etapa 5 y dibuja el espacio con WebXR. No corre dentro del renderer de Electron |
| **Lentes con IA y sin pantalla completa** (tipo Ray-Ban Meta) | Voz y, como mucho, un aviso chico | No es un cubo: voz y avisos por el mismo puente remoto (consultar estado, aprobaciones blandas) |

### 4.3 Por qué el visor es un cliente remoto (y no Electron en el visor)

- El puente remoto de la etapa 5 ya resuelve emparejamiento, dispositivos, cifrado y qué se puede hacer desde fuera de la PC (E5: scopes, cancelar con `runId`, enviar mensajes, aprobaciones blandas; **las duras, solo en la PC**). Un visor es otro dispositivo con las mismas reglas: no se abre una segunda puerta con otra seguridad.
- El visor no necesita ejecutar runtimes, herramientas ni el escritorio: los sigue ejecutando la PC.
- Electron y WebXR: que Electron exponga WebXR de forma confiable en Windows **no está verificado**; no se promete hasta probarlo (incremento X1).

## 4b. Manipulación manual (pedido del usuario, 2026-11-11)

El cubo se maneja con las manos, no solo con botones. Todas las formas producen **las mismas intenciones** (§4.1): girar, traer una cara al frente, enfocar, salir.

| Gesto | Escritorio (hoy) | VR / manos (después) |
|---|---|---|
| Girar | Arrastrar el fondo o el borde del cubo (umbral de 7 px: un click no gira) | Agarrar el cubo y girar la muñeca; soltar = se alinea a la cara más cercana (D6) |
| Inercia | Al soltar rápido, el giro sigue un poco y se alinea | Igual; frena al agarrar de nuevo |
| Traer una cara al frente | Click en la cara | Pellizcar (pinch) la cara |
| Enfocar | Doble click o botón "Ampliar" | Traer el cubo hacia uno / tirar de la cara |
| Salir del enfoque | Escape | Empujar la cara de vuelta / gesto de palma |
| Escribir | Teclado en la cara de frente (D5) | Voz (§4c): un teclado flotante en VR es incómodo |

Reglas: un gesto de manipulación nunca envía un mensaje, nunca aprueba nada y nunca cierra un panel; esas acciones tienen sus propios controles explícitos. Respetar `prefers-reduced-motion` (sin inercia). En VR, la API de manos es WebXR Hand Input: queda para X3, con el resto de la interacción XR.

## 4c. Voz: conversar con los agentes (pedido del usuario, 2026-11-11)

Objetivo: mantener una conversación hablada con el chat de frente — hablar en vez de escribir, escuchar la respuesta, interrumpir — en el escritorio primero y en VR y lentes después (ahí la voz es la entrada principal).

**Cómo funciona una conversación hablada:**
- **Entrada (voz a texto):** lo que se dice se transcribe y va como mensaje **al chat de frente**. La transcripción se ve mientras se habla; se puede corregir o descartar antes de enviar.
- **Salida (texto a voz):** la respuesta se lee en voz alta. Los bloques de código, diffs y tablas **no se leen**: se dice "te dejé código en pantalla". Una respuesta larga se lee resumida (el resumen lo marca como resumen).
- **Turnos:** al empezar a hablar mientras Amatista lee, la lectura se corta (interrupción). Decir "detener" o "pará" cancela el turno en curso (el mismo `cancelSessionTurn` del botón Detener).
- **Navegar por voz:** "siguiente panel", "girá a la izquierda", "enfocá", "volvé al cubo", "mostrame las tareas" → las mismas intenciones del cubo.
- **Indicador siempre visible** de micrófono abierto, y el micrófono **apagado por defecto**.

**Reglas de seguridad:**
- **La voz no aprueba nada** en la primera versión: las aprobaciones siguen siendo un click (o un gesto) explícito. Una voz se puede imitar o captar de fondo. Más adelante se puede evaluar aprobar por voz las **blandas** con una frase de confirmación; las **duras, nunca** (mismo criterio que E5: desde fuera de la PC, nunca).
- Cancelar por voz sí está permitido: es la dirección segura.
- El audio no se guarda; se guarda el texto del mensaje, como cualquier mensaje escrito.

**Dónde se procesa la voz (decisión del usuario):**

| Opción | Privacidad | Costo | Nota |
|---|---|---|---|
| Transcripción **local** (Whisper en la PC, p. ej. whisper.cpp) | El audio no sale de la PC | Gratis; usa CPU/GPU | Más trabajo de integración; latencia según el equipo |
| Transcripción **en la nube** (Whisper por API, p. ej. Groq u OpenAI) | El audio sale al proveedor | Por uso | Rápida y simple; necesita API key |
| Lectura en voz alta con las **voces del sistema** (Windows) | Local | Gratis | Calidad según las voces instaladas; funciona sin red |
| Lectura con voces **neurales en la nube** | El texto sale al proveedor | Por uso o gratis según el servicio | Más natural |

**Decidido (usuario, 2026-11-11):** transcripción **local** con Whisper (whisper.cpp) y lectura con **ElevenLabs** opcional; sin key o sin red, las voces de Windows. Ver [VZ1.md](VZ1.md).

Nota técnica: el reconocimiento de voz del navegador (`webkitSpeechRecognition`) depende de un servicio de Google que Electron no trae configurado: no se usa como base. La lectura (`speechSynthesis`) sí funciona con las voces de Windows.

**En VR y lentes:** la voz viaja por el mismo puente remoto (E5). Si el visor o los lentes transcriben en el dispositivo, mandan texto; si no, mandan audio y la PC transcribe. Se decide en X1 con pruebas reales.

## 4d. Q, el asistente personal (pedido del usuario, 2026-11-22)

La mascota Q deja de ser decorativa: es **el anfitrión**, el intermediario entre el usuario y los modelos de Amatista, con
una memoria personal que persiste entre conversaciones. Los paneles son **el taller**. Viene de revisar OpenJarvis
(Stanford): se toman sus ideas (memoria en SQLite con FTS5, conectores, programador, voz), no su pila (Python, Rust,
Ollama, sus propias reglas de herramientas). Encaja con XR y lentes: ahí se le habla a uno, no a cuatro paneles.

Decisiones del usuario (2026-11-22):
1. Q piensa con un modelo elegido en Configuración, entre los que Amatista controla herramienta por herramienta (API o
   Claude Code por suscripción).
2. Recuerdos solo cuando el usuario lo pide o Q los propone y el usuario confirma (la extracción automática queda para
   después).
3. Los paneles del taller nunca ven la memoria: solo lo que Q les pase al delegar.
4. En esta rama.

Reglas: Q nunca aprueba nada por el usuario (las aprobaciones de los paneles le llegan al usuario directo); la memoria
vive en la PC y nunca guarda credenciales; al modelo de Q le llegan solo los recuerdos relevantes, marcados como datos.

## 5. Incrementos

| Id | Qué | Prueba |
|---|---|---|
| K0 | (**hecho**: la variante en `23e90ec`; la nota de estado de SPEC y CONTRACT el 2026-11-22) Traer la variante a la rama `experiment/amatista-cubic`, desde `master` (este documento), y actualizar SPEC/CONTRACT donde D1–D7 los cambian | Revisión del usuario |
| K1 | (**hecho**, 2026-11-11: [K1.md](K1.md)) `SpatialLayout` puro (caras, frente, enfoque, visibilidad, alineación) + interruptor grilla / cubo + escena CSS 3D con los paneles reales en el anillo; arriba y abajo como marcadores | Pruebas puras del modelo; en la app real (storage aislado): cambiar de vista no reconecta ningún panel; un turno real sigue y sus eventos aparecen una sola vez mientras se gira |
| K2 | (**hecho**, 2026-11-11: [K2.md](K2.md)) Visibilidad (D3) conectada a main: control de escritorio, vista nativa del navegador, avisos de aprobación con "traer al frente" | El control de escritorio se desarma al girar; el navegador solo de frente; una aprobación de atrás no se pierde |
| K3 | (**hecho**, 2026-11-11: [K3.md](K3.md)) Arriba: tareas y evidencia (E2.7, `todo_write`); abajo: memoria y sistema (canal de lectura nuevo para el resumen de compactación) | Datos reales del chat de frente; cambian al girar |
| K4 | (**hecho**, 2026-11-11: [K4.md](K4.md)) Accesibilidad (`inert`, foco, Escape, movimiento reducido) y medición de fluidez con 4 paneles | Lista V8 y medición en el equipo del usuario |
| K5 | Desarrollo (editor, diff, terminal) | A definir |
| M1 | (**hecho**, 2026-11-11: [M1.md](M1.md)) Manipulación manual en escritorio: arrastre con inercia, alineación a la cara más cercana, click/doble click, sin envíos ni aprobaciones por gesto (§4b) | En la app real: ningún gesto envía ni aprueba; el cubo siempre termina alineado |
| VZ1 | (**hecho**, 2026-11-11: [VZ1.md](VZ1.md)) Voz en escritorio, pulsar para hablar: dictado al chat de frente con transcripción visible y editable; lectura de la respuesta sin código | Micrófono apagado por defecto; el audio no se guarda; el mensaje enviado es el texto confirmado |
| VZ2 | (**hecho**, 2026-11-22: [VZ2.md](VZ2.md)) Modo conversación: turnos hablados, interrupción de la lectura, "detener" cancela el turno, resumen hablado de respuestas largas | Interrumpir corta la lectura; "detener" cancela con el mismo mecanismo que el botón |
| VZ3 | (**hecho**, 2026-11-22: [VZ3.md](VZ3.md)) Comandos de voz para el cubo (§4c, mismas intenciones) | Ningún comando de voz aprueba nada |
| VZ5 | (**hecho**, 2026-11-24: [VZ5.md](VZ5.md)) «Oye Q»: Q escucha siempre (con Amatista abierta, también minimizada) y se despierta con su nombre; detector local Vosk, apagado por defecto | El audio no sale de la PC; indicador siempre visible; micrófono cerrado con la PC bloqueada y durante una conversación o un dictado; despertar no manda ni aprueba nada |
| VZ4 | (**bloqueado**, 2026-11-22: espera X2, que necesita X1, E5.1 y E5.2; E5.2 hecho, y E5.3 —mandar mensajes— hecho el 2026-11-23) Voz en visores y lentes por el puente remoto (después de X2) | Mismas reglas que E5 |
| Q1 | (**hecho**, 2026-11-22: [Q1.md](Q1.md)) Q, el asistente personal (§4d): chat de Q en la mascota, modelo propio, memoria personal (buscar, recordar y olvidar con confirmación; vista para ver, editar, borrar y exportar) | Q no usa herramientas del taller ni el taller su memoria; cada recuerdo se confirma; nada de la memoria sale salvo los recuerdos relevantes al modelo de Q |
| Q2 | (**hecho**, 2026-11-22: [Q2.md](Q2.md)) Q delega al taller: ve los paneles, delega con aprobación pasando el contexto mínimo y resume el resultado con enlace al panel | Q nunca aprueba por el usuario; cada delegación pide aprobación |
| X1 | Investigación XR: WebXR en Electron; navegadores de visores; lentes como monitor | Informe con pruebas reales, sin promesas |
| X2 | Cliente XR mínimo **de solo lectura** sobre el puente remoto (necesita E5.1 y E5.2) | Ver los paneles y su estado en el visor |
| X3 | Interacción en XR (intenciones de §4.1) con las reglas de E5 (aprobaciones blandas sí, duras no) | Las mismas pruebas de E5.3/E5.5, desde el visor |

## 6. Aceptación (ajuste de C8)

V1–V10 de [CONTRACT.md](CONTRACT.md) siguen, con estos cambios: V1 se compara contra la referencia con paneles reales en el anillo; V2 pasa a "cada panel accesible por el menú inferior, el mapa y las teclas"; V3/V4 se prueban con 1 y con 4 paneles; V5 usa la regla D3; se agrega **V11 · Cambio de vista**: pasar de grilla a cubo y volver no reconecta ningún panel ni pierde borradores.

## 7. Fuera de alcance de este diseño

Implementar XR (solo se deja preparado); editor y diff (K5); más de 4 paneles; giro automático; aprobar por voz (ver §4c).
