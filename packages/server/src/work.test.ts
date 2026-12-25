import { describe, expect, it } from 'vitest'
import type { Decision } from './route.ts'
import { apply, emptyState, inboxOf, openRequests, taskFor } from './state.ts'
import { RoleSchema } from './policy.ts'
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

describe('a role', () => {
  const studio = { name: 'studio', agent: 'keeper', person: 'ravi', decides: { day: { holds: ['Monday', 'Tuesday', 'Wednesday'], unit: 'days', agent: 1 } } }
  const budget = { name: 'budget', agent: 'purse', person: 'omar', decides: { spend: { holds: 14_000, unit: 'euros', agent: 5000 } } }
  /** Two projects that ask the same roles, and know nothing of each other. */
  const company = () => {
    const roles = office(studio, budget)
    const project = (name: string) => {
      const w = world({}, { company: roles, name }).person('mia').person('omar').person('ravi').agent('planner').agent('buyer').agent('keeper', { role: 'studio', guest: true, owner: 'ravi' }).agent('purse', { role: 'budget', guest: true, owner: 'omar' })
      for (const agent of ['planner', 'buyer', 'keeper', 'purse']) w.there.add(agent)
      return w
    }
    return { roles, coats: project('coats'), recall: project('recall') }
  }
  type World = ReturnType<typeof company>['coats']
  const ask = (w: World, desk: string, wants: unknown, id = 'r1', by = 'planner') => w.say(by, { matter: desk === 'studio' ? 'day' : 'spend', wants, title: 'please', text: 'for the shoot' }, id, desk)
  const keep = (w: World, desk: string, body: object, id = 'r1') => w.say(desk === 'studio' ? 'keeper' : 'purse', { text: 'there', ...body }, id, desk)

  it('gives what is there, straight to whoever asked', () => {
    const { roles, coats } = company()
    expect(modes(ask(coats, 'studio', 1))).toEqual({ keeper: 'wake' })
    const given = keep(coats, 'studio', { gives: ['tuesday'] })
    expect(given.entry, 'in the words of the policy').toMatchObject({ status: 'held', what: ['Tuesday'], by: 'keeper', from: 'planner' })
    expect(given.deliveries).toEqual([{ agent: 'planner', reasons: ['grant'], mode: 'wake' }])
    expect(roles.register.left(roles.roles.get('studio')!, 'day', coats.now)).toEqual(['Monday', 'Wednesday'])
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
    const { roles, coats, recall } = company()
    ask(coats, 'budget', 3000)
    expect(keep(coats, 'budget', { gives: 3000 }).entry).toMatchObject({ status: 'held' })
    ask(coats, 'budget', 2500, 'r2')
    const more = keep(coats, 'budget', { gives: 2500 }, 'r2')
    expect(more.entry, 'two small requests are one big one').toMatchObject({ status: 'asked', what: 2500 })
    expect(modes(more)).toEqual({ 'person:omar': 'mailbox', planner: 'told' })
    expect(roles.register.left(roles.roles.get('budget')!, 'spend', coats.now), 'kept aside meanwhile').toBe(8500)
    ask(recall, 'budget', 5000)
    expect(keep(recall, 'budget', { gives: 5000 }).entry, 'another project has its own').toMatchObject({ status: 'held' })

    expect(openRequests(coats.state, 'person:omar')).toHaveLength(1)
    const yes = coats.say('person:omar', { answers: more.ref, choice: 'approve' }, 'r2', 'budget')
    expect(yes.entry).toMatchObject({ status: 'held', by: 'person:omar' })
    expect(yes.deliveries).toEqual([{ agent: 'purse', reasons: ['settled'], mode: 'told' }, { agent: 'planner', reasons: ['grant'], mode: 'wake' }])
  })
  it('has it back when its owner says no', () => {
    const { roles, coats } = company()
    ask(coats, 'budget', 9000)
    const asked = keep(coats, 'budget', { gives: 9000 })
    const no = coats.say('person:omar', { answers: asked.ref, choice: 'reject' }, 'r1', 'budget')
    expect(no).toMatchObject({ entry: { status: 'refused' }, deliveries: [{}, { agent: 'planner', reasons: ['refused'] }] })
    expect(roles.register.left(roles.roles.get('budget')!, 'spend', coats.now)).toBe(14_000)
  })
  it('only listens to its keeper, and settles a request once', () => {
    const { coats } = company()
    ask(coats, 'studio', 1)
    expect(coats.say('buyer', { gives: ['Monday'] }, 'r1', 'studio').suppressed).toBe('not-for-you')
    expect(coats.say('planner', { gives: ['Monday'] }, 'r1', 'studio').suppressed).toBe('not-for-you')
    expect(coats.say('purse', { gives: ['Monday'] }, 'r1', 'studio').suppressed).toBe('not-for-you')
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
    coats.say('planner', { matter: 'day', wants: 1, causedBy: ref }, 'r1', 'studio')
    coats.say('planner', { pass: true, causedBy: ref }, 't1')
    coats.say('person:mia', { task: true, to: ['@buyer'], causedBy: ref }, 't1')
    expect(modes(keep(coats, 'studio', { gives: ['Monday'] }))).toEqual({ buyer: 'wake' })
  })
  it('keeps a request until its keeper is there', () => {
    const roles = office(studio), w = world({}, { company: roles, name: 'coats' }).agent('planner')
    const { ref } = ask(w, 'studio', 1)
    expect(w.serve()).toBeUndefined()
    expect(w.threads()[0]).toMatchObject({ status: 'paused', on: ['keeper'] })
    w.agent('keeper', { role: 'studio', guest: true, owner: 'ravi' })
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
    const { roles, coats } = company()
    ask(coats, 'budget', 5000); const given = keep(coats, 'budget', { gives: 5000 })
    const entry = coats.state.entries.get('role.budget/r1')!
    expect(entry.gift).toBe(given.ref)
    const used = { type: 'use' as const, at: coats.now, ref: entry.ref, entry: { ...entry, used: coats.now } }
    apply(coats.state, used); roles.register.apply(used.entry)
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
    expect(coats.say('planner', { corrects: refs[0]!, text: 'No need' }, 'elsewhere', 'studio').entry).toMatchObject({ status: 'withdrawn', thread: 'role.studio/one' })
    coats.say('planner', { returns: true }, 'all', 'studio')
    expect(coats.serve()).toMatchObject({ ref: refs[1], reasons: ['returned'] })
    coats.reads('keeper', refs[1]!)
    expect(coats.serve(), 'one at a time').toBeUndefined()
    coats.now += 121_000
    expect([coats.serve(), coats.serve()].map(r => [r?.ref, r?.reasons]), 'reminded, and the next one is called').toEqual([[refs[1], ['reminder']], [refs[2], ['returned']]])
  })
  it('asks nobody any more about a request that was taken back', () => {
    const { roles, coats } = company()
    const { ref } = ask(coats, 'budget', 9000)
    const asked = keep(coats, 'budget', { gives: 9000 })
    coats.say('planner', { corrects: ref, text: 'We stay home' }, 'r1', 'budget')
    expect(openRequests(coats.state, 'person:omar')).toEqual([])
    expect(roles.register.left(roles.roles.get('budget')!, 'spend', coats.now)).toBe(14_000)
    expect(coats.say('person:omar', { answers: asked.ref, choice: 'approve' }, 'r1', 'budget').entry).toBeUndefined()
    expect(roles.register.left(roles.roles.get('budget')!, 'spend', coats.now)).toBe(14_000)
  })
  it('knows a thing under another spelling', () => {
    const { roles, coats, recall } = company()
    ask(coats, 'studio', 1); keep(coats, 'studio', { gives: ['Monday'] })
    roles.change('studio', { decides: { day: { ...roles.roles.get('studio')!.decides.day!, holds: ['MONDAY', 'Tuesday', 'Wednesday'] } } })
    ask(recall, 'studio', 1)
    expect(keep(recall, 'studio', { gives: ['MONDAY'] }).suppressed).toBe('not-there')
  })
  it('answers however many hands a request went through', () => {
    const roles = office(studio), w = world({ messaging: { maxDelegationDepth: 1 } }, { company: roles, name: 'coats' }).agent('a').agent('planner').agent('keeper', { role: 'studio', guest: true, owner: 'ravi' })
    const { ref } = w.say('a', { to: ['@planner'] }, 'c1')
    w.receipt('planner', ref, 'started')
    const asked = w.say('planner', { matter: 'day', wants: 1, causedBy: ref }, 'r1', 'studio')
    w.receipt('keeper', asked.ref, 'started')
    expect(w.say('keeper', { gives: ['Monday'], causedBy: asked.ref }, 'r1', 'studio')).toMatchObject({ depth: 1, entry: { status: 'held' } })
  })
  it('is not flooded, nor is its owner', () => {
    const roles = office(budget), w = world({ wakeups: { perHour: 2 }, people: { maxOpenRequests: 1 } }, { company: roles, name: 'coats' }).person('omar').agent('planner').agent('purse', { role: 'budget', guest: true, owner: 'omar' })
    const all = ['r1', 'r2', 'r3'].map(id => modes(ask(w, 'budget', 6000, id)))
    expect(all).toEqual([{ purse: 'wake' }, { purse: 'wake' }, { purse: 'hourly-cap' }])
    expect(['r1', 'r2'].map(id => modes(keep(w, 'budget', { gives: 6000 }, id)))).toMatchObject([{ 'person:omar': 'mailbox' }, { 'person:omar': 'mailbox-full' }])
  })
  it('gives up on a keeper that goes on promising what is not there', () => {
    const { coats } = company()
    const { ref } = ask(coats, 'studio', 1)
    for (let i = 0; i < 3; i++) { coats.receipt('keeper', ref, 'started'); keep(coats, 'studio', { gives: ['Sunday'] }); coats.receipt('keeper', ref, 'done'); if (i < 2) expect(coats.serve()).toMatchObject({ reasons: ['not-there'] }) }
    expect(coats.serve(), 'nobody above can give a Sunday either, but somebody can give a Monday').toMatchObject({ agent: 'person:ravi', reasons: ['asked'], entry: { status: 'asked', what: ['Monday'] } })
    expect(coats.threads()[0]).toMatchObject({ status: 'person', on: ['person:ravi'] })
  })
  it('gives to who asked for it, not to whoever has the task of another agent', () => {
    const { coats } = company()
    const { ref } = coats.say('person:mia', { task: true, to: ['@planner'] }, 't1')
    coats.receipt('planner', ref, 'started')
    const help = coats.say('planner', { to: ['@buyer'], text: 'Book me a day', causedBy: ref }, 't1')
    coats.receipt('buyer', help.ref, 'started')
    coats.say('buyer', { matter: 'day', wants: 1, causedBy: help.ref }, 'r1', 'studio')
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
      const roles = office({ ...budget, audit: 'auditor' })
      return world({ forums: [{ name: 'general' }, { name: 'audit' }], ...overrides }, { company: roles, name: 'coats' }).person('omar').agent('planner').agent('reader', { interest: 'approvals' }).agent('late', { interest: 'money', waitsForOthers: true }).agent('purse', { role: 'budget', guest: true, owner: 'omar' })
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
      w.say('planner', { matter: 'spend', wants: 100, causedBy: ref }, 'r1', 'budget')
      w.receipt('planner', ref, 'done')
      const given = keep(w, 'budget', { gives: 100 })
      w.reads('purse', w.state.entries.get('role.budget/r1')!.ref); w.reads('planner', given.ref)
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
    const { roles, coats } = company()
    ask(coats, 'studio', ['Monday'])
    const given = keep(coats, 'studio', { gives: ['Monday'] })
    // The register was written, and the decision was not: the project reads the same post again
    const { entry } = given
    coats.state.entries.set('role.studio/r1', { ...entry!, status: 'open', what: undefined, by: undefined })
    expect(keep(coats, 'studio', { gives: ['Monday'] }).entry).toMatchObject({ status: 'held', what: ['Monday'] })
    expect(roles.register.entries('studio')).toHaveLength(1)
  })
})

describe('roles above each other', () => {
  const roles = [
    { name: 'ceo', agent: 'chief', person: 'claire', decides: { spend: { unit: 'euros', agent: 6000 }, post: { agent: 'never' } } },
    { name: 'marketing', agent: 'deputy', person: 'mia', above: 'ceo', decides: { spend: { unit: 'euros', agent: 1000, person: 4000 }, 'new-channel': {} } },
    { name: 'ads', agent: 'ads-agent', above: 'marketing', decides: { spend: { unit: 'euros', agent: 300, per: 'month' }, words: { agent: 'always', choice: true } } },
  ]
  const w0 = (overrides: object = {}) => {
    const company = office(...roles), w = world(overrides, { company, name: 'coats' }).person('claire').person('mia').agent('planner')
    w.agent('chief', { role: 'ceo', guest: true, owner: 'claire' }).agent('deputy', { role: 'marketing', guest: true, owner: 'mia' }).agent('ads-agent', { role: 'ads', owner: 'mia' })
    for (const name of ['planner', 'chief', 'deputy', 'ads-agent']) w.there.add(name)
    return w
  }
  type W = ReturnType<typeof w0>
  const ask = (w: W, role: string, body: object, by = 'planner', id = 'r1') => w.say(by, { text: 'please', ...body }, id, role)
  const status = (d: Decision | undefined) => d?.entry && `${d.entry.status} at ${d.entry.stands}`

  it('lets the agent of a role do alone what it may, and has it counted all the same', () => {
    const w = w0(), d = ask(w, 'ads', { matter: 'spend', wants: 200 }, 'ads-agent')
    expect(d.entry).toMatchObject({ status: 'held', by: 'ads-agent', what: 200, gift: d.ref })
    expect(d.deliveries, 'with its proof').toEqual([{ agent: 'ads-agent', reasons: ['grant'], mode: 'wake' }])
    const more = ask(w, 'ads', { matter: 'spend', wants: 200 }, 'ads-agent', 'r2')
    expect(status(more), 'two small ones are one big one').toBe('open at marketing')
    expect(modes(more)).toEqual({ deputy: 'wake', 'ads-agent': 'told' })
  })
  it('starts again each month', () => {
    const w = w0()
    ask(w, 'ads', { matter: 'spend', wants: 300 }, 'ads-agent')
    w.now += 7 * 86_400_000
    expect(status(ask(w, 'ads', { matter: 'spend', wants: 300 }, 'ads-agent', 'r2')), 'on 30 December').toBe('open at marketing')
    w.now += 3 * 86_400_000
    expect(status(ask(w, 'ads', { matter: 'spend', wants: 300 }, 'ads-agent', 'r3')), 'on 2 January').toBe('held at ads')
  })
  it('goes up to the first one who may allow that much, and past nobody without a word', () => {
    const w = w0()
    expect(status(ask(w, 'ads', { matter: 'spend', wants: 900 }, 'ads-agent')), 'the agent above may').toBe('open at marketing')
    const two = ask(w, 'ads', { matter: 'spend', wants: 3000 }, 'ads-agent', 'r2')
    expect(status(two), 'that agent may not, and is not asked for nothing').toBe('asked at marketing')
    expect(modes(two)).toEqual({ 'person:mia': 'mailbox', 'ads-agent': 'told' })
    const three = ask(w, 'ads', { matter: 'spend', wants: 5500 }, 'ads-agent', 'r3')
    expect(status(three), 'nor may Mia, and the agent of the role above may').toBe('open at ceo')
    expect(modes(three)).toEqual({ chief: 'wake', 'person:mia': 'told', 'ads-agent': 'told' })
    expect(three.deliveries[1]).toMatchObject({ reasons: ['above'] })
    const four = ask(w, 'ads', { matter: 'spend', wants: 9000 }, 'ads-agent', 'r4')
    expect(status(four)).toBe('asked at ceo')
    expect(four.options, 'nobody is above the last one').toEqual(['approve', 'reject'])
    const yes = w.say('person:claire', { answers: four.ref, choice: 'approve' }, 'r4', 'ads')
    expect(yes).toMatchObject({ entry: { status: 'held', by: 'person:claire', what: 9000 }, deliveries: [{ agent: 'ads-agent', reasons: ['grant'] }] })
  })
  it('goes up when an agent says that it does not know, and when a person says that it is not for them', () => {
    const w = w0()
    expect(modes(ask(w, 'marketing', { matter: 'spend', wants: 500 }))).toEqual({ deputy: 'wake' })
    const raised = w.say('deputy', { raises: true, text: 'I never saw a request like this' }, 'r1', 'marketing')
    expect(raised, 'it was within its limit, and it still may ask').toMatchObject({ raised: true, entry: { status: 'asked', stands: 'marketing', what: 500 }, options: ['approve', 'reject', 'pass it up'] })
    const up = w.say('person:mia', { answers: raised.ref, choice: 'pass it up', text: 'For Claire' }, 'r1', 'marketing')
    expect(up).toMatchObject({ entry: { status: 'open', stands: 'ceo' }, answer: { choice: 'pass it up' } })
    expect(modes(up)).toEqual({ chief: 'wake', planner: 'told' })
    const given = w.say('chief', { gives: 500 }, 'r1', 'marketing')
    expect(given.entry).toMatchObject({ status: 'held', by: 'chief', stands: 'ceo' })
    expect(modes(given)).toEqual({ planner: 'wake' })
  })
  it('hears its own agent first, also when that one may not say yes', () => {
    const w = w0()
    expect(modes(ask(w, 'ceo', { matter: 'post', data: { text: 'We are hirring' } }))).toEqual({ chief: 'wake' })
    const reviewed = w.say('chief', { gives: true, text: 'With a typo less', data: { text: 'We are hiring' } }, 'r1', 'ceo')
    expect(reviewed).toMatchObject({ entry: { status: 'asked', stands: 'ceo' }, options: ['approve', 'reject'] })
    expect(w.say('chief', { gives: true }, 'r1', 'ceo').suppressed, 'it is out of its hands').toBe('nothing-to-settle')
  })
  it('settles a choice, and what no rule covers is for a person', () => {
    const w = w0(), options = ['Red', 'Blue']
    ask(w, 'marketing', { options })
    expect(w.say('deputy', { gives: true, choice: 'Green' }, 'r1', 'marketing').suppressed).toBe('not-there')
    const asked = w.say('deputy', { gives: true, choice: 'Red' }, 'r1', 'marketing')
    expect(asked).toMatchObject({ entry: { status: 'asked', choice: 'Red' }, options: ['Red', 'Blue', 'pass it up'] })
    expect(w.say('person:mia', { answers: asked.ref, choice: 'Blue' }, 'r1', 'marketing').entry).toMatchObject({ status: 'held', choice: 'Blue', by: 'person:mia' })
    ask(w, 'ads', { matter: 'words', options }, 'planner', 'r2')
    expect(w.say('ads-agent', { gives: true, choice: 'Red' }, 'r2', 'ads').entry, 'this one has a rule').toMatchObject({ status: 'held', by: 'ads-agent' })
  })
  it('refuses what makes no sense, before anybody is bothered', () => {
    const w = w0()
    const wrong = (body: object, role = 'marketing') => ask(w, role, body, 'planner', `x${w.now}`).suppressed
    expect(wrong({ matter: 'spend' }), 'how much?').toBe('malformed')
    expect(wrong({ matter: 'new-channel', wants: 3 })).toBe('malformed')
    expect(wrong({ matter: 'spend', wants: ['Monday'] })).toBe('malformed')
    expect(wrong({ wants: 3 })).toBe('malformed')
    expect(wrong({ matter: 'holidays' })).toBe('no-such-matter')
    expect(wrong({ matter: 'constructor' })).toBe('no-such-matter')
    expect(wrong({ matter: 'new-channel', options: ['yes', 'no'] }), 'a no must not come with a proof').toBe('malformed')
    expect(wrong({ matter: 'words' }, 'ads'), 'which ones?').toBe('malformed')
  })
  it('only listens to who it stands with, and to people from there up', () => {
    const w = w0()
    ask(w, 'ads', { matter: 'spend', wants: 900 }, 'ads-agent')
    for (const by of ['ads-agent', 'planner', 'chief']) expect(w.say(by, { gives: 900 }, 'r1', 'ads').suppressed, by).toBe('not-for-you')
    expect(w.say('person:mia', { gives: true, text: 'No need to wait' }, 'r1', 'ads').entry, 'without waiting for her agent').toMatchObject({ status: 'held', by: 'person:mia', what: 900 })
    ask(w, 'ads', { matter: 'spend', wants: 5500 }, 'ads-agent', 'r2')
    expect(w.say('person:mia', { gives: true }, 'r2', 'ads').suppressed, 'it went past her').toBe('not-for-you')
  })
  it('goes on without the person who held the role, and moves what waited for them', () => {
    const w = w0(), { ref } = ask(w, 'ads', { matter: 'spend', wants: 3000 }, 'ads-agent')
    expect(openRequests(w.state, 'person:mia')).toHaveLength(1)
    expect(w.serve()).toBeUndefined()
    w.company.change('marketing', { person: undefined })
    expect(w.serve()).toMatchObject({ agent: 'chief', reasons: ['raised'], instead: 'person:mia', entry: { status: 'open', stands: 'ceo' } })
    expect(openRequests(w.state, 'person:mia')).toEqual([])
    expect(w.say('person:mia', { answers: ref, choice: 'approve' }, 'r1', 'ads').suppressed, 'too late').toBe('no-such-request')
    expect(inboxOf(w.state, 'chief')).toEqual([ref])
    expect(w.serve(), 'once').toBeUndefined()
    expect(w.say('chief', { gives: 3000 }, 'r1', 'ads').entry).toMatchObject({ status: 'held', by: 'chief' })
    // The agent of the role is still there, and does what it did before
    ask(w, 'marketing', { matter: 'spend', wants: 500 }, 'planner', 'r2')
    expect(w.say('deputy', { gives: 500 }, 'r2', 'marketing').entry).toMatchObject({ status: 'held', by: 'deputy' })
  })
  it('gives what waits to whoever holds the role next', () => {
    const w = w0().person('zoe'), { ref } = ask(w, 'ads', { matter: 'spend', wants: 3000 }, 'ads-agent')
    w.company.change('marketing', { person: 'zoe' })
    expect(w.serve()).toMatchObject({ agent: 'person:zoe', reasons: ['asked'], instead: 'person:mia', options: ['approve', 'reject', 'pass it up'] })
    expect(w.threads()[0]).toMatchObject({ status: 'person', on: ['person:zoe'] })
    expect(w.say('person:zoe', { answers: ref, choice: 'approve' }, 'r1', 'ads').entry).toMatchObject({ status: 'held', by: 'person:zoe' })
  })
  it('does not stay with an agent that says nothing, or that is stopped', () => {
    const w = w0(), { ref } = ask(w, 'marketing', { matter: 'spend', wants: 500 })
    w.reads('deputy', ref); w.now += LONG
    expect(w.serve()).toMatchObject({ agent: 'deputy', reasons: ['reminder'] })
    w.reads('deputy', ref); w.now += LONG
    expect(w.serve()).toMatchObject({ agent: 'person:mia', reasons: ['asked'], entry: { status: 'asked', what: 500 } })
    w.agent('deputy', { role: 'marketing', guest: true, owner: 'mia', stopped: { by: 'person:mia', at: 0, reason: 'x' } })
    expect(status(ask(w, 'marketing', { matter: 'spend', wants: 500 }, 'planner', 'r2'))).toBe('asked at marketing')
  })
  it('shows a role what is asked of those below it, and nothing else', () => {
    const w = w0()
    w.state.people.set('person:mia', { name: 'mia', since: 0, guest: true })
    const sees = (who: string) => w.policy.forums.map(f => f.counter?.role ?? f.name).filter(f => modes(w.say('planner', { to: [who] }, `${f}${w.now}`, f))[who.replace('@', '')] !== 'not-a-member')
    expect(sees('@deputy')).toEqual(['marketing', 'ads'])
    w.now += LONG
    expect(w.threads().filter(t => t.status === 'stuck' && t.on.includes('deputy')), 'to call it by name elsewhere holds nothing up').toEqual([])
    expect(sees('@chief')).toEqual(['ceo', 'marketing', 'ads'])
    expect(sees('person:mia')).toEqual(['marketing', 'ads'])
  })
  it('hears what asks for nothing, agent and person', () => {
    const w = w0(), told = ask(w, 'ceo', { title: 'The forecast moved' })
    expect(told.entry).toBeUndefined()
    expect(modes(told)).toEqual({ chief: 'wake', 'person:claire': 'told' })
    w.reads('chief', told.ref)
    expect(w.threads()[0]).toMatchObject({ status: 'noted' })
  })
  it('knows which thread a request came from, through those before it', () => {
    const w = w0(), first = w.say('person:mia', { to: ['@planner'], text: 'Launch it' }, 'c1')
    w.receipt('planner', first.ref, 'started')
    const one = w.say('planner', { matter: 'spend', wants: 500, causedBy: first.ref }, 'r1', 'marketing')
    w.receipt('planner', first.ref, 'done')
    const no = w.say('deputy', { refuses: true, text: 'Less' }, 'r1', 'marketing')
    w.receipt('planner', no.ref, 'started')
    w.say('planner', { matter: 'spend', wants: 100, causedBy: no.ref }, 'r2', 'marketing')
    expect(one.cause?.ref).toBe(first.ref)
    expect(w.threads().filter(t => t.entry).map(t => t.origin)).toEqual([first.ref, first.ref])
  })
  it('has a person say yes to less, and no more than there is or than was asked', () => {
    const w = w0(), { ref } = ask(w, 'ads', { matter: 'spend', wants: 3000 }, 'ads-agent')
    expect(w.say('person:mia', { answers: ref, choice: 'approve', gives: 3500 }, 'r1', 'ads').suppressed).toBe('not-there')
    expect(w.say('person:mia', { answers: ref, choice: 'approve', gives: 1500 }, 'r1', 'ads').entry).toMatchObject({ status: 'held', what: 1500 })
  })
  it('counts what a person said yes to since they were asked, and what they may by now', () => {
    const w = w0(), one = ask(w, 'ads', { matter: 'spend', wants: 3500 }, 'ads-agent'), two = ask(w, 'ads', { matter: 'spend', wants: 3400 }, 'ads-agent', 'r2')
    expect([status(one), status(two)]).toEqual(['asked at marketing', 'asked at marketing'])
    w.say('person:mia', { answers: one.ref, choice: 'approve' }, 'r1', 'ads')
    const more = w.say('person:mia', { answers: two.ref, choice: 'approve' }, 'r2', 'ads')
    expect(more.entry, 'together they are over the limit of Mia').toMatchObject({ status: 'open', stands: 'ceo', passed: [{ who: 'ads-agent', why: 'limit' }, { why: 'vacant' }, { who: 'deputy', why: 'limit' }, { who: 'person:mia', why: 'limit' }] })
    const v = w0(), three = ask(v, 'ads', { matter: 'spend', wants: 3500 }, 'ads-agent')
    const { decides } = v.company.roles.get('marketing')!
    v.company.change('marketing', { decides: { ...decides, spend: { ...decides.spend!, person: 10 } } })
    expect(status(v.say('person:mia', { answers: three.ref, choice: 'approve' }, 'r1', 'ads'))).toBe('open at ceo')
  })
  it('stops at the last one, whatever they answer', () => {
    const w = w0()
    ask(w, 'ceo', { matter: 'post' })
    expect(w.say('person:claire', { raises: true }, 'r1', 'ceo').suppressed).toBe('nothing-to-settle')
    expect(ask(w, 'marketing', { options: ['pass it up', 'keep it'] }, 'planner', 'r2').suppressed, 'these words are taken').toBe('malformed')
    const { ref } = ask(w, 'ads', { matter: 'spend', wants: 3000 }, 'ads-agent', 'r3')
    w.company.change('marketing', { above: undefined, decides: {} })
    expect(w.say('person:mia', { answers: ref, choice: 'pass it up' }, 'r3', 'ads').suppressed).toBe('nothing-to-settle')
    expect(ask(w, 'ceo', { task: true }, 'planner', 'r4').suppressed, 'nor is it a place for tasks').toBe('malformed')
  })
  it('comes back to a role that somebody holds again, unless it was passed on for good', () => {
    const w = w0().person('zoe'), { ref } = ask(w, 'ads', { matter: 'spend', wants: 3000 }, 'ads-agent'), big = ask(w, 'ads', { matter: 'spend', wants: 9000 }, 'ads-agent', 'r2')
    const mine = ask(w, 'marketing', { matter: 'new-channel' }, 'planner', 'r3')
    w.company.change('marketing', { person: undefined })
    w.serve()
    w.say('deputy', { gives: true }, 'r3', 'marketing')
    w.company.change('marketing', { person: 'zoe' })
    const moved = [w.serve(), w.serve(), w.serve()]
    expect(moved.slice(0, 2).map(r => [r?.agent, r?.entry?.stands, r?.entry?.what])).toEqual([['person:zoe', 'marketing', 3000], ['person:zoe', 'marketing', undefined]])
    expect(moved[2]).toBeUndefined()
    expect(openRequests(w.state, 'person:claire').map(r => r.ref), 'too much for Zoe as well').toEqual([big.ref])
    expect(openRequests(w.state, 'person:zoe')[0]!.options).toEqual(['approve', 'reject', 'pass it up'])
    expect(w.say('person:zoe', { answers: ref, choice: 'approve' }, 'r1', 'ads').entry).toMatchObject({ status: 'held', by: 'person:zoe' })
    expect(mine.ref).not.toBe(ref)
  })
  it('does not count the answer of somebody who left, even when nobody else can take it yet', () => {
    const w = w0({ people: { maxOpenRequests: 1 } }), { ref } = ask(w, 'marketing', { matter: 'new-channel' })
    const asked = w.say('deputy', { gives: true }, 'r1', 'marketing')
    w.company.change('marketing', { person: 'zoe' })
    expect(w.say('person:mia', { answers: asked.ref, choice: 'approve' }, 'r1', 'marketing').suppressed).toBe('no-such-request')
    expect(ref).toBeDefined()
  })
  it('starts again when the roles stand in another order', () => {
    const w = w0().person('cleo'), { ref } = ask(w, 'ads', { matter: 'spend', wants: 9000 }, 'ads-agent')
    w.company.roles.set('cfo', { ...w.company.roles.get('ceo')!, name: 'cfo', agent: 'purser', person: 'cleo' })
    w.company.change('marketing', { above: 'cfo' })
    expect(w.serve()).toMatchObject({ ref, agent: 'person:cleo', instead: 'person:claire', entry: { stands: 'cfo', status: 'asked' } })
    expect(openRequests(w.state, 'person:claire')).toEqual([])
  })
  it('does not listen to another agent that has the name of the one that answers', () => {
    const w = w0().agent('deputy', { owner: 'bob' })
    expect(modes(ask(w, 'marketing', { matter: 'spend', wants: 500 })), 'nor is it shown the request').toEqual({ 'person:mia': 'mailbox', planner: 'told' })
    expect(w.say('deputy', { gives: 500 }, 'r1', 'marketing').suppressed).toBe('not-for-you')
    w.say('person:mia', { answers: w.state.entries.get('role.marketing/r1')!.ref, choice: 'approve' }, 'r1', 'marketing')
    expect(w.say('deputy', { returns: true }, 'r1', 'marketing').suppressed, 'nor does it take anything back').toBe('nothing-to-settle')
  })
  it('goes on from an agent that crashes on it each time, and from one that lets wait for what is there', () => {
    const w = w0(), { ref } = ask(w, 'marketing', { matter: 'spend', wants: 500 })
    for (let i = 0; i < 3; i++) w.receipt('deputy', ref, 'started')
    w.now += LONG
    expect(w.serve()).toMatchObject({ agent: 'person:mia', entry: { passed: [{ who: 'deputy', why: 'silent' }] } })
    const { coats } = { coats: w0() }
    coats.company.change('marketing', { decides: { spend: { about: '', unit: 'euros', holds: 14_000, agent: 1000, person: 'always' } } })
    ask(coats, 'marketing', { matter: 'spend', wants: 100 })
    expect(coats.say('deputy', { line: true }, 'r1', 'marketing'), 'nothing is due to come back').toMatchObject({ raised: true, entry: { status: 'asked', what: 100 } })
    ask(coats, 'marketing', { matter: 'spend', wants: 20_000 }, 'planner', 'r2')
    const never = coats.say('deputy', { raises: true }, 'r2', 'marketing')
    expect(never, 'there never was that much').toMatchObject({ entry: { status: 'asked' }, options: ['reject', 'pass it up'] })
  })
  it('lets a person have the no of an agent looked at by a person, once', () => {
    const w = w0(), { ref } = ask(w, 'marketing', { matter: 'spend', wants: 500 }, 'person:claire')
    w.say('deputy', { refuses: true, text: 'What for?' }, 'r1', 'marketing')
    const again = w.say('person:claire', { raises: true, text: 'For me' }, 'r1', 'marketing')
    expect(again).toMatchObject({ entry: { status: 'asked', stands: 'marketing', passed: [{ who: 'deputy', why: 'refused' }] } })
    w.say('person:mia', { answers: again.ref, choice: 'reject' }, 'r1', 'marketing')
    expect(w.say('person:claire', { raises: true }, 'r1', 'marketing').suppressed, 'a person said no').toBe('nothing-to-settle')
    ask(w, 'marketing', { matter: 'spend', wants: 500 }, 'planner', 'r2')
    w.say('deputy', { refuses: true }, 'r2', 'marketing')
    expect(w.say('planner', { raises: true }, 'r2', 'marketing').suppressed, 'agents would never stop').toBe('not-for-you')
    expect(ref).toBeDefined()
  })
  it('asks nothing more of somebody once it was taken back', () => {
    const w = w0(), { ref } = ask(w, 'ads', { matter: 'spend', wants: 3000 }, 'ads-agent')
    w.say('ads-agent', { corrects: ref, text: 'No need' }, 'r1', 'ads')
    expect(w.say('person:mia', { answers: ref, choice: 'approve' }, 'r1', 'ads').suppressed).toBe('already-answered')
  })
  describe('with a studio below', () => {
    const studio = { name: 'studio', agent: 'keeper', person: 'dana', above: 'marketing', decides: { day: { holds: ['Monday', 'Tuesday'], unit: 'days', agent: 1 } } }
    const w1 = () => {
      const w = w0().person('dana').agent('keeper', { role: 'studio', guest: true, owner: 'dana' })
      w.company.roles.set('studio', RoleSchema.shape.spec.parse(studio)); w.there.add('keeper')
      return w
    }
    const day = (w: W, wants: unknown, by = 'planner', id = 'r1') => ask(w, 'studio', { matter: 'day', wants }, by, id)
    const left = (w: W) => w.company.register.left(w.company.roles.get('studio')!, 'day', w.now)

    it('looks again at what is there when a no is looked at again, and waits when it is gone', () => {
      const w = w1()
      day(w, ['Monday'], 'person:claire')
      w.company.change('studio', { person: undefined })
      w.company.change('marketing', { decides: { day: { about: '', unit: 'days', agent: 5, person: 'always' } } })
      w.say('keeper', { raises: true }, 'r1', 'studio')
      expect(w.say('deputy', { refuses: true }, 'r1', 'studio').entry, 'it is free again').toMatchObject({ status: 'refused', what: undefined })
      day(w, ['Monday'], 'planner', 'r2'); w.say('keeper', { gives: ['Monday'] }, 'r2', 'studio')
      expect(w.say('person:claire', { raises: true }, 'r1', 'studio').entry).toMatchObject({ status: 'line', what: undefined })
      expect(left(w)).toEqual(['Tuesday'])
    })
    it('gives nothing to its own agent that is not there', () => {
      const w = w1()
      expect(day(w, ['Sunday'], 'keeper'), 'there is no such day: a person can only say so').toMatchObject({ entry: { status: 'asked' }, options: ['reject', 'pass it up'] })
      day(w, 1, 'keeper', 'r2')
      expect(day(w, 1, 'keeper', 'r3').entry, 'the second one is over its limit').toMatchObject({ status: 'asked', what: ['Tuesday'] })
    })
    it('waits for what is taken for now, also without its agent', () => {
      const w = w1()
      day(w, 1); w.say('keeper', { gives: ['Monday'] }, 'r1', 'studio')
      w.agent('keeper', { role: 'studio', guest: true, owner: 'dana', stopped: { by: 'x', at: 0, reason: '' } })
      const { ref } = day(w, ['Monday'], 'ads-agent', 'r2')
      expect(w.state.entries.get('role.studio/r2')).toMatchObject({ status: 'line' })
      expect(w.serve()).toBeUndefined()
      w.say('planner', { returns: true }, 'r1', 'studio')
      expect(w.serve()).toMatchObject({ ref, agent: 'person:dana', entry: { status: 'asked', what: ['Monday'] }, options: ['approve', 'reject', 'pass it up'] })
    })
    it('moves on from the line of a role that is not above it any more', () => {
      const w = w1()
      w.company.change('studio', { person: undefined })
      w.company.change('marketing', { decides: { day: { about: '', unit: 'days', agent: 5, person: 'always' } } })
      day(w, 1, 'planner', 'r0'); w.say('keeper', { gives: ['Monday'] }, 'r0', 'studio')
      const { ref } = day(w, ['Tuesday']); w.reads('keeper', ref)
      const raised = w.say('keeper', { raises: true }, 'r1', 'studio')
      w.say('planner', { returns: true }, 'r0', 'studio')
      expect(w.say('deputy', { line: true }, 'r1', 'studio').entry, 'something came back at that moment').toMatchObject({ status: 'line', stands: 'marketing' })
      w.company.change('studio', { above: 'ceo' })
      expect(w.serve()).toMatchObject({ ref: raised.ref, agent: 'keeper', reasons: ['raised'], entry: { stands: 'studio', status: 'open', what: ['Tuesday'] } })
    })
    it('calls the line when a person gives less than what was kept aside', () => {
      const w = w1()
      w.company.change('marketing', { person: 'mia', decides: { spend: { about: '', unit: 'euros', holds: 1000, agent: 'never', person: 'always' } } })
      ask(w, 'marketing', { matter: 'spend', wants: 900 }); const asked = w.say('deputy', { gives: 900 }, 'r1', 'marketing')
      const { ref } = ask(w, 'marketing', { matter: 'spend', wants: 500 }, 'planner', 'r2')
      w.receipt('deputy', ref, 'started'); w.say('deputy', { line: true }, 'r2', 'marketing'); w.receipt('deputy', ref, 'done')
      w.now += LONG
      expect(w.serve()).toBeUndefined()
      w.say('person:mia', { answers: asked.ref, choice: 'approve', gives: 200 }, 'r1', 'marketing')
      expect(w.serve()).toMatchObject({ ref, reasons: ['returned'] })
    })
  })
  it('goes past an agent whose name somebody else has here', () => {
    const w = w0().agent('deputy', { owner: 'bob' })
    expect(ask(w, 'marketing', { matter: 'spend', wants: 500 })).toMatchObject({ entry: { status: 'asked', stands: 'marketing', passed: [{ who: 'deputy', why: 'absent' }] } })
  })
  it('is refused when nobody would answer for it', () => {
    expect(() => office({ name: 'ads', agent: 'ads-agent' })).toThrow('nobody is above')
    expect(() => office({ name: 'ceo', agent: 'chief', person: 'claire', decides: { spend: { unit: 'euros', person: 10 } } })).toThrow('may always decide')
    expect(() => office({ name: 'ceo', agent: 'chief', person: 'claire', decides: { post: { agent: 3 } } })).toThrow('an amount needs its unit')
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
