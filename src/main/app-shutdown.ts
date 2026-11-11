// E1.6 (docs/_arch/evolucion/CONTRACT_E1_EJECUCION_CONFIABLE.md §3.5): cerrar la app con turnos trabajando.
// Antes la ventana se cerraba sin preguntar: los turnos se cortaban por la desconexion (disconnectAllSessions), sin
// esperar a que guardaran lo que llevaban, y la app salia sin cerrar la base. Ahora, si hay turnos en curso, se
// pregunta "Hay N turnos trabajando. ¿Cerrar igual?"; al confirmar se cancelan y se ESPERA a que cada uno termine
// (main guarda su texto parcial y cierra su ejecucion como `cancelado`); recien despues se cierra la ventana. La base
// se cierra en `will-quit` (index.ts). Lo que no alcance a terminar queda `ejecutando` y la recuperacion del proximo
// arranque lo marca `interrumpido` (run-store.ts, recoverInterruptedRuns).
import { dialog, type BrowserWindow } from 'electron'
import { cancelTurnAndWait, chatsWithTurnInFlight } from './runtime-state'

/** Cuanto se espera, en total, a que los turnos cancelados terminen antes de cerrar igual. */
export const QUIT_TURN_WAIT_MS = 8_000

/** Texto exacto de la pregunta (contrato E1 §3.5). */
export function closeQuestion(count: number): string {
  return count === 1 ? 'Hay 1 turno trabajando. ¿Cerrar igual?' : `Hay ${count} turnos trabajando. ¿Cerrar igual?`
}

/** Cancela todos los turnos en curso y espera a que terminen (en paralelo, con un tope comun). */
export async function stopRunningTurns(timeoutMs: number = QUIT_TURN_WAIT_MS): Promise<{ stopped: string[]; stillRunning: string[] }> {
  const chatIds = chatsWithTurnInFlight()
  const outcomes = await Promise.all(chatIds.map(async chatId => ({ chatId, settled: await cancelTurnAndWait(chatId, timeoutMs) })))
  return {
    stopped: outcomes.filter(outcome => outcome.settled).map(outcome => outcome.chatId),
    stillRunning: outcomes.filter(outcome => !outcome.settled).map(outcome => outcome.chatId)
  }
}

export type ConfirmClose = (window: BrowserWindow, count: number) => Promise<boolean>

/** Pregunta real: dialogo modal de la ventana, con "Seguir trabajando" como opcion por defecto (Escape = no cerrar). */
export const confirmCloseWithDialog: ConfirmClose = async (window, count) => {
  const { response } = await dialog.showMessageBox(window, {
    type: 'question',
    buttons: ['Cerrar igual', 'Seguir trabajando'],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
    title: 'AMATISTA',
    message: closeQuestion(count),
    detail: 'Si cerrás, se detienen y se guarda lo que alcanzaron a escribir.'
  })
  return response === 0
}

/**
 * Engancha la pregunta al cierre de la ventana principal. `confirm` se puede reemplazar (pruebas). Mientras la
 * pregunta esta abierta, otro intento de cerrar no abre una segunda. Si el usuario elige seguir, no pasa nada.
 */
export function guardWindowClose(window: BrowserWindow, confirm: ConfirmClose = confirmCloseWithDialog): void {
  let closeApproved = false
  let asking = false
  window.on('close', event => {
    if (closeApproved) return
    const running = chatsWithTurnInFlight().length
    if (running === 0) return
    event.preventDefault()
    if (asking) return
    asking = true
    void (async () => {
      try {
        if (!(await confirm(window, running))) return
        await stopRunningTurns()
        closeApproved = true
        if (!window.isDestroyed()) window.close()
      } catch (error) {
        console.error('[amatista] cierre con turnos en curso', error)
      } finally {
        asking = false
      }
    })()
  })
}
