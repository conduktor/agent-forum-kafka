import { isPerson } from './people.ts'
import type { Decision } from './route.ts'
import type { Delivery, State } from './state.ts'
import { deliveryKey, outcomeOf, restsOn } from './state.ts'

/**
 * person: a person has to decide. stuck: it ended on a problem. moving: an agent is on it. paused: the next agent is
 * offline. When nobody has anything left to do: answered if whoever asked was written back to, silent if not, noted if
 * it was a report that expects no answer, wrong if a person marked what started it as wrong.
 */
export type ThreadStatus = 'person' | 'stuck' | 'silent' | 'moving' | 'paused' | 'answered' | 'noted' | 'wrong'

/** One piece of work: what somebody asked, everything said about it, and where it stands. */
export type Thread = {
  id: string
  status: ThreadStatus
  /** Who has the next move, or where it got stuck. */
  on: string[]
  problem?: { ref: string; agent?: string; why: string }
  /** Who marked something in it as wrong. */
  markedBy?: string
  /** Something said elsewhere, marked as wrong, that part of this was written because of. */
  restsOn?: string
  /** Its messages, oldest first. The first one says what it is about, the last one where it got to. */
  refs: string[]
  agents: string[]
  people: string[]
  startedAt: number
  lastAt: number
  usd: number
}

/** Said twice, by a retry or a double click: the first one did the work. */
const REPEATS = new Set(['duplicate', 'already-answered', 'already-marked'])

const problemOf = (state: State, { ref, suppressed, unknown, deliveries }: Decision): Thread['problem'] => {
  if (suppressed && !REPEATS.has(suppressed)) return { ref, why: suppressed }
  if (deliveries.length === 0 && unknown.length > 0) return { ref, agent: unknown[0], why: 'unknown-recipient' }
  for (const delivery of deliveries) {
    const outcome = outcomeOf(state, ref, delivery)
    if (outcome === 'failed') return { ref, agent: delivery.agent, why: state.work.get(deliveryKey(delivery.agent, ref))?.error ?? 'failed' }
    if (outcome === 'abandoned') return { ref, agent: delivery.agent, why: 'abandoned' }
    if (delivery.held === 'correction') continue // told when it is let back in
    if (outcome === 'held' || outcome === 'dropped') return { ref, agent: delivery.agent, why: delivery.held! }
  }
}

/** Whether the one who started it got a word back: what an ended request is worth, without judging its content. */
function ending(state: State, [first, ...later]: Decision[]): ThreadStatus {
  if (state.corrections.has(first!.ref)) return 'wrong'
  const isWordBack = (d: Decision) => !d.correction && !state.corrections.has(d.ref) && d.deliveries.some(x => x.agent === first!.sender)
  return later.some(isWordBack) ? 'answered' : first!.event ? 'noted' : 'silent'
}

/** Latest first. */
export function threadsOf(state: State, isRunning: (agent: string) => boolean): Thread[] {
  const answered = new Set([...state.decisions.values()].map(d => d.cause?.ref))
  return [...Map.groupBy(state.decisions.values(), d => d.conversation)].map(([id, decisions]): Thread => {
    const open = (outcome: string): Delivery[] => decisions.flatMap(d => d.deliveries.filter(delivery => outcomeOf(state, d.ref, delivery) === outcome))
    const names = (deliveries: Delivery[]) => [...new Set(deliveries.map(d => d.agent))]
    const asked = names(open('asked'))
    const next = names([...open('running'), ...open('waiting')])
    const working = next.filter(isRunning)
    // A problem that somebody went on from is part of the story. One that nothing came after is where it got stuck.
    const problem = decisions.filter(d => !answered.has(d.ref)).map(d => problemOf(state, d)).find(p => p)
    const [status, on]: [ThreadStatus, string[]] =
      asked.length > 0 ? ['person', asked]
      : working.length > 0 ? ['moving', working]
      : problem ? ['stuck', problem.agent ? [problem.agent] : []]
      : next.length > 0 ? ['paused', next]
      : [ending(state, decisions), []]
    const everyone = [...new Set(decisions.flatMap(d => [d.sender, ...d.deliveries.map(x => x.agent)]))]
    const at = decisions.map(d => state.messages.get(d.ref)?.at ?? d.at)
    const refs = new Set(decisions.map(d => d.ref))
    return {
      id, status, on, problem: status === 'stuck' ? problem : undefined,
      markedBy: decisions.map(d => state.corrections.get(d.ref)?.by).find(by => by),
      restsOn: decisions.map(d => restsOn(state, d.ref)).find(ref => ref && !refs.has(ref)),
      refs: decisions.map(d => d.ref),
      agents: everyone.filter(e => !isPerson(e)), people: everyone.filter(isPerson),
      startedAt: Math.min(...at), lastAt: Math.max(...at),
      usd: decisions.reduce((sum, d) => sum + d.deliveries.reduce((n, x) => n + (state.work.get(deliveryKey(x.agent, d.ref))?.usd ?? 0), 0), 0),
    }
  }).sort((a, b) => b.lastAt - a.lastAt)
}
