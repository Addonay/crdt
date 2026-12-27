import type { Op } from '../crdt'

export interface Packet {
  id: number
  from: number
  to: number
  ops: Op[]
  sentAt: number
  deliverAt: number
}

/**
 * A pretend network between the peers. Every packet gets the base delay plus
 * random jitter, so packets can overtake each other. A peer that is offline
 * neither sends nor receives: its packets wait until it is back.
 */
export class Network {
  delay = 400
  jitter = 0.5
  online: boolean[]
  inflight: Packet[] = []
  private nextId = 1

  constructor(
    peers: number,
    private deliver: (p: Packet) => void,
  ) {
    this.online = Array(peers).fill(true)
  }

  private latency(): number {
    const spread = this.delay * this.jitter
    return Math.max(0, this.delay - spread + Math.random() * 2 * spread)
  }

  send(from: number, ops: Op[]): void {
    const now = performance.now()
    for (let to = 0; to < this.online.length; to++) {
      if (to === from) continue
      this.inflight.push({ id: this.nextId++, from, to, ops, sentAt: now, deliverAt: now + this.latency() })
    }
  }

  /** Bring a peer on- or offline. Packets it was holding set off again when it reconnects. */
  setOnline(peer: number, on: boolean): void {
    this.online[peer] = on
    if (!on) return
    const now = performance.now()
    for (const p of this.inflight)
      if ((p.from === peer || p.to === peer) && this.online[p.from] && this.online[p.to] && p.deliverAt < now) {
        p.sentAt = now
        p.deliverAt = now + this.latency()
      }
  }

  /** Deliver every packet that is due and whose ends are both online. */
  tick(now = performance.now()): void {
    const due: Packet[] = []
    this.inflight = this.inflight.filter((p) => {
      const ready = p.deliverAt <= now && this.online[p.from] && this.online[p.to]
      if (ready) due.push(p)
      return !ready
    })
    due.sort((a, b) => a.deliverAt - b.deliverAt)
    for (const p of due) this.deliver(p)
  }

  /** Packets that are moving right now (both ends online). */
  moving(): Packet[] {
    return this.inflight.filter((p) => this.online[p.from] && this.online[p.to])
  }

  get idle(): boolean {
    return this.inflight.length === 0
  }
}
