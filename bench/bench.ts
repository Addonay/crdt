/**
 * Replays real keystroke traces through this CRDT and through Yjs.
 *
 *   npm run bench            (fetches traces on first run)
 *
 * Measures, per trace:
 *   - local:  applying every keystroke as a local edit
 *   - merge:  a fresh replica receiving the whole history from a peer
 *   - size:   bytes on the wire for the whole history (gzipped JSON for us, Yjs's binary update)
 *   - memory: retained heap of the final document
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gunzipSync, gzipSync } from 'node:zlib'
import * as Y from 'yjs'
import { Doc } from '../src/crdt'

interface Trace {
  startContent: string
  endContent: string
  txns: { patches: [pos: number, del: number, ins: string][] }[]
}

const here = dirname(fileURLToPath(import.meta.url))
const TRACES = ['automerge-paper', 'seph-blog1']
const RUNS = Number(process.env.BENCH_RUNS ?? 5)

const gc = (globalThis as { gc?: () => void }).gc ?? (() => {})

function load(name: string): Trace {
  const file = join(here, 'data', `${name}.json.gz`)
  if (!existsSync(file)) execFileSync(join(here, 'fetch-traces.sh'), { stdio: 'inherit' })
  return JSON.parse(gunzipSync(readFileSync(file)).toString('utf8'))
}

function best(fn: () => void): number {
  let min = Number.POSITIVE_INFINITY
  for (let r = 0; r < RUNS; r++) {
    gc()
    const t0 = performance.now()
    fn()
    min = Math.min(min, performance.now() - t0)
  }
  return min
}

function retained<T>(make: () => T): { value: T; bytes: number } {
  gc()
  gc()
  const before = process.memoryUsage().heapUsed
  const value = make()
  gc()
  gc()
  return { value, bytes: process.memoryUsage().heapUsed - before }
}

function replayOurs(trace: Trace): Doc {
  const doc = new Doc('author')
  if (trace.startContent) doc.insert(0, trace.startContent)
  for (const { patches } of trace.txns)
    for (const [pos, del, ins] of patches) {
      if (del > 0) doc.delete(pos, del)
      if (ins.length > 0) doc.insert(pos, ins)
    }
  return doc
}

function replayYjs(trace: Trace): Y.Doc {
  const doc = new Y.Doc()
  doc.clientID = 1
  const text = doc.getText('t')
  if (trace.startContent) text.insert(0, trace.startContent)
  for (const { patches } of trace.txns)
    doc.transact(() => {
      for (const [pos, del, ins] of patches) {
        if (del > 0) text.delete(pos, del)
        if (ins.length > 0) text.insert(pos, ins)
      }
    })
  return doc
}

const ms = (x: number) => `${x.toFixed(0)} ms`
const kb = (x: number) => `${(x / 1024).toFixed(0)} KB`
const mb = (x: number) => `${(x / 1024 / 1024).toFixed(1)} MB`

const rows: string[][] = []
const results: Record<string, unknown> = {}

for (const name of TRACES) {
  const trace = load(name)
  const edits = trace.txns.reduce((n, t) => n + t.patches.length, 0)

  // Correctness first: both must reproduce the final document exactly.
  const ours = replayOurs(trace)
  const yjs = replayYjs(trace)
  if (ours.getText() !== trace.endContent) throw new Error(`${name}: our final text does not match`)
  if (yjs.getText('t').toString() !== trace.endContent) throw new Error(`${name}: Yjs final text does not match`)

  const ops = ours.allOps()
  const oursWire = gzipSync(JSON.stringify(ops))
  const yjsWire = Y.encodeStateAsUpdate(yjs)

  const localOurs = best(() => replayOurs(trace))
  const localYjs = best(() => replayYjs(trace))

  const mergeOurs = best(() => {
    const d = new Doc('reader')
    d.applyRemote(ops)
    if (d.length !== trace.endContent.length) throw new Error('merge mismatch')
  })
  const mergeYjs = best(() => {
    const d = new Y.Doc()
    Y.applyUpdate(d, yjsWire)
    if (d.getText('t').length !== trace.endContent.length) throw new Error('merge mismatch')
  })

  const memOurs = retained(() => replayOurs(trace))
  const memYjs = retained(() => replayYjs(trace))

  results[name] = {
    edits,
    finalLength: trace.endContent.length,
    ours: {
      localMs: localOurs,
      mergeMs: mergeOurs,
      wireBytes: oursWire.length,
      heapBytes: memOurs.bytes,
      runs: memOurs.value.itemCount,
    },
    yjs: { localMs: localYjs, mergeMs: mergeYjs, wireBytes: yjsWire.length, heapBytes: memYjs.bytes },
  }
  rows.push(
    [`${name} (${edits.toLocaleString('en-US')} edits)`, '', ''],
    ['  local replay', ms(localOurs), ms(localYjs)],
    ['  merge into fresh replica', ms(mergeOurs), ms(mergeYjs)],
    ['  history on the wire', kb(oursWire.length), kb(yjsWire.length)],
    ['  retained heap', mb(memOurs.bytes), mb(memYjs.bytes)],
  )
}

const widths = [0, 1, 2].map((c) => Math.max(...[['', 'this CRDT', 'Yjs'], ...rows].map((r) => r[c].length)))
const line = (r: string[]) => r.map((cell, c) => (c === 0 ? cell.padEnd(widths[c]) : cell.padStart(widths[c]))).join('   ')
console.log(`\nNode ${process.version}, best of ${RUNS} runs\n`)
console.log(line(['', 'this CRDT', 'Yjs']))
for (const r of rows) console.log(line(r))
console.log()

if (process.env.BENCH_JSON) writeFileSync(process.env.BENCH_JSON, JSON.stringify(results, null, 2))
