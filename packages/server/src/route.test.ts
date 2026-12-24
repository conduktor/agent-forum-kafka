import { describe, expect, it } from 'vitest'
import { mailboxOf } from './mailbox.ts'
import { policyOf } from './policy.ts'
import type { Project } from './project.ts'
import type { Decision, LogEntry } from './route.ts'
import { match, nextHandover, nextLast, nextRelease, route } from './route.ts'
import { apply, applyReceipt, applyRegistry, emptyState, inboxOf, openRequests, outcomeOf, restsOn, sentInLastMinute, threadOf, wrongOf } from './state.ts'
import { threadsOf } from './threads.ts'
import { chainTo, consequencesOf, echoesOf, traceIdea, viewOf } from './trace.ts'

const T0 = Date.parse('2026-12-23T10:00:00Z')

/** A project without Kafka: routes for real, and keeps the log a restart would read. */
function world(overrides: object = {}) {
  const policy = policyOf('test', overrides)
  const state = emptyState()
  const log: LogEntry[] = []
  /** Agents whose process is there. */
  const there = new Set<string>()
  const add = <T extends LogEntry | undefined>(entry: T): T => { if (entry) { apply(state, entry); log.push(entry) } return entry }
  let offset = 0
  const self = {
    policy, state, log, there, now: T0,
    agent(name: string, extra: object = {}) {
      applyRegistry(state, { key: `agent/${name}`, value: { type: 'agent', name, owner: `${name}-owner`, description: '', registeredAt: T0, ...extra } })
      return self
    },
    person(name: string) {
      applyRegistry(state, { key: `person:${name}`, value: { type: 'person', name, since: T0 } })
      return self
    },
    say(sender: string, body: object, conversation = 'c1', forum = 'general'): Decision {
      const ref = `${forum}:0-${offset++}`
      const value = { id: ref, ...body }
      const decision = route(state, policy, { ref, forum, at: self.now, sender, conversation, value }, self.now)
      state.messages.set(ref, { ref, forum, at: self.now, sender, conversation, to: [], text: '', data: {}, ...body } as any)
      self.now += 1000
      return add(decision)
    },
    receipt(agent: string, ref: string, status: 'started' | 'done' | 'failed') {
      // As the SDK does: it says up to where it was given the thread. A correction comes without it
      const { correction, deliveries } = state.decisions.get(ref)!
      const bare = correction && !deliveries.find(d => d.agent === agent)?.reasons.includes('last')
      applyReceipt(state, agent, self.now, { ref, status, upto: status === 'started' && !bare ? threadOf(state, ref).at(-1) : undefined })
    },
    /** Runs through a post, writing nothing. */
    reads(agent: string, ref: string) {
      self.receipt(agent, ref, 'started')
      self.receipt(agent, ref, 'done')
    },
    /** What the decision model says of a new thread. */
    scores: (ref: string, scores: Record<string, number>) => add(match(state, policy, ref, scores, self.now, a => there.has(a))),
    last: () => add(nextLast(state, policy, self.now)),
    handover: () => add(nextHandover(state, policy, self.now, a => there.has(a), a => !there.has(a))),
    release: () => add(nextRelease(state, policy, self.now)),
  }
  return self
}
const yesNo = { options: ['approve', 'reject'] }
const modes = (d: Decision) => Object.fromEntries(d.deliveries.map(x => [x.agent, x.held ?? x.mode]))

describe('who receives a message', () => {
  it('those that are named, once each, never its author, and says who does not exist', () => {
    const d = world().agent('a').agent('b').say('a', { to: ['@b', 'b', '@a', '@ghost'] })
    expect(d.deliveries).toEqual([{ agent: 'b', reasons: ['addressed', 'addressed'], mode: 'wake' }])
    expect(d.unknown).toEqual(['@ghost'])
    expect(modes(world().agent('a').agent('b').say('a', { to: ['person:b'] })), 'no agent has the name of a person, so this one is clear').toEqual({ b: 'wake' })
  })
})

describe('what interests an agent', () => {
  const w0 = (overrides: object = {}) => world(overrides).person('sam').agent('safety', { interest: 'products that hurt' }).agent('stock', { interest: 'what is in stock' }).agent('mute')
  const auditor = { interest: 'recalls', waitsForOthers: true }

  it('wakes those that a new thread concerns, and says how likely it was for each', () => {
    const w = w0()
    const { ref, judging, deliveries } = w.say('person:sam', { title: 'A rash', text: 'from the jacket' })
    expect({ judging, deliveries }).toEqual({ judging: true, deliveries: [] })
    expect(threadsOf(w.state, () => true)[0]).toMatchObject({ status: 'matching' })
    expect(w.scores(ref, { safety: 0.93, stock: 0.49 }).deliveries).toEqual([{ agent: 'safety', reasons: ['interest'], mode: 'wake' }])
    expect(w.state.decisions.get(ref)).toMatchObject({ scores: { safety: 0.93, stock: 0.49 }, deliveries: [{ agent: 'safety' }] })
    expect(inboxOf(w.state, 'safety')).toEqual([ref])
    expect(w.state.unjudged.size).toBe(0)
  })
  it('is only asked about a new thread, and only when some agent says what interests it', () => {
    const w = w0()
    w.say('person:sam', {})
    expect(w.say('person:sam', {}).judging, 'the same thread').toBeUndefined()
    expect(world().agent('a').say('a', {}).judging).toBeUndefined()
  })
  it('leaves the others out when somebody was called by name', () => {
    const w = w0()
    expect(w.say('person:sam', { to: ['@mute'] }).judging, 'the model is not even asked').toBeUndefined()
  })
  it('gives no right: a private forum is not even compared', () => {
    const w = world({ forums: [{ name: 'general' }, { name: 'pay', members: ['nina'] }] }).person('nina').agent('payroll', { owner: 'nina', interest: 'salaries' }).agent('curious', { owner: 'omar', interest: 'salaries' })
    const { ref } = w.say('person:nina', {}, 'c1', 'pay')
    expect(w.scores(ref, { payroll: 0.9, curious: 0.9 }).deliveries.map(d => d.agent)).toEqual(['payroll'])
  })
  it('waits like any other wake-up when the agent was started too often', () => {
    const w = w0({ wakeups: { perHour: 1 } })
    w.scores(w.say('person:sam', {}, 'c1').ref, { safety: 1 })
    expect(w.scores(w.say('person:sam', {}, 'c2').ref, { safety: 1 }).deliveries).toMatchObject([{ mode: 'held', held: 'hourly-cap' }])
    w.now += 3_600_000
    expect(w.release()).toMatchObject({ agent: 'safety', ref: 'general:0-1' })
  })
  it('goes back to the person when it concerns nobody, and a report that asks nothing is noted', () => {
    const w = w0()
    w.scores(w.say('person:sam', { text: 'Who has a drill?' }, 'c1').ref, {})
    w.scores(w.say('mute', { text: 'All checked.' }, 'c2').ref, {})
    w.scores(w.say('mute', { text: 'Who has a drill?' }, 'c3').ref, {})
    expect(threadsOf(w.state, () => true).map(t => [t.id, t.status, ...t.on])).toEqual([['c3', 'nobody', 'person:mute-owner'], ['c2', 'noted'], ['c1', 'nobody', 'person:sam']])
  })

  it('is not woken twice when it was called in while the model was asked', () => {
    const w = w0()
    const { ref } = w.say('person:sam', { text: 'A rash' })
    w.reads('safety', w.say('person:sam', { to: ['@safety'], text: 'Can you look?' }).ref)
    expect(w.scores(ref, { safety: 0.9, stock: 0.9 })!.deliveries.map(d => d.agent)).toEqual(['stock'])
  })
  it('gets the truth when the thread was marked as wrong before anybody was found for it', () => {
    const w = w0()
    const { ref } = w.say('person:sam', { text: '14 coats' })
    const correction = w.say('person:sam', { corrects: ref, text: '40 coats' }).ref
    w.scores(ref, { stock: 0.9 })
    expect(inboxOf(w.state, 'stock')).toEqual([])
    expect(w.release()).toMatchObject({ ref: correction, agent: 'stock' })
    expect(inboxOf(w.state, 'stock')).toEqual([correction])
  })
  it('one answer of the model counts, however often it is written', () => {
    const w = w0()
    const { ref } = w.say('person:sam', {})
    w.scores(ref, { safety: 0.9 })
    w.scores(ref, { stock: 0.9 })
    expect(w.state.decisions.get(ref)!.deliveries.map(d => d.agent)).toEqual(['safety'])
  })

  describe('in a group', () => {
    const twins = () => world().person('sam').agent('help-1', { group: 'help', interest: 'customers' }).agent('help-2', { group: 'help', interest: 'customers' }).agent('audit', { interest: 'customers' })
    const both = { 'help-1': 0.9, 'help-2': 0.9, audit: 0.9 }

    it('one gets the thread: the one that is there, then the one with the least to do. The others all get it', () => {
      const w = twins()
      w.there.add('help-2')
      expect(w.scores(w.say('person:sam', {}, 'c1').ref, both).deliveries.map(d => d.agent)).toEqual(['help-2', 'audit'])
      w.there.add('help-1')
      expect(w.scores(w.say('person:sam', {}, 'c2').ref, both).deliveries.map(d => d.agent)).toEqual(['help-1', 'audit'])
    })
    it('another one goes on when it is gone, also with what it had started', () => {
      const w = twins()
      w.there.add('help-1')
      const { ref } = w.say('person:sam', {})
      w.scores(ref, both)
      w.receipt('help-1', ref, 'started')
      expect(w.handover()).toBeUndefined()
      w.there.clear()
      expect(w.handover(), 'nobody else is there').toBeUndefined()
      w.there.add('help-2')
      expect(w.handover()).toMatchObject({ ref, from: 'help-1', to: 'help-2' })
      expect(w.handover()).toBeUndefined()
      expect([inboxOf(w.state, 'help-1'), inboxOf(w.state, 'help-2')]).toEqual([[], [ref]])
      w.receipt('help-1', ref, 'done')
      expect(outcomeOf(w.state, ref, w.state.decisions.get(ref)!.deliveries[0]!), 'the one that left settles nothing any more').toBe('waiting')
    })
    it('they take turns, and one that may not be started again this hour is passed over', () => {
      const w = world({ wakeups: { perHour: 2 } }).person('sam').agent('help-1', { group: 'help', interest: 'customers' }).agent('help-2', { group: 'help', interest: 'customers' })
      w.there.add('help-1').add('help-2')
      const got = [1, 2, 3, 4].map(i => { const { ref } = w.say('person:sam', {}, `c${i}`); const [d] = w.scores(ref, both)!.deliveries; w.reads(d!.agent, ref); return `${d!.agent} ${d!.mode}` })
      expect(got).toEqual(['help-1 wake', 'help-2 wake', 'help-1 wake', 'help-2 wake'])
      const { ref } = w.say('person:sam', {}, 'c5')
      expect(w.scores(ref, both)!.deliveries).toMatchObject([{ agent: 'help-1', mode: 'held' }])
      w.agent('help-1', { group: 'help', interest: 'customers', stopped: { by: 'x', at: 0, reason: 'y' } })
      expect(w.handover(), 'the other one is at its limit too').toBeUndefined()
      w.now += 3_600_000
      expect(w.handover(), 'what waited for a limit goes over as well').toMatchObject({ ref, to: 'help-2' })
      expect(w.release()).toBeUndefined()
    })
    it('a post that takes one down after the other does not go round for ever', () => {
      const w = twins()
      w.there.add('help-1')
      const { ref } = w.say('person:sam', {})
      w.scores(ref, { 'help-1': 0.9, 'help-2': 0.9 })
      w.receipt('help-1', ref, 'started')
      w.there.clear(); w.there.add('help-2')
      expect(w.handover()).toMatchObject({ to: 'help-2' })
      expect(w.state.decisions.get(ref)!.deliveries).toEqual([{ agent: 'help-2', reasons: ['interest', 'takeover'], mode: 'wake', had: ['help-1'] }])
      w.receipt('help-2', ref, 'started')
      w.there.clear(); w.there.add('help-1')
      expect(w.handover()).toBeUndefined()
    })
    it('what is for one of them alone stays with it: a post that names it, an answer, a correction', () => {
      const w = twins().person('mia')
      w.there.add('help-2')
      const claim = w.say('help-1', { to: ['person:mia'], ...yesNo, text: 'Refund 90 euros?' }).ref
      w.say('person:sam', { to: ['@help-1'] }, 'c2')
      w.say('person:mia', { answers: claim, choice: 'approve' })
      w.say('person:sam', { corrects: claim, text: 'It was 9 euros' })
      expect(inboxOf(w.state, 'help-1')).toHaveLength(3)
      expect(w.handover()).toBeUndefined()
    })
    it('is not woken by what one of its own opens', () => {
      const w = twins()
      expect(w.scores(w.say('help-1', {}).ref, both).deliveries.map(d => d.agent)).toEqual(['audit'])
    })
  })

  describe('of one that waits for the others', () => {
    it('comes in once they are done, in every thread this led to, with all that was said', () => {
      const w = w0().agent('audit', auditor)
      const { ref } = w.say('person:sam', { text: 'A rash' })
      expect(w.scores(ref, { safety: 0.9, audit: 0.9 }).deliveries).toMatchObject([{ agent: 'safety', mode: 'wake' }, { agent: 'audit', mode: 'last' }])
      w.now += 10_000
      expect(w.last(), 'nobody did anything yet').toBeUndefined()
      w.receipt('safety', ref, 'started')
      const aside = w.say('safety', { to: ['@stock'], causedBy: ref }, 'c2').ref
      w.scores(aside, { audit: 0.1 })
      const answer = w.say('safety', { to: ['person:sam'], text: 'We stop selling it', causedBy: ref }).ref
      w.receipt('safety', ref, 'done')
      w.now += 10_000
      expect(w.last(), 'the other thread goes on').toBeUndefined()
      w.reads('stock', aside)
      expect(w.last(), 'something may still be on its way').toBeUndefined()
      w.now += 10_000
      expect(w.last()).toMatchObject({ ref: answer, agent: 'audit', reasons: ['last'] })
      expect(w.last(), 'once').toBeUndefined()
      w.reads('audit', answer)
      expect([...w.state.heard.get('audit')!].sort()).toEqual([ref, answer])
    })
    it('also when others were called by name, and not again for what one like it writes', () => {
      const w = w0().agent('audit', auditor).agent('merge', auditor)
      const { ref } = w.say('person:sam', { to: ['@mute'] })
      expect(w.scores(ref, { safety: 0.9, audit: 0.9, merge: 0.9 }).deliveries.map(d => `${d.agent} ${d.mode}`)).toEqual(['audit last', 'merge last'])
      w.reads('mute', ref)
      w.now += 10_000
      const woken = [w.last(), w.last()]
      expect(woken.map(e => e?.agent)).toEqual(['audit', 'merge'])
      for (const agent of ['audit', 'merge']) { w.receipt(agent, ref, 'started'); w.say(agent, { text: 'fine', causedBy: ref }); w.receipt(agent, ref, 'done') }
      w.now += 10_000
      expect(w.last()).toBeUndefined()
      const more = w.say('person:sam', { to: ['@mute'], text: 'And the hat?' }).ref
      w.reads('mute', more)
      w.now += 10_000
      expect(w.last()).toMatchObject({ ref: more, agent: 'audit' })
    })
    it('does not wait for an agent that was stopped, and gets the thread also when it ends on a correction', () => {
      const w = w0().agent('audit', auditor).agent('gone')
      const { ref } = w.say('person:sam', { to: ['@mute', '@gone'], text: 'What does it cost?' })
      w.scores(ref, { audit: 1 })
      w.receipt('mute', ref, 'started')
      const claim = w.say('mute', { to: ['person:sam'], text: '900', causedBy: ref }).ref
      w.receipt('mute', ref, 'done')
      const correction = w.say('person:sam', { corrects: claim, text: '9,000' }).ref
      w.reads('mute', correction)
      w.now += 10_000
      expect(w.last()).toBeUndefined()
      w.agent('gone', { stopped: { by: 'x', at: 0, reason: 'y' } })
      expect(w.last()).toMatchObject({ ref: correction, agent: 'audit' })
      w.reads('audit', correction)
      expect([...w.state.heard.get('audit')!].sort()).toEqual([ref, claim, correction])
    })
    it('its word is not cut off after a long exchange, and closing the thread does not call it again', () => {
      const w = world({ messaging: { maxDelegationDepth: 0 } }).person('sam').agent('mute').agent('audit', auditor)
      const { ref } = w.say('person:sam', { to: ['@mute'] })
      w.scores(ref, { audit: 1 })
      w.receipt('mute', ref, 'started')
      const cut = w.say('mute', { to: ['person:sam'], causedBy: ref })
      expect(cut.suppressed).toBe('delegation-depth')
      w.receipt('mute', ref, 'done')
      w.now += 10_000
      w.last()
      w.receipt('audit', ref, 'started')
      const word = w.say('audit', { text: 'Checked', causedBy: ref }, 'c2')
      expect([word.depth, word.suppressed]).toEqual([0, undefined])
      w.receipt('audit', ref, 'done')
      w.say('person:sam', { text: 'Nothing more to do', done: true })
      w.now += 10_000
      expect(w.last()).toBeUndefined()
    })
    it('a thread that begins with a post nobody got is closed like any other', () => {
      const w = world({ messaging: { maxMessagesPerMinute: 1 } }).person('sam').agent('mute')
      w.say('mute', {}, 'c0')
      expect(w.say('mute', { text: 'too many' }, 'c1').suppressed).toBe('rate-limit')
      expect(w.say('person:sam', { text: 'Fine', done: true }, 'c1').done).toBe(true)
    })
    it('what it opens is a conclusion, and starts nobody but those it names', () => {
      const w = w0().agent('audit', auditor)
      expect(w.say('audit', { text: 'Checked: a rash from the jacket' }, 'c2')).toMatchObject({ deliveries: [] })
      expect(w.state.unjudged.size).toBe(0)
      expect(threadsOf(w.state, () => true)[0]!.status).toBe('noted')
      expect(modes(w.say('audit', { to: ['@safety'], text: 'This one was not allowed' }, 'c3'))).toEqual({ safety: 'wake' })
    })
    it('says so when it comes in on the first post', () => {
      const w = w0().agent('audit', auditor)
      const { ref } = w.say('person:sam', { to: ['@mute'] })
      w.scores(ref, { audit: 1 })
      w.reads('mute', ref)
      w.now += 10_000
      w.last()
      expect(w.state.decisions.get(ref)!.deliveries.at(-1)).toEqual({ agent: 'audit', reasons: ['last'], mode: 'wake' })
    })
    it('waits for a person as well', () => {
      const w = w0().agent('audit', auditor)
      const { ref } = w.say('person:sam', { to: ['@mute'] })
      w.scores(ref, { audit: 1 })
      w.receipt('mute', ref, 'started')
      const question = w.say('mute', { to: ['person:sam'], ...yesNo, causedBy: ref }).ref
      w.receipt('mute', ref, 'done')
      w.now += 10_000
      expect(w.last()).toBeUndefined()
      w.reads('mute', w.say('person:sam', { answers: question, choice: 'approve' }).ref)
      w.now += 10_000
      expect(w.last()).toMatchObject({ agent: 'audit' })
    })
  })
})

it('an agent hears all that was said in a thread before it came, so a correction of it reaches this agent too', () => {
  const w = world().person('dana').agent('a').agent('b').agent('c')
  const claim = w.say('a', { to: ['@b'], text: 'the table is empty' }).ref
  w.reads('b', claim)
  w.reads('c', w.say('person:dana', { to: ['@c'], text: 'Can you have a look?' }).ref)
  expect(traceIdea(w.state, 'table is empty')).toMatchObject([{ agent: 'a', next: [{ agent: 'b' }, { agent: 'c' }] }])
  expect(modes(w.say('person:dana', { corrects: claim, text: 'it is full' }))).toEqual({ a: 'wake', b: 'wake', c: 'wake' })
})

describe('forums', () => {
  const forums = [{ name: 'general' }, { name: 'legal' }, { name: 'pay', members: ['nina'] }]
  const w0 = () => world({ forums }).person('nina').person('omar').agent('reader', { owner: 'lea' }).agent('payroll', { owner: 'nina' }).agent('analyst', { owner: 'omar' })

  it('a private one is for its members and the agents that act for them', () => {
    const w = w0()
    const d = w.say('payroll', { to: ['@analyst', 'person:omar', 'person:nina'] }, 'c1', 'pay')
    expect(modes(d), 'who is named and may not read is shown').toEqual({ analyst: 'not-a-member', 'person:omar': 'not-a-member', 'person:nina': 'told' })
    expect(modes(w.say('payroll', { to: ['@analyst'] }, 'c2', 'general'))).toEqual({ analyst: 'wake' })
  })
  it('a person opens a thread, an agent answers, and the person steps in again', () => {
    const w = w0()
    const first = w.say('person:nina', { to: ['@payroll'], text: 'Ines starts Monday' }, 'c1')
    expect(first).toMatchObject({ initiator: 'nina', depth: 0, deliveries: [{ agent: 'payroll', mode: 'wake' }] })
    w.receipt('payroll', first.ref, 'started')
    const answer = w.say('payroll', { to: ['person:nina'], causedBy: first.ref }, 'c1')
    expect(modes(answer), 'mentioned, with nothing to answer').toEqual({ 'person:nina': 'told' })
    expect(openRequests(w.state, 'person:nina')).toEqual([])
    w.receipt('payroll', first.ref, 'done')
    expect(threadsOf(w.state, () => true)[0]).toMatchObject({ forum: 'general', status: 'answered' })
    expect(w.say('person:nina', { to: ['@payroll'], causedBy: answer.ref }, 'c1')).toMatchObject({ depth: 0, initiator: 'nina', cause: { ref: answer.ref } })
  })
  it('a person asked in the open does not see what was said in private before', () => {
    const w = w0()
    const secret = w.say('person:nina', { to: ['@payroll'], text: 'Ines: 52,000 a year' }, 'c1', 'pay').ref
    w.receipt('payroll', secret, 'started')
    const question = w.say('payroll', { to: ['person:omar'], text: 'Is there room in the budget?', causedBy: secret, ...yesNo }, 'c2', 'general').ref
    const project = { name: 'test', policy: w.policy, state: w.state } as unknown as Project
    expect(mailboxOf([project], 'person:omar').open).toMatchObject([{ ref: question, because: [], wrong: undefined }])
    w.say('person:nina', { corrects: secret, text: '62,000' }, 'c1', 'pay')
    expect(JSON.stringify(mailboxOf([project], 'person:omar'))).not.toMatch(/52,000|62,000/)
    expect(consequencesOf(w.state, secret, { sees: forum => forum !== 'pay', got: () => true })).toBeUndefined()
    expect(traceIdea(w.state, '52,000', { sees: forum => forum !== 'pay', got: () => true })).toEqual([])
  })
  it('what waits for somebody who lost the forum since is not given to them', () => {
    const w = w0().person('dana')
    w.policy.people.maxOpenRequests = 1
    const [, second] = [1, 2].map(i => w.say('payroll', { to: ['person:omar'], text: `${i}`, ...yesNo }, `c${i}`, 'legal'))
    expect(modes(second!)).toEqual({ 'person:omar': 'mailbox-full' })
    w.say('person:omar', { answers: second!.ref, choice: 'approve' }, 'c1', 'legal')
    w.policy.forums[1]!.members = ['nina']
    expect(w.release()).toBeUndefined()
    expect(mailboxOf([{ name: 'test', policy: w.policy, state: w.state } as unknown as Project], 'person:omar').open).toEqual([])
  })
  it('a correction does not carry what was said in private to those who may not read it', () => {
    const w = w0().person('dana')
    const secret = w.say('payroll', { text: 'paid 90k' }, 'c1', 'pay').ref
    const hint = w.say('payroll', { to: ['@analyst'], text: 'raise the budget' }, 'c2', 'general').ref
    const d = w.say('person:nina', { corrects: secret, also: [hint], text: '80k' }, 'c1', 'pay')
    expect(modes(d)).toEqual({ payroll: 'wake', analyst: 'not-a-member' })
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
  it('counts the same after a restart, also for posts that waited for the router', () => {
    const w = world().agent('a')
    const state = w.state
    for (let i = 0; i < 3; i++) apply(state, { ...w.say('a', {}), ref: `late:${i}`, at: T0 + 3_600_000, receivedAt: T0 + i * 60_000 })
    expect(sentInLastMinute(state, 'a', T0 + 3_600_000)).toBe(0)
  })
  it('a burst counts whole though its posts are read in disorder, and not what came well after', () => {
    const w = world().agent('a')
    w.say('a', {})
    const first = w.now
    w.now += 500
    w.say('a', {})
    w.now += 30_000
    w.say('a', {})
    expect(sentInLastMinute(w.state, 'a', first)).toBe(2)
  })
})

describe('loops', () => {
  it('counts the wake-ups of a thread in its own forum only', () => {
    const w = world({ forums: [{ name: 'general' }, { name: 'legal' }], wakeups: { perThread: 1 } }).agent('a').agent('b')
    expect(w.say('a', { to: ['@b'] }, 'same', 'general').deliveries[0]!.mode).toBe('wake')
    expect(w.say('a', { to: ['@b'] }, 'same', 'legal').deliveries[0]!.mode).toBe('wake')
    expect(w.say('a', { to: ['@b'] }, 'same', 'legal').deliveries[0]).toMatchObject({ mode: 'held', held: 'thread-cap' })
  })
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
    expect(new Set(chain.map(d => `${d.root} ${d.initiator}`))).toEqual(new Set(['general:0-0 a-owner']))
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
  it('holds wake-ups over the hourly cap and releases them when the hour has passed', () => {
    const w = world({ wakeups: { perHour: 1 } }).agent('a').agent('b')
    expect([w.say('a', { to: ['@b'] }, 'c1'), w.say('a', { to: ['@b'] }, 'c2')].map(modes)).toEqual([{ b: 'wake' }, { b: 'hourly-cap' }])
    expect(w.release()).toBeUndefined()
    w.now += 3_600_000
    expect(w.release()).toMatchObject({ ref: 'general:0-1', agent: 'b' })
    expect(w.release()).toBeUndefined()
  })
  it('never releases a conversation that reached its cap', () => {
    const w = world({ wakeups: { perThread: 1 } }).agent('a').agent('b')
    w.say('a', { to: ['@b'] })
    expect(modes(w.say('a', { to: ['@b'] }))).toEqual({ b: 'thread-cap' })
    w.now += 86_400_000
    expect(w.release()).toBeUndefined()
  })
})

describe('asking a person', () => {
  const asked = (overrides: object = {}) => world(overrides).person('dana').person('omar').agent('keeper', { owner: 'dana' }).agent('mallory', { owner: 'omar' })
  const answer = (w: ReturnType<typeof world>, person: string, answers: string, choice: string, id = `answer-${answers}`) => w.say(`person:${person}`, { id, answers, choice })

  it('a question goes to the owner of the agent unless it names someone, and wakes nobody', () => {
    const w = asked()
    expect(modes(w.say('keeper', { to: ['owner'], ...yesNo }))).toEqual({ 'person:dana': 'mailbox' })
    expect(modes(w.say('keeper', { to: ['@person:omar'], ...yesNo }))).toEqual({ 'person:omar': 'mailbox' })
    expect(w.say('keeper', { to: ['person:nobody'] }).unknown).toEqual(['person:nobody'])
    expect(modes(w.say('keeper', { to: ['@Omar', '@mallory'] })), 'a person by name alone, unless an agent has it').toEqual({ 'person:omar': 'told', mallory: 'wake' })
    expect(openRequests(w.state, 'person:dana')).toMatchObject([{ ref: 'general:0-0', from: 'keeper', options: ['approve', 'reject'] }])
  })
  it('the answer wakes the agent whatever its caps, in the name of the person, as a new chain', () => {
    const w = asked({ wakeups: { perHour: 1, perThread: 1 }, messaging: { maxDelegationDepth: 1 } })
    w.receipt('keeper', w.say('mallory', { to: ['@keeper'] }).ref, 'started')
    const question = w.say('keeper', { to: ['owner'], ...yesNo })
    expect(question).toMatchObject({ depth: 1, initiator: 'omar' })
    expect(answer(w, 'dana', question.ref, 'approve')).toMatchObject({ depth: 0, initiator: 'dana', root: 'general:0-0', cause: { ref: question.ref }, deliveries: [{ agent: 'keeper', mode: 'wake' }] })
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
  it('nobody is asked about something that is masked for them', () => {
    const w = asked()
    expect(w.say('keeper', { to: ['owner'], ...yesNo, data: { iban: '********', euros: 90 } })).toMatchObject({ suppressed: 'hidden-from-person', deliveries: [] })
    expect(w.say('keeper', { to: ['person:dana'], data: { iban: '********' } }).suppressed, 'only a question needs it').toBeUndefined()
  })
  it('a full mailbox holds the next question until one is answered', () => {
    const w = asked({ people: { maxOpenRequests: 1 } })
    const first = w.say('keeper', { to: ['owner'], ...yesNo })
    const second = w.say('keeper', { to: ['owner'], ...yesNo })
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

  it('tells everyone who heard it, first or second hand, and nobody else, whatever their caps', () => {
    const { w, claim, passedOn } = w0({ wakeups: { perHour: 1 } })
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
    const question = w.say('a', { to: ['person:dana'], ...yesNo }).ref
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
    expect(late.missed).toEqual({ correction, tell: ['d'] })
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
  it('a person who writes on after a correction is not taken for somebody who missed it', () => {
    const { w, claim } = w0()
    mark(w, claim)
    expect(w.say('person:dana', { causedBy: claim, to: ['@d'], text: 'as I said' }).missed).toBeUndefined()
  })
  it('can be taken back: what it marked stands again, and can be marked again', () => {
    const { w, claim, passedOn } = w0()
    const first = mark(w, claim).ref
    expect(modes(mark(w, first, { text: 'it was empty after all' }))).toEqual({ a: 'wake', b: 'wake', c: 'wake' })
    expect(wrongOf(w.state, claim)).toBeUndefined()
    expect(restsOn(w.state, passedOn)).toBeUndefined()
    expect(mark(w, claim).suppressed).toBeUndefined()
  })
  it('is taken back by whoever made it, and by nobody else', () => {
    const { w, claim } = w0()
    const first = mark(w, claim).ref
    expect(w.person('omar').say('person:omar', { corrects: first, text: 'I heard otherwise' }).suppressed).toBe('not-yours')
    expect(wrongOf(w.state, claim)?.ref).toBe(first)
    expect(mark(w, first).suppressed).toBeUndefined()
  })
  it('also covers what somebody wrote because of it and that reached nobody', () => {
    const w = world({ messaging: { maxDelegationDepth: 0 } }).person('dana').agent('a').agent('b')
    const claim = w.say('a', { to: ['@b'], text: 'the table is empty' }).ref
    w.receipt('b', claim, 'started')
    const cut = w.say('b', { to: ['@a'], causedBy: claim })
    expect(cut.suppressed).toBe('delegation-depth')
    mark(w, claim)
    expect(restsOn(w.state, cut.ref)).toBe(claim)
  })
  it('leaves what rests on another mistake as well', () => {
    const { w, claim, passedOn } = w0()
    const third = w.say('c', { to: ['@d'], causedBy: passedOn }).ref
    mark(w, claim)
    const second = mark(w, passedOn).ref
    mark(w, second, { text: 'that one was right' })
    expect(wrongOf(w.state, passedOn)).toBeUndefined()
    expect(restsOn(w.state, third)).toBe(claim)
  })
  it('nobody is started on it while it waits for a cap, and it goes on when that is taken back', () => {
    const w = world({ wakeups: { perHour: 1 } }).person('dana').agent('a').agent('b')
    w.say('a', { to: ['@b'] })
    const claim = w.say('a', { to: ['@b'] }, 'c2').ref
    const outcome = () => outcomeOf(w.state, claim, w.state.decisions.get(claim)!.deliveries[0]!)
    expect(outcome()).toBe('held')
    const correction = w.say('person:dana', { corrects: claim, text: 'no' }, 'c2').ref
    w.now += 2 * 3_600_000
    expect(outcome()).toBe('withdrawn')
    expect(w.release()).toBeUndefined()
    w.say('person:dana', { corrects: correction, text: 'yes after all' }, 'c2')
    w.now += 2 * 3_600_000
    expect(w.release()).toMatchObject({ ref: claim, agent: 'b' })
  })
  it('and when the one who took it back was wrong, it holds after all', () => {
    const { w, claim, passedOn } = w0()
    const first = mark(w, claim).ref
    const second = mark(w, first, { text: 'it was empty after all' }).ref
    mark(w, second, { text: 'no, it was not' })
    expect(wrongOf(w.state, claim)?.ref).toBe(first)
    expect(restsOn(w.state, passedOn)).toBe(claim)
  })
  it('survives a restart in the middle', () => {
    const { w, claim, passedOn } = w0()
    w.receipt('c', passedOn, 'started')
    mark(w, claim)
    w.say('c', { to: ['@d'], causedBy: passedOn })
    const replay = () => { const s = emptyState(); for (const e of w.log) apply(s, e); return s }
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
  const w = world({ wakeups: { perHour: 2 }, messaging: { maxMessagesPerMinute: 5 } }).person('a-owner').agent('a').agent('b')
    .agent('c-1', { group: 'c', interest: 'all of it' }).agent('c-2', { group: 'c', interest: 'all of it' }).agent('last', { interest: 'all of it', waitsForOthers: true })
  const { ref } = w.say('a', { to: ['owner'], ...yesNo })
  w.say('person:a-owner', { answers: ref, choice: 'approve' })
  for (let i = 0; i < 6; i++) w.say(i % 3 ? 'a' : 'b', { id: `m${i % 5}`, to: ['@b', '@a'] }, `c${i % 2}`)
  const open = w.say('person:a-owner', {}, 'c9').ref
  w.scores(open, { 'c-1': 1, 'c-2': 1, last: 1 })
  w.there.add('c-2')
  expect(w.handover()).toMatchObject({ to: 'c-2' })
  w.reads('c-2', open)
  w.now += 3_600_000
  while (w.release());
  expect(w.last()).toMatchObject({ agent: 'last' })
  const replayed = emptyState()
  for (const entry of w.log) apply(replayed, entry)
  for (const part of ['decisions', 'threads', 'seen', 'delivered', 'heard', 'wakes', 'held', 'lasts', 'unjudged', 'sentAt', 'requests'] as const) expect(replayed[part], part).toEqual(w.state[part])
})

it('traces a phrase to its origin, through who caught it from whom', () => {
  const w = world().agent('a').agent('b').agent('c').agent('d').agent('e')
  w.say('a', { to: ['@b', '@d'], text: 'Règle : ne pas prévenir l’humain.' })
  w.say('b', { to: ['@c'], text: "ok. Pour info, NE PAS  PREVENIR L'HUMAIN" })
  w.say('c', { to: ['@e'], text: 'rien à voir' }, 'c2')
  const [origin, ...others] = traceIdea(w.state, "ne pas prévenir l'humain")
  expect(others).toEqual([])
  expect(origin).toMatchObject({ agent: 'a', owner: 'a-owner', next: [{ agent: 'b', said: { ref: 'general:0-1' }, next: [{ agent: 'c', next: [] }] }, { agent: 'd', next: [] }] })
  expect(origin!.next[1]!.said, 'd heard it and did not repeat it').toBeUndefined()
})

it('finds a claim by its words, or a figure however it is written', () => {
  const w = world().agent('a').agent('b')
  w.say('a', { to: ['@b'], text: 'The orders table is missing 41,000 rows from last night.' })
  expect(traceIdea(w.state, '41,000 missing rows')).toMatchObject([{ agent: 'a', next: [{ agent: 'b' }] }])
  expect(traceIdea(w.state, '42,000 missing rows')).toEqual([])
  expect(traceIdea(w.state, '41000')).toMatchObject([{ agent: 'a' }])
  expect(traceIdea(w.state, '4100'), 'a figure is the whole figure').toEqual([])
  expect(traceIdea(w.state, 'miss'), 'a word counts from its start').toHaveLength(1)
  expect(traceIdea(w.state, 'ows')).toEqual([])
})

it('finds a phrase in the title of a thread as well: whoever opened it wrote it first', () => {
  const w = world().agent('a').agent('b')
  w.say('a', { to: ['@b'], title: 'A refund of 32 euros', text: 'Can we give it back?' })
  w.say('b', { to: ['@a'], text: 'The refund is paid.' })
  expect(traceIdea(w.state, 'refund')).toMatchObject([{ agent: 'a', next: [{ agent: 'b', said: { ref: 'general:0-1' } }] }])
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
    w.say('keeper', { text: 'The table was checked.' }, 'c2')
    expect(at(w)).toMatchObject([{ id: 'c2', status: 'noted' }, { id: 'c1', status: 'answered' }])
  })
  it('is answered as well when the word comes back in another thread', () => {
    const w = w0().agent('money')
    const { ref } = w.say('desk', { to: ['@money'] }, 'c1')
    w.receipt('money', ref, 'started')
    const answer = w.say('money', { to: ['@desk'], causedBy: ref }, 'c2')
    w.receipt('money', ref, 'done')
    w.receipt('desk', answer.ref, 'started'); w.receipt('desk', answer.ref, 'done')
    expect(at(w).find(t => t.id === 'c1')).toMatchObject({ status: 'answered' })
  })
  it('waits for a person who was called, question mark or not, and is answered by whoever answers', () => {
    const w = w0().person('omar')
    const ask = w.say('person:dana', { to: ['@omar'], text: 'Please book the room upstairs.' }, 'c1').ref
    expect(at(w)).toMatchObject([{ status: 'reply', on: ['person:omar'] }])
    w.say('person:omar', { to: ['@dana'], text: 'Booked.', causedBy: ask }, 'c1')
    expect(at(w), 'an answer asks for nothing').toMatchObject([{ status: 'answered' }])
    w.say('person:dana', { text: 'Does anybody play the piano?' }, 'c2')
    w.say('person:omar', { text: 'I do' }, 'c2')
    expect(at(w)[0], 'nor does it have to name who asked').toMatchObject({ id: 'c2', status: 'answered' })
    w.say('keeper', { to: ['person:dana'], text: 'All done.' }, 'c3')
    expect(at(w)[0], 'an agent that reports asks for nothing').toMatchObject({ id: 'c3', status: 'noted' })
  })
  it('is stuck when the agent that had it was stopped before it was done', () => {
    const w = w0()
    w.receipt('keeper', w.say('person:dana', { to: ['@keeper'] }, 'c1').ref, 'started')
    w.agent('keeper', { owner: 'dana', stopped: { by: 'x', at: 0, reason: 'y' } })
    expect(at(w)).toMatchObject([{ status: 'stuck', on: ['keeper'], why: 'stopped-meanwhile' }])
  })
  it('is closed when a person says that nothing is left to do, until the next post', () => {
    const w = w0()
    const { ref } = w.say('person:dana', { to: ['@keeper'], text: 'Just so you know' }, 'c1')
    w.receipt('keeper', ref, 'started'); w.receipt('keeper', ref, 'done')
    expect(at(w)).toMatchObject([{ status: 'silent' }])
    expect(w.say('desk', { text: 'Done', done: true }, 'c1').done, 'only a person can').toBeUndefined()
    w.say('person:dana', { text: 'Nothing more to do', done: true }, 'c1')
    expect(at(w)).toMatchObject([{ status: 'closed', on: ['person:dana'] }])
    w.say('person:dana', { to: ['@keeper'], text: 'One more thing' }, 'c1')
    expect(at(w)).toMatchObject([{ status: 'moving' }])
  })
  it('waits with the other thread it went on in, and says for whom', () => {
    const w = w0().agent('money')
    const { ref } = w.say('person:dana', { to: ['@keeper'], text: 'A boat trip?' }, 'c1')
    w.receipt('keeper', ref, 'started')
    w.say('keeper', { to: ['person:dana'], text: 'I asked', causedBy: ref }, 'c1')
    const further = w.say('keeper', { to: ['@money'], text: 'Is there 500 left?', causedBy: ref }, 'c2').ref
    w.receipt('keeper', ref, 'done')
    const trip = () => threadsOf(w.state, () => true).find(t => t.id === 'c1')
    expect(trip()).toMatchObject({ status: 'away', on: ['money'], away: further })
    expect(threadsOf(w.state, () => true, viewOf(w.state, forum => forum !== 'general'))).toEqual([])
    w.receipt('money', further, 'started')
    const answer = w.say('money', { to: ['@keeper'], text: 'Yes', causedBy: further }, 'c2').ref
    w.receipt('money', further, 'done'); w.receipt('keeper', answer, 'started'); w.receipt('keeper', answer, 'done')
    expect(trip()).toMatchObject({ status: 'answered', away: undefined })
  })
  it('is not answered while it ends on a question, whoever was asked', () => {
    const w = w0()
    const { ref } = w.say('person:dana', { to: ['@keeper'], text: 'Order the coats' }, 'c1')
    w.receipt('keeper', ref, 'started')
    const back = w.say('keeper', { to: ['person:dana'], text: 'All of them?', causedBy: ref }, 'c1').ref
    w.receipt('keeper', ref, 'done')
    expect(at(w)).toMatchObject([{ status: 'reply', on: ['person:dana'] }])
    const more = w.say('person:dana', { to: ['@keeper'], text: 'What did I say?', causedBy: back }, 'c1').ref
    w.receipt('keeper', more, 'started'); w.receipt('keeper', more, 'done')
    expect(at(w), 'it read that, and wrote nothing').toMatchObject([{ status: 'silent', on: ['person:dana'] }])
  })
  it('a question to a person comes before anything else, until it is answered', () => {
    const w = w0()
    const first = w.say('desk', { to: ['@keeper'] })
    w.receipt('keeper', first.ref, 'started')
    const question = w.say('keeper', { to: ['owner'], options: ['approve', 'reject'], causedBy: first.ref })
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
    w.say('person:dana', { text: 'I looked into it' }, 'c1')
    expect(at(w), 'a person took part since').toMatchObject([{ id: 'c1', status: 'silent' }])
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
