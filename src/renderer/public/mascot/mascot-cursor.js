/**
 * mascot-cursor.js — Q en modo cursor.
 * Mientras Q ejecuta una herramienta, el robot se encoge hasta un punto de luz
 * y en su lugar nace un cristal (icosaedro de líneas, colores de Automan:
 * núcleo blanco, cian eléctrico, azul) que recorre toda la ventana rápido y
 * errático, con estela. Al terminar vuelve, estalla y el robot se rearma.
 *
 * Script global como los otros de public/mascot/ (lo inyecta App.tsx después
 * de mascot-drag.js). Expone window.MascotCursor = { start(), finish(), isActive() }.
 * La lógica (estados y movimiento) es createCursorEngine, sin DOM, con el
 * reloj y el azar inyectados; se exporta por module.exports para las pruebas
 * en Node (tests/regression/mascot-cursor.test.ts).
 * Con "reducir movimiento" del sistema (prefers-reduced-motion), no hay cursor.
 */
(function () {
  'use strict'

  var TIMING = {
    BIRTH_MS: 300,     // el robot se encoge y nace el cristal
    MIN_ROAM_MS: 1200, // una herramienta de 50 ms no es un parpadeo
    HOME_MS: 230,      // el viaje de vuelta al lugar del robot
    DEATH_MS: 220,     // el cristal se apaga mientras el robot se rearma
    TRAIL_MS: 240,     // largo de la estela
    MARGIN: 26         // el cursor no se pega al borde de la ventana
  }

  var easeOut = function (p) { return p >= 1 ? 1 : 1 - Math.pow(2, -10 * p) }

  /**
   * env: {
   *   random(): number en [0, 1)
   *   bounds(): { x0, y0, x1, y1 }   zona que recorre (la ventana menos el margen)
   *   origin(): { x, y }             donde está el robot (sigue al contenedor si lo arrastran)
   *   poi(rand): [x, y] | null       un punto de interés (el estado de la herramienta en el globo de Q)
   *   speed?: number                 multiplicador de velocidad (1 = normal)
   * }
   */
  function createCursorEngine(env) {
    var speed = env.speed || 1
    var rnd = function (a, b) { return a + env.random() * (b - a) }
    var S = {
      mode: 'off', // off | birth | roam | home | death
      x: 0, y: 0, v: 0, ang: 0, rotA: 0, rotB: 0, fade: 0,
      seg: null, t0: 0, minUntil: 0, cmdDone: false, trail: [], lastKind: ''
    }

    function clampB(x, y) {
      var b = env.bounds()
      return [Math.min(b.x1, Math.max(b.x0, x)), Math.min(b.y1, Math.max(b.y0, y))]
    }

    // ── Movimientos ──
    function segDash(now, tx, ty, dur) {
      if (tx === undefined) {
        var b = env.bounds()
        for (var k = 0; k < 10; k++) {
          tx = rnd(b.x0, b.x1); ty = rnd(b.y0, b.y1)
          if (Math.hypot(tx - S.x, ty - S.y) > 140) break
        }
      }
      return { kind: 'dash', x0: S.x, y0: S.y, x1: tx, y1: ty, t0: now, dur: (dur || rnd(85, 200)) / speed }
    }
    function segHover(now, long) {
      return { kind: 'hover', ax: S.x, ay: S.y, t0: now, dur: (long ? rnd(380, 900) : rnd(110, 480)) / speed, tw: 0, jx: 0, jy: 0 }
    }
    function segZig(now) {
      var pts = [], x = S.x, y = S.y, a = rnd(0, Math.PI * 2)
      var n = 3 + Math.floor(env.random() * 3)
      for (var i = 0; i < n; i++) {
        a += (env.random() < 0.5 ? 1 : -1) * rnd(1.6, 2.6)
        var d = rnd(30, 90)
        var c = clampB(x + Math.cos(a) * d, y + Math.sin(a) * d)
        x = c[0]; y = c[1]
        pts.push(c)
      }
      return { kind: 'zig', pts: pts, sx: S.x, sy: S.y, t0: now, step: rnd(40, 70) / speed }
    }
    function segOrbit(now) {
      var r = rnd(16, 38), a0 = rnd(0, Math.PI * 2)
      var c = clampB(S.x - Math.cos(a0) * r, S.y - Math.sin(a0) * r)
      return { kind: 'orbit', cx: c[0], cy: c[1], r: r, a0: a0, w: rnd(16, 28) * (env.random() < 0.5 ? -1 : 1), t0: now, dur: rnd(280, 620) / speed }
    }
    // Después de un tramo rápido: pausa con temblor, zigzag, giro u otro tramo.
    // Si no: a veces va al punto de interés (y se queda más), si no a cualquier lado.
    function nextSeg(now) {
      var s
      if (S.lastKind === 'dash' || S.lastKind === 'poi') {
        var r = env.random()
        s = r < 0.45 ? segHover(now, S.lastKind === 'poi') : r < 0.75 ? segZig(now) : r < 0.88 ? segOrbit(now) : segDash(now)
      } else {
        var p = env.random() < 0.28 ? env.poi(env.random) : null
        if (p) { p = clampB(p[0], p[1]); s = segDash(now, p[0], p[1]); s.poi = true } else s = segDash(now)
      }
      S.lastKind = s.poi ? 'poi' : s.kind
      return s
    }
    // Aplica el movimiento; true cuando terminó.
    function runSeg(s, now) {
      var p = Math.min(1, (now - s.t0) / (s.dur || 1))
      switch (s.kind) {
        case 'dash': {
          var e = easeOut(p)
          S.x = s.x0 + (s.x1 - s.x0) * e; S.y = s.y0 + (s.y1 - s.y0) * e
          return p >= 1
        }
        case 'hover': {
          if (now >= s.tw) { s.jx = rnd(-3.5, 3.5); s.jy = rnd(-3.5, 3.5); s.tw = now + rnd(30, 90) }
          S.x += (s.ax + s.jx - S.x) * 0.5; S.y += (s.ay + s.jy - S.y) * 0.5
          return p >= 1
        }
        case 'zig': {
          var k = Math.floor((now - s.t0) / s.step)
          if (k >= s.pts.length) { var l = s.pts[s.pts.length - 1]; S.x = l[0]; S.y = l[1]; return true }
          var from = k === 0 ? [s.sx, s.sy] : s.pts[k - 1], to = s.pts[k]
          var q = easeOut(((now - s.t0) - k * s.step) / s.step)
          S.x = from[0] + (to[0] - from[0]) * q; S.y = from[1] + (to[1] - from[1]) * q
          return false
        }
        case 'orbit': {
          var ang = s.a0 + s.w * ((now - s.t0) / 1000)
          S.x = s.cx + Math.cos(ang) * s.r; S.y = s.cy + Math.sin(ang) * s.r * 0.8
          return p >= 1
        }
      }
      return true
    }

    // ── Ciclo de vida ──
    // 'birth': nace (o renace mientras se apagaba); 'continue': ya estaba afuera y sigue.
    function start(now) {
      if (S.mode === 'off' || S.mode === 'death') {
        var o = env.origin()
        if (S.mode === 'off') { S.x = o.x; S.y = o.y; S.trail = []; S.fade = 0 }
        S.mode = 'birth'; S.t0 = now; S.minUntil = now + TIMING.MIN_ROAM_MS; S.cmdDone = false; S.seg = null; S.lastKind = ''
        return 'birth'
      }
      S.cmdDone = false
      if (S.mode === 'home') { S.mode = 'roam'; S.seg = null; S.lastKind = '' }
      return 'continue'
    }
    function finish() {
      if (S.mode === 'off' || S.mode === 'death') return false
      S.cmdDone = true
      return true
    }

    // Avanza un cuadro. Devuelve el evento del cuadro: 'roam' (salió a recorrer),
    // 'arrive' (volvió: el robot se rearma), 'off' (terminó) o null.
    function update(now, dt) {
      var px = S.x, py = S.y, event = null
      switch (S.mode) {
        case 'birth':
          S.fade = Math.max(S.fade, Math.min(1, (now - S.t0) / TIMING.BIRTH_MS))
          if (now - S.t0 >= TIMING.BIRTH_MS) {
            S.mode = 'roam'; S.fade = 1; S.seg = segDash(now); S.lastKind = 'dash'; event = 'roam'
          }
          break
        case 'roam':
          if (S.cmdDone && now >= S.minUntil && (!S.seg || S.seg.kind !== 'zig')) {
            var o = env.origin()
            S.mode = 'home'; S.seg = segDash(now, o.x, o.y, TIMING.HOME_MS)
          } else if (!S.seg || runSeg(S.seg, now)) {
            S.seg = nextSeg(now)
          }
          if (S.mode === 'roam') { var c = clampB(S.x, S.y); S.x = c[0]; S.y = c[1] }
          break
        case 'home': {
          var h = env.origin(); S.seg.x1 = h.x; S.seg.y1 = h.y
          if (runSeg(S.seg, now)) { S.mode = 'death'; S.t0 = now; S.seg = null; event = 'arrive' }
          break
        }
        case 'death':
          S.fade = Math.max(0, 1 - (now - S.t0) / TIMING.DEATH_MS)
          if (S.fade <= 0) { S.mode = 'off'; S.trail = []; event = 'off' }
          break
      }
      var dx = S.x - px, dy = S.y - py
      var v = dt > 0 ? Math.hypot(dx, dy) / dt : 0
      S.v += (v - S.v) * 0.35
      if (v > 0.05) S.ang = Math.atan2(dy, dx)
      S.rotA += dt * 0.004 * (1 + S.v * 1.6)
      S.rotB += dt * 0.0027 * (1 + S.v * 1.1)
      if (S.mode === 'birth' || S.mode === 'roam' || S.mode === 'home') S.trail.push({ x: S.x, y: S.y, t: now })
      while (S.trail.length && now - S.trail[0].t > TIMING.TRAIL_MS) S.trail.shift()
      return event
    }

    return { state: S, start: start, finish: finish, update: update }
  }

  if (typeof module !== 'undefined' && module.exports) module.exports = { createCursorEngine: createCursorEngine, TIMING: TIMING }
  if (typeof window === 'undefined' || typeof document === 'undefined') return

  // ── Capa de dibujo (solo en la app) ──
  var COL = { core: [255, 255, 255], cyan: [111, 246, 255], blue: [42, 123, 255] }
  var rgba = function (c, a) { return 'rgba(' + c[0] + ',' + c[1] + ',' + c[2] + ',' + a + ')' }
  var mix = function (a, b, t) { return [0, 1, 2].map(function (i) { return Math.round(a[i] + (b[i] - a[i]) * t) }) }
  var easeIn = function (p) { return p * p * p }

  var PHI = (1 + Math.sqrt(5)) / 2
  var VERTS = [[-1, PHI, 0], [1, PHI, 0], [-1, -PHI, 0], [1, -PHI, 0], [0, -1, PHI], [0, 1, PHI], [0, -1, -PHI], [0, 1, -PHI], [PHI, 0, -1], [PHI, 0, 1], [-PHI, 0, -1], [-PHI, 0, 1]]
    .map(function (v) { var l = Math.hypot(v[0], v[1], v[2]); return v.map(function (x) { return x / l }) })
  var EDGES = []
  for (var i = 0; i < 12; i++) for (var j = i + 1; j < 12; j++) {
    if (Math.hypot(VERTS[i][0] - VERTS[j][0], VERTS[i][1] - VERTS[j][1], VERTS[i][2] - VERTS[j][2]) < 1.2) EDGES.push([i, j])
  }

  var W = 0, H = 0, layer = null, ctx = null, raf = 0, last = 0
  var sparks = [], rings = []
  var reduce = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null

  function container() { return document.querySelector('.mascot-container') }
  function origin() {
    var el = container()
    if (!el) return { x: W / 2, y: H / 2 }
    var r = el.getBoundingClientRect()
    return { x: r.left + r.width * 0.5, y: r.top + r.height * 0.42 }
  }
  function bounds() {
    var m = TIMING.MARGIN
    return { x0: m, y0: m, x1: Math.max(m + 1, W - m), y1: Math.max(m + 1, H - m) }
  }
  // Punto de interés: el estado de la herramienta en el globo de Q (o su composer), si está a la vista.
  function poi(rand) {
    var el = document.querySelector('.q-drawer .live-status-line') || document.querySelector('.q-drawer .composer')
    if (!el) return null
    var r = el.getBoundingClientRect()
    if (r.width < 30 || r.height < 8) return null
    return [r.left + 14 + rand() * (r.width - 28), r.top + 4 + rand() * (r.height - 8)]
  }

  var engine = createCursorEngine({ random: Math.random, bounds: bounds, origin: origin, poi: poi })
  var S = engine.state

  function fit() {
    if (!layer) return
    var d = Math.min(window.devicePixelRatio || 1, 2)
    W = window.innerWidth; H = window.innerHeight
    layer.width = Math.round(W * d); layer.height = Math.round(H * d)
    ctx.setTransform(d, 0, 0, d, 0, 0)
  }
  function ensureLayer() {
    if (layer && layer.isConnected) return
    layer = document.createElement('canvas')
    layer.id = 'mascot-cursor-layer'
    layer.setAttribute('aria-hidden', 'true')
    document.body.appendChild(layer)
    ctx = layer.getContext('2d')
    fit()
  }
  window.addEventListener('resize', fit)

  function implode(o, now) {
    for (var k = 0; k < 18; k++) {
      var a = k / 18 * Math.PI * 2 + (Math.random() - 0.5) * 0.3, r = 55 + Math.random() * 40
      sparks.push({ kind: 'in', x0: o.x + Math.cos(a) * r, y0: o.y + Math.sin(a) * r * 0.8, x1: o.x, y1: o.y, t0: now + Math.random() * 60, dur: 240 })
    }
  }
  function burst(x, y, now) {
    for (var k = 0; k < 18; k++) {
      sparks.push({ kind: 'out', x0: x, y0: y, a: k / 18 * Math.PI * 2 + (Math.random() - 0.5) * 0.4, dist: 45 + Math.random() * 45, t0: now, dur: 260 + Math.random() * 120 })
    }
    rings.push({ x: x, y: y, t0: now, dur: 420, r0: 4, r1: 46 })
  }

  function drawGlow(x, y, R, a, ang, st) {
    ctx.save(); ctx.translate(x, y); ctx.rotate(ang); ctx.scale(st, 1 / Math.sqrt(st))
    var g = ctx.createRadialGradient(0, 0, 0, 0, 0, R)
    g.addColorStop(0, rgba(COL.core, 0.95 * a)); g.addColorStop(0.22, rgba(COL.cyan, 0.55 * a))
    g.addColorStop(0.55, rgba(COL.blue, 0.18 * a)); g.addColorStop(1, rgba(COL.blue, 0))
    ctx.fillStyle = g; ctx.beginPath(); ctx.arc(0, 0, R, 0, Math.PI * 2); ctx.fill(); ctx.restore()
  }
  function drawCrystal(x, y, R, a, rotA, rotB) {
    var ca = Math.cos(rotA), sa = Math.sin(rotA), cb = Math.cos(rotB), sb = Math.sin(rotB)
    var P = VERTS.map(function (v) {
      var x1 = v[0] * ca + v[2] * sa, z1 = -v[0] * sa + v[2] * ca
      var y2 = v[1] * cb - z1 * sb, z2 = v[1] * sb + z1 * cb
      var k = 3 / (3 - z2)
      return [x + x1 * R * k, y + y2 * R * k, z2]
    })
    ctx.lineWidth = 1.25; ctx.shadowColor = rgba(COL.cyan, 1); ctx.shadowBlur = 8
    EDGES.forEach(function (e) {
      var front = (P[e[0]][2] + P[e[1]][2]) / 2 > 0
      ctx.strokeStyle = rgba(front ? COL.cyan : COL.blue, (front ? 0.95 : 0.4) * a)
      ctx.beginPath(); ctx.moveTo(P[e[0]][0], P[e[0]][1]); ctx.lineTo(P[e[1]][0], P[e[1]][1]); ctx.stroke()
    })
    ctx.shadowBlur = 0; ctx.fillStyle = rgba(COL.core, 0.9 * a)
    P.forEach(function (p) { if (p[2] > 0) { ctx.beginPath(); ctx.arc(p[0], p[1], 1.3, 0, Math.PI * 2); ctx.fill() } })
  }
  function trailAt(now, age) {
    for (var k = S.trail.length - 1; k >= 0; k--) if (now - S.trail[k].t >= age) return S.trail[k]
    return null
  }

  function draw(now) {
    ctx.clearRect(0, 0, W, H)
    ctx.globalCompositeOperation = 'lighter'
    ctx.lineCap = 'round'
    if (S.fade > 0) {
      for (var k = 1; k < S.trail.length; k++) {
        var a = S.trail[k - 1], b = S.trail[k]
        var q = Math.max(0, 1 - (now - b.t) / TIMING.TRAIL_MS)
        if (q <= 0) continue
        ctx.strokeStyle = rgba(mix(COL.blue, COL.cyan, q), Math.pow(q, 1.4) * 0.85 * S.fade)
        ctx.lineWidth = 1 + q * 6
        ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke()
        if (q > 0.6) {
          ctx.strokeStyle = rgba(COL.core, (q - 0.6) * 1.6 * S.fade); ctx.lineWidth = 1.2
          ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke()
        }
      }
      if (S.v > 0.8) for (var e = 1; e <= 3; e++) {
        var p = trailAt(now, e * 30)
        if (p) drawCrystal(p.x, p.y, 9.5, (0.32 / e) * S.fade, S.rotA - e * 0.25, S.rotB - e * 0.2)
      }
      drawGlow(S.x, S.y, 24 + Math.sin(now * 0.02) * 3, S.fade, S.ang, 1 + Math.min(S.v * 0.35, 1.6))
      drawCrystal(S.x, S.y, (9.5 + Math.sin(now * 0.03) * 0.8) * (0.4 + 0.6 * S.fade), S.fade, S.rotA, S.rotB)
      ctx.fillStyle = rgba(COL.core, S.fade)
      ctx.beginPath(); ctx.arc(S.x, S.y, 2.2, 0, Math.PI * 2); ctx.fill()
    }
    sparks = sparks.filter(function (s) {
      var p = (now - s.t0) / s.dur
      if (p < 0) return true
      if (p >= 1) return false
      var x, y, tx, ty, al
      if (s.kind === 'in') {
        var e1 = easeIn(p), e2 = easeIn(Math.max(0, p - 0.18))
        x = s.x0 + (s.x1 - s.x0) * e1; y = s.y0 + (s.y1 - s.y0) * e1
        tx = s.x0 + (s.x1 - s.x0) * e2; ty = s.y0 + (s.y1 - s.y0) * e2; al = 0.4 + 0.6 * p
      } else {
        var o1 = easeOut(p), o2 = easeOut(Math.max(0, p - 0.12))
        x = s.x0 + Math.cos(s.a) * s.dist * o1; y = s.y0 + Math.sin(s.a) * s.dist * o1
        tx = s.x0 + Math.cos(s.a) * s.dist * o2; ty = s.y0 + Math.sin(s.a) * s.dist * o2; al = 1 - p
      }
      ctx.strokeStyle = rgba(COL.cyan, al); ctx.lineWidth = 1.6
      ctx.beginPath(); ctx.moveTo(tx, ty); ctx.lineTo(x, y); ctx.stroke()
      ctx.fillStyle = rgba(COL.core, al); ctx.beginPath(); ctx.arc(x, y, 1.4, 0, Math.PI * 2); ctx.fill()
      return true
    })
    rings = rings.filter(function (r) {
      var p = (now - r.t0) / r.dur
      if (p >= 1) return false
      var rad = r.r0 + (r.r1 - r.r0) * easeOut(p)
      ctx.strokeStyle = rgba(COL.cyan, (1 - p) * 0.8); ctx.lineWidth = 0.5 + 2 * (1 - p)
      ctx.beginPath(); ctx.arc(r.x, r.y, rad, 0, Math.PI * 2); ctx.stroke()
      ctx.strokeStyle = rgba(COL.core, (1 - p) * 0.5); ctx.lineWidth = 0.8
      ctx.beginPath(); ctx.arc(r.x, r.y, rad * 0.7, 0, Math.PI * 2); ctx.stroke()
      return true
    })
    ctx.globalCompositeOperation = 'source-over'
  }

  // El bucle corre solo mientras hay algo que mostrar.
  function frame(now) {
    var dt = last ? Math.min(50, now - last) : 16
    last = now
    var event = engine.update(now, dt)
    var box = container()
    if (event === 'roam') rings.push({ x: S.x, y: S.y, t0: now, dur: 380, r0: 6, r1: 40 })
    if (event === 'arrive') { if (box) box.classList.remove('q-cursor'); burst(S.x, S.y, now) }
    draw(now)
    if (S.mode === 'off' && !sparks.length && !rings.length) {
      ctx.clearRect(0, 0, W, H)
      raf = 0; last = 0
      return
    }
    raf = window.requestAnimationFrame(frame)
  }
  function loop() { if (!raf) raf = window.requestAnimationFrame(frame) }

  window.MascotCursor = {
    start: function () {
      if (reduce && reduce.matches) return false
      var now = window.performance.now()
      ensureLayer()
      if (engine.start(now) === 'birth') {
        var box = container()
        if (box) box.classList.add('q-cursor')
        implode(origin(), now)
      }
      loop()
      return true
    },
    finish: function () { return engine.finish() },
    isActive: function () { return S.mode !== 'off' }
  }
})()
