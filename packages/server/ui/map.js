import { face, h, named } from '/ui/base.js'

const NS = 'http://www.w3.org/2000/svg'
const PEOPLE_Y = 34, R = 19, MIN_GAP = 96
/** Lower when the page is narrow: there it sits above the requests instead of beside the headline. */
const shape = () => (matchMedia('(max-width: 1080px)').matches ? { height: 226, agentsY: 142, rise: 64 } : { height: 292, agentsY: 206, rise: 118 })
const HOP_MS = 480
const still = matchMedia('(prefers-reduced-motion: reduce)')

const svg = (tag, attributes) => {
  const node = document.createElementNS(NS, tag)
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value)
  return node
}

/**
 * Who works with whom. People are above, agents on one line, an arc for each pair that talked. Choosing a request lights
 * its path, and `replay` runs through it message by message.
 */
export function createMap(root, onPick) {
  const lines = svg('svg', { 'aria-hidden': 'true' })
  const ties = svg('g', { class: 'ties' }), path = svg('g', { class: 'path' }), dots = svg('g', {})
  lines.append(ties, path, dots)
  const nodes = h('div', { class: 'nodes' })
  const sheet = h('div', { class: 'sheet' }, lines, nodes)
  root.replaceChildren(sheet)

  let form = shape()
  let places = new Map(), shown = [], run = 0, last = null

  const curve = (from, to) => {
    const a = places.get(from), b = places.get(to)
    if (!a || !b) return null
    const lift = place => (place.person ? place.y + R : place.y - R)
    if (a.person || b.person) {
      const middle = (lift(a) + lift(b)) / 2
      return `M${a.x} ${lift(a)} C${a.x} ${middle} ${b.x} ${middle} ${b.x} ${lift(b)}`
    }
    const rise = Math.min(30 + Math.abs(a.x - b.x) * .3, form.rise)
    return `M${a.x} ${lift(a)} C${a.x} ${lift(a) - rise} ${b.x} ${lift(b) - rise} ${b.x} ${lift(b)}`
  }
  const tone = ({ from, to }) => (places.get(from)?.person || places.get(to)?.person ? 'person' : 'agent')
  const light = hop => { const d = curve(hop.from, hop.to); if (d) path.append(svg('path', { d, class: tone(hop) })) }

  function layout({ agents, people }) {
    form = shape()
    const width = Math.max(root.clientWidth, agents.length * MIN_GAP)
    const spread = (count, i) => (count === 1 ? width / 2 : 52 + (i * (width - 104)) / (count - 1))
    sheet.style.width = `${width}px`; sheet.style.height = `${form.height}px`
    lines.setAttribute('viewBox', `0 0 ${width} ${form.height}`); lines.setAttribute('width', width); lines.setAttribute('height', form.height)
    places = new Map([
      ...agents.map((a, i) => [a.name, { x: spread(agents.length, i), y: form.agentsY }]),
      ...people.map((p, i) => [p.person, { x: (width * (i + 1)) / (people.length + 1), y: PEOPLE_Y, person: true }]),
    ])
  }

  function draw(view, picked) {
    last = [view, picked]
    layout(view)
    const pairs = new Map()
    for (const m of view.messages) for (const d of m.deliveries) {
      const key = [m.sender, d.agent].sort().join(' ')
      pairs.set(key, (pairs.get(key) ?? 0) + 1)
    }
    ties.replaceChildren(...[...pairs].flatMap(([key, count]) => { const d = curve(...key.split(' ')); return d ? [svg('path', { d, 'stroke-width': Math.min(1 + Math.log2(count), 4) })] : [] }))
    const anyRunning = view.agents.some(a => a.connected)
    const node = (identity, note, tones) => {
      const { x, y } = places.get(identity)
      return h('button', { class: `node ${tones}${picked === identity ? ' picked' : ''}`, 'data-id': identity, style: `left:${x}px;top:${y - R}px`, 'aria-pressed': String(picked === identity), onclick: () => onPick(identity) },
        face(identity), h('span', { class: 'label' }, h('span', {}, named(identity)), note && h('small', {}, note)))
    }
    const focused = document.activeElement?.dataset?.id
    nodes.replaceChildren(
      ...view.people.map(p => node(p.person, p.waiting ? `${p.waiting} to decide` : '', `person${p.waiting ? ' due' : ''}`)),
      ...view.agents.map(a => node(a.name, a.stopped ? 'stopped' : a.running ? 'working' : anyRunning && !a.connected ? 'offline' : '', a.stopped ? 'stopped' : a.running ? 'busy' : anyRunning && !a.connected ? 'away' : '')))
    if (focused) nodes.querySelector(`[data-id="${CSS.escape(focused)}"]`)?.focus()
    show(shown)
  }

  /** Lights a path at once. `steps`: one entry per message, with its hops. */
  function show(steps) {
    shown = steps
    root.classList.toggle('following', steps.some(s => s.hops.length > 0))
    const on = new Set(steps.flatMap(s => s.hops.flatMap(hop => [hop.from, hop.to])))
    for (const n of nodes.children) n.classList.toggle('on', on.has(n.dataset.id))
    path.replaceChildren()
    for (const hop of steps.flatMap(s => s.hops)) light(hop)
  }

  const travel = (hop, turn) => new Promise(resolve => {
    const d = curve(hop.from, hop.to)
    if (!d) return resolve()
    const line = svg('path', { d }), dot = svg('circle', { r: 6, class: tone(hop) })
    const length = line.getTotalLength(), start = performance.now()
    dots.append(dot)
    const frame = now => {
      const t = Math.min((now - start) / HOP_MS, 1), eased = t < .5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2
      const { x, y } = line.getPointAtLength(length * eased)
      dot.setAttribute('cx', x); dot.setAttribute('cy', y)
      if (t < 1 && turn === run) return requestAnimationFrame(frame)
      dot.remove()
      nodes.querySelector(`[data-id="${CSS.escape(hop.to)}"] .face`)?.animate([{ transform: 'scale(1.2)' }, { transform: 'scale(1)' }], 260)
      resolve()
    }
    requestAnimationFrame(frame)
  })

  /** Runs through the steps one after the other, and tells which one is on. */
  async function replay(steps, onStep = () => {}) {
    const turn = ++run
    show(steps)
    if (still.matches) return
    path.replaceChildren()
    for (const [i, step] of steps.entries()) {
      onStep(i)
      await Promise.all(step.hops.map(hop => travel(hop, turn)))
      if (turn !== run) return
      step.hops.forEach(light)
      await new Promise(resolve => setTimeout(resolve, step.hops.length ? 120 : 260))
    }
    onStep(-1)
  }

  /** A message that has just been sent, over whatever is shown. */
  const pulse = hops => { if (!still.matches) hops.forEach(hop => void travel(hop, run)) }

  new ResizeObserver(() => last && draw(...last)).observe(root)
  return { draw, show: steps => { run++; show(steps) }, replay, pulse }
}
