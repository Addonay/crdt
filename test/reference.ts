import type { Id, Op } from '../src/crdt'

/**
 * A deliberately simple, slow copy of the same merge rule: one array entry per
 * character, linear scans everywhere. The fuzz test checks that the optimised
 * Doc (runs, blocks, indexes) produces exactly the same text as this.
 */
interface Ch {
  agent: string
  seq: number
  ch: string
  originLeft: Id | null
  originRight: Id | null
  deleted: boolean
}

export class ReferenceDoc {
  private content: Ch[] = []

  text(): string {
    return this.content.filter((c) => !c.deleted).map((c) => c.ch).join('')
  }

  private find(id: Id | null, ifNull: number): number {
    if (id === null) return ifNull
    const i = this.content.findIndex((c) => c.agent === id[0] && c.seq === id[1])
    if (i < 0) throw new Error(`missing ${id[0]}:${id[1]}`)
    return i
  }

  /** Ops must be supplied in causal order. */
  apply(op: Op): void {
    if (op.type === 'del') {
      for (const [a, s, n] of op.targets)
        for (let k = 0; k < n; k++) this.content[this.find([a, s + k], -1)].deleted = true
      return
    }
    for (let k = 0; k < op.content.length; k++)
      this.integrate({
        agent: op.agent,
        seq: op.seq + k,
        ch: op.content[k],
        originLeft: k === 0 ? op.originLeft : [op.agent, op.seq + k - 1],
        originRight: op.originRight,
        deleted: false,
      })
  }

  private integrate(item: Ch): void {
    const left = this.find(item.originLeft, -1)
    const right = this.find(item.originRight, this.content.length)
    let dest = left + 1
    let scanning = false
    for (let i = left + 1; ; i++) {
      if (!scanning) dest = i
      if (i === this.content.length || i === right) break
      const other = this.content[i]
      const oleft = this.find(other.originLeft, -1)
      const oright = this.find(other.originRight, this.content.length)
      if (oleft < left) break
      if (oleft === left) {
        if (oright < right) scanning = true
        else if (oright === right) {
          if (item.agent < other.agent) break
          scanning = false
        } else scanning = false
      }
    }
    this.content.splice(dest, 0, item)
  }
}
