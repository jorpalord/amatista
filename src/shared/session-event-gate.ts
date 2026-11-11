// E1.5 (docs/_arch/evolucion/CONTRACT_E1_EJECUCION_CONFIABLE.md §3.3): puerta de los eventos de sesion en la interfaz.
// Cada evento de sesion trae `chatId` y `eventSeq` (runtime-state.ts, sendToChatWindow); la foto que devuelve un attach
// dice hasta que numero ya esta reflejada (`seq`). Reglas:
//   - un evento con numero <= el ultimo aplicado de su chat se descarta (ya esta en la pantalla o en la foto);
//   - mientras se espera la foto de un attach, los eventos de ese chat se encolan, y al llegar la foto se aplican
//     solo los posteriores a ella, en orden;
//   - si el attach se abandona (el panel ya muestra otro chat), lo encolado se descarta: esta en la base y la proxima
//     foto lo trae.
// Modulo puro (sin React ni Electron): App.tsx lo usa y las pruebas lo ejercitan tal cual.

type Apply = () => void

export interface AttachTicket {
  readonly chatId: string
  readonly queue: Array<{ seq: number; apply: Apply }>
}

export type GateOutcome = 'applied' | 'dropped' | 'queued'

export class SessionEventGate {
  private readonly lastSeq = new Map<string, number>()
  private pending: AttachTicket | null = null

  /** Un evento llega del proceso principal. Sin `eventSeq` o sin `chatId` pasa directo (como antes de E1.5). */
  offer(raw: unknown, apply: Apply): GateOutcome {
    const record = typeof raw === 'object' && raw !== null ? raw as Record<string, unknown> : {}
    const seq = typeof record.eventSeq === 'number' ? record.eventSeq : null
    const chatId = typeof record.chatId === 'string' ? record.chatId : ''
    if (seq === null || !chatId) {
      apply()
      return 'applied'
    }
    if (this.pending && this.pending.chatId === chatId) {
      this.pending.queue.push({ seq, apply })
      return 'queued'
    }
    if (seq <= (this.lastSeq.get(chatId) ?? 0)) return 'dropped'
    this.lastSeq.set(chatId, seq)
    apply()
    return 'applied'
  }

  /** Empieza un attach de `chatId`: desde aca, sus eventos se encolan hasta completeAttach()/abandonAttach(). */
  beginAttach(chatId: string): AttachTicket {
    const ticket: AttachTicket = { chatId, queue: [] }
    this.pending = ticket
    return ticket
  }

  /** La foto ya se aplico: se registra su `seq` y se aplican, en orden, solo los eventos encolados posteriores. */
  completeAttach(ticket: AttachTicket, snapshotSeq: number): number {
    this.release(ticket)
    this.lastSeq.set(ticket.chatId, snapshotSeq)
    let applied = 0
    for (const queued of [...ticket.queue].sort((a, b) => a.seq - b.seq)) {
      if (queued.seq <= (this.lastSeq.get(ticket.chatId) ?? 0)) continue
      this.lastSeq.set(ticket.chatId, queued.seq)
      queued.apply()
      applied++
    }
    return applied
  }

  /** El panel ya muestra otro chat cuando llego la foto: lo encolado se descarta (la proxima foto lo trae). */
  abandonAttach(ticket: AttachTicket): void {
    this.release(ticket)
  }

  /** El attach fallo (sin foto): lo encolado se aplica tal cual, como antes de E1.5 (mejor esfuerzo). */
  failAttach(ticket: AttachTicket): void {
    this.release(ticket)
    for (const queued of ticket.queue) {
      if (queued.seq > (this.lastSeq.get(ticket.chatId) ?? 0)) this.lastSeq.set(ticket.chatId, queued.seq)
      queued.apply()
    }
  }

  private release(ticket: AttachTicket): void {
    if (this.pending === ticket) this.pending = null
  }
}
