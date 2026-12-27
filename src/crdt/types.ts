/** A replica's name. Ties between concurrent inserts are broken by comparing agents. */
export type Agent = string

/** The id of one character: the agent that typed it and that agent's sequence number. */
export type Id = readonly [agent: Agent, seq: number]

/**
 * Insert a run of characters. Character `k` of the run gets id `[agent, seq + k]`.
 * The run sits between `originLeft` and `originRight`, the characters that were
 * immediately left and right of the cursor on the replica that typed it.
 */
export interface InsertOp {
  readonly type: 'ins'
  readonly agent: Agent
  readonly seq: number
  readonly content: string
  readonly originLeft: Id | null
  readonly originRight: Id | null
}

/**
 * One contiguous span of ids: `[agent, seq, len]`. A fourth element `true`
 * means the span was deleted from its end backwards (a run of backspaces),
 * which matters only when a delete op is cut in two by `sliceOp`.
 */
export type Span = readonly [agent: Agent, seq: number, len: number, backwards?: boolean]

/**
 * Delete characters by id. A delete consumes `len` sequence numbers of its own,
 * one per deleted character, so every operation has a unique id range.
 */
export interface DeleteOp {
  readonly type: 'del'
  readonly agent: Agent
  readonly seq: number
  readonly len: number
  readonly targets: readonly Span[]
}

export type Op = InsertOp | DeleteOp

/** For each agent, how many of its sequence numbers this replica has applied. */
export type VersionVector = Record<Agent, number>

/** A change to the visible text, in the order it happened. */
export type Patch =
  | { readonly type: 'insert'; readonly pos: number; readonly text: string }
  | { readonly type: 'delete'; readonly pos: number; readonly len: number }

/** One run of characters as stored, for the merge inspector. */
export interface ItemView {
  readonly agent: Agent
  readonly seq: number
  readonly content: string
  readonly deleted: boolean
  readonly originLeft: Id | null
  readonly originRight: Id | null
}

/** A record of how one remote insert found its place, for the merge inspector. */
export interface TraceEvent {
  readonly op: InsertOp
  /** Human-readable reasoning, one line per decision the algorithm made. */
  readonly steps: readonly string[]
  /** Visible position the run landed at. */
  readonly pos: number
}

export const opLength = (op: Op): number => (op.type === 'ins' ? op.content.length : op.len)

export const fmtId = (id: Id | null): string => (id === null ? '∅' : `${id[0]}:${id[1]}`)
