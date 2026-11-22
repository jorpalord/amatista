// Q1 (docs/_experiments/cubic-interface/Q1.md): canales de la vista "Memoria de Q". Solo la ventana principal.
// El usuario ve, edita, borra y exporta todo lo que Q recuerda; nada de esto pasa por un modelo.
import { dialog, ipcMain, type IpcMainInvokeEvent } from 'electron'
import { writeFileSync } from 'node:fs'
import path from 'node:path'
import { getAppDataRoot } from './app-paths'
import { getMainWindow } from './runtime-state'
import { deleteMemory, listMemories, onMemoryChanged, QMemoryError, saveMemory, updateMemory } from './q-memory'
import { ensureQChat, qWorkspaceDir } from './q-assistant'
import type { QMemoryItem } from '../shared/q-assistant'

type MemoryResult<T> = { ok: true; value: T } | { ok: false; error: string }

function assertMainWindow(event: IpcMainInvokeEvent): void {
  const main = getMainWindow()
  if (!main || main.isDestroyed() || main.webContents !== event.sender) throw new Error('Canal de Q disponible solo para la ventana principal')
}

function wrap<T>(fn: () => T): MemoryResult<T> {
  try {
    return { ok: true, value: fn() }
  } catch (error) {
    if (error instanceof QMemoryError) return { ok: false, error: error.message }
    throw error
  }
}

export function registerQIpc(): void {
  onMemoryChanged(() => {
    const main = getMainWindow()
    if (main && !main.isDestroyed()) main.webContents.send('q:memory:changed')
  })

  ipcMain.handle('q:prepare', (event, payload: { providerId?: unknown; modelId?: unknown }) => {
    assertMainWindow(event)
    const providerId = typeof payload?.providerId === 'string' ? payload.providerId : undefined
    const modelId = typeof payload?.modelId === 'string' ? payload.modelId : undefined
    ensureQChat(providerId, modelId)
    return { workspacePath: qWorkspaceDir() }
  })

  ipcMain.handle('q:memory:list', (event): QMemoryItem[] => {
    assertMainWindow(event)
    return listMemories()
  })

  ipcMain.handle('q:memory:add', (event, payload: { text?: unknown; kind?: unknown }): MemoryResult<QMemoryItem> => {
    assertMainWindow(event)
    return wrap(() => saveMemory(payload?.text, payload?.kind).item)
  })

  ipcMain.handle('q:memory:update', (event, payload: { id?: unknown; text?: unknown; kind?: unknown }): MemoryResult<QMemoryItem> => {
    assertMainWindow(event)
    return wrap(() => updateMemory(typeof payload?.id === 'string' ? payload.id : '', payload?.text, payload?.kind))
  })

  ipcMain.handle('q:memory:delete', (event, id: unknown): MemoryResult<boolean> => {
    assertMainWindow(event)
    return wrap(() => deleteMemory(typeof id === 'string' ? id : ''))
  })

  ipcMain.handle('q:memory:export', async (event): Promise<{ ok: boolean; path?: string; cancelled?: boolean }> => {
    assertMainWindow(event)
    const main = getMainWindow()
    const options = { title: 'Exportar la memoria de Q', defaultPath: path.join(getAppDataRoot(), 'memoria-q.json'), filters: [{ name: 'JSON', extensions: ['json'] }] }
    const choice = main ? await dialog.showSaveDialog(main, options) : await dialog.showSaveDialog(options)
    if (choice.canceled || !choice.filePath) return { ok: false, cancelled: true }
    writeFileSync(choice.filePath, JSON.stringify({ exportedAt: new Date().toISOString(), memories: listMemories() }, null, 2), 'utf8')
    return { ok: true, path: choice.filePath }
  })
}
