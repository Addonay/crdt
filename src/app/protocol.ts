import type { ChangeSetJSON } from './changes'
import type { ItemView, Op, TraceEvent, VersionVector } from '../crdt'

/** Messages from the page to a peer's worker. */
export type ToWorker =
  | { type: 'init'; agent: string }
  /** An edit typed in this peer's editor. `seen` = remote patches the editor had applied when it was typed. */
  | { type: 'local'; changes: ChangeSetJSON; seen: number }
  /** Ops that arrived over the simulated network. */
  | { type: 'remote'; ops: Op[]; from: string }
  | { type: 'snapshot' }

/** Messages from a peer's worker back to the page. */
export type FromWorker =
  /** New ops made from local edits, to send to the other peers. */
  | { type: 'broadcast'; ops: Op[] }
  /** The worker has turned `ack` local edits into ops. */
  | { type: 'ack'; ack: number }
  /** Remote ops changed the text. `ack` = local edits the worker had applied first. */
  | { type: 'patch'; changes: ChangeSetJSON; ack: number; from: string }
  | { type: 'trace'; events: TraceEvent[] }
  | { type: 'stats'; version: VersionVector; pending: number; items: number; length: number }
  | { type: 'snapshot'; items: ItemView[]; text: string }
  | { type: 'error'; message: string }
