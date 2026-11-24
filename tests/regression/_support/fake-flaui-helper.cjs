// Helper de UI Automation FALSO (E5.6): el mismo protocolo NDJSON que resources/flaui-helper/Program.cs, sobre ventanas
// simuladas en un archivo JSON (FAKE_FLAUI_STATE) que la prueba cambia entre pasos -- por ejemplo, mientras el dialogo
// de aprobacion esta abierto. Registra cada clic y cada tipeo en ese mismo archivo, asi la prueba ve QUE se toco.
//
// Estado: { foreground, windows: [{ handle, title, pid, processName, elements: [{ automationId, name, controlType,
//           value?, isPassword?, onClick?: { automationId, value } }] }], clicks: [], typed: [],
//           blockActivation?: true, stealFocusAfterChars?: n, stealFocusTo?: handle }
'use strict'
const fs = require('node:fs')
const readline = require('node:readline')

const stateFile = process.env.FAKE_FLAUI_STATE
const load = () => JSON.parse(fs.readFileSync(stateFile, 'utf8'))
const save = state => fs.writeFileSync(stateFile, JSON.stringify(state, null, 2))
const lower = value => String(value ?? '').toLowerCase()

const describeWindow = w => ({ handle: w.handle, title: w.title, pid: w.pid, processName: w.processName })
const describeElement = el => ({ automationId: el.automationId ?? '', name: el.name ?? '', controlType: el.controlType ?? '', className: '', x: 0, y: 0, width: 10, height: 10 })
const describeList = els => els.slice(0, 20).map(el => `${el.controlType}: "${el.name}" (automationId=${el.automationId ?? ''})`)
const describeWindows = ws => ws.slice(0, 20).map(w => `"${w.title}" (${w.processName})`)

function findWindows(state, fragment) {
  const exact = state.windows.filter(w => lower(w.title).trim() === lower(fragment).trim())
  if (exact.length) return exact
  return state.windows.filter(w => lower(w.title).includes(lower(fragment)))
}

// Mismo criterio que FindCandidates: nombre exacto primero, si no, el que lo contiene.
function findCandidates(win, criteria) {
  let els = win.elements
  if (criteria.automationId !== undefined) els = els.filter(el => el.automationId === criteria.automationId)
  if (criteria.name === undefined) return els
  const named = els.filter(el => el.name)
  const exact = named.filter(el => lower(el.name) === lower(criteria.name))
  return exact.length ? exact : named.filter(el => lower(el.name).includes(lower(criteria.name)))
}

const changed = (id, reason, detail) => ({ id, ok: true, status: 'target_changed', reason, detail })

/** Igual que ResolveApprovedTarget + Activate del helper real. */
function approvedTarget(state, id, req) {
  const t = req.target
  const win = state.windows.find(w => w.handle === t.windowHandle)
  if (!win) return { fail: changed(id, 'window_closed', 'La ventana aprobada ya no existe.') }
  if (win.pid !== t.pid) return { fail: changed(id, 'window_replaced', 'La ventana aprobada fue reemplazada por la de otro proceso.') }
  const matches = findCandidates(win, req)
  if (matches.length === 0) return { fail: changed(id, 'element_missing', 'El control aprobado ya no esta en esa ventana.') }
  if (matches.length > 1) return { fail: changed(id, 'element_ambiguous', 'Ahora hay varios controles que coinciden; no se adivina.') }
  const el = matches[0]
  if ((el.automationId ?? '') !== t.automationId || el.name !== t.name || el.controlType !== t.controlType) {
    return { fail: changed(id, 'element_changed', `El control cambio: ahora es ${el.controlType} "${el.name}".`) }
  }
  if (state.blockActivation) return { fail: changed(id, 'focus', 'No se pudo traer al frente la ventana aprobada.') }
  state.foreground = win.handle
  return { win, el }
}

function handle(req) {
  const id = req.id
  const state = load()
  switch (req.cmd) {
    case 'cancel':
      return { id, ok: true }
    case 'list_windows':
      return { id, ok: true, status: 'ok', windows: state.windows.map(describeWindow) }
    case 'get_value': {
      const windows = findWindows(state, req.window)
      if (windows.length === 0) return { id, ok: true, status: 'window_not_found', candidates: describeWindows(state.windows) }
      if (windows.length > 1) return { id, ok: true, status: 'window_ambiguous', candidates: describeWindows(windows) }
      const byId = windows[0].elements.filter(el => el.automationId === req.element)
      const matches = byId.length ? byId : windows[0].elements.filter(el => lower(el.name) === lower(req.element))
      if (matches.length === 0) return { id, ok: true, status: 'not_found', candidates: describeList(windows[0].elements) }
      if (matches.length > 1) return { id, ok: true, status: 'ambiguous', candidates: describeList(matches) }
      if (matches[0].isPassword) return { id, ok: true, status: 'error', error: 'Es un campo de contrasena: no se lee.' }
      return { id, ok: true, status: 'ok', value: matches[0].value ?? matches[0].name, source: matches[0].value !== undefined ? 'value' : 'name', window: describeWindow(windows[0]), element: describeElement(matches[0]) }
    }
    case 'resolve': {
      let win
      if (req.window) {
        const windows = findWindows(state, req.window)
        if (windows.length === 0) return { id, ok: true, status: 'window_not_found', candidates: describeWindows(state.windows) }
        if (windows.length > 1) return { id, ok: true, status: 'window_ambiguous', candidates: describeWindows(windows) }
        win = windows[0]
      } else {
        win = state.windows.find(w => w.handle === state.foreground)
        if (!win) return { id, ok: false, error: 'No se pudo resolver la ventana real en primer plano.' }
      }
      const matches = findCandidates(win, req)
      if (matches.length === 0) return { id, ok: true, status: 'not_found', candidates: describeList(win.elements) }
      if (matches.length > 1) return { id, ok: true, status: 'ambiguous', candidates: describeList(matches) }
      return { id, ok: true, status: 'ok', window: describeWindow(win), element: describeElement(matches[0]) }
    }
    case 'click': {
      if (!req.target) return { id, ok: false, error: 'el helper falso solo acepta clics con objetivo aprobado' }
      const resolved = approvedTarget(state, id, req)
      if (resolved.fail) return resolved.fail
      state.clicks.push({ handle: resolved.win.handle, name: resolved.el.name })
      if (resolved.el.onClick) {
        const other = resolved.win.elements.find(el => el.automationId === resolved.el.onClick.automationId)
        if (other) other.value = resolved.el.onClick.value
      }
      save(state)
      return { id, ok: true, status: 'ok', automationId: resolved.el.automationId ?? '', name: resolved.el.name, controlType: resolved.el.controlType }
    }
    case 'type': {
      if (!req.target) return { id, ok: false, error: 'el helper falso solo acepta tipeos con objetivo aprobado' }
      const resolved = approvedTarget(state, id, req)
      if (resolved.fail) return resolved.fail
      let charsTyped = 0
      let focusLost = false
      for (const c of String(req.text)) {
        if (state.stealFocusAfterChars !== undefined && charsTyped >= state.stealFocusAfterChars) {
          state.foreground = state.stealFocusTo ?? 0
        }
        if (state.foreground !== resolved.win.handle) { focusLost = true; break }
        resolved.el.value = `${resolved.el.value ?? ''}${c}`
        charsTyped++
      }
      state.typed.push({ handle: resolved.win.handle, name: resolved.el.name, text: String(req.text).slice(0, charsTyped) })
      save(state)
      return { id, ok: true, status: 'ok', interrupted: focusLost, focusLost, charsTyped, totalChars: String(req.text).length, automationId: resolved.el.automationId ?? '', name: resolved.el.name, controlType: resolved.el.controlType }
    }
    default:
      return { id, ok: false, error: `Comando desconocido: ${req.cmd}` }
  }
}

const rl = readline.createInterface({ input: process.stdin })
rl.on('line', line => {
  const trimmed = line.trim()
  if (!trimmed) return
  let req
  try { req = JSON.parse(trimmed) } catch { return }
  let res
  try { res = handle(req) } catch (error) { res = { id: req.id, ok: false, error: String(error && error.message ? error.message : error) } }
  process.stdout.write(`${JSON.stringify(res)}\n`)
})
