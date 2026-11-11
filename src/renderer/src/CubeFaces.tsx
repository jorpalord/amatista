// Espacio cubico, K3 (docs/_experiments/cubic-interface/DISENO_V2_PANELES_Y_XR.md, D2): el contenido de las caras de
// arriba y abajo. Siempre son del chat del panel sobre el que se inclino el cubo (el de frente en el anillo): al girar el
// anillo, cambian. Los datos salen de main (tasks:* y chat:overview, que no dependen del cubo); aca solo se dibujan.
// `live`: la cara esta de frente. Mientras tanto se mantiene al dia (un turno puede estar corriendo); si no, se lee una
// vez por chat.
import { useCallback, useEffect, useRef, useState } from 'react'
import type { ChatOverview, MemoryTopic, TodoItem } from '../../shared/types'
import { authModeLabel, sandboxLabel, todoProgress } from '../../shared/chat-overview'
import { ActiveTaskSection } from './TaskPanel'

export interface InfoFaceProps {
  chatId: string | null
  title: string
  live: boolean
}

const REFRESH_MS = 3000

/** El resumen del chat. undefined = cargando; null = no se pudo leer (o no hay chat). */
export function useChatOverview(chatId: string | null, live: boolean): ChatOverview | null | undefined {
  const [overview, setOverview] = useState<ChatOverview | null | undefined>(undefined)
  // El cubo gira: una respuesta que llega tarde no puede pintar los datos de otro chat.
  const chatRef = useRef(chatId)
  chatRef.current = chatId
  const refresh = useCallback(async (): Promise<void> => {
    const forChat = chatId
    if (!forChat) { setOverview(null); return }
    let value: ChatOverview | null = null
    try { value = await window.universalAgent.chatOverview(forChat) } catch { value = null }
    if (chatRef.current === forChat) setOverview(value)
  }, [chatId])
  useEffect(() => { setOverview(undefined); void refresh() }, [refresh])
  useEffect(() => {
    if (!live) return
    const timer = window.setInterval(() => { void refresh() }, REFRESH_MS)
    return () => window.clearInterval(timer)
  }, [live, refresh])
  return overview
}

function FaceHeader({ title, chatTitle }: { title: string; chatTitle: string }) {
  return (
    <>
      <div className="cube-face-title">{title}</div>
      <p className="cube-face-note">Del chat de frente: <strong>{chatTitle || 'sin chat'}</strong></p>
    </>
  )
}

function Unavailable({ overview }: { overview: null | undefined }) {
  return overview === undefined
    ? <p className="task-muted">Cargando…</p>
    : <p className="task-warning">No se pudo leer este chat.</p>
}

// ---------------------------------------------------------------------------------------------------------------
// Arriba: tareas y evidencia

const TODO_MARK: Record<TodoItem['status'], string> = { pending: '○', in_progress: '◐', completed: '✓' }
const TODO_STATUS: Record<TodoItem['status'], string> = { pending: 'pendiente', in_progress: 'en curso', completed: 'hecho' }
const PRIORITY_LABEL: Record<NonNullable<TodoItem['priority']>, string> = { high: 'alta', medium: 'media', low: 'baja' }

function TodoSection({ overview }: { overview: ChatOverview | null | undefined }) {
  if (!overview) return <section className="task-section"><h3>Pasos del agente (todo_write)</h3><Unavailable overview={overview} /></section>
  const { todos } = overview
  const progress = todoProgress(todos)
  return (
    <section className="task-section cube-todos">
      <h3>Pasos del agente (todo_write)</h3>
      {todos.length === 0
        ? <p className="task-muted">El agente no armó una lista de pasos en este chat.</p>
        : (
          <>
            <p className="task-muted">{progress.done} de {progress.total} hechos{progress.inProgress ? ` · ${progress.inProgress} en curso` : ''}</p>
            <ul className="cube-todo-list">
              {todos.map((todo, index) => (
                <li key={todo.id ?? index} className={`cube-todo cube-todo-${todo.status}`}>
                  <span className="cube-todo-mark" title={TODO_STATUS[todo.status]} aria-label={TODO_STATUS[todo.status]}>{TODO_MARK[todo.status]}</span>
                  <span className="cube-todo-text">{todo.content}</span>
                  {todo.priority && <span className="task-muted">prioridad {PRIORITY_LABEL[todo.priority]}</span>}
                </li>
              ))}
            </ul>
          </>
        )}
    </section>
  )
}

export function TasksFace({ chatId, title, live }: InfoFaceProps) {
  const overview = useChatOverview(chatId, live)
  return (
    <>
      <FaceHeader title="Tareas y evidencia" chatTitle={title} />
      {chatId
        ? (
          <div className="cube-info-body">
            <section className="task-section"><h3>Tarea activa</h3><ActiveTaskSection chatId={chatId} live={live} /></section>
            <TodoSection overview={overview} />
          </div>
        )
        : <p className="cube-face-note">No hay un panel debajo: girá el anillo hasta un panel.</p>}
    </>
  )
}

// ---------------------------------------------------------------------------------------------------------------
// Abajo: memoria y sistema

function TopicList({ label, items }: { label: string; items: string[] }) {
  if (items.length === 0) return null
  return (
    <>
      <div className="task-label">{label}</div>
      <ul>{items.map((item, index) => <li key={index}>{item}</li>)}</ul>
    </>
  )
}

function MemorySection({ overview }: { overview: ChatOverview | null | undefined }) {
  if (!overview) return <section className="task-section"><h3>Memoria (compactación)</h3><Unavailable overview={overview} /></section>
  const { memory } = overview
  const topics = memory ? Object.entries(memory.topics) : []
  return (
    <section className="task-section cube-memory">
      <h3>Memoria (compactación)</h3>
      {!memory
        ? <p className="task-muted">Todavía no se compactó este chat: no hay resumen. La compactación corre sola cuando la conversación crece.</p>
        : (
          <>
            <pre className="cube-summary">{memory.summary}</pre>
            {topics.length === 0
              ? <p className="task-muted">Sin temas guardados (decisiones, restricciones, próximos pasos).</p>
              : topics.map(([name, topic]: [string, MemoryTopic]) => (
                <div key={name} className="cube-topic">
                  <strong>{name}</strong>
                  <TopicList label="Decisiones" items={topic.decisions} />
                  <TopicList label="Restricciones" items={topic.constraints} />
                  <TopicList label="Próximos pasos" items={topic.nextSteps} />
                </div>
              ))}
          </>
        )}
    </section>
  )
}

function SystemSection({ overview }: { overview: ChatOverview | null | undefined }) {
  if (!overview) return <section className="task-section"><h3>Conexión y permisos</h3><Unavailable overview={overview} /></section>
  const s = overview.system
  const connection = s.connected
    ? `${s.providerName ?? '—'} · ${s.modelName ?? '—'}`
    : 'sin conectar'
  const plan = s.planMode.active ? ` · modo plan${s.planMode.enforced ? ' (forzado)' : ''}` : ''
  return (
    <section className="task-section cube-system-section">
      <h3>Conexión y permisos</h3>
      <dl className="cube-system">
        <dt>Conexión</dt><dd>{connection}</dd>
        {s.connected && <><dt>Motor</dt><dd>{s.runtime} · {authModeLabel(s.authMode)}</dd></>}
        <dt>Workspace</dt><dd>{s.workspace ? <code>{s.workspace}</code> : '—'}</dd>
        <dt>Permisos</dt><dd>{sandboxLabel(s.sandbox)}{plan}</dd>
        <dt>Confianza de sesión</dt><dd>{s.toolTrust ? 'activa: no vuelve a preguntar' : 'apagada'}</dd>
        <dt>Control de escritorio</dt><dd>{s.computerUse ? 'prendido' : 'apagado'}</dd>
        <dt>Navegador</dt><dd>{s.browserControl ? 'prendido' : 'apagado'}</dd>
        <dt>Turno</dt><dd>{s.turnInFlight ? 'trabajando' : 'sin turno en curso'}</dd>
      </dl>
      <p className="task-muted">En el cubo, el control de escritorio, el navegador y la confianza se apagan cuando el panel deja de estar de frente.</p>
    </section>
  )
}

export function MemoryFace({ chatId, title, live }: InfoFaceProps) {
  const overview = useChatOverview(chatId, live)
  return (
    <>
      <FaceHeader title="Memoria y sistema" chatTitle={title} />
      {chatId
        ? (
          <div className="cube-info-body">
            <MemorySection overview={overview} />
            <SystemSection overview={overview} />
          </div>
        )
        : <p className="cube-face-note">No hay un panel debajo: girá el anillo hasta un panel.</p>}
    </>
  )
}
