// Clicks a traves de la mascota (fix 6cddaf6, 2026-09-17; Q1). Extraido de App.tsx el 2026-12-08 para probarlo en
// Node: la ventana, el contenedor y los constructores de eventos se inyectan.
//
// La mascota no recibe el puntero (pointer-events), asi que el click real le llega a lo que esta debajo. Para que el
// arrastre siga andando, el pointerdown real dentro del rectangulo de la mascota se le reenvia al contenedor
// (mascot-drag.js lo escucha y captura el puntero). En pointerup, si no hubo arrastre: un click sobre el cuerpo del
// robot abre Q; fuera de el, se reenvia un click al elemento de abajo (la captura del arrastre se habia quedado con el).
//
// Fix 2026-12-08: el pointerdown reenviado volvia a pasar por el mismo listener (captura en window, dentro del
// rectangulo) y se reenviaba otra vez, hasta desbordar la pila. Medido en la app real: 43 pointerdown al contenedor y
// 5 errores de JS por cada click sobre la zona de la mascota, que queda sobre la esquina del compositor. Ahora solo se
// reenvia el pointerdown real del usuario (isTrusted) que no iba ya a la mascota.

export interface MascotPointerEnv {
  container(): HTMLElement | null
  /** Click sobre el cuerpo del robot. */
  openQ(): void
  elementFromPoint(x: number, y: number): Element | null
  createPointerDown(init: PointerEventInit): Event
  createClick(init: MouseEventInit): Event
}

export interface MascotPointerHandlers {
  onPointerDown(event: PointerEvent): void
  onPointerUp(event: PointerEvent): void
}

const BUBBLE = '.mascot-q-bubble'

function inBubble(target: EventTarget | null): boolean {
  const element = target as Element | null
  return Boolean(element && typeof element.closest === 'function' && element.closest(BUBBLE))
}

function insideRect(container: HTMLElement, event: PointerEvent): boolean {
  const rect = container.getBoundingClientRect()
  return event.clientX >= rect.left && event.clientX <= rect.right && event.clientY >= rect.top && event.clientY <= rect.bottom
}

export function createMascotPointerHandlers(env: MascotPointerEnv): MascotPointerHandlers {
  function forwardClickToRealTarget(clientX: number, clientY: number): void {
    const container = env.container()
    if (!container) return
    const previousPointerEvents = container.style.pointerEvents
    container.style.pointerEvents = 'none'
    const target = env.elementFromPoint(clientX, clientY) as HTMLElement | null
    container.style.pointerEvents = previousPointerEvents
    if (!target || target === container || container.contains(target)) return
    if (typeof target.focus === 'function') target.focus()
    target.dispatchEvent(env.createClick({ bubbles: true, cancelable: true, clientX, clientY }))
  }

  function onPointerDown(event: PointerEvent): void {
    const container = env.container()
    if (!container) return
    // Solo el pointerdown real del usuario; el reenviado (isTrusted false) o uno que ya iba a la mascota, no. Eso
    // incluye el boton de globo de Q1, que esta dentro del contenedor y recibe su propio click (si se reenviara, la
    // captura del arrastre se lo quitaria).
    if (!event.isTrusted) return
    if (event.target && container.contains(event.target as Node)) return
    if (!insideRect(container, event)) return
    container.dispatchEvent(env.createPointerDown({
      bubbles: true,
      cancelable: true,
      pointerId: event.pointerId,
      clientX: event.clientX,
      clientY: event.clientY,
      button: event.button,
      buttons: event.buttons,
      pointerType: event.pointerType
    }))
  }

  function onPointerUp(event: PointerEvent): void {
    const container = env.container()
    if (!container) return
    if (inBubble(event.target)) return
    if (container.classList.contains('mascot-dragging')) return
    if (!insideRect(container, event)) return
    const rect = container.getBoundingClientRect()
    // Q1: un click sobre el cuerpo del robot (elipse central) abre Q; fuera de el, el click sigue pasando a lo de abajo.
    const nx = (event.clientX - (rect.left + rect.width / 2)) / (rect.width * 0.17)
    const ny = (event.clientY - (rect.top + rect.height * 0.52)) / (rect.height * 0.42)
    if (nx * nx + ny * ny <= 1) {
      env.openQ()
      return
    }
    forwardClickToRealTarget(event.clientX, event.clientY)
  }

  return { onPointerDown, onPointerUp }
}
