// Espacio cubico, K1 (docs/_experiments/cubic-interface/DISENO_V2_PANELES_Y_XR.md): el MODELO espacial, puro y sin
// DOM. Decide que contenido va en cada cara, hacia donde mira el cubo, cual cara queda de frente y cual se puede usar.
// Lo dibuja hoy el CSS 3D del renderer; manana lo puede dibujar una escena XR con las mismas reglas (seccion 4.1).
//
// Convenciones (las de CSS: x a la derecha, y hacia abajo, z hacia quien mira):
// - cada cara lateral tiene un angulo base: frente 0, derecha 90, atras 180, izquierda 270;
// - el cubo se orienta con `rotateX(pitch) rotateY(yaw)`; una cara lateral de angulo `a` queda de frente cuando
//   `yaw + a` es multiplo de 360; arriba queda de frente con pitch -90 y abajo con pitch 90.

export type CubeFace = 'front' | 'right' | 'back' | 'left' | 'top' | 'bottom'

/** El anillo lateral, en el orden en que se reparten los paneles abiertos (D1: hasta 4). */
export const LATERAL_FACES: readonly CubeFace[] = ['front', 'right', 'back', 'left']
export const LATERAL_ANGLE: Readonly<Record<'front' | 'right' | 'back' | 'left', number>> = { front: 0, right: 90, back: 180, left: 270 }

/** Un click se distingue de un arrastre a partir de este desplazamiento (contrato C5). */
export const DRAG_THRESHOLD_PX = 7
/** Grados de giro por pixel arrastrado. */
export const DEGREES_PER_PX = 0.35

export interface CubeOrientation {
  yaw: number
  pitch: number
}

/** Que se dibuja en cada cara. Las vistas de arriba y abajo son del chat que queda de frente (D2). */
export type CubeFaceContent =
  | { kind: 'panel'; panelId: string; slot: number }
  | { kind: 'empty'; slot: number }
  | { kind: 'tasks' }
  | { kind: 'memory' }

export const INITIAL_ORIENTATION: CubeOrientation = { yaw: 0, pitch: 0 }

const mod360 = (degrees: number): number => ((degrees % 360) + 360) % 360

/** Reparto de caras: los paneles abiertos ocupan el anillo lateral en orden; arriba, tareas y evidencia; abajo,
 *  memoria y sistema. Mas de 4 paneles no caben en el anillo (MAX_PANELS = 4): los extra se ignoran. */
export function layoutFaces(panelIds: readonly string[]): Record<CubeFace, CubeFaceContent> {
  const lateral = Object.fromEntries(LATERAL_FACES.map((face, slot) => {
    const panelId = panelIds[slot]
    return [face, panelId ? { kind: 'panel', panelId, slot } : { kind: 'empty', slot }]
  })) as Record<'front' | 'right' | 'back' | 'left', CubeFaceContent>
  return { ...lateral, top: { kind: 'tasks' }, bottom: { kind: 'memory' } }
}

/** Alinea a la cara mas cercana (D6): yaw al multiplo de 90 mas cercano; pitch a -90, 0 o 90. */
export function snapOrientation(orientation: CubeOrientation): CubeOrientation {
  const yaw = Math.round(orientation.yaw / 90) * 90
  const pitch = orientation.pitch <= -45 ? -90 : orientation.pitch >= 45 ? 90 : 0
  return { yaw: yaw === 0 ? 0 : yaw, pitch }
}

/** La cara que mira a quien usa la app con esta orientacion (se alinea primero). */
export function frontFace(orientation: CubeOrientation): CubeFace {
  const snapped = snapOrientation(orientation)
  if (snapped.pitch === -90) return 'top'
  if (snapped.pitch === 90) return 'bottom'
  const angle = mod360(-snapped.yaw)
  return (Object.entries(LATERAL_ANGLE).find(([, base]) => base === angle)?.[0] ?? 'front') as CubeFace
}

/** Orientacion que trae `face` al frente, eligiendo el giro mas corto desde la actual (nunca una vuelta entera). */
export function orientationForFace(face: CubeFace, current: CubeOrientation = INITIAL_ORIENTATION): CubeOrientation {
  if (face === 'top') return { yaw: snapOrientation(current).yaw, pitch: -90 }
  if (face === 'bottom') return { yaw: snapOrientation(current).yaw, pitch: 90 }
  const target = -LATERAL_ANGLE[face as keyof typeof LATERAL_ANGLE]
  const base = snapOrientation(current).yaw
  const delta = mod360(target - base)
  const shortest = delta > 180 ? delta - 360 : delta
  const yaw = base + shortest
  return { yaw: yaw === 0 ? 0 : yaw, pitch: 0 }
}

/** Pasa al panel siguiente (+1, la cara de la derecha) o al anterior (-1), siempre en el anillo lateral. */
export function rotateRing(current: CubeOrientation, steps: number): CubeOrientation {
  const yaw = snapOrientation(current).yaw - 90 * steps
  return { yaw: yaw === 0 ? 0 : yaw, pitch: 0 }
}

/** Orientacion durante un arrastre: horizontal gira el anillo; vertical inclina hacia arriba o abajo (limite +-90). */
export function dragOrientation(start: CubeOrientation, dx: number, dy: number, degreesPerPx: number = DEGREES_PER_PX): CubeOrientation {
  const pitch = Math.max(-90, Math.min(90, start.pitch - dy * degreesPerPx))
  return { yaw: start.yaw + dx * degreesPerPx, pitch }
}

/** Si un desplazamiento del puntero ya es un arrastre (y no un click). */
export function isDrag(dx: number, dy: number): boolean {
  return Math.hypot(dx, dy) >= DRAG_THRESHOLD_PX
}

/** Una cara se puede usar (escribir, tocar botones) solo si esta de frente, alineada y sin la vista general (D3, D5). */
export function isFaceInteractive(face: CubeFace, orientation: CubeOrientation, overview: boolean): boolean {
  if (overview) return false
  const snapped = snapOrientation(orientation)
  return snapped.yaw === orientation.yaw && snapped.pitch === orientation.pitch && frontFace(orientation) === face
}

/** Transformacion base de cada cara dentro del cubo (ancho W y alto H de las caras laterales; profundidad = W).
 *  Arriba y abajo giran sobre su propio plano con el anillo (`yaw`): sin compensarlo, al inclinar el cubo desde la
 *  cara de atras quedaban cabeza abajo (encontrado en la prueba real de K1). `rotateZ(+-yaw)` las deja derechas. */
export function faceTransform(face: CubeFace, width: number, height: number, yaw: number = 0): string {
  // De a 90 grados: a mitad de un giro (vista general) el techo sigue calzando en las aristas del cubo; con el angulo
  // exacto quedaba en diagonal. De frente (alineado) el resultado es el mismo.
  const turn = Math.round(yaw / 90) * 90 || 0
  if (face === 'top') return `rotateX(90deg) translateZ(${height / 2}px) rotateZ(${turn}deg)`
  if (face === 'bottom') return `rotateX(-90deg) translateZ(${height / 2}px) rotateZ(${-turn || 0}deg)`
  return `rotateY(${LATERAL_ANGLE[face as keyof typeof LATERAL_ANGLE]}deg) translateZ(${width / 2}px)`
}

/** K4 (C5): atajos del cubo, mismo orden que el prototipo: 1 a 4 los paneles del anillo, 5 arriba, 6 abajo. */
export const SHORTCUT_FACES: readonly CubeFace[] = ['front', 'right', 'back', 'left', 'top', 'bottom']

export function faceForShortcut(key: string): CubeFace | null {
  return /^[1-6]$/.test(key) ? SHORTCUT_FACES[Number(key) - 1] : null
}

/** K4 (C5): un atajo del cubo actua solo si nadie lo uso antes, no se esta escribiendo (campo, selector o contenido
 *  editable), no hay un dialogo abierto y no hay modificadores (no pisa atajos de la app ni del sistema). */
export function isCubeKeyAllowed(input: {
  ctrlKey: boolean
  altKey: boolean
  metaKey: boolean
  editing: boolean
  modalOpen: boolean
  defaultPrevented: boolean
}): boolean {
  return !input.defaultPrevented && !input.editing && !input.modalOpen && !input.ctrlKey && !input.altKey && !input.metaKey
}

/** K4: a donde lleva Escape. De la vista general, a la cara que estaba de frente; de arriba o abajo, al panel de debajo
 *  (el del anillo sobre el que se inclino el cubo); en el anillo, a ningun lado (null: la tecla queda libre). */
export function escapeOrientation(orientation: CubeOrientation, overview: boolean): CubeOrientation | null {
  if (overview) return orientationForFace(frontFace(orientation), orientation)
  const face = frontFace(orientation)
  if (face !== 'top' && face !== 'bottom') return null
  return orientationForFace(frontFace({ yaw: orientation.yaw, pitch: 0 }), orientation)
}

/** M1 (§4b): que hace Escape, en orden. Si la cara de frente esta ampliada, la reduce; si no, como escapeOrientation. */
export type EscapeAction = { kind: 'collapse' } | { kind: 'turn'; orientation: CubeOrientation } | null

export function escapeAction(orientation: CubeOrientation, overview: boolean, expanded: boolean): EscapeAction {
  if (expanded && !overview) return { kind: 'collapse' }
  const next = escapeOrientation(orientation, overview)
  return next ? { kind: 'turn', orientation: next } : null
}

// ---------------------------------------------------------------------------------------------------------------
// VZ3 (§4.1, §4c): las intenciones del cubo como datos. Las produce la voz hoy (y despues mandos, manos o mirada); el
// resultado es el mismo que el de los botones y las teclas.

export type CubeIntent =
  | { kind: 'ring'; steps: 1 | -1 }
  | { kind: 'panel'; index: number }
  | { kind: 'top' }
  | { kind: 'bottom' }
  | { kind: 'overview' }
  | { kind: 'expand' }
  | { kind: 'back' }

export interface CubeViewState {
  orientation: CubeOrientation
  overview: boolean
  expanded: boolean
}

/**
 * El estado del cubo despues de una intencion, o null si no cambia nada (no hay ese panel, ya esta en la vista general,
 * no hay de donde volver). Las mismas reglas que los botones: girar sale de la vista general; la vista general reduce;
 * "volver" reduce primero y despues sale de la vista general o de arriba/abajo (escapeAction).
 */
export function applyCubeIntent(intent: CubeIntent, state: CubeViewState, panelCount: number): CubeViewState | null {
  const { orientation, overview, expanded } = state
  switch (intent.kind) {
    case 'ring':
      if (panelCount === 0) return null
      return { orientation: rotateRing(orientation, intent.steps), overview: false, expanded }
    case 'panel': {
      const face = LATERAL_FACES[intent.index]
      if (!Number.isInteger(intent.index) || intent.index < 0 || intent.index >= Math.min(panelCount, LATERAL_FACES.length) || !face) return null
      return { orientation: orientationForFace(face, orientation), overview: false, expanded }
    }
    case 'top':
    case 'bottom':
      return { orientation: orientationForFace(intent.kind, orientation), overview: false, expanded }
    case 'overview':
      return overview ? null : { orientation, overview: true, expanded: false }
    case 'expand':
      if (overview) return { orientation: orientationForFace(frontFace(orientation), orientation), overview: false, expanded: true }
      return expanded ? null : { orientation, overview: false, expanded: true }
    case 'back': {
      const action = escapeAction(orientation, overview, expanded)
      if (!action) return null
      if (action.kind === 'collapse') return { orientation, overview, expanded: false }
      return { orientation: action.orientation, overview: false, expanded }
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------
// M1 (§4b): inercia. Al soltar rapido, el giro sigue y frena solo; despues se alinea a la cara mas cercana (D6). Puro:
// la misma regla sirve para el mouse hoy y para las manos en XR.

/** Una muestra del puntero durante un arrastre: tiempo (ms) y posicion (px). */
export interface PointerSample {
  t: number
  x: number
  y: number
}

/** Velocidad de giro, en grados por ms. */
export interface AngularVelocity {
  yaw: number
  pitch: number
}

/** La velocidad al soltar sale de los ultimos 80 ms del arrastre: si el puntero se detuvo antes de soltar, es 0. */
export const RELEASE_WINDOW_MS = 80
/** Freno por cuadro de 16,7 ms. Un lanzamiento recorre v / (1 - 0,92) cuadros: unos 210 ms de la velocidad inicial. */
export const INERTIA_FRICTION = 0.92
/** Por debajo de esta velocidad (grados/ms) la inercia se detiene. */
export const INERTIA_MIN_SPEED = 0.03
/** Tope de la velocidad de un lanzamiento (grados/ms): uno muy brusco no da vueltas de mas. */
export const INERTIA_MAX_SPEED = 1.5
const FRAME_MS = 1000 / 60

const clampSpeed = (value: number): number => Math.max(-INERTIA_MAX_SPEED, Math.min(INERTIA_MAX_SPEED, value))

export function releaseVelocity(samples: readonly PointerSample[], releaseAt: number, degreesPerPx: number = DEGREES_PER_PX): AngularVelocity {
  const recent = samples.filter(sample => releaseAt - sample.t <= RELEASE_WINDOW_MS)
  if (recent.length < 2) return { yaw: 0, pitch: 0 }
  const first = recent[0]
  const last = recent[recent.length - 1]
  const dt = last.t - first.t
  if (dt <= 0) return { yaw: 0, pitch: 0 }
  // Mismo signo que dragOrientation: horizontal suma al giro; vertical resta a la inclinacion.
  return { yaw: clampSpeed(((last.x - first.x) / dt) * degreesPerPx), pitch: clampSpeed((-(last.y - first.y) / dt) * degreesPerPx) }
}

export function hasInertia(velocity: AngularVelocity): boolean {
  return Math.hypot(velocity.yaw, velocity.pitch) >= INERTIA_MIN_SPEED
}

/** Un paso de la inercia (dtMs desde el anterior). La inclinacion se frena en el tope de +-90, como al arrastrar. */
export function inertiaStep(orientation: CubeOrientation, velocity: AngularVelocity, dtMs: number, friction: number = INERTIA_FRICTION): { orientation: CubeOrientation; velocity: AngularVelocity; done: boolean } {
  const pitch = Math.max(-90, Math.min(90, orientation.pitch + velocity.pitch * dtMs))
  const decay = Math.pow(friction, dtMs / FRAME_MS)
  const next: AngularVelocity = { yaw: velocity.yaw * decay, pitch: Math.abs(pitch) === 90 ? 0 : velocity.pitch * decay }
  return { orientation: { yaw: orientation.yaw + velocity.yaw * dtMs, pitch }, velocity: next, done: !hasInertia(next) }
}

/** Donde termina un lanzamiento: la inercia hasta frenar y, despues, la cara mas cercana. */
export function inertiaRest(orientation: CubeOrientation, velocity: AngularVelocity): CubeOrientation {
  let state = { orientation, velocity, done: !hasInertia(velocity) }
  for (let step = 0; step < 2000 && !state.done; step++) state = inertiaStep(state.orientation, state.velocity, FRAME_MS)
  return snapOrientation(state.orientation)
}

/** Que hacer para que el panel de frente y el enfocado de la app sean el mismo (K2). */
export type FrontFocusAction = { kind: 'bring'; panelId: string } | { kind: 'focus'; panelId: string } | null

/** K2: el panel de frente y el enfocado de la app son el mismo, en las dos direcciones. Si el foco se movio desde
 *  afuera (abrir un chat que ya esta en otra cara, agregar un panel, la lista de segundo plano) o recien se paso a
 *  cubo (`focusMoved`), gana el foco: se trae su panel al frente. Si no, gana la cara de frente (el cubo giro) y pasa
 *  a ser la enfocada; en la vista general nadie esta de frente y el foco no se toca. Un foco que no esta en el anillo
 *  (no deberia pasar: hay tantas caras laterales como paneles posibles) no se puede traer: gana la cara de frente.
 *  Decidir con el foco ANTERIOR evita el rebote: en el mismo render, el giro pedido todavia no cambio la cara. */
export function reconcileFrontAndFocus(state: {
  panelIds: readonly string[]
  focusedPanelId: string | null
  frontPanelId: string | null
  overview: boolean
  focusMoved: boolean
}): FrontFocusAction {
  const { panelIds, focusedPanelId, frontPanelId, overview, focusMoved } = state
  const slot = focusedPanelId ? panelIds.indexOf(focusedPanelId) : -1
  if (focusMoved && focusedPanelId && focusedPanelId !== frontPanelId && slot >= 0 && slot < LATERAL_FACES.length) {
    return { kind: 'bring', panelId: focusedPanelId }
  }
  if (!overview && frontPanelId && frontPanelId !== focusedPanelId) return { kind: 'focus', panelId: frontPanelId }
  return null
}

/** Transformacion del cubo: la cara de frente queda en el plano de la pantalla (escala 1:1, su rectangulo es real);
 *  en la vista general, el cubo se aleja e inclina para que se vean tres caras. */
export function cubeTransform(orientation: CubeOrientation, width: number, height: number, overview: boolean): string {
  const depth = frontFace(orientation) === 'top' || frontFace(orientation) === 'bottom' ? height / 2 : width / 2
  if (overview) {
    return `translateZ(${-depth}px) scale(0.55) rotateX(${orientation.pitch - 16}deg) rotateY(${orientation.yaw - 28}deg)`
  }
  return `translateZ(${-depth}px) rotateX(${orientation.pitch}deg) rotateY(${orientation.yaw}deg)`
}
