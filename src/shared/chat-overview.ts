// Espacio cubico, K3: reglas puras para mostrar el resumen de un chat (ChatOverview, armado por main en
// chat-overview.ts). Sin DOM: las usan las caras del cubo y sirven igual para otro dispositivo (XR, telefono).
import type { AuthMode, SandboxMode, TodoList } from './types'

export interface TodoProgress {
  total: number
  done: number
  inProgress: number
  pending: number
}

/** Cuantos pasos de la lista de `todo_write` estan hechos, en curso y pendientes. */
export function todoProgress(todos: TodoList): TodoProgress {
  const count = (status: TodoList[number]['status']): number => todos.filter(todo => todo.status === status).length
  return { total: todos.length, done: count('completed'), inProgress: count('in_progress'), pending: count('pending') }
}

/** Mismos nombres que el selector de permisos del composer. */
export const SANDBOX_LABEL: Readonly<Record<SandboxMode, string>> = {
  'read-only': 'Solo lectura',
  'workspace-write': 'Workspace',
  'danger-full-access': 'Acceso completo'
}

export function sandboxLabel(mode: SandboxMode | null): string {
  return mode ? SANDBOX_LABEL[mode] ?? mode : 'sin sesión'
}

export function authModeLabel(mode: AuthMode | null): string {
  if (mode === 'subscription') return 'suscripción'
  if (mode === 'api-key') return 'API key'
  return '—'
}
