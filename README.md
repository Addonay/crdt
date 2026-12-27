# crdt

A collaborative text editor built on a sequence CRDT written from scratch.

**Live demo: [crdt-editor-xi.vercel.app](https://crdt-editor-xi.vercel.app)**

Three editors sit side by side in one tab. Each one is a separate replica running in its own Web Worker, and they only talk through a pretend network that you control: slow it down, add jitter so packets overtake each other, or cut a peer off entirely. Then type in two places at once and watch the copies merge, character by character, into the same text.

![Three editors go offline, make conflicting edits at the same spot, reconnect and converge](docs/demo.gif)

*Alice and Carol both insert a word at the same spot while Bob deletes the word before it, all three offline. When they reconnect, packets fly, some ops wait for the ops they depend on, and every copy ends up as "The red sly brown fox…". The inspector shows the tombstone for "quick" and explains why "red" landed before "sly".*

## What's in it

- **The CRDT** (`src/crdt`, about 700 lines, no dependencies). Insert and delete by id, merge in any order, buffer ops whose causes haven't arrived, sync by version vector.
- **The demo** (`src/app`). CodeMirror editors, a replica per Web Worker, a simulated network with delay, jitter and per-peer offline switches, packets drawn in flight, a "stage a conflict" button and a random-typing mode.
- **A merge inspector.** Every character a replica holds, in its order, coloured by author, with deleted characters kept as tombstones. Hover a character to see its id and the two neighbours it was attached to. Beside it, a plain-English trace of how each concurrent insert found its place.
- **Tests that try hard to break it.** A seeded fuzzer that runs thousands of random multi-peer histories with reordered, duplicated and dropped messages and checks that every copy converges, cross-checked against a naive reference implementation. Plus a simulation of the whole editor ⇄ worker ⇄ network loop, and a browser end-to-end run.
- **A benchmark against Yjs** on two real keystroke traces.

## How it works

### Characters have ids, and remember their neighbours

Every character gets an id `[agent, seq]`: who typed it and that person's running count. When you type a character, the replica records the two characters that were immediately to its left and right at that moment, its *left origin* and *right origin*. Deleting a character only marks it deleted (a tombstone), so later edits can still point at it.

That's the whole data model. To merge an insert from someone else, a replica finds the left origin and walks right towards the right origin. Anything it passes on the way was inserted concurrently, and a small table of rules decides whether the new character goes before or after each one:

| What we meet between our origins | Decision |
| --- | --- |
| Something attached further left than us | Stop: we go before it |
| Same left origin, right origin further right than ours | We go after it |
| Same left origin, right origin closer than ours | Can't tell yet; keep scanning |
| Same left and right origin | Tie: lower agent name goes first |
| Something attached to text after our left origin | Part of a later subtree; skip it |

This is the YATA family of algorithms (the one inside Yjs) with the tie-break refinement from Joseph Gentle's *YjsMod*, which orders things the same way as FugueMax from Weidner and Kleppmann's 2023 paper. The practical upshot: if two people type a word at the same spot, you get both words intact, never `hweolrllod`. There's a test for exactly that.

### Runs and blocks keep it fast

Storing one object per character is slow and memory-hungry. Text is typed in runs, so the document stores runs: a sequence of characters by one agent with consecutive seqs, where each character's left origin is the one before it and they all share a right origin. Splitting a run never changes any character's origins, so runs can be split and extended freely.

Runs live in blocks of up to 64, each block caching how many visible characters it holds, with a cursor cache so lookups near the last edit are quick. A per-agent array maps every seq to the run that holds it, so finding a character by id is O(1).

### Causality, sync and a compact history

Each op carries enough to tell what it depends on (its origins, or the characters it deletes, and the author's previous op). An op that arrives before its causes waits in a buffer; you can see "ops waiting for causes" in the demo when jitter is high. Each replica keeps a version vector, so two replicas can sync by sending just what the other is missing.

The history merges consecutive ops from one author: a typed sentence becomes one insert, a held-down backspace one delete. When a peer already has part of a merged op, the sender cuts it and sends only the rest. Getting that cut right for backspace runs was the subtlest bug the fuzzer found.

### Keeping the editor and the worker in step

The editor lives on the main thread and the replica in a worker, so both sides keep changing while messages cross between them. Each side rebases what it receives over the changes the other side hadn't seen yet, using CodeMirror's `ChangeSet.map`, with a fixed rule that local typing wins ties. `test/editor-link.test.ts` drives that loop with random interleavings and checks that every editor ends up showing exactly what its replica holds.

```
 editor (CodeMirror) ──changes──▶ worker (Doc replica) ──ops──▶ simulated network ──▶ other workers
        ▲                              │
        └──────rebased patches─────────┘
```

## Testing

```sh
npm test                          # unit tests, editor/worker simulation, 1,000 fuzz histories
npm run fuzz                      # 5,000 fuzz histories
FUZZ_RUNS=50000 npm run fuzz      # as many as you like
FUZZ_SEED=1234 FUZZ_RUNS=1 npm run fuzz   # replay one failing seed
```

Each fuzz history picks 2 to 5 peers and a block size (tiny blocks force the block-splitting code to run), then mixes random inserts, deletes and backspace bursts with random message delivery: out of order, sometimes duplicated, sometimes dropped and later repaired by version-vector sync. At the end it checks that:

1. every replica holds the same text, with nothing left in its buffer;
2. the patches each replica reported, applied to a plain string, rebuild its text exactly (that's what the editors rely on);
3. a fresh replica given every op in a shuffled order lands on the same text;
4. `test/reference.ts`, a deliberately naive one-object-per-character version of the same algorithm, produces the identical text.

The browser run (`npm run build && npm run preview` then `npm run e2e`) checks the real app: the staged conflict, the inspector's explanation, real keystrokes, and random typing on a slow, reordering network.

## Benchmark

`npm run bench` replays two real keystroke traces from [josephg/editing-traces](https://github.com/josephg/editing-traces) (CC BY 4.0) through this CRDT and through Yjs 13, checks that both produce the exact final document, and measures:

| Trace | | This CRDT | Yjs |
| --- | --- | ---: | ---: |
| automerge-paper (259,778 edits) | Replay every keystroke as a local edit | 173 ms | 1,117 ms |
| | Merge the whole history into a fresh replica | 13 ms | 9 ms |
| | History on the wire | 200 KB (gzipped JSON) | 218 KB (binary) |
| | Retained heap | 19.9 MB | 3.1 MB |
| seph-blog1 (137,993 edits) | Replay every keystroke as a local edit | 83 ms | 510 ms |
| | Merge the whole history into a fresh replica | 16 ms | 15 ms |
| | History on the wire | 334 KB | 213 KB |
| | Retained heap | 9.6 MB | 4.0 MB |

Node 22 on a cloud VM, best of 5. Yjs gets one transaction per keystroke, which is how an editor binding drives it. Read these as "in the same league", not as a victory: Yjs does far more (rich types, observers, undo, a binary encoding), and it uses much less memory. The per-character id index and the uncompressed op objects are where this implementation spends its memory.

## Run it

```sh
npm install
npm run dev        # http://localhost:5173
```

Then try: drag the delay up to 2 seconds and type in two editors at once; switch Bob off, type in all three, switch him back on; press "Random typing" with the jitter at 100%.

`npm run build` produces a static site in `dist/` that any static host can serve.

## Layout

```
src/crdt/doc.ts        the CRDT: data model, integration, deletes, sync, history compaction
src/crdt/types.ts      op and patch types
src/app/main.ts        the demo page: editors, network picture, controls, inspector
src/app/peer-core.ts   worker-side replica logic and editor-side bookkeeping (testable in Node)
src/app/peer.worker.ts the Web Worker wrapper
src/app/network.ts     the simulated network
test/                  unit tests, fuzzer, reference implementation, editor/worker simulation
bench/                 Yjs benchmark on real editing traces
scripts/               browser end-to-end check and the demo GIF recorder
```

## Limits

- Tombstones are kept forever; there's no garbage collection.
- Plain text only: no formatting, cursors of other peers, or undo that spans peers (each editor's undo works on its own edits as normal edits).
- Positions are UTF-16 code units, matching CodeMirror.
- The network is simulated in one tab. A real transport (WebSocket or WebRTC) would carry the same `Op` objects; sync on reconnect is already `opsSince(version)`.
- Agent names must be unique per replica; ties are broken by comparing them.

## Credits

- Kevin Jahns's YATA paper and Yjs, for the origin-based design.
- Joseph Gentle's [reference-crdts](https://github.com/josephg/reference-crdts) for the YjsMod integration table, and [editing-traces](https://github.com/josephg/editing-traces) for the benchmark data.
- Matthew Weidner and Martin Kleppmann, *The Art of the Fugue: Minimizing Interleaving in Collaborative Text Editing* (2023).

## License

MIT
