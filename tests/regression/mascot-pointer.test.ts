// Fix 2026-12-08: clicks a traves de la mascota (src/renderer/src/mascot-pointer.ts). El pointerdown reenviado al
// contenedor volvia a pasar por el listener de captura de window y se reenviaba otra vez, hasta desbordar la pila (app
// real: 43 pointerdown al contenedor y 5 errores de JS por click sobre la zona de la mascota, encima del compositor).
// El contenedor falso imita al navegador: despachar en el contenedor vuelve a llamar al listener de captura de window.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createMascotPointerHandlers, type MascotPointerHandlers } from '../../src/renderer/src/mascot-pointer'

const RECT = { left: 1000, top: 700, right: 1220, bottom: 850, width: 220, height: 150 }
const CORNER = { clientX: RECT.left + 20, clientY: RECT.top + 15 } // dentro del rectangulo, fuera del cuerpo
const BODY = { clientX: RECT.left + RECT.width / 2, clientY: RECT.top + RECT.height * 0.52 } // centro del robot

type FakeEvent = Record<string, unknown> & { type: string; isTrusted: boolean; target: unknown }

function setup(below?: { focus?: () => void; dispatchEvent: (event: FakeEvent) => boolean }) {
  let handlers: MascotPointerHandlers
  let depth = 0
  const delivered: FakeEvent[] = []
  const child = { closest: () => null }
  const bubble = { closest: (selector: string) => (selector === '.mascot-q-bubble' ? bubble : null) }
  const classes = new Set<string>()
  const container = {
    style: { pointerEvents: '' },
    classList: { contains: (name: string) => classes.has(name) },
    getBoundingClientRect: () => RECT,
    contains: (node: unknown) => node === container || node === child || node === bubble,
    dispatchEvent(event: FakeEvent) {
      event.target = container
      depth++
      try {
        if (depth > 50) throw new RangeError('Maximum call stack size exceeded.')
        handlers.onPointerDown(event as never) // fase de captura en window, como el navegador
        delivered.push(event) // y despues le llega al contenedor (mascot-drag.js)
      } finally {
        depth--
      }
      return true
    }
  }
  const openQ: string[] = []
  const pointerEventsSeen: string[] = []
  handlers = createMascotPointerHandlers({
    container: () => container as never,
    openQ: () => { openQ.push('chat') },
    elementFromPoint: () => { pointerEventsSeen.push(container.style.pointerEvents); return (below ?? null) as never },
    createPointerDown: init => ({ type: 'pointerdown', ...init, isTrusted: false, target: null }) as never,
    createClick: init => ({ type: 'click', ...init, isTrusted: false, target: null }) as never
  })
  const real = (type: string, at: { clientX: number; clientY: number }, target: unknown = { closest: () => null }) =>
    ({ type, ...at, isTrusted: true, target, pointerId: 1, button: 0, buttons: 1, pointerType: 'mouse' }) as never
  return { handlers, container, child, bubble, classes, delivered, openQ, pointerEventsSeen, real }
}

test('un pointerdown real dentro de la zona le llega UNA vez al contenedor, sin recursion', () => {
  const s = setup()
  s.handlers.onPointerDown(s.real('pointerdown', CORNER))
  assert.equal(s.delivered.length, 1)
  assert.equal(s.delivered[0].isTrusted, false)
  assert.equal(s.delivered[0].clientX, CORNER.clientX)
  assert.equal(s.delivered[0].pointerId, 1)
})

test('no se reenvia: un pointerdown sintetico, uno que ya iba a la mascota, el del boton Q o uno fuera de la zona', () => {
  const s = setup()
  s.handlers.onPointerDown({ ...s.real('pointerdown', CORNER), isTrusted: false } as never)
  s.handlers.onPointerDown(s.real('pointerdown', CORNER, s.child))
  s.handlers.onPointerDown(s.real('pointerdown', CORNER, s.bubble))
  s.handlers.onPointerDown(s.real('pointerdown', { clientX: RECT.left - 5, clientY: RECT.top + 10 }))
  assert.equal(s.delivered.length, 0)
})

test('pointerup sin arrastre: sobre el cuerpo abre Q; fuera del cuerpo el click llega a lo de abajo', () => {
  const clicks: FakeEvent[] = []
  let focused = 0
  const below = { focus: () => { focused++ }, dispatchEvent: (event: FakeEvent) => { clicks.push(event); return true } }
  const s = setup(below)

  s.handlers.onPointerUp(s.real('pointerup', BODY))
  assert.deepEqual(s.openQ, ['chat'])
  assert.equal(clicks.length, 0)

  s.handlers.onPointerUp(s.real('pointerup', CORNER))
  assert.equal(clicks.length, 1)
  assert.equal(clicks[0].type, 'click')
  assert.equal(clicks[0].clientX, CORNER.clientX)
  assert.equal(focused, 1)
  assert.deepEqual(s.pointerEventsSeen, ['none'], 'mira debajo con la mascota transparente al puntero')
  assert.equal(s.container.style.pointerEvents, '', 'y la deja como estaba')

  s.handlers.onPointerUp(s.real('pointerup', BODY, s.bubble))
  s.handlers.onPointerUp(s.real('pointerup', CORNER, s.bubble))
  assert.deepEqual(s.openQ, ['chat'], 'el boton Q maneja su propio click: no abre Q por el cuerpo')
  assert.equal(clicks.length, 1, 'ni se reenvia')

  s.classes.add('mascot-dragging')
  s.handlers.onPointerUp(s.real('pointerup', CORNER))
  assert.equal(clicks.length, 1, 'tras un arrastre no hay click')
})

test('App.tsx usa el modulo con listeners de captura en window', () => {
  const app = fs.readFileSync(path.join(process.cwd(), 'src/renderer/src/App.tsx'), 'utf8')
  assert.match(app, /import \{ createMascotPointerHandlers \} from '\.\/mascot-pointer'/)
  assert.match(app, /createPointerDown: init => new PointerEvent\('pointerdown', init\)/)
  assert.match(app, /window\.addEventListener\('pointerdown', onPointerDown, true\)/)
  assert.match(app, /window\.addEventListener\('pointerup', onPointerUp, true\)/)
  assert.doesNotMatch(app, /function onWindowPointerDown/, 'no queda la copia vieja')
})
