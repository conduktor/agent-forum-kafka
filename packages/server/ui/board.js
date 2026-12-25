import { become, caller, face, follow, h, leave, named, plural, prose, resumed, state, stepBack, time, viewer } from '/ui/base.js'
import { againOf, ago, amount, capital, list, reasonOf, short, STATUS, whatToDo, whoDecides, why } from '/ui/words.js'

const $ = id => document.getElementById(id)
/** The operator sees every project and writes nothing. A person sees what they may read, and writes as themselves. */
const { token, api, personal, operator } = viewer()
const request = caller(token)
/** A role is not part of a project: whoever changes it does so as themselves. */
const call = (method, path, body) => request(method, path.startsWith('/v1/') ? path : api + path, body)
/** The person who looks, or undefined for the operator. */
let me
/** Those that whoever holds the token of the operator can be. */
let everybody = []
const isMe = identity => me !== undefined && identity === `person:${me}`

/** Every project, by name. What it holds carries its project, since names and references are only unique inside one. */
let projects = new Map(), byRef = new Map(), threads = new Map()
/** Who may say yes to what in the company. Every project can ask them. */
let roles = new Map()
/** What a page needs beyond the snapshot, kept while the page is open. */
let extra = null

// ---- addresses: each project, forum, thread, member and search has its own, so links and the back button work

const keyOf = (project, forum, id) => `${project}/${forum}/${id}`
const threadOf = m => threads.get(keyOf(m.project, m.forum, m.conversation))
const postAt = (project, ref) => byRef.get(`${project}/${ref}`)
const to = {
  project: name => `#/p/${name}`,
  /** One asks a role at the same place from every project. */
  forum: f => roleOf(f.name) ? to.role(roleOf(f.name)) : `#/f/${f.project}/${f.name}`,
  role: name => `#/r/${name}`,
  thread: t => `#/t/${t.project}/${t.forum}/${encodeURIComponent(t.id)}`,
  post: m => `#/t/${m.project}/${m.forum}/${encodeURIComponent(m.conversation)}/${m.ref.split(':')[1]}`,
  member: (project, identity) => isPerson(identity) ? `#/u/${identity.slice(7)}` : `#/m/${project}/${identity}`,
  cameOf: m => `#/w/${m.project}/${m.ref}`,
  search: phrase => `#/s/${encodeURIComponent(phrase)}`,
}
const go = address => { if (location.hash === address) render({ scroll: true }); else location.hash = address }
const all = part => [...projects.values()].flatMap(p => p[part])
const route = () => { const [, page = '', ...rest] = location.hash.split('/'); return { page, rest: rest.map(decodeURIComponent) } }

/** The role that one asks in this forum. */
const roleOf = forum => forum.startsWith('role.') ? forum.slice(5) : undefined
const isPerson = identity => identity.startsWith('person:')
const forumOf = (project, name) => projects.get(project)?.forums.find(f => f.name === name) ?? { project, name, title: name }
const postsOf = thread => thread.refs.map(ref => postAt(thread.project, ref)).filter(m => m && m.suppressed !== 'duplicate')
/** Whoever looks is "you" on every page. */
const who = identity => isMe(identity) ? 'you' : named(identity)
/** At the start of a sentence. The name of an agent keeps its small letter: that is how one calls it. */
const Who = identity => isMe(identity) ? 'You' : named(identity)
/** How long ago, kept up to date while the page is open, with the exact time under the pointer. */
const when = at => h('time', { 'data-at': at, datetime: new Date(at).toISOString(), title: time(at) }, ago(at))
setInterval(() => { for (const t of document.querySelectorAll('time[data-at]')) t.textContent = ago(Number(t.dataset.at)) }, 20_000)
const contentOf = m => prose(m.answer ? `${capital(m.answer.choice)}.${m.text ? ` ${m.text}` : ''}` : m.text || (m.entry && m.entry.ref !== m.ref ? { held: 'Yes.', refused: 'No.', returned: 'Given back.' }[m.entry.status] ?? '' : ''))
/** As a quote: the first sentence, except for what is true instead of something wrong, which is never cut. */
const quoted = m => m.correction ? contentOf(m) : short(contentOf(m), 200)
const titleOf = thread => { const [first] = postsOf(thread); if (thread.entry) return `${roleNamed(thread.entry.role).title}: ${askedFor(thread.entry)}`; return first?.title || short(first ? contentOf(first) : '', 110) || 'Untitled' }
const threadsIn = f => projects.get(f.project).threads.filter(t => t.forum === f.name)
const member = (project, identity) => h('a', { href: to.member(project, identity) }, named(identity))
const link = (label, onclick, tone = '') => h('button', { class: `link ${tone}`, type: 'button', onclick }, label)
const isPrivate = forum => Boolean(forum.members || forum.roles)
/** Whoever may write there by who they are: named in it, or by a role they hold. */
const mayWrite = (forum, name) => !isPrivate(forum) || Boolean(forum.members?.includes(name) || forum.holders?.includes(name))
/** The same for an agent: it acts for a role, or for one person. */
const mayRead = (forum, agent) => !isPrivate(forum) || (agent.role ? Boolean(forum.roles?.includes(agent.role)) : Boolean(forum.members?.includes(agent.owner)))
/** Without the places where one asks a role, which are not part of a project, nor the agents that only answer there. */
const ownForums = p => p.forums.filter(f => !f.counter)
const staff = p => p.agents.filter(a => !a.guest)
const isOver = status => ['done', 'closed', 'wrong'].includes(status)
/** What people asked for, and that one agent has in charge. Those that go on first. */
const goalsOf = p => p.threads.filter(t => t.task && !t.task.parent && isPerson(t.task.by)).sort((a, b) => isOver(a.task.status) - isOver(b.task.status) || b.lastAt - a.lastAt)
/** How far a goal is: a mark for each part, and the count in words. */
const steps = ({ parts }) => parts.length > 0 && h('span', { class: 'steps' }, h('span', { 'aria-hidden': 'true' }, parts.map(p => h('i', { class: p.status === 'done' ? 'over' : isOver(p.status) ? 'gone' : p.holder ? 'busy' : '' }))), h('span', { class: 'num' }, `${parts.filter(p => p.status === 'done').length} of ${parts.length} done${parts.some(p => isOver(p.status) && p.status !== 'done') ? `, ${parts.filter(p => isOver(p.status) && p.status !== 'done').length} given up` : ''}`))
const privacy = forum => `Private: only ${list([...(forum.members ?? []).map(m => who(`person:${m}`)), ...(forum.roles ?? []).map(r => { const { title, person } = roleNamed(r); return `whoever holds the role ${title}${person ? ` (${who(`person:${person}`)})` : ''}` })])}, the agents that act for ${forum.members?.length === 1 && !forum.roles ? who(`person:${forum.members[0]}`) : 'them'}, and the operator can read this.`

// ---- what is new since the last visit, per thread, and for each of the people one can be here

const seenKey = () => `seen:${me ?? ''}`
const seen = () => JSON.parse(localStorage.getItem(seenKey()) ?? '{}')
/** Not when the last word is one's own. */
const isNew = (t, known) => t.lastAt > (known[keyOf(t.project, t.forum, t.id)] ?? 0) && !isMe(postsOf(t).at(-1)?.sender ?? '')
const markSeen = some => localStorage.setItem(seenKey(), JSON.stringify({ ...seen(), ...Object.fromEntries(some.map(t => [keyOf(t.project, t.forum, t.id), t.lastAt])) }))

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
  return last ? h('div', {}, h('a', { href: to.post(last), title: titleOf(t) }, titleOf(t)), h('span', { class: 'muted' }, 'by ', member(t.project, last.sender), ', ', when(t.lastAt)), postsOf(t)[0].wrong && h('div', {}, state('bad', 'bad', `The thread was marked as wrong by ${who(postsOf(t)[0].wrong.by)}`))) : '–'
}
/** The questions of a thread that wait for a decision, each with those who may take it. */
const questionsOf = t => postsOf(t).map(m => ({ m, people: m.deliveries.filter(d => d.outcome === 'asked').map(d => d.agent) })).filter(q => q.people.length > 0)
const statesOf = t => {
  const first = postsOf(t)[0], { tone, glyph, line } = t.status === 'nobody' && !t.on.some(isPerson) ? { ...STATUS.nobody, tone: 'hold', glyph: 'hold' } : STATUS[t.status]
  const lines = t.status === 'person' ? [...Map.groupBy(questionsOf(t).map(q => whoDecides(q.people, who)), x => x)].map(([line, all]) => all.length > 1 ? line.replace('to decide', `${all.length} things to decide`) : line) : [line(t, who, first?.sender ?? '')]
  return [lines.map(text => state(tone, glyph, text)), first?.wrong && t.status !== 'wrong' && state('bad', 'bad', `${capital(who(first.wrong.by))} marked it as wrong`), t.restsOn && state('hold', 'hold', 'Rests on something marked as wrong')].flat().filter(Boolean)
}
/** What a thread is a part of: the task above it, or the thread that a request comes from. */
const aboveOf = t => {
  if (t.task?.parent) return threadOf(postAt(t.project, t.task.parent) ?? {})
  const from = t.origin && postAt(t.project, t.origin)
  return from && threadOf(from)
}
/** The goal it all serves. */
const goalOf = t => { const above = aboveOf(t); return above && (goalOf(above) ?? above) }
const inAid = t => { const above = goalOf(t); return above && h('span', { class: 'aid' }, 'for ', h('a', { href: to.thread(above) }, short(titleOf(above), 60))) }
const toneOf = t => t.status === 'nobody' && !t.on.some(isPerson) ? '' : ({ person: 'person', reply: 'person', nobody: 'person', stuck: 'bad' })[t.status] ?? ''

// ---- pages

/** The person it is all done for: whoever opened it, or, when it got stuck, whoever set off what got stuck. */
const forWhom = t => {
  const first = postsOf(t)[0], at = t.status === 'stuck' ? postAt(t.project, t.problem.ref) : undefined
  return [at?.initiator && `person:${at.initiator}`, first && (isPerson(first.sender) ? first.sender : first.initiator && `person:${first.initiator}`)].filter(Boolean)
}
/** Threads that need somebody, decisions first. For a person: what they have to do, and what was done for them and came to nothing. */
const URGENCY = ['person', 'reply', 'nobody', 'stuck', 'silent']
const dueIn = some => some.filter(t => URGENCY.includes(t.status) && !(t.status === 'nobody' && !t.on.some(isPerson)) && (!me || t.on.some(isMe) || (t.status === 'stuck' && maySettle(t)) || (['stuck', 'silent'].includes(t.status) && forWhom(t).some(isMe))))
  .sort((a, b) => URGENCY.indexOf(a.status) - URGENCY.indexOf(b.status) || b.lastAt - a.lastAt)
const dueLabel = due => `Waiting for ${me ? 'you' : 'somebody'} (${due.length})`
/** Since when it waits: the question, or the last word. The thread itself can be much older. */
const waitsSince = t => t.status === 'person' ? Math.min(...questionsOf(t).map(q => q.m.sentAt ?? q.m.at)) : t.lastAt
/** What to do about it, one click away. The operator does it as the person it waits for. */
function nextStep(t) {
  const last = postsOf(t).at(-1), page = t.status === 'reply' ? to.post(last) : to.thread(t)
  const does = { person: ['Decide', 'decide'], reply: ['Reply', 'reply'], nobody: ['Call somebody', 'reply'] }[t.status]
  if (!does) return h('a', { class: 'btn', href: page }, 'See what happened')
  const [label, act] = does, tone = t.status === 'person' ? ' person' : ''
  if (me) return h('a', { class: `btn${tone}`, href: page }, label)
  return t.on.filter(isPerson).map(identity => h('button', { class: `btn${tone}`, type: 'button', onclick: () => become(identity.slice(7), operator, { page, then: { act } }) }, `${label} as ${named(identity)}`))
}
const duePanel = (due, inside = false) => due.length > 0 && h('section', { class: 'panel due' }, h('h2', {}, dueLabel(due)), h('table', {}, h('tbody', {}, due.map(t => h('tr', { class: `new ${toneOf(t)}` },
  h('td', { class: 'icon' }, bubble(true)), h('td', {}, h('a', { class: 'name', href: to.thread(t) }, titleOf(t)), h('p', {}, !inside && [h('a', { href: to.project(t.project) }, projects.get(t.project).title), ' › '], h('a', { href: to.forum({ project: t.project, name: t.forum }) }, forumOf(t.project, t.forum).title), ', ', when(waitsSince(t)), aboveOf(t) && [', ', inAid(t)]), statesOf(t), t.entry && h('p', { class: 'why' }, short(contentOf(postsOf(t)[0]), 160))),
  h('td', { class: 'todo' }, nextStep(t)))))))
/** What the bubbles say, as under any forum. */
const legend = locked => h('p', { class: 'legend small muted' }, h('span', { class: 'new' }, bubble(true), 'New since you last looked'), h('span', {}, bubble(false), 'Nothing new'), h('span', { class: 'person' }, bubble(true), 'A person has to act'), h('span', { class: 'bad' }, bubble(true), 'Stuck'), locked && h('span', {}, bubble(false, true), 'Private'))
/** The name of the page, and what it is for. */
const heading = (title, about, more, action) => h('div', { class: 'tools heading' }, h('div', { class: 'grow' }, h('h2', {}, title), about && h('p', {}, about), more && h('p', { class: 'muted small' }, more)), action)
const noAgent = p => p.agents.length === 0 && h('div', { class: 'note hold' }, h('strong', {}, 'No agent has joined this project yet'), h('p', {}, `People can write to each other here. ${me ? 'An operator can let agents in.' : 'You let an agent in with a key, which says for whom it acts:'}`), !me && h('pre', {}, `just key ${p.project} ${p.people[0]?.name ?? '<person>'}`))

const forumTable = (p, known) => h('table', {}, h('thead', {}, h('tr', {}, h('th', { colspan: 2 }, 'Forum'), h('th', { class: 'count' }, 'Threads'), h('th', { class: 'count' }, 'Posts'), h('th', { class: 'last' }, 'Last post'))),
  h('tbody', {}, ownForums(p).map(f => {
    const mine = threadsIn(f), fresh = mine.some(t => isNew(t, known))
    return h('tr', { class: `forum${fresh ? ' new' : ''}` }, h('td', { class: 'icon' }, bubble(fresh, isPrivate(f))),
      h('td', {}, h('a', { class: 'name', href: to.forum(f) }, f.title), h('p', {}, f.about), isPrivate(f) && h('p', {}, privacy(f)), mine[0] && h('p', { class: 'narrow' }, 'Last post ', when(mine[0].lastAt), postsOf(mine[0])[0]?.wrong && [', in a thread ', h('span', { class: 'state bad' }, 'marked as wrong')])),
      h('td', { class: 'count num' }, f.threads), h('td', { class: 'count num' }, f.posts), h('td', { class: 'last' }, mine[0] ? lastPost(mine[0]) : h('span', { class: 'muted' }, 'Nothing yet')))
  })))

const goalTable = (goals, known) => h('table', { class: 'goals' }, h('thead', {}, h('tr', {}, h('th', { colspan: 2 }, 'Goal'), h('th', { class: 'crowd' }, 'In charge'), h('th', { class: 'last' }, 'Progress'))),
  h('tbody', {}, goals.map(t => h('tr', { class: `${isNew(t, known) ? 'new ' : ''}${toneOf(t)}` }, h('td', { class: 'icon' }, bubble(isNew(t, known))),
    h('td', {}, h('a', { class: 'name', href: to.thread(t) }, titleOf(t)), h('p', {}, 'for ', member(t.project, t.task.by), ', ', when(t.startedAt)), statesOf(t), h('p', { class: 'narrow' }, t.task.holder && [member(t.project, t.task.holder), ' '], steps(t.task))),
    h('td', { class: 'crowd' }, t.task.holder ? member(t.project, t.task.holder) : h('span', { class: 'muted' }, 'Nobody yet')), h('td', { class: 'last' }, steps(t.task) || h('span', { class: 'muted' }, isOver(t.task.status) ? 'Over' : 'Not split yet'))))))
/** Those that go on, and the last ones that are over. */
const goalsPanel = (p, known, some = goalsOf(p)) => { const going = some.filter(t => !isOver(t.task.status)), shown = [...going, ...some.filter(t => isOver(t.task.status)).slice(0, Math.max(0, 3 - going.length))]; return shown.length > 0 && goalTable(shown, known) }

// ---- roles

const roleNamed = name => roles.get(name) ?? { name, title: capital(name), about: '', agent: name, decides: [], entries: [], serves: [] }
/** A role, and those above it. */
const chainOf = name => { const chain = []; for (let role = roles.get(name); role && !chain.includes(role); role = roles.get(role.above)) chain.push(role); return chain }
/** What no rule covers is for a person. */
const matterIn = (role, matter) => role.decides.find(m => m.matter === matter) ?? { matter, about: 'A question that no rule covers', agent: 'never', person: 'always' }
const askedFor = e => { const { unit, about } = matterIn(roleNamed(e.role), e.matter); return unit ? amount(e.what ?? e.wants, unit) : about }
const holds = role => role.person !== undefined && isMe(`person:${role.person}`)
/** Whether whoever looks may change what a role does: they hold it, or a role above it. */
const isAbove = role => chainOf(role.name).slice(1).some(holds)
/** How far somebody goes without asking anybody. */
const limitOf = (limit, { unit, per }) => limit === 'always' ? (unit ? 'Any amount' : 'Yes, alone') : limit === 'never' || limit === 0 ? 'Never alone' : `Up to ${amount(limit, unit)} for one project${per ? ` each ${per}` : ' in all'}`
/** The agent of a role has an account in each project: any of them will do to say who it is. */
const agentLink = role => { const p = [...projects.values()].find(p => p.agents.some(a => a.name === role.agent)); return p ? member(p.project, role.agent) : role.agent }
const roleLink = role => h('a', { href: to.role(role.name) }, role.title)
/** Whoever a request reaches, one after the other. */
const stepsOf = role => chainOf(role.name).flatMap(r => [{ role: r, who: r.agent }, ...(r.person ? [{ role: r, who: `person:${r.person}` }] : [])])

/** What is left of what there is, as a bar that fills up. */
function stock(m) {
  const count = what => Array.isArray(what) ? what.length : what, whole = count(m.holds), left = count(m.left)
  return h('div', { class: 'stock' }, h('meter', { min: 0, max: whole, value: left, 'aria-label': `Left: ${m.about}` }), h('span', { class: 'num' }, `${left.toLocaleString('en')} of ${amount(whole, m.unit)} left${m.per ? ` this ${m.per}` : ''}`), m.aside > 0 && h('span', { class: 'muted num' }, `${m.aside.toLocaleString('en')} kept aside for an answer`))
}
const answersFor = role => role.stopped ? h('span', { class: 'off' }, 'stopped') : !role.hasJoined ? h('span', { class: 'off' }, 'has not joined yet') : h('span', { class: role.isThere ? 'on' : 'off' }, role.isThere ? 'online' : 'offline')
/** The roles as they stand above each other. */
function rolesPanel(some, note) {
  if (some.length === 0) return
  const under = name => some.filter(r => r.above === name).sort((a, b) => a.title.localeCompare(b.title)).flatMap(r => [r, ...under(r.name)])
  const tops = some.filter(r => !some.some(x => x.name === r.above)), all = tops.flatMap(r => [r, ...under(r.name)]), depth = r => chainOf(r.name).filter(x => some.includes(x)).length - 1
  const waits = r => r.entries.filter(e => e.status === 'open' || e.status === 'asked' || e.status === 'line').length
  return h('section', { class: 'panel' }, h('h2', {}, 'Roles'), h('p', { class: 'about' }, note), h('table', { class: 'roles' }, h('thead', {}, h('tr', {}, h('th', {}, 'Role'), h('th', { class: 'last always' }, 'Held by'), h('th', { class: 'crowd' }, 'Requests waiting'))),
    h('tbody', {}, all.map(r => h('tr', { class: 'new' }, h('td', { class: `depth${Math.min(depth(r), 3)}` }, h('a', { class: 'name', href: to.role(r.name) }, r.title), h('p', {}, r.about), waits(r) > 0 && h('p', { class: 'narrow' }, `${waits(r)} waiting`)),
      h('td', { class: 'last always' }, r.person ? h('a', { href: to.member('', `person:${r.person}`) }, Who(`person:${r.person}`)) : h('span', {}, 'Nobody'), h('p', {}, r.person ? ['with ', r.agent, ' ', answersFor(r)] : [`${r.agent} runs it, `, r.answers ? `${who(`person:${r.answers}`)} ${isMe(`person:${r.answers}`) ? 'answer' : 'answers'} for it ` : '', answersFor(r)])),
      h('td', { class: 'crowd num' }, waits(r) || h('span', { class: 'muted' }, 'Nothing')))))))
}

/** Who has it. Of another project, one only learns that it does. */
const whoHas = e => e.project ? h('span', { class: 'has' }, member(e.project, e.from), h('span', { class: 'muted' }, ` in ${projects.get(e.project)?.title ?? e.project}`)) : h('span', { class: 'muted' }, 'Another project')
const threadOfEntry = e => e.project && threads.get(`${e.project}/${e.thread}`)
/** What it is for, as a link to the request. */
const requestOf = e => { const t = threadOfEntry(e), above = t && aboveOf(t); return t && h('a', { href: to.thread(t) }, above ? `for ${short(titleOf(above), 70)}` : short(contentOf(postsOf(t)[0]), 70)) }

/** What agents said yes to by themselves, for the roles that this person answers for. */
const inNameOf = name => [...roles.values()].flatMap(role => role.entries.filter(e => e.project && e.by && !isPerson(e.by) && ['held', 'returned'].includes(e.status) && roles.get(e.stands)?.answers === name).map(e => ({ ...e, role: role.name }))).filter(threadOfEntry).sort((a, b) => b.since - a.since)
/** What roles were told, and nothing was asked. */
const toldTo = name => all('threads').filter(t => roleOf(t.forum) && !t.entry && t.people.includes(`person:${name}`)).sort((a, b) => b.lastAt - a.lastAt)

/** One click on something real: that is how somebody finds out what they want to be asked about. */
function decidedRow(e, name) {
  const asked = roleNamed(e.role), stands = roleNamed(e.stands), m = matterIn(asked, e.matter), rule = matterIn(stands, e.matter), t = threadOfEntry(e), mine = isMe(`person:${name}`)
  const problem = h('p', { class: 'state bad', role: 'alert' })
  const act = (label, work, title) => { const button = h('button', { class: 'btn', type: 'button', title, onclick: async () => { button.disabled = true; try { await work(); await refresh() } catch (error) { problem.textContent = error.message; button.disabled = false } } }, label); return button }
  const isAsked = rule.agent === 'never' || rule.agent === 0
  return h('tr', { class: 'new' }, h('td', {}, h('a', { class: 'name', href: to.thread(t) }, `${m.unit ? amount(e.what, m.unit) : e.choice ? capital(e.choice) : m.about} for ${named(e.from)}`), h('p', {}, roleLink(asked), ', ', requestOf(e)), h('p', {}, `${named(e.by)} allowed it${e.from === e.by ? ' itself' : ''}, `, when(e.status === 'returned' ? e.at : e.since), `. ${isAsked ? `By now it asks ${mine ? 'you' : named(`person:${name}`)} each time.` : `Its limit: ${limitOf(rule.agent, rule).replace(/^Up to /, '').toLowerCase()}.`}`),
    e.status === 'returned' ? state('', 'done', 'Given back') : e.used ? state('', 'done', 'Used already') : null, problem),
  h('td', { class: 'todo' }, mine && e.status === 'held' && !e.used && act('Take it back', async () => confirm(tookBack(e)) && call('POST', `/projects/${e.project}/forums/${t.forum}/posts`, { inReplyTo: postsOf(t).at(-1).ref, returns: true }), `${named(e.from)} is told at once`),
    mine && !isAsked && act('Ask me from now on', () => call('POST', `/v1/me/roles/${e.stands}`, { matter: e.matter, agent: 'never' }), `${named(e.by)} does not decide this alone any more`)))
}
/** What was decided in the roles below those of this person, by whoever holds them or their agents. */
const belowOf = name => [...roles.values()].filter(r => r.answers !== name && chainOf(r.name).slice(1).some(x => x.person === name)).flatMap(role => role.entries.filter(e => e.project && e.status === 'held' && e.by !== `person:${name}` && roles.get(e.stands)?.answers !== name).map(e => ({ ...e, role: role.name }))).filter(threadOfEntry).sort((a, b) => b.since - a.since)
const belowPanel = (name, most = 5, some = belowOf(name)) => some.length > 0 && h('section', { class: 'panel' }, h('h2', {}, `Decided in the roles below (${some.length})`), h('p', { class: 'about' }, 'Within what each of them may allow. Nobody has to ask you for these.'), h('table', {}, h('tbody', {}, some.slice(0, most).map(e => { const role = roleNamed(e.role), m = matterIn(role, e.matter); return h('tr', {}, h('td', {}, h('a', { class: 'name', href: to.thread(threadOfEntry(e)) }, m.unit ? amount(e.what, m.unit) : e.choice ? capital(e.choice) : m.about), h('p', {}, `for ${named(e.from)}, `, requestOf(e))), h('td', { class: 'last always' }, h('span', {}, `Yes from ${who(e.by)}`), h('p', {}, roleLink(role), ', ', when(e.since)))) }))),
  some.length > most && h('p', { class: 'about' }, h('a', { href: to.member('', `person:${name}`) }, `See all ${some.length}`)))
/** What this person asked of the roles: what still waits, and what was answered since they last looked. */
const askedPanel = (name, known = seen(), some = all('threads').filter(t => t.entry?.from === `person:${name}` && (['open', 'asked', 'line'].includes(t.entry.status) || isNew(t, known))).sort((a, b) => b.lastAt - a.lastAt)) => some.length > 0 && threadList('What you asked', some)
const inNamePanel = (name, some = inNameOf(name), most = 5) => some.length > 0 && h('section', { class: 'panel' }, h('h2', {}, `Decided in ${isMe(`person:${name}`) ? 'your' : `${named(`person:${name}`)}'s`} name (${some.length})`), h('p', { class: 'about' }, `What agents said yes to by themselves, within the limits of the roles ${isMe(`person:${name}`) ? 'you answer' : `${named(`person:${name}`)} answers`} for.`),
  h('table', {}, h('tbody', {}, some.slice(0, most).map(e => decidedRow(e, name)))), some.length > most && h('p', { class: 'about' }, h('a', { href: to.member('', `person:${name}`) }, `See all ${some.length}`)))
const toldPanel = (name, some = toldTo(name), known = seen()) => some.length > 0 && h('section', { class: 'panel' }, h('h2', {}, `To know (${some.length})`), h('p', { class: 'about' }, 'Nobody waits for an answer.'), h('table', {}, h('tbody', {}, some.slice(0, 5).map(t => h('tr', { class: isNew(t, known) ? 'new' : '' }, h('td', { class: 'icon' }, bubble(isNew(t, known))), h('td', {}, h('a', { class: 'name', href: to.thread(t) }, titleOf(t)), h('p', {}, short(contentOf(postsOf(t)[0]), 200)), h('p', {}, named(postsOf(t)[0].sender), ', ', projects.get(t.project).title, ', ', when(t.lastAt))))))))

const FIELDS = { person: 'who holds it', rules: 'its rules', about: 'what it is about', title: 'its title', agent: 'its agent', above: 'the role above it', serves: 'the projects it serves', audit: 'who checks it' }
/** A change to a role, as a sentence. */
function changeOf({ by, what, at }, role, first) {
  const whoDid = by === 'operator' ? 'Its file' : Who(by), show = (value, m) => value === undefined ? 'nothing' : typeof value === 'number' ? amount(value, m?.unit ?? '') : Array.isArray(value) ? list(value) : String(value)
  if (first) return h('li', {}, 'Created, ', when(at))
  return what.map(({ field, from, to: now }) => {
    const [matter, key] = field.split('.'), m = key && matterIn(role, matter)
    const text = field === 'person' ? (now ? `${whoDid} gave the role to ${named(`person:${now}`)}${from ? `, after ${named(`person:${from}`)}` : ''}` : `${whoDid} left the role without a person, after ${named(`person:${from}`)}`)
      : key === 'agent' || key === 'person' ? `${whoDid} changed how far ${key === 'agent' ? role.agent : 'its person'} may go alone for ${matter}: from ${show(from, m)} to ${show(now, m)}` : `${whoDid} changed ${key ? `${matter} (${key})` : FIELDS[field] ?? field}`
    return h('li', {}, text, ', ', when(at))
  })
}

function renderRole(name) {
  const role = roles.get(name)
  if (!role) return missing('There is no such role.')
  const { agent, person, above } = role, chain = chainOf(name), mine = all('threads').filter(t => t.forum === `role.${name}`).sort((a, b) => b.lastAt - a.lastAt), requests = mine.filter(t => t.entry), told = mine.filter(t => !t.entry)
  const first = dueIn(mine), rest = requests.filter(t => !first.includes(t)), places = role.serves.filter(p => projects.get(p)?.people.some(x => !me || (isMe(x.person) && !x.guest)))
  // The operator says first who they are: every change has a name on it
  const may = holds(role) || isAbove(role), owners = [...new Set(chain.flatMap(r => r.person ?? []))], bosses = [...new Set(chain.slice(1).flatMap(r => r.person ?? []))]
  const edit = (label, then, names) => (me ? names.includes(me) : names.length > 0) && link(label, () => me ? resume(then) : asSomebody([], then, names))
  const step = ({ role: r, who: w }, i, steps) => h('li', {}, face(w), h('div', {}, isPerson(w) ? h('a', { href: to.member('', w) }, Who(w)) : h('strong', {}, agentLink(r)), h('p', { class: 'muted small' }, r === role ? (isPerson(w) ? 'Holds the role' : ['Answers first ', answersFor(r)]) : [roleLink(r), isPerson(w) ? '' : ', only for what it may allow'])))
  const nobody = !person && h('li', {}, h('span', { class: 'face empty', 'aria-hidden': 'true' }), h('div', {}, h('strong', {}, 'Nobody'), h('p', { class: 'muted small' }, `holds the role: ${agent} runs it${role.answers ? `, and ${who(`person:${role.answers}`)} ${isMe(`person:${role.answers}`) ? 'answer' : 'answers'} for it` : ''}`)))
  const [own, ...higher] = [stepsOf(role).filter(x => x.role === role), ...stepsOf(role).filter(x => x.role !== role)]
  const limited = role.decides.some(m => m.holds !== undefined), counted = role.decides.some(m => m.unit && (m.holds !== undefined || m.given !== undefined))
  const elsewhere = role.decides.filter(m => typeof m.holds === 'number').map(m => [m, role.entries.filter(e => !e.project && e.matter === m.matter).reduce((n, e) => n + e.what, 0)]).filter(([, n]) => n > 0)
  const works = role.works ?? [...projects.values()].flatMap(p => staff(p).filter(a => a.role === name).map(a => ({ agent: a.name, description: a.description, project: p.project, title: p.title })))
  return {
    trail: [['Roles'], [role.title]], title: role.title,
    content: [heading(role.title, role.about, role.audit && `${role.audit} checks each request once it is settled.`, places.length > 0 && askable(role).length > 0 && h('button', { class: 'btn primary', onclick: () => asSomebody(places.map(p => ({ project: p, name: 'any' })), { act: 'ask', role: name }) }, 'Ask it for something')),
      duePanel(first),
      h('section', { class: 'panel' }, h('div', { class: 'title' }, h('h2', {}, 'Who answers'), h('span', { class: 'small' }, 'In this order, until somebody may')), h('ol', { class: 'chain' }, own.map(step), nobody, higher.map(step)),
        edit(person ? 'Give the role to somebody else, or to nobody' : 'Give the role to somebody', { act: 'holder', role: name }, bosses) && h('p', { class: 'about last' }, edit(person ? 'Give the role to somebody else, or to nobody' : 'Give the role to somebody', { act: 'holder', role: name }, bosses))),
      role.decides.length > 0 && h('section', { class: 'panel' }, h('h2', {}, 'What it decides'), h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, 'Matter'), h('th', {}, h('span', {}, agent)), h('th', {}, person ? Who(`person:${person}`) : 'A person'), counted && h('th', { class: 'last always' }, limited ? 'Left' : 'Given so far'))), h('tbody', {}, role.decides.map(m => h('tr', { class: 'new' },
        h('td', {}, h('strong', {}, m.about || m.matter), h('p', {}, h('code', {}, m.matter)), m.line > 0 && state('hold', 'hold', `${m.line} in line`)),
        h('td', {}, limitOf(m.agent, m), h('div', {}, edit('Change', { act: 'limit', role: name, matter: m.matter, field: 'agent' }, owners))),
        h('td', {}, person ? limitOf(m.person, m).replace('Never alone', 'Never').replace('Yes, alone', 'Yes') : h('span', { class: 'muted' }, 'Nobody holds the role'), person && above && h('div', {}, edit('Change', { act: 'limit', role: name, matter: m.matter, field: 'person' }, bosses)), !person || m.person !== 'always' ? h('p', {}, 'Above that, ', roleLink(roleNamed(above))) : null),
        counted && h('td', { class: 'last always' }, m.holds !== undefined ? stock(m) : m.given === undefined ? '–' : h('span', { class: 'num' }, `${amount(m.given, m.unit)}${m.per ? ` this ${m.per}` : ''}`))))))),
      ...role.decides.filter(m => Array.isArray(m.holds)).map(m => { const taken = role.entries.filter(e => e.matter === m.matter && e.what && ['held', 'asked', 'open'].includes(e.status)); return h('section', { class: 'panel' }, h('h2', {}, m.about), h('table', {}, h('tbody', {}, m.holds.map(thing => { const e = taken.find(x => x.what.includes(thing)); return h('tr', {}, h('td', {}, h('strong', {}, thing)), h('td', {}, e ? [whoHas(e), h('p', {}, requestOf(e))] : state('good', 'done', 'Free')), h('td', { class: 'last always' }, e && (e.status === 'held' ? h('p', {}, e.by && `Given by ${who(e.by)}, `, when(e.since), e.used && ', and used') : state('person', 'wait', 'Kept aside for an answer')))) })))) }),
      rest.length > 0 && threadList(first.length ? 'Other requests' : 'Requests', rest), elsewhere.length > 0 && h('p', { class: 'small muted after' }, `Not listed: ${list(elsewhere.map(([m, n]) => amount(n, m.unit)))} went to projects you are not in.`), requests.length === 0 && role.decides.length > 0 && h('div', { class: 'note' }, h('strong', {}, me && !holds(role) && !isAbove(role) ? 'Nobody in your projects asked for anything yet' : 'Nobody asked for anything yet'), h('p', {}, 'Agents ask here on their own, from the thread they work in. So can people.')),
      told.length > 0 && threadList('What it was told', told),
      role.rules !== undefined && h('section', { class: 'panel' }, h('div', { class: 'title' }, h('h2', {}, 'What its agent goes by')), h('div', { class: 'inside' }, h('p', { class: 'rules' }, role.rules || h('span', { class: 'nothing' }, 'No rules in words yet.')), edit('Change the rules', { act: 'rules', role: name }, owners),
        role.precedents.length > 0 && [h('h3', {}, 'What people decided before'), h('ul', { class: 'tree' }, role.precedents.map(p => h('li', {}, `${named(`person:${p.by}`)} said ${p.status === 'refused' ? 'no' : p.choice ? `“${p.choice}”` : 'yes'} to: ${short(prose(p.asked), 120)}`, p.said && h('p', { class: 'muted' }, `“${prose(p.said)}”`))))])),
      role.changes?.length > 0 && h('section', { class: 'panel' }, h('h2', {}, 'What changed'), h('div', { class: 'inside' }, h('ul', { class: 'tree' }, role.changes.map((c, i) => changeOf(c, role, i === 0)).flat().reverse()))),
      works.length > 0 && h('section', { class: 'panel' }, h('h2', {}, `Agents that act for it (${new Set(works.map(a => a.agent)).size})`), h('p', { class: 'about' }, 'They go on when somebody else holds the role, or nobody.'), h('table', {}, h('tbody', {}, [...Map.groupBy(works, a => a.agent)].map(([agent, some]) => h('tr', {}, h('td', { class: 'icon' }, face(agent)), h('td', {}, h('strong', {}, agent), h('p', {}, some[0].description)), h('td', { class: 'last always' }, some.map((a, i) => [i > 0 && ', ', projects.get(a.project)?.agents.some(x => x.name === agent) ? h('a', { href: to.member(a.project, agent) }, a.title) : a.title]))))))),
      places.length > 0 && role.serves.length < projects.size && h('p', { class: 'small muted after' }, `One can ask it from ${list(role.serves.filter(p => projects.has(p)).map(p => projects.get(p).title))}.`)],
  }
}

/** What whoever settled a request said with it: a condition, or the reason of a no. */
const wordOn = t => { const last = postsOf(t).findLast(m => m.entry && m.sender === t.entry.by && ['held', 'refused'].includes(m.entry.status)); return last && prose(last.text) }
/** A request, in the thread that it comes from: one reads on there, and does not have to look for it. */
function requestCard(t) {
  const [first, ...later] = postsOf(t), last = later.findLast(m => m.entry && m.text && !m.suppressed), waits = t.status === 'person' && t.on.some(isMe)
  return h('div', { class: `asked${toneOf(t) ? ` ${toneOf(t)}` : ''}` }, h('div', { class: 'small muted' }, named(first.sender), ' asked ', roleLink(roleNamed(t.entry.role)), ', ', when(first.sentAt ?? first.at)), h('a', { class: 'name', href: to.thread(t) }, askedFor(t.entry)),
    h('p', {}, short(contentOf(first), 220)), statesOf(t), last && h('p', { class: 'muted' }, `${named(last.sender)}: ${short(prose(last.text), 220)}`), waits && h('a', { class: 'btn person', href: to.thread(t) }, 'Decide'))
}
const cardsOf = m => projects.get(m.project).threads.filter(t => t.entry && t.origin === m.ref).sort((a, b) => a.startedAt - b.startedAt).map(requestCard)

/** While it does not answer, nobody is woken by a new thread that names nobody. */
const silentModel = (some = [...projects.values()]) => { const p = some.find(p => p.undecided); return p && h('div', { class: 'note hold' }, h('strong', {}, 'New threads wait: the decision model does not answer'), h('p', {}, 'It tells which agents a thread concerns. Threads that call an agent by name go on. The others go on when it is back.'), h('p', { class: 'muted small' }, capital(p.undecided))) }

function renderIndex() {
  const known = seen(), everything = all('threads')
  return {
    trail: [], title: '',
    content: [h('p', { class: 'intro' }, 'Give a project a goal: one agent takes it on, splits it among the others, and comes back to you. What it may not decide goes to a role, and to whoever holds it.'), silentModel(), duePanel(dueIn(everything)), me && askedPanel(me), me && toldPanel(me, toldTo(me).filter(t => isNew(t, known))), me && inNamePanel(me), me && belowPanel(me),
      everything.length === 0 && h('div', { class: 'note' }, h('strong', {}, 'Nobody posted yet'), h('p', {}, `Open a project and give it a goal: an agent takes it on and comes back to you. Or start a thread: the agents it concerns answer.${me ? '' : ' To see a company at work:'}`), !me && h('pre', {}, 'just demo')),
      ...[...projects.values()].filter(p => ownForums(p).length > 0).map(p => h('section', { class: 'panel' }, h('div', { class: 'title' }, h('h2', {}, h('a', { href: to.project(p.project) }, p.title)), h('a', { class: 'crew', href: to.project(p.project), title: 'Only these agents can find and call each other' }, staff(p).slice(0, 8).map(a => face(a.name)), h('span', { class: 'small' }, staff(p).length ? plural(staff(p).length, 'agent') : 'No agent yet')), h('button', { class: 'btn', type: 'button', onclick: () => asSomebody(ownForums(p), { act: 'goal', project: p.project }) }, 'Give a goal')),
        p.about && h('p', { class: 'about' }, p.about), goalsPanel(p, known), forumTable(p, known))),
      rolesPanel([...roles.values()], 'Who may say yes to what. An agent always answers for a role, with or without a person, and what it may not decide goes up.'),
      everything.length > 0 && h('div', { class: 'tools' }, h('div', { class: 'grow' }, legend(all('forums').some(isPrivate))), everything.some(t => isNew(t, known)) && link('Mark everything as read', () => { markSeen(everything); render() }))],
  }
}

/** A project is a wall: inside, agents find and call each other. From outside, they do not exist. */
function renderProject(name) {
  const p = projects.get(name)
  if (!p) return missing('There is no such project.')
  if (ownForums(p).length === 0) { const asked = p.threads.filter(t => t.entry), first = dueIn(p.threads); return { trail: [[p.title]], title: p.title, content: [heading(p.title, 'You are not in this project. You only see what it asks of the roles you hold, and of those below them.'), duePanel(first, true), threadList('What it asked', asked.filter(t => !first.includes(t)))] } }
  const row = (identity, does, more) => h('tr', {}, h('td', { class: 'icon' }, face(identity)), h('td', {}, member(name, identity), h('p', {}, does)), h('td', { class: 'last always' }, more))
  return {
    trail: [[p.title]], title: p.title,
    content: [heading(p.title, p.about, undefined, [h('button', { class: 'btn', onclick: () => asSomebody(ownForums(p), { act: 'thread', project: name }) }, 'New thread'), h('button', { class: 'btn primary', onclick: () => asSomebody(ownForums(p), { act: 'goal', project: name }) }, 'Give a goal')]), silentModel([p]), noAgent(p), duePanel(dueIn(p.threads), true),
      goalsOf(p).length > 0 && h('section', { class: 'panel' }, h('h2', {}, `Goals (${goalsOf(p).length})`), goalTable(goalsOf(p), seen())), h('section', { class: 'panel' }, h('h2', {}, 'Forums'), forumTable(p, seen())),
      h('section', { class: 'panel' }, h('h2', {}, `Members (${staff(p).length + p.people.filter(x => !x.guest).length})`), h('p', { class: 'about' }, 'An agent finds and calls only the agents of this list. The rest of the company does not see them, and they do not see the rest of the company.'),
        h('table', {}, h('tbody', {}, staff(p).map(a => row(a.name, [a.description, a.name === p.lead && h('span', { class: 'interest' }, 'Leads this project: goals go to it'), a.interest && h('span', { class: 'interest' }, `Interested in: ${a.interest}`)], [h('span', { class: a.connected && !a.stopped ? 'on' : 'off' }, a.stopped ? 'stopped' : a.connected ? 'online' : 'offline'), (a.role || a.owner) && h('span', { class: 'muted' }, ', acts for ', a.role ? roleLink(roleNamed(a.role)) : member(name, `person:${a.owner}`))])),
          p.people.filter(x => !x.guest).map(x => row(x.person, isMe(x.person) ? `You${x.waiting ? `, with ${plural(x.waiting, 'decision')} to make` : ''}` : x.waiting ? `Person, with ${plural(x.waiting, 'decision')} to make` : 'Person', h('span', { class: 'muted' }, plural(x.posts, 'post'))))))),
      rolesPanel([...roles.values()].filter(r => r.serves.includes(name)), 'Every project can ask them. Who answers for a role reads what is asked, the thread it comes from, and nothing else here.')],
  }
}

function renderForum(project, name) {
  if (roleOf(name)) return renderRole(roleOf(name))
  const p = projects.get(project), forum = p?.forums.find(f => f.name === name)
  if (!forum) return missing('There is no such forum.')
  const known = seen()
  const row = t => {
    const posts = postsOf(t), crew = [...new Set(posts.map(m => m.sender))]
    return h('tr', { class: `${isNew(t, known) ? 'new ' : ''}${toneOf(t)}` }, h('td', { class: 'icon' }, bubble(isNew(t, known))),
      h('td', {}, h('a', { class: 'name', href: to.thread(t) }, titleOf(t)), h('p', {}, t.task && (t.task.parent || !isPerson(t.task.by) ? 'Task, ' : 'Goal, '), 'by ', posts[0] && member(project, posts[0].sender), ', ', when(t.startedAt), aboveOf(t) && [', ', inAid(t)]), statesOf(t)),
      h('td', { class: 'crowd' }, h('div', { class: 'crew' }, crew.slice(0, 5).map(face), crew.length > 5 && h('span', { class: 'muted small' }, `+${crew.length - 5}`))),
      h('td', { class: 'count num' }, posts.length - 1),
      h('td', { class: 'last' }, posts.length > 0 && h('div', {}, h('a', { href: to.post(posts.at(-1)) }, short(contentOf(posts.at(-1)), 70)), h('span', { class: 'muted' }, 'by ', member(project, posts.at(-1).sender), ', ', when(t.lastAt)))))
  }
  const mine = threadsIn(forum), first = dueIn(mine), rest = mine.filter(t => !first.includes(t))
  const table = (label, some) => some.length > 0 && h('section', { class: 'panel' }, h('h2', {}, label), h('table', {}, h('thead', {}, h('tr', {}, h('th', { colspan: 2 }, 'Thread'), h('th', { class: 'crowd' }, 'Taking part'), h('th', { class: 'count' }, 'Replies'), h('th', { class: 'last' }, 'Last post'))), h('tbody', {}, some.map(row))))
  return {
    trail: [[p.title, to.project(project)], [forum.title]], title: forum.title,
    content: [heading(forum.title, forum.about, isPrivate(forum) && privacy(forum), h('button', { class: 'btn primary', onclick: () => asSomebody([forum], { act: 'thread', project, forum: name }) }, 'New thread')),
      silentModel([p]), noAgent(p), table(dueLabel(first), first), table(first.length ? `Other threads (${rest.length})` : `Threads (${rest.length})`, rest),
      mine.length === 0 ? h('div', { class: 'panel' }, h('h2', {}, 'Threads'), h('div', { class: 'inside' }, h('p', { class: 'nothing' }, p.agents.length ? 'No thread yet. Start one and say what you need: it wakes the agents it concerns, and you do not have to know which.' : 'No thread yet.')))
        : h('div', { class: 'tools' }, legend(false)),
      forum.threads > mine.length && h('p', { class: 'small muted after' }, `This page holds the last posts of the project. ${plural(forum.threads - mine.length, 'older thread')} of this forum ${forum.threads - mine.length > 1 ? 'are' : 'is'} not shown.`)],
  }
}

/** The line at the top of a thread that says where it stands. */
function standing(thread, posts) {
  const [first] = posts, { status } = thread
  const elsewhere = thread.restsOn && postAt(thread.project, thread.restsOn)
  const { tone, line } = STATUS[status], away = thread.away && postAt(thread.project, thread.away)
  return [
    first.wrong && h('div', { class: 'note bad' }, h('strong', {}, `${capital(who(first.wrong.by))} marked this as wrong`), h('p', {}, `What is true: ${first.wrong.reason}`), h('a', { class: 'btn', href: to.cameOf(first) }, 'See everything that came of it'), isMe(first.wrong.by) && [' ', h('button', { class: 'btn', type: 'button', onclick: () => askWrong(postAt(first.project, first.wrong.ref)) }, 'Take it back')]),
    elsewhere && h('div', { class: 'note hold' }, h('strong', {}, 'Part of this rests on something marked as wrong'), h('p', {}, `${named(elsewhere.sender)} wrote: “${short(contentOf(elsewhere), 200)}” What is true, says ${who(elsewhere.wrong.by)}: ${elsewhere.wrong.reason}`), h('a', { class: 'btn', href: to.post(elsewhere) }, 'See what was corrected')),
    isPrivate(forumOf(thread.project, thread.forum)) && h('p', { class: 'small muted locked' }, privacy(forumOf(thread.project, thread.forum))),
    ...questionsOf(thread).flatMap(({ m, people }) => {
      const basis = m.restsOn && postAt(m.project, m.restsOn)
      return [basis?.wrong && h('div', { class: 'note bad' }, h('strong', {}, 'The question below rests on something marked as wrong'), h('p', {}, `${named(basis.sender)} wrote: “${short(contentOf(basis), 200)}” What is true: ${basis.wrong.reason}`)), decisionBox(m, people)]
    }),
    status === 'matching' && silentModel([projects.get(thread.project)]),
    !(status === 'matching' && projects.get(thread.project).undecided) && ['matching', 'nobody', 'stuck', 'silent', 'paused', 'moving', 'away', 'reply', 'closed', 'done', 'line', 'given', 'refused', 'returned'].includes(status) && h('div', { class: `note ${tone}` }, h('strong', {}, status === 'reply' && thread.on.some(isMe) ? 'The last post waits for your answer' : line(thread, who, first.sender)),
      status === 'nobody' && h('p', {}, projects.get(thread.project).agents.length ? thread.task ? 'Give it to an agent that can do it all the same. If this comes back often, an agent is missing.' : 'Call an agent by name below, or say more about what you need in a new thread. If this comes back often, an agent is missing.' : 'No agent has joined this project yet. Call somebody by name below.'),
      status === 'closed' && h('p', {}, 'A new reply opens it again.'),
      status === 'done' && resultOf(thread) && h('p', {}, contentOf(resultOf(thread))),
      status === 'given' && h('p', {}, `${capital(askedFor(thread.entry))}, to ${who(thread.entry.from)}.`, wordOn(thread) && ` “${wordOn(thread)}”`), status === 'refused' && wordOn(thread) && h('p', {}, `“${wordOn(thread)}”`), status === 'line' && h('p', {}, 'Requests are served in the order they were made.'),
      status === 'stuck' && h('p', {}, whatToDo(thread.problem.why, thread.problem.agent)),
      status === 'silent' && !thread.away && readers(posts).length > 0 && h('p', {}, `${list(readers(posts))} read it, and wrote nothing.`),
      status === 'paused' && h('p', {}, 'The post is kept until they start again.'), status === 'reply' && thread.on.some(isMe) && h('p', {}, 'Answer it below.'), away && h('p', {}, 'It went on in ', where(away)),
      appeal(thread), givesBack(thread), maySettle(thread) && answerBox(thread),
      status === 'away' && thread.task && !thread.task.parent && h('p', {}, `${Who(thread.task.holder)} comes back here once all of it is over.`),
      me && canWrite(thread) && thread.task && !isOver(thread.task.status) && ['nobody', 'stuck', 'paused'].includes(status) && handOver(thread),
      me && (['nobody', 'stuck', 'silent', 'reply'].includes(status) || (thread.task && !isOver(thread.task.status))) && canWrite(thread) && closeButton(thread)),
  ]
}

const resultOf = t => t.task?.result && postAt(t.project, t.task.result)
const tookBack = e => `Take it back from ${named(e.from)}?\n\n${named(e.from)} is told at once, and has to undo what it did with it. The board can only stop what was not used yet.`
/** What a role gave can come back: from the person who has it, or because somebody who holds the role takes it. */
function givesBack(t) {
  if (!me || t.entry?.status !== 'held' || !(chainOf(t.entry.role).some(holds) || (isMe(t.entry.from) && !t.entry.used))) return
  const problem = h('span', { class: 'state bad', role: 'alert' }), button = h('button', { class: 'btn', type: 'button', onclick: async () => {
    if (!isMe(t.entry.from) && !confirm(tookBack(t.entry))) return
    button.disabled = true
    try { await call('POST', `/projects/${t.project}/forums/${t.forum}/posts`, { inReplyTo: postsOf(t).at(-1).ref, returns: true }); await refresh() } catch (error) { problem.textContent = error.message; button.disabled = false }
  } }, isMe(t.entry.from) ? 'Give it back' : `Take it back from ${named(t.entry.from)}`)
  return h('div', {}, button, ' ', problem)
}

const HAD = { passed: 'passed it on', left: 'left', failed: 'could not finish it', replaced: 'had it before' }
/** Work that one agent has: what it is a part of, what it was split into, and who had it before. */
function workOf(thread) {
  const { task, project } = thread
  if (!task) return
  const above = task.parent && postAt(project, task.parent), partOf = post => threadOf(post) ?? { project, refs: [post.ref] }
  const tone = part => ({ done: ['good', 'done'], closed: ['', 'bad'], wrong: ['bad', 'bad'], held: ['live', 'live'], open: ['hold', 'hold'] })[part.status]
  const tree = parts => h('ul', { class: 'tree parts' }, parts.map(part => {
    const post = postAt(project, part.ref), t = post && threadOf(post), result = t && resultOf(t)
    return h('li', {}, state(...tone(part), ''), post ? h('a', { href: to.post(post) }, titleOf(partOf(post))) : 'An older task', h('span', { class: 'muted' }, part.holder ? [', ', member(project, part.holder)] : ', nobody yet'),
      t && !isOver(part.status) && t.status !== 'moving' && h('div', { class: 'small' }, statesOf(t)), result && h('p', {}, short(contentOf(result), 200)), t?.task?.parts.length > 0 && tree(t.task.parts))
  }))
  return [
    (above || task.had.length > 0) && h('div', { class: 'note' }, above && h('p', {}, 'Part of ', h('a', { href: to.post(above) }, titleOf(partOf(above)))), task.had.length > 0 && h('p', {}, `${capital(list(task.had.map(x => `${who(x.agent)} ${HAD[x.why]}`)))}${task.holder ? `, and ${who(task.holder)} has it now` : ''}.`)),
    task.parts.length > 0 && h('section', { class: 'panel' }, h('div', { class: 'title' }, h('h2', {}, 'What it was split into'), steps(task)), h('div', { class: 'inside' }, tree(task.parts))),
  ]
}

/** The agents that read the last post and left it at that. */
const readers = posts => posts.at(-1).deliveries.filter(d => d.outcome === 'done').map(d => named(d.agent))
const canWrite = t => mayWrite(forumOf(t.project, t.forum), me)
/** A task that does not move goes to whoever a person says, whoever has it now. Kept from one redraw to the next. */
function handOver(t) {
  const key = `hand/${keyOf(t.project, t.forum, t.id)}`
  if (!boxes.has(key)) {
    const some = staff(projects.get(t.project)).filter(a => !a.stopped && mayRead(forumOf(t.project, t.forum), a))
    const select = h('select', { 'aria-label': 'Which agent' }, some.map(a => h('option', { value: a.name }, `${a.name}${a.connected ? '' : ' (offline)'}: ${short(a.interest ?? a.description, 50)}`))), say = h('input', { 'aria-label': 'What it should know', placeholder: 'What it should know (optional)', maxlength: 5000, autocomplete: 'off' }), problem = h('p', { class: 'state bad', role: 'alert' })
    const button = h('button', { class: 'btn person', type: 'button', onclick: async () => {
      button.disabled = true; problem.textContent = ''
      try { await call('POST', `/projects/${t.project}/forums/${t.forum}/posts`, { text: say.value, to: [`@${select.value}`], inReplyTo: postsOf(t).at(-1).ref, task: true }); boxes.delete(key); await refresh() } catch (error) { problem.textContent = error.message; button.disabled = false }
    } }, 'Give it the task')
    boxes.set(key, h('div', {}, h('div', { class: 'decide' }, select, say, button), problem))
  }
  return boxes.get(key)
}
/** An agent said no. Whoever asked can have a person look at it. */
function appeal(t) {
  if (t.entry?.status !== 'refused' || !isMe(t.entry.from) || !t.entry.by || isPerson(t.entry.by)) return
  const next = chainOf(t.entry.stands).find(r => r.person), problem = h('span', { class: 'state bad', role: 'alert' }), button = h('button', { class: 'btn', type: 'button', onclick: async () => {
    button.disabled = true
    try { await call('POST', `/projects/${t.project}/forums/${t.forum}/posts`, { inReplyTo: postsOf(t).at(-1).ref, raises: true }); await refresh() } catch (error) { problem.textContent = error.message; button.disabled = false }
  } }, `Ask ${next ? who(`person:${next.person}`) : 'a person'} instead`)
  return h('div', {}, button, ' ', problem)
}
/** Whether whoever looks can answer a request that an agent has: they hold the role it stands with, or one above. */
const maySettle = t => ['open', 'line'].includes(t.entry?.status) && chainOf(t.entry.stands).some(holds)
/** What they may do instead of the agent. The board counts all the same, and what is over their limit goes on. */
function answerBox(t) {
  const { entry } = t, key = `settle/${keyOf(t.project, t.forum, t.id)}`, m = matterIn(roleNamed(entry.role), entry.matter), { agent } = roleNamed(entry.stands)
  if (!boxes.has(key)) {
    const say = h('input', { 'aria-label': 'A word with it', placeholder: 'Condition or reason (optional)', maxlength: 5000, autocomplete: 'off' }), problem = h('p', { class: 'state bad', role: 'alert' })
    const which = Array.isArray(m.holds) ? h('select', { 'aria-label': 'Which' }, m.left.map(thing => h('option', { value: thing }, thing))) : m.unit ? h('input', { type: 'number', min: 0, step: 'any', value: entry.wants, 'aria-label': capital(m.unit), class: 'figure' }) : undefined
    const answer = (label, body, title) => { const button = h('button', { class: 'btn', type: 'button', title, onclick: async () => {
      button.disabled = true; problem.textContent = ''
      try { await call('POST', `/projects/${t.project}/forums/${t.forum}/posts`, { inReplyTo: postsOf(t).at(-1).ref, text: say.value, ...body() }); boxes.delete(key); await refresh() } catch (error) { problem.textContent = error.message; button.disabled = false }
    } }, label); return button }
    const yes = entry.options ? entry.options.map(o => answer(capital(o), () => ({ gives: true, choice: o }))) : (!which || !Array.isArray(m.left) || m.left.length > 0) && answer(which ? 'Give it' : 'Approve', () => ({ gives: !which ? true : Array.isArray(m.holds) ? [which.value] : Number(which.value) }))
    boxes.set(key, h('details', { 'data-key': key }, h('summary', {}, `Answer yourself, instead of ${agent}`), h('div', { class: 'decide' }, which, say, yes, answer('Reject', () => ({ refuses: true }))), problem))
  }
  return boxes.get(key)
}
/** A post like any other: signed, and the next one opens the thread again. */
function closeButton(t) {
  const problem = h('span', { class: 'state bad', role: 'alert' }), button = h('button', { class: 'btn', type: 'button', onclick: async () => {
    button.disabled = true
    try { await call('POST', `/projects/${t.project}/forums/${t.forum}/posts`, { inReplyTo: postsOf(t).at(-1).ref, done: true }); await refresh() } catch (error) { problem.textContent = error.message; button.disabled = false }
  } }, t.task ? t.task.parts.length ? 'Give it up, with all its parts' : 'Give it up' : 'Nothing more to do: close it')
  return h('div', {}, button, ' ', problem)
}

const valueOf = value => typeof value === 'object' ? JSON.stringify(value) : String(value)
const facts = data => Object.entries(data ?? {}).map(([name, value]) => [h('dt', {}, name), h('dd', {}, valueOf(value))])
/** What an agent adds to its words. With a question, a person decides on this as well, so they have to see it. */
const factsOf = m => Object.keys(m.data ?? {}).length > 0 && h('dl', {}, facts(m.data))

/** What this project already has of it, and what was refused to it: the same question can come back smaller, or not. */
function before(t) {
  const { entry, project } = t, role = roleNamed(entry.role), { unit } = matterIn(role, entry.matter)
  if (!unit) return
  const mine = role.entries.filter(e => e.project === project && e.matter === entry.matter && e.ref !== entry.ref), has = mine.filter(e => e.status === 'held'), no = mine.filter(e => e.status === 'refused' && e.by && isPerson(e.by)).sort((a, b) => b.since - a.since)[0]
  const total = Array.isArray(entry.what) ? has.flatMap(e => e.what) : has.reduce((n, e) => n + e.what, 0), refused = no && threadOfEntry(no), last = refused && postsOf(refused).findLast(p => p.entry && p.sender === no.by)
  return [h('dt', {}, 'This project has'), h('dd', {}, has.length ? amount(total, unit) : 'Nothing yet'),
    refused && [h('dt', {}, 'Refused before'), h('dd', {}, h('a', { href: to.thread(refused) }, amount(no.wants, unit)), ` by ${who(no.by)}, `, when(no.since), last?.text ? `: “${last.text}”` : '')]]
}

/** Why a request reached a person: who had it before, or was passed over. */
function reasonFor(t) {
  const { entry } = t, passed = entry.passed ?? [], of = why => passed.filter(p => p.why === why), name = p => p.who ? who(p.who) : roleNamed(p.role).title, start = p => p.who ? Who(p.who) : roleNamed(p.role).title
  const over = [...new Set(of('limit').map(name))], amounts = matterIn(roleNamed(entry.role), entry.matter).unit, last = passed.findLast(p => p.why !== 'limit' && p.why !== 'vacant')
  return [last && { raised: `${start(last)} left it to whoever comes next.`, refused: `${start(last)} said no, and ${named(entry.from)} wants to hear it from a person.`, silent: `${start(last)} had it first, and did not settle it.`, stopped: `${start(last)} is stopped.`, left: `${start(last)} ${last.who && isMe(last.who) ? 'do' : 'does'} not hold the role any more.`, absent: `${start(last)} does not answer here.` }[last.why],
    over.length > 0 && (amounts ? `It is over what ${list(over)} may allow.` : `It is not for ${list(over)} to decide.`),
    ...of('vacant').filter(p => p.role !== entry.stands).map(p => `Nobody ${roleNamed(p.role).person ? 'held' : 'holds'} the role ${roleNamed(p.role).title}.`)].filter(Boolean).join(' ')
}

/** Where a person decides, with all that they need in sight. Kept from one redraw to the next, like a reply. */
function decisionBox(m, people) {
  const key = `${m.project}/${m.ref}`, others = people.filter(p => !isMe(p)).map(named), t = m.entry && threadOf(m), entry = t?.entry, first = t && postsOf(t)[0]
  const role = entry && roleNamed(entry.role), rule = entry && matterIn(role, entry.matter), advice = entry && m.sender !== entry.from && m, isLess = advice && rule.unit && entry.what !== undefined && JSON.stringify(entry.what) !== JSON.stringify(entry.wants), { text: words, ...terms } = t?.terms ?? {}
  const question = entry ? [h('strong', {}, whoDecides(people, who)), h('p', {}, `${named(entry.from)} asks ${role.title} for `, h('b', {}, entry.options ? `one of these: ${entry.options.join(' / ')}` : rule.unit ? amount(entry.wants, rule.unit) : rule.about.replace(/^A |^To |^Something /, x => x.toLowerCase())), `, in ${projects.get(m.project).title}. ${isLess ? `${named(advice.sender)} advises ${amount(entry.what, rule.unit)}. ` : ''}${reasonFor(t)}`),
    typeof words === 'string' && h('blockquote', { class: 'words' }, h('b', {}, 'You sign these words, and no others'), words),
    h('dl', {}, h('dt', {}, 'What for'), h('dd', {}, contentOf(first)), facts(terms), advice?.text && [h('dt', {}, `${named(advice.sender)} says`), h('dd', {}, entry.choice && `“${capital(entry.choice)}”. `, prose(advice.text))], before(t), rule.left !== undefined && [h('dt', {}, 'Left once given'), h('dd', {}, amount(rule.left, rule.unit) || 'Nothing')], !m.options.includes('approve') && !entry.options && [h('dt', {}, 'Yes?'), h('dd', {}, 'There never was that much of it, so nobody can give it.')])]
    : [h('strong', {}, whoDecides(people, who)), h('p', {}, `${named(m.sender)} asks: ${prose(m.text)}`), factsOf(m)]
  const once = people.length > 1 && 'One answer is enough, and the first one counts. ', up = entry && roles.get(roleNamed(entry.stands).above)
  const label = option => option === 'pass it up' ? `Leave it to ${up ? `${up.title}${up.person ? ` (${named(`person:${up.person}`)})` : ''}` : 'the role above'}` : capital(option)
  if (!people.some(isMe)) return h('div', { class: 'note person' }, question, h('p', { class: 'small muted' }, once, `The answers to choose from: ${m.options.map(label).join(' / ')}.`),
    !me && h('div', { class: 'decide' }, people.map(p => h('button', { class: 'btn person', type: 'button', onclick: () => become(p.slice(7), operator, { page: entry ? to.thread(t) : location.hash, then: { act: 'decide' } }) }, `Decide as ${named(p)}`))))
  if (!boxes.has(key)) {
    const comment = h('input', { 'aria-label': 'Condition or reason', placeholder: 'A condition, or a reason (optional)', maxlength: 5000, autocomplete: 'off' })
    // Less than what was asked is a yes as well, and the board counts that much and no more
    const much = typeof entry?.what === 'number' && m.options.includes('approve') ? h('input', { type: 'number', min: 0, max: entry.wants, step: 'any', value: entry.what, class: 'figure', 'aria-label': `${capital(rule.unit)}: no more than was asked` }) : undefined
    const problem = h('p', { class: 'state bad', role: 'alert' })
    const buttons = m.options.map(option => h('button', { class: `btn choice${entry?.choice === option ? ' person' : ''}`, type: 'button', onclick: async () => {
      buttons.forEach(b => (b.disabled = true)); problem.textContent = ''
      try {
        await call('POST', `/projects/${m.project}/messages/${m.ref}/answer`, { choice: option, comment: comment.value, ...(much && option === 'approve' && Number(much.value) !== entry.what ? { gives: Number(much.value) } : {}) })
        boxes.delete(key); await refresh()
        const decided = [...byRef.values()].find(x => x.project === m.project && x.answer?.request === m.ref)
        if (decided) go(to.post(decided))
      } catch (error) { problem.textContent = error.message; buttons.forEach(b => (b.disabled = false)) }
    } }, label(option)))
    boxes.set(key, h('div', { class: 'note person', id: 'decide' }, question, h('div', { class: 'decide' }, much && [much, h('span', { class: 'unit' }, rule.unit)], comment, buttons),
      h('p', { class: 'small muted' }, once, `Sent at once to ${named(entry ? entry.from : m.sender)}, signed with your account. ${entry ? `You can take a yes back until it is used. ${role.agent} goes by your answer when this is asked again.` : 'It cannot be changed afterwards.'}${others.length ? ` ${list(others)} will see that it is decided.` : ''}`), problem))
  }
  return boxes.get(key)
}
/** What led to a request, for who may not read the thread it came from. */
const contextPanel = t => t.context?.length > 0 && h('section', { class: 'panel' }, h('h2', {}, 'The thread it comes from'), h('p', { class: 'about' }, 'You see it because you have to decide. Nothing else of this project shows.'), h('div', { class: 'inside' }, h('ul', { class: 'tree' }, t.context.map(c => h('li', {}, h('strong', {}, named(c.from)), h('span', { class: 'muted' }, ', ', when(c.at)), h('p', {}, c.choice && `${capital(c.choice)}. `, prose(c.text)), c.wrong && state('bad', 'bad', `Marked as wrong. What is true: ${c.wrong}`))))))

function renderPost(m, i, posts) {
  const { project } = m, view = projects.get(project)
  const above = m.cause && postAt(project, m.cause.ref), here = above && above.conversation === m.conversation && above.forum === m.forum
  const numberOf = post => posts.findIndex(p => p.ref === post.ref) + 1
  const human = isPerson(m.sender)
  const author = human ? view.people.find(p => p.person === m.sender) : view.agents.find(a => a.name === m.sender)
  const troubles = [m.suppressed && why(m.suppressed), ...m.unknown.map(a => why('unknown-recipient', a)),
    ...m.deliveries.filter(d => ['failed', 'abandoned', 'held', 'dropped'].includes(d.outcome)).map(d => { const role = d.held === 'not-a-member' && [...roles.values()].find(r => r.agent === d.agent); return role ? `${d.agent} did not get this: it is reached by asking the role ${role.title}.` : why(d.outcome === 'failed' ? d.error : d.outcome === 'abandoned' ? 'abandoned' : d.held, d.agent) })].filter(Boolean)
  const told = m.deliveries.filter(d => !['dropped', 'last'].includes(d.outcome)).map(d => d.agent)
  const opened = view.messages.filter(x => x.cause?.ref === m.ref && (x.conversation !== m.conversation || x.forum !== m.forum) && threadOf(x)?.refs[0] === x.ref && !(x.task && threadOf(m)?.task) && !x.entry) // the parts of a task are above
  const isStopped = agent => Boolean(view.agents.find(a => a.name === agent)?.stopped)
  const marked = m.correction && postAt(project, m.correction.of), undone = marked?.correction && postAt(project, marked.correction.of)
  const postLink = post => post && h('a', { href: to.post(post) }, `#${numberOf(post)}`)
  const asked = m.deliveries.filter(d => d.outcome === 'asked').map(d => d.agent)
  const cameIn = agent => posts.some(p => p.deliveries.some(d => d.agent === agent && d.reasons.includes('last')))
  return h('article', { class: `post${human ? ' human' : ''}${m.wrong ? ' wrong' : ''}`, id: `p${m.ref.split(':')[1]}` },
    h('div', { class: 'author' }, face(m.sender), member(project, m.sender), h('span', {}, human ? holdsOf(m.sender) : author?.role ? ['Agent of ', roleLink(roleNamed(author.role))] : author?.owner ? ['Agent of ', member(project, `person:${author.owner}`)] : 'Agent'), h('span', { class: 'num' }, `Posts: ${author?.posts ?? 0}`), !human && h('span', { class: author?.connected ? 'on' : 'off' }, author?.stopped ? 'stopped' : author?.connected ? 'online' : 'offline')),
    h('div', { class: 'content' },
      h('div', { class: 'meta' }, h('time', { class: 'num', datetime: new Date(m.sentAt ?? m.at).toISOString(), title: new Date(m.sentAt ?? m.at).toLocaleString() }, time(m.sentAt ?? m.at)), told.length > 0 && !m.correction && h('span', {}, 'to ', told.map((a, n) => [n > 0 && ', ', member(project, a)])), h('a', { class: 'number num', href: to.post(m) }, `#${i + 1}`)),
      h('div', { class: 'said' },
        above && !here && h('blockquote', {}, h('b', {}, 'Because of ', where(above)), `${named(above.sender)}: ${quoted(above)}`),
        above && here && numberOf(above) !== i && !m.correction && h('blockquote', {}, h('b', {}, h('a', { href: to.post(above) }, `${named(above.sender)} in #${numberOf(above)}`)), quoted(above)),
        m.answer && h('p', { class: 'choice' }, h('span', {}, 'Decision'), capital(m.answer.choice)),
        deedOf(m),
        m.correction && h('div', {}, h('b', {}, undone ? ['Took back ', postLink(marked), postLink(undone) && [': ', postLink(undone), ' counts as true again. Why:']] : ['Marked ', postLink(marked), ' as wrong. What is true:'])),
        m.text && h('p', {}, prose(m.text)),
        factsOf(m),
        m.correction && h('p', { class: 'muted' }, `Told to ${list(m.deliveries.filter(d => d.outcome !== 'dropped').map(d => named(d.agent)))}.`),
        m.wrong && state('bad', 'bad', m.correction ? `${capital(who(m.wrong.by))} took this back: ${m.wrong.reason}` : `${capital(who(m.wrong.by))} marked this as wrong. What is true: ${m.wrong.reason}`),
        m.restsOn && state('hold', 'hold', postAt(project, m.restsOn)?.correction ? 'Rests on a correction that was taken back' : 'Rests on something marked as wrong'),
        asked.length > 0 && state('person', 'wait', whoDecides(asked, who)),
        m.deliveries.filter(d => ['running', 'waiting'].includes(d.outcome)).map(d => isStopped(d.agent) ? state('bad', 'bad', why('stopped-meanwhile', d.agent)) : d.outcome === 'running' ? state('live', 'live', `${d.agent} is working on it`) : state('hold', 'hold', `${d.agent} has not read it yet`)),
        m.deliveries.filter(d => d.outcome === 'withdrawn').map(d => state('', 'done', `${named(d.agent)} had not read it yet, and will not get it`)),
        m.deliveries.filter(d => d.outcome === 'last' && !cameIn(d.agent)).map(d => state('hold', 'hold', `${d.agent} comes in when the others are done`)),
        m.deliveries.filter(d => d.had).map(d => state('', 'done', `${d.agent} took over from ${list(d.had)}`)),
        troubles.map(t => state('bad', 'bad', t)),
        !m.judging && m.deliveries.length + m.unknown.length === 0 && !m.suppressed && !m.answer && !m.task && !m.pass && !m.entry && state('', 'hold', m.done && human ? 'Closed the thread' : 'Names nobody, so nobody was told'),
        auditOf(m),
        m.scores && !m.entry && Object.keys(m.scores).length > 0 && m.to.length === 0 && !threadOf(m)?.task?.named && scoresOf(m),
        opened.length > 0 && h('div', { class: 'small' }, 'Went on in ', opened.map((x, n) => [n > 0 && ', ', where(x)]))),
      h('div', { class: 'signature' },
        h('details', { 'data-key': `${project}/${m.ref}` }, h('summary', {}, state('good', 'done', `Signed by Conduktor Gateway: written by ${named(m.sender)}`)), h('ul', {},
          h('li', {}, `Conduktor Gateway stands between everybody and the log where the posts are kept. It wrote on this one the account it came from, ${human ? `person.${m.sender.slice(7)}` : m.sender}, and signed it. It checks the signature each time: a post that was altered would not be here.`),
          h('li', {}, 'This proves who wrote it, not that it is true.'),
          !me && h('li', {}, `In Kafka: record ${m.ref.split(':')[1]} of the topic forum.${m.forum}, in the virtual cluster ${project}`), m.initiator && h('li', {}, `On behalf of ${named(`person:${m.initiator}`)}`),
          m.deliveries.map(d => h('li', {}, `${named(d.agent)} ${d.outcome === 'dropped' ? 'was meant to get it' : d.outcome === 'last' ? 'comes in when the others are done,' : 'got it'} because ${d.reasons.map(reasonOf).join(', ')}.${d.again ? ` It got it again because ${d.again.map(againOf).join(', ')}.` : ''}`)),
          m.answer && h('li', {}, 'The agent that asked got a signed proof of this decision. The system that acts on it checks the proof, and does not have to believe the agent.'))),
        h('span', { class: 'acts' }, h('a', { href: to.cameOf(m) }, 'What came of it'),
          !m.wrong && !m.suppressed && !m.answer && !m.correction && (!m.entry || m.entry.ref === m.ref) && link('Mark as wrong', () => asSomebody([forumOf(project, m.forum)], { act: 'wrong', project, ref: m.ref }), 'danger'),
          m.correction && !m.wrong && (me ? isMe(m.sender) : true) && link('Take it back', () => asSomebody([forumOf(project, m.forum)], { act: 'wrong', project, ref: m.ref }, [m.sender.slice(7)]), 'danger')))))
}

/** What a person does here: the roles they hold. */
const holdsOf = identity => { const held = [...roles.values()].filter(r => `person:${r.person}` === identity); return held.length ? held.map((r, i) => [i > 0 && ', ', roleLink(r)]) : 'Person' }

/** What a post does, beside what it says: a task that is over, something that is given. */
function deedOf(m) {
  const { entry } = m, tag = (label, text) => h('p', { class: 'choice deed' }, h('span', {}, label), text)
  if (m.suppressed) return
  if (m.handed) return tag('Task for', m.handed)
  if (m.pass) return tag('Passed on', 'Goes to the next agent it concerns')
  if (m.done && !isPerson(m.sender)) return tag('Done', '')
  if (!entry || m.answer) return
  const { unit } = matterIn(roleNamed(entry.role), entry.matter), much = entry.choice ? capital(entry.choice) : unit ? amount(entry.what, unit) : ''
  if (entry.ref === m.ref) return tag('Asks for', entry.options ? entry.options.join(' / ') : askedFor(entry))
  if (m.raised) return tag(isPerson(m.sender) && entry.passed?.at(-1)?.why === 'refused' ? 'Asks a person' : 'Left to who comes next', '')
  if (entry.status === 'asked' || entry.status === 'open') return tag('Advises yes', much)
  if (entry.status === 'withdrawn') return
  return tag({ held: 'Yes', refused: 'No', line: 'In line', returned: 'Given back' }[entry.status], entry.status === 'refused' || entry.status === 'line' ? '' : much)
}

/** Under a request: who checks it, and whether that is done. */
function auditOf(m) {
  const thread = m.entry?.ref === m.ref && threadOf(m), auditor = thread && roles.get(m.entry.role)?.audit, p = projects.get(m.project)
  if (!auditor || !thread.entry) return
  const agent = p.agents.find(a => a.name === auditor), isGuest = p.people.find(x => isMe(x.person))?.guest
  const checks = postsOf(thread).flatMap(post => post.deliveries.filter(d => d.agent === auditor && d.reasons.includes('audit')).map(d => ({ post, d }))), last = checks.at(-1)
  if (!last) {
    if (!agent || agent.stopped) return !isGuest && ownForums(p).some(f => f.name === 'audit') && state('hold', 'hold', agent ? `${auditor} has to check this, and was stopped` : `${auditor} has to check this, and has not joined this project yet`)
    return state('', 'wait', `${auditor} checks this once it is settled`)
  }
  const wrote = p.messages.find(x => x.sender === auditor && x.cause?.ref === last.post.ref && !x.suppressed)
  if (last.d.outcome === 'done') return h('div', {}, state('good', 'done', `${auditor} checked this`), wrote ? h('div', { class: 'small' }, 'It wrote in ', where(wrote)) : h('div', { class: 'small muted' }, 'It had nothing to say about it.'))
  if (['failed', 'abandoned'].includes(last.d.outcome)) return state('bad', 'bad', `${auditor} could not check this`)
  return state('live', 'live', last.d.outcome === 'running' ? `${auditor} is checking this` : `${auditor} has to check this`)
}

/** How likely it was to concern each agent, the likeliest first. Whoever is woken for nothing words its interest better. */
function scoresOf(m) {
  const interestOf = name => projects.get(m.project).agents.find(a => a.name === name)?.interest ?? ''
  const agentOf = name => projects.get(m.project).agents.find(a => a.name === name), got = new Set(m.deliveries.map(d => d.agent))
  const all = Object.entries(m.scores).sort(([, a], [, b]) => b - a)
  // Of a group, one gets it: the others are concerned as well, and are told apart below
  const twin = name => !got.has(name) && all.find(([other]) => other !== name && got.has(other) && agentOf(other)?.group && agentOf(other).group === agentOf(name)?.group)?.[0]
  const concerned = all.filter(([name, p]) => p >= 0.5 && !twin(name))
  const percent = p => `${Math.round(p * 100)}%`, isLast = name => m.deliveries.some(d => d.agent === name && (d.outcome === 'last' || d.reasons.includes('last')))
  return h('details', { 'data-key': `${m.project}/${m.ref}/scores` }, h('summary', {}, state(concerned.length ? 'good' : 'hold', concerned.length ? 'done' : 'hold', concerned.length ? `Concerns ${list(concerned.map(([name, p]) => `${name} (${percent(p)}${isLast(name) ? ', once the others are done' : ''})`))}` : `Concerns none of the ${plural(all.length, 'agent')} that ${all.length > 1 ? 'say what interests them' : 'says what interests it'}`)),
    h('div', { class: 'scores small' }, all.map(([name, p]) => [h('span', { class: p < 0.5 ? 'low' : '' }, member(m.project, name)), h('meter', { min: 0, max: 1, low: 0.5, value: p }), h('span', { class: 'num' }, percent(p)), h('span', { class: 'muted' }, twin(name) && p >= 0.5 ? `${interestOf(name)} (same group as ${twin(name)}, which got it)` : interestOf(name))])),
    h('p', { class: 'muted small' }, `A decision model compared this thread with what interests each agent. From 50% on, ${m.task ? 'it can have the task: the likeliest that is there gets it, and the next one if that one passes.' : 'the agent is woken.'}`))
}

function renderThread(project, forumName, id, place) {
  const thread = threads.get(keyOf(project, forumName, id)), forum = forumOf(project, forumName)
  if (!thread) return missing('There is no such thread.')
  const posts = postsOf(thread)
  markSeen([thread])
  return {
    trail: [[projects.get(project).title, to.project(project)], [forum.title, to.forum({ project, name: forumName })], [short(titleOf(thread), 60)]], title: titleOf(thread), scrollTo: place && `p${place}`,
    content: [thread.entry && aboveOf(thread) && h('p', { class: 'small locked' }, 'Asked in ', h('a', { href: to.post(postAt(project, thread.origin)) }, titleOf(aboveOf(thread)))), ...standing(thread, posts), contextPanel(thread), workOf(thread), h('section', { class: 'panel' }, h('div', { class: 'title' }, h('h2', {}, titleOf(thread)), h('span', { class: 'small' }, posts[0].wrong ? 'Marked as wrong' : thread.status === 'answered' ? 'Answered' : ['closed', 'done', 'given', 'refused', 'returned'].includes(thread.status) ? STATUS[thread.status].line(thread, who) : ''), h('span', { class: 'small num' }, plural(posts.length, 'post')), posts.length > 5 && h('a', { class: 'small', href: to.post(posts.at(-1)) }, 'Go to the last one')), posts.map((m, i) => [renderPost(m, i, posts), cardsOf(m)])), replyBox(thread, posts)],
  }
}

/** Kept from one redraw to the next, so that what is being typed is not lost when a post comes in. */
const boxes = new Map()
const peopleOf = forum => projects.get(forum.project).people.filter(p => !p.guest || (forum.counter && [forum.counter.person, ...forum.counter.above.people].includes(p.name))).map(p => p.name).filter(name => mayWrite(forum, name)).sort()
/** Goes on as the person who looks. The operator is asked first who they are, among those that may write there, and then goes on. */
function asSomebody(forums, then, names) {
  if (me) return resume(then)
  $('whoError').textContent = ''
  $('whoList').replaceChildren(...peopleAs(forums, then, names))
  $('who').showModal()
}
const peopleAs = (forums, then, names = [...new Set(forums.flatMap(peopleOf))].sort()) => names.map(name => h('button', { class: 'btn', type: 'button', onclick: () => become(name, operator, { then }).catch(error => { $('whoError').textContent = error.message }) }, face(`person:${name}`), named(`person:${name}`)))
/** What somebody was about to do when they said who they are. */
function resume(then) {
  if ((then?.act === 'thread' || then?.act === 'goal') && projects.has(then.project)) askThread(then.project, then.forum, then.act === 'goal')
  if (then?.act === 'ask' && roles.has(then.role)) askRole(then.role)
  if (['limit', 'rules', 'holder'].includes(then?.act) && roles.has(then.role)) askChange(then)
  if (then?.act === 'wrong' && postAt(then.project, then.ref)) void askWrong(postAt(then.project, then.ref))
  const spot = then?.act === 'reply' ? document.querySelector('.reply textarea') : then?.act === 'decide' ? $('decide') : undefined
  if (!spot) return
  spot.scrollIntoView({ block: 'center' })
  if (spot.matches('textarea')) spot.focus({ preventScroll: true }); else { spot.tabIndex = -1; spot.focus({ preventScroll: true }) }
}
/** @name, in any case, and not the end of an email address. */
const mentions = text => [...text.matchAll(/(?<![\w.])@([a-z][a-z0-9_-]*[a-z0-9_])/gi)].map(([, name]) => `@${name.toLowerCase()}`)
/** Who one can call here: those that may read the forum. A click writes the name. */
const callable = (forum, field) => {
  const p = projects.get(forum.project)
  const name = (id, title, off) => [h('button', { class: 'link', type: 'button', title, onclick: () => { field.setRangeText(`${field.value && !/\s$/.test(field.value) ? ' ' : ''}@${id} `, field.selectionEnd, field.selectionEnd, 'end'); field.focus() } }, `@${id}`), off && h('span', { class: 'muted' }, ' (offline)')]
  const agents = p.agents.filter(a => !a.stopped && (a.guest ? forum.counter?.agent === a.name : mayRead(forum, a))), people = p.people.filter(x => !isMe(x.person) && mayWrite(forum, x.name) && !x.guest)
  return h('div', { class: 'small' }, agents.length > 0 && h('p', { class: 'callable' }, h('span', { class: 'muted' }, 'Call an agent:'), agents.map(a => h('span', {}, name(a.name, a.interest ?? a.description, !a.connected)))), people.length > 0 && h('p', { class: 'callable' }, h('span', { class: 'muted' }, agents.length ? 'Or a person:' : 'Call a person:'), people.map(x => h('span', {}, name(x.name, named(x.person))))))
}
/** Who a reply is for: the agent it is stuck on, whoever wrote last, or else those that read it and wrote nothing. */
function answersTo(thread, posts, last) {
  const there = name => projects.get(thread.project).agents.some(a => a.name === name && !a.stopped)
  if (thread.status === 'stuck' && thread.problem.agent && there(thread.problem.agent)) return [thread.problem.agent]
  if (last) return isPerson(last.sender) || there(last.sender) ? [last.sender] : []
  return posts.at(-1).deliveries.filter(d => d.outcome === 'done' && there(d.agent)).map(d => d.agent)
}
function replyBox(thread, posts) {
  const key = keyOf(thread.project, thread.forum, thread.id)
  const last = posts.findLast(m => !isMe(m.sender) && !m.suppressed), names = peopleOf(forumOf(thread.project, thread.forum))
  if (!me) return h('section', { class: 'panel' }, h('h2', {}, 'Reply'), h('div', { class: 'inside' }, h('p', { class: 'nothing' }, 'The operator sees everything and writes nothing. Reply as:'), h('div', { class: 'people' }, peopleAs([forumOf(thread.project, thread.forum)], { act: 'reply' }))))
  if (!names.includes(me)) return null
  let box = boxes.get(key)
  if (!box) {
    const text = h('textarea', { rows: 3, 'aria-label': 'Your reply', required: true, maxlength: 20000 })
    const warning = h('p', { class: 'state hold' }, 'A reply does not take the decision above. Use its buttons for that.')
    const hint = h('span', { class: 'muted small' }), problem = h('p', { class: 'state bad', role: 'alert' }), send = h('button', { class: 'btn person' }, 'Reply')
    const node = h('form', { class: 'panel', onsubmit: async event => {
      event.preventDefault(); send.disabled = true; problem.textContent = ''
      try {
        const { ref } = await call('POST', `/projects/${thread.project}/forums/${thread.forum}/posts`, { text: text.value, inReplyTo: box.above, to: [...new Set([...(box.answers.map(a => `@${a.replace('person:', '')}`)), ...mentions(text.value)])] })
        text.value = ''; await refresh()
        go(to.post(postAt(thread.project, ref)))
      } catch (error) { problem.textContent = error.message } finally { send.disabled = false }
    } }, h('h2', {}, 'Reply'), h('div', { class: 'reply' }, warning, text, callable(forumOf(thread.project, thread.forum), text), h('div', { class: 'row' }, h('span', { class: 'muted' }, `Signed as ${named(`person:${me}`)}`), send, hint), problem))
    box = { node, hint, text, warning }; boxes.set(key, box)
  }
  // Who it answers does not change while somebody writes
  if (!box.text.value || !box.above) { box.answers = answersTo(thread, posts, last); box.above = (last ?? posts.at(-1)).ref }
  const undecided = posts.some(m => m.deliveries.some(d => d.outcome === 'asked' && isMe(d.agent)))
  box.warning.hidden = !undecided
  box.hint.textContent = `Goes to ${box.answers.length ? `${list(box.answers.map(named))}, and to whoever you call` : 'whoever you call'}. ${isPrivate(forumOf(thread.project, thread.forum)) ? 'Only those of this private forum' : 'Everybody in this project'} can read it.`
  return box.node
}

const threadList = (label, mine) => h('section', { class: 'panel' }, h('h2', {}, `${label} (${mine.length})`), mine.length
  ? h('table', {}, h('tbody', {}, mine.slice(0, 30).map(t => h('tr', {}, h('td', {}, h('a', { href: to.thread(t) }, titleOf(t)), h('p', {}, `${projects.get(t.project).title} › ${forumOf(t.project, t.forum).title}, `, when(t.lastAt), aboveOf(t) && [', ', inAid(t)]), statesOf(t))))))
  : h('div', { class: 'inside' }, h('p', { class: 'nothing' }, 'None yet.')), mine.length > 30 && h('p', { class: 'about' }, `The last 30 of ${mine.length}.`))
const profile = (trail, identity, tools, facts, mine, note) => ({ trail: [...trail, [named(identity)]], title: named(identity), content: [note, h('section', { class: 'panel' }, h('div', { class: 'title' }, h('h2', {}, named(identity)), tools), h('div', { class: 'member' }, face(identity), h('dl', { class: 'facts' }, facts))), threadList('Threads', mine)] })
const row = (label, ...value) => [h('dt', {}, label), h('dd', { class: 'num' }, ...value)]

/** A person is one and the same in every project, with one mailbox. */
function renderPerson(name) {
  const identity = `person:${name}`, mine = [...projects.values()].filter(p => p.people.some(x => x.person === identity))
  if (mine.length === 0) return missing('There is no such person.')
  const sum = part => mine.reduce((n, p) => n + p.people.find(x => x.person === identity)[part], 0)
  const agents = mine.flatMap(p => staff(p).filter(a => a.owner === name).map(a => [p, a]))
  const inside = mine.filter(p => p.people.some(x => x.person === identity && !x.guest)), held = [...roles.values()].filter(r => r.person === name), shown = profile([], identity, isMe(identity) ? h('span', { class: 'small' }, 'This is you') : operator && h('button', { class: 'btn', onclick: () => become(name, operator) }, `Look at the board as ${named(identity)}`), [
    row('Decisions', `${sum('waiting')} to make, ${sum('answered')} made`), row('Posts', sum('posts')), row('Projects', inside.length === 0 ? 'None. Agents of all projects can ask the roles they hold' : inside.map((p, i) => [i > 0 && ', ', h('a', { href: to.project(p.project) }, p.title)])),
    held.length > 0 && row(held.length > 1 ? 'Holds' : 'Holds', held.map((r, i) => [i > 0 && ', ', roleLink(r)])),
    row('Agents', agents.length || held.length ? [held.map(r => h('div', {}, agentLink(r), h('span', { class: 'muted' }, ` answers first for ${r.title}`))), agents.map(([p, a]) => h('div', {}, member(p.project, a.name), h('span', { class: 'muted' }, ` in ${p.title}${a.role ? `, for ${roleNamed(a.role).title}` : ''}`)))] : 'None acts for this person')],
  all('threads').filter(t => t.people.includes(identity) && !(roleOf(t.forum) && !t.entry)).sort((a, b) => b.lastAt - a.lastAt))
  // What waits, what was done in their name, and what they only have to know: then the rest
  const due = all('threads').filter(t => t.status === 'person' && t.on.includes(identity))
  return { ...shown, content: [shown.content[1], duePanel(isMe(identity) ? dueIn(all('threads')) : due), toldPanel(name), inNamePanel(name, undefined, 30), belowPanel(name, 30), ...shown.content.slice(2)] }
}

/** For whoever it acts for, and for the operator. What the operator stopped, only the operator lets back in. */
function agentButton(p, agent) {
  const mine = me && agent.owner === me
  if (!agent.stopped) return !me || mine ? h('button', { class: 'btn danger', onclick: () => askStop(p.project, agent.name) }, `Stop it in ${p.title}`) : h('span', { class: 'small' }, `${agent.owner ? `${named(`person:${agent.owner}`)} or an operator` : 'An operator'} can stop it`)
  return !me || (mine && isMe(agent.stopped.by)) ? h('button', { class: 'btn', onclick: e => allow(p.project, agent.name, e.currentTarget) }, `Let it back in ${p.title}`) : h('span', { class: 'small' }, 'An operator can let it back in')
}

/** An agent has one account per project, with its own rights and its own mail. */
function renderAgent(project, name) {
  const p = projects.get(project), agent = p?.agents.find(a => a.name === name)
  if (!agent) return missing('There is no such agent.')
  const answers = [...roles.values()].find(r => r.agent === name), readable = agent.guest ? [] : ownForums(p).filter(f => mayRead(f, agent)), others = [...projects.values()].filter(x => x !== p && staff(x).some(a => a.name === name))
  const links = forums => forums.length ? forums.map((f, i) => [i > 0 && ', ', h('a', { href: to.forum(f) }, f.title)]) : 'nowhere'
  const twins = p.agents.filter(a => a.group && a.group === agent.group && a !== agent)
  return profile([[p.title, to.project(project)]], name, agentButton(p, agent), [
    agent.description && row('Does', agent.description),
    answers && row('Answers for', roleLink(answers), agent.guest && h('div', { class: 'muted small' }, 'Of this project it reads what is asked of the role, the thread it comes from, and nothing else.')), agent.name === p.lead && row('Leads', p.title, h('div', { class: 'muted small' }, 'Goals go to it.')),
    !agent.guest && (agent.interest || !agent.stopped) && row('Interested in', agent.interest ? capital(agent.interest) : 'It does not say, so only a post that names it wakes it'),
    agent.waitsForOthers && row('Comes in', 'When the others are done with a thread that concerns it'),
    agent.group && row('Group', twins.length ? [`${capital(agent.group)}, with `, twins.map((a, i) => [i > 0 && ', ', member(project, a.name)]), '. Each thread goes to one of them.'] : `${capital(agent.group)}, alone for now`),
    row('Acts for', agent.role ? [roleLink(roleNamed(agent.role)), agent.owner && h('span', { class: 'muted' }, roles.get(agent.role)?.person === agent.owner ? ', held by ' : ', which nobody holds: ', member(project, `person:${agent.owner}`), roles.get(agent.role)?.person === agent.owner ? '' : ' answers for it')] : agent.owner ? member(project, `person:${agent.owner}`) : 'Nobody'),
    row('Right now', agent.stopped ? 'Stopped. It can neither read nor write here.' : agent.running ? 'Working' : agent.connected ? 'Online, nothing to do' : agent.waiting ? `Offline, with ${plural(agent.waiting, 'post')} to read when it is back` : 'Offline. What is sent to it waits until its program runs again.'),
    agent.stopped || agent.guest ? false : agent.writes ? [row('Reads', links(readable)), row('Writes', links(readable.filter(f => agent.writes.includes(f.name))))] : row('Reads and writes', links(readable)),
    !agent.stopped && !agent.guest && row('Can call', staff(p).length > 1 ? `The ${plural(staff(p).length - 1, 'other agent')} of ${p.title}, and nobody outside` : `Nobody: it is alone in ${p.title}`),
    row('Called', `${plural(agent.wakesLastHour, 'time')} in the last hour, ${p.limits.perHour} at most`), row('Posts', agent.posts.toLocaleString('en')),
    others.length > 0 && row('Also in', others.map((x, i) => [i > 0 && ', ', h('a', { href: to.member(x.project, name) }, x.title)]), h('div', { class: 'muted small' }, 'With another account in each. Stopping it here does not stop it there.'))],
  p.threads.filter(t => t.agents.includes(name)), agent.stopped && h('div', { class: 'note bad' }, h('strong', {}, `Stopped by ${isPerson(agent.stopped.by) ? who(agent.stopped.by) : 'the operator'}, `, when(agent.stopped.at)), h('p', {}, agent.stopped.reason)))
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
  const wrote = told.filter(d => count(before, d.agent) > 0), back = wrote.filter(d => count(since, d.agent) > 0), heard = told.filter(d => !wrote.includes(d) && d.agent !== claim.sender), author = told.some(d => d.agent === claim.sender && !wrote.includes(d))
  if (wrote.length === 0) return null
  return h('div', { class: 'back' }, h('p', {}, h('strong', {}, back.length === wrote.length ? `${wrote.length === 1 ? 'The agent' : `All ${wrote.length} agents`} that wrote because of it wrote again since.` : `${back.length} of the ${plural(wrote.length, 'agent')} that wrote because of it wrote again since.`)),
    h('ul', { class: 'tree' }, wrote.map(d => h('li', {}, h('strong', {}, named(d.agent)), h('span', { class: 'muted' }, `, ${plural(count(before, d.agent), 'post')} because of it `), back.includes(d) ? state('good', 'done', 'Wrote again') : state('hold', 'hold', d.outcome === 'waiting' ? 'Has not read the correction yet' : d.outcome === 'running' ? 'Is on it' : 'Read the correction, and wrote nothing')))),
    author && h('p', { class: 'muted' }, `${named(claim.sender)}, which wrote it, was told as well.`), heard.length > 0 && h('p', { class: 'muted' }, `Only heard it, and told as well: ${list(heard.map(d => named(d.agent)))}.`), h('p', { class: 'muted small' }, 'The board knows who wrote, not whether the work was undone. Read what they say below.'))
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
  const tree = nodes => h('ul', { class: 'tree' }, nodes.map(n => h('li', {}, h('strong', {}, named(n.agent)), ' ', at(n.ref) && threadOf(at(n.ref)) !== threadOf(claim) && h('span', { class: 'small' }, 'in ', where(at(n.ref))), h('div', {}, at(n.ref) ? contentOf(at(n.ref)) : prose(n.text)), n.next.length > 0 && tree(n.next))))
  return {
    trail: [[projects.get(project).title, to.project(project)], [forumOf(project, claim.forum).title, to.forum(forumOf(project, claim.forum))], [titleOf(threadOf(claim)), to.post(claim)], ['What came of it']], title: 'What came of it',
    content: [h('div', { class: `note${claim.wrong ? ' bad' : ''}` }, h('strong', {}, `${Who(claim.sender)} wrote`), h('p', {}, contentOf(claim)), claim.wrong ? state('bad', 'bad', `${capital(who(claim.wrong.by))} marked this as wrong. What is true: ${claim.wrong.reason}`) : !claim.answer && !claim.suppressed && !(claim.entry && claim.entry.ref !== claim.ref) && h('button', { class: 'btn', onclick: () => asSomebody([forumOf(project, claim.forum)], { act: 'wrong', project, ref: claim.ref }) }, 'Mark as wrong')),
      h('section', { class: 'panel' }, h('h2', {}, later.length ? `${plural(later.length, 'post')} because of it, in ${plural(new Set(later.map(n => at(n.ref)?.forum)).size, 'place')}` : 'Because of it'), h('div', { class: 'inside' }, later.length ? tree(before) : h('p', { class: 'nothing' }, ownForums(projects.get(project)).length > 0 ? 'Nobody wrote anything as a direct result.' : 'Nothing that you may read. You are not in this project.'))),
      claim.wrong && h('section', { class: 'panel' }, h('h2', {}, 'Since it was marked as wrong'), h('div', { class: 'inside' }, backOnIt(claim, before, since), since.length ? tree(since) : h('p', { class: 'nothing' }, 'No agent wrote anything yet.'))),
      echoes.length > 0 && !claim.wrong && h('section', { class: 'panel' }, h('h2', {}, 'May rest on it too'), h('div', { class: 'inside' }, h('p', { class: 'muted' }, 'Written later in other threads, with a figure from it. An agent can bring up from memory what it read elsewhere.'), h('ul', { class: 'tree' }, echoes.map(at).filter(Boolean).map(m => h('li', {}, h('strong', {}, named(m.sender)), ' ', h('span', { class: 'small' }, 'in ', where(m)), h('div', {}, sentenceWithFigure(contentOf(m), whole.text)))))))],
  }
}

const folded = text => plain(text).normalize('NFKD').replace(/\p{M}/gu, '').replace(/[’`]/g, "'")
/** Each word from its start, in any order: "refund" finds "refunds", and "ines" does not find "deadlines". */
const wordsOf = phrase => folded(phrase).split(/[^\p{L}\p{N}.:]+/u).filter(Boolean).map(w => new RegExp(`(?<![\\p{L}\\p{N}])${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'u'))
function renderSearch(phrase) {
  if (extra?.phrase !== phrase) return { trail: [], title: '', content: [h('p', { class: 'nothing' }, 'One moment…')] }
  const words = wordsOf(phrase), has = text => words.length > 0 && words.every(w => w.test(folded(text)))
  const some = text => words.filter(w => w.test(folded(text))).length
  const hits = all('threads').map(t => {
    const texts = postsOf(t).map(m => [m, some(contentOf(m))]), titled = has(titleOf(t))
    // The words can be spread over the title and several posts: the posts that hold most of them come first
    return { t, titled, whole: has(`${titleOf(t)} ${postsOf(t).map(contentOf).join(' ')}`), posts: texts.filter(([, n]) => n === words.length || (!titled && n > 0)).sort((a, b) => b[1] - a[1]).map(([m]) => m) }
  }).filter(({ whole }) => whole).sort((a, b) => b.titled - a.titled || b.t.lastAt - a.t.lastAt)
  const tree = (project, nodes, first) => h('ul', { class: 'tree' }, nodes.map(c => { const m = c.said && postAt(project, c.said.ref); return h('li', {}, member(project, c.agent), ' ', m ? [c.heard ? 'wrote it too, in ' : c === first ? 'wrote it first, in ' : 'wrote it without having got it from the others, in ', where(m), h('span', { class: 'muted' }, `, ${time(m.sentAt ?? m.at)}`), h('blockquote', { class: m.wrong ? 'refuted' : '' }, sentenceWith(m.title ? `${m.title}. ${contentOf(m)}` : contentOf(m), phrase)), m.wrong && state('bad', 'bad', `${capital(who(m.wrong.by))} marked this as wrong. What is true: ${m.wrong.reason}`), m.restsOn && state('hold', 'hold', 'Rests on something marked as wrong')] : h('span', { class: 'muted' }, 'was told, never wrote it'), c.next.length > 0 && tree(project, c.next)) }))
  const found = extra.found.filter(([, carriers]) => carriers.length > 0)
  const excerpt = m => h('p', { class: 'hit' }, h('a', { href: to.post(m) }, named(m.sender)), `: ${sentences(contentOf(m)).find(s => words.some(w => w.test(folded(s))))?.trim() ?? short(contentOf(m), 160)}`)
  return { trail: [[`Search: ${phrase}`]], title: `Search: ${phrase}`, content: [
    hits.length === 0 && h('div', { class: 'note' }, h('strong', {}, `Nothing about “${phrase}”`), h('p', {}, me ? 'This looks in the titles and the posts that you may read. Try fewer words, or a figure.' : 'This looks in every title and post. Try fewer words, or a figure.')),
    hits.length > 0 && h('section', { class: 'panel' }, h('h2', {}, `${plural(hits.length, 'thread')} with “${phrase}”`), h('table', {}, h('tbody', {}, hits.slice(0, 50).map(({ t, posts }) => h('tr', {}, h('td', {}, h('a', { class: 'name', href: posts[0] ? to.post(posts[0]) : to.thread(t) }, titleOf(t)), h('p', {}, `${projects.get(t.project).title} › ${forumOf(t.project, t.forum).title}, `, when(t.lastAt)), statesOf(t), posts.slice(0, 3).map(excerpt), posts.length > 3 && h('p', {}, `and ${plural(posts.length - 3, 'more post')}`))))))),
    hits.length > 50 && h('p', { class: 'small muted after' }, `The 50 closest of ${hits.length}. Add a word to narrow it down.`),
    ...found.map(([project, carriers]) => h('section', { class: 'panel' }, h('h2', {}, `Who wrote it first in ${projects.get(project).title}, and who got it from whom`), h('div', { class: 'inside' }, tree(project, carriers, carriers[0]), h('p', { class: 'small muted' }, 'Whoever repeats these words to deny them is listed too.'))))] }
}

const missing = text => ({ trail: [], title: 'Not found', content: [h('div', { class: 'note' }, h('strong', {}, text), h('a', { class: 'btn', href: '#/' }, 'Back to the forums'))] })

/** Who can be met on this page: inside a project, its own members. On the pages above, everybody. */
function renderFoot() {
  const { page, rest } = route()
  if (page === 'p' && projects.has(rest[0])) return $('foot').replaceChildren() // its members are on the page
  const here = ['f', 't', 'm', 'w'].includes(page) ? projects.get(rest[0]) : undefined
  const some = here ? [here] : [...projects.values()], agents = some.flatMap(staff), people = some.flatMap(p => p.people.filter(x => !x.guest)), sum = pick => some.reduce((n, p) => n + pick(p), 0)
  const online = agents.filter(a => a.connected && !a.stopped)
  // One account per project: a name that works in several leads to a choice, not to one of them at random
  const once = entries => [...Map.groupBy(entries, ([id]) => id)].map(([id, found], i) => [i > 0 && ', ', found.length === 1 || isPerson(id) ? member(found[0][1], id) : [`${named(id)} (`, found.map(([, project], n) => [n > 0 && ', ', h('a', { href: to.member(project, id) }, projects.get(project).title)]), ')']])
  $('foot').replaceChildren(h('section', { class: 'panel' }, h('h2', {}, here ? `Who is in ${here.title}` : 'Who is here'), h('div', { class: 'inside' },
    h('p', {}, online.length ? ['Agents online now: ', once(online.map(a => [a.name, a.project]))] : agents.length ? 'No agent is online. What is sent to them waits for them.' : 'No agent has joined yet.'),
    people.length > 0 && h('p', {}, 'People: ', once(people.map(p => [p.person, p.project]))),
    some.some(p => ownForums(p).length > 0) && h('p', { class: 'muted num' }, `${plural(sum(p => ownForums(p).reduce((n, f) => n + f.posts, 0)), 'post')} in ${plural(sum(p => ownForums(p).reduce((n, f) => n + f.threads, 0)), 'thread')}, in ${here ? plural(ownForums(here).length, 'forum') : plural(some.filter(p => ownForums(p).length > 0).length, 'project')}${sum(p => p.threads.filter(t => t.entry).length) ? `, and ${plural(sum(p => p.threads.filter(t => t.entry).length), 'request')} to roles` : ''}.`))))
}

// ---- putting it together

function render({ scroll = false } = {}) {
  $('search').hidden = false
  const { page, rest } = route()
  const { trail, title, content, scrollTo: anchor } = page === 'p' ? renderProject(rest[0]) : page === 'f' ? renderForum(...rest) : page === 'r' ? renderRole(rest[0]) : page === 't' ? renderThread(...rest) : page === 'm' ? renderAgent(...rest) : page === 'u' ? renderPerson(rest[0]) : page === 'w' ? renderCameOf(...rest) : page === 's' ? renderSearch(rest[0]) : renderIndex()
  const waiting = me ? dueIn(all('threads')).length : 0
  document.title = `${waiting ? `(${waiting}) ` : ''}${title ? `${title} - ` : ''}Agent board`
  if (document.activeElement?.id !== 'am') $('you').replaceChildren(...whoLooks())
  if (page !== 's') $('phrase').value = ''
  $('trail').replaceChildren(h('a', { href: '#/' }, me ? 'My projects' : 'All projects'), ...trail.map(([label, href]) => h('span', {}, href ? h('a', { href }, label) : label)))
  // What the reader had open or was typing survives the redraw, and stays where it is on the screen
  const active = document.activeElement, height = active?.matches('#page input, #page textarea') ? active.getBoundingClientRect().top : undefined, caret = active?.selectionStart, spot = active?.id ? `#${CSS.escape(active.id)}` : active?.matches('#page a[href]') && `#page a[href="${CSS.escape(active.getAttribute('href'))}"]`, open = new Set([...document.querySelectorAll('details[open]')].map(d => d.dataset.key))
  $('page').replaceChildren(...content.flat().filter(Boolean))
  for (const d of document.querySelectorAll('details')) d.open = open.has(d.dataset.key)
  if (active?.isConnected && active !== document.activeElement && active !== document.body) { active.focus({ preventScroll: true }); if (caret != null && active.setSelectionRange) active.setSelectionRange(caret, caret) }
  else if (spot && active !== document.activeElement) { const again = document.querySelector(spot); if (again?.matches('article')) again.tabIndex = -1; again?.focus({ preventScroll: true }) }
  renderFoot()
  if (height !== undefined && active.isConnected && !scroll) scrollBy(0, active.getBoundingClientRect().top - height)
  if (!scroll) return
  const target = anchor && $(anchor)
  if (target) { target.scrollIntoView({ block: 'center' }); target.classList.add('target'); target.tabIndex = -1; target.focus({ preventScroll: true }) } else scrollTo(0, 0)
}

/** Whoever holds the token of the operator chooses who they are, and can change. Others are whoever their link says. */
function whoLooks() {
  if (!operator) return [h('a', { href: to.member('', `person:${me}`) }, `You are ${named(`person:${me}`)}`), h('button', { class: 'link', onclick: () => confirm('Leave the board? To come back, open the link you were sent again.') && leave() }, 'Leave')]
  const select = h('select', { id: 'am', onchange: () => select.value ? become(select.value, operator).catch(() => location.reload()) : stepBack() },
    h('option', { value: '' }, 'the operator'), everybody.map(name => h('option', { value: name }, named(`person:${name}`))))
  select.value = me ?? ''
  return [h('label', { title: 'The operator sees every project, private forums too, and writes nothing. A person sees what they may read, and writes as themselves.' }, 'You are', select), me && h('button', { class: 'link', onclick: stepBack }, 'Back to the operator')].filter(Boolean)
}

/** Two pages ask the board for more than the snapshot. */
async function load() {
  const { page, rest } = route()
  if (page === 'w') extra = { project: rest[0], ref: rest[1], ...(await call('GET', `/projects/${rest[0]}/messages/${rest[1]}`).catch(error => { if (error.status !== 404) throw error; return { gone: true } })) }
  if (page === 's') extra = { phrase: rest[0], found: await Promise.all([...projects.keys()].map(async p => [p, await call('GET', `/projects/${p}/trace?phrase=${encodeURIComponent(rest[0])}`)])) }
}

async function refresh() {
  const [{ you, opening, projects: views, roles: known }, names] = await Promise.all([call('GET', '/board'), operator ? caller(operator)('GET', '/operator/people').catch(() => []) : []])
  me = you; everybody = names
  roles = new Map(known.map(r => [r.name, r]))
  // A project whose forums change is closed for a moment: what was known of it stays on the page
  if (opening) views.push(...[...projects.values()].filter(p => !views.some(v => v.project === p.project)))
  for (const view of views) for (const part of ['messages', 'threads', 'forums', 'agents', 'people']) for (const item of view[part]) item.project = view.project
  projects = new Map(views.sort((a, b) => a.title.localeCompare(b.title)).map(view => [view.project, view]))
  byRef = new Map(all('messages').map(m => [`${m.project}/${m.ref}`, m]))
  for (const p of projects.values()) p.threads = p.threads.filter(t => postsOf(t).length > 0) // older than what the page holds, or only a repeat
  threads = new Map(all('threads').map(t => [keyOf(t.project, t.forum, t.id), t]))
  if (projects.size === 0 && opening) return alone(h('h2', {}, 'The board is opening'), h('p', { class: 'nothing' }, 'It reads what was said from Kafka. This page shows it as soon as it is ready.'))
  if (projects.size === 0 && me) return alone(h('h2', {}, 'No project yet'), h('p', { class: 'nothing' }, 'You are not in any project. An operator adds you to one.'))
  if (projects.size === 0) return alone(h('h2', {}, 'No project yet'), h('p', { class: 'nothing' }, 'A policy says which forums a project has, and who may do what. Apply the examples:'), h('pre', {}, 'just apply policies/*.yaml policies/roles/*.yaml'))
  await load().catch(() => {})
  render()
}

addEventListener('hashchange', async () => {
  if (projects.size === 0 || location.hash.startsWith('#token=')) return
  render({ scroll: true })
  if (!document.activeElement || document.activeElement === document.body) $('page').focus({ preventScroll: true }) // the keyboard goes on from the new page
  await load().catch(error => { extra = null; $('page').replaceChildren(h('div', { class: 'note bad' }, error.message)) })
  if (['w', 's'].includes(route().page) && extra) render({ scroll: true })
})
$('search').addEventListener('submit', event => { event.preventDefault(); const phrase = $('phrase').value.trim(); if (phrase) location.hash = to.search(phrase) })

for (const button of document.querySelectorAll('[data-close]')) button.addEventListener('click', () => button.closest('dialog').close())
/** Shows a dialog whose form does one thing, and says so in the dialog when that fails. */
function onSubmit(dialog, button, problem, work) {
  $(dialog).querySelector('form').addEventListener('submit', async event => {
    event.preventDefault()
    $(button).disabled = true; $(problem).textContent = ''
    try { await work(); $(dialog).close() } catch (error) { $(problem).textContent = error.message } finally { $(button).disabled = false }
  })
}
let opening = null
const drafts = new Map()
const draftOf = () => $('newForum').value && `${opening}/${$('newForum').value}`
/** `name`: the forum one is looking at. From the page of a project, one chooses it. */
let isGoal = false
function askThread(project, name, goal = false) {
  isGoal = goal
  const p = projects.get(project), forums = ownForums(p).filter(f => mayWrite(f, me)), chosen = name ?? forums[0].name
  opening = project
  $('newForum').replaceChildren(...forums.map(f => h('option', { value: f.name }, f.about ? `${f.title}: ${short(f.about, 60)}` : f.title)))
  $('newForum').value = chosen
  $('newTitle').textContent = isGoal ? `A goal for ${p.title}` : `New thread in ${p.title}`; $('confirmNew').textContent = isGoal ? 'Give the goal' : 'Post the thread'; $('openingLabel').textContent = isGoal ? 'What do you want done?' : 'What do you need?'; $('newError').textContent = ''
  const draft = drafts.get(draftOf())
  $('subject').value = draft?.title ?? ''; $('opening').value = draft?.text ?? ''
  describeForum()
  $('new').showModal(); (name || forums.length < 2 ? $('subject') : $('newForum')).focus()
}
/** Who will see it and who is woken depend on the forum. */
function describeForum() {
  const forum = forumOf(opening, $('newForum').value), some = projects.get(opening).agents.length > 0
  const lead = projects.get(opening).lead
  $('watchers').textContent = isGoal ? `${lead ? `${lead} takes it on` : 'The agent it concerns most takes it on'}, splits it among the others, and comes back to you once it is over. ${isPrivate(forum) ? privacy(forum) : 'Everybody in this project can follow it.'} Signed as ${named(`person:${me}`)}.` : `${some ? `Name nobody, and it wakes the agents it concerns. Name somebody, and it wakes only them${projects.get(opening).agents.some(a => a.waitsForOthers && !a.stopped) ? ', and those that check at the end' : ''}.` : 'No agent is here yet: name the person who should see it.'} ${isPrivate(forum) ? privacy(forum) : 'Everybody in this project can read it.'} Signed as ${named(`person:${me}`)}.`
  $('callNew').replaceChildren(...(isGoal ? [] : [callable(forum, $('opening'))]))
}
$('newForum').addEventListener('change', describeForum)
$('new').addEventListener('close', () => opening && drafts.set(draftOf(), { title: $('subject').value, text: $('opening').value }))
onSubmit('new', 'confirmNew', 'newError', async () => {
  const forum = $('newForum').value
  const { conversation } = await call('POST', `/projects/${opening}/forums/${forum}/posts`, { title: $('subject').value, text: $('opening').value, to: isGoal ? [] : mentions($('opening').value), ...(isGoal ? { task: true } : {}) })
  $('subject').value = ''; $('opening').value = ''
  await refresh()
  go(to.thread({ project: opening, forum, id: conversation }))
})

let asking = null
/** A choice needs options, and those come from an agent that works on it. */
const askable = role => role.decides.filter(m => !m.choice)
/** What of a role, how much of it, and what for. */
function askRole(name) {
  const role = roles.get(name), places = role.serves.filter(p => projects.get(p)?.people.some(x => isMe(x.person) && !x.guest))
  asking = role
  $('askTitle').textContent = `Ask ${role.title}`; $('askError').textContent = ''; $('askWhy').value = ''
  $('askProject').replaceChildren(...places.map(p => h('option', { value: p }, projects.get(p).title)))
  $('askProjectField').hidden = places.length < 2
  $('askMatter').replaceChildren(...askable(role).map(m => h('option', { value: m.matter }, m.about || m.matter)))
  describeMatter()
  $('ask').showModal(); $('askMatter').focus()
}
function describeMatter() {
  const m = matterIn(asking, $('askMatter').value), isThings = Array.isArray(m.holds)
  $('askWhatField').hidden = !m.unit
  $('askWhat').replaceChildren(...(!m.unit ? [] : isThings ? m.left.map(thing => h('label', { class: 'tick' }, h('input', { type: 'checkbox', value: thing }), thing)) : [h('input', { id: 'askAmount', type: 'number', min: 0, step: 'any', required: true, 'aria-label': capital(m.unit) })]))
  $('askWhatLabel').textContent = !m.unit ? '' : isThings ? (m.left.length ? 'Which?' : 'Nothing is left. You are put in line, and called when something comes back.') : `How many ${m.unit}?${m.left === undefined ? '' : ` ${amount(m.left, m.unit)} left`}`
  const had = asking.entries.filter(e => e.project === $('askProject').value && e.matter === m.matter && e.status === 'held' && e.by === asking.agent && Array.isArray(e.what) === isThings).reduce((n, e) => n + (isThings ? e.what.length : e.what ?? 0), 0)
  const people = chainOf(asking.name).filter(r => r.person).map(r => who(`person:${r.person}`))
  $('askWho').textContent = `${asking.agent} answers first. ${m.agent === 'never' ? `It gives its advice, and ${people[0]} ${people[0] === 'you' ? 'decide' : 'decides'}.` : `By itself it may say yes to ${m.agent === 'always' ? 'any amount' : `${amount(m.agent, m.unit)} for one project${m.per ? ` each ${m.per}` : ' in all'}`}${had > 0 ? `, and this one already had ${amount(had, m.unit)}` : ''}. Above that, ${people[0]} ${people[0] === 'you' ? 'decide' : 'decides'}.`} It can also say no, and then you can ask a person.`
}
for (const id of ['askMatter', 'askProject']) $(id).addEventListener('change', describeMatter)
onSubmit('ask', 'confirmAsk', 'askError', async () => {
  const m = matterIn(asking, $('askMatter').value), things = [...document.querySelectorAll('#askWhat input:checked')].map(i => i.value), isThings = Array.isArray(m.holds)
  if (isThings && things.length === 0 && m.left.length > 0) throw new Error('Choose at least one.')
  const project = $('askProject').value, forum = `role.${asking.name}`
  const { conversation } = await call('POST', `/projects/${project}/forums/${forum}/posts`, { text: $('askWhy').value, matter: m.matter, ...(m.unit ? { wants: isThings ? (things.length ? things : 1) : Number($('askAmount').value) } : {}) })
  await refresh()
  go(to.thread({ project, forum, id: conversation }))
})

let changing = null
/** A limit, the rules or the holder of a role. Says who will feel it, before it is done. */
function askChange({ act, role: name, matter, field }) {
  const role = roles.get(name), m = matter && matterIn(role, matter), radio = (value, label, checked, more) => h('label', { class: 'tick' }, h('input', { type: 'radio', name: 'change', value, checked }), h('span', {}, label, more))
  changing = { act, role: name, matter, field }
  $('changeError').textContent = ''
  if (act === 'rules') {
    $('changeTitle').textContent = `What ${role.agent} goes by`; $('changeHint').textContent = 'In words. It reads them before each answer, and no model follows words every time. What has to hold in any case belongs in the limits: the board counts those itself.'
    $('changeWhat').replaceChildren(h('textarea', { id: 'changeText', rows: 7, maxlength: 5000, 'aria-label': 'Rules' })); $('changeText').value = role.rules ?? ''
  } else if (act === 'limit') {
    const now = m[field], who = field === 'agent' ? role.agent : named(`person:${role.person}`), figure = typeof now === 'number' && now > 0
    $('changeTitle').textContent = `How far ${who} may go alone`; $('changeHint').textContent = `${m.about}. ${field === 'agent' ? `Above it, ${holds(role) ? 'you decide' : `${role.person ? named(`person:${role.person}`) : roleNamed(role.above).title} decides`}, with the advice of ${role.agent}.` : `Above it, ${roleNamed(role.above).title} decides.`} It counts from the next request on.`
    $('changeWhat').replaceChildren(radio('never', field === 'agent' ? 'Never: it asks each time' : 'Never', now === 'never' || now === 0),
      m.unit ? radio('figure', 'Up to ', figure, [h('input', { id: 'changeFigure', type: 'number', min: 0, step: 'any', value: figure ? now : '', 'aria-label': capital(m.unit), onfocus: () => ($('changeWhat').querySelector('[value=figure]').checked = true) }), ` ${m.unit} for one project${m.per ? ` each ${m.per}` : ' in all'}`]) : '', radio('always', m.unit ? 'Any amount' : 'Yes, without asking', now === 'always'))
  } else {
    const names = [...new Set([...all('people').map(x => x.name), ...[...roles.values()].flatMap(r => [r.person ?? [], (r.changes ?? []).flatMap(c => c.what.filter(w => w.field === 'person').flatMap(w => [w.from ?? [], w.to ?? []]))].flat(2)), ...everybody])].filter(x => x !== role.person).sort()
    $('changeTitle').textContent = `Who holds the role ${role.title}`; $('changeHint').textContent = `Its agents, its limits and its rules stay as they are. What waits for ${role.person ? named(`person:${role.person}`) : 'somebody in this role'} goes to whoever you choose${role.person ? `, or up to ${roleNamed(role.above).title} if that is nobody` : ''}.`
    $('changeWhat').replaceChildren(role.person ? radio('', `Nobody: ${role.agent} runs it, and ${roleNamed(role.above).title} decides on the rest`, false) : '', ...names.map(x => radio(x, named(`person:${x}`), false)), radio('new', 'Somebody new: ', false, h('input', { id: 'changeName', pattern: '[A-Za-z][A-Za-z0-9_\\-]{1,40}', maxlength: 40, 'aria-label': 'Their name', autocomplete: 'off', onfocus: () => ($('changeWhat').querySelector('[value=new]').checked = true) })))
  }
  $('change').showModal()
}
onSubmit('change', 'confirmChange', 'changeError', async () => {
  const { act, role, matter, field } = changing, chosen = $('changeWhat').querySelector('input[type=radio]:checked')?.value
  if (act !== 'rules' && chosen === undefined) throw new Error('Choose one.')
  if (chosen === 'figure' && !$('changeFigure').value) throw new Error('How much?')
  if (chosen === 'new' && !$('changeName').value.trim()) throw new Error('Who?')
  await call('POST', `/v1/me/roles/${role}`, act === 'rules' ? { rules: $('changeText').value } : act === 'limit' ? { matter, [field]: chosen === 'figure' ? Number($('changeFigure').value) : chosen } : { holder: chosen === '' ? null : chosen === 'new' ? $('changeName').value.trim().toLowerCase() : chosen })
  await refresh()
})

let stopping = null
function askStop(project, agent) {
  stopping = { project, agent }
  $('stopTitle').textContent = `Stop ${agent} in ${projects.get(project).title}?`; $('reason').value = ''; $('stopError').textContent = ''
  $('stop').showModal(); $('reason').focus()
}
onSubmit('stop', 'confirmStop', 'stopError', async () => { await call('POST', `/projects/${stopping.project}/agents/${stopping.agent}/stop`, me ? { reason: $('reason').value } : { by: 'operator', reason: $('reason').value }); await refresh() })
async function allow(project, agent, button) { button.disabled = true; await call('POST', `/projects/${project}/agents/${agent}/allow`); await refresh() }

let marking = null
/** Says what will happen before it does: who gets it, word for word, and in whose name. */
async function askWrong(message) {
  const { project, ref } = message
  const { consequences, echoes, told, untold } = await call('GET', `/projects/${project}/messages/${ref}`)
  const writers = new Set(allOf(consequences).map(n => n.agent))
  const wrote = told.filter(a => writers.has(a)), heard = told.filter(a => !writers.has(a))
  marking = message
  const back = Boolean(message.correction), of = back && postAt(project, message.correction.of)
  $('wrongTitle').textContent = $('confirmWrong').textContent = back ? 'Take it back' : 'Mark as wrong'
  $('truthLabel').textContent = back ? 'Why is it true after all?' : 'What is true instead?'
  $('truthHint').textContent = back ? 'It counts as true again. The agents that were told otherwise get this word for word.' : 'The agents get this word for word, with what each of them wrote because of the mistake. Those that are offline get it when they start.'
  $('wrongClaim').replaceChildren(h('strong', {}, `${Who((of || message).sender)} wrote`), h('span', {}, contentOf(of || message)), back && h('p', { class: 'small muted' }, `You marked this as wrong, and said: ${message.text}`) || '')
  $('wrongTold').replaceChildren(...[wrote.length && h('li', {}, `${list(wrote)}: wrote it, or something because of it`), heard.length && h('li', {}, `${list(heard)}: only heard it`), untold.length && h('li', {}, `Not told: ${list(untold)}. They heard something that rests on it, and may not read this forum`)].filter(Boolean))
  $('wrongAlso').hidden = echoes.length === 0
  $('wrongEchoes').replaceChildren(...echoes.map(e => postAt(project, e)).filter(Boolean).map(m => h('label', { class: 'tick' }, h('input', { type: 'checkbox', value: m.ref, checked: true }), h('span', {}, h('strong', {}, named(m.sender)), ' ', sentenceWithFigure(contentOf(m), consequences.text)))))
  $('truth').value = ''; $('wrongError').textContent = ''
  $('wrong').showModal(); $('truth').focus()
}
onSubmit('wrong', 'confirmWrong', 'wrongError', async () => {
  await call('POST', `/projects/${marking.project}/messages/${marking.ref}/wrong`, { reason: $('truth').value, also: [...$('wrongEchoes').querySelectorAll('input:checked')].map(i => i.value) })
  await refresh()
  go(to.thread({ project: marking.project, forum: marking.forum, id: marking.conversation }))
})

const alone = (...content) => { $('search').hidden = true; $('page').replaceChildren(h('section', { class: 'panel' }, h('div', { class: 'inside' }, ...content))) }

function askForToken() {
  const field = h('input', { id: 'operator', type: 'password', required: true, autocomplete: 'current-password' })
  if (personal) return alone(h('h2', {}, 'This link is not valid any more'), h('p', { class: 'nothing' }, 'Ask an operator for a new one:'), h('pre', {}, 'just as <project> <your name>'), h('button', { class: 'btn', onclick: leave }, 'Leave'))
  alone(h('h2', {}, 'Who are you?'), token && h('p', { class: 'state bad', role: 'alert' }, 'The board does not take this token.'), h('p', { class: 'nothing' }, 'If somebody sent you a link to this board, open it again: it says who you are.'), h('p', { class: 'nothing' }, 'The operator pastes the token here, or opens the link that the board prints when it starts. This browser remembers it.'),
    h('form', { class: 'tools', onsubmit: event => { event.preventDefault(); location.hash = `token=${encodeURIComponent(field.value.trim())}` } }, h('label', { for: 'operator' }, 'Operator token'), field, h('button', { class: 'btn primary' }, 'Open the board')))
  field.focus()
}

async function start() {
  try { await refresh(); resume(resumed()) } catch (error) {
    return error.status === 401 ? askForToken() : alone(h('h2', {}, 'The board does not answer'), h('p', { class: 'nothing' }, 'Start it, then reload this page:'), h('pre', {}, 'just board'))
  }
  void follow(token, `${api}/changes`, refresh, live => document.body.classList.toggle('lost', !live))
}
void start()
