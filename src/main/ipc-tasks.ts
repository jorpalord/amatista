// E2.7 (docs/_arch/evolucion/CONTRACT_E2_TAREAS_CON_EVIDENCIA.md §5, §6): canales IPC de las tareas. La interfaz crea
// tareas, las activa en un chat (sus turnos se unen a ella), corre y marca comprobaciones y acepta. Todo lo decide el
// humano desde la PC: la aceptacion la escribe SOLO acceptTask (task-store.ts).
//
// Cada canal devuelve `TaskResult`: `{ ok: true, value }` o `{ ok: false, error }` con el mensaje para mostrar (la
// interfaz nunca recibe un rechazo sin explicar).
import { ipcMain } from 'electron'
import { runAutomaticChecks, runCheck } from './check-runner'
import {
  acceptTask,
  activeTaskForChat,
  createTask,
  deleteTask,
  getTaskDetail,
  listTasks,
  setActiveTaskForChat
} from './task-store'
import type { StoredTask, TaskContract, TaskDetail, TaskResult } from '../shared/types'

async function guarded<T>(work: () => T | Promise<T>): Promise<TaskResult<T>> {
  try {
    return { ok: true, value: await work() }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

function detailOrThrow(taskId: string): TaskDetail {
  const detail = getTaskDetail(taskId)
  if (!detail) throw new Error(`La tarea "${taskId}" no existe.`)
  return detail
}

export function registerTasksIpc(): void {
  ipcMain.handle('tasks:list', () => guarded((): StoredTask[] => listTasks()))

  /** Crea la tarea (la confirmacion es del humano que la escribio) y, si se pide, la activa en el chat. */
  ipcMain.handle('tasks:create', (_event, payload: { title: string; contract: TaskContract; chatId?: string; activate?: boolean }) =>
    guarded((): TaskDetail => {
      const task = createTask({ title: payload.title, contract: payload.contract, ...(payload.chatId ? { originChatId: payload.chatId } : {}) })
      if (payload.activate && payload.chatId) setActiveTaskForChat(payload.chatId, task.id)
      return detailOrThrow(task.id)
    }))

  /** Activa una tarea en el chat (o ninguna, con null): sus proximos turnos se unen a ella. */
  ipcMain.handle('tasks:setActive', (_event, payload: { chatId: string; taskId: string | null }) =>
    guarded((): null => {
      setActiveTaskForChat(payload.chatId, payload.taskId)
      return null
    }))

  /** La tarea activa del chat, con todo lo necesario para auditarla (o null si no hay). */
  ipcMain.handle('tasks:activeForChat', (_event, chatId: string) =>
    guarded((): TaskDetail | null => {
      const taskId = activeTaskForChat(chatId)
      return taskId ? getTaskDetail(taskId) : null
    }))

  ipcMain.handle('tasks:detail', (_event, taskId: string) => guarded((): TaskDetail => detailOrThrow(taskId)))

  /** Corre todas las comprobaciones automaticas (comando y diagnosticos); las manuales quedan para el humano. */
  ipcMain.handle('tasks:runChecks', (_event, taskId: string) =>
    guarded(async (): Promise<TaskDetail> => {
      await runAutomaticChecks(taskId)
      return detailOrThrow(taskId)
    }))

  /** Corre una comprobacion, o guarda la marca del humano si es manual. */
  ipcMain.handle('tasks:runCheck', (_event, payload: { taskId: string; criterionId: string; manual?: { passed: boolean; note?: string } }) =>
    guarded(async (): Promise<TaskDetail> => {
      await runCheck(payload.taskId, payload.criterionId, payload.manual ? { manual: payload.manual } : {})
      return detailOrThrow(payload.taskId)
    }))

  /** La aceptacion del humano desde la PC (contrato E2 §5). */
  ipcMain.handle('tasks:accept', (_event, taskId: string) => guarded((): TaskDetail => acceptTask(taskId, 'pc')))

  /** A la papelera: deja de estar activa y de recibir turnos; su registro queda. */
  ipcMain.handle('tasks:delete', (_event, taskId: string) =>
    guarded((): null => {
      deleteTask(taskId)
      return null
    }))
}
