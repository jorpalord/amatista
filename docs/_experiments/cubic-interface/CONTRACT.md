# Contrato propuesto — Interfaz cúbica

Fecha: 2026-11-11. Estado (2026-11-24): **implementado por incrementos, K1 a VZ5**, en la rama `experiment/amatista-cubic`, sin integrar en `master`. El contrato de lo implementado (tipos, canales, invariantes) está en [`docs/_arch/CONTRACT.md`](../../_arch/CONTRACT.md) → "Espacio cúbico (rama experiment/amatista-cubic)". El diseño vigente es [DISENO_V2_PANELES_Y_XR.md](DISENO_V2_PANELES_Y_XR.md): cambia el reparto de caras (D1–D7) y la aceptación (§6). C0–C9 quedan como el contrato de diseño original; qué cumplió cada etapa está en "Estado de implementación", al final.

## C0 — Alcance y evidencia

Se entrega documentación, referencia raster y mockup HTML/CSS/JS. No se altera el shell de Amatista. Este contrato no cierra pendientes del runtime ni demuestra funcionamiento con proveedores.

El worktree parte de `6a06a35`. La rama principal tenía cambios sin commit al iniciar; se dejaron intactos. Antes de integrar debe revisarse su estado actualizado.

## C1 — Fidelidad visual

La imagen [amatista-cubic-reference.png](assets/amatista-cubic-reference.png) es la referencia normativa de dirección visual. [SPEC.md](SPEC.md) fija geometría, caras, paleta, jerarquía y comportamiento.

Se deben conservar: cubo de seis caras; inicio con frente 01, derecha 02 y techo 03; fondo carbón con retícula; aristas violeta; selección ámbar; dock inferior; mapa de seis caras y modo de enfoque frontal.

No se acepta sustituir el cubo por una ilustración plana, esfera, carrusel de tarjetas independientes o dashboard convencional. Tampoco usar la PNG como fondo y superponer controles invisibles para aparentar una implementación.

El objetivo es fidelidad a la referencia. No se declara igualdad píxel a píxel: el navegador tiene geometría, fuentes, dimensiones y estados reales que la imagen generada no define con precisión. Las diferencias deben documentarse y revisarse visualmente.

## C2 — Identidad y propiedad del estado

- Cara es una identidad de presentación, nunca identidad de chat, sesión, ejecución, modelo o workspace.
- Girar, seleccionar, enfocar o restablecer la cámara no conecta, desconecta, cancela ni duplica agentes.
- No crear una conexión por cara ni mantener una copia de mensajes distinta para cada perspectiva.
- El borrador pertenece al chat, no a la rotación.
- La cara enfocada y su representación espacial consultan el mismo estado.
- El cambio entre layout clásico y cúbico conserva la continuidad existente.

Tipos sugeridos para el adaptador, sujetos a inspección del producto vigente:

```ts
type CubeFaceId = 'conversations' | 'development' | 'tasks' | 'evidence' | 'memory' | 'system'
type CubeViewMode = 'overview' | 'focused'
interface CubicViewState {
  activeFace: CubeFaceId
  mode: CubeViewMode
  rotation: { x: number; y: number }
}
```

Este estado contiene solo presentación. No persistir credenciales ni resultados de herramientas en él.

## C3 — Visibilidad, aprobaciones y control del escritorio

- Conservar los gates, aprobaciones y cancelación de las herramientas existentes.
- El cubo no concede permisos ni convierte una cara visible en autorización.
- Definir explícitamente qué significa «panel visible» al integrar la perspectiva. No ocultar una sesión mediante CSS sin actualizar el contrato de visibilidad que usa Familia A.
- Antes de conectar control de escritorio a una cara, verificar que la pérdida de visibilidad efectiva desarma el control como exige el producto vigente.
- Las aprobaciones no pueden quedar ocultas en una cara posterior; deben conducir al usuario al contexto correcto sin aprobarse automáticamente.
- El cierre de la vista cúbica y el cierre de la sesión son acciones distintas.

## C4 — Navegador nativo y superficies externas

`WebContentsView` es una superficie nativa de Electron; una transformación CSS del renderer no garantiza que rote, recorte o escale esa vista.

La integración debe investigar y comprobarlo. Una opción candidata es mostrar la vista nativa solo en enfoque y representar un estado explícito de previsualización en la cara espacial. No convertir una captura estática en un navegador aparentemente interactivo.

No prometer rotación funcional de terminales, editores o navegadores hasta probar el componente real y su mecanismo de composición.

## C5 — Eventos e interacción

- Un arrastre no envía mensajes, selecciona texto ni dispara botones al soltar.
- Escribir, usar selectores y desplazar una conversación no gira el cubo.
- Los atajos numéricos no actúan dentro del composer ni durante un diálogo modal.
- El foco ampliado mantiene el teclado dentro del diálogo; Escape cierra y devuelve el foco.
- La selección por dock, mapa y teclado coincide.
- Las caras visualmente inaccesibles no deben ser el único camino hacia una función.
- El producto debe resolver el recorrido de tabulación de las caras posteriores; el mockup no certifica accesibilidad completa.

## C6 — Rendimiento y preferencias

- Animar transformaciones sin un bucle de sondeo continuo.
- No reconstruir conexiones, lectores de eventos ni componentes costosos en cada movimiento del puntero.
- Respetar reducción de movimiento y ofrecer acceso directo al modo frontal.
- Medir fluidez, consumo y legibilidad en hardware objetivo antes de fijar un presupuesto de rendimiento definitivo.
- Conservar una salida al layout clásico si la composición 3D no está disponible.

## C7 — Integración por adaptadores

El shell espacial decide qué vista mostrar. Los adaptadores obtienen datos y acciones de los módulos existentes. No alterar contratos de runtime para acomodar una animación.

Componentes candidatos: `CubicWorkspace`, `CubeScene`, `CubeFace`, `FaceDock`, `CubeNet`, `FocusedFace` y un adaptador de visibilidad. Sus nombres son propuesta, no archivos ya implementados.

## C8 — Aceptación futura

| Caso | Evidencia requerida |
|---|---|
| V1 · Inicio | Captura comparable a 1672×941: tres caras correctas, dock completo y guía legible |
| V2 · Seis caras | Cada destino accesible por dock, mapa y teclas sin quedar invertido en enfoque |
| V3 · Estado | Chat/borrador conservados tras giro, cambio de cara y retorno desde foco |
| V4 · Runtime | Un turno real continúa y sus eventos aparecen una sola vez mientras cambia la vista |
| V5 · Permisos | Control de escritorio se desarma al perder visibilidad según contrato vigente |
| V6 · Entradas | Ningún arrastre acciona enviar; escribir/seleccionar no gira |
| V7 · Nativo | Navegador real y layout de Electron comprobados, sin click-through ni coordenadas engañosas |
| V8 · Accesibilidad | Foco, Escape, teclado, caras posteriores y reducción de movimiento comprobados |
| V9 · Recuperación | Restaurar vista y volver al layout clásico no modifica la sesión |
| V10 · Ventanas | Capturas de escritorio, ventana intermedia y móvil sin overflow horizontal |
| V11 · Cambio de vista | Pasar de grilla a cubo y volver no reconecta ningún panel ni pierde borradores (agregado por DISENO_V2 §6) |

Las pruebas del prototipo figuran en [VERIFICATION.md](VERIFICATION.md). No sustituyen V4, V5 ni V7 en la aplicación real.

Ajuste del diseño v2 ([DISENO_V2_PANELES_Y_XR.md](DISENO_V2_PANELES_Y_XR.md) §6): V1 se compara contra la referencia con paneles reales en el anillo; V2 pasa a "cada panel accesible por el menú inferior, el mapa y las teclas"; V3 y V4 se prueban con 1 y con 4 paneles; V5 usa la regla D3 (visible = la cara de frente alineada, o la enfocada).

## C9 — Entrega y revisión

No modificar la captura original. Guardar futuras variantes con nombres versionados. Mantener capturas del mockup para comparar antes y después. Documentar diferencias respecto de la referencia sin declarar pruebas no ejecutadas.

La integración de producto requiere revisar esta propuesta con el usuario y verificar compatibilidad con la rama principal actualizada. Este requisito corresponde al alcance visual solicitado; no es una aprobación de despliegue o publicación.

## C10 — Datos de arriba y abajo

- Arriba (tareas y evidencia) y abajo (memoria y sistema) muestran siempre el chat del panel sobre el que se inclinó el cubo. Al girar el anillo, cambian; una respuesta que llega tarde no pinta los datos de otro chat.
- Los datos salen de un adaptador de lectura que no depende del cubo: el mismo sirve para el teléfono o un visor.
- El adaptador nunca devuelve secretos (ni la API key ni el endpoint), y mirar un chat no le crea una sesión.
- Arriba se usan las mismas acciones y confirmaciones que la ventana de la tarea. El cubo no agrega otro camino para aceptar.
- Lo que no existe se dice (sin compactación, sin lista): no se inventa nada.

Implementado en K3 ([K3.md](K3.md)).

## C11 — Manipulación manual

- El mouse, el teclado y, después, las manos producen las mismas intenciones: girar, traer una cara al frente, enfocar y salir.
- Un gesto nunca envía un mensaje, nunca aprueba nada y nunca cierra un panel: esas acciones tienen sus propios controles. Un click que llega justo después de traer una cara no alcanza su contenido.
- El contenido de un panel nunca empieza un giro.
- El cubo siempre termina alineado a la cara más cercana (D6).
- Con movimiento reducido, sin inercia ni animación.

Implementado en M1 ([M1.md](M1.md)). Diseño: §4b.

## C12 — Voz

- El micrófono está apagado por defecto, se abre solo mientras se dicta o mientras dura el modo conversación, y tiene un indicador siempre visible. Un solo uso del micrófono a la vez en la ventana.
- Lo dictado (VZ1) va al composer del chat de frente, visible y editable. Nunca se envía solo: se manda el texto que el usuario confirma.
- En el modo conversación (VZ2), lo dicho entra igual al composer y se manda a los 2 s con el mismo envío que Enviar, **solo** con el composer vacío, sin adjuntos y sin una aprobación pendiente. Esc, "Frenar", escribir o decir "cancelar" lo frenan; mientras se vuelve a hablar, la cuenta espera.
- Un comando de voz es la frase entera y nunca se escribe ni se manda.
- Mientras Amatista lee, hablar corta la lectura. Lo que se escucha mientras lee y repite lo leído (su eco) no se usa.
- Una respuesta larga se lee resumida. Al modelo barato le llega solo la prosa; sin él, se lee un extracto local, sin elegir otra conexión.
- Por voz se navega con las mismas intenciones que los botones (VZ3): girar, traer un panel, arriba, abajo, vista general, ampliar y volver; y pasar la conversación a Q y de vuelta al taller. Ningún comando envía, aprueba ni cierra un panel.
- La conversación es de la ventana (un solo micrófono) y le habla al chat de frente; navegar no la corta. Fuera de un panel (arriba, abajo, la vista general), solo comandos. Lo dicho solo se manda al chat en cuyo composer quedó.
- El audio no se guarda y, para transcribir, no sale de la PC: motor local, con archivos fijados por SHA-256 y sin puertos abiertos. Queda solo el texto del mensaje, como cualquier mensaje escrito.
- La lectura en voz alta no lee código, diffs, tablas ni URLs. A un servicio en la nube solo le llega el texto que se lee, con la key guardada en main.
- La voz no aprueba nada. Cancelar por voz sí, porque es la dirección segura: "detener" usa el mismo mecanismo que el botón Detener (VZ2).
- En el cubo, se dicta solo en la cara de frente: girar descarta el dictado.
- Solo la ventana principal usa el micrófono y los canales de voz, y nunca la cámara ni la pantalla.
- **«Oye Q» (VZ5)** es la única forma de que el micrófono quede abierto sin que el usuario lo haya pedido en ese momento:
  - está apagado por defecto y se prende en Configuración, con el detector local instalado;
  - escucha mientras Amatista está abierta, también minimizada, con un indicador siempre visible que lo apaga con un clic;
  - se cierra mientras hay una conversación o un dictado y con la PC bloqueada;
  - el detector corre en la PC, y a internet no sale ni el audio ni lo reconocido;
  - al despertar abre Q y la conversación, con las mismas reglas: no manda ni aprueba nada por sí mismo.

Implementado en VZ1 ([VZ1.md](VZ1.md)), VZ2 ([VZ2.md](VZ2.md)), VZ3 ([VZ3.md](VZ3.md)) y VZ5 ([VZ5.md](VZ5.md)). Diseño: §4.1 y §4c.

## C13 — Q, el asistente personal

- Q es un chat único, fuera de la lista de chats, de la grilla y del cubo. Piensa solo con runtimes que Amatista controla herramienta por herramienta.
- Q no usa herramientas del taller y el taller no usa la memoria de Q. Se comprueba al ejecutar, no solo en el catálogo.
- Cada recuerdo se guarda o se olvida con la confirmación del usuario, que ve el texto exacto, en un diálogo que la confianza de sesión no puede saltear.
- La memoria vive en la PC y nunca guarda credenciales ni datos de pago. El usuario la ve, la edita, la borra y la exporta sin pasar por un modelo.
- Al modelo de Q le llegan solo los recuerdos relevantes, marcados como datos y no como instrucciones.
- Q nunca aprueba nada por el usuario.
- El texto del chat de Q no sale a otro modelo: ni el resumen hablado ni la compactación usan otra conexión (VZ2 corrigió la compactación).

Implementado en Q1 ([Q1.md](Q1.md)). Diseño: §4d.

## C14 — Q delega al taller

- Q ve los paneles abiertos (nunca a sí mismo) y delega solo con la aprobación del usuario, que ve el destino y el pedido exacto, sin "confiar en la sesión".
- El panel recibe solo el pedido aprobado: ni la conversación, ni la memoria, ni la persona de Q.
- Las acciones del panel delegado piden su propia aprobación al usuario. Q no las ve ni las responde, y el diálogo dice quién lo pide.
- Un pedido con forma de credencial no se delega. Uno vacío, demasiado largo o dirigido a un panel ocupado se rechaza sin preguntar.
- La respuesta completa queda en el panel. A Q le llega con un tope, la resume y deja un enlace al panel.
- Si Q cancela, se cancela también el turno delegado.

Implementado en Q2 ([Q2.md](Q2.md)), salvo la prueba de cancelar a mitad de una delegación. Diseño: §4d.

## C15 — Q en modo cursor

- Mientras Q ejecuta una herramienta (de la primera herramienta del turno al final del turno), la mascota se vuelve un cursor de luz que recorre la ventana rápido y errático, con estela, y vuelve al robot al terminar (al menos 1,2 s afuera).
- Es decorativo: no recibe el puntero, queda debajo de los diálogos y de las aprobaciones, y no cambia el estado de Q.
- El botón Q sigue a la vista mientras dura.
- Con «reducir movimiento» no hay cursor, y en reposo no dibuja.

Implementado en Q3 ([Q3.md](Q3.md)).

## Estado de implementación (2026-11-22)

Rama `experiment/amatista-cubic`. Cada etapa tiene su doc en esta carpeta; el contrato de interfaces está en [`docs/_arch/CONTRACT.md`](../../_arch/CONTRACT.md). Las pruebas del mockup ([VERIFICATION.md](VERIFICATION.md)) no cuentan para la app.

| Cláusula o caso | Estado | Etapa | Evidencia y lo que falta |
|---|---|---|---|
| C0 · Alcance | Cambiado por el diseño v2 (K0) | — | Pasó de documentación y mockup a implementación en `src/`, sobre `master` (`d3b49c7`), en una rama propia. K0 (2026-11-22): SPEC y este contrato llevan una nota de estado que remite al diseño v2; la tabla de caras de SPEC sigue describiendo el mockup |
| C1 · Fidelidad visual | Parcial; reparto cambiado por D1 y D2 | K1, K4, M1 | Cubo de seis caras con los paneles reales (K1). "Frente 01, derecha 02, techo 03" ya no aplica: las laterales son los paneles, arriba tareas y evidencia, abajo memoria y sistema. Enfoque frontal: "Ampliar" (M1). En lugar de dock y mapa: barra de controles y vista general con 6 tapas (K1, K4). Falta la comparación con la referencia (V1) |
| C2 · Identidad y estado | Cumplido; cambiado por D3 en un punto | K1, K2 | La cara no es la identidad del chat (`openPanels`); una instancia de `ChatPanel` por panel; borrador intacto (K1, 36/36); foco y cara de frente, el mismo estado (`reconcileFrontAndFocus`, K2). Por D3, girar no conecta ni desconecta, pero apaga control de escritorio, navegador y confianza del panel que deja de estar de frente (K2). Los tipos sugeridos se reemplazaron por `CubeFace`, `CubeOrientation` y `CubeFaceContent`; solo se guarda `layoutMode` |
| C3 · Visibilidad y aprobaciones | Cumplido con D3 | K2 | `spatial-visibility.test.ts` (6/6 en rojo antes; 9 reglas de main mutadas, todas detectadas); app real 34/34 con una aprobación real en una cara de atrás: aviso "Traer al frente", nunca se aprueba sola. Volver a la grilla no cierra la sesión (K1) |
| C4 · Navegador nativo | Parcial; cambiado | K1, K2, M1 | La vista sale de la pantalla mientras el panel no está plano (K1); al dejar de estar de frente, main apaga el navegador y destruye la vista, y detrás no se puede prender (K2); ampliar o reducir cuenta como animación (M1). Cambiado: en vez del "estado explícito" en la cara (diseño §3), el navegador se apaga. Falta observar la vista real (V7) |
| C5 · Eventos e interacción | Cumplido en su mayor parte; enfoque cambiado | K1, K4, M1 | Umbral de 7 px (K1); arrastrar no envía, no aprueba ni cierra, con la guarda de 450 ms (M1, 25/25); escribir y seleccionar no giran; atajos fuera de campos, diálogos y modificadores; Tab solo en la cara de frente (K4, 32/32). Cambiado: el enfoque es "Ampliar" y no un diálogo modal; Escape reduce primero (M1). Sin prueba propia: "las caras inaccesibles no son el único camino a una función" |
| C6 · Rendimiento y preferencias | Parcial | K1, K4, M1 | Arrastre e inercia, un paso por cuadro en el DOM; React al soltar (K4, M1). Movimiento reducido, también con la app abierta (K4), sin inercia (M1). Salida a la grilla (K1, D4). Medido solo en este equipo: 60 fps; script del arrastre −69 % (K4). Falta: presupuesto definitivo, otro equipo o visor, decidir el resumen liviano durante el arrastre |
| C7 · Adaptadores | Cumplido con otros nombres | K1, K2, K3 | Modelo puro `spatial-layout.ts` (K1); escena `useCubeView` (`CubeLayout.tsx`); visibilidad en main, `setPanelSpatialVisibility` (K2); datos de las caras, `chat-overview.ts` (K3). Los componentes candidatos (`CubicWorkspace`, `CubeScene`, `FaceDock`, `CubeNet`, `FocusedFace`) no existen |
| C8 · Aceptación | Ver V1 a V11 | — | — |
| C9 · Entrega y revisión | Parcial | todas | La captura original no cambió desde `23e90ec`. Capturas por etapa en `assets/` (`k1-*`, `k2-*`, `k3-*`, `m1-*`, `vz1-*`, `q1-*`, `q2-*`). Falta la revisión con el usuario antes de integrar y la integración con `master` |
| C10 · Arriba y abajo | Cumplido | K3 | `chat-overview.test.ts` (las 5 del canal en rojo antes; 7 de 7 mutaciones detectadas); app real 30/30 |
| C11 · Manipulación manual | Cumplido | M1 | `spatial-layout.test.ts` +3; app real 25/25 con mouse por CDP, sin acceso a cuentas, 0 ejecuciones |
| C12 · Voz | Cumplido en escritorio | VZ1, VZ2, VZ3, VZ5 | VZ1: `voice.test.ts` (14; 18 mutaciones detectadas); app real 34/34 y 6/6 sin motor, con micrófono, motor y ElevenLabs falsos. VZ2: `voice-conversation.test.ts` (17; 18 mutaciones detectadas); app real 34/34 con micrófono sintético. VZ3: `voice-navigation.test.ts` (7; 9 mutaciones detectadas); app real 18/18 con 3 paneles en el cubo. Falta Whisper real, ElevenLabs real, un micrófono físico y el eco real con parlantes. VZ5 («oye Q»): `voice-wake.test.ts` (9; 20 mutaciones detectadas) y 9 mutaciones de la ventana detectadas en la app real; app real 15/15 con el modelo real de Vosk, también minimizada. Falta una voz humana, la PC bloqueada en la práctica y más de 5 minutos minimizada |
| C13 · Q y su memoria | Cumplido | Q1, VZ2 | `q-memory.test.ts` (14; 21 mutaciones detectadas); servidor MCP por stdio; app real 31/31 con un modelo falso. La compactación del chat de Q con otra conexión se corrigió en VZ2. Falta un modelo real y Claude Code real |
| C14 · Q delega | Cumplido | Q2 | `q-workshop.test.ts` (6; 14 mutaciones detectadas); app real 20/20 (al panel no le llega la memoria de Q). Falta cancelar a mitad de una delegación y la delegación en el cubo con el panel atrás |
| C15 · Q en modo cursor | Cumplido en la grilla | Q3 | `mascot-cursor.test.ts` (8; 24 mutaciones detectadas); app real 16/16 con un modelo falso (el diálogo de aprobación queda encima; sin cursor con «reducir movimiento» emulado). Falta un modelo real, el cubo y otro equipo |
| V1 · Inicio | Pendiente | — | Ajustado por §6. Hay capturas de K1 (`k1-cubo-frente.png`, `k1-vista-general.png`), sin comparación documentada con la referencia |
| V2 · Seis caras | Cumplido | K1, K4 | Ajustado por §6. Barra de controles (K1), vista general con 6 tapas (K1; Enter en una tapa, K4) y teclas 1 a 6 (K4, 32/32). Arriba y abajo derechas desde cualquier giro (K1, prueba pura en rojo antes del arreglo) |
| V3 · Estado | Parcial | K1 | Borrador intacto al pasar a cubo, girar y volver a la grilla, con 3 y 4 paneles (K1, 36/36). Falta con 1 panel (§6) y al volver de "Ampliar" (M1) |
| V4 · Runtime | Pendiente | — | Ningún turno real mientras se gira (K1, K2). En main, el panel oculto sigue enganchado y recibe en vivo (`spatial-visibility.test.ts`, K2) |
| V5 · Permisos | Cumplido con D3 | K2 | `spatial-visibility.test.ts` y app real 34/34: "Panel siguiente" y la vista general apagan el control de escritorio; volver al frente no lo prende |
| V6 · Entradas | Cumplido | K4, M1 | Arrastres que terminan sobre "Enviar", "Cerrar panel" y "Traer al frente" no actúan; guarda de 450 ms; arrastrar sobre los mensajes no gira (M1, 25/25). Un 3 en el composer se escribe y no gira (K4, 32/32) |
| V7 · Nativo | Pendiente | — | El código está (K1, K2, M1), pero la vista nativa real no se observó nunca: K1 no la activó, K2 la comprobó por el estado de main y M1 no la probó |
| V8 · Accesibilidad | Cumplido | K4 | Lista V8 32/32 con teclas reales. Falta un lector de pantalla real |
| V9 · Recuperación | Cumplido | K1, K2, K4 | Volver de la vista general (Escape, K4) y a la grilla sin volver a montar, con el borrador intacto y nada `inert` (K1 36/36, K2 34/34). Por D3, lo que se apagó al girar sigue apagado al volver |
| V10 · Ventanas | Pendiente | — | El cubo tiene un tamaño mínimo de cara y no se probó en una ventana angosta (K4) |
| V11 · Cambio de vista | Cumplido | K1 | Mismos nodos del DOM al pasar a cubo y volver, con el borrador intacto (K1, 36/36) |
