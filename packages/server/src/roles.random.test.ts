import { expect, it } from 'vitest'
import { isPerson, nameOf, personOf } from './people.ts'
import type { Limit, Role } from './policy.ts'
import { chainOf, matterOf } from './policy.ts'
import type { Entry } from './register.ts'
import { isPending, isTaken, Register, sizeOf, startOf } from './register.ts'
import { UP } from './role.ts'
import { apply, applyRegistry, emptyState, inboxOf } from './state.ts'
import { office, world } from './testkit.ts'

/** The same numbers for the same seed: what fails can be run again. */
const dice = (seed: number) => () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }

const DAYS = ['Monday', 'Tuesday', 'Wednesday']
const ROLES = [
  { name: 'ceo', agent: 'chief', person: 'claire', decides: { spend: { unit: 'euros', agent: 3000 }, day: { unit: 'days', agent: 2 } } },
  { name: 'cfo', agent: 'purser', person: 'cleo', above: 'ceo', decides: { spend: { unit: 'euros', agent: 2000, person: 6000 } } },
  { name: 'marketing', agent: 'deputy', person: 'mia', above: 'ceo', decides: { spend: { unit: 'euros', holds: 10_000, agent: 1000, person: 4000, per: 'month' }, post: { agent: 'never' }, colour: { choice: true, agent: 'always' }, day: { unit: 'days', agent: 2 } } },
  { name: 'ads', agent: 'ads-agent', above: 'marketing', decides: { spend: { unit: 'euros', holds: 5000, agent: 300, per: 'month' } } },
  { name: 'studio', agent: 'keeper', person: 'dana', above: 'marketing', decides: { day: { unit: 'days', holds: DAYS, agent: 1, person: 2 } } },
]
const PEOPLE = ['claire', 'cleo', 'mia', 'dana', 'zoe']
const most = (limit: Limit) => (limit === 'always' ? Infinity : limit === 'never' ? 0 : limit)

function company(seed: number, caps: object = {}) {
  const roll = dice(seed), pick = <T>(some: readonly T[]): T => some[Math.floor(roll() * some.length)]!, chance = (p: number) => roll() < p
  const roles = office(...ROLES), free = { wakeups: { perHour: 1e6, perThread: 1e6 }, people: { maxOpenRequests: 1e6 }, messaging: { maxMessagesPerMinute: 1e6, maxDelegationDepth: 1e6 }, ...caps }
  const worlds = ['coats', 'recall'].map(name => {
    const w = world(free, { company: roles, name }).agent('planner').agent('buyer')
    for (const person of PEOPLE) w.person(person)
    for (const { name, agent } of ROLES) w.agent(agent, { role: name, ...(name === 'ads' ? {} : { guest: true }) })
    return w
  })
  type World = (typeof worlds)[number]
  let threads = 0
  const now = () => Math.max(...worlds.map(w => w.now)), level = () => { const at = now(); for (const w of worlds) w.now = at }

  /** Whoever said yes could: at that moment, for that much, and what they gave was there. */
  const check = (w: World, before: Map<string, Entry>, at: number) => {
    for (const [thread, entry] of w.state.entries) {
      if (entry === before.get(thread) || entry.status !== 'held' || before.get(thread)?.status === 'held') continue
      const { by, what, wants } = entry, stand = chainOf(roles.roles, entry.role).find(r => r.name === entry.stands)
      expect(stand, 'still above the one that was asked').toBeDefined()
      expect(isPerson(by!) ? stand!.person === nameOf(by!) : stand!.agent === by, `${by} answers for ${entry.stands}`).toBe(true)
      if (wants !== undefined) expect(sizeOf(what), 'something, and no more than was asked').toSatisfy((n: number) => n > 0 && n <= sizeOf(wants))
      const rule = matterOf(stand!, entry.matter), limit = most(rule[isPerson(by!) ? 'person' : 'agent'])
      if (wants !== undefined) expect(roles.register.allowed(by!, entry, rule.per, at), `${by} is over the limit`).toBeLessThanOrEqual(limit)
      else expect(limit, `${by} may not say yes`).toBeGreaterThan(0)
    }
    for (const role of roles.roles.values()) for (const [matter, { holds, per }] of Object.entries(role.decides)) {
      const taken = roles.register.entries(role.name).filter(e => e.matter === matter && isTaken(e) && (e.status !== 'held' || e.since >= startOf(per, at)))
      if (Array.isArray(holds)) { const things = taken.flatMap(e => e.what as string[]); expect(new Set(things).size, `given twice: ${things}`).toBe(things.length) }
      else if (holds !== undefined) expect(taken.reduce((n, e) => n + sizeOf(e.what), 0), `more than there is of ${matter}`).toBeLessThanOrEqual(holds)
    }
  }
  const act = (w: World, what: () => unknown) => { const before = new Map(w.state.entries), at = w.now; what(); check(w, before, at); level() }
  const serve = () => { for (let i = 0; i < 1000; i++) { const some = worlds.filter(w => { let moved = false; act(w, () => { moved = w.serve() !== undefined }); return moved }); if (some.length === 0) return } throw new Error('requests go round for ever') }

  const ask = (w: World) => {
    const role = pick([...ROLES, ROLES[4]!, ROLES[4]!]).name, by = pick(['planner', 'ads-agent', 'deputy', 'person:zoe', 'person:mia', 'person:dana'])
    const matter = pick(Object.keys(roles.roles.get(role)!.decides)), isThing = Array.isArray(roles.roles.get(role)!.decides[matter]!.holds), body = matter === 'spend' ? { wants: pick([200, 900, 1500, 3500, 7000, 20_000]) } : matter === 'day' ? { wants: isThing ? pick([1, 2, ['Monday'], ['Tuesday', 'Wednesday'], ['Sunday']]) : pick([1, 2]) } : matter === 'colour' ? { options: ['red', 'blue'] } : {}
    act(w, () => w.say(by, { matter, text: 'please', ...body }, `r${threads++}`, role))
  }
  const place = (entry: Entry) => [entry.thread.slice(entry.thread.indexOf('/') + 1), entry.role] as const
  const settling = (w: World, entry: Entry) => pick([{ gives: true, choice: 'red' }, { gives: true, choice: 'red' }, { gives: entry.what ?? entry.wants, choice: 'blue' }, { gives: 100 }, { gives: ['Monday'] }, { refuses: true }, { line: true }, { raises: true }])
  /** The agent of a role takes the next post in its inbox, and settles it, or not. */
  const work = (w: World, agent: string) => {
    const ref = pick(inboxOf(w.state, agent)), entry = ref && w.state.entries.get(threadOf(w, ref))
    if (!ref || !entry) return
    w.receipt(agent, ref, 'started')
    if (chance(0.15)) { if (chance(0.5)) { w.receipt(agent, ref, 'started'); w.receipt(agent, ref, 'started') } return } // it crashed, or did each time
    if (chance(0.85)) act(w, () => w.say(agent, { text: 'so be it', ...settling(w, entry) }, ...place(entry)))
    w.receipt(agent, ref, 'done')
  }
  const answer = (w: World, choose = (options: string[]) => pick(options)) => {
    const request = pick([...w.state.requests.values()].filter(r => !r.answer && !r.withdrawn)), entry = request && w.state.entries.get(threadOf(w, request.ref))
    if (entry) act(w, () => w.say(pick(request.people), { answers: request.ref, choice: choose(request.options), ...(typeof entry.what === 'number' && chance(0.3) ? { gives: Math.ceil(entry.what * roll()) } : {}) }, ...place(entry)))
  }
  const change = () => {
    const name = pick(ROLES).name, role = roles.roles.get(name)!, matter = pick(Object.keys(role.decides)), rule = role.decides[matter]!
    if (chance(0.4)) return roles.change(name, { person: name === 'ceo' ? pick(['claire', 'zoe']) : pick([undefined, ...PEOPLE]) })
    if (chance(0.3) && name !== 'ceo' && name !== 'cfo') return roles.change(name, { above: name === 'marketing' ? pick(['ceo', 'cfo']) : pick(['marketing', 'cfo', 'ceo']) })
    const to = rule.unit ? pick<Limit>(['never', 1, 500, 2000, 'always']) : pick<Limit>(['never', 'always'])
    roles.change(name, { decides: { ...role.decides, [matter]: { ...rule, [name === 'ceo' ? 'agent' : pick(['agent', 'person'])]: to } } as Role['decides'] })
  }
  const stop = (w: World) => { const agent = w.state.agents.get(pick(ROLES).agent)!; applyRegistry(w.state, { key: '', value: { type: 'agent', ...agent, stopped: agent.stopped ? undefined : { by: 'x', at: 0, reason: '' } } }) }
  const settled = (w: World, body: object, some: (e: Entry) => boolean, by: (e: Entry) => string) => { const entry = pick([...w.state.entries.values()].filter(some)); if (entry) act(w, () => w.say(by(entry), { text: 'x', ...body, ...('corrects' in body ? { corrects: entry.ref } : {}) }, ...place(entry))) }

  const step = () => {
    const w = pick(worlds), dice = roll()
    if (dice < 0.25) ask(w)
    else if (dice < 0.5) work(w, pick(ROLES).agent)
    else if (dice < 0.65) answer(w)
    else if (dice < 0.72) settled(w, { returns: true }, e => e.status === 'held', e => pick([e.from, personOf(roles.roles.get(e.role)?.person ?? 'claire')]))
    else if (dice < 0.76) for (const each of worlds) settled(each, { raises: true }, e => e.status === 'refused' && isPerson(e.from) && !isPerson(e.by!), e => e.from)
    else if (dice < 0.79) settled(w, { corrects: true }, () => true, e => e.from)
    else if (dice < 0.84) settled(w, { gives: true, choice: 'red' }, isPending, () => personOf(pick(PEOPLE)))
    else if (dice < 0.9) change()
    else if (dice < 0.92) stop(w)
    else for (const each of worlds) each.now += pick([3000, 200_000, 3_600_000, 5 * 86_400_000])
    if (chance(0.7)) serve()
  }
  /** Nobody stays in line while what they want is there. */
  const checkLines = () => {
    for (const w of worlds) for (const entry of w.state.entries.values()) {
      if (entry.status !== 'line' || w.state.corrections.has(entry.ref)) continue
      if (inboxOf(w.state, roles.roles.get(entry.stands)!.agent).includes(entry.turn)) continue // it is with its agent
      const role = roles.roles.get(entry.role)!, isCalling = roles.register.entries(entry.role).some(e => e.matter === entry.matter && e.status === 'open' && e.called)
      if (!isCalling) expect(roles.register.whole(role, entry, w.now), `${entry.thread} is in line, and it is there`).toBeUndefined()
    }
  }
  /** Everybody is there and answers: nothing may be left waiting. */
  const finish = () => {
    for (const w of worlds) for (const agent of [...w.state.agents.values()]) if (agent.stopped) applyRegistry(w.state, { key: '', value: { type: 'agent', ...agent, stopped: undefined } })
    for (let round = 0; round < 60; round++) {
      for (const w of worlds) w.now += 200_000
      serve()
      checkLines()
      const waiting = worlds.flatMap(w => [...w.state.entries.values()].filter(e => isPending(e) && !w.state.corrections.has(e.ref)).map(entry => ({ w, entry })))
      if (waiting.length === 0) return
      for (const w of worlds) {
        while ([...w.state.requests.values()].some(r => !r.answer && !r.withdrawn)) answer(w, options => pick(options.filter(o => o !== UP)) ?? options[0]!)
        for (const { agent } of ROLES) for (const ref of inboxOf(w.state, agent)) {
          const entry = w.state.entries.get(threadOf(w, ref))
          w.receipt(agent, ref, 'started')
          if (entry && isPending(entry)) act(w, () => w.say(agent, { text: 'x', ...(roles.register.whole(roles.roles.get(entry.role)!, entry, w.now) === undefined && entry.wants !== undefined ? { line: true } : { gives: true, choice: 'red' }) }, ...place(entry)))
          w.receipt(agent, ref, 'done')
        }
        // Little by little: what comes back has to reach who waits for it
        for (const entry of [...w.state.entries.values()]) if (entry.status === 'held' && (round > 30 || chance(0.3))) act(w, () => w.say(entry.from, { returns: true, text: 'x' }, ...place(entry)))
      }
    }
    const left = worlds.flatMap(w => [...w.state.entries.values()].filter(e => isPending(e) && !w.state.corrections.has(e.ref)))
    expect(left, 'these wait for ever').toEqual([])
  }
  /** What a restart would make of the same log. */
  const replay = () => {
    const register = new Register()
    for (const w of worlds) {
      const again = emptyState()
      for (const entry of w.log) apply(again, entry)
      for (const part of ['entries', 'requests', 'decisions', 'held', 'corrections'] as const) expect(again[part], part).toEqual(w.state[part])
      for (const entry of again.entries.values()) register.apply(entry)
    }
    for (const { name } of ROLES) expect(register.entries(name).map(e => e.ref).sort()).toEqual(roles.register.entries(name).map(e => e.ref).sort())
  }
  return { step, finish, replay }
}
const threadOf = (w: { state: ReturnType<typeof emptyState> }, ref: string) => { const { forum, conversation } = w.state.decisions.get(ref)!; return `${forum}/${conversation}` }

const RUNS = Number(process.env.RUNS ?? 1000)
it(`whatever happens in ${RUNS} companies: nothing is given twice, nobody goes over their limit, nothing waits for ever, and a restart knows the same`, { timeout: 120_000 }, () => {
  for (let seed = 1; seed <= RUNS; seed++) {
    try {
      const c = company(seed)
      for (let i = 0; i < 60; i++) c.step()
      c.finish()
      c.replay()
    } catch (error) {
      throw new Error(`seed ${seed}: ${(error as Error).message}`, { cause: error })
    }
  }
})
it('the same with agents and people who are called as often as they may be', { timeout: 120_000 }, () => {
  for (let seed = 1; seed <= RUNS; seed++) {
    try {
      const c = company(seed, { wakeups: { perHour: 3, perThread: 3 }, people: { maxOpenRequests: 2 } })
      for (let i = 0; i < 60; i++) c.step()
      c.replay()
    } catch (error) {
      throw new Error(`seed ${seed}: ${(error as Error).message}`, { cause: error })
    }
  }
})
