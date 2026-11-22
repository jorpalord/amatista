// El resumen de pasos de una respuesta ("Editó 1 archivo, leyó 2 archivos"). Antes contaba cada paso por el nombre de
// la herramienta, terminara bien o no: una escritura RECHAZADA por el usuario aparecia como "Editó 1 archivo" aunque
// el archivo no existiera (encontrado en la prueba de VZ2). Ahora lo que no se completo se dice aparte y nunca como
// hecho. Los pasos se arman con `formatToolDoneStep`, el mismo formateador que usan main y el renderer.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { formatToolDoneStep, summarizeToolSteps } from '../../src/shared/agent-event-text'

const ok = (name: string, extra: Record<string, unknown> = {}): string => formatToolDoneStep({ name, ok: true, ...extra })
const failed = (name: string, detail = ''): string => formatToolDoneStep({ name, ok: false, ...(detail ? { detail } : {}) })

test('una escritura rechazada no se cuenta como editada', () => {
  const rejected = failed('write_file', 'El usuario rechazo la accion.')
  assert.equal(summarizeToolSteps([rejected]), '1 archivo no se editó')
  assert.ok(!/edit[oó] 1 archivo/i.test(summarizeToolSteps([rejected])))
  assert.equal(summarizeToolSteps([failed('write_file')]), '1 archivo no se editó', 'tambien sin detalle')
})

test('lo hecho primero y lo que no se completo aparte, con sus cantidades', () => {
  const steps = [ok('write_file', { path: 'a.txt' }), ok('read_file'), failed('write_file', 'rechazado'), ok('read_file'), failed('run_command', 'salio con 1'), failed('run_command', 'rechazado')]
  assert.equal(summarizeToolSteps(steps), 'Editó 1 archivo, leyó 2 archivos, 1 archivo no se editó, 2 comandos no se ejecutaron')
})

test('Q: un recuerdo o un olvido rechazados no se cuentan como hechos; uno ya guardado si', () => {
  assert.equal(summarizeToolSteps([ok('q_recordar')]), 'Recordó 1 dato')
  assert.equal(summarizeToolSteps([failed('q_recordar', 'El usuario no quiso que lo recuerde.')]), '1 recuerdo no se guardó')
  assert.equal(summarizeToolSteps([failed('q_olvidar'), failed('q_olvidar')]), '2 recuerdos no se olvidaron')
  assert.equal(summarizeToolSteps([failed('q_delegar', 'El usuario no aprobo la delegacion.')]), '1 pedido no se delegó')
  assert.equal(summarizeToolSteps([ok('q_ver_taller'), ok('q_delegar')]), 'Miró el taller, delegó 1 pedido')
})

test('una herramienta sin etiqueta: el nombre, y si fallo lo dice', () => {
  assert.equal(summarizeToolSteps([ok('herramienta_x'), ok('herramienta_x')]), 'Herramienta_x x2')
  assert.equal(summarizeToolSteps([failed('herramienta_x', 'error')]), 'Herramienta_x falló x1')
  assert.equal(summarizeToolSteps([]), '')
})

test('un paso completado cuyo detalle dice "fallo" sigue siendo completado (solo cuenta el estado)', () => {
  const step = ok('run_command', { command: 'echo fallo' })
  assert.match(step, /^run_command completado/)
  assert.equal(summarizeToolSteps([step]), 'Ejecutó 1 comando')
})
