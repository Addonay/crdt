import { ChangeSet, EditorState, StateEffect, StateField, Transaction } from '@codemirror/state'
import { Decoration, type DecorationSet, EditorView, keymap } from '@codemirror/view'
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands'
import { type ItemView, type TraceEvent, fmtId } from '../crdt'
import { Network, type Packet } from './network'
import { EditorLink } from './peer-core'
import type { FromWorker, ToWorker } from './protocol'
import './styles.css'

const PEERS = [
  { name: 'alice', color: 'var(--alice)' },
  { name: 'bob', color: 'var(--bob)' },
  { name: 'carol', color: 'var(--carol)' },
] as const

const SEED_TEXT = 'The quick brown fox jumps over the lazy dog.'

const $ = <T extends HTMLElement>(sel: string, root: ParentNode = document) => root.querySelector(sel) as T

// ---------------------------------------------------------------- remote-edit flash

const flash = StateEffect.define<{ from: number; to: number; peer: number; id: number }>()
const unflash = StateEffect.define<number>()
let flashId = 0
const flashField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(deco, tr) {
    deco = deco.map(tr.changes)
    for (const e of tr.effects) {
      if (e.is(flash) && e.value.to > e.value.from)
        deco = deco.update({
          add: [
            Decoration.mark({
              class: `flash flash-${PEERS[e.value.peer].name}`,
              attributes: { 'data-flash': String(e.value.id) },
            }).range(e.value.from, e.value.to),
          ],
        })
      if (e.is(unflash)) {
        const id = String(e.value)
        deco = deco.update({ filter: (_f, _t, d) => d.spec.attributes?.['data-flash'] !== id })
      }
    }
    return deco
  },
  provide: (f) => EditorView.decorations.from(f),
})

// ---------------------------------------------------------------- peers

interface Peer {
  index: number
  name: string
  worker: Worker
  view: EditorView
  link: EditorLink
  stats: Extract<FromWorker, { type: 'stats' }> | null
  traces: TraceEvent[]
  unacked: number
  root: HTMLElement
}

const network = new Network(PEERS.length, (p) => {
  peers[p.to].worker.postMessage({ type: 'remote', ops: p.ops, from: PEERS[p.from].name } satisfies ToWorker)
})

const editorsEl = $('#editors')
const peers: Peer[] = PEERS.map((def, index) => {
  const root = document.createElement('section')
  root.className = 'peer'
  root.style.setProperty('--peer', def.color)
  root.innerHTML = `
    <header>
      <span class="dot"></span>
      <strong>${def.name}</strong>
      <label class="switch" title="Take this peer offline to stage a conflict">
        <input type="checkbox" checked data-online />
        <span class="track"></span>
        <span class="state">online</span>
      </label>
    </header>
    <div class="editor"></div>
    <footer class="stats"><span data-vv></span><span data-pending></span></footer>`
  editorsEl.append(root)

  const worker = new Worker(new URL('./peer.worker.ts', import.meta.url), { type: 'module' })
  const link = new EditorLink()
  const peer: Peer = { index, name: def.name, worker, link, stats: null, traces: [], unacked: 0, root, view: null! }

  peer.view = new EditorView({
    parent: $('.editor', root),
    state: EditorState.create({
      doc: '',
      extensions: [
        history(),
        keymap.of([...defaultKeymap, ...historyKeymap]),
        EditorView.lineWrapping,
        flashField,
        EditorView.updateListener.of((u) => {
          for (const tr of u.transactions) {
            if (tr.docChanged && !tr.annotation(Transaction.remote)) {
              peer.unacked++
              worker.postMessage({ type: 'local', changes: tr.changes.toJSON(), seen: link.local(tr.changes) } satisfies ToWorker)
            }
          }
        }),
      ],
    }),
  })

  worker.onmessage = (e: MessageEvent<FromWorker>) => onWorkerMessage(peer, e.data)
  worker.postMessage({ type: 'init', agent: def.name } satisfies ToWorker)

  $<HTMLInputElement>('[data-online]', root).addEventListener('change', (e) => {
    setOnline(index, (e.target as HTMLInputElement).checked)
  })
  return peer
})

function setOnline(index: number, on: boolean) {
  network.setOnline(index, on)
  const root = peers[index].root
  $<HTMLInputElement>('[data-online]', root).checked = on
  $('.state', root).textContent = on ? 'online' : 'offline'
  root.classList.toggle('offline', !on)
}

function onWorkerMessage(peer: Peer, msg: FromWorker) {
  switch (msg.type) {
    case 'broadcast':
      network.send(peer.index, msg.ops)
      break
    case 'ack':
      peer.link.ack(msg.ack)
      peer.unacked = Math.max(0, peer.unacked - 1)
      break
    case 'patch': {
      const changes = peer.link.patch(ChangeSet.fromJSON(msg.changes), msg.ack)
      const from = PEERS.findIndex((p) => p.name === msg.from)
      const effects: StateEffect<unknown>[] = []
      const ids: number[] = []
      changes.iterChanges((_fa, _ta, fromB, toB) => {
        if (toB <= fromB) return
        const id = ++flashId
        ids.push(id)
        effects.push(flash.of({ from: fromB, to: toB, peer: from, id }))
      })
      peer.view.dispatch({ changes, effects, annotations: [Transaction.remote.of(true), Transaction.addToHistory.of(false)] })
      if (ids.length) setTimeout(() => peer.view.dispatch({ effects: ids.map((id) => unflash.of(id)) }), 1400)
      break
    }
    case 'stats':
      peer.stats = msg
      renderStats(peer)
      requestInspector()
      break
    case 'trace':
      peer.traces.unshift(...msg.events.reverse())
      peer.traces.length = Math.min(peer.traces.length, 30)
      if (peer.index === inspected) renderTraces()
      break
    case 'snapshot':
      if (peer.index === inspected) renderInspector(msg.items)
      break
    case 'error':
      console.error(`[${peer.name}]`, msg.message)
      break
  }
}

function renderStats(peer: Peer) {
  const s = peer.stats
  if (!s) return
  const vv = PEERS.map((p) => `${p.name[0]}${s.version[p.name] ?? 0}`).join(' · ')
  const el = $('[data-vv]', peer.root)
  el.textContent = `version ${vv}`
  el.title = 'How many operations this replica has applied from each peer'
  $('[data-pending]', peer.root).textContent = s.pending ? `${s.pending} op${s.pending > 1 ? 's' : ''} waiting for causes` : `${s.items} runs`
}

// ---------------------------------------------------------------- controls

const delay = $<HTMLInputElement>('#delay')
const jitter = $<HTMLInputElement>('#jitter')
const syncControls = () => {
  network.delay = Number(delay.value)
  network.jitter = Number(jitter.value) / 100
  $('#delay-out').textContent = `${delay.value} ms`
  $('#jitter-out').textContent = `±${jitter.value}%`
}
delay.addEventListener('input', syncControls)
jitter.addEventListener('input', syncControls)
syncControls()

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Type `text` into a peer's editor at `pos`, one key at a time, like a person. */
async function typeInto(peer: Peer, pos: number, text: string, gap = 70) {
  for (const ch of text) {
    peer.view.dispatch({ changes: { from: pos, insert: ch }, selection: { anchor: pos + 1 }, userEvent: 'input.type' })
    pos++
    await sleep(gap)
  }
}

async function deleteFrom(peer: Peer, from: number, len: number, gap = 70) {
  for (let k = len; k > 0; k--) {
    peer.view.dispatch({ changes: { from: from + k - 1, to: from + k }, userEvent: 'delete.backward' })
    await sleep(gap)
  }
}

let busy = false
async function stageConflict() {
  if (busy) return
  busy = true
  try {
    const [a, b, c] = peers
    if (!a.view.state.doc.toString().includes('quick')) await reset()
    PEERS.forEach((_p, k) => setOnline(k, false))
    await sleep(300)
    const text = a.view.state.doc.toString()
    const q = text.indexOf('quick')
    const after = q + 'quick '.length
    // Three conflicting edits at the same spot, made while nobody can see the others.
    await Promise.all([
      typeInto(a, after, 'red '), // alice: insert after "quick "
      deleteFrom(b, q, 'quick '.length), // bob: delete "quick "
      typeInto(c, after, 'sly '), // carol: insert at the very same position
    ])
    await sleep(700)
    PEERS.forEach((_p, k) => setOnline(k, true))
  } finally {
    busy = false
  }
}

async function reset() {
  location.reload()
}

const WORDS = ['merge', 'tomb', 'stone', 'peer', 'ack', 'delta', 'clock', 'fugue', 'yata', 'op', 'sync']
let monkey: ReturnType<typeof setInterval> | null = null
function toggleMonkey() {
  const btn = $('#monkey')
  if (monkey) {
    clearInterval(monkey)
    monkey = null
    btn.textContent = 'Random typing'
    btn.classList.remove('on')
    return
  }
  btn.textContent = 'Stop typing'
  btn.classList.add('on')
  monkey = setInterval(() => {
    for (const p of peers) {
      if (Math.random() < 0.4) continue
      const len = p.view.state.doc.length
      if (len > 40 && Math.random() < 0.35) {
        const from = Math.floor(Math.random() * (len - 4))
        p.view.dispatch({ changes: { from, to: from + 1 + Math.floor(Math.random() * 4) }, userEvent: 'delete' })
      } else {
        const at = Math.floor(Math.random() * (len + 1))
        const word = `${WORDS[Math.floor(Math.random() * WORDS.length)]} `
        p.view.dispatch({ changes: { from: at, insert: word }, userEvent: 'input.type' })
      }
    }
  }, 160)
}

$('#monkey').addEventListener('click', toggleMonkey)
$('#conflict').addEventListener('click', stageConflict)
$('#reset').addEventListener('click', reset)

// ---------------------------------------------------------------- network picture

const svg = $<HTMLElement>('#net') as unknown as SVGSVGElement
const NS = 'http://www.w3.org/2000/svg'
const linkPaths = new Map<string, SVGPathElement>()
const packetEls = new Map<number, SVGCircleElement>()

function layoutNetwork() {
  const w = svg.clientWidth || 900
  const h = 90
  svg.setAttribute('viewBox', `0 0 ${w} ${h}`)
  svg.innerHTML = ''
  linkPaths.clear()
  packetEls.clear()
  const xs = PEERS.map((_p, k) => (w * (2 * k + 1)) / (2 * PEERS.length))
  const y = 62
  const pathFor = (i: number, j: number) => {
    if (Math.abs(i - j) === 1) return `M ${xs[i]} ${y} L ${xs[j]} ${y}`
    return `M ${xs[i]} ${y} Q ${(xs[i] + xs[j]) / 2} ${y - 110} ${xs[j]} ${y}`
  }
  for (let i = 0; i < PEERS.length; i++)
    for (let j = 0; j < PEERS.length; j++) {
      if (i === j) continue
      const p = document.createElementNS(NS, 'path')
      p.setAttribute('d', pathFor(i, j))
      p.setAttribute('class', 'wire')
      svg.append(p)
      linkPaths.set(`${i}-${j}`, p)
    }
  PEERS.forEach((def, k) => {
    const g = document.createElementNS(NS, 'g')
    g.setAttribute('class', 'node')
    g.dataset.peer = String(k)
    g.innerHTML = `<circle cx="${xs[k]}" cy="${y}" r="13" style="fill:${def.color}"></circle>
      <text x="${xs[k]}" y="${y + 4}" text-anchor="middle">${def.name[0].toUpperCase()}</text>
      <text class="held" x="${xs[k] + 20}" y="${y + 4}"></text>`
    svg.append(g)
  })
}
layoutNetwork()
window.addEventListener('resize', layoutNetwork)

function renderNetwork(now: number) {
  const moving = network.moving()
  const live = new Set<number>()
  for (const p of moving) {
    live.add(p.id)
    let el = packetEls.get(p.id)
    if (!el) {
      el = document.createElementNS(NS, 'circle')
      el.setAttribute('r', '5')
      el.setAttribute('class', 'packet')
      el.style.fill = PEERS[p.from].color
      svg.append(el)
      packetEls.set(p.id, el)
    }
    const path = linkPaths.get(`${p.from}-${p.to}`)!
    const t = Math.min(1, Math.max(0, (now - p.sentAt) / Math.max(1, p.deliverAt - p.sentAt)))
    const pt = path.getPointAtLength(t * path.getTotalLength())
    el.setAttribute('cx', String(pt.x))
    el.setAttribute('cy', String(pt.y))
  }
  for (const [id, el] of packetEls)
    if (!live.has(id)) {
      el.remove()
      packetEls.delete(id)
    }
  svg.querySelectorAll<SVGGElement>('.node').forEach((g) => {
    const k = Number(g.dataset.peer)
    g.classList.toggle('offline', !network.online[k])
    const held = network.inflight.filter((p: Packet) => (p.from === k || p.to === k) && !network.online[k]).length
    g.querySelector('.held')!.textContent = held ? `${held} held` : ''
  })
}

// ---------------------------------------------------------------- convergence badge

const badge = $('#badge')
function renderBadge() {
  const texts = peers.map((p) => p.view.state.doc.toString())
  const settled = network.idle && peers.every((p) => p.unacked === 0 && (p.stats?.pending ?? 0) === 0)
  const same = texts.every((t) => t === texts[0])
  let state: string
  let label: string
  if (settled && same) [state, label] = ['ok', 'All three copies are identical']
  else if (network.online.some((o) => !o) && !network.idle) [state, label] = ['held', `${network.inflight.length} packets held by the partition`]
  else [state, label] = ['sync', `Syncing: ${network.inflight.length} packets in flight`]
  if (badge.dataset.state !== state || badge.textContent !== label) {
    badge.dataset.state = state
    badge.textContent = label
  }
}

function frame(now: number) {
  network.tick(now)
  renderNetwork(now)
  renderBadge()
  requestAnimationFrame(frame)
}
requestAnimationFrame(frame)

// ---------------------------------------------------------------- merge inspector

let inspected = 0
let inspectorQueued = false
const tabs = $('#inspect-tabs')
PEERS.forEach((def, k) => {
  const b = document.createElement('button')
  b.textContent = def.name
  b.style.setProperty('--peer', def.color)
  b.addEventListener('click', () => {
    inspected = k
    tabs.querySelectorAll('button').forEach((x, i) => x.classList.toggle('active', i === k))
    requestInspector()
    renderTraces()
  })
  if (k === 0) b.classList.add('active')
  tabs.append(b)
})
const showDeleted = $<HTMLInputElement>('#show-deleted')
showDeleted.addEventListener('change', requestInspector)

function requestInspector() {
  if (inspectorQueued) return
  inspectorQueued = true
  setTimeout(() => {
    inspectorQueued = false
    peers[inspected].worker.postMessage({ type: 'snapshot' } satisfies ToWorker)
  }, 120)
}

const seqEl = $('#sequence')
const tip = $('#tip')
const MAX_CHARS = 4000

function renderInspector(items: ItemView[]) {
  const frag = document.createDocumentFragment()
  let shown = 0
  for (const it of items) {
    if (it.deleted && !showDeleted.checked) continue
    const run = document.createElement('span')
    run.className = `run run-${it.agent}${it.deleted ? ' deleted' : ''}`
    for (let k = 0; k < it.content.length && shown < MAX_CHARS; k++, shown++) {
      const ch = document.createElement('span')
      const c = it.content[k]
      ch.textContent = c === '\n' ? '↵\n' : c
      ch.dataset.id = `${it.agent}:${it.seq + k}`
      ch.dataset.left = fmtId(k === 0 ? it.originLeft : [it.agent, it.seq + k - 1])
      ch.dataset.right = fmtId(it.originRight)
      if (it.deleted) ch.dataset.deleted = '1'
      run.append(ch)
    }
    frag.append(run)
  }
  seqEl.replaceChildren(frag)
  const total = items.reduce((n, it) => n + it.content.length, 0)
  const dead = items.reduce((n, it) => n + (it.deleted ? it.content.length : 0), 0)
  $('#seq-summary').textContent = `${items.length} runs · ${total - dead} visible characters · ${dead} deleted (kept as tombstones)`
}

seqEl.addEventListener('mouseover', (e) => {
  const t = e.target as HTMLElement
  if (!t.dataset.id) return
  tip.innerHTML = `<b>${t.dataset.id}</b>${t.dataset.deleted ? ' <i>deleted</i>' : ''}<br>left origin ${t.dataset.left}<br>right origin ${t.dataset.right}`
  const r = t.getBoundingClientRect()
  tip.style.left = `${r.left + window.scrollX}px`
  tip.style.top = `${r.bottom + window.scrollY + 6}px`
  tip.hidden = false
})
seqEl.addEventListener('mouseleave', () => (tip.hidden = true))

function renderTraces() {
  const list = $('#traces')
  const events = peers[inspected].traces.filter((e) => e.steps.length > 1 || !/straight in/.test(e.steps[0]))
  if (events.length === 0) {
    list.innerHTML = `<li class="empty">No conflicts yet. Press “Stage a conflict”, or take a peer offline and type in two editors at the same spot.</li>`
    return
  }
  list.innerHTML = ''
  for (const e of events.slice(0, 12)) {
    const li = document.createElement('li')
    const head = document.createElement('div')
    head.className = 'trace-head'
    head.innerHTML = `<span class="tag run-${e.op.agent}"></span>`
    head.append(`“${e.op.content}” from ${e.op.agent}, between ${fmtId(e.op.originLeft)} and ${fmtId(e.op.originRight)}, landed at ${e.pos}`)
    const ol = document.createElement('ol')
    for (const s of e.steps) {
      const step = document.createElement('li')
      step.textContent = s
      ol.append(step)
    }
    li.append(head, ol)
    list.append(li)
  }
}
renderTraces()

// ---------------------------------------------------------------- start

;(async () => {
  await sleep(250)
  await typeInto(peers[0], 0, SEED_TEXT, 12)
})()

// Expose a hook for the demo recorder and for poking around in devtools.
Object.assign(window, { crdtDemo: { peers, network, stageConflict, setOnline, typeInto, deleteFrom } })
