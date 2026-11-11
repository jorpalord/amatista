# Amatista — Espacio cúbico

Fecha: 2026-11-11. Rama: `codex/amatista-cubic-interface`.

Estado: especificación y mockup visual interactivo. La aplicación no incorpora todavía esta interfaz.

## Abrir la guía

- [Especificación de producto y diseño](SPEC.md).
- [Contrato de implementación](CONTRACT.md).
- [Imagen original, referencia visual normativa](assets/amatista-cubic-reference.png).
- [Mockup interactivo](mockup/index.html): abrir en Chrome/Edge con doble clic.
- [Verificación del mockup](VERIFICATION.md).

![Referencia original](assets/amatista-cubic-reference.png)

Para servirlo por HTTP, desde la raíz del worktree:

```powershell
python -m http.server 8765 --bind 127.0.0.1 --directory docs/_experiments/cubic-interface
```

Abrir `http://127.0.0.1:8765/mockup/`. No requiere instalar dependencias del producto, claves ni conexión con proveedores. El mockup utiliza HTML/CSS/JavaScript locales; al recargar se reinician sus datos de ejemplo.

## Qué probar

1. Girar arrastrando el fondo o los bordes no interactivos del cubo.
2. Elegir una cara desde el dock, el mapa desplegado o las teclas 1–6.
3. Pulsar «Ampliar cara seleccionada» para trabajar sin perspectiva. Escape vuelve al cubo.
4. Escribir un mensaje de ejemplo, cambiar de cara y regresar: el estado simulado se conserva durante la visita.
5. Usar «Ver imagen guía» para comparar el objetivo con el prototipo.

Los contenidos de tareas, código, evidencia, memoria y sistema son ilustrativos. «Conectado» es un estado simulado. No se envían mensajes a modelos ni se ejecutan herramientas.

## Aislamiento

Este worktree parte de `6a06a35` (0.16.0). No incluye los cambios sin commit de la sesión principal; antes de integrar deberá contrastarse con los contratos vigentes entonces. No se modifica `src/`, configuración de proveedores, base de datos, instalador ni cliente Android.

La captura original define la dirección visual. El HTML define una propuesta de interacción reproducible. Las diferencias ópticas documentadas no autorizan cambiar la identidad visual del objetivo.
