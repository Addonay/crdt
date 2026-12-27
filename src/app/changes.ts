import { ChangeSet } from '@codemirror/state'
import type { Patch } from '../crdt'

export type ChangeSetJSON = ReturnType<ChangeSet['toJSON']>

/** Turn a sequence of CRDT patches into one CodeMirror change set over a doc of `length` chars. */
export function patchesToChanges(patches: readonly Patch[], length: number): ChangeSet {
  let cs = ChangeSet.empty(length)
  for (const p of patches) {
    const step =
      p.type === 'insert'
        ? ChangeSet.of({ from: p.pos, insert: p.text }, cs.newLength)
        : ChangeSet.of({ from: p.pos, to: p.pos + p.len }, cs.newLength)
    cs = cs.compose(step)
  }
  return cs
}

/**
 * The editor and the worker each apply their own changes first, so when one
 * side's changes reach the other they have to be rebased. Both sides use the
 * same rule: on a tie, the editor's local typing goes first. CodeMirror
 * guarantees  a ∘ b.map(a)  ==  b ∘ a.map(b, true),  so both sides end up equal.
 *
 * `incoming` comes from the other side; `unseen` are changes this side applied
 * that the other side had not seen yet. Returns the rebased incoming change and
 * the rebased unseen list.
 */
export function rebase(
  incoming: ChangeSet,
  unseen: readonly ChangeSet[],
  incomingIsLocalTyping: boolean,
): { incoming: ChangeSet; unseen: ChangeSet[] } {
  let cur = incoming
  const out: ChangeSet[] = []
  for (const u of unseen) {
    out.push(u.map(cur, !incomingIsLocalTyping))
    cur = cur.map(u, incomingIsLocalTyping)
  }
  return { incoming: cur, unseen: out }
}
