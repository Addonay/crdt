import {
  type Agent,
  type DeleteOp,
  type Id,
  type InsertOp,
  type ItemView,
  type Op,
  type Patch,
  type Span,
  type TraceEvent,
  type VersionVector,
  fmtId,
  opLength,
} from './types'

/**
 * A run of characters typed one after another by the same agent.
 *
 * Every character in a run shares `originRight`. Character 0 has `originLeft`;
 * character k > 0 has the character before it in the run as its left origin.
 * Splitting a run therefore never changes any character's origins, which is
 * what lets us store runs instead of single characters.
 */
class Item {
  constructor(
    public agent: Agent,
    public seq: number,
    public content: string,
    public originLeft: Id | null,
    public originRight: Id | null,
    public deleted: boolean,
    public block: Block,
  ) {}

  get len(): number {
    return this.content.length
  }

  get visibleLen(): number {
    return this.deleted ? 0 : this.content.length
  }
}

/** The document is a list of blocks, each holding a slice of the item sequence. */
class Block {
  items: Item[] = []
  visible = 0
  constructor(public index: number) {}
}

/** A character position in the raw sequence (tombstones included): block, item, offset. */
interface Pos {
  b: number
  i: number
  o: number
}

const START: Pos = { b: -1, i: 0, o: 0 }
const END: Pos = { b: Number.POSITIVE_INFINITY, i: 0, o: 0 }

const cmp = (x: Pos, y: Pos): number => x.b - y.b || x.i - y.i || x.o - y.o


const sameId = (a: Id | null, b: Id | null): boolean =>
  a === b || (a !== null && b !== null && a[0] === b[0] && a[1] === b[1])

export interface DocOptions {
  /** Called with the reasoning behind every insert that had to resolve concurrency. */
  tracer?: (event: TraceEvent) => void
  /** Most runs per block before it splits. Small values are only useful for testing. */
  blockSize?: number
}

/**
 * A replicated text document.
 *
 * The merge rule is the YATA family's left/right-origin integration with the
 * tie-break refinement from Joseph Gentle's "YjsMod", which orders concurrent
 * inserts the same way as FugueMax (Weidner & Kleppmann, 2023): two people
 * typing at the same spot never get their text interleaved character by character.
 */
export class Doc {
  readonly agent: Agent
  private blocks: Block[] = []
  // For each agent, the item holding each of its sequence numbers: bySeq[seq].
  // One slot per character is cheap, and makes id lookups O(1).
  private byAgent = new Map<Agent, Item[]>()
  private vv = new Map<Agent, number>()
  private log = new Map<Agent, Op[]>()
  private pending: Op[] = []
  private tracer?: (event: TraceEvent) => void
  private _length = 0
  private maxBlock: number
  // Cursor cache: `cacheStart` is the number of visible characters in
  // blocks[0 .. cacheBlock). Edits are usually near the previous one, so
  // position lookups walk from here instead of from the start.
  private cacheBlock = 0
  private cacheStart = 0

  constructor(agent: Agent, options: DocOptions = {}) {
    if (agent.length === 0) throw new Error('agent must be a non-empty string')
    this.agent = agent
    this.tracer = options.tracer
    this.maxBlock = Math.max(2, options.blockSize ?? 64)
  }

  setTracer(tracer: ((event: TraceEvent) => void) | undefined): void {
    this.tracer = tracer
  }

  /** Number of visible characters. */
  get length(): number {
    return this._length
  }

  /** Number of stored runs, tombstones included. */
  get itemCount(): number {
    let n = 0
    for (const b of this.blocks) n += b.items.length
    return n
  }

  /** Ops received before their dependencies, waiting to be applied. */
  get pendingCount(): number {
    return this.pending.length
  }

  getText(): string {
    const parts: string[] = []
    for (const b of this.blocks) for (const it of b.items) if (!it.deleted) parts.push(it.content)
    return parts.join('')
  }

  version(): VersionVector {
    return Object.fromEntries(this.vv)
  }

  // ---------------------------------------------------------------- local edits

  /** Insert `text` before visible position `pos`. Returns the op to send to peers. */
  insert(pos: number, text: string): InsertOp {
    if (pos < 0 || pos > this._length) throw new RangeError(`insert position ${pos} out of range`)
    if (text.length === 0) throw new Error('cannot insert empty text')
    let originLeft: Id | null = null
    let originRight: Id | null
    if (pos === 0) {
      const first = this.itemAfter(START)
      originRight = first ? [first.agent, first.seq] : null
    } else {
      // Attach to the visible character just before the cursor; the right
      // origin is whatever raw character (maybe a tombstone) follows it.
      const p = this.visibleCharPos(pos - 1)
      const it = this.itemAt(p)
      originLeft = [it.agent, it.seq + p.o]
      originRight = this.idAfter(p)
    }
    const op: InsertOp = {
      type: 'ins',
      agent: this.agent,
      seq: this.vv.get(this.agent) ?? 0,
      content: text,
      originLeft,
      originRight,
    }
    this.applyOne(op, false)
    return op
  }

  /** Delete `len` visible characters starting at `pos`. Returns the op, or null if len is 0. */
  delete(pos: number, len: number): DeleteOp | null {
    if (len === 0) return null
    if (pos < 0 || len < 0 || pos + len > this._length)
      throw new RangeError(`delete range ${pos}+${len} out of range`)
    const targets: [Agent, number, number][] = []
    let p = this.visibleCharPos(pos)
    let remaining = len
    let { b, i, o } = p
    while (remaining > 0) {
      const it = this.blocks[b].items[i]
      if (!it.deleted) {
        const take = Math.min(remaining, it.len - o)
        const last = targets[targets.length - 1]
        if (last && last[0] === it.agent && last[1] + last[2] === it.seq + o) last[2] += take
        else targets.push([it.agent, it.seq + o, take])
        remaining -= take
      }
      o = 0
      i++
      if (i >= this.blocks[b].items.length) {
        b++
        i = 0
      }
    }
    const op: DeleteOp = {
      type: 'del',
      agent: this.agent,
      seq: this.vv.get(this.agent) ?? 0,
      len,
      targets,
    }
    this.applyOne(op, false)
    return op
  }

  // --------------------------------------------------------------- remote edits

  /**
   * Apply ops from other replicas, in any order and with duplicates. Ops whose
   * dependencies have not arrived are held back until they do. Returns the
   * visible changes, in order, so an editor can mirror them.
   */
  applyRemote(ops: readonly Op[]): Patch[] {
    const patches: Patch[] = []
    for (const incoming of ops) {
      const op = this.trimKnown(incoming)
      if (op === null) continue // already have it
      if (this.isReady(op)) patches.push(...this.applyOne(op, true))
      else this.pending.push(op)
    }
    // Retry buffered ops until a full pass makes no progress.
    let progress = this.pending.length > 0
    while (progress) {
      progress = false
      const waiting: Op[] = []
      for (const buffered of this.pending) {
        const op = this.trimKnown(buffered)
        if (op === null) progress = true
        else if (this.isReady(op)) {
          patches.push(...this.applyOne(op, true))
          progress = true
        } else waiting.push(op)
      }
      this.pending = waiting
    }
    return patches
  }

  /** Drop the part of `op` this replica already has, or return null if it has all of it. */
  private trimKnown(op: Op): Op | null {
    const have = this.vv.get(op.agent) ?? 0
    if (op.seq + opLength(op) <= have) return null
    return op.seq < have ? sliceOp(op, have - op.seq) : op
  }

  /** Every op this replica has that a replica at version `vv` is missing. */
  opsSince(vv: VersionVector): Op[] {
    const out: Op[] = []
    for (const [agent, ops] of this.log) {
      const have = vv[agent] ?? 0
      // ops are stored in seq order, so binary search for the first missing one
      let lo = 0
      let hi = ops.length
      while (lo < hi) {
        const mid = (lo + hi) >> 1
        if (ops[mid].seq + opLength(ops[mid]) <= have) lo = mid + 1
        else hi = mid
      }
      for (let k = lo; k < ops.length; k++)
        out.push(ops[k].seq < have ? sliceOp(ops[k], have - ops[k].seq) : ops[k])
    }
    return out
  }

  /** Every op this replica has applied. */
  allOps(): Op[] {
    return this.opsSince({})
  }

  /** The stored runs in document order, tombstones included. */
  snapshot(): ItemView[] {
    const out: ItemView[] = []
    for (const b of this.blocks)
      for (const it of b.items)
        out.push({
          agent: it.agent,
          seq: it.seq,
          content: it.content,
          deleted: it.deleted,
          originLeft: it.originLeft,
          originRight: it.originRight,
        })
    return out
  }

  // ------------------------------------------------------------------ internals

  private known(id: Id | null): boolean {
    return id === null || id[1] < (this.vv.get(id[0]) ?? 0)
  }

  private isReady(op: Op): boolean {
    if (op.seq !== (this.vv.get(op.agent) ?? 0)) return false
    if (op.type === 'ins') return this.known(op.originLeft) && this.known(op.originRight)
    for (const [a, s, n] of op.targets) if (s + n - 1 >= (this.vv.get(a) ?? 0)) return false
    return true
  }

  private applyOne(op: Op, remote: boolean): Patch[] {
    const patches = op.type === 'ins' ? [this.integrate(op, remote)] : this.applyDelete(op)
    this.vv.set(op.agent, op.seq + opLength(op))
    let list = this.log.get(op.agent)
    if (!list) this.log.set(op.agent, (list = []))
    const merged = list.length > 0 ? mergeOps(list[list.length - 1], op) : null
    if (merged) list[list.length - 1] = merged
    else list.push(op)
    return patches
  }

  private findItem(agent: Agent, seq: number): Item {
    const it = this.byAgent.get(agent)?.[seq]
    if (!it) throw new Error(`unknown id ${agent}:${seq}`)
    return it
  }

  private index(it: Item, from = it.seq, to = it.seq + it.len): void {
    let slots = this.byAgent.get(it.agent)
    if (!slots) this.byAgent.set(it.agent, (slots = []))
    for (let s = from; s < to; s++) slots[s] = it
  }

  private posOf(id: Id): Pos {
    const it = this.findItem(id[0], id[1])
    return { b: it.block.index, i: it.block.items.indexOf(it), o: id[1] - it.seq }
  }

  private itemAt(p: Pos): Item {
    return this.blocks[p.b].items[p.i]
  }

  /** Raw position of the first character of the item after `p`'s item (or START). */
  private nextItemPos(b: number, i: number): Pos {
    if (b < 0) return this.blocks.length > 0 ? { b: 0, i: 0, o: 0 } : END
    if (i + 1 < this.blocks[b].items.length) return { b, i: i + 1, o: 0 }
    return b + 1 < this.blocks.length ? { b: b + 1, i: 0, o: 0 } : END
  }

  private itemAfter(p: Pos): Item | null {
    const n = this.nextItemPos(p.b, p.i)
    return n === END ? null : this.itemAt(n)
  }

  /** Id of the raw character right after position `p`, or null at the end. */
  private idAfter(p: Pos): Id | null {
    const it = this.itemAt(p)
    if (p.o + 1 < it.len) return [it.agent, it.seq + p.o + 1]
    const next = this.itemAfter(p)
    return next ? [next.agent, next.seq] : null
  }

  /** Move the cursor cache to block `b`. */
  private seekBlock(b: number): number {
    while (this.cacheBlock < b) this.cacheStart += this.blocks[this.cacheBlock++].visible
    while (this.cacheBlock > b) this.cacheStart -= this.blocks[--this.cacheBlock].visible
    return this.cacheStart
  }

  /** Change a block's visible count, keeping the cursor cache right. */
  private addVisible(block: Block, delta: number): void {
    block.visible += delta
    if (block.index < this.cacheBlock) this.cacheStart += delta
  }

  /** Raw position of the visible character at index `n`. */
  private visibleCharPos(n: number): Pos {
    if (n < 0 || n >= this._length) throw new RangeError('visible index out of range')
    let b = this.cacheBlock < this.blocks.length ? this.cacheBlock : this.blocks.length - 1
    let start = this.seekBlock(b)
    while (n < start) start = this.seekBlock(--b)
    while (n >= start + this.blocks[b].visible) start = this.seekBlock(++b)
    n -= start
    const items = this.blocks[b].items
    for (let i = 0; i < items.length; i++) {
      const v = items[i].visibleLen
      if (n < v) return { b, i, o: n }
      n -= v
    }
    throw new Error('block visible count is out of date')
  }

  /** Number of visible characters before raw position `p`. */
  private visibleBefore(p: Pos): number {
    if (p === END) return this._length
    let n = this.seekBlock(p.b)
    const items = this.blocks[p.b].items
    for (let i = 0; i < p.i; i++) n += items[i].visibleLen
    if (p.o > 0 && !items[p.i].deleted) n += p.o
    return n
  }

  private describe(it: Item, o = 0): string {
    const text = it.content.slice(o, o + 12)
    return `"${text}${it.len - o > 12 ? '…' : ''}" (${it.agent}:${it.seq + o})`
  }

  /**
   * Place an insert op in the sequence.
   *
   * Start right after the left origin and scan towards the right origin. Every
   * item in between was inserted concurrently with us (or after something that
   * was). For each one, compare its origins with ours to decide whether we go
   * before it, after it, or can't tell yet (`scanning`). See Gentle's
   * reference-crdts for the derivation of this table.
   */
  private integrate(op: InsertOp, remote: boolean): Patch {
    const trace = remote && this.tracer ? ([] as string[]) : null
    const left = op.originLeft ? this.posOf(op.originLeft) : START
    const right = op.originRight ? this.posOf(op.originRight) : END

    // First raw character after the left origin.
    let cur: Pos
    if (left === START) cur = this.blocks.length > 0 ? { b: 0, i: 0, o: 0 } : END
    else if (left.o + 1 < this.itemAt(left).len) cur = { b: left.b, i: left.i, o: left.o + 1 }
    else cur = this.nextItemPos(left.b, left.i)

    let dest = cur
    let scanning = false
    for (;;) {
      if (!scanning) dest = cur
      if (cur === END || cmp(cur, right) === 0) {
        if (trace && trace.length > 0) trace.push(cur === END ? 'reached the end of the document' : 'reached our right origin')
        break
      }
      const it = this.itemAt(cur)
      const oleft =
        cur.o > 0 ? { b: cur.b, i: cur.i, o: cur.o - 1 } : it.originLeft ? this.posOf(it.originLeft) : START
      const oright = it.originRight ? this.posOf(it.originRight) : END
      const c = cmp(oleft, left)
      if (c < 0) {
        trace?.push(`${this.describe(it, cur.o)} hangs off something further left, so we go before it`)
        break
      } else if (c === 0) {
        const c2 = cmp(oright, right)
        if (c2 < 0) {
          trace?.push(
            `${this.describe(it, cur.o)} shares our left origin but ends sooner on the right; keep looking`,
          )
          scanning = true
        } else if (c2 === 0) {
          if (op.agent < it.agent) {
            trace?.push(
              `${this.describe(it, cur.o)} has the same origins; tie broken by agent name (${op.agent} < ${it.agent}), we go first`,
            )
            break
          }
          trace?.push(
            `${this.describe(it, cur.o)} has the same origins; tie broken by agent name (${it.agent} < ${op.agent}), it goes first`,
          )
          scanning = false
        } else {
          trace?.push(
            `${this.describe(it, cur.o)} shares our left origin but reaches further right, so we go after it`,
          )
          scanning = false
        }
      } else {
        trace?.push(`${this.describe(it, cur.o)} was inserted inside text that is after us; skip it`)
      }
      // The rest of this run hangs off its own previous character, which is to
      // the right of our left origin, so the rules say "continue" for each one.
      // Only the right origin can stop us inside the run.
      if (right !== END && right.b === cur.b && right.i === cur.i && right.o > cur.o) {
        if (!scanning) dest = right
        break
      }
      cur = this.nextItemPos(cur.b, cur.i)
    }

    const pos = this.visibleBefore(dest)
    this.insertAt(dest, op)
    this._length += op.content.length
    if (trace && this.tracer) {
      if (trace.length === 0) trace.push('nothing concurrent between its origins: it goes straight in')
      this.tracer({ op, steps: trace, pos })
    }
    return { type: 'insert', pos, text: op.content }
  }

  private insertAt(dest: Pos, op: InsertOp): void {
    if (this.blocks.length === 0) this.blocks.push(new Block(0))
    let b: number
    let i: number
    if (dest === END) {
      b = this.blocks.length - 1
      i = this.blocks[b].items.length
    } else {
      b = dest.b
      i = dest.i
      if (dest.o > 0) {
        // Splitting can split the block too, so re-read where the new half landed.
        const { right: r } = this.split(this.itemAt(dest), dest.o)
        b = r.block.index
        i = r.block.items.indexOf(r)
      } else if (i === 0 && b > 0) {
        // Prefer appending to the previous block so runs can keep growing.
        b--
        i = this.blocks[b].items.length
      }
    }
    const block = this.blocks[b]

    // Typing forward: extend the previous run instead of adding an item.
    const prev = i > 0 ? block.items[i - 1] : null
    if (
      prev &&
      !prev.deleted &&
      prev.agent === op.agent &&
      prev.seq + prev.len === op.seq &&
      sameId(op.originLeft, [prev.agent, prev.seq + prev.len - 1]) &&
      sameId(op.originRight, prev.originRight)
    ) {
      prev.content += op.content
      this.addVisible(block, op.content.length)
      this.index(prev, op.seq, op.seq + op.content.length)
      return
    }

    const item = new Item(op.agent, op.seq, op.content, op.originLeft, op.originRight, false, block)
    block.items.splice(i, 0, item)
    this.addVisible(block, item.len)
    this.index(item)
    if (block.items.length > this.maxBlock) this.splitBlock(b)
  }

  /**
   * Split `it` at offset `o` into two adjacent items. Whichever half is
   * shorter becomes the new object, so only its slots in the id index move.
   */
  private split(it: Item, o: number): { left: Item; right: Item } {
    const block = it.block
    const at = block.items.indexOf(it)
    let left: Item
    let right: Item
    if (o <= it.len - o) {
      left = new Item(it.agent, it.seq, it.content.slice(0, o), it.originLeft, it.originRight, it.deleted, block)
      right = it
      right.seq += o
      right.content = it.content.slice(o)
      right.originLeft = [it.agent, right.seq - 1]
      block.items.splice(at, 0, left)
      this.index(left)
    } else {
      left = it
      right = new Item(it.agent, it.seq + o, it.content.slice(o), [it.agent, it.seq + o - 1], it.originRight, it.deleted, block)
      left.content = it.content.slice(0, o)
      block.items.splice(at + 1, 0, right)
      this.index(right)
    }
    if (block.items.length > this.maxBlock) this.splitBlock(block.index)
    return { left, right }
  }

  private splitBlock(b: number): void {
    const block = this.blocks[b]
    const half = block.items.length >> 1
    const fresh = new Block(b + 1)
    fresh.items = block.items.splice(half)
    for (const it of fresh.items) {
      it.block = fresh
      fresh.visible += it.visibleLen
    }
    block.visible -= fresh.visible
    this.blocks.splice(b + 1, 0, fresh)
    for (let k = b + 2; k < this.blocks.length; k++) this.blocks[k].index = k
    // Blocks after b moved up one; the prefix before them is unchanged.
    if (this.cacheBlock > b) this.cacheBlock++
  }

  private applyDelete(op: DeleteOp): Patch[] {
    const patches: Patch[] = []
    for (const span of op.targets as Span[]) {
      let [agent, seq, n] = span
      while (n > 0) {
        let it = this.findItem(agent, seq)
        const off = seq - it.seq
        if (it.deleted) {
          const skip = Math.min(n, it.len - off)
          seq += skip
          n -= skip
          continue
        }
        if (off > 0) it = this.split(it, off).right
        if (n < it.len) it = this.split(it, n).left
        const take = it.len
        const pos = this.visibleBefore({ b: it.block.index, i: it.block.items.indexOf(it), o: 0 })
        it.deleted = true
        this.addVisible(it.block, -take)
        this._length -= take
        patches.push({ type: 'delete', pos, len: take })
        seq += take
        n -= take
      }
    }
    return patches
  }
}

export { fmtId }

/** The part of `op` from its `offset`-th sequence number on. */
export function sliceOp(op: Op, offset: number): Op {
  if (offset <= 0) return op
  if (op.type === 'ins')
    return {
      ...op,
      seq: op.seq + offset,
      content: op.content.slice(offset),
      originLeft: [op.agent, op.seq + offset - 1],
    }
  const targets: Span[] = []
  let skip = offset
  for (const [a, s, n, back] of op.targets) {
    if (skip >= n) {
      skip -= n
      continue
    }
    // A backwards span spends its seqs from the top down, so cutting it keeps the bottom.
    targets.push(back ? [a, s, n - skip, true] : [a, s + skip, n - skip])
    skip = 0
  }
  return { ...op, seq: op.seq + offset, len: op.len - offset, targets }
}

/**
 * Combine two consecutive ops from the same agent into one, if the result
 * means exactly the same thing. Keeps the history small: a typed sentence is
 * one insert, a held-down backspace is one delete.
 */
export function mergeOps(a: Op, b: Op): Op | null {
  if (a.agent !== b.agent || a.seq + opLength(a) !== b.seq) return null
  if (a.type === 'ins' && b.type === 'ins') {
    const last: Id = [a.agent, a.seq + a.content.length - 1]
    if (!sameId(b.originLeft, last) || !sameId(b.originRight, a.originRight)) return null
    return { ...a, content: a.content + b.content }
  }
  if (a.type === 'del' && b.type === 'del') {
    // The k-th seq of a delete op names its k-th deleted character, so
    // sliceOp can cut a merged delete anywhere. Forward runs (the delete key)
    // join as usual; backward runs (backspace) join into a span marked
    // `backwards`, whose seqs count down from its end.
    const targets: Span[] = [...a.targets]
    for (const t of b.targets) {
      const prev = targets[targets.length - 1]
      const fwd = (x: Span) => !x[3] || x[2] === 1
      const back = (x: Span) => x[3] === true || x[2] === 1
      if (prev && prev[0] === t[0] && prev[1] + prev[2] === t[1] && fwd(prev) && fwd(t))
        targets[targets.length - 1] = [t[0], prev[1], prev[2] + t[2]]
      else if (prev && prev[0] === t[0] && t[1] + t[2] === prev[1] && back(prev) && back(t))
        targets[targets.length - 1] = [t[0], t[1], prev[2] + t[2], true]
      else targets.push(t)
    }
    return { ...a, len: a.len + b.len, targets }
  }
  return null
}
