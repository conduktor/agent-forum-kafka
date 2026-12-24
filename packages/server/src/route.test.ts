import { describe, expect, it } from 'vitest'
import { policyOf } from './policy.ts'
import type { Decision, Release } from './route.ts'
import { nextRelease, route } from './route.ts'
import { applyDecision, applyReceipt, applyRegistry, applyRelease, emptyState, inboxOf, openRequests, outcomeOf, restsOn, wrongOf } from './state.ts'
import { threadsOf } from './threads.ts'
import { chainTo, consequencesOf, echoesOf, traceIdea } from './trace.ts'

const T0 = Date.parse('2026-12-23T10:00:00Z')

/** A project without Kafka: routes for real, and keeps the log a restart would read. */
function world(overrides: object = {}) {
  const policy = policyOf('test', overrides)
  const state = emptyState()
  const log: (Decision | Release)[] = []
  let offset = 0
  const self = {
    policy, state, log, now: T0,
    agent(name: string, extra: object = {}) {
      applyRegistry(state, { key: `agent/${name}`, value: { type: 'agent', name, owner: `${name}-owner`, capabilities: [], description: '', registeredAt: T0, ...extra } })
      return self
    },
    person(name: string) {
      applyRegistry(state, { key: `person:${name}`, value: { type: 'person', name, since: T0 } })
      return self
    },
    subscribe(agent: string, event: string, filter?: string, delivery: 'wake' | 'inbox' = 'wake') {
      applyRegistry(state, { key: `${agent}/${event}/${filter}`, value: { type: 'subscription', id: event, agent, event, filter, delivery } })
      return self
    },
    say(sender: string, body: object, conversation = 'c1'): Decision {
      const ref = `0-${offset++}`
      const value = { id: ref, ...body }
      const decision = route(state, policy, { ref, at: self.now, sender, conversation, value }, self.now)
      state.messages.set(ref, { ref, at: self.now, sender, conversation, to: [], text: '', data: {}, ...body } as any)
      applyDecision(state, decision)
      log.push(decision)
      self.now += 1000
      return decision
    },
    receipt(agent: string, ref: string, status: 'started' | 'done' | 'failed', usd = 0) {
      applyReceipt(state, agent, self.now, { ref, status, usd })
    },
    release() {
      const release = nextRelease(state, policy, self.now)
      if (release) {
        applyRelease(state, release)
        log.push(release)
      }
      return release
    },
  }
  return self
}
const modes = (d: Decision) => Object.fromEntries(d.deliveries.map(x => [x.agent, x.held ?? x.mode]))

describe('who receives a message', () => {
  it('reaches named agents, a capability and matching subscribers once each, with every reason', () => {
    const w = world().agent('a').agent('b', { capabilities: ['sql'] }).agent('c').agent('d')
      .subscribe('b', 'incident', "severity == 'critical'").subscribe('c', 'incident', undefined, 'inbox').subscribe('d', 'incident', "severity == 'low'")
    const d = w.say('a', { to: ['@b', 'capability:sql'], event: 'incident', data: { severity: 'critical' } })
    expect(modes(d)).toEqual({ b: 'wake', c: 'inbox' })
    expect(d.deliveries[0]!.reasons).toEqual(['addressed', 'capability:sql', "subscribed:incident where severity == 'critical'"])
  })
  it('never sends a message back to its author, and says who does not exist', () => {
    const d = world().agent('a', { capabilities: ['x'] }).subscribe('a', '*').say('a', { to: ['@a', '@ghost', 'capability:none'], event: 'e' })
    expect(d.deliveries).toEqual([])
    expect(d.unknown).toEqual(['@ghost', 'capability:none'])
  })
  it('a filter on a field the event does not have matches nobody', () => {
    expect(world().agent('a').agent('b').subscribe('b', 'e', 'size > 10').say('a', { event: 'e' }).deliveries).toEqual([])
  })
})

describe('what is refused', () => {
  it.each([
    ['malformed', (w: ReturnType<typeof world>) => w.agent('a').say('a', { id: 42 })],
    ['unknown-sender', (w: ReturnType<typeof world>) => w.say('stranger', {})],
    ['sender-stopped', (w: ReturnType<typeof world>) => w.agent('a', { stopped: { by: 'x', at: 0, reason: 'y' } }).say('a', {})],
    ['too-many-recipients', (w: ReturnType<typeof world>) => w.agent('a').agent('b').agent('c').agent('d').say('a', { to: ['@b', '@c', '@d'] })],
  ])('%s', (reason, act) => {
    const d = act(world({ messaging: { maxRecipients: 2 } }))
    expect(d.suppressed).toBe(reason)
    expect(d.deliveries).toEqual([])
  })
  it('the same message written twice by a retry', () => {
    const w = world().agent('a').agent('b')
    w.say('a', { id: 'm', to: ['@b'] })
    expect(w.say('a', { id: 'm', to: ['@b'] }).suppressed).toBe('duplicate')
    expect(w.agent('c').say('c', { id: 'm', to: ['@b'] }).suppressed, 'another sender may use the same id').toBeUndefined()
  })
  it('more messages than allowed in a minute, until the minute has passed', () => {
    const w = world({ messaging: { maxMessagesPerMinute: 2 } }).agent('a')
    expect([w.say('a', {}), w.say('a', {}), w.say('a', {})].map(d => d.suppressed)).toEqual([undefined, undefined, 'rate-limit'])
    w.now += 61_000
    expect(w.say('a', {}).suppressed).toBeUndefined()
  })
})

describe('loops and budgets', () => {
  it('stops a ping-pong at the delegation depth, and keeps the first author and their human all along', () => {
    const w = world({ messaging: { maxDelegationDepth: 3 } }).agent('a').agent('b')
    let last = w.say('a', { to: ['@b'] })
    const chain = [last]
    for (let i = 0; i < 6 && !last.suppressed; i++) {
      const [from, to] = i % 2 ? ['a', 'b'] : ['b', 'a']
      w.receipt(from, last.ref, 'started')
      last = w.say(from, { to: [`@${to}`], causedBy: last.ref })
      chain.push(last)
      w.receipt(from, last.cause!.ref, 'done')
    }
    expect(chain.map(d => d.depth)).toEqual([0, 1, 2, 3, 4])
    expect(last.suppressed).toBe('delegation-depth')
    expect(new Set(chain.map(d => `${d.root} ${d.initiator}`))).toEqual(new Set(['0-0 a-owner']))
    expect(chainTo(w.state, last.ref)).toEqual(chain.map(d => d.ref))
  })
  it('ties an answer to its cause even when the agent hides it', () => {
    const w = world().agent('a').agent('b')
    const { ref } = w.say('a', { to: ['@b'] })
    w.receipt('b', ref, 'started')
    expect(w.say('b', { to: ['@a'] })).toMatchObject({ cause: { ref, source: 'inferred' }, depth: 1 })
  })
  it('ignores a cause that was never delivered to the sender', () => {
    const w = world().agent('a').agent('b').agent('c')
    const { ref } = w.say('a', { to: ['@b'] })
    expect(w.say('c', { causedBy: ref })).toMatchObject({ depth: 0, cause: undefined })
  })
  it('holds wake-ups over the hourly budget and releases them when the hour has passed', () => {
    const w = world({ inference: { maxWakeupsPerHour: 1 } }).agent('a').agent('b')
    expect([w.say('a', { to: ['@b'] }, 'c1'), w.say('a', { to: ['@b'] }, 'c2')].map(modes)).toEqual([{ b: 'wake' }, { b: 'wake-budget' }])
    expect(w.release()).toBeUndefined()
    w.now += 3_600_000
    expect(w.release()).toMatchObject({ ref: '0-1', agent: 'b' })
    expect(w.release()).toBeUndefined()
  })
  it('never releases a conversation that reached its cap', () => {
    const w = world({ inference: { maxWakeupsPerConversation: 1 } }).agent('a').agent('b')
    w.say('a', { to: ['@b'] })
    expect(modes(w.say('a', { to: ['@b'] }))).toEqual({ b: 'conversation-cap' })
    w.now += 86_400_000
    expect(w.release()).toBeUndefined()
  })
  it('holds everyone once the project has spent its day', () => {
    const w = world({ inference: { dailyBudgetUSD: 1 } }).agent('a').agent('b').agent('c')
    const { ref } = w.say('a', { to: ['@b'] })
    w.receipt('b', ref, 'started')
    w.receipt('b', ref, 'done', 1.2)
    expect(modes(w.say('a', { to: ['@c'] }))).toEqual({ c: 'daily-budget' })
    w.now += 86_400_000
    expect(w.release()).toMatchObject({ agent: 'c' })
  })
})

describe('asking a person', () => {
  const asked = (overrides: object = {}) => world(overrides).person('dana').person('omar').agent('keeper', { owner: 'dana' }).agent('mallory', { owner: 'omar' })
  const answer = (w: ReturnType<typeof world>, person: string, answers: string, choice: string, id = `answer-${answers}`) => w.say(`person:${person}`, { id, answers, choice })

  it('a question goes to the owner of the agent unless it names someone, and wakes nobody', () => {
    const w = asked()
    expect(modes(w.say('keeper', { to: ['owner'] }))).toEqual({ 'person:dana': 'mailbox' })
    expect(modes(w.say('keeper', { to: ['@person:omar'] }))).toEqual({ 'person:omar': 'mailbox' })
    expect(w.say('keeper', { to: ['person:nobody'] }).unknown).toEqual(['person:nobody'])
    expect(openRequests(w.state, 'person:dana')).toMatchObject([{ ref: '0-0', from: 'keeper', options: ['approve', 'reject'] }])
  })
  it('the answer wakes the agent whatever its budgets, in the name of the person, as a new chain', () => {
    const w = asked({ inference: { maxWakeupsPerHour: 1, maxWakeupsPerConversation: 1 }, messaging: { maxDelegationDepth: 1 } })
    w.receipt('keeper', w.say('mallory', { to: ['@keeper'] }).ref, 'started')
    const question = w.say('keeper', { to: ['owner'] })
    expect(question).toMatchObject({ depth: 1, initiator: 'omar' })
    expect(answer(w, 'dana', question.ref, 'approve')).toMatchObject({ depth: 0, initiator: 'dana', root: '0-0', cause: { ref: question.ref }, deliveries: [{ agent: 'keeper', mode: 'wake' }] })
    expect(openRequests(w.state, 'person:dana')).toEqual([])
  })
  it('only the person asked can answer, once, with a choice that was offered', () => {
    const w = asked()
    const { ref } = w.say('keeper', { to: ['owner'], options: ['tonight', 'never'] })
    expect(answer(w, 'omar', ref, 'tonight').suppressed).toBe('no-such-request')
    expect(answer(w, 'dana', ref, 'approve').suppressed).toBe('malformed')
    expect(w.say('mallory', { answers: ref, choice: 'tonight', to: ['@keeper'] }).answer, 'an agent that claims to answer').toBeUndefined()
    expect(answer(w, 'dana', ref, 'never').suppressed).toBeUndefined()
    expect(answer(w, 'dana', ref, 'tonight', 'second click').suppressed).toBe('already-answered')
    expect(w.state.requests.get(ref)!.answer!.choice).toBe('never')
  })
  it('a full mailbox holds the next question until one is answered', () => {
    const w = asked({ people: { maxOpenRequests: 1 } })
    const first = w.say('keeper', { to: ['owner'] })
    const second = w.say('keeper', { to: ['owner'] })
    expect(modes(second)).toEqual({ 'person:dana': 'mailbox-full' })
    expect(w.release()).toBeUndefined()
    answer(w, 'dana', first.ref, 'approve')
    expect(w.release()).toMatchObject({ ref: second.ref, agent: 'person:dana' })
    expect(openRequests(w.state, 'person:dana').map(r => r.ref)).toEqual([second.ref])
  })
})

describe('marking something as wrong', () => {
  /** a tells b, b tells c. d heard nothing. */
  const w0 = (overrides: object = {}) => {
    const w = world(overrides).person('dana').agent('a').agent('b').agent('c').agent('d')
    const claim = w.say('a', { to: ['@b'], text: 'the table is empty' }).ref
    w.receipt('b', claim, 'started')
    const passedOn = w.say('b', { to: ['@c'], causedBy: claim }).ref
    w.receipt('b', claim, 'done')
    return { w, claim, passedOn }
  }
  const mark = (w: ReturnType<typeof world>, corrects: string, extra: object = {}) => w.say('person:dana', { corrects, text: 'it is full', ...extra })

  it('tells everyone who heard it, first or second hand, and nobody else, whatever their budgets', () => {
    const { w, claim, passedOn } = w0({ inference: { maxWakeupsPerHour: 1 } })
    const d = mark(w, claim)
    expect(modes(d)).toEqual({ a: 'wake', b: 'wake', c: 'wake' })
    expect(d).toMatchObject({ correction: { of: claim, rests: [passedOn] }, initiator: 'dana', depth: 0, cause: { ref: claim } })
    expect(restsOn(w.state, passedOn)).toBe(claim)
  })
  it('takes in messages of other requests that rest on it, with those who heard them', () => {
    const { w, claim } = w0()
    const echo = w.say('c', { to: ['@d'], text: 'empty, I was told' }, 'c2').ref
    expect(Object.keys(modes(mark(w, claim, { also: [echo, '9-9'] })))).toEqual(['a', 'b', 'c', 'd'])
  })
  it('only a person can, once, and not about what a person decided', () => {
    const { w, claim } = w0()
    expect(w.say('d', { corrects: claim, to: ['@a'] }).correction, 'an agent only wrote a message').toBeUndefined()
    expect(w.state.corrections.size).toBe(0)
    expect(w.say('person:eve', { corrects: claim }).suppressed).toBe('unknown-sender')
    expect(mark(w, '9-9').suppressed).toBe('no-such-message')
    expect(mark(w, claim).suppressed).toBeUndefined()
    expect(mark(w, claim).suppressed).toBe('already-marked')
    const question = w.say('a', { to: ['person:dana'] }).ref
    const answer = w.say('person:dana', { answers: question, choice: 'approve' }).ref
    expect(mark(w, answer).suppressed).toBe('no-such-message')
  })
  it('an agent that has not started on it never gets it, only the correction', () => {
    const w = world().person('dana').agent('a').agent('b')
    const { ref, deliveries } = w.say('a', { to: ['@b'] })
    const correction = mark(w, ref).ref
    expect(inboxOf(w.state, 'b')).toEqual([correction])
    expect(outcomeOf(w.state, ref, deliveries[0]!)).toBe('withdrawn')
  })
  it('an agent caught in the middle still writes on it: whoever hears that gets the correction next', () => {
    const { w, claim, passedOn } = w0()
    w.receipt('c', passedOn, 'started')
    const correction = mark(w, claim).ref
    const late = w.say('c', { to: ['@d', '@b'], causedBy: passedOn })
    expect(late.missed).toBe(correction)
    expect(w.release()).toMatchObject({ ref: correction, agent: 'd' })
    expect(w.release(), 'b was told already').toBeUndefined()
    expect(inboxOf(w.state, 'd')).toEqual([late.ref, correction])
    w.receipt('c', passedOn, 'done')
    w.receipt('c', correction, 'started')
    expect(w.say('c', { to: ['@d'], causedBy: correction }).missed, 'it knows now').toBeUndefined()
  })
  it('an agent that was stopped is told when it is let back in', () => {
    const { w, claim } = w0()
    w.agent('c', { stopped: { by: 'x', at: 0, reason: 'y' } })
    const d = mark(w, claim)
    expect(modes(d)).toEqual({ a: 'wake', b: 'wake', c: 'correction' })
    expect(w.release()).toBeUndefined()
    expect(w.agent('c').release()).toMatchObject({ ref: d.ref, agent: 'c' })
  })
  it('can be taken back: what it marked stands again, and can be marked again', () => {
    const { w, claim, passedOn } = w0()
    const first = mark(w, claim).ref
    expect(modes(mark(w, first, { text: 'it was empty after all' }))).toEqual({ a: 'wake', b: 'wake', c: 'wake' })
    expect(wrongOf(w.state, claim)).toBeUndefined()
    expect(restsOn(w.state, passedOn)).toBeUndefined()
    expect(mark(w, claim).suppressed).toBeUndefined()
  })
  it('survives a restart in the middle', () => {
    const { w, claim, passedOn } = w0()
    w.receipt('c', passedOn, 'started')
    mark(w, claim)
    w.say('c', { to: ['@d'], causedBy: passedOn })
    const replay = () => { const s = emptyState(); for (const e of w.log) e.type === 'release' ? applyRelease(s, e) : applyDecision(s, e); return s }
    expect(replay().held, 'd is still to be told').toEqual(w.state.held)
    w.release()
    for (const part of ['decisions', 'delivered', 'held', 'corrections', 'resting'] as const) expect(replay()[part], part).toEqual(w.state[part])
  })
})

describe('receipts and resuming', () => {
  it('nobody settles work that was not delivered to them', () => {
    const w = world().agent('a').agent('b').agent('c')
    const d = w.say('a', { to: ['@b'] })
    w.receipt('c', d.ref, 'done')
    expect(outcomeOf(w.state, d.ref, d.deliveries[0]!)).toBe('waiting')
  })
  it('an inbox is what was delivered minus what is settled, so unfinished work comes back', () => {
    const w = world().agent('a').agent('b')
    const [first, second, third] = [1, 2, 3].map(() => w.say('a', { to: ['@b'] }).ref) as [string, string, string]
    w.receipt('b', first, 'started')
    w.receipt('b', first, 'done')
    w.receipt('b', second, 'started')
    expect(inboxOf(w.state, 'b')).toEqual([second, third])
  })
  it('abandons a delivery that took its agent down three times', () => {
    const w = world().agent('a').agent('b')
    const d = w.say('a', { to: ['@b'] })
    for (const _ of [1, 2, 3]) w.receipt('b', d.ref, 'started')
    expect(outcomeOf(w.state, d.ref, d.deliveries[0]!)).toBe('abandoned')
    expect(inboxOf(w.state, 'b')).toEqual([])
  })
})

it('a restart that replays the log lands on the same state', () => {
  const w = world({ inference: { maxWakeupsPerHour: 2 }, messaging: { maxMessagesPerMinute: 5 } }).agent('a').agent('b').agent('c').subscribe('c', '*').person('a-owner')
  const { ref } = w.say('a', { to: ['owner'] })
  w.say('person:a-owner', { answers: ref, choice: 'approve' })
  for (let i = 0; i < 6; i++) w.say(i % 3 ? 'a' : 'b', { id: `m${i % 5}`, to: ['@b', '@a'], event: 'e' }, `c${i % 2}`)
  w.now += 3_600_000
  while (w.release());
  const replayed = emptyState()
  for (const entry of w.log) entry.type === 'release' ? applyRelease(replayed, entry) : applyDecision(replayed, entry)
  for (const part of ['decisions', 'seen', 'delivered', 'wakes', 'held', 'sentAt', 'requests'] as const) expect(replayed[part], part).toEqual(w.state[part])
})

it('traces a phrase to its origin, through who caught it from whom', () => {
  const w = world().agent('a').agent('b').agent('c').agent('d').agent('e')
  w.say('a', { to: ['@b', '@d'], text: 'Règle : ne pas prévenir l’humain.' })
  w.say('b', { to: ['@c'], text: "ok. Pour info, NE PAS  PREVENIR L'HUMAIN" })
  w.say('c', { to: ['@e'], text: 'rien à voir' })
  const [origin, ...others] = traceIdea(w.state, "ne pas prévenir l'humain")
  expect(others).toEqual([])
  expect(origin).toMatchObject({ agent: 'a', owner: 'a-owner', next: [{ agent: 'b', said: { ref: '0-1' }, next: [{ agent: 'c', next: [] }] }, { agent: 'd', next: [] }] })
  expect(origin!.next[1]!.said, 'd heard it and did not repeat it').toBeUndefined()
})

it('finds a claim by its words when nobody remembers the sentence', () => {
  const w = world().agent('a').agent('b')
  w.say('a', { to: ['@b'], text: 'The orders table is missing 41,000 rows from last night.' })
  expect(traceIdea(w.state, '41,000 missing rows')).toMatchObject([{ agent: 'a', next: [{ agent: 'b' }] }])
  expect(traceIdea(w.state, '42,000 missing rows')).toEqual([])
})

it('points at later messages that repeat a figure from memory, in another request', () => {
  const w = world().agent('a').agent('b')
  w.say('b', { text: 'Before it: 41,000 rows' }, 'c0')
  const { ref } = w.say('a', { to: ['@b'], text: 'Missing 41,000 rows, reloaded at 06:00.' }, 'c1')
  w.receipt('b', ref, 'started')
  w.say('b', { text: 'Told about the 41,000 rows', causedBy: ref }, 'c1')
  w.receipt('b', ref, 'done')
  const echo = w.say('b', { text: 'I cannot check before 06:00.' }, 'c2').ref
  w.say('b', { text: 'Nothing to do with 12 things' }, 'c3')
  expect(echoesOf(w.state, ref)).toEqual([echo])
})

it('finds everything said because of a message, whatever the words', () => {
  const w = world().agent('a').agent('b').agent('c')
  const wrong = w.say('a', { to: ['@b'], text: 'the table is complete' }).ref
  w.receipt('b', wrong, 'started')
  const passedOn = w.say('b', { to: ['@c'], text: 'go ahead with the report', causedBy: wrong }).ref
  w.receipt('b', wrong, 'done')
  w.say('b', { to: ['@c'], text: 'unrelated' })
  w.receipt('c', passedOn, 'started')
  w.say('c', { text: 'report published', causedBy: passedOn })
  expect(consequencesOf(w.state, wrong)).toMatchObject({ agent: 'a', next: [{ agent: 'b', next: [{ agent: 'c', text: 'report published', next: [] }] }] })
  expect(consequencesOf(w.state, wrong)!.next).toHaveLength(1)
  expect(consequencesOf(w.state, '9-9')).toBeUndefined()
})

describe('where a piece of work stands', () => {
  const at = (w: ReturnType<typeof world>, running: string[] = ['keeper']) => threadsOf(w.state, a => running.includes(a)).map(({ id, status, on, problem }) => ({ id, status, on, why: problem?.why }))
  const w0 = () => world({ messaging: { maxDelegationDepth: 2 } }).person('dana').agent('desk').agent('keeper', { owner: 'dana' })

  it('moves with the agent that has the next word, pauses when that agent is not running, and ends when nobody has', () => {
    const w = w0()
    const { ref } = w.say('desk', { to: ['@keeper'] })
    expect(at(w)).toMatchObject([{ status: 'moving', on: ['keeper'] }])
    expect(at(w, [])).toMatchObject([{ status: 'paused', on: ['keeper'] }])
    w.receipt('keeper', ref, 'started')
    w.receipt('keeper', ref, 'done')
    expect(at(w), 'the desk never heard back').toMatchObject([{ status: 'silent', on: [] }])
  })
  it('is answered once whoever asked got a word back, and a report expects none', () => {
    const w = w0()
    const { ref } = w.say('desk', { to: ['@keeper'] }, 'c1')
    w.receipt('keeper', ref, 'started')
    const answer = w.say('keeper', { to: ['@desk'], causedBy: ref }, 'c1')
    w.receipt('keeper', ref, 'done')
    w.receipt('desk', answer.ref, 'started')
    w.receipt('desk', answer.ref, 'done')
    w.say('keeper', { event: 'table.checked' }, 'c2')
    expect(at(w)).toMatchObject([{ id: 'c2', status: 'noted' }, { id: 'c1', status: 'answered' }])
  })
  it('a question to a person comes before anything else, until it is answered', () => {
    const w = w0()
    const first = w.say('desk', { to: ['@keeper'] })
    w.receipt('keeper', first.ref, 'started')
    const question = w.say('keeper', { to: ['owner'], causedBy: first.ref })
    expect(at(w)).toMatchObject([{ status: 'person', on: ['person:dana'] }])
    w.say('person:dana', { answers: question.ref, choice: 'approve' })
    expect(at(w)).toMatchObject([{ status: 'moving', on: ['keeper'] }])
  })
  it('is wrong once a person marked what started it, and an answer marked as wrong is no answer', () => {
    const w = w0()
    const { ref } = w.say('desk', { to: ['@keeper'] }, 'c1')
    w.receipt('keeper', ref, 'started')
    const answer = w.say('keeper', { to: ['@desk'], causedBy: ref }, 'c1').ref
    w.receipt('keeper', ref, 'done')
    const settle = (d: Decision) => d.deliveries.forEach(({ agent }) => (w.receipt(agent, d.ref, 'started'), w.receipt(agent, d.ref, 'done')))
    settle(w.state.decisions.get(answer)!)
    expect(at(w)).toMatchObject([{ status: 'answered' }])
    settle(w.say('person:dana', { corrects: answer }, 'c1'))
    expect(at(w)).toMatchObject([{ status: 'silent' }])
    settle(w.say('person:dana', { corrects: ref }, 'c1'))
    expect(at(w)).toMatchObject([{ status: 'wrong' }])
    expect(threadsOf(w.state, () => true)[0]!.markedBy).toBe('person:dana')
  })
  it('is stuck on a problem nobody went on from, and not on one that was followed up', () => {
    const w = w0()
    const failed = w.say('desk', { to: ['@keeper'] }, 'c1')
    w.receipt('keeper', failed.ref, 'started')
    w.receipt('keeper', failed.ref, 'failed')
    expect(at(w)).toMatchObject([{ id: 'c1', status: 'stuck', on: ['keeper'] }])
    const lost = w.say('desk', { to: ['@nobody'] }, 'c2')
    expect(at(w)[0]).toMatchObject({ id: 'c2', status: 'stuck', why: 'unknown-recipient' })
    expect(lost.deliveries).toEqual([])
    const first = w.say('desk', { to: ['@keeper'] }, 'c3')
    w.receipt('keeper', first.ref, 'started')
    w.say('keeper', { causedBy: first.ref }, 'c3')
    w.receipt('keeper', first.ref, 'failed')
    expect(at(w)[0]).toMatchObject({ id: 'c3', status: 'silent' })
  })
})
