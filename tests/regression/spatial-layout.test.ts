// Espacio cubico, K1: el modelo espacial puro (src/shared/spatial-layout.ts). Es la parte que se reutiliza en XR, asi
// que sus reglas se prueban sin DOM: reparto de caras (D1, D2), alineacion (D6), cara de frente, giro mas corto,
// arrastre con umbral (C5) y cuando una cara se puede usar (D3, D5).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  cubeTransform,
  dragOrientation,
  escapeAction,
  escapeOrientation,
  faceForShortcut,
  faceTransform,
  frontFace,
  hasInertia,
  INERTIA_MAX_SPEED,
  inertiaRest,
  inertiaStep,
  INITIAL_ORIENTATION,
  isCubeKeyAllowed,
  isDrag,
  isFaceInteractive,
  layoutFaces,
  orientationForFace,
  reconcileFrontAndFocus,
  releaseVelocity,
  rotateRing,
  snapOrientation
} from '../../src/shared/spatial-layout'

test('reparto: los paneles ocupan el anillo lateral en orden; arriba tareas, abajo memoria; sin panel, cara vacia', () => {
  assert.deepEqual(layoutFaces(['p1']), {
    front: { kind: 'panel', panelId: 'p1', slot: 0 },
    right: { kind: 'empty', slot: 1 },
    back: { kind: 'empty', slot: 2 },
    left: { kind: 'empty', slot: 3 },
    top: { kind: 'tasks' },
    bottom: { kind: 'memory' }
  })
  const four = layoutFaces(['p1', 'p2', 'p3', 'p4'])
  assert.deepEqual(['front', 'right', 'back', 'left'].map(face => (four[face as keyof typeof four] as { panelId: string }).panelId), ['p1', 'p2', 'p3', 'p4'])
  assert.equal(Object.values(layoutFaces(['a', 'b', 'c', 'd', 'e'])).filter(content => content.kind === 'panel').length, 4, 'mas de 4 no caben')
})

test('alineacion a la cara mas cercana y cara de frente', () => {
  assert.deepEqual(snapOrientation({ yaw: -100, pitch: 20 }), { yaw: -90, pitch: 0 })
  assert.deepEqual(snapOrientation({ yaw: 44, pitch: -50 }), { yaw: 0, pitch: -90 })
  assert.deepEqual(snapOrientation({ yaw: 225, pitch: 60 }), { yaw: 270, pitch: 90 })
  assert.equal(frontFace(INITIAL_ORIENTATION), 'front')
  assert.equal(frontFace({ yaw: -90, pitch: 0 }), 'right', 'girar -90 trae la derecha')
  assert.equal(frontFace({ yaw: 90, pitch: 0 }), 'left')
  assert.equal(frontFace({ yaw: 180, pitch: 0 }), 'back')
  assert.equal(frontFace({ yaw: -450, pitch: 0 }), 'right', 'vueltas enteras no cambian la cara')
  assert.equal(frontFace({ yaw: 30, pitch: -90 }), 'top')
  assert.equal(frontFace({ yaw: 0, pitch: 90 }), 'bottom')
})

test('traer una cara al frente toma el giro mas corto; el anillo pasa al siguiente y al anterior', () => {
  assert.deepEqual(orientationForFace('right'), { yaw: -90, pitch: 0 })
  assert.deepEqual(orientationForFace('left'), { yaw: 90, pitch: 0 })
  assert.deepEqual(orientationForFace('left', { yaw: -270, pitch: 0 }), { yaw: -270, pitch: 0 }, 'ya esta de frente: no gira')
  assert.deepEqual(orientationForFace('front', { yaw: -270, pitch: 0 }), { yaw: -360, pitch: 0 }, '90 grados, no 270')
  assert.deepEqual(orientationForFace('top', { yaw: -90, pitch: 0 }), { yaw: -90, pitch: -90 })
  assert.deepEqual(orientationForFace('bottom', { yaw: 180, pitch: 0 }), { yaw: 180, pitch: 90 })
  for (const face of ['front', 'right', 'back', 'left', 'top', 'bottom'] as const) {
    assert.equal(frontFace(orientationForFace(face, { yaw: 37, pitch: 12 })), face, `${face} queda de frente`)
  }
  assert.deepEqual(rotateRing(INITIAL_ORIENTATION, 1), { yaw: -90, pitch: 0 })
  assert.equal(frontFace(rotateRing(INITIAL_ORIENTATION, 1)), 'right', 'siguiente = derecha')
  assert.equal(frontFace(rotateRing(INITIAL_ORIENTATION, -1)), 'left')
  assert.equal(frontFace(rotateRing({ yaw: 0, pitch: -90 }, 1)), 'right', 'desde arriba, el anillo vuelve al plano')
})

test('arrastre: umbral de 7 px antes de girar; horizontal gira el anillo, vertical inclina con limite', () => {
  assert.equal(isDrag(4, 4), false, 'un click con temblor no gira')
  assert.equal(isDrag(5, 5), true)
  assert.deepEqual(dragOrientation(INITIAL_ORIENTATION, 100, 0, 0.5), { yaw: 50, pitch: 0 })
  assert.deepEqual(dragOrientation(INITIAL_ORIENTATION, 0, 100, 0.5), { yaw: 0, pitch: -50 }, 'arrastrar hacia abajo muestra arriba')
  assert.equal(dragOrientation(INITIAL_ORIENTATION, 0, 10_000, 0.5).pitch, -90, 'nunca pasa de arriba')
  assert.equal(dragOrientation(INITIAL_ORIENTATION, 0, -10_000, 0.5).pitch, 90)
})

test('solo se usa la cara de frente, alineada y fuera de la vista general (D3, D5)', () => {
  const right = orientationForFace('right')
  assert.equal(isFaceInteractive('right', right, false), true)
  assert.equal(isFaceInteractive('front', right, false), false, 'la de al lado se ve pero no se usa')
  assert.equal(isFaceInteractive('right', { yaw: -80, pitch: 0 }, false), false, 'a mitad de giro, ninguna')
  assert.equal(isFaceInteractive('right', right, true), false, 'en la vista general, ninguna')
})

// Matrices de rotacion de CSS (Transforms 2; y hacia abajo): sirven para comprobar la geometria sin navegador.
type Vec = [number, number, number]
const rot = (axis: 'X' | 'Y' | 'Z', degrees: number, [x, y, z]: Vec): Vec => {
  const a = (degrees * Math.PI) / 180
  const c = Math.cos(a)
  const s = Math.sin(a)
  if (axis === 'X') return [x, c * y - s * z, s * y + c * z]
  if (axis === 'Y') return [c * x + s * z, y, -s * x + c * z]
  return [c * x - s * y, s * x + c * y, z]
}
/** Aplica una lista de transformaciones CSS (solo rotaciones; las traslaciones no cambian direcciones) a un vector. */
const applyRotations = (transform: string, v: Vec): Vec => {
  const steps = [...transform.matchAll(/rotate([XYZ])\((-?[\d.]+)deg\)/g)].map(m => [m[1] as 'X' | 'Y' | 'Z', Number(m[2])] as const)
  return steps.reduceRight<Vec>((acc, [axis, deg]) => rot(axis, deg, acc), v)
}
const close = (a: Vec, b: Vec): boolean => a.every((value, i) => Math.abs(value - b[i]) < 1e-9)

test('arriba y abajo se leen derechas desde cualquier giro (no quedan cabeza abajo)', () => {
  for (const yaw of [0, -90, 180, -180, 90, -270, 360]) {
    for (const face of ['top', 'bottom'] as const) {
      const orientation = orientationForFace(face, { yaw, pitch: 0 })
      const whole = `${cubeTransform(orientation, 800, 600, false)} ${faceTransform(face, 800, 600, orientation.yaw)}`
      assert.ok(close(applyRotations(whole, [0, 0, 1]), [0, 0, 1]), `${face} con yaw ${yaw}: mira a quien usa la app`)
      assert.ok(close(applyRotations(whole, [0, 1, 0]), [0, 1, 0]), `${face} con yaw ${yaw}: su "abajo" apunta hacia abajo`)
      assert.ok(close(applyRotations(whole, [1, 0, 0]), [1, 0, 0]), `${face} con yaw ${yaw}: no esta espejada`)
    }
  }
  for (const face of ['front', 'right', 'back', 'left'] as const) {
    const orientation = orientationForFace(face, { yaw: 37, pitch: 0 })
    const whole = `${cubeTransform(orientation, 800, 600, false)} ${faceTransform(face, 800, 600, orientation.yaw)}`
    assert.ok(close(applyRotations(whole, [0, 1, 0]), [0, 1, 0]) && close(applyRotations(whole, [0, 0, 1]), [0, 0, 1]), `${face} derecha y de frente`)
  }
})

test('transformaciones: la cara de frente queda en el plano de la pantalla (escala 1:1)', () => {
  assert.equal(faceTransform('front', 800, 600), 'rotateY(0deg) translateZ(400px)')
  assert.equal(faceTransform('left', 800, 600), 'rotateY(270deg) translateZ(400px)')
  assert.equal(faceTransform('top', 800, 600), 'rotateX(90deg) translateZ(300px) rotateZ(0deg)')
  assert.equal(faceTransform('bottom', 800, 600, 90), 'rotateX(-90deg) translateZ(300px) rotateZ(-90deg)')
  // A mitad de un giro (vista general), el techo y el piso giran de a 90 grados: siguen calzando en las aristas.
  assert.equal(faceTransform('top', 800, 600, -48), 'rotateX(90deg) translateZ(300px) rotateZ(-90deg)')
  assert.equal(faceTransform('top', 800, 600, 20), 'rotateX(90deg) translateZ(300px) rotateZ(0deg)')
  assert.equal(faceTransform('bottom', 800, 600, 0), 'rotateX(-90deg) translateZ(300px) rotateZ(0deg)', 'sin "-0deg"')
  assert.equal(cubeTransform(INITIAL_ORIENTATION, 800, 600, false), 'translateZ(-400px) rotateX(0deg) rotateY(0deg)', 'el frente vuelve a z = 0')
  assert.equal(cubeTransform({ yaw: 0, pitch: -90 }, 800, 600, false), 'translateZ(-300px) rotateX(-90deg) rotateY(0deg)', 'arriba: la profundidad es la mitad del alto')
  assert.match(cubeTransform(INITIAL_ORIENTATION, 800, 600, true), /scale\(0\.55\) rotateX\(-16deg\) rotateY\(-28deg\)/)
})

test('K2: el panel de frente y el enfocado son el mismo, sin rebote entre los dos', () => {
  const panelIds = ['p1', 'p2', 'p3']
  // Se pasa a cubo con el panel 2 enfocado y el 1 de frente: gana el foco (se trae el 2), y en el render siguiente,
  // con el 2 ya de frente, no hay nada que hacer (antes de decidir con el foco anterior, el 1 le volvia a robar el foco).
  assert.deepEqual(reconcileFrontAndFocus({ panelIds, focusedPanelId: 'p2', frontPanelId: 'p1', overview: false, focusMoved: true }), { kind: 'bring', panelId: 'p2' })
  assert.equal(reconcileFrontAndFocus({ panelIds, focusedPanelId: 'p2', frontPanelId: 'p2', overview: false, focusMoved: false }), null)
  // Gira el cubo (panel siguiente): la cara de frente pasa a ser la enfocada.
  assert.deepEqual(reconcileFrontAndFocus({ panelIds, focusedPanelId: 'p2', frontPanelId: 'p3', overview: false, focusMoved: false }), { kind: 'focus', panelId: 'p3' })
  assert.equal(reconcileFrontAndFocus({ panelIds, focusedPanelId: 'p3', frontPanelId: 'p3', overview: false, focusMoved: true }), null)
  // En la vista general nadie esta de frente: arrastrar no cambia el foco, pero un foco que llega de afuera trae su panel.
  assert.equal(reconcileFrontAndFocus({ panelIds, focusedPanelId: 'p3', frontPanelId: 'p1', overview: true, focusMoved: false }), null)
  assert.deepEqual(reconcileFrontAndFocus({ panelIds, focusedPanelId: 'p1', frontPanelId: 'p2', overview: true, focusMoved: true }), { kind: 'bring', panelId: 'p1' })
  // Arriba, abajo o una cara vacia de frente: el foco se queda donde estaba.
  assert.equal(reconcileFrontAndFocus({ panelIds, focusedPanelId: 'p2', frontPanelId: null, overview: false, focusMoved: false }), null)
  // Un foco fuera del anillo no se puede traer: gana la cara de frente.
  assert.deepEqual(reconcileFrontAndFocus({ panelIds, focusedPanelId: 'p9', frontPanelId: 'p1', overview: false, focusMoved: true }), { kind: 'focus', panelId: 'p1' })
})

test('K4: atajos 1 a 6 (paneles del anillo, arriba, abajo); cualquier otra tecla no es un atajo', () => {
  assert.deepEqual(['1', '2', '3', '4', '5', '6'].map(faceForShortcut), ['front', 'right', 'back', 'left', 'top', 'bottom'])
  for (const key of ['0', '7', '12', 'a', '', ' ', 'Escape', 'ArrowLeft']) assert.equal(faceForShortcut(key), null, key)
})

test('K4 (C5): un atajo no actua al escribir, con un dialogo abierto, con modificadores ni si alguien ya lo uso', () => {
  const base = { ctrlKey: false, altKey: false, metaKey: false, editing: false, modalOpen: false, defaultPrevented: false }
  assert.equal(isCubeKeyAllowed(base), true)
  for (const flag of ['ctrlKey', 'altKey', 'metaKey', 'editing', 'modalOpen', 'defaultPrevented'] as const) {
    assert.equal(isCubeKeyAllowed({ ...base, [flag]: true }), false, flag)
  }
})

test('K4: Escape sale de la vista general y de arriba o abajo (al panel de debajo); en el anillo no hace nada', () => {
  // Vista general a mitad de un giro: vuelve a la cara que estaba de frente, alineada.
  assert.deepEqual(escapeOrientation({ yaw: -100, pitch: 10 }, true), orientationForFace('right', { yaw: -100, pitch: 10 }))
  // Arriba, inclinado sobre el panel de atras (giro 180): vuelve a ese panel, plano.
  const fromTop = escapeOrientation(orientationForFace('top', { yaw: -180, pitch: 0 }), false)
  assert.ok(fromTop)
  assert.equal(frontFace(fromTop), 'back')
  assert.equal(fromTop.pitch, 0)
  const fromBottom = escapeOrientation(orientationForFace('bottom', { yaw: -90, pitch: 0 }), false)
  assert.ok(fromBottom)
  assert.equal(frontFace(fromBottom), frontFace({ yaw: -90, pitch: 0 }))
  assert.equal(fromBottom.pitch, 0)
  // En el anillo, la tecla queda libre (null).
  for (const face of ['front', 'right', 'back', 'left'] as const) assert.equal(escapeOrientation(orientationForFace(face), false), null, face)
})

test('M1: la velocidad al soltar sale de los ultimos 80 ms; si el puntero se detuvo antes, no hay inercia', () => {
  // 60 px a la derecha y 20 px abajo en 40 ms, y se suelta enseguida: 1,5 px/ms -> 0,525 grados/ms de giro.
  const throwSamples = [{ t: 1000, x: 0, y: 0 }, { t: 1020, x: 30, y: 10 }, { t: 1040, x: 60, y: 20 }]
  const velocity = releaseVelocity(throwSamples, 1045)
  assert.ok(Math.abs(velocity.yaw - 0.525) < 1e-9, String(velocity.yaw))
  assert.ok(Math.abs(velocity.pitch + 0.175) < 1e-9, String(velocity.pitch)) // hacia abajo inclina como al arrastrar
  assert.equal(hasInertia(velocity), true)
  // Mismo recorrido, pero se quedo quieto 200 ms antes de soltar: sin inercia.
  assert.deepEqual(releaseVelocity(throwSamples, 1240), { yaw: 0, pitch: 0 })
  assert.deepEqual(releaseVelocity([{ t: 0, x: 0, y: 0 }], 10), { yaw: 0, pitch: 0 })
  // Un lanzamiento brusco tiene tope.
  assert.equal(releaseVelocity([{ t: 0, x: 0, y: 0 }, { t: 10, x: 100, y: 0 }], 10).yaw, INERTIA_MAX_SPEED)
})

test('M1: la inercia frena sola, no pasa el tope de inclinacion y siempre termina alineada', () => {
  const step = inertiaStep({ yaw: 0, pitch: 0 }, { yaw: 0.5, pitch: 0 }, 1000 / 60)
  assert.ok(step.orientation.yaw > 0 && step.velocity.yaw < 0.5, 'avanza y frena')
  const atLimit = inertiaStep({ yaw: 0, pitch: 85 }, { yaw: 0, pitch: 1 }, 1000 / 60)
  assert.equal(atLimit.orientation.pitch, 90)
  assert.equal(atLimit.velocity.pitch, 0, 'en el tope la inclinacion se detiene')
  assert.equal(inertiaStep({ yaw: 0, pitch: 0 }, { yaw: 0.031, pitch: 0 }, 1000 / 60).done, true, 'por debajo del minimo, termina')
  // Soltar despacio a 21 grados: vuelve a la misma cara. Lanzar desde ahi a 0,525 grados/ms: llega a la siguiente.
  assert.deepEqual(inertiaRest({ yaw: 21, pitch: 0 }, { yaw: 0, pitch: 0 }), { yaw: 0, pitch: 0 })
  assert.deepEqual(inertiaRest({ yaw: 21, pitch: 0 }, { yaw: 0.525, pitch: 0 }), { yaw: 90, pitch: 0 })
  assert.deepEqual(inertiaRest({ yaw: -21, pitch: 0 }, { yaw: -0.525, pitch: 0 }), { yaw: -90, pitch: 0 })
  // El lanzamiento mas fuerte posible no da mas de una vuelta; y cualquier lanzamiento termina en una cara.
  for (const velocity of [{ yaw: INERTIA_MAX_SPEED, pitch: 0 }, { yaw: -INERTIA_MAX_SPEED, pitch: INERTIA_MAX_SPEED }, { yaw: 0.2, pitch: -0.7 }]) {
    const rest = inertiaRest({ yaw: 13, pitch: -7 }, velocity)
    assert.ok(Math.abs(rest.yaw) <= 360, JSON.stringify(rest))
    assert.equal(Math.abs(rest.yaw) % 90, 0, JSON.stringify(rest))
    assert.ok([-90, 0, 90].includes(rest.pitch), JSON.stringify(rest))
  }
})

test('M1: Escape primero reduce la cara ampliada; despues, lo de siempre', () => {
  const ring = orientationForFace('right')
  assert.deepEqual(escapeAction(ring, false, true), { kind: 'collapse' })
  assert.equal(escapeAction(ring, false, false), null)
  assert.deepEqual(escapeAction(ring, true, true), { kind: 'turn', orientation: escapeOrientation(ring, true) }, 'en la vista general no hay enfoque')
  const top = orientationForFace('top', ring)
  assert.deepEqual(escapeAction(top, false, false), { kind: 'turn', orientation: escapeOrientation(top, false) })
})
