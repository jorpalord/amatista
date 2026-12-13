// Lectura de los eventos de los runtimes (texto del asistente, pasos de herramientas). Funciones PURAS movidas
// tal cual desde App.tsx en E1.5 (docs/_arch/evolucion/CONTRACT_E1_EJECUCION_CONFIABLE.md): main tambien las usa
// para guardar el texto final de Codex y los pasos de herramientas con el mismo criterio que la interfaz.
// Sin imports a proposito: lo usan el proceso principal y el renderer.

export function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : {}
}

export function asString(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

export function asNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

/** Fase 19: "src/App.tsx", "\"tools\" en src/main" (search_files), o el
 *  comando de run_command -- el argumento especifico que antes NO viajaba
 *  en el evento item/toolCall/status (name/phase pelado, indistinguible
 *  entre 2 llamadas seguidas a la misma tool). '' si la tool no tiene
 *  argumento relevante (list_file_history, git_status, etc.). */
export function toolCallTargetLabel(params: Record<string, unknown>): string {
  const command = asString(params.command)
  if (command) return command
  const pattern = asString(params.pattern)
  const path = asString(params.path)
  if (pattern && path) return `"${pattern}" en ${path}`
  if (pattern) return `"${pattern}"`
  return path
}

/** Fase 19: "+X -Y" a partir de params.lineDiff (solo presente en
 *  write_file/apply_patch exitosos) -- '' si no aplica. */
export function lineDiffLabel(params: Record<string, unknown>): string {
  const lineDiff = asRecord(params.lineDiff)
  if (lineDiff.added === undefined && lineDiff.removed === undefined) return ''
  return `+${asNumber(lineDiff.added)} -${asNumber(lineDiff.removed)}`
}

/** Resumen de un item intermedio de un turno de Codex (item/completed que
 *  NO es el mensaje final) para el log de pasos (Pieza 1) — mismo rol que
 *  las lineas "write_file completado" que ya genera apiRuntime. */
export function summarizeCodexItem(itemType: string, item: Record<string, unknown>, fallbackText: string): string {
  if (itemType === 'agentMessage') {
    const trimmed = fallbackText.trim()
    return trimmed ? trimmed.slice(0, 140) : 'Mensaje del agente'
  }
  const command = asString(item.command) || asString(item.cmd)
  if (command) return `Ejecutó: ${command}`.slice(0, 160)
  // Fase 19 (Tarea 0, confirmado en vivo contra el transporte real de
  // codex app-server): el item.type real de escritura/edicion de archivos
  // es "fileChange", con la ruta en item.changes[].path -- NUNCA en
  // item.path/item.file (lo que este codigo chequeaba antes de este fix,
  // sin verificar, y nunca matcheaba). kind.type solo confirmado en vivo
  // para 'add'; 'modify'/'delete' se etiquetan por el nombre que Codex les
  // da, sin inventar un verbo para un kind no verificado.
  if (itemType === 'fileChange') {
    const changes = Array.isArray(item.changes) ? item.changes : []
    const paths = changes.map(change => asString(asRecord(change).path)).filter(Boolean)
    if (paths.length > 0) {
      const firstKind = asString(asRecord(asRecord(changes[0]).kind).type)
      const verb = firstKind === 'add' ? 'Creando' : firstKind === 'delete' ? 'Borrando' : firstKind === 'modify' ? 'Editando' : 'Modificando'
      return `${verb}: ${paths.join(', ')}`
    }
  }
  const path = asString(item.path) || asString(item.file)
  if (path) return `${itemType || 'Item'}: ${path}`
  return `${itemType || 'Item'} completado`
}

export function extractText(value: unknown): string {
  if (typeof value === 'string') return value

  if (Array.isArray(value)) {
    return value
      .map(extractText)
      .filter(Boolean)
      .join('')
  }

  const record = asRecord(value)

  const direct =
    asString(record.delta) ||
    asString(record.text) ||
    asString(record.content) ||
    asString(record.message) ||
    asString(record.output_text) ||
    asString(record.final_output) ||
    asString(record.response)

  if (direct) return direct

  const nestedKeys = [
    'item',
    'turn',
    'result',
    'output',
    'params',
    'content',
    'message'
  ]

  for (const key of nestedKeys) {
    const nested = record[key]
    if (nested) {
      const text = extractText(nested)
      if (text) return text
    }
  }

  return ''
}

export function extractAssistantText(value: unknown): string {
  if (typeof value === 'string') return value

  if (itemIsUserMessage(value)) return ''

  if (Array.isArray(value)) {
    return value
      .map(extractAssistantText)
      .filter(Boolean)
      .join('\n')
  }

  const record = asRecord(value)
  const type = asString(record.type)
  const role = asString(record.role)

  if (
    type === 'agentMessage' ||
    role === 'assistant' ||
    type === 'assistant'
  ) {
    const text =
      asString(record.text) ||
      asString(record.delta) ||
      asString(record.content) ||
      asString(record.message) ||
      extractText(record.content)

    if (text) return text
  }

  if (record.item) {
    const text = extractAssistantText(record.item)
    if (text) return text
  }

  if (record.items) {
    const text = extractAssistantText(record.items)
    if (text) return text
  }

  if (record.turn) {
    const text = extractAssistantText(record.turn)
    if (text) return text
  }

  if (record.result) {
    const text = extractAssistantText(record.result)
    if (text) return text
  }

  if (record.output) {
    const text = extractAssistantText(record.output)
    if (text) return text
  }

  return ''
}

export function itemIsUserMessage(value: unknown): boolean {
  const record = asRecord(value)
  const item = asRecord(record.item ?? value)
  const type = asString(item.type)
  const role = asString(item.role)
  return type === 'userMessage' || role === 'user'
}

/** E1.5: linea de "paso" de una herramienta terminada (`item/toolCall/status` con phase 'done'). Misma logica
 *  que el renderer usaba inline (App.tsx, handleAgentEvent) para pushTurnStep. */
export function formatToolDoneStep(params: Record<string, unknown>): string {
  const toolName = asString(params.name) || 'tool'
  const target = toolCallTargetLabel(params)
  const ok = params.ok !== false
  const errorDetail = asString(params.detail).trim()
  const diff = ok ? lineDiffLabel(params) : ''
  const suffix = [target, diff].filter(Boolean).join(', ')
  return ok
    ? (suffix ? `${toolName} completado (${suffix})` : `${toolName} completado`)
    : errorDetail ? `${toolName} fallo: ${errorDetail}` : `${toolName} fallo`
}

/** Etiquetas en palabras del resumen de pasos de una respuesta ("Editó 2 archivos, leyó 1 archivo"). `failed*` es lo
 *  que NO se completo (rechazado por el usuario o con error): nunca se cuenta como hecho. */
export const TOOL_STEP_LABELS: Record<string, { one: string; many: string; failedOne: string; failedMany: string }> = {
  run_command: { one: 'ejecutó 1 comando', many: 'ejecutó {n} comandos', failedOne: '1 comando no se ejecutó', failedMany: '{n} comandos no se ejecutaron' },
  read_file: { one: 'leyó 1 archivo', many: 'leyó {n} archivos', failedOne: '1 archivo no se leyó', failedMany: '{n} archivos no se leyeron' },
  write_file: { one: 'editó 1 archivo', many: 'editó {n} archivos', failedOne: '1 archivo no se editó', failedMany: '{n} archivos no se editaron' },
  list_dir: { one: 'exploró 1 carpeta', many: 'exploró {n} carpetas', failedOne: '1 carpeta no se exploró', failedMany: '{n} carpetas no se exploraron' },
  git_status: { one: 'consultó git status', many: 'consultó git status ({n}x)', failedOne: 'git status falló', failedMany: 'git status falló ({n}x)' },
  git_diff: { one: 'consultó git diff', many: 'consultó git diff ({n}x)', failedOne: 'git diff falló', failedMany: 'git diff falló ({n}x)' },
  // Q1: la memoria de Q. Recordar y olvidar los confirma el usuario: si dice que no, no se cuenta como hecho.
  q_buscar_memoria: { one: 'buscó en su memoria', many: 'buscó en su memoria ({n}x)', failedOne: 'la búsqueda en la memoria falló', failedMany: 'la búsqueda en la memoria falló ({n}x)' },
  q_recordar: { one: 'recordó 1 dato', many: 'recordó {n} datos', failedOne: '1 recuerdo no se guardó', failedMany: '{n} recuerdos no se guardaron' },
  q_olvidar: { one: 'olvidó 1 recuerdo', many: 'olvidó {n} recuerdos', failedOne: '1 recuerdo no se olvidó', failedMany: '{n} recuerdos no se olvidaron' },
  // Pasos que no son una herramienta: se reconocen por la primera palabra de su nombre (BACKGROUND_TASK_STEP de
  // claude-live-session.ts y FORMAT_CORRECTION_STEP de ipc-agent.ts).
  Tarea: { one: 'esperó 1 tarea en segundo plano', many: 'esperó {n} tareas en segundo plano', failedOne: '1 tarea en segundo plano falló', failedMany: '{n} tareas en segundo plano fallaron' },
  Llamada: { one: 'repitió 1 llamada ilegible', many: 'repitió {n} llamadas ilegibles', failedOne: '1 llamada ilegible', failedMany: '{n} llamadas ilegibles' },
  // Q2: el taller.
  q_ver_taller: { one: 'miró el taller', many: 'miró el taller ({n}x)', failedOne: 'no pudo mirar el taller', failedMany: 'no pudo mirar el taller ({n}x)' },
  q_delegar: { one: 'delegó 1 pedido', many: 'delegó {n} pedidos', failedOne: '1 pedido no se delegó', failedMany: '{n} pedidos no se delegaron' }
}

/** Un paso que no se completo, en el formato de `formatToolDoneStep` ("write_file fallo" o "write_file fallo: ..."). */
function isFailedStep(step: string): boolean {
  return /^\S+ fallo(?::|$)/.test(step)
}

/**
 * "Editó 1 archivo, leyó 2 archivos, 1 archivo no se editó" a partir de las lineas de los pasos (ej. "write_file
 * completado", "run_command fallo: ..."). Lo hecho primero y despues, aparte, lo que no se completo.
 */
export function summarizeToolSteps(steps: string[]): string {
  if (steps.length === 0) return ''
  const done = new Map<string, number>()
  const failed = new Map<string, number>()
  for (const step of steps) {
    const toolName = step.split(' ')[0]
    const counts = isFailedStep(step) ? failed : done
    counts.set(toolName, (counts.get(toolName) ?? 0) + 1)
  }
  const doneParts = Array.from(done.entries()).map(([name, count]) => {
    const label = TOOL_STEP_LABELS[name]
    if (!label) return `${name} x${count}`
    return count === 1 ? label.one : label.many.replace('{n}', String(count))
  })
  const failedParts = Array.from(failed.entries()).map(([name, count]) => {
    const label = TOOL_STEP_LABELS[name]
    if (!label) return `${name} falló x${count}`
    return count === 1 ? label.failedOne : label.failedMany.replace('{n}', String(count))
  })
  const joined = [...doneParts, ...failedParts].join(', ')
  return joined.charAt(0).toUpperCase() + joined.slice(1)
}

/** E1.5: estado "herramienta en curso" (`item/toolCall/status` con phase 'start'). Misma logica que el renderer usaba
 *  inline; main lo guarda para la foto al reconectar. */
/** Q1: la memoria de Q, en palabras (recordar y olvidar esperan la confirmacion del usuario). */
const Q_TOOL_STATUS: Record<string, string> = {
  q_buscar_memoria: 'Buscando en la memoria',
  q_recordar: 'Esperando que confirmes el recuerdo',
  q_olvidar: 'Esperando que confirmes el olvido',
  q_ver_taller: 'Mirando el taller',
  q_delegar: 'Delegando al taller (confirmás y el panel trabaja)'
}

export function formatToolRunningStatus(params: Record<string, unknown>): string {
  const toolName = asString(params.name) || 'tool'
  if (Q_TOOL_STATUS[toolName]) return Q_TOOL_STATUS[toolName]
  const target = toolCallTargetLabel(params)
  return target ? `Ejecutando: ${toolName} (${target})` : `Ejecutando: ${toolName}`
}

/** Id de turno de Codex en un evento (mismo criterio que el renderer: turnId, turn_id o turn.id); '' si no hay. */
export function codexTurnKey(params: Record<string, unknown>): string {
  return asString(params.turnId) || asString(params.turn_id) || asString(asRecord(params.turn).id)
}

/** Mensaje de error de Codex en un evento ('error' o 'turn/completed' con error); '' si no hay. Movida tal cual
 *  desde App.tsx en E1.5. */
export function extractCodexError(value: unknown): string {
  const record = asRecord(value)
  const error = asRecord(record.error)
  const turn = asRecord(record.turn)
  const turnError = asRecord(turn.error)
  const nestedError = asRecord(asRecord(record.params).error)

  return (
    asString(error.message) ||
    asString(turnError.message) ||
    asString(nestedError.message) ||
    asString(record.message)
  )
}

/** E1.5: avisos de sistema que un evento de agente agrega al chat. */
export type EventNoticeKey = 'codexError' | 'agentError' | 'approval' | 'stopped'

/**
 * E1.5 (docs/_arch/evolucion/CONTRACT_E1_EJECUCION_CONFIABLE.md §3.3): los avisos de sistema que un evento de
 * `agent:event` agrega al chat, con el texto EXACTO que muestra la interfaz (App.tsx, handleAgentEvent). Antes solo
 * los creaba (y guardaba) la interfaz al procesar el evento: un evento de un chat en segundo plano vivia en el
 * eventLog y el aviso se perdia si nadie lo reproducia. Ahora main los guarda al emitir el evento y manda los ids en
 * `noticeIds`; la interfaz muestra el mismo aviso con ese id (sin guardarlo de nuevo).
 *
 * Los avisos que main ya guardaba antes (respaldo de tiempo, DeepSeek) traen `params.messageId` y no se repiten aca.
 */
export function eventSystemNotices(event: Record<string, unknown>): Partial<Record<EventNoticeKey, string>> {
  const kind = asString(event.kind)
  const method = asString(event.method)
  const params = asRecord(event.params)
  const notices: Partial<Record<EventNoticeKey, string>> = {}

  const codexError = method === 'error' || method === 'turn/completed' ? extractCodexError(params) : ''
  if (codexError) notices.codexError = `ERROR CODEX: ${codexError}`

  if (kind === 'serverRequest') {
    const asksApproval = method.includes('requestApproval') || method.includes('/request') || method.includes('elicitation')
    if (asksApproval && (typeof event.id === 'number' || typeof event.id === 'string')) {
      notices.approval = `El agente requiere aprobacion: ${method || 'server/request'}`
    }
    return notices
  }
  if (kind !== 'notification' && kind !== 'raw') return notices

  if ((method === 'error' || method.endsWith('/error')) && !asString(params.messageId)) {
    const errorText = extractText(params.error) || extractText(params) || 'Error del agente sin detalle.'
    notices.agentError = `ERROR AGENTE: ${errorText}`
  }
  if (method === 'turn/cancelled' && !asString(params.partialText).trim()) {
    notices.stopped = 'Turno detenido por el usuario.'
  }
  return notices
}
