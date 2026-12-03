# Amatista — Espacio cúbico

Fecha: 2026-11-11 (mockup); 2026-11-22 (implementación). Rama: `experiment/amatista-cubic`, creada desde `master`. El mockup vino de `codex/amatista-cubic-interface`, un worktree aparte que ya se quitó.

Estado: la aplicación incorpora esta interfaz en la rama `experiment/amatista-cubic`, por incrementos K1 a VZ5: el cubo con los paneles reales, su visibilidad conectada a main, arriba y abajo con los datos del chat de frente, accesibilidad, manipulación manual, voz (dictado, lectura, conversación, comandos para el cubo y «oye Q»), y Q, el asistente personal (con su modo cursor, Q3). **No está integrada en `master`.** El diseño vigente es [DISENO_V2_PANELES_Y_XR.md](DISENO_V2_PANELES_Y_XR.md); el mockup de esta página es la propuesta visual original y sus datos son simulados.

## Abrir la guía

- [Especificación de producto y diseño](SPEC.md).
- [Contrato de implementación](CONTRACT.md).
- [Diseño vigente: los paneles son las caras, pensado para VR y lentes](DISENO_V2_PANELES_Y_XR.md).
- Etapas implementadas: [K1](K1.md) · [K2](K2.md) · [K3](K3.md) · [K4](K4.md) · [M1](M1.md) · [VZ1](VZ1.md) · [Q1](Q1.md) · [Q2](Q2.md) · [VZ2](VZ2.md) · [VZ3](VZ3.md) · [VZ5](VZ5.md) · [Q3](Q3.md).
- [Imagen original, referencia visual normativa](assets/amatista-cubic-reference.png).
- [Mockup interactivo](mockup/index.html): abrir en Chrome/Edge con doble clic.
- [Verificación del mockup](VERIFICATION.md).

![Referencia original](assets/amatista-cubic-reference.png)

Para servirlo por HTTP, desde la raíz del worktree:

```powershell
python -m http.server 8765 --bind 127.0.0.1 --directory docs/_experiments/cubic-interface
```

Abrir `http://127.0.0.1:8765/mockup/`. No requiere instalar dependencias del producto, claves ni conexión con proveedores. El mockup utiliza HTML/CSS/JavaScript locales; al recargar se reinician sus datos de ejemplo.

## Qué probar en el mockup

1. Girar arrastrando el fondo o los bordes no interactivos del cubo.
2. Elegir una cara desde el dock, el mapa desplegado o las teclas 1–6.
3. Pulsar «Ampliar cara seleccionada» para trabajar sin perspectiva. Escape vuelve al cubo.
4. Escribir un mensaje de ejemplo, cambiar de cara y regresar: el estado simulado se conserva durante la visita.
5. Usar «Ver imagen guía» para comparar el objetivo con el prototipo.

Los contenidos de tareas, código, evidencia, memoria y sistema son ilustrativos. «Conectado» es un estado simulado. No se envían mensajes a modelos ni se ejecutan herramientas.

## Aislamiento

El mockup se hizo en un worktree que partía de `6a06a35` (0.16.0), sin tocar `src/`. La implementación está en la rama `experiment/amatista-cubic`, creada desde `master` en `d3b49c7` y con `dc6f369` (0.17.0) integrado; sí modifica `src/`, la configuración (preferencias de vista, voz y Q) y el empaquetado (`package.json`: el bundle `mcp-q-server.cjs`), y suma tablas a la base (`q_memory`, `q_memory_fts`). No toca el cliente Android. Antes de integrarla a `master` hay que contrastarla con los contratos vigentes entonces.

La captura original define la dirección visual. El HTML define una propuesta de interacción reproducible. Las diferencias ópticas documentadas no autorizan cambiar la identidad visual del objetivo.
