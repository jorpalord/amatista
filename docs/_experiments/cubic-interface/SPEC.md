# Especificación — Espacio cúbico de Amatista

Fecha: 2026-11-11. Estado: propuesta para implementar, no funcionalidad del producto.

**Estado (2026-11-22):** esta especificación es la del mockup. La app implementa el cubo por incrementos (K1 a VZ3, rama `experiment/amatista-cubic`) con el **diseño v2** ([DISENO_V2_PANELES_Y_XR.md](DISENO_V2_PANELES_Y_XR.md)), que cambia el reparto de caras (D1–D7): las cuatro laterales son los paneles abiertos (hasta 4), arriba van las tareas y la evidencia del chat de frente y abajo su memoria y su sistema; "Desarrollo" (editor, diff y terminal) queda para K5. La tabla "Caras y contenido" de abajo describe el mockup, no la app. El contrato de lo implementado está en [`docs/_arch/CONTRACT.md`](../../_arch/CONTRACT.md) → "Espacio cúbico".

## Intención

La persona dirige varios agentes y necesita cambiar de contexto conservando una percepción espacial del trabajo. La interfaz representa un cubo real de seis caras, semejante a un dado. Girarlo cambia la perspectiva; seleccionar una cara la presenta de frente para trabajar.

La referencia aprobada como dirección es [amatista-cubic-reference.png](assets/amatista-cubic-reference.png), generada a petición del usuario. No sustituirla por un dashboard plano con tarjetas flotantes.

## Brief de diseño

- Dominio: continuidad, conversación, herramientas, evidencias, decisiones, proveedores y espacio de trabajo.
- Mundo cromático: vacío carbón, amatista violeta, reflejo lavanda, cristal ahumado, ámbar de acción y menta de actividad.
- Firma: seis superficies de trabajo solidarias a un cubo, con aristas iluminadas y una transición a lectura frontal.
- Evitar: una esfera en vez de cubo; paneles desconectados orbitando; efectos que dificulten leer o escribir.
- Jerarquía: el cubo domina; la guía de enfoque y el mapa explican cómo utilizarlo; el dock permite navegación directa.
- Profundidad: perspectiva geométrica, caras oscuras casi opacas, bordes lavanda y brillo localizado. No superponer texto de caras posteriores.
- Tipografía: Segoe UI/system-ui para la interfaz; Consolas/monospace para código. La tipografía final puede variar ópticamente respecto de la imagen rasterizada.
- Espaciado: base de 4 px, contenidos de 16–24 px, dock con blancos de interacción amplios y separación clara.

## Composición de referencia

Lienzo de referencia: 1672 × 941. Aproximadamente 71 % para el cubo y 29 % para la guía derecha.

1. Marca AMATISTA y subtítulo ESPACIO CÚBICO en la esquina superior izquierda.
2. Cubo dominante con tres caras visibles al inicio: conversaciones al frente, desarrollo a la derecha y tareas arriba.
3. Dos controles de giro laterales.
4. Instrucción inferior y dock con seis destinos.
5. Panel derecho CARA ENFOCADA, con vista frontal de la cara elegida.
6. Mapa desplegado de seis cuadrados: 03 arriba de 01; fila 04–01–02–06; 05 debajo de 01.
7. Lema «La misma sesión, otra perspectiva».

La guía derecha es parte de esta presentación conceptual. En la aplicación debe existir un modo de trabajo enfocado suficientemente amplio; la miniatura no reemplaza un editor utilizable.

## Caras y contenido

| ID | Cara | Función futura | Estado en el mockup |
|---|---|---|---|
| 01 | Conversaciones | Chats y controles existentes de modelo/runtime | Tres chats y envío simulado |
| 02 | Desarrollo | Archivos, diferencias y terminal según capacidades reales | Código/diff ilustrativo |
| 03 | Tareas | Actividad y plan; conectar a tareas cuando exista su contrato | Tarjetas estáticas |
| 04 | Evidencia | Comprobaciones, resultados y aceptación | Ejemplos estáticos |
| 05 | Memoria | Historial, decisiones y fuentes del proyecto | Ejemplos estáticos |
| 06 | Sistema | Conexiones, permisos y configuración | Ejemplos estáticos |

No todas estas vistas tienen un módulo equivalente completo en 0.16.0. Cada integración debe declarar de dónde obtiene sus datos; el mockup no acredita su implementación. «Memoria» no supone un sistema RAG ya disponible.

## Tokens de referencia

| Token | Valor | Uso |
|---|---|---|
| space-void | `#100d19` | Fondo espacial |
| glass-face | `#20172f` | Cara oscura |
| glass-raised | `#2b223c` | Controles y burbujas |
| amethyst | `#bc82f4` | Selección y profundidad |
| amethyst-bright | `#deb2ff` | Aristas |
| ink | `#f4effc` | Texto principal |
| ink-muted | `#bdb1cc` | Texto secundario |
| amber | `#cf6614` | Chat activo y enviar |
| mint | `#76dfd5` | Actividad y acentos de código |

Son decisiones derivadas de la imagen, no una extracción exacta de cada píxel. Validar contraste sobre los fondos compuestos.

## Navegación

- Arrastre con umbral de 7 px evita confundir un click con giro.
- Los controles de formulario y el desplazamiento de mensajes no inician rotación.
- Dock y mapa seleccionan la misma identidad de cara.
- Teclas 1–6 navegan fuera de campos de texto.
- La selección actualiza la vista previa; «Enfocar» abre una superficie frontal ampliada.
- Escape vuelve al cubo y restaura el foco al control de origen.
- Restablecer vista recupera la orientación inicial sin borrar conversaciones ni borradores.
- No hay giro automático ni obligación de usar gestos.

## Adaptación y accesibilidad

- Escritorio amplio: composición de tres caras y guía lateral.
- Ventana intermedia: reducir el tamaño geométrico conservando controles legibles en enfoque.
- Pantalla estrecha: guía debajo del cubo, sin desbordamiento horizontal; el foco es el modo recomendado para escribir.
- Respetar `prefers-reduced-motion`; selección por botones sigue disponible.
- Mantener nombres accesibles, foco visible y navegación por teclado.
- En producto, caras no visibles no deben introducir controles fantasma en el recorrido de tabulación. Resolver la semántica de visibilidad como parte de la integración.

## Implementación por incrementos

1. Revisar imagen, mockup y contrato; confirmar ajustes de fidelidad antes de tocar el shell real.
2. Añadir una vista cúbica opcional sobre el estado existente; conservar acceso al layout actual.
3. Integrar conversaciones y enfoque sin duplicar sesiones ni suscripciones a eventos.
4. Integrar las otras caras con las capacidades reales disponibles.
5. Verificar DOM nativo, WebContentsView, rendimiento, accesibilidad y recuperación de layout.
6. Investigar WebXR solo como fase posterior si se pide un visor real.

El aspecto VR/AR se refiere a la metáfora espacial de escritorio. No hay soporte WebXR, passthrough de cámara, seguimiento de manos ni compatibilidad con visores implementados o prometidos por este prototipo.

## Anatomía del mockup

- CSS 3D y `preserve-3d`: seis planos con `rotateX/rotateY` y `translateZ`, no un video ni una imagen del cubo.
- `faces`: lista de seis definiciones con ID numérico, título, etiqueta, icono y rotación.
- `state`: selección numérica, ángulos numéricos, foco booleano y mapas de mensajes/borradores por chat.
- Bucles `for…of`: construyen caras y navegación; trabajo acotado a seis caras.
- Condicionales `if`: distinguen selección, arrastre, formularios, foco y atajos.
- Funciones `selectFace(id, focus)`, `render()`, `openFocus()` y `closeFocus()`: coordinan la presentación; no poseen conexiones de agentes.
- Los mensajes escritos se insertan con `textContent`, nunca interpretados como HTML.

La integración React debe usar los tipos y estado del producto, no copiar este almacén simulado como segunda fuente de verdad.
