# Verificación del mockup cúbico

Fecha: 2026-11-11. Entorno: navegador Chromium controlado con Playwright CLI, servidor HTTP local sobre `127.0.0.1`.

Estado: pruebas del prototipo visual. No se ejecutó Amatista ni se conectaron proveedores.

## Comprobaciones realizadas

| Comprobación | Resultado |
|---|---|
| Sintaxis de `app.js` con `node --check` | Sin errores |
| Seis superficies físicas CSS 3D | Confirmado en DOM |
| Selección de cada destino desde el dock | Las seis caras seleccionables; mapa y cabecera de preview sincronizados |
| Abrir enfoque ampliado | Diálogo visible y contenido correspondiente |
| Escape | Cierra el diálogo y devuelve el foco al botón de apertura |
| Tab y Shift+Tab dentro del diálogo | Recorrido circular comprobado en sus extremos |
| Envío simulado y cambio de cara | El mensaje permanece al regresar |
| Borrador y cambio de cara | El texto permanece al regresar |
| Texto con etiquetas HTML | Se presenta literalmente; no se crean nodos a partir del mensaje |
| Teclas 1 y 2 fuera de campos | Navegación comprobada |
| Arrastre por mouse | Cambia la transformación del cubo y no abre el diálogo al soltar |
| Escritorio 1672×941 | Sin overflow horizontal; captura inspeccionada |
| Ventana 1024×768 | Sin overflow horizontal; captura conservada |
| Móvil 390×844 | Sin overflow horizontal; captura completa inspeccionada |
| Preferencia de movimiento reducido | Duración de transición del cubo igual a `0s` |
| Consola tras recarga de la versión corregida | 0 errores y 0 advertencias en la consulta realizada |

La primera carga solicitaba un favicon inexistente y devolvía 404. Se declaró un favicon vacío para eliminar esa solicitud. La primera composición también invadía el dock; se ajustaron dimensiones y posición antes de la captura final.

## Capturas reales del navegador

- [Escritorio](assets/mockup-desktop.png).
- [Enfoque ampliado](assets/mockup-focus.png).
- [Ventana intermedia](assets/mockup-intermediate.png).
- [Móvil, página completa](assets/mockup-mobile.png).

![Mockup de escritorio](assets/mockup-desktop.png)

## Diferencias y límites explícitos

- La imagen original tiene perspectiva y tipografía ilustradas; el mockup usa seis planos geométricos reales y fuentes del sistema. La forma y el grosor de caracteres, ángulos y espaciado no son idénticos píxel a píxel.
- El mockup añade identificación de datos simulados, botón de enfoque, restauración y enlace a la referencia para facilitar su revisión.
- En móvil, la vista espacial es una síntesis: algunos contenidos quedan recortados dentro de las caras. La vista frontal inferior y el enfoque ampliado permiten leer y escribir. No se certifica lectura completa sobre todas las caras inclinadas.
- En código, tareas, evidencia, memoria y sistema, el contenido es ilustrativo. La selección de modelo no conecta proveedores y no constituye configuración persistida.
- Las comprobaciones de teclado del diálogo no constituyen una auditoría integral de accesibilidad del espacio 3D. Sigue pendiente la navegación accesible de caras posteriores en la integración.
- No se verificó hardware táctil, un visor VR, AR, WebXR, rendimiento GPU en equipos objetivo ni integración de `WebContentsView`.
- No se probaron aquí continuidad de turnos reales, aprobaciones de herramientas ni el apagado de Familia A. Requieren la aplicación integrada.
- Los datos del mockup viven en memoria y se reinician al recargar. Ninguna comprobación demuestra persistencia del motor.

El contrato visual y los criterios de aceptación de producto permanecen en [CONTRACT.md](CONTRACT.md).
