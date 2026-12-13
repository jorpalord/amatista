// Parser del protocolo de texto de DeepSeek PWA (src/main/deepseek-pwa-tool-call.ts).
// Fix 2026-12-09: tolerante al LEER (4 formas, varias llamadas por respuesta), con UNA regla dura de posicion (las
// llamadas terminan la respuesta). Se conservan las pruebas de los 3 bugs del parser por regex original; las que fijaban
// el comportamiento viejo (una sola forma, una sola llamada, DSML rechazado) se reescribieron a proposito.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  analyzeTextToolCall, describeRejectedToolCall, formatCorrectionMessage, isCorrectable, MAX_CALLS_PER_RESPONSE,
  ToolCallLineGate, type ParsedTextToolCall, type RejectReason, type TextToolCallAnalysis
} from '../../src/main/deepseek-pwa-tool-call'

function expectCalls(text: string): ParsedTextToolCall[] {
  const result = analyzeTextToolCall(text)
  assert.equal(result.kind, 'calls', `se esperaba despacho, dio ${JSON.stringify(result)}`)
  return (result as Extract<TextToolCallAnalysis, { kind: 'calls' }>).calls
}
const expectCall = (text: string): ParsedTextToolCall => {
  const calls = expectCalls(text)
  assert.equal(calls.length, 1, `se esperaba UNA llamada, hubo ${calls.length}`)
  return calls[0]
}

function expectRejected(text: string, reason: RejectReason): Extract<TextToolCallAnalysis, { kind: 'rejected' }> {
  const result = analyzeTextToolCall(text)
  assert.equal(result.kind, 'rejected', `NO debia despacharse, dio ${JSON.stringify(result)}`)
  const rejected = result as Extract<TextToolCallAnalysis, { kind: 'rejected' }>
  assert.equal(rejected.reason, reason, `motivo: ${rejected.detail}`)
  return rejected
}

// --- Las 2 respuestas REALES de la captura del usuario (2026-12-09): antes se perdian, ahora se ejecutan ----------

test('captura real 1: DSML nativo (barras de ancho completo) -> se ejecuta read_file', () => {
  const real = [
    '<｜｜DSML｜｜ calls>',
    '<｜｜DSML｜｜ invoke name="read_file">',
    '<｜｜DSML｜｜ parameter name="path" string="false">true</｜｜DSML｜｜ parameter>',
    '</｜｜DSML｜｜ invoke>',
    '</｜｜DSML｜｜ calls>'
  ].join('\n')
  // string="false": el valor es un literal JSON (true) -> texto "true". El path es basura del modelo, pero eso lo
  // decide la herramienta (falla y el modelo lo ve en el TOOL_RESULT), no el parser.
  assert.deepEqual(expectCall(real), { name: 'read_file', args: { path: 'true' } })
})

test('captura real 1, como se vio en pantalla: barras ASCII con espacios', () => {
  const shown = '< | | DSML | | calls>\n< | | DSML | | invoke name="read_file">\n< | | DSML | | parameter name="path" string="true">docs/a.md</ | | DSML | | parameter>\n</ | | DSML | | invoke>\n</ | | DSML | | calls>'
  assert.deepEqual(expectCall(shown), { name: 'read_file', args: { path: 'docs/a.md' } })
})

test('captura real 2: bloque <TOOL_CALL> en XML -> se ejecuta read_file', () => {
  const real = '<TOOL_CALL>\n<name>read_file</name>\n<parameter name="path">docs/ARCHITECTURE_V02.md</parameter>\n</TOOL_CALL>'
  assert.deepEqual(expectCall(real), { name: 'read_file', args: { path: 'docs/ARCHITECTURE_V02.md' } })
})

// --- Linea TOOL_CALL: el caso de siempre ------------------------------------------------------------------------

test('linea: simple, varios argumentos, sin argumentos, sin los dos puntos', () => {
  assert.deepEqual(expectCall('TOOL_CALL: read_file(path="src/a.py")'), { name: 'read_file', args: { path: 'src/a.py' } })
  assert.deepEqual(expectCall('\n  TOOL_CALL: write_file( path = "notas.txt" , content = "hola" )  \n'), { name: 'write_file', args: { path: 'notas.txt', content: 'hola' } })
  assert.deepEqual(expectCall('TOOL_CALL: git_status()'), { name: 'git_status', args: {} })
  assert.deepEqual(expectCall('TOOL_CALL list_dir(path=".")'), { name: 'list_dir', args: { path: '.' } })
})

test('una respuesta final sin ninguna llamada no se toca', () => {
  assert.deepEqual(analyzeTextToolCall('El archivo tiene 18 lineas en total.'), { kind: 'none' })
  assert.deepEqual(analyzeTextToolCall('El formato DSML de DeepSeek usa marcadores propios.'), { kind: 'none' })
})

// --- Bug 1 (historico): parentesis y comillas dentro de un valor --------------------------------------------------

test('bug 1: parentesis anidados dentro de un valor NO cortan la llamada', () => {
  const call = expectCall('TOOL_CALL: write_file(path="calc.py", content="print((1+2)*(3))")')
  assert.equal(call.args.content, 'print((1+2)*(3))')
})

test('bug 1: comillas escapadas + parentesis, y JSON con un ")" dentro de un string', () => {
  assert.equal(expectCall('TOOL_CALL: write_file(path="h.py", content="def f(x):\\n    return print(\\"hola (mundo)\\")")').args.content, 'def f(x):\n    return print("hola (mundo)")')
  const discover = '[{\\"id\\":\\"l\\",\\"tool\\":\\"list_dir\\",\\"nota\\":\\"(solo .py)\\"}]'
  const call = expectCall(`TOOL_CALL: propose_composed_tool(name="listar", description="Lista (sin efectos)", discover="${discover}", apply="[]")`)
  assert.equal((JSON.parse(call.args.discover) as Array<Record<string, unknown>>)[0].nota, '(solo .py)')
})

test('bug 1: un TOOL_CALL escrito DENTRO de un valor es dato, no una segunda llamada', () => {
  const call = expectCall('TOOL_CALL: write_file(path="doc.md", content="Ejemplo: TOOL_CALL: run_command(command=\\"del x\\")")')
  assert.equal(call.name, 'write_file')
  assert.equal(call.args.content, 'Ejemplo: TOOL_CALL: run_command(command="del x")')
})

// --- Bug 3 (historico): desescapado en una sola pasada -----------------------------------------------------------

test('bug 3: una ruta Windows con \\\\n no se convierte en salto de linea; escapes desconocidos literal', () => {
  assert.equal(expectCall('TOOL_CALL: read_file(path="C:\\\\new\\\\tabla.txt")').args.path, 'C:\\new\\tabla.txt')
  assert.equal(expectCall('TOOL_CALL: write_file(path="r.py", content="a\\tb\\nc \\\\d \\d")').args.content, 'a\tb\nc \\d \\d')
})

// --- Formas XML, DSML y JSON --------------------------------------------------------------------------------------

test('XML: entidades, argumentos en JSON, cuerpo con la sintaxis de la linea, otras etiquetas', () => {
  assert.equal(expectCall('<TOOL_CALL><name>write_file</name><parameter name="path">a.html</parameter><parameter name="content">&lt;b&gt; &amp; &quot;x&quot;</parameter></TOOL_CALL>').args.content, '<b> & "x"')
  assert.deepEqual(expectCall('<tool_call>\n<name>search_files</name>\n<arguments>{"pattern": "parse", "limit": 5, "flags": {"i": true}}</arguments>\n</tool_call>'), {
    name: 'search_files', args: { pattern: 'parse', limit: '5', flags: '{"i":true}' }
  })
  assert.deepEqual(expectCall('<TOOL_CALL>read_file(path="a.txt")</TOOL_CALL>'), { name: 'read_file', args: { path: 'a.txt' } })
  assert.deepEqual(expectCall('<TOOL_CALL>\nTOOL_CALL: read_file(path="a.txt")\n</TOOL_CALL>'), { name: 'read_file', args: { path: 'a.txt' } })
})

test('DSML: varias invoke en un bloque, sin envoltorio, y valores multilinea', () => {
  const two = '<｜DSML｜function_calls>\n<｜DSML｜invoke name="list_dir">\n<｜DSML｜parameter name="path" string="true">.</｜DSML｜parameter>\n</｜DSML｜invoke>\n<｜DSML｜invoke name="read_file">\n<｜DSML｜parameter name="path" string="true">a.txt</｜DSML｜parameter>\n</｜DSML｜invoke>\n</｜DSML｜function_calls>'
  assert.deepEqual(expectCalls(two).map(c => c.name), ['list_dir', 'read_file'])
  assert.deepEqual(expectCall('<|DSML|invoke name="write_file">\n<|DSML|parameter name="content" string="true">linea 1\nlinea 2</|DSML|parameter>\n</|DSML|invoke>').args, { content: 'linea 1\nlinea 2' })
  assert.deepEqual(expectCall('<｜DSML｜invoke name="search_files"><｜DSML｜parameter name="limit" string="false">5</｜DSML｜parameter></｜DSML｜invoke>').args, { limit: '5' })
  // string="false" es un literal JSON: un string viene entre comillas (se le quitan) y un objeto viaja como JSON.
  const json = expectCall('<｜DSML｜invoke name="x"><｜DSML｜parameter name="path" string="false">"a\\\\b.txt"</｜DSML｜parameter><｜DSML｜parameter name="o" string="false"> {"a": 1} </｜DSML｜parameter></｜DSML｜invoke>')
  assert.deepEqual(json.args, { path: 'a\\b.txt', o: '{"a":1}' })
})

test('JSON: con arguments (objeto o string), y un JSON cualquiera con "name" NO es una llamada', () => {
  assert.deepEqual(expectCall('{"name": "read_file", "arguments": {"path": "a.txt"}}'), { name: 'read_file', args: { path: 'a.txt' } })
  assert.deepEqual(expectCall('{"tool": "list_dir", "args": "{\\"path\\": \\".\\"}"}'), { name: 'list_dir', args: { path: '.' } })
  assert.deepEqual(analyzeTextToolCall('El package.json queda asi:\n{"name": "amatista", "version": "0.22.0"}'), { kind: 'none' })
})

// --- Varias llamadas (lote) ------------------------------------------------------------------------------------

test('lote: todas las llamadas del final se despachan, en orden, aunque mezclen formas', () => {
  const real = 'Voy a revisar primero el entorno real antes de proponer el plan.\n\nTOOL_CALL: system_info()\n\nTOOL_CALL: list_dir(path=".")'
  const result = analyzeTextToolCall(real)
  assert.equal(result.kind, 'calls')
  const r = result as Extract<TextToolCallAnalysis, { kind: 'calls' }>
  assert.deepEqual(r.calls.map(c => c.name), ['system_info', 'list_dir'])
  assert.equal(r.preamble, 'Voy a revisar primero el entorno real antes de proponer el plan.')
  assert.equal(real.slice(r.blockStart).startsWith('TOOL_CALL: system_info()'), true)
  assert.deepEqual(expectCalls('TOOL_CALL: list_dir(path=".")\n<TOOL_CALL><name>read_file</name><parameter name="path">a</parameter></TOOL_CALL>').map(c => c.name), ['list_dir', 'read_file'])
  assert.deepEqual(expectCalls('TOOL_CALL: list_dir(path=".") TOOL_CALL: read_file(path="a.txt")').map(c => c.name), ['list_dir', 'read_file'])
})

test(`lote: mas de ${MAX_CALLS_PER_RESPONSE} llamadas -> se ejecutan las primeras ${MAX_CALLS_PER_RESPONSE} y el resto se informa`, () => {
  const many = Array.from({ length: MAX_CALLS_PER_RESPONSE + 2 }, (_, i) => `TOOL_CALL: read_file(path="f${i}.txt")`).join('\n')
  const result = analyzeTextToolCall(many) as Extract<TextToolCallAnalysis, { kind: 'calls' }>
  assert.equal(result.calls.length, MAX_CALLS_PER_RESPONSE)
  assert.deepEqual(result.ignoredCalls, ['read_file', 'read_file'])
})

test('lote: si UNA llamada del final no se puede leer, no se ejecuta NINGUNA (nunca a medias)', () => {
  expectRejected('TOOL_CALL: list_dir(path=".")\nTOOL_CALL: read_file(path=a.txt)', 'malformed')
})

// --- Posicion: la regla dura ------------------------------------------------------------------------------------

test('posicion: texto antes se permite (incluso en la misma linea); un ejemplo anterior no impide la llamada final', () => {
  assert.equal(expectCall('Claro: TOOL_CALL: list_dir(path=".")').name, 'list_dir')
  assert.equal(expectCall('Primero miro la carpeta.\nDespues leo el archivo.\n\n   TOOL_CALL: read_file(path="a.txt")').name, 'read_file')
  assert.equal(expectCall('El formato es `TOOL_CALL: x()`. Ahora si:\nTOOL_CALL: list_dir(path=".")').name, 'list_dir')
})

test('posicion: texto DESPUES de llamadas en linea propia -> trailing (se pide corregir, no se ejecuta)', () => {
  expectRejected('TOOL_CALL: list_dir(path=".")\nY despues te explico que encontre.', 'trailing')
  expectRejected('<TOOL_CALL><name>list_dir</name></TOOL_CALL>\nListo, ya lo pedi.', 'trailing')
})

test('posicion: una mencion a mitad de frase que no termina la respuesta es prosa (embedded, sin correccion)', () => {
  const r = expectRejected('Te muestro el formato. Ejemplo, no ejecutar: TOOL_CALL: run_command(command="del notas.txt") -- asi se pide.', 'embedded')
  assert.equal(isCorrectable(r.reason), false)
  assert.match(describeRejectedToolCall(r), /no se ejecuto/)
  expectRejected('`TOOL_CALL: list_dir(path=".")`', 'embedded')
})

test('codigo: una llamada dentro de un bloque ``` AL FINAL -> fenced (se pide corregir); un ejemplo en el medio es prosa', () => {
  expectRejected('Asi:\n```\nTOOL_CALL: write_file(path="a.txt", content="x")\n```', 'fenced')
  expectRejected('Ejemplo:\n~~~text\nTOOL_CALL: run_command(command="del x")', 'fenced')
  expectRejected('```xml\n<TOOL_CALL><name>read_file</name><parameter name="path">a</parameter></TOOL_CALL>\n```', 'fenced')
  const middle = expectRejected('Asi se veria:\n```\nTOOL_CALL: write_file(path="a.txt", content="x")\n```\nPero no lo hago ahora.', 'embedded')
  assert.equal(isCorrectable(middle.reason), false)
  assert.deepEqual(analyzeTextToolCall('Ejemplo roto:\n```\nTOOL_CALL: list_dir(path=.)\n```\nfin.').kind, 'rejected')
  assert.equal((analyzeTextToolCall('Ejemplo roto:\n```\nTOOL_CALL: list_dir(path=.)\n```\nfin.') as { reason: string }).reason, 'embedded')
})

test('seguridad: un modelo que repite el recordatorio despues de una llamada NO la dispara', () => {
  expectRejected('TOOL_CALL: list_dir(path=".")\n\n[Recordatorio de Amatista: si todavia falta algo, termina tu respuesta con las proximas llamadas (una o varias lineas TOOL_CALL, sin texto despues).]', 'trailing')
})

// --- Sintaxis invalida: se pide corregir; nunca un despacho a medias ---------------------------------------------

test('malformado: comillas sin cerrar, sin ")", valor sin comillas, parametro repetido, XML/DSML/JSON rotos', () => {
  expectRejected('TOOL_CALL: write_file(path="a.txt", content="sin cerrar)', 'malformed')
  expectRejected('TOOL_CALL: list_dir(path="."', 'malformed')
  expectRejected('TOOL_CALL: search_files(pattern="parse", path="src", case_sensitive=false)', 'malformed')
  assert.match(expectRejected('TOOL_CALL: write_file(path="a", path="b", content="x")', 'malformed').detail, /repetido/)
  expectRejected('TOOL_CALL sin parentesis ni comillas, formato roto a proposito', 'malformed')
  expectRejected('<TOOL_CALL>\n<name>read_file</name>\n<parameter name="path">a.txt</parameter>', 'malformed')
  expectRejected('<｜DSML｜invoke name="list_dir">\n<｜DSML｜parameter name="path" string="true">.</｜DSML｜parameter>', 'malformed')
  expectRejected('<｜tool▁calls▁begin｜><｜tool▁call▁begin｜>function<｜tool▁sep｜>list_dir', 'malformed')
  expectRejected('{"name": "read_file", "arguments": {"path": "a.txt"}', 'malformed')
})

test('aviso de correccion: dice que no se ejecuto nada, el motivo y el formato a repetir', () => {
  const message = formatCorrectionMessage(expectRejected('TOOL_CALL: list_dir(path=.)', 'malformed'))
  assert.ok(message.startsWith('TOOL_RESULT: (aviso de Amatista, no se ejecuto ninguna herramienta)'))
  assert.match(message, /comillas dobles/)
  assert.match(message, /\nTOOL_CALL: read_file\(path="docs\/a\.md"\)\n/)
})

// --- Filtro del streaming en vivo (ToolCallLineGate) ---------------------------------------------------------------

function streamThrough(gate: ToolCallLineGate, chunks: string[], dispatched: boolean, blockStart?: number): { live: string; settled: string } {
  let live = ''
  for (const chunk of chunks) live += gate.push(chunk)
  return { live, settled: gate.settle(dispatched, blockStart) }
}

test('filtro: el texto de antes pasa en vivo y la llamada se retiene, aunque llegue partida en pedazos', () => {
  const gate = new ToolCallLineGate()
  let live = gate.push('Voy a revisar ') + gate.push('el entorno.\n') + gate.push('\nTOO')
  assert.equal(live, 'Voy a revisar el entorno.\n\n', '"TOO" todavia podria ser una llamada: se espera')
  live += gate.push('L_CA') + gate.push('LL: system_info()\n\nTOOL_CALL: list_dir(path=".")')
  assert.equal(live, 'Voy a revisar el entorno.\n\n')
  assert.equal(gate.settle(true, 'Voy a revisar el entorno.\n\n'.length), '', 'despachada: lo retenido se descarta')
})

test('filtro: XML, DSML y JSON en linea propia tambien se retienen; un TOOL_CALL a mitad de linea tambien', () => {
  for (const call of ['<TOOL_CALL>\n<name>x</name>\n</TOOL_CALL>', '<｜DSML｜invoke name="x">', '< | | DSML | | calls>', '{"name": "x", "arguments": {}}']) {
    const text = `Leo.\n${call}`
    const { live } = streamThrough(new ToolCallLineGate(), text.split(''), true, 5)
    assert.equal(live, 'Leo.\n', `forma retenida: ${call.slice(0, 12)}`)
  }
  const { live, settled } = streamThrough(new ToolCallLineGate(), ['Claro: TOO', 'L_CALL: list_dir(path=".")'], true, 'Claro: '.length)
  assert.equal(live, 'Claro: ')
  assert.equal(settled, '')
})

test('filtro: si se despacha, lo retenido ANTES de las llamadas (un ejemplo previo) se suelta; el resto no', () => {
  const text = 'El formato es TOOL_CALL: x(). Ahora si:\nTOOL_CALL: list_dir(path=".")'
  const { live, settled } = streamThrough(new ToolCallLineGate(), [text], true, text.indexOf('\nTOOL_CALL') + 1)
  assert.equal(live + settled, 'El formato es TOOL_CALL: x(). Ahora si:')
})

test('filtro: si la ronda NO se despacha, lo retenido se muestra entero (nada se pierde)', () => {
  const text = 'Mira:\nTOOL_CALL: list_dir(path=".")\ny despues te explico.'
  const { live, settled } = streamThrough(new ToolCallLineGate(), [text.slice(0, 9), text.slice(9)], false)
  assert.equal(live + settled, text)
})

test('filtro: una respuesta normal pasa completa y en vivo, incluso con lineas que empiezan parecido', () => {
  const gate = new ToolCallLineGate()
  assert.equal(gate.push('TOOLS disponibles:\n'), 'TOOLS disponibles:\n')
  assert.equal(gate.push('Todo bien. <div> y {x: 1}\n'), 'Todo bien. <div> y {x: 1}\n')
  assert.equal(gate.push('\nTO'), '\n', 'principio de linea ambiguo: se espera')
  assert.equal(gate.settle(false), 'TO', 'al terminar la ronda se suelta')
  assert.equal(streamThrough(gate, ['una ronda nueva'], false).live, 'una ronda nueva', 'queda listo para la siguiente ronda')
})
