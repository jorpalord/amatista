// Protocolo de texto de DeepSeek PWA (src/main/deepseek-pwa-runtime.ts): instrucciones, resultados (uno o varios) y el
// recordatorio que viaja en cada mensaje posterior al primero. Fix 2026-12-09: varias llamadas por respuesta y sin las
// prohibiciones (no narrar, una por respuesta, no usar el formato nativo) que cortaban tareas en uso real.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildToolProtocolInstructions, TOOL_PROTOCOL_REMINDER, toolResultMessage, withToolProtocolReminder } from '../../src/main/deepseek-pwa-runtime'
import { analyzeTextToolCall } from '../../src/main/deepseek-pwa-tool-call'

const instructions = buildToolProtocolInstructions({ isPrincipalChat: true, hasWebSearchIntegration: false, planModeActive: false })

test('instrucciones: formato de siempre, varias llamadas por respuesta, y sin las prohibiciones que cortaban tareas', () => {
  assert.match(instructions, /TOOL_CALL: nombre_de_la_herramienta\(parametro1="valor1", parametro2="valor2"\)/)
  assert.match(instructions, /Encadena herramientas hasta terminar TODO/)
  assert.match(instructions, /Podes pedir VARIAS en la misma respuesta/)
  assert.match(instructions, /pedilas juntas en la misma respuesta/)
  assert.match(instructions, /incluso numeros y booleanos/)
  assert.doesNotMatch(instructions, /Una sola herramienta por respuesta/)
  assert.doesNotMatch(instructions, /No anuncies lo que vas a hacer/)
  assert.doesNotMatch(instructions, /formato nativo/)
})

test('resultados: una herramienta conserva el formato de siempre; varias van numeradas y en orden; todo con el recordatorio', () => {
  const one = toolResultMessage([{ name: 'list_dir', output: 'dir   docs\nfile  README.md' }])
  assert.ok(one.startsWith('TOOL_RESULT: dir   docs\nfile  README.md'))
  assert.ok(one.endsWith(TOOL_PROTOCOL_REMINDER))
  const two = toolResultMessage([{ name: 'list_dir', output: 'a.txt' }, { name: 'read_file', output: 'hola' }], ['read_file'])
  assert.ok(two.startsWith('TOOL_RESULT (1/2) list_dir: a.txt\n\nTOOL_RESULT (2/2) read_file: hola'))
  assert.match(two, /No se ejecuto: read_file/)
  assert.ok(two.endsWith(TOOL_PROTOCOL_REMINDER))
  assert.match(TOOL_PROTOCOL_REMINDER, /una o varias lineas TOOL_CALL, sin texto despues/)
})

test('recordatorio: el mensaje del usuario queda intacto al principio', () => {
  const message = withToolProtocolReminder('lee docs/a.md y resumilo')
  assert.ok(message.startsWith('lee docs/a.md y resumilo\n\n'))
  assert.ok(message.endsWith(TOOL_PROTOCOL_REMINDER))
})

test('seguridad: un modelo que repite el recordatorio junto a una llamada NO dispara la llamada', () => {
  const echoed = analyzeTextToolCall(`TOOL_CALL: list_dir(path=".")\n\n${TOOL_PROTOCOL_REMINDER}`)
  assert.equal(echoed.kind, 'rejected')
})
