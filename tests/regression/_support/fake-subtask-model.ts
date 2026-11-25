// E3.1: modelo falso (protocolo openai-chat) para las sub-tareas en segundo plano de parallel_ask. Responde segun el
// TEXTO del ultimo pedido del usuario, asi cada sub-tarea de un mismo reparto sigue su propio guion:
//  - "ESCRIBIR <archivo>": pide write_file de ese archivo (contenido "hola"); con el resultado, responde "LISTO <archivo>".
//  - "COLGAR": no responde hasta que la prueba lo suelte (release) o el cliente corte el pedido (cancelacion).
//  - "REPARTIR a | b | c": pide parallel_ask con esas sub-tareas; con el resultado, responde "REPARTIDO: <resultado>".
//  - "FALLAR": responde HTTP 500 (el turno falla).
//  - cualquier otro: "RESPUESTA: <texto del pedido>".
// E3.2: anota tambien el `model` de cada pedido (para ver que modelo eligio el humano para cada nodo).
// Un servidor HTTP de verdad en 127.0.0.1: el runtime real (ApiAgentRuntime) le habla como a cualquier proveedor.
import http from 'node:http'

interface Held { res: http.ServerResponse; text: string }

export interface FakeSubtaskModel {
  endpoint: string
  /** Texto del ultimo pedido del usuario, uno por request recibido. */
  requests: string[]
  /** E3.2: lo mismo, con el `model` que mando el runtime. */
  calls: Array<{ text: string; model: string }>
  /** Pedidos "COLGAR" esperando ahora, y el maximo que hubo a la vez. */
  held(): number
  maxHeld(): number
  /** false: los "COLGAR" que lleguen desde ahora responden al toque. */
  setHolding(value: boolean): void
  /** Suelta los colgados con su "RESPUESTA: ...". */
  release(): void
  close(): Promise<void>
}

function lastUserText(body: Record<string, unknown>): { text: string; afterTool: boolean; toolText: string } {
  const messages = Array.isArray(body.messages) ? body.messages as Array<{ role?: string; content?: unknown }> : []
  let userAt = -1
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user') { userAt = i; break }
  }
  const content = userAt >= 0 ? messages[userAt].content : ''
  const text = typeof content === 'string'
    ? content
    : Array.isArray(content) ? content.map(part => (part as { text?: string }).text ?? '').join('') : ''
  const tools = messages.slice(userAt + 1).filter(message => message.role === 'tool')
  const toolText = tools.length ? String(tools[tools.length - 1].content ?? '') : ''
  return { text, afterTool: tools.length > 0, toolText }
}

function reply(res: http.ServerResponse, message: Record<string, unknown>): void {
  if (res.writableEnded || res.destroyed) return
  res.writeHead(200, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', ...message } }], usage: { total_tokens: 2 } }))
}

export async function startFakeSubtaskModel(): Promise<FakeSubtaskModel> {
  const requests: string[] = []
  const calls: Array<{ text: string; model: string }> = []
  let held: Held[] = []
  let maxHeld = 0
  let holding = true
  let toolCallSeq = 0
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', chunk => { raw += chunk })
    req.on('end', () => {
      const body = JSON.parse(raw || '{}') as Record<string, unknown>
      const { text, afterTool, toolText } = lastUserText(body)
      requests.push(text)
      calls.push({ text, model: String(body.model ?? '') })
      if (text.includes('FALLAR')) {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'falla a proposito' } }))
        return
      }
      const split = /REPARTIR (.+)/.exec(text)
      if (split) {
        if (afterTool) return reply(res, { content: `REPARTIDO: ${toolText}` })
        toolCallSeq++
        const subtasks = split[1].split('|').map(item => item.trim()).filter(Boolean)
        return reply(res, {
          content: null,
          tool_calls: [{ id: `call_${toolCallSeq}`, type: 'function', function: { name: 'parallel_ask', arguments: JSON.stringify({ subtasks }) } }]
        })
      }
      const write = /ESCRIBIR (\S+)/.exec(text)
      if (write) {
        if (afterTool) return reply(res, { content: `LISTO ${write[1]}` })
        toolCallSeq++
        return reply(res, {
          content: null,
          tool_calls: [{ id: `call_${toolCallSeq}`, type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: write[1], content: 'hola' }) } }]
        })
      }
      if (text.includes('COLGAR') && holding) {
        const entry: Held = { res, text }
        held.push(entry)
        maxHeld = Math.max(maxHeld, held.length)
        // El cliente corto (cancelacion real del turno): ya no cuenta como esperando.
        res.on('close', () => { held = held.filter(item => item !== entry) })
        return
      }
      reply(res, { content: `RESPUESTA: ${text}` })
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  const release = (): void => {
    const pending = held
    held = []
    for (const entry of pending) reply(entry.res, { content: `RESPUESTA: ${entry.text}` })
  }
  return {
    // "127.1" y no "127.0.0.1": connectSessionForWindow rechaza endpoints con localhost/127.0.0.1 (guard de Ollama);
    // la URL lo normaliza al mismo loopback (el mismo truco que los E2E del modelo falso).
    endpoint: `http://127.1:${port}/v1`,
    requests,
    calls,
    held: () => held.length,
    maxHeld: () => maxHeld,
    setHolding: value => { holding = value },
    release,
    close: () => {
      holding = false
      release()
      return new Promise<void>(resolve => { server.close(() => resolve()) })
    }
  }
}

export async function until(condition: () => boolean, timeoutMs = 5000): Promise<void> {
  const started = Date.now()
  while (!condition()) {
    if (Date.now() - started > timeoutMs) throw new Error('la condicion no se cumplio a tiempo')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}
