import type { Policy } from './policy.ts'
import { mayUse } from './policy.ts'
import type { Handover, Release } from './route.ts'
import { candidates, CONCERNED, holdReason, isOver, readiest, SETTLED_MS } from './route.ts'
import type { Agent, State, Task } from './state.ts'
import { deliveryKey, inboxOf, isOngoing, MAX_ATTEMPTS, openerOf, outcomeOf, threadKey } from './state.ts'

/** The agents that a task concerns and that did not have it yet, whether they are there or not. The most concerned first. */
export function heirsOf(state: State, policy: Policy, task: Task): Agent[] {
  const post = state.decisions.get(task.ref)!, scores = post.scores ?? {}
  const score = (a: Agent) => scores[a.name] ?? 0
  return candidates(state, policy, post)
    .filter(a => !a.waitsForOthers && score(a) >= CONCERNED && a.name !== task.holder && !task.had.some(h => h.agent === a.name))
    .sort((a, b) => score(b) - score(a))
}

/** Why the one that has a task will not go on with it. One that is only away comes back to what was given to it by name. */
function gaveUp(state: State, task: Task, isGone: (agent: string) => boolean): Handover['why'] | undefined {
  const agent = task.holder!, given = task.given ?? task.ref, delivery = state.decisions.get(given)!.deliveries.find(d => d.agent === agent)
  if (state.agents.get(agent)?.stopped) return 'left'
  if (delivery && ['failed', 'abandoned'].includes(outcomeOf(state, given, delivery))) return 'failed'
  const hasMail = inboxOf(state, agent).some(ref => { const { forum, conversation } = state.decisions.get(ref)!; return threadKey(forum, conversation) === task.thread })
  if (!task.named && hasMail && isGone(agent)) return 'left'
}

/**
 * A task that nobody has goes to one agent: the most concerned of those that are there. Never to two, so that no work is done
 * twice, and never back to one that had it.
 */
export function nextTask(state: State, policy: Policy, now: number, isThere: (agent: string) => boolean, isGone: (agent: string) => boolean): Handover | undefined {
  for (const task of state.tasks.values()) {
    if (!isOngoing(state, task) || state.unjudged.has(task.ref)) continue
    const why = task.holder && gaveUp(state, task, isGone)
    if (task.holder && !why) continue
    const post = state.decisions.get(task.ref)!, heirs = heirsOf(state, policy, task)
    if (why && heirs.length === 0 && (why === 'failed' || state.agents.get(task.holder!)?.stopped)) return { type: 'handover', at: now, ref: task.ref, from: task.holder, why } // whoever opened it hears of that
    const [first, ...others] = heirs.filter(a => isThere(a.name) && !holdReason(state, policy, a.name, post, now))
    if (!first) continue
    // As concerned as each other, such as those of one group: the one with the least to do
    const to = readiest(state, policy, now, isThere, [first, ...others.filter(a => post.scores![a.name] === post.scores![first.name])])!
    return { type: 'handover', at: now, ref: task.ref, from: task.holder, to: to.name, ...(why ? { why } : {}) }
  }
}

/** It has nothing in hand, and what it wrote last is known. */
function isIdle(state: State, agent: string, now: number): boolean {
  // What took it down for good stays in its hands for ever, and what went to another one is not in them any more
  if ([...(state.running.get(agent) ?? [])].some(ref => state.work.get(deliveryKey(agent, ref))!.attempts < MAX_ATTEMPTS)) return false
  const last = state.wakes.get(agent)?.findLast(w => state.delivered.get(agent)?.has(w.ref))
  const work = last && state.work.get(deliveryKey(agent, last.ref))
  return !last || (work !== undefined && (work.status !== 'running' || work.attempts >= MAX_ATTEMPTS) && now - work.at > SETTLED_MS)
}

/**
 * Calls an agent back about work it gave to others, or that it has itself: all the parts are over, nobody takes one of them,
 * or it has a task on which nothing moves any more.
 */
export function nextCallback(state: State, policy: Policy, now: number, isThere: (agent: string) => boolean): Release | undefined {
  const call = (agent: string, ref: string, reason: string): Release | undefined => {
    const post = state.decisions.get(ref)!, known = state.agents.get(agent)
    if (!known || known.stopped || !mayUse(policy, post.forum, known) || state.corrections.has(ref) || !isIdle(state, agent, now) || holdReason(state, policy, agent, post, now)) return
    return { type: 'release', at: now, ref, agent, reasons: [reason], again: true }
  }
  const all = [...state.tasks.values()]
  const groups = Map.groupBy(all, task => { const opener = openerOf(state, task); return opener && `${opener.agent}/${opener.on}` })
  for (const [key, parts] of groups) {
    if (!key) continue
    const { agent, on } = openerOf(state, parts[0]!)!, above = parts[0]!.parent && state.tasks.get(parts[0]!.parent)
    if (above && !isOngoing(state, above)) continue // it did not wait for them
    const lost = parts.find(t => t.status === 'open' && !t.orphaned && !state.unjudged.has(t.ref) && !state.corrections.has(t.ref) && heirsOf(state, policy, t).length === 0)
    const reason = lost ? 'nobody' : parts.every(t => !isOngoing(state, t)) && parts.some(t => !t.told) ? 'parts' : undefined
    const release = reason && call(agent, on, reason)
    if (release) return release
  }
  for (const task of all) {
    if (task.status !== 'held' || task.reminded || !isOngoing(state, task) || !isThere(task.holder!)) continue
    if (isOver(state, policy, state.threads.get(task.thread) ?? [], now, task)) {
      const release = call(task.holder!, task.ref, 'reminder')
      if (release) return release
    }
  }
}
