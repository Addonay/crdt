import { ChangeSet, Text } from '@codemirror/state'
import { Doc, type Op, type TraceEvent } from '../crdt'
import { patchesToChanges, rebase } from './changes'

/**
 * The worker side of one peer: owns the CRDT replica, turns editor changes
 * into ops and remote ops into editor changes. Kept free of worker APIs so the
 * whole editor/worker/network loop can be tested in Node.
 */
export class PeerCore {
  readonly doc: Doc
  private acked = 0 // local edits applied
  private sent: ChangeSet[] = [] // patches sent to the editor that it may not have seen
  private sentBase = 0 // how many patches were dropped from the front of `sent`
  traces: TraceEvent[] = []

  constructor(agent: string) {
    this.doc = new Doc(agent, { tracer: (e) => this.traces.push(e) })
  }

  /** An editor change typed against an editor state that had seen `seen` patches. Returns ops to broadcast. */
  local(changes: ChangeSet, seen: number): { ops: Op[]; ack: number } {
    while (this.sentBase < seen) {
      this.sent.shift()
      this.sentBase++
    }
    const { incoming, unseen } = rebase(changes, this.sent, true)
    this.sent = unseen
    if (incoming.length !== this.doc.length)
      throw new Error(`editor and replica disagree on length (${incoming.length} vs ${this.doc.length})`)
    const edits: [from: number, to: number, text: string][] = []
    incoming.iterChanges((fromA, toA, _fromB, _toB, inserted) => edits.push([fromA, toA, inserted.toString()]))
    const ops: Op[] = []
    // Apply right to left so earlier positions stay valid.
    for (let k = edits.length - 1; k >= 0; k--) {
      const [from, to, text] = edits[k]
      if (to > from) ops.push(this.doc.delete(from, to - from)!)
      if (text.length > 0) ops.push(this.doc.insert(from, text))
    }
    this.acked++
    return { ops, ack: this.acked }
  }

  /** Ops from the network. Returns the change to apply to the editor, if the text changed. */
  remote(ops: Op[]): { changes: ChangeSet; ack: number } | null {
    const before = this.doc.length
    const patches = this.doc.applyRemote(ops)
    if (patches.length === 0) return null
    const changes = patchesToChanges(patches, before)
    this.sent.push(changes)
    return { changes, ack: this.acked }
  }

  takeTraces(): TraceEvent[] {
    const t = this.traces
    this.traces = []
    return t
  }
}

/**
 * The editor side's bookkeeping: which local changes the worker hasn't
 * acknowledged yet, and how many patches the editor has applied.
 */
export class EditorLink {
  private pending: ChangeSet[] = []
  private sentCount = 0
  seen = 0

  /** Record a local change; returns the `seen` count to send with it. */
  local(changes: ChangeSet): number {
    this.pending.push(changes)
    this.sentCount++
    return this.seen
  }

  ack(ack: number): void {
    const unacked = this.sentCount - ack
    this.pending.splice(0, this.pending.length - unacked)
  }

  /** A patch from the worker; returns the change to apply to the editor now. */
  patch(changes: ChangeSet, ack: number): ChangeSet {
    this.ack(ack)
    this.seen++
    const { incoming, unseen } = rebase(changes, this.pending, false)
    this.pending = unseen
    return incoming
  }
}

export { Text }
