// Un proceso `claude` VIVO por chat (fix 2026-12-13, "Claude super lenta": docs/_arch/CONTRACT.md).
//
// Antes cada mensaje arrancaba un proceso nuevo, le mandaba el historial entero y la respuesta aparecia recien al final
// (--output-format json). Ahora el proceso queda abierto con --input-format/--output-format stream-json: del segundo
// mensaje en adelante no hay arranque, el modelo conserva lo que ya leyo y el texto se ve mientras se escribe.
//
// Lo que se midio contra el binario real (claude 2.1.332) y este archivo respeta:
//  - `--max-turns` se cuenta por mensaje, no por proceso.
//  - `total_cost_usd` y `duration_api_ms` del `result` son ACUMULADOS del proceso; `usage` es de ese mensaje. Se informa
//    solo la parte de este turno.
//  - Si queda una tarea en segundo plano al terminar, el proceso vivo se DESPIERTA SOLO y corre otro turno. Con un
//    proceso por mensaje el CLI esperaba la tarea y contestaba con su resultado. Se conserva eso: se cierra la entrada
//    (lo mismo que hacia un proceso por mensaje) y el turno termina cuando el CLI termina.
//  - Cualquier actividad del modelo SIN un turno de Amatista abierto corta el proceso: nada trabaja sin que el usuario
//    lo haya pedido ni lo vea.
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { killProcessTree } from './process-tree'
import { isRejectedRateLimitEvent } from './run-error'

type Json = Record<string, unknown>

export interface ClaudeTurnHooks {
  onText?: (delta: string) => void
  onToolStatus?: (params: Json) => void
}

export interface ClaudeTurnOutcome {
  /** Todo lo que Claude escribio en el turno, en orden (lo mismo que se vio en vivo). */
  text: string
  /** El `result` del CLI, con costo, tiempo y tokens de ESTE turno. null: el proceso termino bien sin `result`. */
  record: Json | null
  stderr: string
  rateLimitRejected: boolean
}

/** El proceso termino antes de dar el resultado del turno. */
export class ClaudeProcessEndedError extends Error {
  constructor(
    readonly code: number | null,
    readonly stderr: string,
    readonly partialText: string,
    /** false: no llego nada del modelo en este turno, asi que ninguna herramienta corrio y se puede reintentar. */
    readonly sawActivity: boolean,
    readonly rateLimitRejected: boolean
  ) {
    super(`claude termino con codigo ${String(code)}`)
  }
}

export const BACKGROUND_TASK_STEP = 'Tarea en segundo plano de Claude'

const record = (value: unknown): Json => (typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Json : {})
const str = (value: unknown): string => (typeof value === 'string' ? value : '')
const num = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) ? value : undefined)
const list = (value: unknown): Json[] => (Array.isArray(value) ? value.map(record) : [])

/** Herramientas MCP de Amatista que no avisan su estado por el pipe (mcp-approval-pipe.ts). Las demas ya lo hacen:
 *  repetirlo mostraria el paso dos veces. */
const SILENT_AMATISTA_TOOLS = new Set([
  'find_definition', 'find_references', 'list_symbols', 'get_diagnostics', 'read_image', 'extract_video_frame', 'render_3d_model'
])

/** El paso que muestra Amatista para una herramienta de Claude, con los nombres que ya usa la interfaz. null: no se muestra. */
export function claudeToolStep(name: string, input: unknown, workspace: string): Json | null {
  const args = record(input)
  const shown = (value: unknown): string => {
    const raw = str(value)
    if (!raw || !path.isAbsolute(raw)) return raw
    const relative = path.relative(workspace, raw)
    return relative && !relative.startsWith('..') && !path.isAbsolute(relative) ? relative : raw
  }
  const withPath = (step: string, value: unknown): Json => (shown(value) ? { name: step, path: shown(value) } : { name: step })
  switch (name) {
    case 'Read': return withPath('read_file', args.file_path)
    case 'Write':
    case 'Edit':
    case 'MultiEdit': return withPath('write_file', args.file_path)
    case 'NotebookEdit': return withPath('write_file', args.notebook_path)
    case 'LS': return withPath('list_dir', args.path)
    case 'Glob':
    case 'Grep': return { ...withPath('search_files', args.path), ...(str(args.pattern) ? { pattern: str(args.pattern) } : {}) }
    case 'Bash':
    case 'PowerShell': return { name: 'run_command', ...(str(args.command) ? { command: str(args.command) } : {}) }
  }
  const amatista = /^mcp__amatista-[a-z]+__(.+)$/.exec(name)
  if (amatista) return SILENT_AMATISTA_TOOLS.has(amatista[1]) ? withPath(amatista[1], args.path) : null
  const mcp = /^mcp__(.+?)__(.+)$/.exec(name)
  return { name: mcp ? `${mcp[1]}:${mcp[2]}`.replace(/\s+/g, '_') : name || 'tool' }
}

/** Primer texto del resultado de una herramienta que fallo, corto, para el paso "X fallo: ...". */
function errorDetail(content: unknown): string {
  const text = typeof content === 'string' ? content : list(content).map(block => str(block.text)).find(Boolean) ?? ''
  const line = text.replace(/<\/?tool_use_error>/g, '').trim().split('\n')[0] ?? ''
  return line.length > 200 ? `${line.slice(0, 199)}…` : line
}

/** Suma los tokens de varios `result` del mismo turno (uno por cada vez que el CLI retomo tras una tarea). */
export function sumUsage(results: readonly Json[]): Json {
  const add = (a: Json, b: Json): Json => {
    const out: Json = { ...a }
    for (const [key, value] of Object.entries(b)) {
      if (num(value) !== undefined) out[key] = (num(out[key]) ?? 0) + (value as number)
      else if (typeof value === 'object' && value !== null && !Array.isArray(value)) out[key] = add(record(out[key]), record(value))
      else out[key] = value
    }
    return out
  }
  return results.map(result => record(result.usage)).reduce(add, {})
}

interface Turn {
  hooks: ClaudeTurnHooks
  resolve: (outcome: ClaudeTurnOutcome) => void
  reject: (error: Error) => void
  blocks: string[]
  streamedMessages: Set<string>
  tools: Map<string, Json>
  results: Json[]
  waitingBackground: boolean
  sawActivity: boolean
  rateLimitRejected: boolean
  stderr: string
}

export class ClaudeLiveSession {
  private turn: Turn | null = null
  private ended = false
  private exitCode: number | null = null
  private inputClosed = false
  /** No se reusa para otro mensaje, pero el turno en curso es valido. */
  private tainted = false
  /** Lo corto Amatista (Detener, desconectar, actividad sin turno): lo que haya quedado a medias no es una respuesta. */
  private killed = false
  private backgroundTasks = 0
  private permissionMode: string | null = null
  private costSeen = 0
  private apiMsSeen = 0

  constructor(
    readonly child: ChildProcessWithoutNullStreams,
    /** Con que se arranco (flags, entorno y herramientas): si cambia, este proceso ya no sirve. */
    readonly fingerprint: string,
    private readonly workspace: string,
    private readonly onLog: (type: 'stdout' | 'stderr', text: string) => void
  ) {
    createInterface({ input: child.stdout }).on('line', line => this.onLine(line))
    child.stderr.on('data', chunk => {
      const text = String(chunk)
      if (this.turn) this.turn.stderr += text
      this.onLog('stderr', text)
    })
    // Si el proceso cierra su entrada antes de que termine el write, Node emite 'error' en el socket: sin este handler
    // tiraria Amatista entera. La salida del proceso igual llega por 'exit'.
    child.stdin.on('error', () => {})
    child.on('error', error => {
      this.ended = true
      const turn = this.takeTurn()
      turn?.reject(error)
    })
    child.on('exit', code => {
      this.ended = true
      this.exitCode = code
      // 'exit' puede llegar antes que las ultimas lineas de stdout ('close'), y 'close' puede demorarse si un nieto
      // heredo la salida: lo primero que pase.
      const timer = setTimeout(() => this.onEnded(), 500)
      child.once('close', () => { clearTimeout(timer); this.onEnded() })
    })
  }

  /** Puede recibir otro mensaje. */
  get reusable(): boolean {
    return !this.ended && !this.inputClosed && !this.tainted && !this.killed && !this.turn
  }

  /** Corre un turno: un mensaje de usuario, hasta el `result` que lo cierra. */
  run(content: unknown[], hooks: ClaudeTurnHooks): Promise<ClaudeTurnOutcome> {
    if (this.turn) return Promise.reject(new Error('Claude ya tiene un turno en curso en este chat.'))
    return new Promise<ClaudeTurnOutcome>((resolve, reject) => {
      this.turn = {
        hooks, resolve, reject, blocks: [], streamedMessages: new Set(), tools: new Map(), results: [],
        waitingBackground: false, sawActivity: false, rateLimitRejected: false, stderr: ''
      }
      if (this.ended) { this.onEnded(); return }
      this.child.stdin.write(`${JSON.stringify({ type: 'user', message: { role: 'user', content } })}\n`)
    })
  }

  /** Corta el proceso con todo lo que haya lanzado. */
  kill(): void {
    this.killed = true
    killProcessTree(this.child)
  }

  private takeTurn(): Turn | null {
    const turn = this.turn
    this.turn = null
    return turn
  }

  private onLine(line: string): void {
    const trimmed = line.trim()
    if (!trimmed) return
    let message: Json
    try {
      message = record(JSON.parse(trimmed))
    } catch {
      this.onLog('stdout', trimmed)
      return
    }
    if (this.turn && isRejectedRateLimitEvent(message)) this.turn.rateLimitRejected = true
    const type = str(message.type)
    if (type === 'system') this.onSystem(message)
    else if (type === 'stream_event' || type === 'assistant') this.onModel(type, message)
    else if (type === 'user') this.onToolResults(message)
    else if (type === 'result' || typeof message.is_error === 'boolean') this.onResult(message)
  }

  private onSystem(message: Json): void {
    const subtype = str(message.subtype)
    const mode = str(message.permissionMode)
    if (mode) {
      // El modo de permisos se fija al arrancar. Si algo lo cambio en el camino, el proceso no se vuelve a usar.
      if (this.permissionMode === null) this.permissionMode = mode
      else if (this.permissionMode !== mode) this.tainted = true
    }
    if (subtype === 'background_tasks_changed') this.backgroundTasks = Array.isArray(message.tasks) ? message.tasks.length : 0
    if (subtype === 'init' && !this.turn) this.killUnattended()
  }

  private killUnattended(): void {
    if (this.killed) return
    this.onLog('stderr', 'Claude empezo a trabajar sin un mensaje del usuario: se corto su proceso.')
    this.kill()
  }

  private onModel(type: string, message: Json): void {
    const turn = this.turn
    if (!turn) { this.killUnattended(); return }
    turn.sawActivity = true
    if (message.parent_tool_use_id) return // un subagente: su trabajo se ve como el paso que lo lanzo
    if (type === 'stream_event') {
      const event = record(message.event)
      const kind = str(event.type)
      if (kind === 'message_start') turn.streamedMessages.add(str(record(event.message).id))
      else if (kind === 'content_block_start' && str(record(event.content_block).type) === 'text') turn.blocks.push('')
      else if (kind === 'content_block_delta' && str(record(event.delta).type) === 'text_delta') this.pushText(turn, str(record(event.delta).text))
      return
    }
    const body = record(message.message)
    const alreadyStreamed = turn.streamedMessages.has(str(body.id))
    for (const block of list(body.content)) {
      const blockType = str(block.type)
      // '<synthetic>': texto que arma el propio CLI (errores de API). Viaja en el `result`, no es una respuesta.
      if (blockType === 'text' && !alreadyStreamed && str(body.model) !== '<synthetic>') {
        turn.blocks.push('')
        this.pushText(turn, str(block.text))
      } else if (blockType === 'tool_use') {
        const step = claudeToolStep(str(block.name), block.input, this.workspace)
        if (!step) continue
        turn.tools.set(str(block.id), step)
        turn.hooks.onToolStatus?.({ ...step, phase: 'start' })
      }
    }
  }

  private pushText(turn: Turn, text: string): void {
    if (!text) return
    if (turn.blocks.length === 0) turn.blocks.push('')
    const last = turn.blocks.length - 1
    // El separador va con el primer texto visible de un bloque nuevo, si antes ya se escribio algo.
    const separator = !turn.blocks[last].trim() && text.trim() && turn.blocks.slice(0, last).some(block => block.trim()) ? '\n\n' : ''
    turn.blocks[last] += text
    turn.hooks.onText?.(separator + text)
  }

  private onToolResults(message: Json): void {
    const turn = this.turn
    if (!turn) return // las de un subagente no estan en `tools`: nunca se mostraron
    for (const block of list(record(message.message).content)) {
      if (str(block.type) !== 'tool_result') continue
      const id = str(block.tool_use_id)
      const step = turn.tools.get(id)
      if (!step) continue
      turn.tools.delete(id)
      const ok = block.is_error !== true
      const detail = ok ? '' : errorDetail(block.content)
      turn.hooks.onToolStatus?.({ ...step, phase: 'done', ok, ...(detail ? { detail } : {}) })
      // Varias a la vez: si otra sigue corriendo, el estado vuelve a ella (y el reloj de inactividad sigue en pausa).
      const pending = [...turn.tools.values()].at(-1)
      if (pending) turn.hooks.onToolStatus?.({ ...pending, phase: 'start' })
    }
  }

  private onResult(message: Json): void {
    const turn = this.turn
    if (!turn) return
    turn.sawActivity = true
    turn.results.push(message)
    if (this.backgroundTasks > 0 && message.is_error !== true) {
      if (!turn.waitingBackground) {
        turn.waitingBackground = true
        turn.hooks.onToolStatus?.({ name: BACKGROUND_TASK_STEP, phase: 'start' })
      }
      this.inputClosed = true
      this.child.stdin.end()
      return
    }
    this.settle()
  }

  private settle(): void {
    const turn = this.takeTurn()
    if (!turn) return
    if (turn.waitingBackground) turn.hooks.onToolStatus?.({ name: BACKGROUND_TASK_STEP, phase: 'done', ok: true })
    const last = turn.results.at(-1) ?? null
    const text = turnText(turn.blocks)
    turn.resolve({ text, record: last && this.ownShare(last, turn.results), stderr: turn.stderr, rateLimitRejected: turn.rateLimitRejected })
  }

  /** El ultimo `result` con los numeros de este turno: costo y tiempo sin lo ya informado, tokens sumados. */
  private ownShare(last: Json, results: readonly Json[]): Json {
    const share = (total: number | undefined, seen: number): number | undefined =>
      total === undefined ? undefined : total >= seen ? total - seen : total
    const cost = num(last.total_cost_usd)
    const apiMs = num(last.duration_api_ms)
    const ownCost = share(cost, this.costSeen)
    const ownApiMs = share(apiMs, this.apiMsSeen)
    if (cost !== undefined) this.costSeen = cost
    if (apiMs !== undefined) this.apiMsSeen = apiMs
    return {
      ...last,
      ...(ownCost !== undefined ? { total_cost_usd: Math.round(ownCost * 1e8) / 1e8 } : {}),
      ...(ownApiMs !== undefined ? { duration_api_ms: ownApiMs } : {}),
      ...(results.length > 1 ? { usage: sumUsage(results) } : {})
    }
  }

  private onEnded(): void {
    const turn = this.turn
    if (!turn) return
    // Con la entrada cerrada por una tarea en segundo plano, el CLI termina solo: el turno es lo que haya contestado.
    // Codigo 0 sin `result`: mismo criterio que antes (no es un error).
    if (!this.killed && (turn.results.length > 0 || this.exitCode === 0)) { this.settle(); return }
    this.takeTurn()
    turn.reject(new ClaudeProcessEndedError(this.exitCode, turn.stderr, turnText(turn.blocks), turn.sawActivity, turn.rateLimitRejected))
  }
}

function turnText(blocks: readonly string[]): string {
  return blocks.map(block => block.trim()).filter(Boolean).join('\n\n')
}
