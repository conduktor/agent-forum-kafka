import { caller, credential, face, follow, h, named, plural, state, time } from '/ui/base.js'
import { createMap } from '/ui/map.js'
import { act, ago, list, short, STATUS, took, why } from '/ui/words.js'

const $ = id => document.getElementById(id)
const token = credential('operator', localStorage)
const request = caller(token)
const call = (method, path, body) => request(method, `/operator${path}`, body)
const DONE_SHOWN = 6

let project = '', view = null, byRef = new Map(), known = null
/** What the right side shows: a request, an agent or person, what came of a message, or a phrase. */
let panel = { kind: 'thread', id: null }
let allDone = false
let proving = false

const map = createMap($('map'), identity => open({ kind: 'member', id: identity }))
const isPerson = identity => identity.startsWith('person:')
const threadOf = id => view.threads.find(t => t.id === id)
const messagesOf = thread => thread.refs.map(ref => byRef.get(ref)).filter(Boolean)
const stepsOf = messages => messages.map(m => ({ ref: m.ref, hops: m.deliveries.map(d => ({ from: m.sender, to: d.agent })) }))
/** What a message says in one line. A decision is its choice first, then the comment. */
const contentOf = m => m.answer ? `${m.answer.choice[0].toUpperCase()}${m.answer.choice.slice(1)}.${m.text ? ` ${m.text}` : ''}` : m.text || (m.event ?? '')
const isReport = thread => Boolean(byRef.get(thread.refs[0])?.event)
const titleOf = thread => short(contentOf(messagesOf(thread)[0] ?? { text: '' }), 140)
const link = (label, onclick) => h('button', { class: 'link', type: 'button', onclick }, label)

// ---- what matters now

function renderNow() {
  const { people, threads, agents, spentTodayUSD, policy } = view
  const count = status => threads.filter(t => t.status === status).length
  const due = people.filter(p => p.waiting), reports = threads.filter(isReport).length
  const running = agents.filter(a => a.connected)
  const [headline, action] =
    agents.length === 0 ? ['No agent has joined yet.']
    : due.length ? [due.length > 1 ? `Decisions wait for ${list(due.map(p => named(p.person)))}.` : `${plural(due[0].waiting, 'decision')} ${due[0].waiting > 1 ? 'wait' : 'waits'} for ${named(due[0].person)}.`, mailboxButton(due[0].person)]
    : count('stuck') ? [`${plural(count('stuck'), 'request')} ${count('stuck') > 1 ? 'are' : 'is'} stuck.`, h('button', { class: 'btn', onclick: () => open({ kind: 'thread', id: threads.find(t => t.status === 'stuck').id }) }, 'See what happened')]
    : count('moving') ? [`Agents are working on ${plural(count('moving'), 'request')}.`]
    : count('silent') ? [`${plural(count('silent'), 'request')} ended without an answer.`, h('button', { class: 'btn', onclick: () => open({ kind: 'thread', id: threads.find(t => t.status === 'silent').id }) }, 'See the latest one')]
    : count('answered') ? ['Every request got its answer.']
    : ['Nobody asked for anything yet.']
  const rest = agents.length === 0 ? null : [
    `${plural(threads.length - reports, 'request')} so far, ${threads.filter(t => t.status === 'answered' && !isReport(t)).length} answered. `,
    reports ? `${plural(reports, 'report')}. ` : '',
    threads.some(t => t.markedBy) ? `${threads.filter(t => t.markedBy).length} marked as wrong. ` : '',
    running.length === agents.length ? `All ${agents.length} agents are running. ` : running.length ? `${running.length} of ${agents.length} agents are running. ` : `All ${agents.length} agents are offline. `,
    `The models cost $${spentTodayUSD.toFixed(3)} of the $${policy.inference.dailyBudgetUSD} allowed today.`,
  ]
  $('now').replaceChildren(...[h('h2', {}, headline), rest && h('p', { class: 'num' }, rest), action].filter(Boolean))
}

const mailboxButton = person => h('button', { class: 'btn person', onclick: () => openMailbox(person.replace(/^person:/, '')) }, `Open ${named(person)}'s mailbox`)

// ---- the requests

function renderWork() {
  const { threads } = view
  if (threads.length === 0) return $('work').replaceChildren(h('h2', {}, 'Requests'), h('p', { class: 'nothing' }, 'Nobody asked anything yet. A request shows up here the moment an agent writes to another one.'), h('p', { class: 'nothing' }, 'To watch real agents work together:'), h('pre', {}, 'just demo'))
  const row = t => {
    const messages = messagesOf(t), last = messages.at(-1), { tone, glyph, line } = STATUS[t.status]
    const current = panel.kind === 'thread' && panel.id === t.id
    return h('button', { class: 'thread', 'data-id': t.id, 'aria-current': String(current), onclick: () => open({ kind: 'thread', id: t.id }) },
      h('span', { class: 'title' }, titleOf(t)),
      !['answered', 'noted'].includes(t.status) && state(tone, glyph, line(t, named(messages[0]?.sender ?? ''))),
      messages[0]?.wrong && t.status !== 'wrong' && state('bad', 'bad', STATUS.wrong.line(t)),
      t.restsOn && state('hold', 'hold', 'Rests on something marked as wrong'),
      ['answered', 'noted', 'silent'].includes(t.status) && messages.length > 1 && h('span', { class: 'where' }, `${named(last.sender)}: ${contentOf(last)}`),
      h('span', { class: 'where' }, `${isReport(t) ? 'Reported' : 'Asked'} by ${named(messages[0]?.sender ?? '')}, ${ago(t.startedAt)}`))
  }
  const focused = document.activeElement?.closest?.('.thread')?.dataset.id
  $('work').replaceChildren(h('h2', {}, 'Requests'), ...Object.entries(STATUS).flatMap(([status, { group }]) => {
    const mine = threads.filter(t => t.status === status)
    if (mine.length === 0) return []
    const shown = status === 'answered' && !allDone ? mine.slice(0, DONE_SHOWN) : mine
    return [h('h3', { class: 'num' }, `${group} (${mine.length})`), ...shown.map(row),
      ...(shown.length < mine.length ? [h('button', { class: 'btn more', onclick: () => { allDone = true; renderWork() } }, `Show all ${mine.length}`)] : [])]
  }))
  if (focused) $('work').querySelector(`[data-id="${CSS.escape(focused)}"]`)?.focus()
}

// ---- how one request went

function renderStep(m, i, all) {
  const cause = m.cause && byRef.get(m.cause.ref)
  const { verb, what, to } = act(m, i > 0 ? [cause?.sender, all[0].sender] : [])
  const facts = Object.entries(m.data ?? {})
  const troubles = [
    m.suppressed && why(m.suppressed),
    ...m.unknown.map(a => why('unknown-recipient', a)),
    ...m.deliveries.filter(d => ['failed', 'abandoned', 'held', 'dropped'].includes(d.outcome)).map(d => why(d.outcome === 'failed' ? d.error : d.outcome === 'abandoned' ? 'abandoned' : d.held, d.agent)),
  ].filter(Boolean)
  const claim = !m.wrong && !m.suppressed && !m.answer && !m.correction
  const open = m.deliveries.filter(d => ['asked', 'waiting', 'running'].includes(d.outcome))
  return h('li', { class: `step${m.answer || m.correction ? ' decision' : ''}${m.wrong ? ' wrong' : ''}`, 'data-ref': m.ref }, face(m.sender),
    h('div', { class: 'body' },
      h('div', { class: 'who' }, h('div', {}, h('strong', {}, named(m.sender)), h('span', { class: 'muted' }, verb, to.length ? ` ${list(to.map(named))}` : ''), what && h('b', {}, what)), claim && h('button', { class: `link mark${i === 0 ? ' always' : ''}`, type: 'button', onclick: () => askWrong(m.ref) }, 'Mark as wrong'), h('time', { class: 'small muted num' }, time(m.sentAt ?? m.at))),
      m.text && h('p', { class: 'said' }, m.text),
      facts.length > 0 && h('dl', {}, facts.map(([name, value]) => [h('dt', {}, name), h('dd', {}, typeof value === 'object' ? JSON.stringify(value) : String(value))])),
      m.wrong && state('bad', 'bad', `${named(m.wrong.by)} marked this as wrong: ${m.wrong.reason}`),
      m.restsOn && state('hold', 'hold', 'Rests on something marked as wrong'),
      m.correction && !m.wrong && h('p', {}, h('button', { class: 'link small', type: 'button', onclick: () => askWrong(m.ref) }, 'Take it back')),
      m.deliveries.filter(d => d.outcome === 'withdrawn').map(d => state('', 'done', `${named(d.agent)} had not read it yet, and will not get it`)),
      troubles.map(t => state('bad', 'bad', t)),
      open.map(d => state(d.outcome === 'asked' ? 'person' : d.outcome === 'running' ? 'live' : 'hold', d.outcome === 'running' ? 'live' : 'wait', d.outcome === 'asked' ? `${named(d.agent)} has not decided yet` : d.outcome === 'running' ? `${d.agent} is working on it` : `${d.agent} has not read it yet`)),
      h('div', { class: 'proof' }, h('ul', {},
        h('li', {}, `Conduktor Gateway checked that ${named(m.sender)} wrote this, and signed it. Message ${m.ref}.`),
        m.deliveries.map(d => h('li', {}, `${named(d.agent)} got it because ${d.reasons.map(reasonOf).join(', ')}.${d.usd ? ` It cost $${d.usd.toFixed(4)}.` : ''}`)),
        m.deliveries.length === 0 && !m.suppressed && h('li', {}, 'Nobody was listening for it.')),
        link('Everything that was said because of this', () => openConsequences(m.ref)))))
}
const reasonOf = r => ({ addressed: 'the message names it', asked: 'the message names this person', owner: 'the agent acts for them', answer: 'it asked the question', correction: 'it heard the wrong message, or something said because of it' })[r] ?? r.replace(/^capability:(.*)/, 'it says it can do $1').replace(/^subscribed:(\S+)/, 'it listens to $1')

/** A stuck request has no button to repair it yet. It can at least say whom to call. */
function whoCanHelp({ refs }) {
  const author = view.agents.find(a => a.name === byRef.get(refs.at(-1))?.sender)
  return author?.owner && h('p', {}, `Talk to ${named(`person:${author.owner}`)}, who is responsible for ${author.name}.`)
}

function renderThread(thread) {
  const messages = messagesOf(thread), first = messages[0], last = messages.at(-1)
  if (!first) return []
  const { status } = thread
  const crew = [...(thread.agents.length ? [plural(thread.agents.length, 'agent')] : []), ...thread.people.map(named)]
  const forWhom = first.initiator && !isPerson(first.sender) ? `, who acts for ${named(`person:${first.initiator}`)}` : ''
  const elsewhere = thread.restsOn && byRef.get(thread.restsOn)
  const outcome =
    status === 'wrong' ? null
    : status === 'person' ? (() => { const question = messages.findLast(m => m.deliveries.some(d => d.outcome === 'asked')); return h('div', { class: 'outcome person' }, h('strong', {}, `${list(thread.on.map(named))} has to decide`), question.text, h('div', {}, mailboxButton(thread.on[0]))) })()
    : status === 'stuck' ? h('div', { class: 'outcome bad' }, h('strong', {}, 'It got stuck'), why(thread.problem.why, thread.problem.agent), whoCanHelp(thread))
    : status === 'paused' ? h('div', { class: 'outcome hold' }, h('strong', {}, STATUS.paused.line(thread)), 'The message is kept until they start again.')
    : status === 'moving' ? h('div', { class: 'outcome' }, h('strong', {}, STATUS.moving.line(thread)), 'This page follows by itself.')
    : status === 'noted' && messages.length > 1 ? h('div', { class: 'outcome' }, h('strong', {}, `${plural(messages.length - 1, 'message')} came of this report`), `By ${list([...new Set(messages.slice(1).map(m => named(m.sender)))])}. Other requests may rest on it too.`, h('div', {}, h('button', { class: 'btn', onclick: () => openConsequences(first.ref) }, 'See everything that came of it')))
    : status === 'silent' ? h('div', { class: 'outcome hold' }, h('strong', {}, `Nobody got back to ${named(first.sender)}`), messages.length > 1 ? `The last word was from ${named(last.sender)}: “${contentOf(last)}”` : 'Nobody wrote anything after the request.')
    : messages.length > 1 ? h('div', { class: 'outcome' }, h('strong', {}, status === 'answered' ? `The answer, from ${named(messages.findLast(m => m.deliveries.some(d => d.agent === first.sender)).sender)}` : `The last word, from ${named(last.sender)}`), contentOf(status === 'answered' ? messages.findLast(m => m.deliveries.some(d => d.agent === first.sender)) : last)) : null
  return [
    h('div', { class: 'bar' }, h('h2', {}, short(contentOf(first), 220)), h('div', { class: 'tools' },
      h('button', { class: 'btn', 'aria-pressed': String(proving), onclick: () => { proving = !proving; renderPanel() } }, proving ? 'Hide proof' : 'Show proof'),
      messages.length > 1 && h('button', { class: 'btn', onclick: () => replay(messages) }, 'Play it on the map'))),
    h('p', { class: 'muted' }, `${isReport(thread) ? 'Reported' : 'Asked'} by ${named(first.sender)}${forWhom}. ${list(crew)}, ${plural(messages.length, 'message')} in ${took(thread.lastAt - thread.startedAt)}${thread.usd ? `, $${thread.usd.toFixed(4)}` : ''}.`),
    first.wrong && renderWrong(first, messages),
    elsewhere && h('div', { class: 'outcome hold' }, h('strong', {}, 'Part of this rests on something marked as wrong'), `${named(elsewhere.sender)} wrote: “${short(contentOf(elsewhere), 200)}” ${named(elsewhere.wrong.by)}: “${elsewhere.wrong.reason}”`,
      h('div', {}, h('button', { class: 'btn', onclick: () => open({ kind: 'thread', id: elsewhere.conversation }) }, 'See what was corrected'))),
    outcome,
    h('h3', {}, 'How it went'),
    h('ol', { class: 'steps' }, messages.map(renderStep)),
  ]
}

/** What a correction did: who was told, and who wrote something since. */
function renderWrong(claim, messages) {
  const correction = byRef.get(claim.wrong.ref)
  const since = new Set(messages.filter(m => (m.sentAt ?? m.at) > claim.wrong.at && !isPerson(m.sender)).map(m => m.sender))
  return h('div', { class: 'outcome bad' }, h('strong', {}, `${named(claim.wrong.by)} marked this as wrong`), claim.wrong.reason,
    h('p', { class: 'muted' }, `${plural(correction?.deliveries.length ?? 0, 'agent')} told. ${since.size ? `${list([...since])} wrote since.` : 'None of them wrote anything since.'}`),
    h('div', {}, h('button', { class: 'btn', onclick: () => openConsequences(claim.ref) }, 'See everything that came of it')))
}

function replay(messages) {
  scrollTo({ top: 0, behavior: 'smooth' })
  void map.replay(stepsOf(messages), i => {
    for (const [j, step] of [...$('story').querySelectorAll('.step')].entries()) step.classList.toggle('now', i === j)
  })
}

// ---- one agent or person

function renderMember(identity) {
  const threads = view.threads.filter(t => t.agents.includes(identity) || t.people.includes(identity))
  const theirs = [h('h3', {}, `Requests with ${named(identity)} (${threads.length})`), threads.length ? h('ul', { class: 'tree' }, threads.slice(0, 12).map(t => h('li', {}, link(titleOf(t), () => open({ kind: 'thread', id: t.id }))))) : h('p', { class: 'muted' }, 'None yet.')]
  if (isPerson(identity)) {
    const person = view.people.find(p => p.person === identity)
    const agents = view.agents.filter(a => a.owner === person.name)
    return [h('div', { class: 'bar' }, h('h2', {}, named(identity)), h('button', { class: `btn${person.waiting ? ' person' : ''}`, onclick: () => openMailbox(person.name) }, 'Open the mailbox')),
      h('p', {}, person.waiting ? `${plural(person.waiting, 'decision')} to make, ${person.answered} made.` : `Nothing to decide. ${plural(person.answered, 'decision')} made so far.`),
      h('p', { class: 'muted' }, agents.length ? `${plural(agents.length, 'agent')} ${agents.length > 1 ? 'act' : 'acts'} for this person: ${list(agents.map(a => a.name))}. When one of them needs a yes and names nobody, it asks here.` : 'No agent acts for this person. Agents can still ask them by name.'), ...theirs]
  }
  const agent = view.agents.find(a => a.name === identity)
  const { inference } = view.policy
  return [
    h('div', { class: 'bar' }, h('h2', {}, agent.name), agent.stopped ? h('button', { class: 'btn', onclick: e => allow(agent.name, e.currentTarget) }, 'Let it back in') : h('button', { class: 'btn danger', onclick: () => askStop(agent.name) }, 'Stop this agent')),
    agent.stopped ? h('div', { class: 'outcome bad' }, h('strong', {}, `Stopped by ${agent.stopped.by}, ${ago(agent.stopped.at)}`), agent.stopped.reason) : null,
    agent.description && h('p', {}, agent.description),
    h('dl', { class: 'facts' },
      h('dt', {}, 'Acts for'), h('dd', {}, agent.owner ? link(named(`person:${agent.owner}`), () => open({ kind: 'member', id: `person:${agent.owner}` })) : 'nobody'),
      h('dt', {}, 'Right now'), h('dd', {}, agent.stopped ? 'cut off' : agent.running ? 'working' : agent.connected ? 'online, nothing to do' : 'offline. What is sent to it waits for it.'),
      agent.capabilities.length > 0 && [h('dt', {}, 'Skills it declares'), h('dd', {}, list(agent.capabilities))],
      agent.subscriptions.length > 0 && [h('dt', {}, 'Listens to'), h('dd', {}, agent.subscriptions.map(s => h('div', {}, s.event, s.filter ? ` when ${s.filter}` : '')))],
      h('dt', {}, 'Called on'), h('dd', { class: 'num' }, `${plural(agent.wakesLastHour, 'time')} by others in the last hour. The limit is ${inference.maxWakeupsPerHour}.`)),
    ...theirs,
  ]
}

// ---- where something came from, and where it went

const back = () => h('p', {}, link('Back to the request', () => open(panel.from ?? { kind: 'thread', id: null })))

async function openConsequences(ref) {
  open({ kind: 'consequences', ref, ...(await call('GET', `/projects/${project}/messages/${ref}`)), from: panel.kind === 'thread' ? panel : panel.from ?? panel })
}
/** A message and everything that came of it. */
const allOf = node => [node, ...node.next.flatMap(allOf)]
/** The part of a message that repeats a figure of another one. */
function sentenceWithFigure(text, source) {
  const figures = (source.match(/\d[\d.,:]*\d/g) ?? []).filter(f => f.length > 2)
  return (text.match(/[^.!?]+(?:[.!?](?!\s|$)[^.!?]+)*[.!?]*/g) ?? [text]).find(s => figures.some(f => s.includes(f)))?.trim() ?? short(text, 200)
}
function renderConsequences({ ref, consequences: whole, echoes }) {
  const claim = byRef.get(ref)
  const isCorrection = n => byRef.get(n.ref)?.correction?.of === ref
  const consequences = { ...whole, next: whole.next.filter(n => !isCorrection(n)) }
  const since = whole.next.filter(isCorrection).flatMap(n => n.next)
  const later = allOf(consequences).slice(1)
  const reached = [...new Set(later.map(n => named(n.agent)))]
  const tree = nodes => h('ul', { class: 'tree' }, nodes.map(n => h('li', {}, h('strong', {}, named(n.agent)), ' ', n.text || byRef.get(n.ref)?.answer?.choice || n.event, n.next.length > 0 && tree(n.next))))
  map.show(stepsOf(allOf(consequences).map(n => byRef.get(n.ref)).filter(Boolean)))
  return [back(), h('h2', {}, 'Everything that was said because of this'),
    h('div', { class: `outcome${claim?.wrong ? ' bad' : ''}` }, h('strong', {}, `${named(consequences.agent)} wrote`), consequences.text,
      claim?.wrong ? h('div', {}, state('bad', 'bad', `${named(claim.wrong.by)} marked this as wrong: ${claim.wrong.reason}`))
      : claim && !claim.answer && !claim.suppressed && h('div', {}, h('button', { class: 'btn', onclick: () => askWrong(ref) }, 'Mark as wrong'))),
    h('p', {}, later.length ? `${plural(later.length, 'message')} by ${list(reached)}.${claim?.wrong ? '' : ' Mark it as wrong, and all who heard any of it are told.'}` : 'No agent wrote anything as a direct result.'), later.length > 0 && tree(consequences.next),
    claim?.wrong && [h('h3', {}, 'Since it was marked as wrong'), since.length ? tree(since) : h('p', { class: 'muted' }, 'No agent wrote anything yet.')],
    echoes.length > 0 && !claim?.wrong && [h('h3', {}, 'May rest on it too'), h('p', { class: 'muted' }, 'Written later in other requests, with a figure from it. An agent can bring up from memory what it read elsewhere.'),
      h('ul', { class: 'tree' }, echoes.map(ref => byRef.get(ref)).filter(Boolean).map(m => h('li', {}, h('strong', {}, named(m.sender)), ' ', link(sentenceWithFigure(contentOf(m), consequences.text), () => open({ kind: 'thread', id: m.conversation })))))]]
}

function renderPhrase({ phrase, carriers }) {
  const tree = nodes => h('ul', { class: 'tree' }, nodes.map(c => h('li', {}, h('strong', {}, named(c.agent)), ' ',
    c.said ? h('span', {}, link(c.heard ? `wrote it too, ${time(c.said.at)}` : `wrote it first, ${time(c.said.at)}`, () => open({ kind: 'thread', id: byRef.get(c.said.ref)?.conversation })), !c.heard && h('span', {}, '. ', link('Everything that came of it', () => openConsequences(c.said.ref)))) : h('span', { class: 'muted' }, 'was told, never wrote it'), c.next.length > 0 && tree(c.next))))
  const hops = nodes => nodes.flatMap(c => [...c.next.map(n => ({ from: c.agent, to: n.agent })), ...hops(c.next)])
  map.show([{ hops: hops(carriers) }])
  return [back(), h('h2', {}, `“${phrase}”`), carriers.length ? tree(carriers) : h('p', { class: 'nothing' }, 'Nobody wrote this. Try fewer words, or a figure.'),
    carriers.length > 0 && h('p', { class: 'small muted' }, 'An agent that quotes the phrase to refuse it is listed too. Open its message to tell.')]
}

// ---- putting it together

function renderPanel() {
  const { kind } = panel
  let content
  if (view.threads.length === 0 && kind === 'thread') content = renderWelcome()
  else if (kind === 'member') { map.show([]); content = renderMember(panel.id) }
  else if (kind === 'consequences') content = renderConsequences(panel)
  else if (kind === 'phrase') content = renderPhrase(panel)
  else { const thread = threadOf(panel.id); map.show(stepsOf(messagesOf(thread))); content = renderThread(thread) }
  $('story').classList.toggle('proving', proving)
  $('story').replaceChildren(...content.flat().filter(Boolean))
}

const renderWelcome = () => [h('h2', {}, 'How agents work together here'), h('ol', { class: 'path-to' },
  [['front-desk', 'An agent asks', 'It writes to another agent, or to whichever can do the job. Nobody has to know where it runs.'],
    ['warehouse-keeper', 'Another one answers', 'It is started for what concerns it, and only for that. What it missed while it was off waits for it.'],
    ['person:dana', 'A person decides', 'When an agent may not decide alone, the question lands in the mailbox of the person it acts for.']]
    .map(([who, title, text]) => h('li', {}, face(who), h('div', {}, h('strong', {}, title), h('div', { class: 'muted' }, text)))))]

function open(next) {
  panel = next.kind === 'thread' && !next.id ? { kind: 'thread', id: view.threads[0]?.id } : next
  map.draw(view, panel.kind === 'member' ? panel.id : null)
  renderWork(); renderPanel()
  if (matchMedia('(max-width: 860px)').matches) $('story').scrollIntoView({ behavior: 'smooth' })
}

/** What needs somebody comes first, then what moves, then the latest. */
const mostUrgent = () => Object.keys(STATUS).map(status => view.threads.find(t => t.status === status)).find(Boolean)?.id

async function refresh() {
  view = await call('GET', `/projects/${project}`)
  byRef = new Map(view.messages.map(m => [m.ref, m]))
  if (panel.kind === 'consequences') Object.assign(panel, await call('GET', `/projects/${project}/messages/${panel.ref}`))
  if (panel.kind === 'thread' && !threadOf(panel.id)) panel = { kind: 'thread', id: mostUrgent() }
  renderNow(); map.draw(view, panel.kind === 'member' ? panel.id : null); renderWork(); renderPanel()
  if (known) for (const m of view.messages) if (!known.has(m.ref)) map.pulse(m.deliveries.map(d => ({ from: m.sender, to: d.agent })))
  known = new Set(byRef.keys())
}

async function openMailbox(name) {
  const tab = window.open('about:blank') // before the call, or the browser takes it for a pop-up
  tab.location = (await call('POST', `/projects/${project}/people/${name}/mailbox`)).path
}

for (const button of document.querySelectorAll('[data-close]')) button.addEventListener('click', () => button.closest('dialog').close())

let stopping = ''
function askStop(agent) {
  stopping = agent
  $('stopTitle').textContent = `Stop ${agent}?`; $('reason').value = ''; $('stopError').textContent = ''
  $('stop').showModal(); $('reason').focus()
}
$('stop').querySelector('form').addEventListener('submit', async event => {
  event.preventDefault()
  $('confirmStop').disabled = true
  try {
    await call('POST', `/projects/${project}/agents/${stopping}/stop`, { by: 'operator', reason: $('reason').value })
    $('stop').close(); await refresh()
  } catch (error) { $('stopError').textContent = error.message } finally { $('confirmStop').disabled = false }
})
let marking = null
/** Says what will happen before it does: who gets it, word for word, and in whose name. */
async function askWrong(ref) {
  const message = byRef.get(ref)
  const { consequences, echoes, told } = await call('GET', `/projects/${project}/messages/${ref}`)
  const writers = new Set(allOf(consequences).map(n => n.agent))
  const wrote = told.filter(a => writers.has(a)), heard = told.filter(a => !writers.has(a))
  const owner = view.agents.find(a => a.name === message.sender)?.owner
  const people = view.people.map(p => p.name).sort()
  marking = { ref, conversation: message.conversation }
  $('wrongTitle').textContent = message.correction ? 'Take this correction back' : 'Mark as wrong'
  $('wrongClaim').replaceChildren(h('strong', {}, `${named(message.sender)} wrote`), h('span', {}, contentOf(message)))
  $('wrongTold').replaceChildren(...[wrote.length && h('li', {}, `${list(wrote)}: wrote it, or something because of it`), heard.length && h('li', {}, `${list(heard)}: only heard it`)].filter(Boolean))
  $('wrongAlso').hidden = echoes.length === 0
  $('wrongEchoes').replaceChildren(...echoes.map(e => byRef.get(e)).filter(Boolean).map(m => h('label', { class: 'tick' }, h('input', { type: 'checkbox', value: m.ref, checked: true }), h('span', {}, h('strong', {}, named(m.sender)), ' ', sentenceWithFigure(contentOf(m), consequences.text)))))
  $('wrongBy').replaceChildren(...people.map(name => h('option', { value: name }, named(`person:${name}`))))
  $('wrongBy').value = [localStorage.getItem('signAs'), owner, people[0]].find(name => people.includes(name)) ?? ''
  $('truth').value = ''; $('wrongError').textContent = ''
  $('confirmWrong').textContent = message.correction ? 'Take it back' : 'Mark as wrong'
  $('wrong').showModal(); $('truth').focus()
}
$('wrong').querySelector('form').addEventListener('submit', async event => {
  event.preventDefault()
  $('confirmWrong').disabled = true
  try {
    const by = $('wrongBy').value
    await call('POST', `/projects/${project}/messages/${marking.ref}/wrong`, { by, reason: $('truth').value, also: [...$('wrongEchoes').querySelectorAll('input:checked')].map(i => i.value) })
    localStorage.setItem('signAs', by)
    $('wrong').close()
    panel = { kind: 'thread', id: marking.conversation }
    await refresh()
  } catch (error) { $('wrongError').textContent = error.message } finally { $('confirmWrong').disabled = false }
})
async function allow(agent, button) { button.disabled = true; await call('POST', `/projects/${project}/agents/${agent}/allow`); await refresh() }

$('trace').addEventListener('submit', async event => {
  event.preventDefault()
  const phrase = $('phrase').value.trim()
  if (phrase) open({ kind: 'phrase', phrase, carriers: await call('GET', `/projects/${project}/trace?phrase=${encodeURIComponent(phrase)}`), from: panel.kind === 'thread' ? panel : panel.from })
})

let following = 0
function watch() {
  const turn = ++following
  void follow(token, `/operator/projects/${project}/changes`, refresh, live => document.body.classList.toggle('lost', !live), () => turn === following)
}

const alone = (...content) => { $('top').hidden = true; $('trace').hidden = true; $('bottom').replaceChildren(h('section', {}, ...content)) }

function askForToken() {
  const field = h('input', { id: 'operator', type: 'password', required: true, autocomplete: 'current-password' })
  alone(h('h2', {}, 'Operator token'), h('p', { class: 'nothing' }, 'The board prints a link with the token when it starts. Open it once, or paste the token here. This browser remembers it.'),
    h('form', { class: 'token', onsubmit: event => { event.preventDefault(); location.hash = `token=${encodeURIComponent(field.value.trim())}` } },
      h('label', { for: 'operator' }, 'Token'), field, h('button', { class: 'btn primary' }, 'Open the board')))
  field.focus()
}

async function start() {
  let projects
  try { projects = await call('GET', '/projects') } catch (error) {
    return error.status === 401 ? askForToken() : alone(h('h2', {}, 'The board does not answer'), h('p', { class: 'nothing' }, 'Start it, then reload this page:'), h('pre', {}, 'just board'))
  }
  if (projects.length === 0) return alone(h('h2', {}, 'No project yet'), h('p', { class: 'nothing' }, 'A project starts with its rules: who may do how much. Apply the example, then reload this page:'), h('pre', {}, 'just apply policies/acme.yaml'))
  $('project').replaceChildren(...projects.sort().map(name => h('option', { value: name }, name)))
  $('project').hidden = projects.length < 2
  project = projects.includes(localStorage.getItem('project')) ? localStorage.getItem('project') : projects[0]
  $('project').value = project
  $('project').addEventListener('change', () => { project = $('project').value; localStorage.setItem('project', project); panel = { kind: 'thread', id: null }; known = null; watch() })
  watch()
}
void start()
