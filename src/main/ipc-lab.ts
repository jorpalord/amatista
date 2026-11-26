// Banco de pruebas, L1 (docs/_experiments/banco-de-pruebas/L1.md): canales del laboratorio. Solo la ventana principal.
//
// - lab:importSample abre el dialogo EN MAIN: la ventana no pasa rutas (ni un agente puede elegir que entra).
// - lab:run recibe solo el SHA-256 de una muestra que ya esta en la cuarentena.
// - Ninguno ejecuta la muestra (L1 es el ciclo vacio).
import { dialog, ipcMain, type IpcMainInvokeEvent } from 'electron'
import { getMainWindow } from './runtime-state'
import { importSample, listSamples, removeSample } from './lab-quarantine'
import { labStatus, listLabReports, openLabManual, readLabReport, readLabScreenshot, runLabCycle } from './lab-vm'
import { ensureLabChat, labChatWorkspaceDir } from './lab-assistant'
import { DEFAULT_RUN_SECONDS, isSha256, MAX_RUN_SECONDS, type LabCycleResult, type LabSample, type LabStatus } from '../shared/lab'

function assertMainWindow(event: IpcMainInvokeEvent): void {
  const main = getMainWindow()
  if (!main || main.isDestroyed() || main.webContents !== event.sender) throw new Error('Laboratorio disponible solo para la ventana principal')
}

export function registerLabIpc(): void {
  registerLabReportIpc()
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

  ipcMain.handle('lab:run', async (event, sha256: unknown, request?: unknown): Promise<LabCycleResult> => {
    assertMainWindow(event)
    if (!isSha256(sha256)) throw new Error('id de muestra invalido')
    const wantsRun = Boolean(request && typeof request === 'object' && (request as { ejecutar?: unknown }).ejecutar === true)
    if (!wantsRun) return runLabCycle(sha256)
    const sample = listSamples().find(item => item.sha256 === sha256)
    if (!sample) throw new Error('la muestra no esta en la cuarentena')
    const secondsRaw = (request as { segundos?: unknown }).segundos
    const seconds = typeof secondsRaw === 'number' && Number.isFinite(secondsRaw) ? secondsRaw : DEFAULT_RUN_SECONDS
    const simulatedNet = (request as { redSimulada?: unknown }).redSimulada === true
    const approved = await confirmExecution(sample, seconds, async message => {
      const main = getMainWindow()
      const options = { type: 'warning' as const, title: 'Ejecutar una muestra en el laboratorio', message: message.title, detail: message.detail, buttons: ['Cancelar', 'Ejecutar en la VM'], defaultId: 0, cancelId: 0, noLink: true }
      const answer = main ? await dialog.showMessageBox(main, options) : await dialog.showMessageBox(options)
      return answer.response === 1
    }, simulatedNet)
    if (!approved) return { status: 'error', sha256, error: 'El usuario no aprobo ejecutar la muestra.', durationMs: 0, restored: true }
    return runLabCycle(sha256, { execute: { seconds, simulatedNet } })
  })
}

export function registerLabReportIpc(): void {
  // L5: el chat del analista (reservado, como el de Q). Lo crea main con su carpeta vacia; la ventana solo dice el modelo.
  ipcMain.handle('lab:prepareChat', (event, payload: { providerId?: unknown; modelId?: unknown }) => {
    assertMainWindow(event)
    const providerId = typeof payload?.providerId === 'string' ? payload.providerId : undefined
    const modelId = typeof payload?.modelId === 'string' ? payload.modelId : undefined
    ensureLabChat(providerId, modelId)
    return { workspacePath: labChatWorkspaceDir() }
  })
  ipcMain.handle('lab:reports', (event, sha256?: unknown) => {
    assertMainWindow(event)
    return listLabReports(isSha256(sha256) ? sha256 : undefined)
  })
  ipcMain.handle('lab:report', (event, id: unknown) => {
    assertMainWindow(event)
    return typeof id === 'string' ? readLabReport(id) : null
  })
  ipcMain.handle('lab:screenshot', (event, name: unknown) => {
    assertMainWindow(event)
    return typeof name === 'string' ? readLabScreenshot(name) : null
  })
  ipcMain.handle('lab:manual', async (event, sha256: unknown): Promise<{ ok: boolean; error?: string; cancelled?: boolean }> => {
    assertMainWindow(event)
    if (!isSha256(sha256)) throw new Error('id de muestra invalido')
    const sample = listSamples().find(item => item.sha256 === sha256)
    if (!sample) throw new Error('la muestra no esta en la cuarentena')
    const approved = await confirmManual(sample, async message => {
      const main = getMainWindow()
      const options = { type: 'warning' as const, title: 'Abrir la VM del laboratorio', message: message.title, detail: message.detail, buttons: ['Cancelar', 'Abrir la VM'], defaultId: 0, cancelId: 0, noLink: true }
      const answer = main ? await dialog.showMessageBox(main, options) : await dialog.showMessageBox(options)
      return answer.response === 1
    })
    if (!approved) return { ok: false, cancelled: true }
    return openLabManual(sha256)
  })
}

/** L6: abrir la VM con la muestra adentro, para trabajar a mano, tambien es una aprobacion dura. */
export async function confirmManual(sample: LabSample, ask: (message: { title: string; detail: string }) => Promise<boolean>): Promise<boolean> {
  const detail = [
    `Muestra: ${sample.name}`,
    `SHA-256: ${sample.sha256}`,
    '',
    'Se abre la VM del laboratorio CON VENTANA, sin red, con la muestra descifrada en C:\\lab\\in\\muestra.',
    'No se ejecuta sola: lo que hagas adentro queda en la VM. Al apagarla (cerrando la ventana) vuelve a su estado limpio.',
    'Nada sale de la VM: no hay portapapeles, carpetas compartidas ni red.'
  ].join('\n')
  return (await ask({ title: `¿Abrir la VM con «${sample.name}» adentro?`, detail })) === true
}

/**
 * L3: ejecutar una muestra es una APROBACION DURA (PLAN.md, regla 4). La pide main con un dialogo nativo que muestra
 * la muestra con su SHA-256 y que se va a hacer; "Cancelar" es el boton por defecto. Nunca la cubre "confiar", no se
 * aprueba desde el telefono y la ventana no la puede saltear (el canal pide el dialogo, no lo recibe ya respondido).
 */
export async function confirmExecution(
  sample: LabSample,
  seconds: number,
  ask: (message: { title: string; detail: string }) => Promise<boolean>,
  simulatedNet = false
): Promise<boolean> {
  const capped = Math.max(5, Math.min(MAX_RUN_SECONDS, Math.round(seconds)))
  // L4: prender la red simulada es OTRA aprobacion dura (regla 4); va en el mismo dialogo, dicha con todas las letras.
  const how = simulatedNet
    ? [
        `Se va a EJECUTAR dentro de la VM del laboratorio durante ${capped} s, como usuario estandar y CON RED SIMULADA:`,
        'una red interna de VirtualBox sin salida a tu PC ni a internet, donde FakeNet-NG contesta DNS, HTTP y HTTPS',
        'con respuestas falsas y anota cada intento. Tu PC graba lo que sale de la placa de la VM para comprobar que',
        'nada fue afuera.'
      ]
    : [`Se va a EJECUTAR dentro de la VM del laboratorio durante ${capped} s, como usuario estandar y sin red.`]
  const detail = [
    `Muestra: ${sample.name}`,
    `SHA-256: ${sample.sha256}`,
    `Tamano: ${sample.size} bytes`,
    '',
    ...how,
    'Despues la VM vuelve a su estado limpio. En tu PC no se ejecuta nada.'
  ].join('\n')
  const title = simulatedNet ? `¿Ejecutar «${sample.name}» en la VM con red simulada?` : `¿Ejecutar «${sample.name}» en la VM?`
  return (await ask({ title, detail })) === true
}
