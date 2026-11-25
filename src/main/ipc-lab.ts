// Banco de pruebas, L1 (docs/_experiments/banco-de-pruebas/L1.md): canales del laboratorio. Solo la ventana principal.
//
// - lab:importSample abre el dialogo EN MAIN: la ventana no pasa rutas (ni un agente puede elegir que entra).
// - lab:run recibe solo el SHA-256 de una muestra que ya esta en la cuarentena.
// - Ninguno ejecuta la muestra (L1 es el ciclo vacio).
import { dialog, ipcMain, type IpcMainInvokeEvent } from 'electron'
import { getMainWindow } from './runtime-state'
import { importSample, listSamples, removeSample } from './lab-quarantine'
import { labStatus, runLabCycle } from './lab-vm'
import { isSha256, type LabCycleResult, type LabSample, type LabStatus } from '../shared/lab'

function assertMainWindow(event: IpcMainInvokeEvent): void {
  const main = getMainWindow()
  if (!main || main.isDestroyed() || main.webContents !== event.sender) throw new Error('Laboratorio disponible solo para la ventana principal')
}

export function registerLabIpc(): void {
  ipcMain.handle('lab:status', async (event): Promise<LabStatus> => {
    assertMainWindow(event)
    return labStatus()
  })

  ipcMain.handle('lab:samples', (event): LabSample[] => {
    assertMainWindow(event)
    return listSamples()
  })

  ipcMain.handle('lab:importSample', async (event): Promise<{ ok: true; sample: LabSample } | { ok: false; error?: string; cancelled?: boolean }> => {
    assertMainWindow(event)
    const main = getMainWindow()
    const picked = main
      ? await dialog.showOpenDialog(main, { title: 'Muestra para el laboratorio (se guarda cifrada; no se abre en esta PC)', properties: ['openFile'] })
      : await dialog.showOpenDialog({ title: 'Muestra para el laboratorio', properties: ['openFile'] })
    if (picked.canceled || picked.filePaths.length !== 1) return { ok: false, cancelled: true }
    try {
      return { ok: true, sample: await importSample(picked.filePaths[0]) }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  })

  ipcMain.handle('lab:removeSample', (event, sha256: unknown): { ok: boolean } => {
    assertMainWindow(event)
    if (!isSha256(sha256)) throw new Error('id de muestra invalido')
    removeSample(sha256)
    return { ok: true }
  })

  ipcMain.handle('lab:run', async (event, sha256: unknown): Promise<LabCycleResult> => {
    assertMainWindow(event)
    if (!isSha256(sha256)) throw new Error('id de muestra invalido')
    return runLabCycle(sha256)
  })
}
