/** A person's token says so in its first part. The operator's is any string. */
const isPersonal = token => { try { return JSON.parse(atob(token.split('.')[0].replaceAll('-', '+').replaceAll('_', '/'))).use === 'mailbox' } catch { return false } }

/**
 * Who looks at the board. The token comes in the address once, and is taken out of it so that it is not shared with a link
 * or kept in the history. The operator is remembered by the browser, a person by the tab: two people can be open side by side.
 */
export function viewer() {
  // A link pasted in a tab that already shows this page only changes the hash, which does not load anything
  addEventListener('hashchange', () => location.hash.startsWith('#token=') && location.reload())
  const given = location.hash.startsWith('#token=') && new URLSearchParams(location.hash.slice(1)).get('token')
  if (given) {
    if (isPersonal(given)) sessionStorage.setItem('person', given)
    else { sessionStorage.removeItem('person'); localStorage.setItem('operator', given) }
    history.replaceState(null, '', location.pathname)
  }
  const person = sessionStorage.getItem('person'), operator = localStorage.getItem('operator') ?? ''
  return person ? { token: person, api: '/v1/me', personal: true, operator } : { token: operator, api: '/operator', personal: false, operator }
}
/** Opens a page as somebody else, and goes on there with what they were about to do. Only whoever has the token of the operator can choose who they are. */
export async function become(name, operator, { page = location.hash, then } = {}) {
  const { path } = await caller(operator)('POST', `/operator/people/${name}/link`)
  sessionStorage.setItem('person', path.split('#token=')[1])
  if (then) sessionStorage.setItem('then', JSON.stringify(then))
  history.replaceState(null, '', page || '#/')
  location.reload()
}
/** What they were about to do, once. */
export function resumed() {
  const then = sessionStorage.getItem('then')
  sessionStorage.removeItem('then')
  return then && JSON.parse(then)
}
/** Back to what this browser remembers, if anything. */
export const leave = () => { sessionStorage.removeItem('person'); location.assign('/') }
/** The operator again, on this same page. */
export const stepBack = () => { sessionStorage.removeItem('person'); location.reload() }

export const caller = token => async (method, path, body) => {
  const response = await fetch(path, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body) })
  const result = await response.json()
  if (!response.ok) throw Object.assign(new Error(result.error), { status: response.status })
  return result
}

const EVERY_MS = { visible: 1000, hidden: 5000 }

/** Waits for the next look, or until the tab comes to the front. */
const pause = () => new Promise(resolve => {
  const done = () => { clearTimeout(timer); document.removeEventListener('visibilitychange', done); resolve() }
  const timer = setTimeout(done, EVERY_MS[document.visibilityState])
  document.addEventListener('visibilitychange', done)
})

/** Calls `changed` now, then each time something changed, until `active` says otherwise. */
export async function follow(token, path, changed, connected, active = () => true) {
  const call = caller(token)
  for (let seen; active(); await pause()) {
    try {
      const { version } = await call('GET', path)
      if (!active()) return
      if (version !== seen) await changed()
      seen = version
      connected(true)
    } catch { connected(false) } // the board restarts, or the network is gone
  }
}

/** What agents write is untrusted: every string goes in as text, never as HTML. */
export function h(tag, attributes = {}, ...children) {
  const node = document.createElement(tag)
  for (const [name, value] of Object.entries(attributes)) {
    if (name.startsWith('on')) node.addEventListener(name.slice(2), value)
    else if (value === true) node.setAttribute(name, '')
    else if (value !== false && value != null) node.setAttribute(name, value)
  }
  node.append(...children.flat(Infinity).filter(c => c != null && c !== false))
  return node
}
const PATHS = {
  done: 'M3 8.5l3.2 3L13 4.5', live: 'M5 3.2l7 4.8-7 4.8z', wait: 'M8 4.5V8l2.5 2M8 1.8a6.2 6.2 0 100 12.4A6.2 6.2 0 008 1.8z',
  hold: 'M5.5 3.5v9M10.5 3.5v9', bad: 'M4 4l8 8M12 4l-8 8',
}
export function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 16 16'); svg.setAttribute('aria-hidden', 'true')
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
  for (const [k, v] of Object.entries({ d: PATHS[name], fill: 'none', stroke: 'currentColor', 'stroke-width': 1.8, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' })) path.setAttribute(k, v)
  svg.append(path)
  return svg
}
export const state = (tone, glyph, text) => h('span', { class: `state ${tone}` }, icon(glyph), text)
export function time(at) {
  const date = new Date(at), clock = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  return date.toDateString() === new Date().toDateString() ? `Today, ${clock}` : `${date.toLocaleDateString([], { day: 'numeric', month: 'short' })}, ${clock}`
}

export const plural = (n, word) => `${n.toLocaleString('en')} ${word}${n === 1 ? '' : 's'}`
/** A person is their initials. An agent is a pattern made from its name: the same one everywhere, easy to tell from its neighbours. */
export function face(identity) {
  if (identity.startsWith('person:')) return h('span', { class: 'face person', 'aria-hidden': 'true' }, named(identity).slice(0, 2).toUpperCase())
  let hash = 2166136261
  for (const c of identity) hash = Math.imul(hash ^ c.charCodeAt(0), 16777619) >>> 0
  const NS = 'http://www.w3.org/2000/svg', svg = document.createElementNS(NS, 'svg')
  svg.setAttribute('viewBox', '-1 -1 7 7'); svg.setAttribute('shape-rendering', 'crispEdges'); svg.style.color = `var(--f${(hash >>> 9) % 10})`
  // Five columns, the last two mirror the first two
  for (let i = 0, bits = Math.imul(hash, 2654435761) >>> 0; i < 15; i++, bits = (bits >>> 1) | ((bits & 1) << 31)) {
    if (!(bits & 1)) continue
    const column = Math.floor(i / 5), row = i % 5
    for (const x of new Set([column, 4 - column])) {
      const cell = document.createElementNS(NS, 'rect')
      for (const [k, v] of Object.entries({ x, y: row, width: 1, height: 1, fill: 'currentColor' })) cell.setAttribute(k, v)
      svg.append(cell)
    }
  }
  return h('span', { class: 'face', 'aria-hidden': 'true' }, svg)
}
/** Agents address people as person:mia, and repeat it in their sentences. Readers get the name. */
export const prose = text => text.replace(/@?\bperson:([a-z][a-z0-9_-]*)/gi, (_, name) => named(`person:${name.toLowerCase()}`))
/** People get a capital letter: their names start sentences. */
export const named = identity => (identity.startsWith('person:') ? identity[7].toUpperCase() + identity.slice(8) : identity)
