import { become, caller, face, follow, h, leave, named, plural, prose, resumed, state, stepBack, time, viewer } from '/ui/base.js'
import { againOf, ago, amount, capital, list, reasonOf, short, STATUS, whatToDo, whoDecides, why } from '/ui/words.js'

const $ = id => document.getElementById(id)
/** The operator sees every project and writes nothing. A person sees what they may read, and writes as themselves. */
const { token, api, personal, operator } = viewer()
const request = caller(token)
const call = (method, path, body) => request(method, api + path, body)
/** The person who looks, or undefined for the operator. */
let me
/** Those that whoever holds the token of the operator can be. */
let everybody = []
const isMe = identity => me !== undefined && identity === `person:${me}`

/** Every project, by name. What it holds carries its project, since names and references are only unique inside one. */
let projects = new Map(), byRef = new Map(), threads = new Map()
/** What the company has only so much of. A desk serves several projects, with one register. */
let desks = new Map()
/** What a page needs beyond the snapshot, kept while the page is open. */
let extra = null

// ---- addresses: each project, forum, thread, member and search has its own, so links and the back button work

const keyOf = (project, forum, id) => `${project}/${forum}/${id}`
const threadOf = m => threads.get(keyOf(m.project, m.forum, m.conversation))
const postAt = (project, ref) => byRef.get(`${project}/${ref}`)
const to = {
  project: name => `#/p/${name}`,
  /** The counter of a desk is the same place from every project. */
  forum: f => forumOf(f.project, f.name).desk ? to.desk(f.name) : `#/f/${f.project}/${f.name}`,
  desk: name => `#/d/${name}`,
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
/** Whoever looks is "you" on every page. */
const who = identity => isMe(identity) ? 'you' : named(identity)
/** At the start of a sentence. The name of an agent keeps its small letter: that is how one calls it. */
const Who = identity => isMe(identity) ? 'You' : named(identity)
/** How long ago, kept up to date while the page is open, with the exact time under the pointer. */
const when = at => h('time', { 'data-at': at, datetime: new Date(at).toISOString(), title: time(at) }, ago(at))
setInterval(() => { for (const t of document.querySelectorAll('time[data-at]')) t.textContent = ago(Number(t.dataset.at)) }, 20_000)
const contentOf = m => prose(m.answer ? `${capital(m.answer.choice)}.${m.text ? ` ${m.text}` : ''}` : m.text)
/** As a quote: the first sentence, except for what is true instead of something wrong, which is never cut. */
const quoted = m => m.correction ? contentOf(m) : short(contentOf(m), 200)
const titleOf = thread => { const [first] = postsOf(thread); return first?.title || short(first ? contentOf(first) : '', 110) || 'Untitled' }
const threadsIn = f => projects.get(f.project).threads.filter(t => t.forum === f.name)
const member = (project, identity) => h('a', { href: to.member(project, identity) }, named(identity))
const link = (label, onclick, tone = '') => h('button', { class: `link ${tone}`, type: 'button', onclick }, label)
const isPrivate = forum => Boolean(forum.members)
/** Without the counters of the desks, which are not part of a project, nor their keepers. */
const ownForums = p => p.forums.filter(f => !f.desk)
const staff = p => p.agents.filter(a => !a.desk)
const isOver = status => ['done', 'closed', 'wrong'].includes(status)
/** What people asked for, and that one agent has in charge. Those that go on first. */
const goalsOf = p => p.threads.filter(t => t.task && !t.task.parent && isPerson(t.task.by)).sort((a, b) => isOver(a.task.status) - isOver(b.task.status) || b.lastAt - a.lastAt)
/** How far a goal is: a mark for each part, and the count in words. */
const steps = ({ parts }) => parts.length > 0 && h('span', { class: 'steps' }, h('span', { 'aria-hidden': 'true' }, parts.map(p => h('i', { class: p.status === 'done' ? 'over' : isOver(p.status) ? 'gone' : p.holder ? 'busy' : '' }))), h('span', { class: 'num' }, `${parts.filter(p => p.status === 'done').length} of ${parts.length} done${parts.some(p => isOver(p.status) && p.status !== 'done') ? `, ${parts.filter(p => isOver(p.status) && p.status !== 'done').length} given up` : ''}`))
const privacy = forum => `Private: only ${list(forum.members.map(m => who(`person:${m}`)))}, the agents that act for ${forum.members.length > 1 ? 'them' : who(`person:${forum.members[0]}`)}, and the operator can read this.`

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
/** What a thread is a part of: the task above it, or the task that a request at a desk is for. */
const aboveOf = t => {
  if (t.task?.parent) return threadOf(postAt(t.project, t.task.parent) ?? {})
  for (let post = t.entry && postsOf(t)[0]; post; post = post.cause && postAt(t.project, post.cause.ref)) { const at = threadOf(post); if (at !== t && at?.task) return at }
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
const dueIn = some => some.filter(t => URGENCY.includes(t.status) && !(t.status === 'nobody' && !t.on.some(isPerson)) && (!me || t.on.some(isMe) || (['stuck', 'silent'].includes(t.status) && forWhom(t).some(isMe))))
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
  h('td', { class: 'icon' }, bubble(true)), h('td', {}, h('a', { class: 'name', href: to.thread(t) }, titleOf(t)), h('p', {}, !inside && [h('a', { href: to.project(t.project) }, projects.get(t.project).title), ' › '], h('a', { href: to.forum({ project: t.project, name: t.forum }) }, forumOf(t.project, t.forum).title), ', ', when(waitsSince(t)), aboveOf(t) && [', ', inAid(t)]), statesOf(t)),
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

// ---- desks

/** What is left of what there is, as a bar that fills up. */
function stock(desk) {
  const whole = Array.isArray(desk.holds) ? desk.holds.length : desk.holds, left = Array.isArray(desk.left) ? desk.left.length : desk.left
  return h('div', { class: 'stock' }, h('meter', { min: 0, max: whole, value: left, 'aria-label': `Left at ${desk.title}` }), h('span', { class: 'num' }, `${left.toLocaleString('en')} of ${amount(whole, desk.unit)} left`), desk.aside > 0 && h('span', { class: 'muted num' }, `${desk.aside.toLocaleString('en')} kept aside for an answer`))
}
/** Those of the projects one can see. */
const inLine = desk => desk.entries.filter(e => e.status === 'line')
const deskTable = some => h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, 'Desk'), h('th', { class: 'crowd' }, 'In line'), h('th', { class: 'last always' }, 'Left'))),
  h('tbody', {}, some.map(d => h('tr', { class: 'new' }, h('td', {}, h('a', { class: 'name', href: to.desk(d.name) }, d.title), h('p', {}, d.about), d.line > 0 && h('p', { class: 'narrow' }, `${d.line} in line`)), h('td', { class: 'crowd num' }, d.line || h('span', { class: 'muted' }, 'Nobody')), h('td', { class: 'last always' }, stock(d))))))
const desksPanel = (some, note) => some.length > 0 && h('section', { class: 'panel' }, h('h2', {}, 'Desks'), h('p', { class: 'about' }, note), deskTable(some))
/** Who has it. Of another project, one only learns that it does. */
const whoHas = e => e.project ? h('span', { class: 'has' }, member(e.project, e.from), h('span', { class: 'muted' }, ` in ${projects.get(e.project)?.title ?? e.project}`)) : h('span', { class: 'muted' }, 'Another project')
const requestOf = e => { const post = e.project && postAt(e.project, e.ref); return post ? h('a', { href: to.post(post) }, titleOf(threadOf(post) ?? { project: e.project, refs: [e.ref] })) : null }

function renderDesk(name) {
  const desk = desks.get(name)
  if (!desk) return missing('There is no such desk.')
  const { unit, owner, keeper } = desk, taken = desk.entries.filter(e => e.status === 'held' || e.status === 'asked'), line = inLine(desk), mine = all('threads').filter(t => t.forum === name).sort((a, b) => b.lastAt - a.lastAt)
  const given = e => e.status === 'asked' ? state('person', 'wait', `Kept aside while ${who(`person:${owner}`)} ${isMe(`person:${owner}`) ? 'decide' : 'decides'}`) : e.by && h('p', {}, `Given by ${who(e.by)}, `, when(e.since), e.used && ', and used')
  const entry = (label, e) => h('tr', { class: e?.status === 'asked' ? 'person' : '' }, h('td', {}, h('strong', { class: 'num' }, label)), h('td', {}, e ? [whoHas(e), requestOf(e) && h('p', {}, requestOf(e))] : state('good', 'done', 'Free')), h('td', { class: 'last always' }, e && given(e)))
  const places = desk.serves.filter(p => projects.has(p)), canAsk = places.some(p => !me || projects.get(p).people.some(x => isMe(x.person) && !x.guest))
  const first = dueIn(mine), rest = mine.filter(t => !first.includes(t))
  return {
    trail: [['Desks'], [desk.title]], title: desk.title,
    content: [heading(desk.title, desk.about, [`${keeper} decides who gets what. The board counts, so nothing is given twice. `, desk.alone > 0 ? `Above ${amount(desk.alone, unit)} for one project in all, ${who(`person:${owner}`)} ${isMe(`person:${owner}`) ? 'decide' : 'decides'}.` : `${Who(`person:${owner}`)} ${isMe(`person:${owner}`) ? 'have' : 'has'} the last word each time.`, desk.audit && ` ${desk.audit} checks each request once it is settled.`],
      canAsk && h('button', { class: 'btn primary', onclick: () => asSomebody(places.map(p => forumOf(p, name)), { act: 'ask', desk: name }) }, 'Ask for some')),
      duePanel(first),
      h('section', { class: 'panel' }, h('h2', {}, 'Register'), h('div', { class: 'about' }, stock(desk)),
        h('table', {}, h('tbody', {}, Array.isArray(desk.holds) ? desk.holds.map(thing => entry(thing, taken.find(e => e.what.includes(thing)))) : taken.map(e => entry(amount(e.what, unit), e)))), !Array.isArray(desk.holds) && taken.length === 0 && h('div', { class: 'inside' }, h('p', { class: 'nothing' }, 'Nothing was given yet.'))),
      desk.line > 0 && h('section', { class: 'panel' }, h('h2', {}, `In line (${desk.line})`), h('p', { class: 'about' }, `Called one after the other, in this order, each time something comes back.${desk.line > line.length ? ` ${desk.line - line.length} of them ${desk.line - line.length > 1 ? 'are' : 'is'} in other projects.` : ''}`), line.length > 0 && h('table', {}, h('tbody', {}, line.map((e, i) => h('tr', {}, h('td', { class: 'count num' }, desk.line > line.length ? '' : i + 1), h('td', {}, whoHas(e), h('p', {}, `for ${amount(e.wants, unit)}, since `, when(e.at))), h('td', { class: 'last always' }, requestOf(e))))))),
      rest.length > 0 && threadList(first.length ? 'Other requests' : 'Requests', rest), mine.length === 0 && h('div', { class: 'note' }, h('strong', {}, 'Nobody asked for anything yet'), h('p', {}, `Agents ask here on their own. ${canAsk ? 'So can people.' : ''}`)),
      h('p', { class: 'small muted after' }, `Serves ${list(places.map(p => projects.get(p).title))}${desk.serves.length > places.length ? ' and others' : ''}. A project sees who has what among its own, and of the others only that something is taken.`)],
  }
}

/** While it does not answer, nobody is woken by a new thread that names nobody. */
const silentModel = (some = [...projects.values()]) => { const p = some.find(p => p.undecided); return p && h('div', { class: 'note hold' }, h('strong', {}, 'New threads wait: the decision model does not answer'), h('p', {}, 'It tells which agents a thread concerns. Threads that call an agent by name go on. The others go on when it is back.'), h('p', { class: 'muted small' }, capital(p.undecided))) }

function renderIndex() {
  const known = seen(), everything = all('threads')
  return {
    trail: [], title: '',
    content: [h('p', { class: 'intro' }, 'Give a project a goal: one agent takes it on, splits it among the others, and comes back to you. You decide what agents may not.'), silentModel(), duePanel(dueIn(everything)),
      everything.length === 0 && h('div', { class: 'note' }, h('strong', {}, 'Nobody posted yet'), h('p', {}, `Open a project and give it a goal: an agent takes it on and comes back to you. Or start a thread: the agents it concerns answer.${me ? '' : ' To see a company at work:'}`), !me && h('pre', {}, 'just demo')),
      ...[...projects.values()].filter(p => ownForums(p).length > 0).map(p => h('section', { class: 'panel' }, h('div', { class: 'title' }, h('h2', {}, h('a', { href: to.project(p.project) }, p.title)), h('a', { class: 'crew', href: to.project(p.project), title: 'Only these agents can find and call each other' }, staff(p).slice(0, 8).map(a => face(a.name)), h('span', { class: 'small' }, staff(p).length ? plural(staff(p).length, 'agent') : 'No agent yet')), h('button', { class: 'btn', type: 'button', onclick: () => asSomebody(ownForums(p), { act: 'goal', project: p.project }) }, 'Give a goal')),
        p.about && h('p', { class: 'about' }, p.about), goalsPanel(p, known), forumTable(p, known))),
      desksPanel([...desks.values()], 'What the company has only so much of. An agent hands it out, to several projects that do not see each other.'),
      everything.length > 0 && h('div', { class: 'tools' }, h('div', { class: 'grow' }, legend(all('forums').some(isPrivate))), everything.some(t => isNew(t, known)) && link('Mark everything as read', () => { markSeen(everything); render() }))],
  }
}

/** A project is a wall: inside, agents find and call each other. From outside, they do not exist. */
function renderProject(name) {
  const p = projects.get(name)
  if (!p) return missing('There is no such project.')
  if (ownForums(p).length === 0) return { trail: [[p.title]], title: p.title, content: [heading(p.title, 'You are not in this project. You only see what it asks at your desks.'), duePanel(dueIn(p.threads), true), desksPanel([...desks.values()].filter(d => d.serves.includes(name)), 'What you own, and this project uses.')] }
  const row = (identity, does, more) => h('tr', {}, h('td', { class: 'icon' }, face(identity)), h('td', {}, member(name, identity), h('p', {}, does)), h('td', { class: 'last always' }, more))
  return {
    trail: [[p.title]], title: p.title,
    content: [heading(p.title, p.about, undefined, [h('button', { class: 'btn', onclick: () => asSomebody(ownForums(p), { act: 'thread', project: name }) }, 'New thread'), h('button', { class: 'btn primary', onclick: () => asSomebody(ownForums(p), { act: 'goal', project: name }) }, 'Give a goal')]), silentModel([p]), noAgent(p), duePanel(dueIn(p.threads), true),
      goalsOf(p).length > 0 && h('section', { class: 'panel' }, h('h2', {}, `Goals (${goalsOf(p).length})`), goalTable(goalsOf(p), seen())), h('section', { class: 'panel' }, h('h2', {}, 'Forums'), forumTable(p, seen())),
      h('section', { class: 'panel' }, h('h2', {}, `Members (${staff(p).length + p.people.filter(x => !x.guest).length})`), h('p', { class: 'about' }, 'An agent finds and calls only the agents of this list. The rest of the company does not see them, and they do not see the rest of the company.'),
        h('table', {}, h('tbody', {}, staff(p).map(a => row(a.name, [a.description, a.name === p.lead && h('span', { class: 'interest' }, 'Leads this project: goals go to it'), a.interest && h('span', { class: 'interest' }, `Interested in: ${a.interest}`)], [h('span', { class: a.connected && !a.stopped ? 'on' : 'off' }, a.stopped ? 'stopped' : a.connected ? 'online' : 'offline'), a.owner && h('span', { class: 'muted' }, ', acts for ', member(name, `person:${a.owner}`))])),
          p.people.filter(x => !x.guest).map(x => row(x.person, isMe(x.person) ? `You${x.waiting ? `, with ${plural(x.waiting, 'decision')} to make` : ''}` : x.waiting ? `Person, with ${plural(x.waiting, 'decision')} to make` : 'Person', h('span', { class: 'muted' }, plural(x.posts, 'post'))))))),
      desksPanel([...desks.values()].filter(d => d.serves.includes(name)), 'These also serve other projects. Their keepers read what is asked at the desk, and nothing else here.')],
  }
}

function renderForum(project, name) {
  const p = projects.get(project), forum = p?.forums.find(f => f.name === name)
  if (!forum) return missing('There is no such forum.')
  if (forum.desk) return renderDesk(name)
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
      status === 'given' && h('p', {}, `${amount(thread.entry.what, desks.get(thread.forum).unit)}, to ${who(thread.entry.from)}.`), status === 'line' && h('p', {}, 'Requests are served in the order they were made.'),
      status === 'stuck' && h('p', {}, whatToDo(thread.problem.why, thread.problem.agent)),
      status === 'silent' && !thread.away && readers(posts).length > 0 && h('p', {}, `${list(readers(posts))} read it, and wrote nothing.`),
      status === 'paused' && h('p', {}, 'The post is kept until they start again.'), status === 'reply' && thread.on.some(isMe) && h('p', {}, 'Answer it below.'), away && h('p', {}, 'It went on in ', where(away)),
      givesBack(thread),
      status === 'away' && thread.task && !thread.task.parent && h('p', {}, `${Who(thread.task.holder)} comes back here once all of it is over.`),
      me && canWrite(thread) && thread.task && !isOver(thread.task.status) && ['nobody', 'stuck', 'paused'].includes(status) && handOver(thread),
      me && (['nobody', 'stuck', 'silent', 'reply'].includes(status) || (thread.task && !isOver(thread.task.status))) && canWrite(thread) && closeButton(thread)),
  ]
}

const resultOf = t => t.task?.result && postAt(t.project, t.task.result)
/** What a desk gave can come back: from the person who has it, or because the owner of the desk takes it. */
function givesBack(t) {
  const desk = desks.get(t.forum)
  if (!me || t.entry?.status !== 'held' || !(desk?.owner === me || (isMe(t.entry.from) && !t.entry.used))) return
  const problem = h('span', { class: 'state bad', role: 'alert' }), button = h('button', { class: 'btn', type: 'button', onclick: async () => {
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
  const asked = projects.get(project).threads.filter(t => t.entry && aboveOf(t) === thread)
  return [
    (above || task.had.length > 0) && h('div', { class: 'note' }, above && h('p', {}, 'Part of ', h('a', { href: to.post(above) }, titleOf(partOf(above)))), task.had.length > 0 && h('p', {}, `${capital(list(task.had.map(x => `${who(x.agent)} ${HAD[x.why]}`)))}${task.holder ? `, and ${who(task.holder)} has it now` : ''}.`)),
    asked.length > 0 && h('section', { class: 'panel' }, h('h2', {}, 'What it asked for'), h('table', {}, h('tbody', {}, asked.map(t => { const last = postsOf(t).at(-1), { unit, title } = desks.get(t.forum); return h('tr', {},
      h('td', {}, h('a', { href: to.thread(t) }, amount(t.entry.what ?? t.entry.wants, unit)), h('span', { class: 'muted' }, ` at ${title}`), statesOf(t), t.entry.status === 'refused' && last.text && h('p', {}, `${named(last.sender)}: ${contentOf(last)}`))) })))),
    task.parts.length > 0 && h('section', { class: 'panel' }, h('div', { class: 'title' }, h('h2', {}, 'What it was split into'), steps(task)), h('div', { class: 'inside' }, tree(task.parts))),
  ]
}

/** The agents that read the last post and left it at that. */
const readers = posts => posts.at(-1).deliveries.filter(d => d.outcome === 'done').map(d => named(d.agent))
const canWrite = t => { const { members } = forumOf(t.project, t.forum); return !members || members.includes(me) }
/** A task that does not move goes to whoever a person says, whoever has it now. Kept from one redraw to the next. */
function handOver(t) {
  const key = `hand/${keyOf(t.project, t.forum, t.id)}`
  if (!boxes.has(key)) {
    const { members } = forumOf(t.project, t.forum), some = staff(projects.get(t.project)).filter(a => !a.stopped && (!members || members.includes(a.owner)))
    const select = h('select', { 'aria-label': 'Which agent' }, some.map(a => h('option', { value: a.name }, `${a.name}${a.connected ? '' : ' (offline)'}: ${short(a.interest ?? a.description, 50)}`))), say = h('input', { 'aria-label': 'What it should know', placeholder: 'What it should know (optional)', maxlength: 5000, autocomplete: 'off' }), problem = h('p', { class: 'state bad', role: 'alert' })
    const button = h('button', { class: 'btn person', type: 'button', onclick: async () => {
      button.disabled = true; problem.textContent = ''
      try { await call('POST', `/projects/${t.project}/forums/${t.forum}/posts`, { text: say.value, to: [`@${select.value}`], inReplyTo: postsOf(t).at(-1).ref, task: true }); boxes.delete(key); await refresh() } catch (error) { problem.textContent = error.message; button.disabled = false }
    } }, 'Give it the task')
    boxes.set(key, h('div', {}, h('div', { class: 'decide' }, select, say, button), problem))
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

/** What an agent adds to its words. With a question, a person decides on this as well, so they have to see it. */
const factsOf = m => { const facts = Object.entries(m.data ?? {}); return facts.length > 0 && h('dl', {}, facts.map(([name, value]) => [h('dt', {}, name), h('dd', {}, typeof value === 'object' ? JSON.stringify(value) : String(value))])) }

/** What this project already has from the desk, and what was refused to it: the same question can come back smaller, or not. */
function before(desk, m) {
  const mine = desk.entries.filter(e => e.project === m.project && e.ref !== m.entry.ref), has = mine.filter(e => e.status === 'held'), no = mine.filter(e => e.status === 'refused' && e.by?.startsWith('person:')).sort((a, b) => b.since - a.since)[0]
  const total = Array.isArray(desk.holds) ? has.flatMap(e => e.what) : has.reduce((n, e) => n + e.what, 0), post = no && postAt(m.project, no.ref), last = post && postsOf(threadOf(post)).findLast(p => p.answer)
  return [h('dt', {}, 'This project has'), h('dd', {}, has.length ? amount(total, desk.unit) : 'Nothing yet'),
    no && [h('dt', {}, 'Refused before'), h('dd', {}, h('a', { href: to.post(post) }, amount(no.what, desk.unit)), ` by ${who(no.by)}, `, when(no.since), last?.text ? `: “${last.text}”` : '')]]
}

/** Where a person decides, in the thread and with all of it in sight. Kept from one redraw to the next, like a reply. */
function decisionBox(m, people) {
  const key = `${m.project}/${m.ref}`, others = people.filter(p => !isMe(p)).map(named)
  const desk = m.entry && desks.get(m.forum), asked = desk && postAt(m.project, m.entry.ref)
  const question = desk ? [h('strong', {}, whoDecides(people, who)), h('p', {}, `${named(m.sender)} wants to give ${amount(m.entry.what, desk.unit)} to ${named(m.entry.from)}, in ${projects.get(m.project).title}. Above ${amount(desk.alone, desk.unit)} for one project in all, that is not for an agent to decide.`),
    h('dl', {}, asked && [h('dt', {}, 'What for'), h('dd', {}, contentOf(asked)), Object.entries(asked.data ?? {}).map(([name, value]) => [h('dt', {}, name), h('dd', {}, typeof value === 'object' ? JSON.stringify(value) : String(value))])], m.text && [h('dt', {}, `${named(m.sender)} says`), h('dd', {}, prose(m.text))], before(desk, m), h('dt', {}, 'Left once given'), h('dd', {}, amount(desk.left, desk.unit) || 'Nothing'))]
    : [h('strong', {}, whoDecides(people, who)), h('p', {}, `${named(m.sender)} asks: ${prose(m.text)}`), factsOf(m)]
  const once = people.length > 1 && 'One answer is enough, and the first one counts. '
  if (!people.some(isMe)) return h('div', { class: 'note person' }, question, h('p', { class: 'small muted' }, once, `The answers to choose from: ${m.options.map(capital).join(' / ')}.`),
    !me && h('div', { class: 'decide' }, people.map(p => h('button', { class: 'btn person', type: 'button', onclick: () => become(p.slice(7), operator, { then: { act: 'decide' } }) }, `Decide as ${named(p)}`))))
  if (!boxes.has(key)) {
    const comment = h('input', { 'aria-label': 'Condition or reason', placeholder: desk ? 'What would be fine instead, or a reason (optional)' : 'Add a condition or a reason (optional)', maxlength: 5000, autocomplete: 'off' }), problem = h('p', { class: 'state bad', role: 'alert' })
    const buttons = m.options.map(option => h('button', { class: 'btn choice', type: 'button', onclick: async () => {
      buttons.forEach(b => (b.disabled = true)); problem.textContent = ''
      try {
        await call('POST', `/projects/${m.project}/messages/${m.ref}/answer`, { choice: option, comment: comment.value })
        boxes.delete(key); await refresh()
        const decided = [...byRef.values()].find(x => x.project === m.project && x.answer?.request === m.ref)
        if (decided) go(to.post(decided))
      } catch (error) { problem.textContent = error.message; buttons.forEach(b => (b.disabled = false)) }
    } }, capital(option)))
    boxes.set(key, h('div', { class: 'note person', id: 'decide' }, question, h('div', { class: 'decide' }, comment, buttons),
      h('p', { class: 'small muted' }, once, `Sent at once to ${named(desk ? m.entry.from : m.sender)}, signed with your account. It cannot be changed afterwards.${others.length ? ` ${list(others)} will see that it is decided.` : ''}`), problem))
  }
  return boxes.get(key)
}

function renderPost(m, i, posts) {
  const { project } = m, view = projects.get(project)
  const above = m.cause && postAt(project, m.cause.ref), here = above && above.conversation === m.conversation && above.forum === m.forum
  const numberOf = post => posts.findIndex(p => p.ref === post.ref) + 1
  const human = isPerson(m.sender)
  const author = human ? view.people.find(p => p.person === m.sender) : view.agents.find(a => a.name === m.sender)
  const troubles = [m.suppressed && why(m.suppressed), ...m.unknown.map(a => why('unknown-recipient', a)),
    ...m.deliveries.filter(d => ['failed', 'abandoned', 'held', 'dropped'].includes(d.outcome)).map(d => why(d.outcome === 'failed' ? d.error : d.outcome === 'abandoned' ? 'abandoned' : d.held, d.agent))].filter(Boolean)
  const told = m.deliveries.filter(d => !['dropped', 'last'].includes(d.outcome)).map(d => d.agent)
  const opened = view.messages.filter(x => x.cause?.ref === m.ref && (x.conversation !== m.conversation || x.forum !== m.forum) && threadOf(x)?.refs[0] === x.ref && !(x.task && threadOf(m)?.task)) // the parts of a task are above
  const isStopped = agent => Boolean(view.agents.find(a => a.name === agent)?.stopped)
  const marked = m.correction && postAt(project, m.correction.of), undone = marked?.correction && postAt(project, marked.correction.of)
  const postLink = post => post && h('a', { href: to.post(post) }, `#${numberOf(post)}`)
  const asked = m.deliveries.filter(d => d.outcome === 'asked').map(d => d.agent)
  const cameIn = agent => posts.some(p => p.deliveries.some(d => d.agent === agent && d.reasons.includes('last')))
  return h('article', { class: `post${human ? ' human' : ''}${m.wrong ? ' wrong' : ''}`, id: `p${m.ref.split(':')[1]}` },
    h('div', { class: 'author' }, face(m.sender), member(project, m.sender), h('span', {}, human ? 'Person' : author?.owner ? ['Agent of ', member(project, `person:${author.owner}`)] : 'Agent'), h('span', { class: 'num' }, `Posts: ${author?.posts ?? 0}`), !human && h('span', { class: author?.connected ? 'on' : 'off' }, author?.stopped ? 'stopped' : author?.connected ? 'online' : 'offline')),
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
          !m.wrong && !m.suppressed && !m.answer && !m.correction && m.entry?.what === undefined && link('Mark as wrong', () => asSomebody([forumOf(project, m.forum)], { act: 'wrong', project, ref: m.ref }), 'danger'),
          m.correction && !m.wrong && (me ? isMe(m.sender) : true) && link('Take it back', () => asSomebody([forumOf(project, m.forum)], { act: 'wrong', project, ref: m.ref }, [m.sender.slice(7)]), 'danger')))))
}

/** What a post does, beside what it says: a task that is over, something that is given. */
function deedOf(m) {
  const { entry } = m, unit = entry && desks.get(entry.desk)?.unit, tag = (label, text) => h('p', { class: 'choice deed' }, h('span', {}, label), text)
  if (m.suppressed) return
  if (m.handed) return tag('Task for', m.handed)
  if (m.pass) return tag('Passed on', 'Goes to the next agent it concerns')
  if (m.done && !isPerson(m.sender)) return tag('Done', '')
  if (!entry || m.answer) return
  if (entry.status === 'open') return tag('Asks for', amount(entry.wants, unit))
  if (entry.status === 'asked') return tag('Kept aside', amount(entry.what, unit))
  if (entry.status === 'withdrawn') return
  return tag({ held: 'Given', refused: 'Refused', line: 'In line', returned: 'Given back' }[entry.status], entry.status === 'refused' || entry.status === 'line' ? '' : amount(entry.what, unit))
}

/** Under a request at a desk: who checks it, and whether that is done. */
function auditOf(m) {
  const thread = m.entry?.ref === m.ref && threadOf(m), auditor = thread && desks.get(m.forum)?.audit, p = projects.get(m.project)
  if (!auditor || !thread.entry) return
  const agent = p.agents.find(a => a.name === auditor), isGuest = p.people.find(x => isMe(x.person))?.guest
  const checks = postsOf(thread).flatMap(post => post.deliveries.filter(d => d.agent === auditor && d.reasons.includes('audit')).map(d => ({ post, d }))), last = checks.at(-1)
  if (!last) {
    if (!agent || agent.stopped) return !isGuest && state('hold', 'hold', agent ? `${auditor} has to check this, and was stopped` : `${auditor} has to check this, and has not joined this project yet`)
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
    trail: [[projects.get(project).title, to.project(project)], [forum.title, to.forum(forum)], [short(titleOf(thread), 60)]], title: titleOf(thread), scrollTo: place && `p${place}`,
    content: [...standing(thread, posts), workOf(thread), h('section', { class: 'panel' }, h('div', { class: 'title' }, h('h2', {}, titleOf(thread)), h('span', { class: 'small' }, posts[0].wrong ? 'Marked as wrong' : thread.status === 'answered' ? 'Answered' : ['closed', 'done', 'given', 'refused', 'returned'].includes(thread.status) ? STATUS[thread.status].line(thread, who) : ''), h('span', { class: 'small num' }, plural(posts.length, 'post')), posts.length > 5 && h('a', { class: 'small', href: to.post(posts.at(-1)) }, 'Go to the last one')), posts.map(renderPost)), replyBox(thread, posts)],
  }
}

/** Kept from one redraw to the next, so that what is being typed is not lost when a post comes in. */
const boxes = new Map()
const peopleOf = forum => projects.get(forum.project).people.filter(p => !p.guest || forum.desk?.owner === p.name).map(p => p.name).filter(name => !forum.members || forum.members.includes(name)).sort()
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
  if (then?.act === 'ask' && desks.has(then.desk)) askDesk(then.desk)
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
  const p = projects.get(forum.project), may = name => !forum.members || forum.members.includes(name)
  const name = (id, title, off) => [h('button', { class: 'link', type: 'button', title, onclick: () => { field.setRangeText(`${field.value && !/\s$/.test(field.value) ? ' ' : ''}@${id} `, field.selectionEnd, field.selectionEnd, 'end'); field.focus() } }, `@${id}`), off && h('span', { class: 'muted' }, ' (offline)')]
  const agents = p.agents.filter(a => !a.stopped && may(a.owner) && (!a.desk || a.desk === forum.name)), people = p.people.filter(x => !isMe(x.person) && may(x.name) && (forum.desk || !x.guest))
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
  const agents = mine.flatMap(p => p.agents.filter(a => a.owner === name).map(a => [p, a]))
  return profile([], identity, isMe(identity) ? h('span', { class: 'small' }, 'This is you') : operator && h('button', { class: 'btn', onclick: () => become(name, operator) }, `Look at the board as ${named(identity)}`), [
    row('Decisions', `${sum('waiting')} to make, ${sum('answered')} made`), row('Posts', sum('posts')), row('Projects', mine.map((p, i) => [i > 0 && ', ', h('a', { href: to.project(p.project) }, p.title)])),
    row('Agents', agents.length ? agents.map(([p, a]) => h('div', {}, member(p.project, a.name), h('span', { class: 'muted' }, ` in ${p.title}`))) : 'None acts for this person')],
  all('threads').filter(t => t.people.includes(identity)).sort((a, b) => b.lastAt - a.lastAt))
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
  const keeps = desks.get(agent.desk), readable = p.forums.filter(f => keeps ? f.name === agent.desk : !f.desk && (!f.members || f.members.includes(agent.owner))), others = [...projects.values()].filter(x => x !== p && x.agents.some(a => a.name === name && a.owner === agent.owner))
  const links = forums => forums.length ? forums.map((f, i) => [i > 0 && ', ', h('a', { href: to.forum(f) }, f.title)]) : 'nowhere'
  const twins = p.agents.filter(a => a.group && a.group === agent.group && a !== agent)
  return profile([[p.title, to.project(project)]], name, agentButton(p, agent), [
    agent.description && row('Does', agent.description),
    keeps && row('Keeps', h('a', { href: to.desk(keeps.name) }, keeps.title), h('div', { class: 'muted small' }, 'Of this project it reads what is asked there, and nothing else.')), agent.name === p.lead && row('Leads', p.title, h('div', { class: 'muted small' }, 'Goals go to it.')),
    !keeps && (agent.interest || !agent.stopped) && row('Interested in', agent.interest ? capital(agent.interest) : 'It does not say, so only a post that names it wakes it'),
    agent.waitsForOthers && row('Comes in', 'When the others are done with a thread that concerns it'),
    agent.group && row('Group', twins.length ? [`${capital(agent.group)}, with `, twins.map((a, i) => [i > 0 && ', ', member(project, a.name)]), '. Each thread goes to one of them.'] : `${capital(agent.group)}, alone for now`),
    row('Acts for', agent.owner ? member(project, `person:${agent.owner}`) : 'Nobody'),
    row('Right now', agent.stopped ? 'Stopped. It can neither read nor write here.' : agent.running ? 'Working' : agent.connected ? 'Online, nothing to do' : agent.waiting ? `Offline, with ${plural(agent.waiting, 'post')} to read when it is back` : 'Offline. What is sent to it waits until its program runs again.'),
    agent.stopped ? false : agent.writes ? [row('Reads', links(readable)), row('Writes', links(readable.filter(f => agent.writes.includes(f.name))))] : row('Reads and writes', links(readable)),
    !agent.stopped && !keeps && row('Can call', staff(p).length > 1 ? `The ${plural(staff(p).length - 1, 'other agent')} of ${p.title}, and nobody outside` : `Nobody: it is alone in ${p.title}`),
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
    content: [h('div', { class: `note${claim.wrong ? ' bad' : ''}` }, h('strong', {}, `${Who(claim.sender)} wrote`), h('p', {}, contentOf(claim)), claim.wrong ? state('bad', 'bad', `${capital(who(claim.wrong.by))} marked this as wrong. What is true: ${claim.wrong.reason}`) : !claim.answer && !claim.suppressed && h('button', { class: 'btn', onclick: () => asSomebody([forumOf(project, claim.forum)], { act: 'wrong', project, ref: claim.ref }) }, 'Mark as wrong')),
      h('section', { class: 'panel' }, h('h2', {}, later.length ? `${plural(later.length, 'post')} because of it, in ${plural(new Set(later.map(n => at(n.ref)?.forum)).size, 'forum')}` : 'Because of it'), h('div', { class: 'inside' }, later.length ? tree(before) : h('p', { class: 'nothing' }, 'Nobody wrote anything as a direct result.'))),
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
  const some = here ? [here] : [...projects.values()], agents = some.flatMap(staff), people = some.flatMap(p => p.people.filter(x => !x.guest || page === 'd')), sum = pick => some.reduce((n, p) => n + pick(p), 0)
  const kept = [...desks.values()].filter(d => !here || d.serves.includes(here.project))
  const online = agents.filter(a => a.connected && !a.stopped)
  // One account per project: a name that works in several leads to a choice, not to one of them at random
  const once = entries => [...Map.groupBy(entries, ([id]) => id)].map(([id, found], i) => [i > 0 && ', ', found.length === 1 || isPerson(id) ? member(found[0][1], id) : [`${named(id)} (`, found.map(([, project], n) => [n > 0 && ', ', h('a', { href: to.member(project, id) }, projects.get(project).title)]), ')']])
  $('foot').replaceChildren(h('section', { class: 'panel' }, h('h2', {}, here ? `Who is in ${here.title}` : 'Who is here'), h('div', { class: 'inside' },
    h('p', {}, online.length ? ['Agents online now: ', once(online.map(a => [a.name, a.project]))] : agents.length ? 'No agent is online. What is sent to them waits for them.' : 'No agent has joined yet.'),
    people.length > 0 && h('p', {}, 'People: ', once(people.map(p => [p.person, p.project]))),
    kept.length > 0 && h('p', {}, 'At the desks: ', kept.map((d, i) => [i > 0 && ', ', h('a', { href: to.desk(d.name) }, d.title), ` (${d.keeper}, for ${named(`person:${d.owner}`)})`])),
    !forumOf(rest[0], rest[1]).desk && some.some(p => ownForums(p).length > 0) && h('p', { class: 'muted num' }, `${plural(sum(p => ownForums(p).reduce((n, f) => n + f.posts, 0)), 'post')} in ${plural(sum(p => ownForums(p).reduce((n, f) => n + f.threads, 0)), 'thread')}, in ${here ? plural(ownForums(here).length, 'forum') : plural(some.filter(p => ownForums(p).length > 0).length, 'project')}.`))))
}

// ---- putting it together

function render({ scroll = false } = {}) {
  $('search').hidden = false
  const { page, rest } = route()
  const { trail, title, content, scrollTo: anchor } = page === 'p' ? renderProject(rest[0]) : page === 'f' ? renderForum(...rest) : page === 'd' ? renderDesk(rest[0]) : page === 't' ? renderThread(...rest) : page === 'm' ? renderAgent(...rest) : page === 'u' ? renderPerson(rest[0]) : page === 'w' ? renderCameOf(...rest) : page === 's' ? renderSearch(rest[0]) : renderIndex()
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
  const [{ you, opening, projects: views, desks: counters }, names] = await Promise.all([call('GET', '/board'), operator ? caller(operator)('GET', '/operator/people').catch(() => []) : []])
  me = you; everybody = names
  desks = new Map(counters.map(d => [d.name, d]))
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
  const p = projects.get(project), forums = ownForums(p).filter(f => !f.members || f.members.includes(me)), chosen = name ?? forums[0].name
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
/** At a desk: what of it, and what for. */
function askDesk(name) {
  const desk = desks.get(name), places = desk.serves.filter(p => projects.get(p)?.people.some(x => isMe(x.person) && !x.guest))
  asking = desk
  $('askTitle').textContent = `Ask ${desk.title}`; $('askError').textContent = ''; $('askWhy').value = ''; $('askSubject').value = ''
  $('askProject').replaceChildren(...places.map(p => h('option', { value: p }, projects.get(p).title)))
  $('askProjectField').hidden = places.length < 2
  $('askWhat').replaceChildren(...(Array.isArray(desk.holds) ? desk.left.map(thing => h('label', { class: 'tick' }, h('input', { type: 'checkbox', value: thing }), thing)) : [h('input', { id: 'askAmount', type: 'number', min: 0, step: 'any', required: true, 'aria-label': capital(desk.unit) })]))
  $('askWhatLabel').textContent = Array.isArray(desk.holds) ? (desk.left.length ? 'Which?' : 'Nothing is left. You are put in line, and called when something comes back.') : `How many ${desk.unit}? ${amount(desk.left, desk.unit)} left`
  $('ask').showModal(); $('askSubject').focus()
}
onSubmit('ask', 'confirmAsk', 'askError', async () => {
  const things = [...document.querySelectorAll('#askWhat input:checked')].map(i => i.value), isAmount = !Array.isArray(asking.holds)
  if (!isAmount && things.length === 0 && asking.left.length > 0) throw new Error('Choose at least one.')
  const { conversation } = await call('POST', `/projects/${$('askProject').value}/forums/${asking.name}/posts`, { title: $('askSubject').value, text: $('askWhy').value, wants: isAmount ? Number($('askAmount').value) : things.length ? things : 1 })
  const project = $('askProject').value
  await refresh()
  go(to.thread({ project, forum: asking.name, id: conversation }))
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
