import { describe, expect, it } from 'vitest'
import { Doc, type Op, type Patch } from '../src/crdt'

/** Apply patches to a plain string, the way an editor would. */
const applyPatches = (s: string, patches: Patch[]) => {
  for (const p of patches)
    s = p.type === 'insert' ? s.slice(0, p.pos) + p.text + s.slice(p.pos) : s.slice(0, p.pos) + s.slice(p.pos + p.len)
  return s
}

const sync = (...docs: Doc[]) => {
  for (const a of docs) for (const b of docs) if (a !== b) b.applyRemote(a.opsSince(b.version()))
}

describe('local editing', () => {
  it('inserts and deletes like a string', () => {
    const d = new Doc('a')
    d.insert(0, 'hello')
    d.insert(5, ' world')
    d.insert(0, '>> ')
    d.delete(3, 6)
    expect(d.getText()).toBe('>> world')
    expect(d.length).toBe(8)
  })

  it('coalesces forward typing into one run', () => {
    const d = new Doc('a')
    for (const ch of 'typing forward') d.insert(d.length, ch)
    expect(d.getText()).toBe('typing forward')
    expect(d.itemCount).toBe(1)
  })

  it('rejects out-of-range edits', () => {
    const d = new Doc('a')
    expect(() => d.insert(1, 'x')).toThrow(RangeError)
    d.insert(0, 'abc')
    expect(() => d.delete(2, 2)).toThrow(RangeError)
  })
})

describe('merging', () => {
  it('replays the same ops on a fresh replica', () => {
    const a = new Doc('a')
    a.insert(0, 'abc')
    a.insert(1, 'XY')
    a.delete(0, 2)
    const b = new Doc('b')
    b.applyRemote(a.allOps())
    expect(b.getText()).toBe(a.getText())
  })

  it('converges on concurrent inserts at the same spot', () => {
    const a = new Doc('alice')
    const b = new Doc('bob')
    a.insert(0, 'base ')
    sync(a, b)
    a.insert(5, 'apple')
    b.insert(5, 'banana')
    sync(a, b)
    expect(a.getText()).toBe(b.getText())
    expect(a.getText()).toBe('base applebanana')
  })

  it('does not interleave two people typing at the same spot one key at a time', () => {
    const a = new Doc('alice')
    const b = new Doc('bob')
    a.insert(0, '[]')
    sync(a, b)
    for (const ch of 'hello') a.insert(a.getText().indexOf(']'), ch)
    for (const ch of 'world') b.insert(b.getText().indexOf(']'), ch)
    sync(a, b)
    expect(a.getText()).toBe(b.getText())
    expect(['[helloworld]', '[worldhello]']).toContain(a.getText())
  })

  it('keeps a concurrent insert inside a deleted range', () => {
    const a = new Doc('a')
    const b = new Doc('b')
    a.insert(0, 'abcdef')
    sync(a, b)
    a.delete(1, 4) // "af"
    b.insert(3, 'XYZ') // "abcXYZdef"
    sync(a, b)
    expect(a.getText()).toBe('aXYZf')
    expect(b.getText()).toBe('aXYZf')
  })

  it('treats concurrent deletes of the same text as one', () => {
    const a = new Doc('a')
    const b = new Doc('b')
    a.insert(0, 'abcdef')
    sync(a, b)
    a.delete(1, 3)
    b.delete(2, 3)
    sync(a, b)
    expect(a.getText()).toBe('af')
    expect(b.getText()).toBe('af')
  })

  it('buffers ops that arrive before their dependencies', () => {
    const a = new Doc('a')
    const ops: Op[] = [a.insert(0, 'one'), a.insert(3, ' two'), a.delete(0, 4)!, a.insert(0, '2: ')]
    const b = new Doc('b')
    b.applyRemote([ops[3]])
    b.applyRemote([ops[1], ops[2]])
    expect(b.pendingCount).toBe(3)
    b.applyRemote([ops[0]])
    expect(b.pendingCount).toBe(0)
    expect(b.getText()).toBe(a.getText())
  })

  it('ignores duplicate ops', () => {
    const a = new Doc('a')
    const op = a.insert(0, 'once')
    const b = new Doc('b')
    b.applyRemote([op, op])
    b.applyRemote([op])
    expect(b.getText()).toBe('once')
  })

  it('reports patches that rebuild the text exactly', () => {
    const a = new Doc('a')
    const b = new Doc('b')
    const c = new Doc('c')
    a.insert(0, 'The quick fox')
    sync(a, b, c)
    a.insert(10, 'brown ')
    b.delete(4, 6)
    c.insert(13, ' jumps')
    let mirror = a.getText()
    mirror = applyPatches(mirror, a.applyRemote([...b.opsSince(a.version()), ...c.opsSince(a.version())]))
    expect(mirror).toBe(a.getText())
    sync(a, b, c)
    expect(new Set([a.getText(), b.getText(), c.getText()]).size).toBe(1)
  })

  it('sends only the missing part of a merged op to a replica that has the rest', () => {
    const a = new Doc('a')
    const b = new Doc('b')
    a.insert(0, 'abcdef')
    b.applyRemote(a.allOps())
    const first = a.delete(5, 1)! // backspace from the end, one key at a time
    a.delete(4, 1)
    a.delete(3, 1)
    a.insert(3, 'X')
    a.insert(4, 'Y')
    expect(a.allOps().length).toBe(3) // the backspaces and the typing each collapsed into one op
    b.applyRemote([first])
    b.applyRemote(a.opsSince(b.version()))
    expect(b.getText()).toBe('abcXY')
  })

  it('explains how a conflicting insert found its place', () => {
    const steps: string[][] = []
    const a = new Doc('alice', { tracer: (e) => steps.push([...e.steps]) })
    const b = new Doc('bob')
    a.insert(0, 'x')
    b.applyRemote(a.allOps())
    a.insert(1, 'A')
    b.insert(1, 'B')
    a.applyRemote(b.opsSince(a.version()))
    expect(steps).toHaveLength(1)
    expect(steps[0].join(' ')).toMatch(/tie broken by agent name/)
  })
})
