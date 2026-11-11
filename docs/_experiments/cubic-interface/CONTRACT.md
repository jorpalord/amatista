# Contrato propuesto — Interfaz cúbica

Fecha: 2026-11-11. Estado: contrato de diseño para implementación futura.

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

Las pruebas del prototipo figuran en [VERIFICATION.md](VERIFICATION.md). No sustituyen V4, V5 ni V7 en la aplicación real.

## C9 — Entrega y revisión

No modificar la captura original. Guardar futuras variantes con nombres versionados. Mantener capturas del mockup para comparar antes y después. Documentar diferencias respecto de la referencia sin declarar pruebas no ejecutadas.

La integración de producto requiere revisar esta propuesta con el usuario y verificar compatibilidad con la rama principal actualizada. Este requisito corresponde al alcance visual solicitado; no es una aprobación de despliegue o publicación.
