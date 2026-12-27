import { ChangeSet, Text } from '@codemirror/state'
import { describe, expect, it } from 'vitest'
import type { Op } from '../src/crdt'
import { EditorLink, PeerCore } from '../src/app/peer-core'
import { rng } from './rng'

/**
 * Simulates the real app: each peer is an editor plus a worker joined by two
 * message queues, and the workers talk over a lossy, reordering network. The
 * editor keeps typing while messages are in flight in every direction.
 */
describe('editor ⇄ worker ⇄ network', () => {
  it('every editor ends up showing the same text', () => {
    for (let seed = 1; seed <= 300; seed++) {
      const r = rng(seed)
      const names = ['alice', 'bob', 'carol']
      const peers = names.map((name) => ({
        name,
        text: Text.empty,
        link: new EditorLink(),
        core: new PeerCore(name),
        toWorker: [] as { changes: ChangeSet; seen: number }[],
        toEditor: [] as ({ kind: 'ack'; ack: number } | { kind: 'patch'; changes: ChangeSet; ack: number })[],
      }))
      const net: { to: number; ops: Op[] }[] = []

      const step = () => {
        const p = r.pick(peers)
        const roll = r.next()
        if (roll < 0.35) {
          // type or delete in the editor
          let spec
          if (p.text.length > 0 && r.chance(0.3)) {
            const from = r.int(p.text.length)
            spec = { from, to: Math.min(p.text.length, from + 1 + r.int(4)) }
          } else spec = { from: r.int(p.text.length + 1), insert: 'xyz'.slice(0, 1 + r.int(3)) }
          const cs = ChangeSet.of(spec, p.text.length)
          p.text = cs.apply(p.text)
          p.toWorker.push({ changes: cs, seen: p.link.local(cs) })
        } else if (roll < 0.6 && p.toWorker.length > 0) {
          const m = p.toWorker.shift()!
          const { ops, ack } = p.core.local(m.changes, m.seen)
          p.toEditor.push({ kind: 'ack', ack })
          peers.forEach((q, k) => q !== p && net.push({ to: k, ops }))
        } else if (roll < 0.8 && p.toEditor.length > 0) {
          const m = p.toEditor.shift()!
          if (m.kind === 'ack') p.link.ack(m.ack)
          else p.text = p.link.patch(m.changes, m.ack).apply(p.text)
        } else if (net.length > 0) {
          const m = net.splice(r.int(net.length), 1)[0]
          const q = peers[m.to]
          const res = q.core.remote(m.ops)
          if (res) q.toEditor.push({ kind: 'patch', ...res })
        }
      }

      for (let k = 0; k < 300; k++) step()
      // drain everything
      while (peers.some((p) => p.toWorker.length || p.toEditor.length) || net.length) {
        for (const p of peers) {
          while (p.toWorker.length) {
            const m = p.toWorker.shift()!
            const { ops, ack } = p.core.local(m.changes, m.seen)
            p.toEditor.push({ kind: 'ack', ack })
            peers.forEach((q, k) => q !== p && net.push({ to: k, ops }))
          }
        }
        while (net.length) {
          const m = net.shift()!
          const res = peers[m.to].core.remote(m.ops)
          if (res) peers[m.to].toEditor.push({ kind: 'patch', ...res })
        }
        for (const p of peers)
          while (p.toEditor.length) {
            const m = p.toEditor.shift()!
            if (m.kind === 'ack') p.link.ack(m.ack)
            else p.text = p.link.patch(m.changes, m.ack).apply(p.text)
          }
      }
      const expected = peers[0].core.doc.getText()
      for (const p of peers) {
        expect(p.core.doc.getText(), `seed ${seed}`).toBe(expected)
        expect(p.text.toString(), `seed ${seed} editor ${p.name}`).toBe(expected)
      }
    }
  })
})
