import { isPerson, personOf } from './people.ts'
import type { Desk, Policy } from './policy.ts'
import { mayUse } from './policy.ts'
import type { Entry, Register } from './register.ts'
import type { Body, Decision, Desks, Release } from './route.ts'
import { holdReason, SETTLED_MS } from './route.ts'
import type { Delivery, State } from './state.ts'
import { deliveryKey, isOngoing, threadKey, wakesInLastHour } from './state.ts'

/** What the owner of a desk answers when its keeper may not give something alone. The first one gives it. */
const YES_NO = ['approve', 'reject']
/** How many times a keeper may promise what is not there. */
export const TRIES = 3

/** Who gets what a request asks for: its author, or whoever has the task it was for by now. */
export function applicantOf(state: State, { ref, from }: Entry): string {
  if (isPerson(from)) return from
  for (let at: string | undefined = ref; at; at = state.decisions.get(at)?.cause?.ref) {
    const { forum, conversation } = state.decisions.get(at)!, task = state.tasks.get(threadKey(forum, conversation))
    // Only of one's own task: who was asked to get something for the task of another one gets it
    if (task) return isOngoing(state, task) && task.holder && task.had.some(h => h.agent === from) ? task.holder : from
  }
  return from
}

/**
 * What a post does at a counter. Its keeper decides who gets what. How much is left, and what needs the owner of the desk, is
 * not up to the keeper: a model that miscounts cannot give the same thing twice, nor more than it may.
 * Nothing when the post asks for nothing and settles nothing: it goes its way like in any forum.
 */
export function routeAtDesk(state: State, policy: Policy, desk: Desk, register: Register, decision: Decision, body: Body, opens: boolean, now: number): Decision | undefined {
  const { ref, sender, forum, conversation } = decision
  const thread = threadKey(forum, conversation), entry = state.entries.get(thread)
  const keeper = state.agents.get(desk.keeper), isKeeper = sender === desk.keeper && keeper?.desk === desk.name
  const no = (suppressed: Decision['suppressed']): Decision => ({ ...decision, suppressed })
  const settles = body.gives !== undefined || body.refuses || body.line

  if (opens) {
    if (settles || body.returns) return no('nothing-to-settle')
    if (isKeeper || body.wants === undefined) return
    if (typeof desk.holds === 'number' && typeof body.wants !== 'number') return no('malformed')
    // Without its keeper it waits: `nextServed` gives it to them when they are there
    const reasons = ['request'], held = keeper && holdReason(state, policy, desk.keeper, decision, now)
    const deliveries: Delivery[] = !keeper || keeper.stopped ? [] : [held ? { agent: desk.keeper, reasons, mode: 'held', held } : { agent: desk.keeper, reasons, mode: 'wake' }]
    return { ...decision, deliveries, entry: { desk: desk.name, project: policy.project, thread, ref, from: sender, wants: body.wants, status: 'open', at: decision.receivedAt ?? now, since: now } }
  }
  if (!settles && !body.returns) return
  if (!entry) return no('nothing-to-settle')
  const applicant = applicantOf(state, entry), known = state.agents.get(applicant)
  /** Straight to whoever asked: it is a decision, and no limit on wake-ups applies. */
  const back = (reason: string): Delivery => isPerson(applicant) ? { agent: applicant, reasons: [reason], mode: 'told' } : known?.stopped ? { agent: applicant, reasons: [reason], mode: 'dropped', held: 'recipient-stopped' } : { agent: applicant, reasons: [reason], mode: 'wake' }
  const next = { ...entry, since: now, called: undefined, retry: undefined }
  const answered = decision

  if (body.returns) {
    const mayReturn = sender === applicant || sender === entry.from || isKeeper || sender === personOf(desk.owner)
    if (!mayReturn || entry.status !== 'held') return no('nothing-to-settle')
    if (entry.used && sender !== personOf(desk.owner)) return no('already-used')
    return { ...answered, entry: { ...next, status: 'returned' }, deliveries: [...(isKeeper ? [] : [{ agent: desk.keeper, reasons: ['returned'], mode: 'told' as const }]), ...(sender === applicant ? [] : [back('taken-back')])] }
  }
  if (!isKeeper) return no('not-the-keeper')
  if (entry.status !== 'open' && entry.status !== 'line') return no('nothing-to-settle')
  if (body.refuses) return { ...answered, entry: { ...next, status: 'refused' }, deliveries: [back('refused')] }
  // Since it was asked or called, and not since now: something can have come back while its keeper was thinking
  if (body.line) return { ...answered, entry: { ...next, since: entry.since, status: 'line' }, deliveries: [{ agent: applicant, reasons: ['line'], mode: 'told' }] }

  const what = register.fits(desk, entry, body.gives!)
  if (what === undefined) return { ...no('not-there'), entry: { ...next, called: entry.called, missed: (entry.missed ?? 0) + 1, retry: true } }
  if (register.isAlone(desk, entry, what)) return { ...answered, entry: { ...next, status: 'held', what, by: sender, gift: ref }, deliveries: [back('grant')] }
  const owner = personOf(desk.owner), full = holdReason(state, policy, owner, decision, now)
  return {
    ...answered, options: YES_NO, entry: { ...next, status: 'asked', what },
    deliveries: [full ? { agent: owner, reasons: ['asked'], mode: 'held', held: full } : { agent: owner, reasons: ['asked'], mode: 'mailbox' }, ...(applicant === personOf(desk.owner) ? [] : [{ agent: applicant, reasons: ['asked'], mode: 'told' as const }])],
  }
}

/**
 * The auditor of a desk, once a request is settled, and again each time that changes. It follows from the register and not
 * from a delivery made when the request came in: an auditor that joins later still gets those of before.
 */
export function nextAudit(state: State, policy: Policy, { serving }: Pick<Desks, 'serving'>, now: number): Release | undefined {
  for (const { thread, status, ref: asked } of state.entries.values()) {
    if (['open', 'line', 'asked'].includes(status)) continue
    const auditor = state.agents.get(serving(policy.project, state.decisions.get(asked)!.forum)?.audit ?? '')
    if (!auditor || auditor.stopped) continue
    const ref = state.threads.get(thread)?.findLast(r => state.decisions.get(r)!.entry?.status === status)
    if (!ref || state.delivered.get(auditor.name)?.has(ref) || !mayUse(policy, state.decisions.get(ref)!.forum, auditor)) continue
    // However long the thread is. When it was called too often this hour, it comes later
    if (wakesInLastHour(state, auditor.name, now) < policy.wakeups.perHour) return { type: 'release', at: now, ref, agent: auditor.name, reasons: ['audit'] }
  }
}

/** Requests that their keeper has to look at, or look at again. */
export function nextServed(state: State, policy: Policy, { serving, register }: Desks, now: number): Release | undefined {
  for (const entry of state.entries.values()) {
    const { ref, thread, status } = entry
    if ((status !== 'open' && status !== 'line') || state.corrections.has(ref)) continue
    const post = state.decisions.get(ref)!, desk = serving(policy.project, post.forum), keeper = desk && state.agents.get(desk.keeper)
    if (!keeper || keeper.stopped || !mayUse(policy, post.forum, keeper)) continue
    const agent = keeper.name, work = state.work.get(deliveryKey(agent, ref)), had = state.delivered.get(agent)?.has(ref)
    const isIdle = work !== undefined && work.status !== 'running'
    const release = (reasons: string[], more: Partial<Release> = {}): Release => ({ type: 'release', at: now, ref, agent, reasons, ...more })
    if (!had && !state.held.has(deliveryKey(agent, ref))) return release(['request'])
    if (!isIdle) continue
    if (status === 'line') {
      // The register is ahead when the server died in between: this one was called, and does not know it yet
      const known = register.entries(desk.name).find(e => e.project === policy.project && e.thread === thread)
      const isCalled = known?.status === 'open' && known.called, isNext = known !== undefined && register.next(desk, now) === known
      if (isCalled || isNext) return release(['returned'], { again: true, entry: { ...entry, status: 'open', called: true, since: now } })
      continue
    }
    if (holdReason(state, policy, agent, post, now)) continue
    if (entry.retry) {
      if (entry.missed! < TRIES) return release(['not-there'], { again: true, entry: { ...entry, retry: undefined, since: now } })
      continue // it goes on promising what is not there: that is for people to see
    }
    // It read the request and said nothing that settles it: once more, then it is for people to see
    if (now - work.at > SETTLED_MS && !state.again.get(deliveryKey(agent, ref))?.reasons.includes('reminder')) return release(['reminder'], { again: true })
  }
}
