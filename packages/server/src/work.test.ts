import { describe, expect, it } from 'vitest'
import type { Decision } from './route.ts'
import { apply, emptyState, inboxOf, openRequests, taskFor } from './state.ts'
import { office, world } from './testkit.ts'

const modes = (d: Decision) => Object.fromEntries(d.deliveries.map(x => [x.agent, x.held ?? x.mode]))
const LONG = 3000

describe('a task', () => {
  const w0 = (overrides: object = {}) => {
    const w = world(overrides).person('mia').agent('lead').agent('coats', { interest: 'coats' }).agent('jumpers', { interest: 'jumpers' }).agent('mute')
    for (const name of ['lead', 'coats', 'jumpers', 'mute']) w.there.add(name)
    return w
  }
  const task = (w: ReturnType<typeof w0>, scores: object = { coats: 0.7, jumpers: 0.9 }, by = 'mute', id = 't1') => {
    const d = w.say(by, { task: true, title: 'Order', text: 'Order them' }, id)
    w.scores(d.ref, scores as Record<string, number>)
    return d.ref
  }

  it('goes to one agent, the most concerned of those that are there', () => {
    const w = w0(), ref = task(w)
    expect(w.state.decisions.get(ref)!.deliveries, 'the model alone wakes nobody').toEqual([])
    expect(w.assign()).toMatchObject({ to: 'jumpers' })
    expect(w.assign(), 'and to no other').toBeUndefined()
    expect(inboxOf(w.state, 'jumpers')).toEqual([ref])
    expect(inboxOf(w.state, 'coats')).toEqual([])
    expect(w.threads()[0]).toMatchObject({ status: 'moving', on: ['jumpers'], task: { holder: 'jumpers' } })
  })
  it('goes to the next one when its holder passes, crashes or leaves, and never back', () => {
    const w = w0(), ref = task(w)
    w.assign()
    w.receipt('jumpers', ref, 'started')
    expect(w.say('coats', { pass: true }, 't1').suppressed, 'it is not theirs to pass').toBe('not-the-holder')
    expect(w.say('jumpers', { pass: true, text: 'I only do jumpers' }, 't1')).toMatchObject({ pass: true })
    w.receipt('jumpers', ref, 'done')
    expect(w.assign()).toMatchObject({ to: 'coats' })
    w.receipt('coats', ref, 'started'); w.receipt('coats', ref, 'failed')
    expect(w.assign(), 'both had it').toEqual({ type: 'handover', at: w.now, ref, from: 'coats', why: 'failed' })
    expect(w.state.tasks.get('general/t1')!.had).toEqual([{ agent: 'jumpers', why: 'passed' }, { agent: 'coats', why: 'failed' }])
    expect(w.threads()[0]).toMatchObject({ status: 'nobody', on: ['person:mute-owner'] })

    const v = w0(), other = task(v)
    v.assign()
    v.there.delete('jumpers')
    expect(v.assign()).toMatchObject({ from: 'jumpers', to: 'coats', why: 'left' })
    expect(inboxOf(v.state, 'jumpers'), 'taken back').toEqual([])
    expect(inboxOf(v.state, 'coats')).toEqual([other])
  })
  it('waits for the one it concerns to come back when there is no other, and says so', () => {
    const w = w0()
    w.there.delete('jumpers')
    task(w, { jumpers: 0.9 })
    expect(w.assign()).toBeUndefined()
    expect(w.threads()[0]).toMatchObject({ status: 'paused', on: ['jumpers'] })
    w.there.add('jumpers')
    expect(w.assign()).toMatchObject({ to: 'jumpers' })
  })
  it('is for one: two names are refused, and one name is enough', () => {
    const w = w0()
    expect(w.say('lead', { task: true, to: ['@coats', '@jumpers'] }).suppressed).toBe('task-for-one')
    expect(modes(w.say('lead', { task: true, to: ['@coats'] }, 't2'))).toEqual({ coats: 'wake' })
    expect(w.state.tasks.get('general/t2')).toMatchObject({ holder: 'coats', named: true })
  })
  it('that nobody takes goes back to the agent that opened it, then to a person', () => {
    const w = w0()
    const asked = w.say('person:mia', { to: ['@lead'] }, 'c1')
    w.receipt('lead', asked.ref, 'started')
    const { ref } = w.say('lead', { task: true, causedBy: asked.ref }, 't1')
    w.receipt('lead', asked.ref, 'done')
    w.scores(ref, {})
    w.now += LONG
    expect(w.callback()).toMatchObject({ agent: 'lead', ref: asked.ref, reasons: ['nobody'], again: true })
    expect(w.callback(), 'told once').toBeUndefined()
    const at = () => w.threads().find(t => t.id === 't1')
    expect(at(), 'it can find another way').toMatchObject({ status: 'nobody', on: ['lead'] })
    w.reads('lead', asked.ref)
    expect(at(), 'and did not').toMatchObject({ status: 'nobody', on: ['person:lead-owner'] })
    w.say('person:mia', { to: ['@coats'], text: 'What do you think?', causedBy: ref }, 't1')
    expect(w.state.tasks.get('general/t1')!.status, 'a question is not a task').toBe('open')
    w.say('person:mia', { task: true, to: ['@coats'], causedBy: ref }, 't1')
    expect(w.state.tasks.get('general/t1'), 'given by name, it has it').toMatchObject({ holder: 'coats', status: 'held' })
  })
  it('that is not needed any more is dropped by the agent that gave it, with all it was split into', () => {
    const w = w0(), asked = w.say('person:mia', { to: ['@lead'] }, 'c1')
    w.receipt('lead', asked.ref, 'started')
    const { ref } = w.say('lead', { task: true, to: ['@coats'], causedBy: asked.ref }, 't1')
    w.receipt('coats', ref, 'started')
    w.say('coats', { task: true, to: ['@jumpers'], causedBy: ref }, 't2')
    expect(w.say('mute', { done: true }, 't1').suppressed).toBe('not-the-holder')
    expect(w.say('lead', { done: true, text: 'Mia changed her mind' }, 't1').deliveries).toEqual([{ agent: 'coats', reasons: ['dropped'], mode: 'wake' }])
    expect([...w.state.tasks.values()].map(t => t.status)).toEqual(['closed', 'closed'])
  })
  it('goes to another agent when a person says so, whoever has it, and again to one that failed', () => {
    const w = w0(), ref = task(w)
    w.assign()
    w.reads('jumpers', ref)
    expect(w.say('coats', { task: true, to: ['@mute'] }, 't1').suppressed, 'it is not theirs to give').toBe('not-the-holder')
    expect(w.say('person:mia', { task: true, to: ['@coats', '@lead'] }, 't1').suppressed).toBe('task-for-one')
    const given = w.say('person:mia', { task: true, to: ['@coats'], text: 'Can you?' }, 't1')
    expect(w.state.tasks.get('general/t1')).toMatchObject({ holder: 'coats', had: [{ agent: 'jumpers', why: 'replaced' }] })
    expect(w.say('jumpers', { done: true }, 't1').suppressed).toBe('not-the-holder')
    w.receipt('coats', given.ref, 'started'); w.receipt('coats', given.ref, 'failed')
    w.assign()
    expect(w.state.tasks.get('general/t1')!.status, 'nobody else can take it').toBe('open')
    const again = w.say('person:mia', { task: true, to: ['@coats'], text: 'Try again' }, 't1')
    expect(w.assign(), 'what went wrong the last time does not count').toBeUndefined()
    w.receipt('coats', again.ref, 'started')
    expect(w.say('coats', { done: true }, 't1').suppressed).toBeUndefined()
  })
  it('that was given by name goes on to one that never saw it', () => {
    const w = w0()
    w.there.delete('jumpers')
    const ref = task(w, { jumpers: 0.9 })
    const { ref: call } = w.say('person:mia', { task: true, to: ['@coats'], causedBy: ref }, 't1')
    w.reads('coats', call)
    w.agent('coats', { interest: 'coats', stopped: { by: 'x', at: 0, reason: '' } })
    w.there.add('jumpers')
    expect(w.assign()).toMatchObject({ from: 'coats', to: 'jumpers' })
    expect(w.state.decisions.get(ref)!.deliveries).toMatchObject([{ agent: 'jumpers', mode: 'wake' }])
    expect(w.state.tasks.get('general/t1')!.named).toBeUndefined()
  })
  it('of which the holder cannot go on is there to see', () => {
    const w = w0({ wakeups: { perThread: 2 } }), ref = task(w)
    w.assign(); w.reads('jumpers', ref)
    w.there.delete('jumpers')
    expect(w.threads()[0], 'away').toMatchObject({ status: 'paused', on: ['jumpers'] })
    w.there.add('jumpers')
    w.reads('jumpers', w.say('mute', { to: ['@jumpers'] }, 't1').ref)
    w.now += LONG
    expect(w.callback(), 'it was called as often as allowed').toBeUndefined()
    expect(w.threads()[0]).toMatchObject({ status: 'stuck', problem: { why: 'thread-cap' } })
  })
  it('is given back to an agent that once crashed on something else', () => {
    const w = w0(), poison = w.say('mute', { to: ['@jumpers'] }, 'c9')
    for (let i = 0; i < 3; i++) w.receipt('jumpers', poison.ref, 'started')
    const ref = task(w)
    w.assign(); w.reads('jumpers', ref)
    w.now += LONG
    expect(w.callback()).toMatchObject({ agent: 'jumpers', reasons: ['reminder'] })
  })
  it('is over when its holder says so, whatever else is written there', () => {
    const w = w0(), ref = task(w)
    w.assign()
    w.reads('jumpers', ref)
    expect(w.say('coats', { done: true }, 't1').suppressed).toBe('not-the-holder')
    w.say('mute', { text: 'All good then' }, 't1')
    expect(w.threads()[0]!.status).not.toBe('done')
    const done = w.say('jumpers', { done: true, text: 'Ordered' }, 't1')
    expect(done).toMatchObject({ done: true, depth: 0 })
    expect(w.threads()[0]).toMatchObject({ status: 'done', on: ['jumpers'], task: { result: done.ref } })
    expect(w.say('jumpers', { done: true }, 't1').suppressed, 'once').toBe('not-the-holder')
  })
  it('of which its holder said nothing: it is reminded once, then people see it', () => {
    const w = w0(), ref = task(w)
    w.assign()
    w.reads('jumpers', ref)
    expect(w.callback(), 'what it wrote last may still be on its way').toBeUndefined()
    w.now += LONG
    expect(w.callback()).toMatchObject({ agent: 'jumpers', ref, reasons: ['reminder'] })
    expect(inboxOf(w.state, 'jumpers'), 'the same post, once more').toEqual([ref])
    w.reads('jumpers', ref)
    w.now += LONG
    expect(w.callback()).toBeUndefined()
    expect(w.threads()[0]).toMatchObject({ status: 'stuck', problem: { why: 'left-hanging', agent: 'jumpers' } })
  })
  it('does not remind an agent that waits for a person', () => {
    const w = w0(), ref = task(w)
    w.assign()
    w.receipt('jumpers', ref, 'started')
    const ask = w.say('jumpers', { to: ['person:mia'], options: ['yes', 'no'], causedBy: ref }, 't1')
    w.receipt('jumpers', ref, 'done')
    w.now += LONG
    expect(w.callback()).toBeUndefined()
    const answer = w.say('person:mia', { answers: ask.ref, choice: 'yes' }, 't1')
    expect(taskFor(w.state, 'jumpers', answer.ref)?.ref, 'it knows what it works for').toBe(ref)
  })
})

describe('a goal', () => {
  const w0 = () => {
    const w = world({ lead: 'lead' }).person('mia').agent('lead').agent('coats', { interest: 'coats' }).agent('jumpers', { interest: 'jumpers' })
    for (const name of ['lead', 'coats', 'jumpers']) w.there.add(name)
    return w
  }
  /** Mia gives a goal, and its lead splits it in two. */
  const split = (w: ReturnType<typeof w0>) => {
    const goal = w.say('person:mia', { task: true, title: 'January' }, 'goal')
    w.receipt('lead', goal.ref, 'started')
    const parts = ['coats', 'jumpers'].map(name => {
      const { ref } = w.say('lead', { task: true, title: name, causedBy: goal.ref }, name)
      w.scores(ref, { [name]: 0.9 })
      return ref
    })
    w.receipt('lead', goal.ref, 'done')
    w.assign(); w.assign()
    return { goal: goal.ref, parts }
  }
  const finish = (w: ReturnType<typeof w0>, name: string, ref: string) => {
    w.receipt(name, ref, 'started')
    w.say(name, { done: true, text: `${name} done`, causedBy: ref }, name)
    w.receipt(name, ref, 'done')
    w.now += LONG
  }

  it('goes to the lead of the project, who is called back once all its parts are over', () => {
    const w = w0(), { goal, parts } = split(w)
    expect(w.state.tasks.get('general/goal')).toMatchObject({ holder: 'lead' })
    expect(w.state.tasks.get('general/coats')).toMatchObject({ parent: 'general/goal', holder: 'coats' })
    w.now += LONG
    expect(w.callback(), 'nothing to say yet').toBeUndefined()
    expect(w.say('lead', { done: true, causedBy: goal }, 'goal').suppressed, 'not before its parts').toBe('parts-open')
    finish(w, 'coats', parts[0]!)
    expect(w.callback(), 'one is still open').toBeUndefined()
    expect(w.threads().find(t => t.id === 'goal')).toMatchObject({ status: 'away', on: ['jumpers'], task: { parts: [{ status: 'done', holder: 'coats' }, { status: 'held' }] } })
    w.receipt('jumpers', parts[1]!, 'started')
    const ask = w.say('jumpers', { to: ['person:mia'], options: ['yes', 'no'], causedBy: parts[1] }, 'jumpers')
    w.receipt('jumpers', parts[1]!, 'done')
    expect(w.threads().find(t => t.id === 'goal'), 'the person who holds it up').toMatchObject({ status: 'away', on: ['person:mia'] })
    const yes = w.say('person:mia', { answers: ask.ref, choice: 'yes' }, 'jumpers')
    w.receipt('jumpers', yes.ref, 'started'); w.say('jumpers', { done: true, text: 'jumpers done', causedBy: yes.ref }, 'jumpers'); w.receipt('jumpers', yes.ref, 'done'); w.now += LONG
    expect(w.callback()).toMatchObject({ agent: 'lead', ref: goal, reasons: ['parts'] })
    const end = (w.receipt('lead', goal, 'started'), w.say('lead', { done: true, text: 'January is ready', causedBy: goal }, 'goal'))
    expect(modes(end)).toEqual({ 'person:mia': 'told' })
    w.receipt('lead', goal, 'done')
    w.now += LONG
    expect(w.callback()).toBeUndefined()
    expect(w.threads().find(t => t.id === 'goal')).toMatchObject({ status: 'done' })
  })
  it('that a person gives up takes its parts with it, and one they come back to goes on', () => {
    const w = w0(), { goal } = split(w)
    w.say('person:mia', { done: true, causedBy: goal }, 'goal')
    expect([...w.state.tasks.values()].map(t => t.status)).toEqual(['closed', 'closed', 'closed'])
    w.say('person:mia', { to: ['@lead'], text: 'After all, yes', causedBy: goal }, 'goal')
    expect(w.state.tasks.get('general/goal')).toMatchObject({ status: 'held', holder: 'lead' })
  })
  it('has no part left to wait for when one was opened by mistake', () => {
    const w = w0(), { goal, parts } = split(w)
    finish(w, 'coats', parts[0]!)
    w.say('person:mia', { corrects: parts[1]!, text: 'We have no jumpers' }, 'jumpers')
    w.reads('jumpers', `general:0-${w.state.decisions.size - 1}`); w.reads('lead', `general:0-${w.state.decisions.size - 1}`)
    w.now += LONG
    expect(w.callback()).toMatchObject({ agent: 'lead', ref: goal, reasons: ['parts'] })
  })
  it('is the same after a restart, whatever order the two logs are read in', () => {
    const w = w0(), { parts } = split(w)
    finish(w, 'coats', parts[0]!); finish(w, 'jumpers', parts[1]!)
    w.callback()
    const again = emptyState()
    again.agents = w.state.agents; again.people = w.state.people; again.messages = w.state.messages
    for (const entry of w.log) apply(again, entry)
    expect([...again.tasks]).toEqual([...w.state.tasks])
    // The receipts of the first time come after the decision to give the goal again, and do not settle it
    expect(inboxOf(w.state, 'lead')).toHaveLength(1)
    w.now -= 100_000
    w.state.again.forEach((_, key) => expect(key).toBe(`lead/${w.state.tasks.get('general/goal')!.ref}`))
  })
})

describe('a desk', () => {
  const studio = { name: 'studio', keeper: 'keeper', owner: 'ravi', serves: ['coats', 'recall'], holds: ['Monday', 'Tuesday', 'Wednesday'], unit: 'days', alone: 1 }
  const budget = { name: 'budget', keeper: 'purse', owner: 'omar', serves: ['coats', 'recall'], holds: 14_000, unit: 'euros', alone: 5000 }
  /** Two projects that share both desks, and know nothing of each other. */
  const company = () => {
    const desks = office(studio, budget)
    const project = (name: string) => {
      const w = world({}, { desks, name }).person('mia').person('omar').person('ravi').agent('planner').agent('buyer').agent('keeper', { desk: 'studio', owner: 'ravi' }).agent('purse', { desk: 'budget', owner: 'omar' })
      for (const agent of ['planner', 'buyer', 'keeper', 'purse']) w.there.add(agent)
      return w
    }
    return { desks, coats: project('coats'), recall: project('recall') }
  }
  type World = ReturnType<typeof company>['coats']
  const ask = (w: World, desk: string, wants: unknown, id = 'r1', by = 'planner') => w.say(by, { wants, title: 'please', text: 'for the shoot' }, id, desk)
  const keep = (w: World, desk: string, body: object, id = 'r1') => w.say(desk === 'studio' ? 'keeper' : 'purse', { text: 'there', ...body }, id, desk)

  it('gives what is there, straight to whoever asked', () => {
    const { desks, coats } = company()
    expect(modes(ask(coats, 'studio', 1))).toEqual({ keeper: 'wake' })
    const given = keep(coats, 'studio', { gives: ['tuesday'] })
    expect(given.entry, 'in the words of the policy').toMatchObject({ status: 'held', what: ['Tuesday'], by: 'keeper', from: 'planner' })
    expect(given.deliveries).toEqual([{ agent: 'planner', reasons: ['grant'], mode: 'wake' }])
    expect(desks.register.left(desks.list[0]!)).toEqual(['Monday', 'Wednesday'])
    expect(coats.threads()[0], 'planner has it, and did not see it yet').toMatchObject({ status: 'moving' })
    coats.reads('planner', given.ref); coats.reads('keeper', given.entry!.ref)
    expect(coats.threads()[0]).toMatchObject({ status: 'given', on: ['keeper'] })
  })
  it('never gives the same thing twice, not even in two projects at once', () => {
    const { coats, recall } = company()
    ask(coats, 'studio', ['Tuesday']); const { ref } = ask(recall, 'studio', ['Tuesday'])
    keep(coats, 'studio', { gives: ['Tuesday'] })
    recall.receipt('keeper', ref, 'started')
    expect(keep(recall, 'studio', { gives: ['Tuesday'] })).toMatchObject({ suppressed: 'not-there', deliveries: [] })
    recall.receipt('keeper', ref, 'done')
    recall.now += LONG
    expect(recall.serve(), 'its keeper has to look again').toMatchObject({ agent: 'keeper', reasons: ['not-there'], again: true })
    expect(keep(recall, 'studio', { gives: ['Wednesday'] }).entry).toMatchObject({ status: 'held', what: ['Wednesday'] })
  })
  it('gives no more than was asked, and nothing it does not have', () => {
    const { coats } = company()
    ask(coats, 'studio', 1)
    for (const gives of [['Monday', 'Tuesday'], ['Sunday'], ['Monday', 'monday'], 1]) expect(keep(coats, 'studio', { gives }).suppressed, JSON.stringify(gives)).toBe('not-there')
    expect(ask(coats, 'budget', 'a lot', 'r2').suppressed).toBe('malformed')
    ask(coats, 'budget', 100, 'r3')
    for (const gives of [100.5, 15_000]) expect(keep(coats, 'budget', { gives }, 'r3').suppressed).toBe('not-there')
    expect(keep(coats, 'budget', { gives: 80.5 }, 'r3').entry).toMatchObject({ what: 80.5, status: 'held' })
  })
  it('asks its owner above what its keeper may give a project alone, whatever the keeper says', () => {
    const { desks, coats, recall } = company()
    ask(coats, 'budget', 3000)
    expect(keep(coats, 'budget', { gives: 3000 }).entry).toMatchObject({ status: 'held' })
    ask(coats, 'budget', 2500, 'r2')
    const more = keep(coats, 'budget', { gives: 2500 }, 'r2')
    expect(more.entry, 'two small requests are one big one').toMatchObject({ status: 'asked', what: 2500 })
    expect(modes(more)).toEqual({ 'person:omar': 'mailbox', planner: 'told' })
    expect(desks.register.left(desks.list[1]!), 'kept aside meanwhile').toBe(8500)
    ask(recall, 'budget', 5000)
    expect(keep(recall, 'budget', { gives: 5000 }).entry, 'another project has its own').toMatchObject({ status: 'held' })

    expect(openRequests(coats.state, 'person:omar')).toHaveLength(1)
    const yes = coats.say('person:omar', { answers: more.ref, choice: 'approve' }, 'r2', 'budget')
    expect(yes.entry).toMatchObject({ status: 'held', by: 'person:omar' })
    expect(yes.deliveries).toEqual([{ agent: 'purse', reasons: ['settled'], mode: 'told' }, { agent: 'planner', reasons: ['grant'], mode: 'wake' }])
  })
  it('has it back when its owner says no', () => {
    const { desks, coats } = company()
    ask(coats, 'budget', 9000)
    const asked = keep(coats, 'budget', { gives: 9000 })
    const no = coats.say('person:omar', { answers: asked.ref, choice: 'reject' }, 'r1', 'budget')
    expect(no).toMatchObject({ entry: { status: 'refused' }, deliveries: [{}, { agent: 'planner', reasons: ['refused'] }] })
    expect(desks.register.left(desks.list[1]!)).toBe(14_000)
  })
  it('only listens to its keeper, and settles a request once', () => {
    const { coats } = company()
    ask(coats, 'studio', 1)
    expect(coats.say('buyer', { gives: ['Monday'] }, 'r1', 'studio').suppressed).toBe('not-the-keeper')
    expect(coats.say('planner', { gives: ['Monday'] }, 'r1', 'studio').suppressed).toBe('not-the-keeper')
    expect(coats.say('purse', { gives: ['Monday'] }, 'r1', 'studio').suppressed).toBe('not-the-keeper')
    expect(keep(coats, 'studio', { refuses: true }).deliveries).toEqual([{ agent: 'planner', reasons: ['refused'], mode: 'wake' }])
    expect(keep(coats, 'studio', { gives: ['Monday'] }).suppressed).toBe('nothing-to-settle')
  })
  it('calls the line in the order it was made, when something comes back, across projects', () => {
    const { coats, recall } = company()
    const days = ['Monday', 'Tuesday', 'Wednesday']
    ask(coats, 'studio', days, 'all')
    const asked = keep(coats, 'studio', { gives: days }, 'all')
    coats.say('person:ravi', { answers: asked.ref, choice: 'approve' }, 'all', 'studio')
    const wait = (w: World, id: string) => { const { ref } = ask(w, 'studio', 1, id); w.receipt('keeper', ref, 'started'); expect(keep(w, 'studio', { line: true }, id).entry).toMatchObject({ status: 'line' }); w.receipt('keeper', ref, 'done'); w.now += LONG }
    recall.now += 5000; wait(recall, 'first')
    coats.now += 20_000; wait(coats, 'second')
    coats.now = recall.now = Math.max(coats.now, recall.now)
    expect(coats.serve() ?? recall.serve(), 'nothing came back').toBeUndefined()
    expect(recall.threads()[0]).toMatchObject({ status: 'line' })

    expect(coats.say('buyer', { returns: true }, 'all', 'studio').suppressed, 'not theirs to give back').toBe('nothing-to-settle')
    coats.say('planner', { returns: true }, 'all', 'studio')
    recall.now = coats.now
    expect(coats.serve(), 'it is not first').toBeUndefined()
    expect(recall.serve()).toMatchObject({ agent: 'keeper', reasons: ['returned'], entry: { status: 'open', called: true } })
    expect(coats.serve(), 'one at a time').toBeUndefined()
    keep(recall, 'studio', { gives: ['Monday'] }, 'first')
    expect(coats.serve()).toMatchObject({ reasons: ['returned'] })
  })
  it('lets its owner take something back, and says so to who had it', () => {
    const { coats } = company()
    ask(coats, 'studio', 1); keep(coats, 'studio', { gives: ['Monday'] })
    expect(coats.say('person:ravi', { returns: true }, 'r1', 'studio').deliveries).toEqual([{ agent: 'keeper', reasons: ['returned'], mode: 'told' }, { agent: 'planner', reasons: ['taken-back'], mode: 'wake' }])
  })
  it('gives to whoever has the task by then', () => {
    const { coats } = company()
    const { ref } = coats.say('person:mia', { task: true, to: ['@planner'] }, 't1')
    coats.receipt('planner', ref, 'started')
    coats.say('planner', { wants: 1, causedBy: ref }, 'r1', 'studio')
    coats.say('planner', { pass: true, causedBy: ref }, 't1')
    coats.say('person:mia', { task: true, to: ['@buyer'], causedBy: ref }, 't1')
    expect(modes(keep(coats, 'studio', { gives: ['Monday'] }))).toEqual({ buyer: 'wake' })
  })
  it('keeps a request until its keeper is there', () => {
    const desks = office(studio), w = world({}, { desks, name: 'coats' }).agent('planner')
    const { ref } = ask(w, 'studio', 1)
    expect(w.serve()).toBeUndefined()
    expect(w.threads()[0]).toMatchObject({ status: 'paused', on: ['keeper'] })
    w.agent('keeper', { desk: 'studio', owner: 'ravi' })
    expect(w.serve()).toMatchObject({ ref, agent: 'keeper', reasons: ['request'] })
  })
  it('shows its keeper and its owner nothing else of a project', () => {
    const { coats } = company()
    expect(modes(coats.say('planner', { to: ['@keeper'] }, 'c1'))).toEqual({ keeper: 'not-a-member' })
    coats.state.people.set('person:ravi', { name: 'ravi', since: 0, guest: true })
    expect(modes(coats.say('planner', { to: ['person:ravi'] }, 'c2'))).toEqual({ 'person:ravi': 'not-a-member' })
    expect(modes(coats.say('planner', { to: ['person:ravi'] }, 'c3', 'studio'))).toMatchObject({ 'person:ravi': 'told' })
  })
  it('cannot be used and given back: what was handed over stays given', () => {
    const { desks, coats } = company()
    ask(coats, 'budget', 5000); const given = keep(coats, 'budget', { gives: 5000 })
    const entry = coats.state.entries.get('budget/r1')!
    expect(entry.gift).toBe(given.ref)
    const used = { type: 'use' as const, at: coats.now, ref: entry.ref, entry: { ...entry, used: coats.now } }
    apply(coats.state, used); desks.register.apply(used.entry)
    for (const by of ['planner', 'purse']) expect(coats.say(by, { returns: true }, 'r1', 'budget').suppressed, by).toBe('already-used')
    ask(coats, 'budget', 1, 'r2')
    expect(keep(coats, 'budget', { gives: 1 }, 'r2').entry!.status, 'it still counts').toBe('asked')
    expect(coats.say('person:omar', { returns: true }, 'r1', 'budget').entry, 'a refund is for the owner').toMatchObject({ status: 'returned' })
  })
  it('does not forget somebody who gets in line at the very moment something comes back', () => {
    const { coats, recall } = company()
    ask(coats, 'studio', 1, 'a'); keep(coats, 'studio', { gives: ['Monday'] }, 'a')
    recall.now = coats.now
    const { ref } = ask(recall, 'studio', ['Monday'])
    recall.receipt('keeper', ref, 'started')
    coats.now = recall.now + 1000
    coats.say('planner', { returns: true }, 'a', 'studio')
    recall.now = coats.now + 1000
    keep(recall, 'studio', { line: true })
    recall.receipt('keeper', ref, 'done')
    expect(recall.serve()).toMatchObject({ reasons: ['returned'] })
  })
  it('goes past a request that was taken back, and past a keeper that does not answer', () => {
    const { coats } = company()
    const days = ['Monday', 'Tuesday', 'Wednesday']
    ask(coats, 'studio', days, 'all')
    coats.say('person:ravi', { answers: keep(coats, 'studio', { gives: days }, 'all').ref, choice: 'approve' }, 'all', 'studio')
    const refs = ['one', 'two', 'three'].map(id => { const { ref } = ask(coats, 'studio', 1, id); coats.receipt('keeper', ref, 'started'); keep(coats, 'studio', { line: true }, id); coats.receipt('keeper', ref, 'done'); return ref })
    expect(coats.say('planner', { corrects: refs[0]!, text: 'No need' }, 'elsewhere', 'studio').entry).toMatchObject({ status: 'withdrawn', thread: 'studio/one' })
    coats.say('planner', { returns: true }, 'all', 'studio')
    expect(coats.serve()).toMatchObject({ ref: refs[1], reasons: ['returned'] })
    coats.reads('keeper', refs[1]!)
    expect(coats.serve(), 'one at a time').toBeUndefined()
    coats.now += 121_000
    expect([coats.serve(), coats.serve()].map(r => [r?.ref, r?.reasons]), 'reminded, and the next one is called').toEqual([[refs[1], ['reminder']], [refs[2], ['returned']]])
  })
  it('asks nobody any more about a request that was taken back', () => {
    const { desks, coats } = company()
    const { ref } = ask(coats, 'budget', 9000)
    const asked = keep(coats, 'budget', { gives: 9000 })
    coats.say('planner', { corrects: ref, text: 'We stay home' }, 'r1', 'budget')
    expect(openRequests(coats.state, 'person:omar')).toEqual([])
    expect(desks.register.left(desks.list[1]!)).toBe(14_000)
    expect(coats.say('person:omar', { answers: asked.ref, choice: 'approve' }, 'r1', 'budget').entry).toBeUndefined()
    expect(desks.register.left(desks.list[1]!)).toBe(14_000)
  })
  it('knows a thing under another spelling', () => {
    const { desks, coats, recall } = company()
    ask(coats, 'studio', 1); keep(coats, 'studio', { gives: ['Monday'] })
    desks.list[0]!.holds = ['MONDAY', 'Tuesday', 'Wednesday']
    ask(recall, 'studio', 1)
    expect(keep(recall, 'studio', { gives: ['MONDAY'] }).suppressed).toBe('not-there')
  })
  it('answers however many hands a request went through', () => {
    const desks = office(studio), w = world({ messaging: { maxDelegationDepth: 1 } }, { desks, name: 'coats' }).agent('a').agent('planner').agent('keeper', { desk: 'studio', owner: 'ravi' })
    const { ref } = w.say('a', { to: ['@planner'] }, 'c1')
    w.receipt('planner', ref, 'started')
    const asked = w.say('planner', { wants: 1, causedBy: ref }, 'r1', 'studio')
    w.receipt('keeper', asked.ref, 'started')
    expect(w.say('keeper', { gives: ['Monday'], causedBy: asked.ref }, 'r1', 'studio')).toMatchObject({ depth: 1, entry: { status: 'held' } })
  })
  it('is not flooded, nor is its owner', () => {
    const desks = office(budget), w = world({ wakeups: { perHour: 2 }, people: { maxOpenRequests: 1 } }, { desks, name: 'coats' }).person('omar').agent('planner').agent('purse', { desk: 'budget', owner: 'omar' })
    const all = ['r1', 'r2', 'r3'].map(id => modes(ask(w, 'budget', 6000, id)))
    expect(all).toEqual([{ purse: 'wake' }, { purse: 'wake' }, { purse: 'hourly-cap' }])
    expect(['r1', 'r2'].map(id => modes(keep(w, 'budget', { gives: 6000 }, id)))).toMatchObject([{ 'person:omar': 'mailbox' }, { 'person:omar': 'mailbox-full' }])
  })
  it('gives up on a keeper that goes on promising what is not there', () => {
    const { coats } = company()
    const { ref } = ask(coats, 'studio', 1)
    for (let i = 0; i < 3; i++) { coats.receipt('keeper', ref, 'started'); keep(coats, 'studio', { gives: ['Sunday'] }); coats.receipt('keeper', ref, 'done'); if (i < 2) expect(coats.serve()).toMatchObject({ reasons: ['not-there'] }) }
    expect(coats.serve()).toBeUndefined()
    expect(coats.threads()[0]).toMatchObject({ status: 'stuck', problem: { why: 'empty-promises' } })
  })
  it('gives to who asked for it, not to whoever has the task of another agent', () => {
    const { coats } = company()
    const { ref } = coats.say('person:mia', { task: true, to: ['@planner'] }, 't1')
    coats.receipt('planner', ref, 'started')
    const help = coats.say('planner', { to: ['@buyer'], text: 'Book me a day', causedBy: ref }, 't1')
    coats.receipt('buyer', help.ref, 'started')
    coats.say('buyer', { wants: 1, causedBy: help.ref }, 'r1', 'studio')
    expect(modes(keep(coats, 'studio', { gives: ['Monday'] }))).toEqual({ buyer: 'wake' })
  })
  it('does not let its keeper or its owner find out who works on a project', () => {
    const { coats } = company()
    ask(coats, 'studio', 1)
    coats.state.people.set('person:ravi', { name: 'ravi', since: 0, guest: true })
    for (const by of ['keeper', 'person:ravi']) {
      const d = coats.say(by, { to: ['@buyer', '@nobody', '@planner'] }, 'r1', 'studio')
      expect({ to: modes(d), unknown: d.unknown }, by).toEqual({ to: { planner: 'wake' }, unknown: ['@buyer', '@nobody'] })
    }
  })
  describe('with an auditor', () => {
    const w0 = (overrides: object = {}) => {
      const desks = office({ ...budget, audit: 'auditor' })
      return world({ forums: [{ name: 'general' }, { name: 'audit' }], ...overrides }, { desks, name: 'coats' }).person('omar').agent('planner').agent('reader', { interest: 'approvals' }).agent('late', { interest: 'money', waitsForOthers: true }).agent('purse', { desk: 'budget', owner: 'omar' })
    }
    const auditor = { owner: 'omar', writes: ['audit'] }

    it('has each request checked once it is settled, and never asks a model whether to', () => {
      const w = w0().agent('auditor', auditor)
      expect(ask(w, 'budget', 9000).judging, 'nobody else is even considered').toBeUndefined()
      expect(w.audit(), 'its keeper has it').toBeUndefined()
      const asked = keep(w, 'budget', { gives: 9000 })
      expect(w.audit(), 'its owner has to decide').toBeUndefined()
      const yes = w.say('person:omar', { answers: asked.ref, choice: 'approve' }, 'r1', 'budget')
      expect(w.audit()).toMatchObject({ agent: 'auditor', ref: yes.ref, reasons: ['audit'] })
      expect(w.audit(), 'once').toBeUndefined()
      ask(w, 'budget', 1, 'r2')
      const no = keep(w, 'budget', { refuses: true }, 'r2')
      expect(w.audit()).toMatchObject({ ref: no.ref })
      const back = w.say('planner', { returns: true }, 'r1', 'budget')
      expect(w.audit(), 'and again when that changes').toMatchObject({ ref: back.ref })
    })
    it('has those of before checked when it joins, or is let back in', () => {
      const w = w0()
      ask(w, 'budget', 100); const given = keep(w, 'budget', { gives: 100 })
      expect(w.audit()).toBeUndefined()
      w.agent('auditor', { ...auditor, stopped: { by: 'x', at: 0, reason: '' } })
      expect(w.audit()).toBeUndefined()
      w.agent('auditor', auditor)
      expect(w.audit()).toMatchObject({ ref: given.ref })
    })
    it('is called however long the thread is, and not more often than allowed in an hour', () => {
      const w = w0({ wakeups: { perHour: 1, perThread: 1 } }).agent('auditor', auditor)
      ask(w, 'budget', 100); keep(w, 'budget', { gives: 100 })
      expect(w.audit()).toBeDefined()
      const back = w.say('planner', { returns: true }, 'r1', 'budget')
      expect(w.audit()).toBeUndefined()
      w.now += 3_600_000
      expect(w.audit()).toMatchObject({ ref: back.ref })
    })
    it('holds nobody up, and what it writes starts nobody', () => {
      const w = w0().agent('auditor', auditor)
      const { ref } = w.say('person:omar', { task: true, to: ['@planner'] }, 't1')
      w.scores(ref, {})
      w.receipt('planner', ref, 'started')
      w.say('planner', { wants: 100, causedBy: ref }, 'r1', 'budget')
      w.receipt('planner', ref, 'done')
      const given = keep(w, 'budget', { gives: 100 })
      w.reads('purse', w.state.entries.get('budget/r1')!.ref); w.reads('planner', given.ref)
      w.audit()
      w.there.add('planner'); w.now += LONG
      expect(w.callback(), 'the auditor did not read it yet').toMatchObject({ agent: 'planner', reasons: ['reminder'] })
      w.receipt('auditor', given.ref, 'started')
      const checked = w.say('auditor', { title: 'Checked', text: 'approvals and money' }, 'a1', 'audit')
      expect(checked).toMatchObject({ deliveries: [], depth: 0 })
      expect(checked.judging).toBeUndefined()
    })
  })
  it('counts a request once when it is routed again after a crash', () => {
    const { desks, coats } = company()
    ask(coats, 'studio', ['Monday'])
    const given = keep(coats, 'studio', { gives: ['Monday'] })
    // The register was written, and the decision was not: the project reads the same post again
    const { entry } = given
    coats.state.entries.set('studio/r1', { ...entry!, status: 'open', what: undefined, by: undefined })
    expect(keep(coats, 'studio', { gives: ['Monday'] }).entry).toMatchObject({ status: 'held', what: ['Monday'] })
    expect(desks.register.entries('studio')).toHaveLength(1)
  })
})

describe('an agent that was wrong', () => {
  const w0 = (overrides: object = {}) => world(overrides).person('dana').agent('reader').agent('payer').agent('clerk').agent('mute')
  it('takes back its own post, and everyone who heard it is told', () => {
    const w = w0()
    const claim = w.say('reader', { to: ['@payer'], text: '900 euros' })
    w.receipt('payer', claim.ref, 'started')
    w.say('payer', { to: ['@clerk'], text: 'Pay 900', causedBy: claim.ref }, 'c2')
    const back = w.say('reader', { corrects: claim.ref, text: 'It is 90' })
    expect(modes(back), 'not itself').toEqual({ payer: 'wake', clerk: 'wake' })
    expect(w.state.corrections.get(claim.ref)).toMatchObject({ by: 'reader' })
    expect(w.say('payer', { corrects: claim.ref }).suppressed, 'nobody takes back what another one wrote').toBe('not-yours')
    expect(w.say('person:dana', { corrects: back.ref }).suppressed).toBe('not-yours')
  })
  it('cannot start others without end that way, and is heard in a thread that is full', () => {
    const w = w0({ wakeups: { perHour: 2, perThread: 1 } })
    const one = w.say('reader', { to: ['@payer'] })
    expect(modes(w.say('reader', { corrects: one.ref })), 'past the limit of the thread').toEqual({ payer: 'wake' })
    const two = w.say('reader', { to: ['@payer', '@mute'] }, 'c2')
    expect(modes(two)).toMatchObject({ payer: 'hourly-cap' })
    expect(modes(w.say('reader', { corrects: two.ref }, 'c2'))).toMatchObject({ payer: 'hourly-cap', mute: 'wake' })
    w.now += 3_600_000
    expect(w.release()).toMatchObject({ agent: 'payer' })
  })
})
