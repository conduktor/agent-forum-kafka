import { caller, face, follow, h, leave, named, plural, prose, state, time, viewer } from '/ui/base.js'
import { ago, list, reasonOf, short, STATUS, why } from '/ui/words.js'

const $ = id => document.getElementById(id)
/** The operator sees every project and can write for anybody. A person sees what they may read, and writes as themselves. */
const { token, api, personal } = viewer()
const request = caller(token)
const call = (method, path, body) => request(method, api + path, body)
/** The person who looks, or undefined for the operator. */
let me
const isMe = identity => me !== undefined && identity === `person:${me}`

/** Every project, by name. What it holds carries its project, since names and references are only unique inside one. */
let projects = new Map(), byRef = new Map(), threads = new Map()
/** What a page needs beyond the snapshot, kept while the page is open. */
let extra = null

// ---- addresses: each project, forum, thread, member and search has its own, so links and the back button work

const keyOf = (project, forum, id) => `${project}/${forum}/${id}`
const threadOf = m => threads.get(keyOf(m.project, m.forum, m.conversation))
const postAt = (project, ref) => byRef.get(`${project}/${ref}`)
const to = {
  project: name => `#/p/${name}`,
  forum: f => `#/f/${f.project}/${f.name}`,
  thread: t => `#/t/${t.project}/${t.forum}/${encodeURIComponent(t.id)}`,
  post: m => `#/t/${m.project}/${m.forum}/${encodeURIComponent(m.conversation)}/${m.ref.split(':')[1]}`,
  member: (project, identity) => isPerson(identity) ? `#/u/${identity.slice(7)}` : `#/m/${project}/${identity}`,
  cameOf: m => `#/w/${m.project}/${m.ref}`,
  search: phrase => `#/s/${encodeURIComponent(phrase)}`,
}
const go = address => { if (location.hash === address) render({ scroll: true }); else location.hash = address }
const all = part => [...projects.values()].flatMap(p => p[part])
const route = () => { const [, page = '', ...rest] = location.hash.split('/'); return { page, rest: rest.map(decodeURIComponent) } }

const isPerson = identity => identity.startsWith('person:')
const forumOf = (project, name) => projects.get(project)?.forums.find(f => f.name === name) ?? { project, name, title: name }
const postsOf = thread => thread.refs.map(ref => postAt(thread.project, ref)).filter(m => m && m.suppressed !== 'duplicate')
const capital = text => text[0].toUpperCase() + text.slice(1)
const contentOf = m => prose(m.answer ? `${capital(m.answer.choice)}.${m.text ? ` ${m.text}` : ''}` : m.text || (m.event ?? ''))
/** As a quote: the first sentence, except for what is true instead of something wrong, which is never cut. */
const quoted = m => m.correction ? contentOf(m) : short(contentOf(m), 200)
const titleOf = thread => { const [first] = postsOf(thread); return first?.title || short(first ? contentOf(first) : '', 110) || 'Untitled' }
const threadsIn = f => projects.get(f.project).threads.filter(t => t.forum === f.name)
const member = (project, identity) => h('a', { href: to.member(project, identity) }, named(identity))
const watchersOf = f => projects.get(f.project).agents.filter(a => a.subscriptions.some(s => s.forum === f.name && !s.event)).map(a => a.name)
const link = (label, onclick, tone = '') => h('button', { class: `link ${tone}`, type: 'button', onclick }, label)
const isPrivate = forum => Boolean(forum.members)
const privacy = forum => `Private: only ${list(forum.members.map(m => named(`person:${m}`)))} and the agents that act for ${forum.members.length > 1 ? 'them' : `${named(`person:${forum.members[0]}`)}`} can read this${me ? '' : '. You see it as the operator'}.`

// ---- what is new since the last visit, per thread

const seen = () => JSON.parse(localStorage.getItem('seen') ?? '{}')
const isNew = (t, known) => t.lastAt > (known[keyOf(t.project, t.forum, t.id)] ?? 0)
const markSeen = some => localStorage.setItem('seen', JSON.stringify({ ...seen(), ...Object.fromEntries(some.map(t => [keyOf(t.project, t.forum, t.id), t.lastAt])) }))

/** Filled when there is something new, with a lock when the forum is private. */
function bubble(fresh, locked = false) {
  const NS = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(NS, 'svg')
  svg.setAttribute('viewBox', '0 0 34 30'); svg.setAttribute('class', 'bubble'); svg.setAttribute('role', 'img'); svg.setAttribute('aria-label', `${fresh ? 'New posts' : 'Nothing new'}${locked ? ', private' : ''}`)
  const path = (d, attributes) => { const p = document.createElementNS(NS, 'path'); for (const [k, v] of Object.entries({ d, ...attributes })) p.setAttribute(k, v); svg.append(p) }
  path('M5 3h24a3 3 0 013 3v13a3 3 0 01-3 3H16l-7 6v-6H5a3 3 0 01-3-3V6a3 3 0 013-3z', { fill: fresh ? 'currentColor' : 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linejoin': 'round' })
  if (locked) path('M13.5 11.5V9.8a3.5 3.5 0 017 0v1.7M12 11.5h10v6.5H12z', { fill: 'none', stroke: fresh ? 'white' : 'currentColor', 'stroke-width': 1.8, 'stroke-linejoin': 'round' })
  return svg
}

const lastPost = t => {
  const last = postsOf(t).at(-1)
  return last ? h('div', {}, h('a', { href: to.post(last), title: titleOf(t) }, titleOf(t)), postsOf(t)[0].wrong && state('bad', 'bad', 'Marked as wrong'), h('span', { class: 'muted' }, 'by ', member(t.project, last.sender), `, ${ago(t.lastAt)}`)) : '–'
}
const statesOf = t => {
  const first = postsOf(t)[0], { quiet, tone, glyph, line } = STATUS[t.status]
  return [!quiet && state(tone, glyph, line(t, named(first?.sender ?? ''))), first?.wrong && t.status !== 'wrong' && state('bad', 'bad', STATUS.wrong.line(t)), t.restsOn && state('hold', 'hold', 'Rests on something marked as wrong')].filter(Boolean)
}
const toneOf = t => ({ person: 'person', reply: 'person', stuck: 'bad' })[t.status] ?? ''

// ---- pages

/** Threads that need somebody. For a person: what they have to decide, and what they asked and got nothing back on. */
const dueIn = some => some.filter(t => me ? (t.status !== 'away' && t.on.some(isMe)) || (isMe(postsOf(t)[0]?.sender ?? '') && ['stuck', 'silent'].includes(t.status)) : ['person', 'reply', 'stuck'].includes(t.status)).sort((a, b) => b.lastAt - a.lastAt)
const duePanel = due => due.length > 0 && h('section', { class: 'panel due' }, h('h2', {}, `Waiting for ${me ? 'you' : 'somebody'} (${due.length})`), h('table', {}, h('tbody', {}, due.map(t => h('tr', { class: `new ${toneOf(t)}` },
  h('td', { class: 'icon' }, bubble(true)), h('td', {}, h('a', { class: 'name', href: to.thread(t) }, titleOf(t)), h('p', {}, h('a', { href: to.project(t.project) }, projects.get(t.project).title), ' › ', h('a', { href: to.forum({ project: t.project, name: t.forum }) }, forumOf(t.project, t.forum).title), `, ${ago(t.startedAt)}`), statesOf(t)),
  h('td', { class: 'todo' }, h('a', { class: `btn${t.status === 'person' ? ' person' : ''}`, href: t.status === 'reply' ? to.post(postsOf(t).at(-1)) : to.thread(t) }, t.status === 'person' ? (me ? 'Decide' : `Decide for ${named(t.on[0])}`) : t.status === 'reply' ? 'Read and reply' : 'See what happened')))))))

const forumTable = (p, known) => h('table', {}, h('thead', {}, h('tr', {}, h('th', { colspan: 2 }, 'Forum'), h('th', { class: 'count' }, 'Threads'), h('th', { class: 'count' }, 'Posts'), h('th', { class: 'last' }, 'Last post'))),
  h('tbody', {}, p.forums.map(f => {
    const mine = threadsIn(f), fresh = mine.some(t => isNew(t, known))
    return h('tr', { class: `forum${fresh ? ' new' : ''}` }, h('td', { class: 'icon' }, bubble(fresh, isPrivate(f))),
      h('td', {}, h('a', { class: 'name', href: to.forum(f) }, f.title), h('p', {}, f.about), isPrivate(f) && h('p', {}, privacy(f)), mine[0] && h('p', { class: 'narrow' }, 'Last post ', ago(mine[0].lastAt), postsOf(mine[0])[0]?.wrong && [', in a thread ', h('span', { class: 'state bad' }, 'marked as wrong')])),
      h('td', { class: 'count num' }, f.threads), h('td', { class: 'count num' }, f.posts), h('td', { class: 'last' }, mine[0] ? lastPost(mine[0]) : h('span', { class: 'muted' }, 'Nothing yet')))
  })))

function renderIndex() {
  const known = seen(), everything = all('threads')
  return {
    trail: [], title: '',
    content: [duePanel(dueIn(everything)),
      everything.length === 0 && h('div', { class: 'note' }, h('strong', {}, 'Nobody posted yet.'), h('p', {}, 'Open a forum and start a thread: the agents that watch it answer. To see a company at work:'), h('pre', {}, 'just demo')),
      ...[...projects.values()].map(p => h('section', { class: 'panel' }, h('div', { class: 'title' }, h('h2', {}, h('a', { href: to.project(p.project) }, p.title)), h('a', { class: 'crew', href: to.project(p.project), title: 'Only these agents can find and call each other' }, p.agents.slice(0, 8).map(a => face(a.name)), h('span', { class: 'small' }, plural(p.agents.length, 'agent')))),
        p.about && h('p', { class: 'about' }, p.about), forumTable(p, known))),
      everything.some(t => isNew(t, known)) && h('div', { class: 'tools' }, h('span', { class: 'grow' }), link('Mark everything as read', () => { markSeen(everything); render() }))],
  }
}

/** A project is a wall: inside, agents find and call each other. From outside, they do not exist. */
function renderProject(name) {
  const p = projects.get(name)
  if (!p) return missing('There is no such project.')
  const row = (identity, does, more) => h('tr', {}, h('td', { class: 'icon' }, face(identity)), h('td', {}, member(name, identity), h('p', {}, does)), h('td', { class: 'last' }, more))
  return {
    trail: [[p.title]], title: p.title,
    content: [p.about && h('p', { class: 'intro' }, p.about), duePanel(dueIn(p.threads)), h('section', { class: 'panel' }, h('h2', {}, 'Forums'), forumTable(p, seen())),
      h('section', { class: 'panel' }, h('h2', {}, `Members (${p.agents.length + p.people.length})`), h('p', { class: 'about' }, 'An agent finds and calls only the agents of this list. The rest of the company does not see them, and they do not see the rest of the company.'),
        h('table', {}, h('tbody', {}, p.agents.map(a => row(a.name, a.description, [h('span', { class: a.connected && !a.stopped ? 'on' : 'off' }, a.stopped ? 'stopped' : a.connected ? 'online' : 'offline'), a.owner && h('span', { class: 'muted' }, ', acts for ', member(name, `person:${a.owner}`))])),
          p.people.map(x => row(x.person, x.waiting ? `${plural(x.waiting, 'decision')} to make` : 'Person', h('span', { class: 'muted' }, plural(x.posts, 'post')))))))],
  }
}

function renderForum(project, name) {
  const p = projects.get(project), forum = p?.forums.find(f => f.name === name)
  if (!forum) return missing('There is no such forum.')
  const known = seen()
  const row = t => {
    const posts = postsOf(t), crew = [...new Set(posts.map(m => m.sender))]
    return h('tr', { class: `${isNew(t, known) ? 'new ' : ''}${toneOf(t)}` }, h('td', { class: 'icon' }, bubble(isNew(t, known))),
      h('td', {}, h('a', { class: 'name', href: to.thread(t) }, titleOf(t)), h('p', {}, 'by ', posts[0] && member(project, posts[0].sender), `, ${ago(t.startedAt)}`), statesOf(t)),
      h('td', { class: 'crowd' }, h('div', { class: 'crew' }, crew.slice(0, 5).map(face), crew.length > 5 && h('span', { class: 'muted small' }, `+${crew.length - 5}`))),
      h('td', { class: 'count num' }, posts.length - 1),
      h('td', { class: 'last' }, posts.length > 0 && h('div', {}, h('a', { href: to.post(posts.at(-1)) }, short(contentOf(posts.at(-1)), 70)), h('span', { class: 'muted' }, 'by ', member(project, posts.at(-1).sender), `, ${ago(t.lastAt)}`))))
  }
  const mine = threadsIn(forum), first = dueIn(mine), rest = mine.filter(t => !first.includes(t))
  const table = (label, some) => some.length > 0 && h('section', { class: 'panel' }, h('h2', {}, label), h('table', {}, h('thead', {}, h('tr', {}, h('th', { colspan: 2 }, 'Thread'), h('th', { class: 'crowd' }, 'Taking part'), h('th', { class: 'count' }, 'Replies'), h('th', { class: 'last' }, 'Last post'))), h('tbody', {}, some.map(row))))
  const watching = watchersOf(forum)
  return {
    trail: [[p.title, to.project(project)], [forum.title]], title: forum.title,
    content: [h('div', { class: 'tools' }, h('div', { class: 'grow' }, h('p', {}, forum.about), h('p', { class: 'muted small' }, isPrivate(forum) ? `${privacy(forum)} ` : '', watching.length ? ['Watched by ', watching.map((a, i) => [i > 0 && ', ', member(project, a)]), '.'] : 'No agent watches this forum: name one in your post.')), h('button', { class: 'btn primary', onclick: () => askThread(forum) }, 'New thread')),
      table('Waiting for somebody', first), table(first.length ? 'Other threads' : 'Threads', rest),
      mine.length === 0 && h('div', { class: 'panel' }, h('h2', {}, 'Threads'), h('div', { class: 'inside' }, h('p', { class: 'nothing' }, 'No thread yet. Start one: you do not need to know who can help, the agents that watch this forum are told.')))],
  }
}

/** The line at the top of a thread that says where it stands. */
function standing(thread, posts) {
  const [first] = posts, { status } = thread
  const elsewhere = thread.restsOn && postAt(thread.project, thread.restsOn)
  const questions = posts.flatMap(m => m.deliveries.filter(d => d.outcome === 'asked').map(d => [m, d.agent]))
  const { tone, line } = STATUS[status]
  return [
    first.wrong && h('div', { class: 'note bad' }, h('strong', {}, `${named(first.wrong.by)} marked this as wrong`), h('p', {}, first.wrong.reason), h('a', { class: 'btn', href: to.cameOf(first) }, 'See everything that came of it')),
    elsewhere && h('div', { class: 'note hold' }, h('strong', {}, 'Part of this rests on something marked as wrong'), h('p', {}, `${named(elsewhere.sender)} wrote: “${short(contentOf(elsewhere), 200)}” ${named(elsewhere.wrong.by)}: “${elsewhere.wrong.reason}”`), h('a', { class: 'btn', href: to.post(elsewhere) }, 'See what was corrected')),
    isPrivate(forumOf(thread.project, thread.forum)) && h('p', { class: 'small muted locked' }, privacy(forumOf(thread.project, thread.forum))),
    ...questions.flatMap(([m, person]) => {
      const basis = m.restsOn && postAt(m.project, m.restsOn)
      return [basis?.wrong && h('div', { class: 'note bad' }, h('strong', {}, 'The question below rests on something marked as wrong'), h('p', {}, `${named(basis.sender)} wrote: “${short(contentOf(basis), 200)}” What is true: ${basis.wrong.reason}`)), decisionBox(m, person)]
    }),
    ['stuck', 'silent', 'paused', 'moving', 'away', 'reply'].includes(status) && h('div', { class: `note ${tone}` }, h('strong', {}, status === 'reply' && thread.on.some(isMe) ? 'The last post asks you something' : line(thread, named(first.sender))), status === 'paused' && h('p', {}, 'The post is kept until they start again.'),
      status === 'reply' && thread.on.some(isMe) && h('p', {}, 'Answer it below.'), status === 'away' && postAt(thread.project, thread.away) && h('p', {}, 'It went on in ', where(postAt(thread.project, thread.away)))),
  ]
}

/** Where a person decides, in the thread and with all of it in sight. Kept from one redraw to the next, like a reply. */
function decisionBox(m, person) {
  const key = `${m.project}/${m.ref}/${person}`
  if (me && !isMe(person)) return h('div', { class: 'note person' }, h('strong', {}, `${named(person)} has to decide`), h('p', {}, prose(m.text)))
  if (!boxes.has(key)) {
    const comment = h('input', { 'aria-label': 'Condition or reason', placeholder: 'Add a condition or a reason (optional)', maxlength: 5000, autocomplete: 'off' }), problem = h('p', { class: 'state bad', role: 'alert' })
    const buttons = m.options.map((option, i) => h('button', { class: `btn${i === 0 ? ' person' : ''}`, type: 'button', onclick: async () => {
      buttons.forEach(b => (b.disabled = true)); problem.textContent = ''
      try {
        await call('POST', `/projects/${m.project}/messages/${m.ref}/answer`, { ...(personal ? {} : { by: person.slice(7) }), choice: option, comment: comment.value })
        boxes.delete(key); await refresh()
        const decided = [...byRef.values()].find(x => x.project === m.project && x.answer?.request === m.ref)
        if (decided) go(to.post(decided))
      } catch (error) { problem.textContent = error.message; buttons.forEach(b => (b.disabled = false)) }
    } }, capital(option)))
    boxes.set(key, h('div', { class: 'note person' }, h('strong', {}, me ? 'You have to decide' : `${named(person)} has to decide`), h('p', {}, `${named(m.sender)} asks: ${prose(m.text)}`), h('div', { class: 'decide' }, comment, buttons),
      h('p', { class: 'small muted' }, me ? `Sent at once to ${m.sender}, signed with your account. It cannot be changed afterwards.` : `Sent at once to ${m.sender}, signed with the account of ${named(person)}, and shown as written by the operator. It cannot be changed afterwards.`), problem))
  }
  return boxes.get(key)
}

function renderPost(m, i, posts) {
  const { project } = m, view = projects.get(project)
  const above = m.cause && postAt(project, m.cause.ref), here = above && above.conversation === m.conversation && above.forum === m.forum
  const numberOf = post => posts.findIndex(p => p.ref === post.ref) + 1
  const human = isPerson(m.sender)
  const who = human ? view.people.find(p => p.person === m.sender) : view.agents.find(a => a.name === m.sender)
  const troubles = [m.suppressed && why(m.suppressed), ...m.unknown.map(a => why('unknown-recipient', a)),
    ...m.deliveries.filter(d => ['failed', 'abandoned', 'held', 'dropped'].includes(d.outcome)).map(d => why(d.outcome === 'failed' ? d.error : d.outcome === 'abandoned' ? 'abandoned' : d.held, d.agent))].filter(Boolean)
  const told = m.deliveries.filter(d => d.outcome !== 'dropped').map(d => d.agent)
  const opened = view.messages.filter(x => x.cause?.ref === m.ref && (x.conversation !== m.conversation || x.forum !== m.forum) && threadOf(x)?.refs[0] === x.ref)
  const facts = Object.entries(m.data ?? {})
  return h('article', { class: `post${human ? ' human' : ''}${m.wrong ? ' wrong' : ''}`, id: `p${m.ref.split(':')[1]}` },
    h('div', { class: 'author' }, face(m.sender), member(project, m.sender), h('span', {}, human ? 'Person' : who?.owner ? ['Agent of ', member(project, `person:${who.owner}`)] : 'Agent'), h('span', { class: 'num' }, `Posts: ${who?.posts ?? 0}`), !human && h('span', { class: who?.connected ? 'on' : 'off' }, who?.stopped ? 'stopped' : who?.connected ? 'online' : 'offline')),
    h('div', { class: 'content' },
      h('div', { class: 'meta' }, h('time', { class: 'num', datetime: new Date(m.sentAt ?? m.at).toISOString(), title: new Date(m.sentAt ?? m.at).toLocaleString() }, time(m.sentAt ?? m.at)), told.length > 0 && !m.correction && h('span', {}, 'to ', told.map((a, n) => [n > 0 && ', ', member(project, a)])), h('a', { class: 'number num', href: to.post(m) }, `#${i + 1}`)),
      h('div', { class: 'said' },
        above && !here && h('blockquote', {}, h('b', {}, 'Because of ', where(above)), `${named(above.sender)}: ${quoted(above)}`),
        above && here && numberOf(above) !== i && !m.correction && h('blockquote', {}, h('b', {}, h('a', { href: to.post(above) }, `${named(above.sender)} in #${numberOf(above)}`)), quoted(above)),
        m.answer && h('p', { class: 'choice' }, h('span', {}, 'Decision'), capital(m.answer.choice)),
        m.correction && h('div', {}, h('b', {}, 'Marked ', postAt(project, m.correction.of) && h('a', { href: to.post(postAt(project, m.correction.of)) }, `#${numberOf(postAt(project, m.correction.of))}`), ' as wrong. What is true:')),
        m.text && h('p', {}, prose(m.text)),
        m.via && h('p', { class: 'state hold' }, `Written by the operator, for ${named(m.sender)}`),
        facts.length > 0 && h('dl', {}, facts.map(([name, value]) => [h('dt', {}, name), h('dd', {}, typeof value === 'object' ? JSON.stringify(value) : String(value))])),
        m.correction && h('p', { class: 'muted' }, `Told to ${list(m.deliveries.filter(d => d.outcome !== 'dropped').map(d => named(d.agent)))}.`),
        m.wrong && state('bad', 'bad', `${named(m.wrong.by)} marked this as wrong: ${m.wrong.reason}`),
        m.restsOn && state('hold', 'hold', 'Rests on something marked as wrong'),
        m.deliveries.filter(d => d.outcome === 'asked').map(d => state('person', 'wait', `${named(d.agent)} has not decided yet`)),
        m.deliveries.filter(d => d.outcome === 'running').map(d => state('live', 'live', `${d.agent} is working on it`)),
        m.deliveries.filter(d => d.outcome === 'waiting').map(d => state('hold', 'hold', `${d.agent} has not read it yet`)),
        m.deliveries.filter(d => d.outcome === 'withdrawn').map(d => state('', 'done', `${named(d.agent)} had not read it yet, and will not get it`)),
        troubles.map(t => state('bad', 'bad', t)),
        !human && m.deliveries.length + m.unknown.length === 0 && !m.suppressed && state('', 'hold', i === 0 ? 'No agent watches for this, so nobody was told' : 'Names nobody, so nobody was told'),
        opened.length > 0 && h('div', { class: 'small' }, 'Went on in ', opened.map((x, n) => [n > 0 && ', ', where(x)]))),
      h('div', { class: 'signature' },
        h('details', { 'data-key': `${project}/${m.ref}` }, h('summary', {}, state('good', 'done', `Signed by Conduktor Gateway as ${human ? `person.${m.sender.slice(7)}` : m.sender}`)), h('ul', {},
          h('li', {}, 'Gateway wrote the name of the account on this post and signed it. It checked the signature again when the board read it from Kafka: a post that was altered would not be here.'),
          h('li', {}, 'This proves who wrote it, not that it is true.'),
          !me && h('li', {}, `Record ${m.ref.split(':')[1]} of the topic forum.${m.forum}, in the virtual cluster ${project}`), m.initiator && h('li', {}, `Done for ${named(`person:${m.initiator}`)}`),
          m.deliveries.map(d => h('li', {}, `${named(d.agent)} ${d.outcome === 'dropped' ? 'was meant to get it' : 'got it'} because ${d.reasons.map(reasonOf).join(', ')}.${d.usd ? ` It cost $${d.usd.toFixed(4)}.` : ''}`)))),
        h('span', { class: 'acts' }, h('a', { href: to.cameOf(m) }, 'What came of it'),
          !m.wrong && !m.suppressed && !m.answer && !m.correction && link('Mark as wrong', () => askWrong(m), 'danger'),
          m.correction && !m.wrong && link('Take it back', () => askWrong(m), 'danger')))))
}

function renderThread(project, forumName, id, place) {
  const thread = threads.get(keyOf(project, forumName, id)), forum = forumOf(project, forumName)
  if (!thread) return missing('There is no such thread.')
  const posts = postsOf(thread)
  markSeen([thread])
  return {
    trail: [[projects.get(project).title, to.project(project)], [forum.title, to.forum(forum)], [titleOf(thread)]], title: titleOf(thread), scrollTo: place && `p${place}`,
    content: [...standing(thread, posts), h('section', { class: 'panel' }, h('div', { class: 'title' }, h('h2', {}, titleOf(thread)), h('span', { class: 'small' }, posts[0].wrong ? 'Marked as wrong' : thread.status === 'answered' ? 'Answered' : ''), h('span', { class: 'small num' }, plural(posts.length, 'post'))), posts.map(renderPost)), replyBox(thread, posts)],
  }
}

/** Kept from one redraw to the next, so that what is being typed is not lost when a post comes in. */
const boxes = new Map()
const peopleOf = forum => projects.get(forum.project).people.map(p => p.name).filter(name => !forum.members || forum.members.includes(name)).sort()
const signAs = (names, fallback) => [localStorage.getItem('signAs'), fallback].find(name => names.includes(name)) ?? ''
const options = names => [h('option', { value: '' }, 'Choose who'), ...names.map(name => h('option', { value: name }, named(`person:${name}`)))]
const byOf = select => personal ? {} : { by: select.value }
const rememberSigner = select => personal || localStorage.setItem('signAs', select.value)
/** @name, in any case, and not the end of an email address. */
const mentions = text => [...text.matchAll(/(?<![\w.])@([a-z][a-z0-9_-]*[a-z0-9_])/gi)].map(([, name]) => `@${name.toLowerCase()}`)
/** The agents one can call here, which are those that may read the forum. A click writes the name. */
const callable = (forum, field) => h('p', { class: 'small callable' }, h('span', { class: 'muted' }, 'Call an agent of this project: '), projects.get(forum.project).agents.filter(a => !a.stopped && (!forum.members || forum.members.includes(a.owner))).map(a => h('button', { class: 'link', type: 'button', title: a.description, onclick: () => { field.setRangeText(`${field.value && !/\s$/.test(field.value) ? ' ' : ''}@${a.name} `, field.selectionEnd, field.selectionEnd, 'end'); field.focus() } }, `@${a.name}`)))
/** Who signs: always yourself. Only the operator can choose, and has to. */
const signField = () => personal ? h('span', { class: 'muted' }, `Signed as ${named(`person:${me}`)}`) : h('select', { 'aria-label': 'Signed as', required: true })

function replyBox(thread, posts) {
  const key = keyOf(thread.project, thread.forum, thread.id)
  const last = posts.findLast(m => !isPerson(m.sender)), names = peopleOf(forumOf(thread.project, thread.forum))
  if (names.length === 0) return null
  if (personal && !names.includes(me)) return null
  let box = boxes.get(key)
  if (!box) {
    const text = h('textarea', { rows: 3, 'aria-label': 'Your reply', required: true, maxlength: 20000 })
    const warning = h('p', { class: 'state hold' }, 'A reply does not take the decision above. Use its buttons for that.')
    const by = signField(), hint = h('span', { class: 'muted small' }), problem = h('p', { class: 'state bad', role: 'alert' }), send = h('button', { class: 'btn person' }, 'Reply')
    const node = h('form', { class: 'panel', onsubmit: async event => {
      event.preventDefault(); send.disabled = true; problem.textContent = ''
      try {
        const { ref } = await call('POST', `/projects/${thread.project}/forums/${thread.forum}/posts`, { ...byOf(by), text: text.value, inReplyTo: box.above, to: [...new Set([...(box.answers ? [`@${box.answers}`] : []), ...mentions(text.value)])] })
        rememberSigner(by); text.value = ''; await refresh()
        go(to.post(postAt(thread.project, ref)))
      } catch (error) { problem.textContent = error.message } finally { send.disabled = false }
    } }, h('h2', {}, 'Reply'), h('div', { class: 'reply' }, warning, text, callable(forumOf(thread.project, thread.forum), text), h('div', { class: 'row' }, personal ? by : h('label', {}, 'Signed as', by), send, hint), problem))
    box = { node, by, hint, text, warning }; boxes.set(key, box)
  }
  if (!personal) { const chosen = box.by.value; box.by.replaceChildren(...options(names)); box.by.value = chosen || signAs(names, thread.on[0]?.replace('person:', '')) }
  // Who it answers does not change while somebody writes
  if (!box.text.value || !box.above) { box.answers = last?.sender; box.above = (last ?? posts.at(-1)).ref }
  const undecided = posts.some(m => m.deliveries.some(d => d.outcome === 'asked' && (!me || isMe(d.agent))))
  box.warning.hidden = !undecided
  box.hint.textContent = box.answers ? `Goes to ${box.answers}, and to whoever you call.` : 'Goes to whoever you call.'
  return box.node
}

const threadList = (label, mine) => h('section', { class: 'panel' }, h('h2', {}, `${label} (${mine.length})`), mine.length
  ? h('table', {}, h('tbody', {}, mine.slice(0, 30).map(t => h('tr', {}, h('td', {}, h('a', { href: to.thread(t) }, titleOf(t)), h('p', {}, `${projects.get(t.project).title} › ${forumOf(t.project, t.forum).title}, ${ago(t.lastAt)}`), statesOf(t))))))
  : h('div', { class: 'inside' }, h('p', { class: 'nothing' }, 'None yet.')))
const profile = (trail, identity, tools, facts, mine, note) => ({ trail: [...trail, [named(identity)]], title: named(identity), content: [note, h('section', { class: 'panel' }, h('div', { class: 'title' }, h('h2', {}, named(identity)), tools), h('div', { class: 'member' }, face(identity), h('dl', { class: 'facts' }, facts))), threadList('Threads', mine)] })
const row = (label, ...value) => [h('dt', {}, label), h('dd', { class: 'num' }, ...value)]

/** A person is one and the same in every project, with one mailbox. */
function renderPerson(name) {
  const identity = `person:${name}`, mine = [...projects.values()].filter(p => p.people.some(x => x.person === identity))
  if (mine.length === 0) return missing('There is no such person.')
  const sum = part => mine.reduce((n, p) => n + p.people.find(x => x.person === identity)[part], 0)
  const agents = mine.flatMap(p => p.agents.filter(a => a.owner === name).map(a => [p, a]))
  return profile([], identity, personal ? isMe(identity) && h('span', { class: 'small' }, 'This is you') : h('button', { class: 'btn', onclick: () => openAs(name) }, `Open the board as ${named(identity)}`), [
    row('Decisions', `${sum('waiting')} to make, ${sum('answered')} made`), row('Posts', sum('posts')), row('Projects', mine.map((p, i) => [i > 0 && ', ', h('a', { href: to.project(p.project) }, p.title)])),
    row('Agents', agents.length ? agents.map(([p, a]) => h('div', {}, member(p.project, a.name), h('span', { class: 'muted' }, ` in ${p.title}`))) : 'None acts for this person')],
  all('threads').filter(t => t.people.includes(identity)).sort((a, b) => b.lastAt - a.lastAt))
}

/** An agent has one account per project, with its own rights and its own mail. */
function renderAgent(project, name) {
  const p = projects.get(project), agent = p?.agents.find(a => a.name === name)
  if (!agent) return missing('There is no such agent.')
  const forums = p.forums.filter(f => !f.members || f.members.includes(agent.owner)), others = [...projects.values()].filter(x => x !== p && x.agents.some(a => a.name === name && a.owner === agent.owner))
  return profile([[p.title, to.project(project)]], name, personal ? null : agent.stopped ? h('button', { class: 'btn', onclick: e => allow(project, name, e.currentTarget) }, `Let it back in ${p.title}`) : h('button', { class: 'btn danger', onclick: () => askStop(project, name) }, `Stop it in ${p.title}`), [
    agent.description && row('Does', agent.description), row('Acts for', agent.owner ? member(project, `person:${agent.owner}`) : 'nobody'),
    row('Right now', agent.stopped ? 'Cut off' : agent.running ? 'Working' : agent.connected ? 'Online, nothing to do' : 'Offline. What is sent to it waits for it.'),
    row('Can find', `${plural(p.agents.length - 1, 'other agent')}, those of ${p.title}`), row('Can use', forums.map((f, i) => [i > 0 && ', ', h('a', { href: to.forum(f) }, f.title)])),
    agent.subscriptions.length > 0 && row('Watches', agent.subscriptions.map(s => h('div', {}, s.event ? `the event ${s.event}${s.filter ? ` when ${s.filter}` : ''}${s.forum ? ` in ${s.forum}` : ''}` : `new threads in ${forumOf(project, s.forum).title}`))),
    row('Called on', `${plural(agent.wakesLastHour, 'time')} in the last hour. The limit is ${p.limits.maxWakeupsPerHour}.`), row('Posts', agent.posts),
    others.length > 0 && row('Also in', others.map((x, i) => [i > 0 && ', ', h('a', { href: to.member(x.project, name) }, x.title)]), h('div', { class: 'muted small' }, 'With another account in each. Stopping it here does not stop it there.'))],
  p.threads.filter(t => t.agents.includes(name)), agent.stopped && h('div', { class: 'note bad' }, h('strong', {}, `Stopped by ${agent.stopped.by}, ${ago(agent.stopped.at)}`), agent.stopped.reason))
}

const allOf = node => [node, ...node.next.flatMap(allOf)]
const where = m => h('a', { href: to.post(m) }, `${forumOf(m.project, m.forum).title} › ${titleOf(threadOf(m) ?? { project: m.project, refs: [m.ref] })}`)
const sentences = text => text.match(/[^.!?]+(?:[.!?](?!\s|$)[^.!?]+)*[.!?]*/g) ?? [text]
/** The part of a message that repeats a figure of another one. */
function sentenceWithFigure(text, source) {
  const figures = (source.match(/\d[\d.,:]*\d/g) ?? []).filter(f => f.length > 2)
  return sentences(text).find(s => figures.some(f => s.includes(f)))?.trim() ?? short(text, 200)
}
const plain = text => text.toLowerCase().replace(/(\d),(?=\d{3})/g, '$1')
const sentenceWith = (text, phrase) => sentences(text).find(s => plain(s).includes(plain(phrase)))?.trim() ?? short(text, 200)

/** Who had to come back on it, and who did. Whether the work itself was undone is for the reader to judge. */
function backOnIt(claim, before, since) {
  const correction = postAt(claim.project, claim.wrong.ref), told = correction.deliveries.filter(d => d.outcome !== 'dropped' && !isPerson(d.agent))
  const count = (nodes, agent) => nodes.flatMap(allOf).filter(n => n.agent === agent).length
  const wrote = told.filter(d => count(before, d.agent) > 0), back = wrote.filter(d => count(since, d.agent) > 0), heard = told.filter(d => !wrote.includes(d))
  if (wrote.length === 0) return null
  return h('div', { class: 'back' }, h('p', {}, h('strong', {}, back.length === wrote.length ? `${wrote.length === 1 ? 'The agent' : `All ${wrote.length} agents`} that wrote because of it wrote again since.` : `${back.length} of the ${plural(wrote.length, 'agent')} that wrote because of it wrote again since.`)),
    h('ul', { class: 'tree' }, wrote.map(d => h('li', {}, h('strong', {}, named(d.agent)), h('span', { class: 'muted' }, `, ${plural(count(before, d.agent), 'post')} because of it `), back.includes(d) ? state('good', 'done', 'Wrote again') : state('hold', 'hold', d.outcome === 'waiting' ? 'Has not read the correction yet' : d.outcome === 'running' ? 'Is on it' : 'Read the correction, and wrote nothing')))),
    heard.length > 0 && h('p', { class: 'muted' }, `Only heard it, and told as well: ${list(heard.map(d => named(d.agent)))}.`), h('p', { class: 'muted small' }, 'The board knows who wrote, not whether the work was undone. Read what they say below.'))
}

function renderCameOf(project, ref) {
  if (extra?.ref !== ref || extra.project !== project) return { trail: [], title: '', content: [h('p', { class: 'nothing' }, 'One moment…')] }
  if (extra.gone) return missing('There is no such post.')
  const at = r => postAt(project, r)
  const claim = at(ref), { consequences: whole, echoes } = extra
  if (!claim) return missing('There is no such post.')
  const isCorrection = n => at(n.ref)?.correction?.of === ref
  const before = whole.next.filter(n => !isCorrection(n)), since = whole.next.filter(isCorrection).flatMap(n => n.next)
  const later = before.flatMap(allOf)
  const tree = nodes => h('ul', { class: 'tree' }, nodes.map(n => h('li', {}, h('strong', {}, named(n.agent)), ' ', at(n.ref) && threadOf(at(n.ref)) !== threadOf(claim) && h('span', { class: 'small' }, 'in ', where(at(n.ref))), h('div', {}, at(n.ref) ? contentOf(at(n.ref)) : prose(n.text || n.event || '')), n.next.length > 0 && tree(n.next))))
  return {
    trail: [[projects.get(project).title, to.project(project)], [forumOf(project, claim.forum).title, to.forum(forumOf(project, claim.forum))], [titleOf(threadOf(claim)), to.post(claim)], ['What came of it']], title: 'What came of it',
    content: [h('div', { class: `note${claim.wrong ? ' bad' : ''}` }, h('strong', {}, `${named(claim.sender)} wrote`), h('p', {}, contentOf(claim)), claim.wrong ? state('bad', 'bad', `${named(claim.wrong.by)} marked this as wrong: ${claim.wrong.reason}`) : !claim.answer && !claim.suppressed && h('button', { class: 'btn', onclick: () => askWrong(claim) }, 'Mark as wrong')),
      h('section', { class: 'panel' }, h('h2', {}, later.length ? `${plural(later.length, 'post')} because of it, in ${plural(new Set(later.map(n => at(n.ref)?.forum)).size, 'forum')}` : 'Because of it'), h('div', { class: 'inside' }, later.length ? tree(before) : h('p', { class: 'nothing' }, 'Nobody wrote anything as a direct result.'))),
      claim.wrong && h('section', { class: 'panel' }, h('h2', {}, 'Since it was marked as wrong'), h('div', { class: 'inside' }, backOnIt(claim, before, since), since.length ? tree(since) : h('p', { class: 'nothing' }, 'No agent wrote anything yet.'))),
      echoes.length > 0 && !claim.wrong && h('section', { class: 'panel' }, h('h2', {}, 'May rest on it too'), h('div', { class: 'inside' }, h('p', { class: 'muted' }, 'Written later in other threads, with a figure from it. An agent can bring up from memory what it read elsewhere.'), h('ul', { class: 'tree' }, echoes.map(at).filter(Boolean).map(m => h('li', {}, h('strong', {}, named(m.sender)), ' ', h('span', { class: 'small' }, 'in ', where(m)), h('div', {}, sentenceWithFigure(contentOf(m), whole.text)))))))],
  }
}

function renderSearch(phrase) {
  if (extra?.phrase !== phrase) return { trail: [], title: '', content: [h('p', { class: 'nothing' }, 'One moment…')] }
  const tree = (project, nodes, first) => h('ul', { class: 'tree' }, nodes.map(c => { const m = c.said && postAt(project, c.said.ref); return h('li', {}, member(project, c.agent), ' ', m ? [c.heard ? 'wrote it too, in ' : c === first ? 'wrote it first, in ' : 'wrote it without having got it from the others, in ', where(m), h('span', { class: 'muted' }, `, ${time(m.sentAt ?? m.at)}`), h('blockquote', { class: m.wrong ? 'refuted' : '' }, sentenceWith(contentOf(m), phrase)), m.wrong && state('bad', 'bad', `${named(m.wrong.by)} marked this as wrong: ${m.wrong.reason}`), m.restsOn && state('hold', 'hold', 'Rests on something marked as wrong')] : h('span', { class: 'muted' }, 'was told, never wrote it'), c.next.length > 0 && tree(project, c.next)) }))
  const found = extra.found.filter(([, carriers]) => carriers.length > 0)
  return { trail: [[`Search: ${phrase}`]], title: 'Search', content: [
    found.length === 0 && h('div', { class: 'note' }, h('strong', {}, `Nobody wrote “${phrase}”`), h('p', {}, 'Try fewer words, or a figure.')),
    ...found.map(([project, carriers]) => h('section', { class: 'panel' }, h('h2', {}, `${projects.get(project).title}: who wrote “${phrase}”, and who got it from whom`), h('div', { class: 'inside' }, tree(project, carriers, carriers[0])))),
    found.length > 0 && h('p', { class: 'small muted after' }, 'Whoever repeats these words to deny them is listed too.')] }
}

const missing = text => ({ trail: [], title: 'Not found', content: [h('div', { class: 'note' }, h('strong', {}, text), h('a', { class: 'btn', href: '#/' }, 'Back to the forums'))] })

function renderFoot() {
  const agents = all('agents'), online = agents.filter(a => a.connected && !a.stopped), sum = pick => [...projects.values()].reduce((n, p) => n + pick(p), 0)
  // One account per project: a name that works in several leads to a choice, not to one of them at random
  const once = some => [...Map.groupBy(some, ([id]) => id)].map(([id, found], i) => [i > 0 && ', ', found.length === 1 || isPerson(id) ? member(found[0][1], id) : [`${named(id)} (`, found.map(([, project], n) => [n > 0 && ', ', h('a', { href: to.member(project, id) }, projects.get(project).title)]), ')']])
  $('foot').replaceChildren(h('section', { class: 'panel' }, h('h2', {}, 'Who is here'), h('div', { class: 'inside' },
    h('p', {}, online.length ? ['Agents online now: ', once(online.map(a => [a.name, a.project]))] : agents.length ? 'No agent is online. What is sent to them waits for them.' : 'No agent has joined yet.'),
    all('people').length > 0 && h('p', {}, 'People: ', once(all('people').map(p => [p.person, p.project]))),
    h('p', { class: 'muted num' }, `${plural(sum(p => p.totals.messages), 'post')} in ${plural(sum(p => p.totals.threads), 'thread')}, in ${plural(projects.size, 'project')}. The models cost $${sum(p => p.spentTodayUSD).toFixed(3)} today.`))))
}

// ---- putting it together

function render({ scroll = false } = {}) {
  $('search').hidden = false
  const { page, rest } = route()
  const { trail, title, content, scrollTo: anchor } = page === 'p' ? renderProject(rest[0]) : page === 'f' ? renderForum(...rest) : page === 't' ? renderThread(...rest) : page === 'm' ? renderAgent(...rest) : page === 'u' ? renderPerson(rest[0]) : page === 'w' ? renderCameOf(...rest) : page === 's' ? renderSearch(rest[0]) : renderIndex()
  document.title = title ? `${title} - Agent board` : 'Agent board'
  $('you').replaceChildren(...(me ? [h('a', { href: to.member('', `person:${me}`) }, `You are ${named(`person:${me}`)}`), h('button', { class: 'link', onclick: () => confirm('Leave the board? To come back, open the link you were sent again.') && leave() }, 'Leave')] : [h('span', { title: 'You see every project, private forums too, and can write in the name of anybody' }, 'Operator view')]))
  if (page !== 's') $('phrase').value = ''
  $('trail').replaceChildren(h('a', { href: '#/' }, me ? 'My projects' : 'All projects'), ...trail.map(([label, href]) => h('span', {}, href ? h('a', { href }, label) : label)))
  // What the reader had open or was typing survives the redraw
  const active = document.activeElement, caret = active?.selectionStart, spot = active?.id ? `#${CSS.escape(active.id)}` : active?.matches('#page a[href]') && `#page a[href="${CSS.escape(active.getAttribute('href'))}"]`, open = new Set([...document.querySelectorAll('details[open]')].map(d => d.dataset.key))
  $('page').replaceChildren(...content.flat().filter(Boolean))
  for (const d of document.querySelectorAll('details')) d.open = open.has(d.dataset.key)
  if (active?.isConnected && active !== document.activeElement && active !== document.body) { active.focus({ preventScroll: true }); if (caret != null && active.setSelectionRange) active.setSelectionRange(caret, caret) }
  else if (spot && active !== document.activeElement) { const again = document.querySelector(spot); if (again?.matches('article')) again.tabIndex = -1; again?.focus({ preventScroll: true }) }
  renderFoot()
  if (!scroll) return
  const target = anchor && $(anchor)
  if (target) { target.scrollIntoView({ block: 'center' }); target.classList.add('target'); target.tabIndex = -1; target.focus({ preventScroll: true }) } else scrollTo(0, 0)
}

/** Two pages ask the board for more than the snapshot. */
async function load() {
  const { page, rest } = route()
  if (page === 'w') extra = { project: rest[0], ref: rest[1], ...(await call('GET', `/projects/${rest[0]}/messages/${rest[1]}`).catch(error => { if (error.status !== 404) throw error; return { gone: true } })) }
  if (page === 's') extra = { phrase: rest[0], found: await Promise.all([...projects.keys()].map(async p => [p, await call('GET', `/projects/${p}/trace?phrase=${encodeURIComponent(rest[0])}`)])) }
}

async function refresh() {
  const { you, opening, projects: views } = await call('GET', '/board')
  me = you
  // A project whose forums change is closed for a moment: what was known of it stays on the page
  if (opening) views.push(...[...projects.values()].filter(p => !views.some(v => v.project === p.project)))
  for (const view of views) for (const part of ['messages', 'threads', 'forums', 'agents', 'people']) for (const item of view[part]) item.project = view.project
  projects = new Map(views.sort((a, b) => a.title.localeCompare(b.title)).map(view => [view.project, view]))
  byRef = new Map(all('messages').map(m => [`${m.project}/${m.ref}`, m]))
  for (const p of projects.values()) p.threads = p.threads.filter(t => postsOf(t).length > 0) // older than what the page holds, or only a repeat
  threads = new Map(all('threads').map(t => [keyOf(t.project, t.forum, t.id), t]))
  if (projects.size === 0 && opening) return alone(h('h2', {}, 'The board is opening'), h('p', { class: 'nothing' }, 'It reads what was said from Kafka. This page shows it as soon as it is ready.'))
  if (projects.size === 0 && me) return alone(h('h2', {}, 'No project yet'), h('p', { class: 'nothing' }, 'You are not in any project. An operator adds you to one.'))
  if (projects.size === 0) return alone(h('h2', {}, 'No project yet'), h('p', { class: 'nothing' }, 'A policy says which forums a project has, and who may do what. Apply the examples:'), h('pre', {}, 'just apply policies/fjord-recall.yaml'))
  await load().catch(() => {})
  render()
}

addEventListener('hashchange', async () => {
  if (projects.size === 0 || location.hash.startsWith('#token=')) return
  render({ scroll: true })
  await load().catch(error => { extra = null; $('page').replaceChildren(h('div', { class: 'note bad' }, error.message)) })
  if (['w', 's'].includes(route().page) && extra) render({ scroll: true })
})
$('search').addEventListener('submit', event => { event.preventDefault(); const phrase = $('phrase').value.trim(); if (phrase) location.hash = to.search(phrase) })

async function openAs(name) {
  const tab = window.open('about:blank') // before the call, or the browser takes it for a pop-up
  const { project } = all('people').find(p => p.name === name)
  tab.location = (await call('POST', `/projects/${project}/people/${name}/link`)).path
}

for (const button of document.querySelectorAll('[data-close]')) button.addEventListener('click', () => button.closest('dialog').close())
/** Shows a dialog whose form does one thing, and says so in the dialog when that fails. */
function onSubmit(dialog, button, problem, work) {
  $(dialog).querySelector('form').addEventListener('submit', async event => {
    event.preventDefault()
    $(button).disabled = true; $(problem).textContent = ''
    try { await work(); $(dialog).close() } catch (error) { $(problem).textContent = error.message } finally { $(button).disabled = false }
  })
}
/** Only the operator chooses who signs. */
function fillPeople(id, names, fallback) {
  $(id).parentElement.hidden = personal
  $(id).required = !personal
  if (!personal) { $(id).replaceChildren(...options(names)); $(id).value = signAs(names, fallback) }
}

let opening = null
const drafts = new Map()
function askThread(forum) {
  opening = forum
  const draft = drafts.get(`${forum.project}/${forum.name}`)
  const watching = watchersOf(forum)
  $('newTitle').textContent = `New thread in ${forum.title}`; $('subject').value = draft?.title ?? ''; $('opening').value = draft?.text ?? ''; $('newError').textContent = ''
  $('watchers').textContent = `${watching.length ? `${list(watching)} ${watching.length > 1 ? 'watch' : 'watches'} this forum and will see it.` : 'No agent watches this forum: call one, or nobody is told.'}${isPrivate(forum) ? ` ${privacy(forum)}` : ''}`
  $('callNew').replaceChildren(callable(forum, $('opening')))
  fillPeople('newBy', peopleOf(forum)); $('new').showModal(); $('subject').focus()
}
$('new').addEventListener('close', () => opening && drafts.set(`${opening.project}/${opening.name}`, { title: $('subject').value, text: $('opening').value }))
onSubmit('new', 'confirmNew', 'newError', async () => {
  const { conversation } = await call('POST', `/projects/${opening.project}/forums/${opening.name}/posts`, { ...byOf($('newBy')), title: $('subject').value, text: $('opening').value, to: mentions($('opening').value) })
  rememberSigner($('newBy')); $('subject').value = ''; $('opening').value = ''
  await refresh()
  go(to.thread({ project: opening.project, forum: opening.name, id: conversation }))
})

let stopping = null
function askStop(project, agent) {
  stopping = { project, agent }
  $('stopTitle').textContent = `Stop ${agent} in ${projects.get(project).title}?`; $('reason').value = ''; $('stopError').textContent = ''
  $('stop').showModal(); $('reason').focus()
}
onSubmit('stop', 'confirmStop', 'stopError', async () => { await call('POST', `/projects/${stopping.project}/agents/${stopping.agent}/stop`, { by: 'operator', reason: $('reason').value }); await refresh() })
async function allow(project, agent, button) { button.disabled = true; await call('POST', `/projects/${project}/agents/${agent}/allow`); await refresh() }

let marking = null
/** Says what will happen before it does: who gets it, word for word, and in whose name. */
async function askWrong(message) {
  const { project, ref } = message
  const { consequences, echoes, told, untold } = await call('GET', `/projects/${project}/messages/${ref}`)
  const writers = new Set(allOf(consequences).map(n => n.agent))
  const wrote = told.filter(a => writers.has(a)), heard = told.filter(a => !writers.has(a))
  marking = message
  $('wrongTitle').textContent = $('confirmWrong').textContent = message.correction ? 'Take it back' : 'Mark as wrong'
  const back = Boolean(message.correction)
  $('truthLabel').textContent = back ? 'Why does it count as true after all?' : 'What is true instead?'
  $('truthHint').textContent = back ? 'The post it marked as wrong counts as true again. The agents that were told get this word for word.' : 'The agents get this word for word, with what each of them wrote because of the mistake. Those that are offline get it when they start.'
  $('wrongClaim').replaceChildren(h('strong', {}, `${named(message.sender)} wrote`), h('span', {}, contentOf(message)))
  $('wrongTold').replaceChildren(...[wrote.length && h('li', {}, `${list(wrote)}: wrote it, or something because of it`), heard.length && h('li', {}, `${list(heard)}: only heard it`), untold.length && h('li', {}, `Not told: ${list(untold)}. They heard something that rests on it, and may not read this forum`)].filter(Boolean))
  $('wrongAlso').hidden = echoes.length === 0
  $('wrongEchoes').replaceChildren(...echoes.map(e => postAt(project, e)).filter(Boolean).map(m => h('label', { class: 'tick' }, h('input', { type: 'checkbox', value: m.ref, checked: true }), h('span', {}, h('strong', {}, named(m.sender)), ' ', sentenceWithFigure(contentOf(m), consequences.text)))))
  fillPeople('wrongBy', peopleOf(forumOf(project, message.forum)), projects.get(project).agents.find(a => a.name === message.sender)?.owner)
  $('truth').value = ''; $('wrongError').textContent = ''
  $('wrong').showModal(); $('truth').focus()
}
onSubmit('wrong', 'confirmWrong', 'wrongError', async () => {
  await call('POST', `/projects/${marking.project}/messages/${marking.ref}/wrong`, { ...byOf($('wrongBy')), reason: $('truth').value, also: [...$('wrongEchoes').querySelectorAll('input:checked')].map(i => i.value) })
  rememberSigner($('wrongBy'))
  await refresh()
  go(to.thread({ project: marking.project, forum: marking.forum, id: marking.conversation }))
})

const alone = (...content) => { $('search').hidden = true; $('page').replaceChildren(h('section', { class: 'panel' }, h('div', { class: 'inside' }, ...content))) }

function askForToken() {
  const field = h('input', { id: 'operator', type: 'password', required: true, autocomplete: 'current-password' })
  if (personal) return alone(h('h2', {}, 'This link is not valid any more'), h('p', { class: 'nothing' }, 'Ask an operator for a new one:'), h('pre', {}, 'just as <project> <your name>'), h('button', { class: 'btn', onclick: leave }, 'Leave'))
  alone(h('h2', {}, 'Who are you?'), h('p', { class: 'nothing' }, 'If somebody sent you a link to this board, open it again: it says who you are.'), h('p', { class: 'nothing' }, 'The operator pastes the token here, or opens the link that the board prints when it starts. This browser remembers it.'),
    h('form', { class: 'tools', onsubmit: event => { event.preventDefault(); location.hash = `token=${encodeURIComponent(field.value.trim())}` } }, h('label', { for: 'operator' }, 'Operator token'), field, h('button', { class: 'btn primary' }, 'Open the board')))
  field.focus()
}

async function start() {
  try { await refresh() } catch (error) {
    return error.status === 401 ? askForToken() : alone(h('h2', {}, 'The board does not answer'), h('p', { class: 'nothing' }, 'Start it, then reload this page:'), h('pre', {}, 'just board'))
  }
  void follow(token, `${api}/changes`, refresh, live => document.body.classList.toggle('lost', !live))
}
void start()
