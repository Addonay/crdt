/// <reference lib="webworker" />
import { ChangeSet } from '@codemirror/state'
import { PeerCore } from './peer-core'
import type { FromWorker, ToWorker } from './protocol'

declare const self: DedicatedWorkerGlobalScope

let core: PeerCore | null = null
const post = (msg: FromWorker) => self.postMessage(msg)

const stats = () => {
  if (!core) return
  post({
    type: 'stats',
    version: core.doc.version(),
    pending: core.doc.pendingCount,
    items: core.doc.itemCount,
    length: core.doc.length,
  })
  const events = core.takeTraces()
  if (events.length > 0) post({ type: 'trace', events })
}

self.onmessage = (e: MessageEvent<ToWorker>) => {
  const msg = e.data
  try {
    switch (msg.type) {
      case 'init':
        core = new PeerCore(msg.agent)
        stats()
        break
      case 'local': {
        const { ops, ack } = core!.local(ChangeSet.fromJSON(msg.changes), msg.seen)
        if (ops.length > 0) post({ type: 'broadcast', ops })
        post({ type: 'ack', ack })
        stats()
        break
      }
      case 'remote': {
        const res = core!.remote(msg.ops)
        if (res) post({ type: 'patch', changes: res.changes.toJSON(), ack: res.ack, from: msg.from })
        stats()
        break
      }
      case 'snapshot':
        post({ type: 'snapshot', items: core!.doc.snapshot(), text: core!.doc.getText() })
        break
    }
  } catch (err) {
    post({ type: 'error', message: (err as Error).message })
  }
}
