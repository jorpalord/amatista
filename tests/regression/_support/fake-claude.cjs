// Claude Code falso: habla stream-json como el binario real (formas medidas con claude 2.1.332, 2026-12-13): `init` en
// cada turno, deltas parciales, costo y tiempo ACUMULADOS en `result`, y el despertar solo al terminar una tarea en
// segundo plano. El escenario sale de una palabra en MAYUSCULAS del mensaje. Cada arranque y cada mensaje recibido
// quedan en FAKE_CLAUDE_LOG.
const fs = require('node:fs')
const readline = require('node:readline')
const argv = process.argv.slice(2)
const log = entry => fs.appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify({ pid: process.pid, ...entry }) + '\n')
const out = message => process.stdout.write(JSON.stringify(message) + '\n')
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const flag = name => argv[argv.indexOf(name) + 1]
const mode = argv.includes('--dangerously-skip-permissions') ? 'bypassPermissions' : flag('--permission-mode')
log({ start: argv })

let messages = 0, turns = 0, cost = 0, apiMs = 0, dieOnNext = false, resumeOnEnd = null
const init = () => out({ type: 'system', subtype: 'init', permissionMode: mode, tools: [], mcp_servers: [] })
function say(text, parent = null) {
  const id = `msg_${++messages}`
  const event = event => out({ type: 'stream_event', parent_tool_use_id: parent, event })
  event({ type: 'message_start', message: { id } })
  event({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
  for (const piece of text.match(/.{1,6}/gs)) event({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: piece } })
  out({ type: 'assistant', parent_tool_use_id: parent, message: { id, model: 'claude-falso', content: [{ type: 'text', text }] } })
}
const use = (id, name, input, parent = null) => out({ type: 'assistant', parent_tool_use_id: parent, message: { id: `msg_${++messages}`, model: 'claude-falso', content: [{ type: 'tool_use', id, name, input }] } })
const used = (id, content, isError = false, parent = null) => out({ type: 'user', parent_tool_use_id: parent, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content, ...(isError ? { is_error: true } : {}) }] } })
function result(text, extra = {}) {
  cost += 0.25; apiMs += 1000
  out({ type: 'result', subtype: 'success', is_error: false, result: text, session_id: 'falsa', total_cost_usd: cost, duration_api_ms: apiMs, usage: { input_tokens: 10, output_tokens: 5, output_tokens_details: { thinking_tokens: 1 } }, ...extra })
}

async function turn(text) {
  if (dieOnNext) process.exit(1)
  turns++
  if (text.includes('MUERE')) { process.stderr.write('credenciales vencidas'); process.exit(1) }
  init()
  if (text.includes('HERRAMIENTAS')) {
    say('Voy a leer.')
    use('t1', 'Read', { file_path: require('node:path').join(process.cwd(), 'docs', 'a.md') })
    use('t2', 'Bash', { command: 'npm test' })
    use('t3', 'mcp__amatista-lsp__send_to_window', { destino: 'x' })
    used('t1', 'contenido')
    used('t2', [{ type: 'text', text: '<tool_use_error>Exit code 1\nmas' }], true)
    used('t3', 'ok')
    use('t4', 'Task', { description: 'buscar' })
    say('texto del subagente', 't4')
    use('t5', 'Read', { file_path: 'x' }, 't4')
    used('t5', 'y', false, 't4')
    used('t4', 'listo')
    say('Listo.')
    return result('Listo.')
  }
  if (text.includes('FONDO')) {
    out({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'b1' }] })
    say('Lanzado.')
    result('Lanzado.')
    resumeOnEnd = async () => {
      if (text.includes('ETERNO')) { setInterval(() => {}, 1000); return }
      await wait(60)
      out({ type: 'system', subtype: 'background_tasks_changed', tasks: [] })
      init()
      say('La tarea termino bien.')
      result('La tarea termino bien.')
      await wait(20)
      process.exit(0)
    }
    return
  }
  if (text.includes('TRABAJARYMORIR')) { use('t9', 'Bash', { command: 'git push' }); await wait(30); process.exit(1) }
  if (text.includes('COLGAR')) { say('Parcial'); return }
  if (text.includes('INEXISTENTE')) {
    out({ type: 'assistant', parent_tool_use_id: null, message: { id: 'sint', model: '<synthetic>', content: [{ type: 'text', text: 'API Error: modelo inexistente' }] } })
    return result('API Error: modelo inexistente', { is_error: true, api_error_status: 404 })
  }
  if (text.includes('AGOTAR')) return result('', { is_error: true, subtype: 'error_max_turns' })
  const reply = `Respuesta ${turns} de ${process.pid}`
  say(reply)
  if (text.includes('CAMBIARMODO')) out({ type: 'system', subtype: 'status', permissionMode: 'bypassPermissions' })
  result(reply)
  if (text.includes('CAER')) dieOnNext = true
  // Cada senal de que el modelo arranco solo, por separado: alcanza con una para cortarlo.
  if (text.includes('DESPERTARINIT')) { await wait(60); init() }
  if (text.includes('DESPERTARMODELO')) { await wait(60); say('Trabajo que nadie pidio') }
}

const input = readline.createInterface({ input: process.stdin })
input.on('line', line => {
  const content = JSON.parse(line).message.content
  const text = content.find(block => block.type === 'text').text
  log({ text, blocks: content.map(block => block.type) })
  void turn(text.split('Mensaje actual del usuario:').at(-1))
})
input.on('close', () => { if (resumeOnEnd) void resumeOnEnd(); else process.exit(0) })
