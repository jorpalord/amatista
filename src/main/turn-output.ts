// E1.4 (docs/_arch/evolucion/CONTRACT_E1_EJECUCION_CONFIABLE.md §3.2): main guarda lo que produce un turno. Antes,
// el texto del asistente lo guardaba SOLO el renderer, al recibir los eventos: un turno en segundo plano vivia en el
// eventLog (en memoria) hasta que un panel lo mostrara, y si la app se cerraba antes, se perdia.
//
// Transicion sin regresiones ("doble escritura"): main guarda con el MISMO id que el renderer usa para ese mensaje
// (el `itemId` que viaja en los eventos), asi que los dos guardados son el mismo upsert y nunca se duplica nada.
// E1.5 hace que el renderer deje de escribir la salida de los turnos.
//
// Regla de este modulo: guardar NUNCA hace fallar un turno (se registra en la consola y el turno sigue).
import { randomUUID } from 'node:crypto'
import { saveChatMessage } from './chat-store'
import type { ChatAttachment, CrossWindowMeta } from '../shared/types'

/** Marca que el renderer agrega al texto parcial de un turno detenido (App.tsx, turn/cancelled). Mismo texto exacto,
 *  para que los dos guardados del mismo id coincidan. */
export const STOPPED_MARK = '\n\n_[Detenido por el usuario]_'

function checkpointIntervalMs(): number {
  // Opt-in para pruebas (mismo patron que AMATISTA_MAIN_BACKSTOP_MS); en produccion, como mucho cada 2 s.
  const override = Number(process.env.AMATISTA_TURN_OUTPUT_CHECKPOINT_MS)
  return Number.isFinite(override) && override > 0 ? override : 2000
}

function logFailure(action: string, error: unknown): void {
  console.error(`[amatista] salida del turno: no se pudo ${action}`, error)
}

export interface OutputIdentity {
  providerId?: string
  modelId?: string
  runtime?: string
}

/**
 * Texto del asistente de UNA ejecucion. Lo crea runTurnForWindow(), lo alimentan las ramas de cada runtime y se
 * cierra en el `finally` de runTurnForWindow() (close), asi que ningun camino de salida deja texto sin guardar.
 */
export class AssistantOutputWriter {
  private id: string
  private text = ''
  private dirty = false
  private savedOnce = false
  private done = false
  private timer: ReturnType<typeof setTimeout> | null = null

  private readonly checkpointMs: number

  /** `steps`: pasos de herramientas del turno (E1.5), guardados con el mensaje en cada guardado. */
  constructor(
    private readonly chatId: string | null,
    private readonly identity: OutputIdentity,
    private readonly options: { steps?: () => string[]; checkpointMs?: number } = {}
  ) {
    this.id = `msg_${randomUUID()}`
    this.checkpointMs = options.checkpointMs ?? checkpointIntervalMs()
  }

  /** Id del mensaje: viaja como `itemId` en los eventos, y el renderer lo usa como id del mismo mensaje. */
  get messageId(): string {
    return this.id
  }

  /** E1.5: id del mensaje si ya hay texto guardado en la base (la foto al reconectar lo informa); si no, null. */
  get savedMessageId(): string | null {
    return this.savedOnce ? this.id : null
  }

  /** Codex identifica el mensaje con el id de turno de su protocolo (el renderer usa ese mismo valor). Solo se
   *  acepta antes del primer guardado: despues, cambiar el id dejaria una fila huerfana. */
  adoptMessageId(id: string): void {
    if (!this.savedOnce && id) this.id = id
  }

  /** Streaming (DeepSeek PWA, Codex): acumula y guarda como mucho cada `checkpointMs`. */
  append(delta: string): void {
    if (this.done || !delta) return
    this.text += delta
    this.dirty = true
    if (!this.timer) {
      this.timer = setTimeout(() => {
        this.timer = null
        if (!this.done && this.dirty) this.save(this.text)
      }, this.checkpointMs)
    }
  }

  /** Texto final del turno (mismo texto que el renderer recibe como final: se recorta igual que alli). */
  finish(finalText: string, attachments?: ChatAttachment[]): void {
    if (this.done) return
    this.stopTimer()
    this.done = true
    this.text = finalText
    this.save(finalText.trim(), attachments)
  }

  /** Turno detenido: el parcial con la misma marca que agrega el renderer; sin parcial no se guarda nada. */
  cancelled(partialText: string): void {
    if (this.done) return
    const partial = partialText.trim()
    if (!partial) {
      this.stopTimer()
      this.done = true
      return
    }
    this.finish(`${partial}${STOPPED_MARK}`)
  }

  /** E1.5: guarda YA lo recibido en streaming (un panel empieza a mostrar el chat y lee la base). */
  flush(): void {
    this.stopTimer()
    if (!this.done && this.dirty) this.save(this.text)
  }

  /** E1.6 (contrato E1 §3.2, regla 6): la ejecucion quedo descartada (se edito o regenero el chat mientras seguia):
   *  desde aca no se guarda nada mas, para no volver a insertar un mensaje borrado. */
  discard(): void {
    this.stopTimer()
    this.done = true
    this.dirty = false
  }

  /** Cierre en el finally del turno: si quedo texto en streaming sin guardar (un error a mitad), se guarda tal cual. */
  close(): void {
    this.stopTimer()
    if (!this.done && this.dirty) this.save(this.text)
    this.done = true
  }

  private stopTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
  }

  private save(text: string, attachments?: ChatAttachment[]): void {
    if (!this.chatId || !text.trim()) return
    try {
      saveChatMessage({
        id: this.id,
        chatId: this.chatId,
        role: 'assistant',
        text,
        attachments,
        toolSteps: this.options.steps?.(),
        providerId: this.identity.providerId,
        modelId: this.identity.modelId,
        runtime: this.identity.runtime
      })
      this.savedOnce = true
      this.dirty = false
    } catch (error) {
      logFailure('guardar el texto del asistente', error)
    }
  }
}

/** Mensaje de sistema que emite main (respaldo de tiempo, avisos de DeepSeek): se guarda con un id que viaja en el
 *  evento como `messageId`, y el renderer lo reutiliza. `text` es el texto EXACTO que muestra el renderer. */
export function persistSystemNotice(chatId: string | null, text: string): string {
  const id = `msg_${randomUUID()}`
  if (!chatId || !text.trim()) return id
  try {
    saveChatMessage({ id, chatId, role: 'system', text })
  } catch (error) {
    logFailure('guardar el aviso de sistema', error)
  }
  return id
}

/** Turno que inicia main (send_to_window, parallel_ask): el pedido queda como mensaje de usuario del chat destino,
 *  con la marca de que llego de otro chat. Antes ese pedido no se guardaba en ningun lado.
 *  E5.3: `source: 'phone'` = lo mando un telefono emparejado (`fromLabel` es su nombre). */
export function persistInjectedUserMessage(chatId: string | null, text: string, fromLabel: string, source?: 'phone'): ReturnType<typeof saveChatMessage> | null {
  if (!chatId || !text.trim()) return null
  const crossWindow: CrossWindowMeta = { direction: 'received', windowLabel: fromLabel, ...(source ? { source } : {}) }
  try {
    return saveChatMessage({ id: `msg_${randomUUID()}`, chatId, role: 'user', text, crossWindow })
  } catch (error) {
    logFailure('guardar el pedido recibido de otro chat', error)
    return null
  }
}

/** Mismo criterio que el renderer (App.tsx, handleAgentEvent) para el id del mensaje de Codex: turno primero, ítem
 *  despues. Main y renderer tienen que llegar al MISMO id. */
export function codexMessageKey(params: unknown): string {
  const record = typeof params === 'object' && params !== null ? params as Record<string, unknown> : {}
  const str = (value: unknown): string => (typeof value === 'string' ? value : '')
  const nested = (value: unknown): Record<string, unknown> => (typeof value === 'object' && value !== null ? value as Record<string, unknown> : {})
  const turnKey = str(record.turnId) || str(record.turn_id) || str(nested(record.turn).id)
  if (turnKey) return turnKey
  return str(record.itemId) || str(record.item_id) || str(record.id) || str(nested(record.item).id)
}
