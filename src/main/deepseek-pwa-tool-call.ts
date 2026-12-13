// Parser del protocolo de texto de DeepSeek PWA (docs/_experiments/deepseek-pwa-tools/CONTRACT.md).
// Modulo PURO (sin Electron ni imports) a proposito, mismo criterio que deepseek-pwa-stream.ts: se prueba aislado en
// tests/regression/deepseek-pwa-tool-call-parser.test.ts.
//
// Historia corta: el primer parser (regex) tenia 3 bugs reales; el segundo (2026-09/10) los corrigio pero era
// fail-closed sobre la FORMA: solo aceptaba la linea `TOOL_CALL: f(a="b")`, una por respuesta, y cualquier otra forma
// cortaba el turno con una nota ("pedile que siga"). En uso real (2026-12-09) DeepSeek pidio herramientas con su DSML
// nativo y con un bloque <TOOL_CALL> en XML -- pedidos inequivocos que se perdieron. Rediseno (Ley de Postel: tolerante
// al LEER, estricto al EJECUTAR -- la seguridad real vive en la ejecucion: aprobaciones, sandbox, confirmacion dura):
//
//   - FORMAS aceptadas (se pueden mezclar en una misma respuesta):
//       1. linea   `TOOL_CALL: nombre(param="valor", ...)`  (los dos puntos son opcionales)
//       2. XML     `<TOOL_CALL><name>x</name><parameter name="p">v</parameter></TOOL_CALL>` (o el cuerpo `x(p="v")`)
//       3. DSML    el formato nativo de DeepSeek: `<｜DSML｜invoke name="x"><｜DSML｜parameter name="p" string="true">v...`
//       4. JSON    `{"name": "x", "arguments": {"p": "v"}}` en su propia linea
//   - POSICION (la senal que distingue un pedido de un ejemplo citado, y la unica regla dura): las llamadas tienen
//     que ser lo ULTIMO de la respuesta. Texto antes, si (se muestra). Texto despues, no.
//   - Varias llamadas seguidas al final: se despachan TODAS, en orden (tope MAX_CALLS_PER_RESPONSE).
//   - Lo que no se despacha se clasifica para que ipc-agent.ts decida si le pide al modelo que corrija el formato
//     (sin ejecutar nada) o si es prosa normal:
//       'trailing'  llamada(s) en linea propia con texto despues                       -> se pide corregir
//       'malformed' una forma reconocida en linea propia que no se puede leer          -> se pide corregir
//       'fenced'    llamada(s) al final pero dentro de un bloque de codigo (```)        -> se pide corregir
//       'embedded'  una mencion a mitad de una frase que no termina la respuesta        -> prosa: nota, sin correccion
//   Ningun caso rechazado ejecuta nada. Nunca se despacha a medias: si una llamada del lote no se puede leer, no se
//   ejecuta ninguna.

export const TOOL_CALL_PREFIX = 'TOOL_CALL:'
/** Tope de llamadas despachadas por respuesta; las de mas se le informan al modelo (no se ejecutan). */
export const MAX_CALLS_PER_RESPONSE = 8

export interface ParsedTextToolCall {
  name: string
  args: Record<string, string>
}

export type RejectReason = 'embedded' | 'trailing' | 'malformed' | 'fenced'

export type TextToolCallAnalysis =
  /** calls: las que se ejecutan, en orden. preamble: el texto antes (recortado, '' si no hay). blockStart: indice en el
   *  texto ORIGINAL donde empiezan las llamadas (lo usa el filtro del streaming). ignoredCalls: las que pasaron el tope. */
  | { kind: 'calls'; calls: ParsedTextToolCall[]; preamble: string; blockStart: number; ignoredCalls: string[] }
  /** Respuesta final normal: no pide ninguna herramienta. */
  | { kind: 'none' }
  | { kind: 'rejected'; reason: RejectReason; detail: string }

/** true si el modelo puede corregir el formato con un aviso automatico (y probablemente queria usar una herramienta). */
export function isCorrectable(reason: RejectReason): boolean {
  return reason !== 'embedded'
}

// ---------------------------------------------------------------------------------------------------------------
// Lectura de bajo nivel

const IDENT_RE = /[A-Za-z_][A-Za-z0-9_.-]*/y

function skipWhitespace(text: string, pos: number): number {
  while (pos < text.length && /\s/.test(text[pos])) pos++
  return pos
}

function readIdentifier(text: string, pos: number): { value: string; end: number } | null {
  IDENT_RE.lastIndex = pos
  const match = IDENT_RE.exec(text)
  return match ? { value: match[0], end: pos + match[0].length } : null
}

/** String entre comillas dobles desde `pos` (la comilla de apertura). Escapes en UNA pasada, de izquierda a derecha:
 *  \" \\ \n \t \r; cualquier otro \x se conserva literal (por ejemplo "\d" de una regex). Parentesis adentro = texto. */
function readQuoted(text: string, pos: number): { value: string; end: number } | { error: string } {
  let value = ''
  let i = pos + 1
  while (i < text.length) {
    const ch = text[i]
    if (ch === '\\') {
      const next = text[i + 1]
      if (next === undefined) break
      value += next === 'n' ? '\n' : next === 't' ? '\t' : next === 'r' ? '\r' : next === '"' || next === '\\' ? next : `\\${next}`
      i += 2
      continue
    }
    if (ch === '"') return { value, end: i + 1 }
    value += ch
    i++
  }
  return { error: 'hay comillas sin cerrar' }
}

type BlockResult = { ok: true; calls: ParsedTextToolCall[]; end: number } | { ok: false; error: string }

/** `nombre(param="valor", ...)` desde `start`. El ")" de cierre es el primero FUERA de un string. */
function parseCallSyntax(text: string, start: number): BlockResult {
  let pos = skipWhitespace(text, start)
  const name = readIdentifier(text, pos)
  if (!name) return { ok: false, error: 'falta el nombre de la herramienta' }
  pos = skipWhitespace(text, name.end)
  if (text[pos] !== '(') return { ok: false, error: `falta "(" despues de "${name.value}"` }
  pos++
  const args: Record<string, string> = {}
  for (;;) {
    pos = skipWhitespace(text, pos)
    if (text[pos] === ')') return { ok: true, calls: [{ name: name.value, args }], end: pos + 1 }
    if (pos >= text.length) return { ok: false, error: 'falta el ")" que cierra la llamada' }
    const key = readIdentifier(text, pos)
    if (!key) return { ok: false, error: 'se esperaba el nombre de un parametro' }
    pos = skipWhitespace(text, key.end)
    if (text[pos] !== '=') return { ok: false, error: `falta "=" despues de "${key.value}"` }
    pos = skipWhitespace(text, pos + 1)
    if (text[pos] !== '"') return { ok: false, error: `el valor de "${key.value}" tiene que ir entre comillas dobles` }
    const quoted = readQuoted(text, pos)
    if ('error' in quoted) return { ok: false, error: `el valor de "${key.value}": ${quoted.error}` }
    if (Object.prototype.hasOwnProperty.call(args, key.value)) return { ok: false, error: `el parametro "${key.value}" esta repetido` }
    args[key.value] = quoted.value
    pos = skipWhitespace(text, quoted.end)
    if (text[pos] === ',') { pos++; continue }
    if (text[pos] === ')') return { ok: true, calls: [{ name: name.value, args }], end: pos + 1 }
    return { ok: false, error: `se esperaba "," o ")" despues del valor de "${key.value}"` }
  }
}

/** Un valor no-string (JSON) como texto del protocolo, donde todos los argumentos son strings. */
function stringifyArg(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === null || value === undefined) return ''
  return typeof value === 'object' ? JSON.stringify(value) : String(value)
}

function decodeXmlEntities(value: string): string {
  return value.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&')
}

// ---------------------------------------------------------------------------------------------------------------
// Las 4 formas. Cada una mira si el texto en `pos` EMPIEZA con su marca: null = no es esta forma; si no, el bloque
// leido (o el error de una forma reconocida pero rota).

const LINE_OPENER_RE = /TOOL_CALL\s*:?/y
function parseLineForm(text: string, pos: number): BlockResult | null {
  LINE_OPENER_RE.lastIndex = pos
  const match = LINE_OPENER_RE.exec(text)
  if (!match) return null
  return parseCallSyntax(text, pos + match[0].length)
}

const XML_OPEN_RE = /<\s*(TOOL_CALL|tool_call|function_call|tool_use)\s*>/iy
function parseXmlForm(text: string, pos: number): BlockResult | null {
  XML_OPEN_RE.lastIndex = pos
  const open = XML_OPEN_RE.exec(text)
  if (!open) return null
  const tag = open[1]
  const closeRe = new RegExp(`<\\s*/\\s*${tag}\\s*>`, 'i')
  const bodyStart = pos + open[0].length
  const close = closeRe.exec(text.slice(bodyStart))
  if (!close) return { ok: false, error: `falta el </${tag}> que cierra la llamada` }
  const body = text.slice(bodyStart, bodyStart + close.index)
  const end = bodyStart + close.index + close[0].length
  const nameMatch = /<\s*(name|tool_name|tool)\s*>([\s\S]*?)<\s*\/\s*\1\s*>/i.exec(body)
  if (!nameMatch) {
    // Cuerpo con la sintaxis de la linea: <TOOL_CALL>read_file(path="a")</TOOL_CALL>
    const lineBody = body.replace(/^\s*TOOL_CALL\s*:?/, '')
    const inner = parseCallSyntax(lineBody, 0)
    if (inner.ok && !lineBody.slice(inner.end).trim()) return { ok: true, calls: inner.calls, end }
    return { ok: false, error: `el bloque <${tag}> no tiene <name>` }
  }
  const name = nameMatch[2].trim()
  if (!/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(name)) return { ok: false, error: `nombre de herramienta invalido: "${name}"` }
  const args: Record<string, string> = {}
  const paramRe = /<\s*(parameter|param|arg|argument)\s+name\s*=\s*"([^"]+)"[^>]*>([\s\S]*?)<\s*\/\s*\1\s*>/gi
  for (let m = paramRe.exec(body); m; m = paramRe.exec(body)) {
    if (Object.prototype.hasOwnProperty.call(args, m[2])) return { ok: false, error: `el parametro "${m[2]}" esta repetido` }
    args[m[2]] = decodeXmlEntities(m[3])
  }
  const argsJson = /<\s*(arguments|args|parameters)\s*>([\s\S]*?)<\s*\/\s*\1\s*>/i.exec(body)
  if (argsJson && Object.keys(args).length === 0) {
    try {
      const parsed: unknown = JSON.parse(argsJson[2])
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return { ok: false, error: 'los argumentos no son un objeto JSON' }
      for (const [k, v] of Object.entries(parsed)) args[k] = stringifyArg(v)
    } catch {
      return { ok: false, error: 'los argumentos no son un JSON valido' }
    }
  }
  return { ok: true, calls: [{ name, args }], end }
}

/** Una etiqueta DSML: `<｜DSML｜invoke name="x">`, `</｜DSML｜parameter>`. Barras de ancho completo o ASCII, 1 a 3, con
 *  espacios (asi aparecio real: `< | | DSML | | calls>`). */
const DSML_TAG_RE = /<\s*(\/)?\s*[｜|][｜|\s]*DSML[｜|\s]*([A-Za-z_]+)([^>]*)>/y
const DSML_TAG_ANY_RE = /<\s*\/\s*[｜|][｜|\s]*DSML[｜|\s]*parameter\s*>/g
/** Token de la plantilla nativa (no observado todavia): se reconoce para pedir correccion, no se interpreta. */
const NATIVE_TEMPLATE_RE = /<\s*[｜|]\s*tool▁calls?▁begin/y

function attr(attrs: string, name: string): string | null {
  const m = new RegExp(`${name}\\s*=\\s*"([^"]*)"`, 'i').exec(attrs)
  return m ? m[1] : null
}

function parseDsmlForm(text: string, pos: number): BlockResult | null {
  NATIVE_TEMPLATE_RE.lastIndex = pos
  if (NATIVE_TEMPLATE_RE.test(text)) return { ok: false, error: 'uso la plantilla nativa de llamadas de DeepSeek, que Amatista no lee' }
  DSML_TAG_RE.lastIndex = pos
  if (!DSML_TAG_RE.test(text)) return null
  const calls: ParsedTextToolCall[] = []
  let current: ParsedTextToolCall | null = null
  let cursor = pos
  for (;;) {
    const at = skipWhitespace(text, cursor)
    DSML_TAG_RE.lastIndex = at
    const tag = DSML_TAG_RE.exec(text)
    if (!tag) {
      if (current) return { ok: false, error: `falta el cierre de invoke de "${current.name}"` }
      return calls.length ? { ok: true, calls, end: cursor } : { ok: false, error: 'bloque DSML sin ninguna invoke' }
    }
    const closing = tag[1] === '/'
    const kind = tag[2].toLowerCase()
    const after = at + tag[0].length
    if (kind === 'invoke') {
      if (closing) {
        if (!current) return { ok: false, error: 'cierre de invoke sin apertura' }
        calls.push(current)
        current = null
      } else {
        if (current) return { ok: false, error: `invoke anidada dentro de "${current.name}"` }
        const name = attr(tag[3], 'name')
        if (!name || !/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(name)) return { ok: false, error: 'invoke sin un name valido' }
        current = { name, args: {} }
      }
      cursor = after
      continue
    }
    if (kind === 'parameter' && !closing) {
      if (!current) return { ok: false, error: 'parameter fuera de una invoke' }
      const pname = attr(tag[3], 'name')
      if (!pname) return { ok: false, error: 'parameter sin name' }
      DSML_TAG_ANY_RE.lastIndex = after
      const close = DSML_TAG_ANY_RE.exec(text)
      if (!close) return { ok: false, error: `falta el cierre del parameter "${pname}"` }
      const raw = text.slice(after, close.index)
      let value = raw
      if (attr(tag[3], 'string') === 'false') {
        try { value = stringifyArg(JSON.parse(raw.trim())) } catch { value = raw.trim() }
      }
      if (Object.prototype.hasOwnProperty.call(current.args, pname)) return { ok: false, error: `el parametro "${pname}" esta repetido` }
      current.args[pname] = value
      cursor = close.index + close[0].length
      continue
    }
    // Envoltorio (calls / function_calls / tool_calls), abierto o cerrado: no cambia nada.
    if (kind.endsWith('calls')) {
      cursor = after
      if (closing) {
        if (current) return { ok: false, error: `falta el cierre de invoke de "${current.name}"` }
        return calls.length ? { ok: true, calls, end: after } : { ok: false, error: 'bloque DSML sin ninguna invoke' }
      }
      continue
    }
    return { ok: false, error: `etiqueta DSML desconocida: ${kind}` }
  }
}

/** Fin del objeto JSON que empieza en `pos` ("{"), respetando strings; -1 si no cierra. */
function jsonObjectEnd(text: string, pos: number): number {
  let depth = 0
  let inString = false
  for (let i = pos; i < text.length; i++) {
    const ch = text[i]
    if (inString) {
      if (ch === '\\') i++
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') inString = true
    else if (ch === '{') depth++
    else if (ch === '}' && --depth === 0) return i + 1
  }
  return -1
}

const JSON_OPENER_RE = /\{\s*"(name|tool|tool_name)"\s*:/y
function parseJsonForm(text: string, pos: number): BlockResult | null {
  JSON_OPENER_RE.lastIndex = pos
  if (!JSON_OPENER_RE.test(text)) return null
  const end = jsonObjectEnd(text, pos)
  if (end === -1) return { ok: false, error: 'el objeto JSON de la llamada no cierra' }
  let parsed: Record<string, unknown>
  try {
    const value: unknown = JSON.parse(text.slice(pos, end))
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
    parsed = value as Record<string, unknown>
  } catch {
    return { ok: false, error: 'el objeto JSON de la llamada no es valido' }
  }
  // Solo es una llamada si trae argumentos: un JSON cualquiera con "name" (un package.json citado) no lo es.
  if (!['arguments', 'args', 'parameters'].some(key => key in parsed)) return null
  const name = [parsed.name, parsed.tool, parsed.tool_name].find(v => typeof v === 'string') as string | undefined
  if (!name || !/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(name)) return { ok: false, error: 'el JSON de la llamada no tiene un "name" valido' }
  let rawArgs: unknown = parsed.arguments ?? parsed.args ?? parsed.parameters ?? {}
  if (typeof rawArgs === 'string') {
    try { rawArgs = JSON.parse(rawArgs) } catch { return { ok: false, error: 'los argumentos no son un JSON valido' } }
  }
  if (typeof rawArgs !== 'object' || rawArgs === null || Array.isArray(rawArgs)) return { ok: false, error: 'los argumentos no son un objeto' }
  const args: Record<string, string> = {}
  for (const [k, v] of Object.entries(rawArgs)) args[k] = stringifyArg(v)
  return { ok: true, calls: [{ name, args }], end }
}

const FORMS = [parseLineForm, parseXmlForm, parseDsmlForm, parseJsonForm]

function parseBlockAt(text: string, pos: number): BlockResult | null {
  for (const form of FORMS) {
    const result = form(text, pos)
    if (result) return result
  }
  return null
}

// ---------------------------------------------------------------------------------------------------------------
// Posicion

const FENCE_LINE_RE = /^\s*(```|~~~)/

/** true si `pos` queda dentro de un bloque de codigo abierto (cantidad impar de cercos antes). */
function insideCodeFence(text: string, pos: number): boolean {
  return text.slice(0, pos).split('\n').filter(line => FENCE_LINE_RE.test(line)).length % 2 === 1
}

/** Lee llamadas seguidas desde `start` (separadas solo por espacios/saltos). */
function parseSequence(text: string, start: number): { ok: true; calls: ParsedTextToolCall[]; end: number } | { ok: false; error: string } {
  const calls: ParsedTextToolCall[] = []
  let pos = start
  for (;;) {
    const block = parseBlockAt(text, pos)
    if (!block) break
    if (!block.ok) return block
    calls.push(...block.calls)
    const next = skipWhitespace(text, block.end)
    pos = block.end
    if (next >= text.length || !parseBlockAt(text, next)) break
    pos = next
  }
  return { ok: true, calls, end: pos }
}

interface Candidate { pos: number; lineStart: boolean }

/** Donde podria empezar una llamada: el primer caracter no-espacio de cada linea con una marca reconocida, y cada
 *  "TOOL_CALL" o "<TOOL_CALL" a mitad de una linea. */
function findCandidates(text: string): Candidate[] {
  const out: Candidate[] = []
  const seen = new Set<number>()
  let offset = 0
  for (const line of text.split('\n')) {
    const indent = line.length - line.trimStart().length
    const pos = offset + indent
    if (indent < line.length && parseBlockAt(text, pos)) { out.push({ pos, lineStart: true }); seen.add(pos) }
    offset += line.length + 1
  }
  const inline = /<\s*TOOL_CALL|TOOL_CALL/gi
  for (let m = inline.exec(text); m; m = inline.exec(text)) {
    if (!seen.has(m.index) && parseBlockAt(text, m.index)) out.push({ pos: m.index, lineStart: false })
  }
  return out.sort((a, b) => a.pos - b.pos)
}

const NATIVE_MENTION_RE = /<\s*[｜|][｜|\s]*(?:DSML|tool▁calls?▁begin)/i

export function analyzeTextToolCall(responseText: string): TextToolCallAnalysis {
  const text = responseText
  const candidates = findCandidates(text)
  // Fallos en linea propia (de la ultima a la primera: el mas cercano al final es el que importa).
  let lineFailure: { reason: RejectReason; detail: string } | null = null
  for (const candidate of candidates) {
    const sequence = parseSequence(text, candidate.pos)
    if (!sequence.ok) {
      // Un ejemplo roto dentro de un bloque de codigo no es un pedido: no se pide corregir.
      if (candidate.lineStart && !insideCodeFence(text, candidate.pos)) lineFailure = { reason: 'malformed', detail: sequence.error }
      continue
    }
    const rest = text.slice(sequence.end).trim()
    const fenced = insideCodeFence(text, candidate.pos)
    if (rest === '' || (fenced && /^(```|~~~)\s*$/.test(rest))) {
      if (fenced) return { kind: 'rejected', reason: 'fenced', detail: 'la llamada quedo dentro de un bloque de codigo (```)' }
      const calls = sequence.calls.slice(0, MAX_CALLS_PER_RESPONSE)
      return {
        kind: 'calls',
        calls,
        preamble: text.slice(0, candidate.pos).trim(),
        blockStart: candidate.pos,
        ignoredCalls: sequence.calls.slice(MAX_CALLS_PER_RESPONSE).map(call => call.name)
      }
    }
    if (candidate.lineStart && !fenced) lineFailure = { reason: 'trailing', detail: 'hay texto despues de la llamada' }
  }
  if (lineFailure) return { kind: 'rejected', ...lineFailure }
  if (/TOOL_CALL/i.test(text) || NATIVE_MENTION_RE.test(text)) {
    return { kind: 'rejected', reason: 'embedded', detail: 'la llamada aparece dentro del texto, no al final de la respuesta' }
  }
  return { kind: 'none' }
}

/** Nota honesta que se agrega a la respuesta visible cuando una llamada NO se ejecuta (y ya no se le pide corregir). */
export function describeRejectedToolCall(analysis: Extract<TextToolCallAnalysis, { kind: 'rejected' }>): string {
  if (analysis.reason === 'embedded') {
    return '_(Nota: la respuesta menciona una llamada a herramienta dentro del texto, no al final, asi que no se ejecuto ninguna herramienta.)_'
  }
  if (analysis.reason === 'trailing') {
    return '_(Nota: DeepSeek pidio una herramienta pero siguio escribiendo despues de la llamada, asi que no se ejecuto.)_'
  }
  if (analysis.reason === 'fenced') {
    return '_(Nota: DeepSeek escribio la llamada dentro de un bloque de codigo, asi que no se ejecuto.)_'
  }
  return `_(Nota: DeepSeek intento pedir una herramienta, pero la llamada no se pudo leer (${analysis.detail}), asi que no se ejecuto.)_`
}

/** Aviso automatico para que el modelo corrija el formato (no ejecuta nada). Viaja como TOOL_RESULT. */
export function formatCorrectionMessage(analysis: Extract<TextToolCallAnalysis, { kind: 'rejected' }>): string {
  return `TOOL_RESULT: (aviso de Amatista, no se ejecuto ninguna herramienta) ${analysis.detail}. ` +
    'Si querias usar una herramienta, responde de nuevo terminando tu respuesta con la llamada en su propia linea, fuera de bloques de codigo y sin texto despues, por ejemplo:\n' +
    'TOOL_CALL: read_file(path="docs/a.md")\n' +
    'Si ya terminaste lo pedido, responde en texto libre, sin llamadas.'
}

// ---------------------------------------------------------------------------------------------------------------
// Filtro del streaming en vivo

const XML_OPENERS = ['<tool_call', '<function_call', '<tool_use']
const JSON_KEYS = ['name', 'tool', 'tool_name']

/** Una linea que ya ES el comienzo de una llamada (cualquier forma). `line` viene sin la sangria. */
function lineOpensCall(line: string): boolean {
  if (/^TOOL_CALL/i.test(line)) return true
  if (XML_OPENERS.some(op => line.toLowerCase().startsWith(op))) return true
  if (/^<\s*[｜|]/.test(line)) return true
  return /^\{\s*"(name|tool|tool_name)"/.test(line)
}

/** La linea todavia podria convertirse en el comienzo de una llamada: se espera a ver mas. */
function lineMayOpenCall(line: string): boolean {
  if (line === '') return true
  if ('TOOL_CALL'.startsWith(line.toUpperCase())) return true
  const lower = line.toLowerCase()
  if (XML_OPENERS.some(op => op.startsWith(lower))) return true
  if (/^<\s*$/.test(line)) return true
  if (line.startsWith('{')) {
    const rest = line.slice(1).trimStart()
    if (rest === '') return true
    if (!rest.startsWith('"')) return false
    const key = rest.slice(1)
    return JSON_KEYS.some(k => k.startsWith(key) || key.startsWith(`${k}"`))
  }
  return false
}

/** Filtro del streaming de UNA ronda: el texto pasa en vivo apenas se sabe que no es una llamada; desde el comienzo
 *  de una llamada (en linea propia, o un "TOOL_CALL" a mitad de linea) se retiene hasta el final de la ronda. La
 *  decision REAL sale de analyzeTextToolCall() sobre el texto completo: el filtro es solo UX. */
export class ToolCallLineGate {
  /** Texto todavia no decidido (el final de la linea en curso que podria ser una llamada). */
  private pending = ''
  /** Desde el comienzo de la primera llamada posible hasta el final de la ronda. */
  private held: string | null = null
  /** Caracteres de la ronda ya soltados (posicion absoluta donde empieza `pending`). */
  private released = 0
  private heldFrom = 0
  private atLineStart = true

  push(text: string): string {
    if (this.held !== null) { this.held += text; return '' }
    this.pending += text
    let out = ''
    for (;;) {
      const buf = this.pending
      // 1) "TOOL_CALL" / "<TOOL_CALL" a mitad de linea, o una linea que ya abre una llamada.
      const lineStartIdx = this.atLineStart ? 0 : buf.indexOf('\n') + 1 || -1
      let holdAt = -1
      const inline = /<\s*TOOL_CALL|TOOL_CALL/i.exec(buf)
      if (inline) holdAt = inline.index
      if (lineStartIdx !== -1) {
        let idx = lineStartIdx
        while (idx !== -1 && idx <= buf.length) {
          const lineEnd = buf.indexOf('\n', idx)
          const line = (lineEnd === -1 ? buf.slice(idx) : buf.slice(idx, lineEnd)).trimStart()
          if (lineOpensCall(line)) {
            const indent = (lineEnd === -1 ? buf.slice(idx) : buf.slice(idx, lineEnd)).length - line.length
            if (holdAt === -1 || idx + indent < holdAt) holdAt = idx + indent
            break
          }
          if (lineEnd === -1) break
          idx = lineEnd + 1
        }
      }
      if (holdAt !== -1) {
        out += buf.slice(0, holdAt)
        this.heldFrom = this.released + holdAt
        this.released += holdAt
        this.held = buf.slice(holdAt)
        this.pending = ''
        return out
      }
      // 2) Soltar todo menos una cola que todavia podria convertirse en llamada.
      let keepFrom = buf.length
      const lastNl = buf.lastIndexOf('\n')
      const lastLineStart = lastNl === -1 ? (this.atLineStart ? 0 : -1) : lastNl + 1
      if (lastLineStart !== -1 && lineMayOpenCall(buf.slice(lastLineStart).trimStart())) keepFrom = lastLineStart
      for (let k = Math.min('<TOOL_CALL'.length, buf.length); k > 0; k--) {
        const tail = buf.slice(buf.length - k)
        if ('TOOL_CALL'.startsWith(tail.toUpperCase()) || '<TOOL_CALL'.startsWith(tail.toUpperCase())) {
          keepFrom = Math.min(keepFrom, buf.length - k)
          break
        }
      }
      const releasedText = buf.slice(0, keepFrom)
      out += releasedText
      this.released += releasedText.length
      if (releasedText.length) this.atLineStart = releasedText.endsWith('\n')
      this.pending = buf.slice(keepFrom)
      return out
    }
  }

  /** Fin de la ronda. Si se despacho, se suelta solo lo retenido que esta ANTES de las llamadas (`blockStart`, indice
   *  en el texto de la ronda) y se descarta el resto; si no, se devuelve todo lo retenido. */
  settle(dispatched: boolean, blockStart?: number): string {
    let rest = (this.held ?? '') + this.pending
    if (dispatched) {
      const keep = this.held !== null && blockStart !== undefined ? Math.max(0, Math.min(rest.length, blockStart - this.heldFrom)) : 0
      rest = rest.slice(0, keep).replace(/\s+$/, '')
    }
    this.pending = ''
    this.held = null
    this.released = 0
    this.heldFrom = 0
    this.atLineStart = true
    return rest
  }
}
