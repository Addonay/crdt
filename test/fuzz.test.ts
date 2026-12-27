import { describe, expect, it } from 'vitest'
import { Doc, type Op, type Patch } from '../src/crdt'
import { ReferenceDoc } from './reference'
import { type Rng, rng } from './rng'

const RUNS = Number(process.env.FUZZ_RUNS ?? 1000)
const FIRST_SEED = Number(process.env.FUZZ_SEED ?? 1)
const ALPHABET = 'abcdefghijklmnopqrstuvwxyz '

const applyPatches = (s: string, patches: Patch[]) => {
  for (const p of patches)
    s = p.type === 'insert' ? s.slice(0, p.pos) + p.text + s.slice(p.pos) : s.slice(0, p.pos) + s.slice(p.pos + p.len)
  return s
}

const randomText = (r: Rng) => {
  let s = ''
  const n = 1 + r.int(r.chance(0.2) ? 12 : 3)
  for (let k = 0; k < n; k++) s += r.pick([...ALPHABET])
  return s
}

/** Sort ops so each comes after everything it depends on (same rule Doc uses to buffer). */
function causalOrder(ops: Op[]): Op[] {
  const vv = new Map<string, number>()
  const known = (a: string, s: number) => s < (vv.get(a) ?? 0)
  const rest = [...ops]
  const out: Op[] = []
  while (rest.length > 0) {
    const k = rest.findIndex(
      (op) =>
        op.seq === (vv.get(op.agent) ?? 0) &&
        (op.type === 'ins'
          ? (!op.originLeft || known(...op.originLeft)) && (!op.originRight || known(...op.originRight))
          : op.targets.every(([a, s, n]) => known(a, s + n - 1))),
    )
    if (k < 0) throw new Error('ops are not causally complete')
    const [op] = rest.splice(k, 1)
    out.push(op)
    vv.set(op.agent, op.seq + (op.type === 'ins' ? op.content.length : op.len))
  }
  return out
}

interface Peer {
  doc: Doc
  mirror: string // what an editor showing this replica would hold
}

/**
 * One random history: several replicas edit concurrently while messages are
 * delayed, reordered, duplicated and dropped. At the end everyone syncs.
 */
function runHistory(seed: number) {
  const r = rng(seed)
  const peerCount = 2 + r.int(4)
  const blockSize = r.pick([2, 3, 8, 64]) // tiny blocks exercise block splitting
  const peers: Peer[] = Array.from({ length: peerCount }, (_, k) => ({
    doc: new Doc(`p${k}`, { blockSize }),
    mirror: '',
  }))
  const inflight: { to: number; op: Op }[] = []
  const steps = 20 + r.int(200)

  const deliver = (peer: Peer, ops: Op[]) => {
    peer.mirror = applyPatches(peer.mirror, peer.doc.applyRemote(ops))
    expect(peer.mirror).toBe(peer.doc.getText())
  }

  for (let step = 0; step < steps; step++) {
    const roll = r.next()
    if (roll < 0.5) {
      // A local edit on a random replica, broadcast to everyone else.
      const k = r.int(peerCount)
      const p = peers[k]
      let op: Op | null
      if (p.doc.length > 2 && r.chance(0.15)) {
        // A burst of single-key deletes: backspace (backwards) or the delete key (forwards).
        // These merge into one op in the history, which sliceOp must cut correctly.
        const back = r.chance(0.5)
        let pos = r.int(p.doc.length)
        const keys = 1 + r.int(5)
        const burst: Op[] = []
        for (let k = 0; k < keys && p.doc.length > 0; k++) {
          if (back && pos === 0) break
          if (!back && pos >= p.doc.length) break
          if (back) pos--
          burst.push(p.doc.delete(pos, 1)!)
          p.mirror = p.mirror.slice(0, pos) + p.mirror.slice(pos + 1)
        }
        for (const o of burst) for (let to = 0; to < peerCount; to++) if (to !== k && !r.chance(0.05)) inflight.push({ to, op: o })
        op = null
      } else if (p.doc.length > 0 && r.chance(0.35)) {
        const pos = r.int(p.doc.length)
        const len = 1 + r.int(Math.min(p.doc.length - pos, 8))
        op = p.doc.delete(pos, len)
        p.mirror = p.mirror.slice(0, pos) + p.mirror.slice(pos + len)
      } else {
        const pos = r.int(p.doc.length + 1)
        const text = randomText(r)
        op = p.doc.insert(pos, text)
        p.mirror = p.mirror.slice(0, pos) + text + p.mirror.slice(pos)
      }
      if (op) for (let to = 0; to < peerCount; to++) if (to !== k && !r.chance(0.05)) inflight.push({ to, op })
    } else if (roll < 0.9 && inflight.length > 0) {
      // Deliver a random message, out of order; sometimes keep a duplicate.
      const idx = r.int(inflight.length)
      const msg = inflight[idx]
      if (!r.chance(0.1)) inflight.splice(idx, 1)
      deliver(peers[msg.to], [msg.op])
    } else {
      // Anti-entropy between two replicas, which also repairs dropped messages.
      const a = peers[r.int(peerCount)]
      const b = peers[r.int(peerCount)]
      if (a !== b) deliver(b, a.doc.opsSince(b.doc.version()))
    }
  }

  // Heal everything.
  for (const { to, op } of inflight) deliver(peers[to], [op])
  for (let round = 0; round < 2; round++)
    for (const a of peers) for (const b of peers) if (a !== b) deliver(b, a.doc.opsSince(b.doc.version()))

  const text = peers[0].doc.getText()
  for (const p of peers) {
    expect(p.doc.pendingCount).toBe(0)
    expect(p.doc.getText()).toBe(text)
  }

  // A fresh replica given every op in shuffled order lands in the same place.
  const ops = peers[0].doc.allOps()
  const shuffled = [...ops]
  for (let k = shuffled.length - 1; k > 0; k--) {
    const j = r.int(k + 1)
    ;[shuffled[k], shuffled[j]] = [shuffled[j], shuffled[k]]
  }
  const late = new Doc('late', { blockSize })
  late.applyRemote(shuffled)
  expect(late.getText()).toBe(text)

  // The naive one-entry-per-character implementation agrees exactly.
  const ref = new ReferenceDoc()
  const order = causalOrder(shuffled)
  for (const op of order) ref.apply(op)
  expect(ref.text()).toBe(text)
  return { peerCount, steps, ops: ops.length, length: text.length }
}

describe('convergence fuzz', () => {
  it(`${RUNS} random edit histories all converge`, () => {
    let totalOps = 0
    for (let seed = FIRST_SEED; seed < FIRST_SEED + RUNS; seed++) {
      try {
        totalOps += runHistory(seed).ops
      } catch (e) {
        throw new Error(`fuzz seed ${seed} failed (replay with FUZZ_SEED=${seed} FUZZ_RUNS=1): ${(e as Error).message}\n${(e as Error).stack}`)
      }
    }
    expect(totalOps).toBeGreaterThan(RUNS)
  }, 600_000)
})
