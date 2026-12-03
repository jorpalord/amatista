// Q3, Q en modo cursor (docs/_experiments/cubic-interface/Q3.md): mientras Q ejecuta una herramienta, la mascota
// se vuelve un cursor de luz que recorre la ventana rapido y erratico. Protege:
// (1) el ciclo: nace en el robot, recorre, vuelve al robot (aunque lo hayan arrastrado) y se apaga, un evento por paso;
// (2) el minimo: una herramienta corta no es un parpadeo (1,2 s afuera);
// (3) la ventana: nunca sale de la zona (ni con saltos de reloj ni con la ventana achicada);
// (4) lo erratico: tramos rapidos, pausas con temblor, zigzags y giros, y visita el estado de la herramienta;
// (5) la reentrada: otra herramienta mientras vuelve o se apaga lo retoma, sin duplicar;
// (6) la capa real (mascot-cursor.js entero, con un DOM falso): la clase del robot, una sola capa, el bucle que se
//     detiene, y "reducir movimiento" sin cursor;
// (7) el enganche: App.tsx lo inyecta y lo conecta al estado 'working'; el CSS no tapa clicks ni dialogos.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { createCursorEngine, TIMING } from '../../src/renderer/public/mascot/mascot-cursor.js'

const SRC = path.resolve('src/renderer/public/mascot/mascot-cursor.js')

function seeded(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

type Box = { x0: number; y0: number; x1: number; y1: number }
function makeEngine(seed: number, opts: { box?: Box; origin?: { x: number; y: number }; poi?: [number, number] | null } = {}) {
  const env = {
    box: opts.box ?? { x0: 26, y0: 26, x1: 1254, y1: 774 },
    origin: opts.origin ?? { x: 1100, y: 700 },
    poi: opts.poi === undefined ? null : opts.poi
  }
  const engine = createCursorEngine({
    random: seeded(seed),
    bounds: () => env.box,
    origin: () => env.origin,
    poi: () => env.poi
  })
  return { engine, env }
}

/** Avanza en cuadros de `dt` ms hasta `until`; devuelve los eventos y las muestras (t, x, y, modo, tipo de movimiento). */
function run(engine: ReturnType<typeof makeEngine>['engine'], from: number, until: number, dt = 16) {
  const events: Array<{ t: number; event: string }> = []
  const samples: Array<{ t: number; x: number; y: number; mode: string; kind: string | null; lastKind: string }> = []
  for (let t = from + dt; t <= until; t += dt) {
    const event = engine.update(t, dt)
    if (event) events.push({ t, event })
    const s = engine.state
    samples.push({ t, x: s.x, y: s.y, mode: s.mode, kind: s.seg ? s.seg.kind : null, lastKind: s.lastKind })
  }
  return { events, samples }
}

test('ciclo: nace en el robot, recorre, vuelve y se apaga; una herramienta corta dura el minimo', () => {
  const { engine, env } = makeEngine(1)
  assert.equal(engine.start(0), 'birth')
  assert.equal(engine.state.mode, 'birth')
  assert.deepEqual([engine.state.x, engine.state.y], [env.origin.x, env.origin.y], 'nace donde esta el robot')
  const a = run(engine, 0, 290)
  assert.deepEqual(a.events, [], 'nada antes de 300 ms')
  assert.ok(a.samples.every(s => s.mode === 'birth'))
  const b = run(engine, 290, 400)
  assert.deepEqual(b.events.map(e => e.event), ['roam'])
  assert.ok(b.events[0].t >= TIMING.BIRTH_MS && b.events[0].t < TIMING.BIRTH_MS + 20)
  assert.equal(engine.finish(), true, 'la herramienta termino a los 400 ms')
  const c = run(engine, 400, 1190)
  assert.ok(c.samples.every(s => s.mode === 'roam'), 'sigue afuera hasta el minimo de 1,2 s')
  // Arrancan la vuelta y, a mitad del viaje, arrastran al robot: llega al lugar nuevo.
  let t = 1190
  while (engine.state.mode !== 'home' && t < 4000) { t += 16; engine.update(t, 16) }
  assert.equal(engine.state.mode, 'home')
  t += 16; engine.update(t, 16)
  env.origin = { x: 300, y: 500 }
  const d = run(engine, t, 4000)
  assert.deepEqual(d.events.map(e => e.event), ['arrive', 'off'], JSON.stringify(d.events))
  const arrive = d.events[0].t
  assert.ok(arrive >= TIMING.MIN_ROAM_MS, `volvio a los ${arrive} ms`)
  assert.ok(arrive <= TIMING.MIN_ROAM_MS + 4 * 70 * 5 + TIMING.HOME_MS + 50, `volvio sin demorar de mas (${arrive} ms)`)
  const atArrive = d.samples.find(s => s.t === arrive)!
  assert.ok(Math.hypot(atArrive.x - 300, atArrive.y - 500) < 1, 'llega al robot, aunque lo hayan movido')
  assert.ok(d.events[1].t - arrive >= TIMING.DEATH_MS - 16 && d.events[1].t - arrive <= TIMING.DEATH_MS + 32, 'se apaga en ~220 ms')
  assert.equal(engine.state.mode, 'off')
  assert.equal(engine.state.trail.length, 0)
  assert.equal(engine.finish(), false, 'terminar apagado no hace nada')
})

test('nunca sale de la zona: 12 semillas x 20 s, saltos de reloj y la ventana achicada', () => {
  for (let seed = 1; seed <= 12; seed++) {
    const { engine, env } = makeEngine(seed, { poi: [640, 760] })
    engine.start(0)
    const { samples } = run(engine, 0, 20000)
    const roam = samples.filter(s => s.mode === 'roam')
    assert.ok(roam.length > 1000)
    for (const s of roam) {
      assert.ok(s.x >= env.box.x0 && s.x <= env.box.x1 && s.y >= env.box.y0 && s.y <= env.box.y1, `semilla ${seed}: (${s.x}, ${s.y}) a los ${s.t} ms`)
      assert.ok(Number.isFinite(s.x) && Number.isFinite(s.y))
    }
    // La ventana se minimiza 5 s (sin cuadros) y vuelve; y despues la achican.
    let t = 20000 + 5000
    engine.update(t, 50)
    env.box = { x0: 26, y0: 26, x1: 600, y1: 400 }
    for (let k = 0; k < 400; k++) {
      t += 16
      engine.update(t, 16)
      const s = engine.state
      if (s.mode === 'roam') assert.ok(s.x >= 26 && s.x <= 600 && s.y >= 26 && s.y <= 400, `semilla ${seed}, achicada: (${s.x}, ${s.y})`)
    }
  }
})

test('erratico: tramos rapidos, pausas con temblor, zigzags, giros y visitas al estado de la herramienta', () => {
  const poi: [number, number] = [640, 740]
  const kinds = new Set<string>()
  let fastest = 0, sharpTurns = 0, poiVisits = 0, hoverJitter = 0
  for (let seed = 1; seed <= 6; seed++) {
    const { engine } = makeEngine(seed, { poi })
    engine.start(0)
    const { samples } = run(engine, 0, 20000)
    const roam = samples.filter(s => s.mode === 'roam')
    let prev: { x: number; y: number } | null = null, prevDir: number | null = null
    let wasPoi = false
    for (const s of roam) {
      if (s.kind) kinds.add(s.kind)
      if (s.lastKind === 'poi' && !wasPoi) poiVisits++
      wasPoi = s.lastKind === 'poi'
      if (prev) {
        const dx = s.x - prev.x, dy = s.y - prev.y, dist = Math.hypot(dx, dy)
        fastest = Math.max(fastest, dist / 16)
        if (dist > 2) {
          const dir = Math.atan2(dy, dx)
          if (prevDir !== null) {
            let turn = Math.abs(dir - prevDir)
            if (turn > Math.PI) turn = 2 * Math.PI - turn
            if (turn > Math.PI / 2) sharpTurns++
          }
          prevDir = dir
        }
        if (s.kind === 'hover' && dist > 0.3 && dist < 8) hoverJitter++
      }
      prev = s
    }
    // Llega cerca del estado de la herramienta en alguna visita.
    assert.ok(roam.some(s => Math.hypot(s.x - poi[0], s.y - poi[1]) < 4), `semilla ${seed}: nunca llego al punto de interes`)
  }
  assert.deepEqual([...kinds].sort(), ['dash', 'hover', 'orbit', 'zig'])
  assert.ok(fastest > 4, `rapido: ${fastest.toFixed(2)} px/ms (mas de 4.000 px/s)`)
  assert.ok(sharpTurns > 60, `quiebres bruscos: ${sharpTurns}`)
  assert.ok(poiVisits >= 6, `visitas al estado de la herramienta: ${poiVisits}`)
  assert.ok(hoverJitter > 100, `temblor en las pausas: ${hoverJitter}`)
})

test('reentrada: otra herramienta mientras vuelve o se apaga lo retoma, sin duplicar', () => {
  const { engine } = makeEngine(3)
  assert.equal(engine.start(0), 'birth')
  assert.equal(engine.start(100), 'continue', 'dos starts seguidos no lo hacen nacer dos veces')
  run(engine, 0, 600)
  assert.equal(engine.start(600), 'continue')
  engine.finish()
  // Espera a que este volviendo y le llega otra herramienta.
  let t = 600
  while (engine.state.mode !== 'home' && t < 20000) { t += 16; engine.update(t, 16) }
  assert.equal(engine.state.mode, 'home')
  assert.equal(engine.start(t), 'continue')
  assert.equal(engine.state.mode, 'roam', 'vuelve a recorrer')
  const r = run(engine, t, t + 3000)
  assert.deepEqual(r.events, [], 'sin terminar no vuelve ni se apaga')
  t += 3000
  engine.finish()
  while (engine.state.mode !== 'death' && t < 30000) { t += 16; engine.update(t, 16) }
  assert.equal(engine.state.mode, 'death')
  assert.equal(engine.start(t), 'birth', 'mientras se apaga: renace (el robot se vuelve a encoger)')
  const r2 = run(engine, t, t + 400)
  assert.deepEqual(r2.events.map(e => e.event), ['roam'])
})

test('la estela guarda solo los ultimos 240 ms', () => {
  const { engine } = makeEngine(5)
  engine.start(0)
  const { samples } = run(engine, 0, 5000)
  const last = samples[samples.length - 1].t
  const trail = engine.state.trail
  assert.ok(trail.length > 5)
  assert.ok(trail.every((p: { t: number }) => last - p.t <= TIMING.TRAIL_MS), `estela de ${last - trail[0].t} ms`)
  assert.ok(last - trail[0].t >= TIMING.TRAIL_MS - 16, 'y no menos')
})

// ---- La capa real: el archivo entero en un contexto con un DOM falso ----
function loadInFakeDom(opts: { reduce?: boolean } = {}) {
  const classes = new Set<string>()
  const appended: Array<{ id: string }> = []
  let rafCallback: ((t: number) => void) | null = null
  let rafCalls = 0
  let now = 1000
  const ctx = new Proxy({} as Record<string | symbol, unknown>, {
    get: (target, key) => (key in target ? target[key] : key === 'createRadialGradient' ? () => ({ addColorStop() {} }) : () => undefined),
    set: (target, key, value) => { target[key] = value; return true }
  })
  const container = {
    classList: { add: (c: string) => { classes.add(c) }, remove: (c: string) => { classes.delete(c) }, contains: (c: string) => classes.has(c) },
    getBoundingClientRect: () => ({ left: 900, top: 600, width: 220, height: 150 })
  }
  const document = {
    querySelector: (selector: string) => (selector === '.mascot-container' ? container : null),
    createElement: () => ({ id: '', isConnected: true, width: 0, height: 0, setAttribute() {}, getContext: () => ctx }),
    body: { appendChild: (el: { id: string }) => { appended.push(el) } }
  }
  const window: Record<string, unknown> = {
    innerWidth: 1280, innerHeight: 800, devicePixelRatio: 1,
    matchMedia: (query: string) => ({ matches: Boolean(opts.reduce) && query.includes('reduced-motion') }),
    addEventListener() {},
    performance: { now: () => now },
    requestAnimationFrame: (cb: (t: number) => void) => { rafCallback = cb; rafCalls++; return rafCalls }
  }
  vm.runInNewContext(fs.readFileSync(SRC, 'utf8'), { window, document, Math, console })
  const api = window.MascotCursor as { start(): boolean; finish(): boolean; isActive(): boolean }
  const tick = (ms: number) => { now += ms; const cb = rafCallback; rafCallback = null; if (cb) cb(now) }
  return { api, classes, appended, tick, looping: () => rafCallback !== null, getNow: () => now }
}

test('capa real: encoge al robot, una sola capa, vuelve y el bucle se detiene', () => {
  const dom = loadInFakeDom()
  assert.equal(typeof dom.api?.start, 'function', 'expone window.MascotCursor')
  assert.equal(dom.api.isActive(), false)
  assert.equal(dom.looping(), false, 'sin cursor no hay bucle')
  assert.equal(dom.api.start(), true)
  assert.ok(dom.classes.has('q-cursor'), 'el robot se encoge (clase q-cursor en el contenedor)')
  assert.deepEqual(dom.appended.map(el => el.id), ['mascot-cursor-layer'])
  assert.ok(dom.api.isActive() && dom.looping())
  for (let k = 0; k < 120; k++) dom.tick(16)
  assert.ok(dom.classes.has('q-cursor') && dom.api.isActive(), 'sigue afuera mientras la herramienta corre')
  dom.api.finish()
  let k = 0
  while (dom.classes.has('q-cursor') && k++ < 400) dom.tick(16)
  assert.ok(!dom.classes.has('q-cursor'), 'el robot se rearma al volver')
  while (dom.looping() && k++ < 800) dom.tick(16)
  assert.equal(dom.looping(), false, 'el bucle se detiene (no queda dibujando)')
  assert.equal(dom.api.isActive(), false)
  // Otra herramienta: reusa la capa.
  assert.equal(dom.api.start(), true)
  assert.ok(dom.classes.has('q-cursor'))
  assert.equal(dom.appended.length, 1, 'una sola capa')
})

test('capa real: con "reducir movimiento" no hay cursor', () => {
  const dom = loadInFakeDom({ reduce: true })
  assert.equal(dom.api.start(), false)
  assert.equal(dom.classes.size, 0, 'el robot no se toca')
  assert.equal(dom.appended.length, 0, 'sin capa')
  assert.equal(dom.looping(), false, 'sin bucle')
  assert.equal(dom.api.isActive(), false)
})

test('enganche: App.tsx lo inyecta y lo conecta a working; el CSS no tapa clicks ni dialogos', () => {
  const app = fs.readFileSync(path.resolve('src/renderer/src/App.tsx'), 'utf8')
  assert.match(app, /loadNext\(\[[^\]]*'mascot\/mascot-drag\.js', 'mascot\/mascot-cursor\.js'\]\)/)
  assert.match(app, /if \(qMascotState === 'working'\) window\.MascotCursor\?\.start\(\)\s*\n\s*else window\.MascotCursor\?\.finish\(\)/)
  const css = fs.readFileSync(path.resolve('src/renderer/src/assets/main.css'), 'utf8')
  const layer = /#mascot-cursor-layer \{([^}]*)\}/.exec(css)?.[1] ?? ''
  assert.match(layer, /position: fixed/)
  assert.match(layer, /pointer-events: none/)
  const z = Number(/z-index: (\d+)/.exec(layer)?.[1])
  assert.ok(z > 35 && z < 80, `z-index ${z}: sobre la mascota (35) y bajo el fondo de los dialogos (80)`)
  assert.match(css, /\.mascot-container\.q-cursor #mascot-canvas \{[^}]*transform: scale\(\.04\)[^}]*opacity: 0/)
  assert.doesNotMatch(css, /\.mascot-container\.q-cursor \.mascot-q-bubble \{[^}]*(display: none|opacity: 0|visibility: hidden)/, 'el boton Q sigue a la vista')
})
