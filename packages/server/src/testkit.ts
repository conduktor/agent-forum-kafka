import type { Role } from './policy.ts'
import { counterOf, policyOf, RoleSchema, withRoles } from './policy.ts'
import { Register } from './register.ts'
import { nextAudit, nextServed } from './role.ts'
import type { Decision, LogEntry } from './route.ts'
import { match, nextHandover, nextLast, nextRelease, route } from './route.ts'
import { apply, applyReceipt, applyRegistry, emptyState, threadOf } from './state.ts'
import { nextCallback, nextTask } from './tasks.ts'
import { threadsOf } from './threads.ts'

export const T0 = Date.parse('2026-12-23T10:00:00Z')

/** The roles of a company, without Kafka: several projects can ask them. */
export function office(...specs: object[]) {
  const roles = new Map<string, Role>(specs.map(spec => RoleSchema.shape.spec.parse(spec)).map(role => [role.name, role]))
  return { roles, register: new Register(), change: (name: string, changes: Partial<Role>) => void roles.set(name, { ...roles.get(name)!, ...changes }) }
}

/** A project without Kafka: routes for real, and keeps the log a restart would read. */
export function world(overrides: object = {}, { company = office(), name = 'test' }: { company?: ReturnType<typeof office>; name?: string } = {}) {
  const rules = policyOf(name, overrides), policyNow = () => withRoles(rules, company.roles)
  const state = emptyState()
  const log: LogEntry[] = []
  /** Agents whose process is there. */
  const there = new Set<string>()
  const add = <T extends LogEntry | undefined>(entry: T): T => {
    if (!entry) return entry
    apply(state, entry)
    log.push(entry)
    if ('entry' in entry && entry.entry) company.register.apply(entry.entry)
    return entry
  }
  let offset = 0
  const self = {
    get policy() { return policyNow() },
    company, state, log, there, now: T0,
    agent(name: string, extra: object = {}) {
      applyRegistry(state, { key: `agent/${name}`, value: { type: 'agent', name, owner: `${name}-owner`, description: '', registeredAt: T0, ...extra } })
      return self
    },
    person(name: string) {
      applyRegistry(state, { key: `person:${name}`, value: { type: 'person', name, since: T0 } })
      return self
    },
    /** `where`: a forum, or a role to ask. */
    say(sender: string, body: object, conversation = 'c1', where = 'general'): Decision {
      const forum = company.roles.has(where) ? counterOf(where) : where
      const ref = `${forum}:0-${offset++}`
      const value = { id: ref, ...body }
      const decision = route(state, policyNow(), { ref, forum, at: self.now, sender, conversation, value }, self.now, company)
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
    scores: (ref: string, scores: Record<string, number>) => add(match(state, policyNow(), ref, scores, self.now, a => there.has(a))),
    last: () => add(nextLast(state, policyNow(), self.now)),
    handover: () => add(nextHandover(state, policyNow(), self.now, a => there.has(a), a => !there.has(a))),
    release: () => add(nextRelease(state, policyNow(), self.now)),
    assign: () => add(nextTask(state, policyNow(), self.now, a => there.has(a), a => !there.has(a))),
    callback: () => add(nextCallback(state, policyNow(), self.now, a => there.has(a))),
    serve: () => add(nextServed(state, policyNow(), company, self.now)),
    audit: () => add(nextAudit(state, policyNow(), company, self.now)),
    /** As the board shows them, the last one first. */
    threads: (isRunning = (agent: string) => there.has(agent)) => threadsOf(state, policyNow(), isRunning),
  }
  return self
}
