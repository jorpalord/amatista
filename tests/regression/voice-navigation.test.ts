// Voz, VZ3 (docs/_experiments/cubic-interface/VZ3.md): comandos de voz para el cubo y el paso entre Q y el taller.
// Protege:
// (1) los comandos de navegacion: solo la frase entera ("panel 2" si; "el panel 2 tiene un error" no) y nunca una palabra
//     comun suelta que podria ser un mensaje ("siguiente", "tareas", "memoria");
// (2) que no se pisen con los de VZ2 ("detener", "cancelar", "salir") y que ninguno apruebe nada;
// (3) las intenciones del cubo como datos (applyCubeIntent): las mismas reglas que los botones y las teclas;
// (4) a quien le habla la conversacion (voiceTargetPanel): Q, el panel de frente, el enfocado, o nadie (solo comandos).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseVoiceCommand, parseVoiceNavigation, voiceTargetPanel, type VoiceNavigation } from '../../src/shared/voice-conversation'
import { applyCubeIntent, frontFace, INITIAL_ORIENTATION, orientationForFace, type CubeViewState } from '../../src/shared/spatial-layout'

const nav = (text: string): VoiceNavigation | null => parseVoiceNavigation(text)

test('navegacion: el anillo, cada panel por numero o palabra, arriba, abajo, vista general, ampliar y volver', () => {
  for (const text of ['Siguiente panel.', 'el panel siguiente', 'Girá a la derecha.', 'derecha', 'Pasá al siguiente panel']) assert.deepEqual(nav(text), { kind: 'ring', steps: 1 }, text)
  for (const text of ['Panel anterior', 'girá a la izquierda', 'Izquierda.']) assert.deepEqual(nav(text), { kind: 'ring', steps: -1 }, text)
  assert.deepEqual(nav('Panel 2.'), { kind: 'panel', index: 1 })
  assert.deepEqual(nav('panel dos'), { kind: 'panel', index: 1 })
  assert.deepEqual(nav('Traé el panel tres'), { kind: 'panel', index: 2 })
  assert.deepEqual(nav('Mostrame el panel 4'), { kind: 'panel', index: 3 })
  assert.deepEqual(nav('Andá al panel uno.'), { kind: 'panel', index: 0 })
  assert.deepEqual(nav('segundo panel'), { kind: 'panel', index: 1 })
  assert.equal(nav('panel cinco'), null, 'solo 1 a 4 (D1)')
  for (const text of ['Arriba.', 'Mostrame las tareas', 'mostrame la evidencia']) assert.deepEqual(nav(text), { kind: 'top' }, text)
  for (const text of ['abajo', 'Mostrame la memoria.', 'mostrame el sistema']) assert.deepEqual(nav(text), { kind: 'bottom' }, text)
  for (const text of ['Vista general', 'mostrame todo']) assert.deepEqual(nav(text), { kind: 'overview' }, text)
  for (const text of ['Enfocá.', 'Ampliá', 'amplía el panel', 'agrandá']) assert.deepEqual(nav(text), { kind: 'expand' }, text)
  for (const text of ['Volvé.', 'atrás', 'Reducí']) assert.deepEqual(nav(text), { kind: 'back' }, text)
  assert.deepEqual(nav('Volvé al cubo'), { kind: 'back', toCube: true })
  assert.deepEqual(nav('Vista de grilla.'), { kind: 'layout', mode: 'grid' })
  assert.deepEqual(nav('vista de cubo'), { kind: 'layout', mode: 'cube' })
})

test('navegacion: Q y el taller, con el nombre como lo escribe Whisper', () => {
  for (const text of ['Pasame con Q.', 'pasame con Cu', 'Quiero hablar con Q', 'hablar con kiu', 'Abrí Q', 'llamá a Q']) assert.deepEqual(nav(text), { kind: 'q' }, text)
  for (const text of ['Volvé al taller.', 'pasame al taller', 'Cerrá Q']) assert.deepEqual(nav(text), { kind: 'workshop' }, text)
  assert.deepEqual(nav('Q, siguiente panel'), { kind: 'ring', steps: 1 }, 'el nombre adelante no cambia el comando')
  assert.deepEqual(nav('Panel 2, por favor.'), { kind: 'panel', index: 1 })
})

test('navegacion: solo la frase entera; una palabra comun suelta no navega (podria ser un mensaje)', () => {
  for (const text of ['siguiente', 'anterior', 'tareas', 'memoria', 'sistema', 'el panel 2 tiene un error', 'mostrame las tareas pendientes del proyecto',
    'volvé a intentar el test', 'q', 'hola Q', 'arriba del archivo hay un import', 'aprobar', 'sí', '', '...']) {
    assert.equal(nav(text), null, text)
  }
})

test('navegacion y control no se pisan, y ningun comando aprueba', () => {
  for (const text of ['detener', 'cancelar', 'salir', 'pará']) assert.equal(nav(text), null, `"${text}" es de VZ2`)
  for (const text of ['siguiente panel', 'panel 2', 'volvé', 'pasame con Q', 'volvé al taller', 'vista general']) assert.equal(parseVoiceCommand(text), null, `"${text}" es de VZ3`)
  for (const text of ['aprobá', 'aprobalo', 'sí, aprobalo', 'aceptá', 'confirmá', 'dale']) {
    assert.equal(nav(text), null, text)
    assert.equal(parseVoiceCommand(text), null, text)
  }
})

const at = (orientation = INITIAL_ORIENTATION, overview = false, expanded = false): CubeViewState => ({ orientation, overview, expanded })

test('intenciones del cubo: el anillo, cada panel, arriba y abajo, con las mismas reglas que los botones', () => {
  const next = applyCubeIntent({ kind: 'ring', steps: 1 }, at(), 3)
  assert.equal(next && frontFace(next.orientation), 'right')
  const previous = applyCubeIntent({ kind: 'ring', steps: -1 }, at(), 3)
  assert.equal(previous && frontFace(previous.orientation), 'left')
  const fromTop = applyCubeIntent({ kind: 'ring', steps: 1 }, at(orientationForFace('top')), 3)
  assert.equal(fromTop?.orientation.pitch, 0, 'desde arriba, el anillo vuelve a los paneles')
  const panel3 = applyCubeIntent({ kind: 'panel', index: 2 }, at(), 3)
  assert.equal(panel3 && frontFace(panel3.orientation), 'back')
  assert.equal(applyCubeIntent({ kind: 'panel', index: 3 }, at(), 3), null, 'no hay panel 4')
  assert.equal(applyCubeIntent({ kind: 'ring', steps: 1 }, at(), 0), null, 'sin paneles')
  const top = applyCubeIntent({ kind: 'top' }, at(), 1)
  assert.equal(top && frontFace(top.orientation), 'top')
  const bottom = applyCubeIntent({ kind: 'bottom' }, at(), 1)
  assert.equal(bottom && frontFace(bottom.orientation), 'bottom')
  const fromOverview = applyCubeIntent({ kind: 'panel', index: 0 }, at(INITIAL_ORIENTATION, true), 2)
  assert.equal(fromOverview?.overview, false, 'traer un panel sale de la vista general')
})

test('intenciones del cubo: vista general, ampliar y volver (reduce primero, despues sale de arriba o de la vista general)', () => {
  const overview = applyCubeIntent({ kind: 'overview' }, at(INITIAL_ORIENTATION, false, true), 2)
  assert.deepEqual(overview, { orientation: INITIAL_ORIENTATION, overview: true, expanded: false }, 'la vista general reduce')
  assert.equal(applyCubeIntent({ kind: 'overview' }, at(INITIAL_ORIENTATION, true), 2), null)
  assert.deepEqual(applyCubeIntent({ kind: 'expand' }, at(), 2), { orientation: INITIAL_ORIENTATION, overview: false, expanded: true })
  assert.equal(applyCubeIntent({ kind: 'expand' }, at(INITIAL_ORIENTATION, false, true), 2), null)
  assert.deepEqual(applyCubeIntent({ kind: 'expand' }, at(INITIAL_ORIENTATION, true), 2), { orientation: INITIAL_ORIENTATION, overview: false, expanded: true }, 'desde la vista general, amplia la cara de frente')
  assert.deepEqual(applyCubeIntent({ kind: 'back' }, at(INITIAL_ORIENTATION, false, true), 2), { orientation: INITIAL_ORIENTATION, overview: false, expanded: false }, 'reduce primero')
  const right = orientationForFace('right')
  const back = applyCubeIntent({ kind: 'back' }, at({ yaw: right.yaw, pitch: -90 }), 2)
  assert.equal(back && frontFace(back.orientation), 'right', 'desde arriba, vuelve al panel de debajo')
  assert.equal(applyCubeIntent({ kind: 'back' }, at(INITIAL_ORIENTATION, true), 2)?.overview, false, 'sale de la vista general')
  assert.equal(applyCubeIntent({ kind: 'back' }, at(), 2), null, 'en un panel no hay de donde volver')
})

test('a quien le habla la conversacion: Q, el panel de frente, el enfocado o nadie (solo comandos)', () => {
  const base = { mode: 'front' as const, qOpen: false, qPanelId: 'panel-q', layout: 'cube' as const, focusedPanelId: 'p1', cubeFrontPanelId: 'p2' }
  assert.equal(voiceTargetPanel(base), 'p2', 'en el cubo, el de frente (no el enfocado)')
  assert.equal(voiceTargetPanel({ ...base, cubeFrontPanelId: null }), null, 'arriba, abajo o vista general: nadie')
  assert.equal(voiceTargetPanel({ ...base, layout: 'grid' }), 'p1', 'en la grilla, el enfocado')
  assert.equal(voiceTargetPanel({ ...base, mode: 'q', qOpen: true }), 'panel-q')
  assert.equal(voiceTargetPanel({ ...base, mode: 'q', qOpen: false }), 'p2', 'con el globo cerrado, Q no recibe nada')
  assert.equal(voiceTargetPanel({ ...base, mode: 'front', qOpen: true }), 'p2', 'el globo abierto no le roba la conversacion al taller')
})
