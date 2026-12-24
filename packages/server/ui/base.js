/**
 * Takes the credential out of the address, so that it is not shared with a link or kept in the history. `storage` says how
 * long it lasts: localStorage for this browser, sessionStorage for this tab, so that two mailboxes can be open side by side.
 */
export function credential(name, storage) {
  // A link pasted in a tab that already shows this page only changes the hash, which does not load anything
  addEventListener('hashchange', () => location.hash.includes('token=') && location.reload())
  const given = new URLSearchParams(location.hash.slice(1)).get('token')
  if (given) { storage.setItem(name, given); history.replaceState(null, '', location.pathname) }
  return storage.getItem(name) ?? ''
}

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
  done: 'M3 8.5l3.2 3L13 4.5', live: 'M8 2.5v11M2.5 8h11', wait: 'M8 4.5V8l2.5 2M8 1.8a6.2 6.2 0 100 12.4A6.2 6.2 0 008 1.8z',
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
export const time = at => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })

export const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`
export const why = reason => ({ addressed: 'named in it', asked: 'asked by name', owner: 'the agent acts for them', answer: 'it asked the question' })[reason] ?? reason.replace(/^capability:/, 'can do ').replace(/^subscribed:/, 'subscribed to ')


/** Two letters that stand for an agent or a person, the same on the map and in a story. */
export function face(identity) {
  const words = named(identity).split(/[-_ ]/)
  const letters = words.length > 1 ? words[0][0] + words[1][0] : words[0].slice(0, 2)
  return h('span', { class: `face${identity.startsWith('person:') ? ' person' : ''}`, 'aria-hidden': 'true' }, letters.toUpperCase())
}
/** People get a capital letter: their names start sentences. */
export const named = identity => (identity.startsWith('person:') ? identity[7].toUpperCase() + identity.slice(8) : identity)
