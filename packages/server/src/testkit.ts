import type { Desk } from './policy.ts'
import { DeskSchema, policyOf, withDesks } from './policy.ts'
import { nextAudit, nextServed } from './desk.ts'
import { Register } from './register.ts'
import type { Decision, Desks, LogEntry } from './route.ts'
import { match, nextHandover, nextLast, nextRelease, route } from './route.ts'
import { apply, applyReceipt, applyRegistry, emptyState, threadOf } from './state.ts'
import { nextCallback, nextTask } from './tasks.ts'
import { threadsOf } from './threads.ts'

export const T0 = Date.parse('2026-12-23T10:00:00Z')

/** The desks of a company, without Kafka: several projects can share them. */
export function office(...specs: object[]): Desks & { list: Desk[] } {
  const list = specs.map(spec => DeskSchema.shape.spec.parse(spec))
  return { list, register: new Register(), serving: (project, forum) => list.find(d => d.name === forum && d.serves.includes(project)) }
}

/** A project without Kafka: routes for real, and keeps the log a restart would read. */
export function world(overrides: object = {}, { desks = office(), name = 'test' }: { desks?: ReturnType<typeof office>; name?: string } = {}) {
  const policy = withDesks(policyOf(name, overrides), desks.list)
  const state = emptyState()
  const log: LogEntry[] = []
  /** Agents whose process is there. */
  const there = new Set<string>()
  const add = <T extends LogEntry | undefined>(entry: T): T => {
    if (!entry) return entry
    apply(state, entry)
    log.push(entry)
    if ('entry' in entry && entry.entry) desks.register.apply(entry.entry)
    return entry
  }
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
      const decision = route(state, policy, { ref, forum, at: self.now, sender, conversation, value }, self.now, desks)
      state.messages.set(ref, { ref, forum, at: self.now, sender, conversation, to: [], text: '', data: {}, ...body } as any)
      self.now += 1000
      return add(decision)
    },
    receipt(agent: string, ref: string, status: 'started' | 'done' | 'failed') {
      // As the SDK does: it says up to where it was given the thread. A correction comes without it
      const { correction, deliveries } = state.decisions.get(ref)!
      const bare = correction && !deliveries.find(d => d.agent === agent)?.reasons.includes('last')
      applyReceipt(state, agent, self.now, { ref, status, round: state.again.get(`${agent}/${ref}`)?.round, upto: status === 'started' && !bare ? threadOf(state, ref).at(-1) : undefined })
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
    assign: () => add(nextTask(state, policy, self.now, a => there.has(a), a => !there.has(a))),
    callback: () => add(nextCallback(state, policy, self.now, a => there.has(a))),
    serve: () => add(nextServed(state, policy, desks, self.now)),
    audit: () => add(nextAudit(state, policy, desks, self.now)),
    /** As the board shows them, the last one first. */
    threads: (isRunning = (agent: string) => there.has(agent)) => threadsOf(state, policy, isRunning),
  }
  return self
}
