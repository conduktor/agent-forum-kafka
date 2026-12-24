import { isPerson, personOf } from './people.ts'
import type { Decision } from './route.ts'
import type { Delivery, State } from './state.ts'
import { deliveryKey, outcomeOf, restsOn, threadKey } from './state.ts'
import type { View } from './trace.ts'
import { decisionsIn } from './trace.ts'

/**
 * matching: the decision model is looking for who it concerns. nobody: it called nobody, and concerns no agent. person: a
 * person has to decide. stuck: it ended on a problem. moving: an agent is on it. paused: the next agent is
 * offline. away: it went on in another thread, which is not over. reply: it ends on a question to a person. When nobody
 * has anything left to do: closed if a person said so, answered if whoever asked was written back to, silent if not, or if it ends on a question that
 * nobody came back on, noted if it was a report that expects no answer, wrong if a person marked what started it as wrong.
 */
export type ThreadStatus = 'matching' | 'nobody' | 'person' | 'stuck' | 'silent' | 'moving' | 'paused' | 'away' | 'reply' | 'closed' | 'answered' | 'noted' | 'wrong'

/** One piece of work: what somebody asked, everything said about it, and where it stands. */
export type Thread = {
  id: string
  forum: string
  status: ThreadStatus
  /** Who has the next move, or where it got stuck. */
  on: string[]
  problem?: { ref: string; agent?: string; why: string }
  /** A post of the other thread that this one waits for, or in which it ended without a word here. */
  away?: string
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
}

/** Said twice, by a retry or a double click: the first one did the work. */
const REPEATS = new Set(['duplicate', 'already-answered', 'already-marked'])

const problemOf = (state: State, { ref, suppressed, unknown, deliveries }: Decision): Thread['problem'] => {
  if (suppressed && !REPEATS.has(suppressed)) return { ref, why: suppressed }
  if (deliveries.length === 0 && unknown.length > 0) return { ref, agent: unknown[0], why: 'unknown-recipient' }
  for (const delivery of deliveries) {
    const outcome = outcomeOf(state, ref, delivery)
    if (['waiting', 'running'].includes(outcome) && state.agents.get(delivery.agent)?.stopped) return { ref, agent: delivery.agent, why: 'stopped-meanwhile' }
    if (outcome === 'failed') return { ref, agent: delivery.agent, why: state.work.get(deliveryKey(delivery.agent, ref))?.error ?? 'failed' }
    if (outcome === 'abandoned') return { ref, agent: delivery.agent, why: 'abandoned' }
    if (delivery.held === 'correction') continue // told when it is let back in
    if (outcome === 'held' || outcome === 'dropped') return { ref, agent: delivery.agent, why: delivery.held! }
  }
}

const asks = (text: string) => /\?["”’)\]]*(\s|$)/.test(text)

/** Who had it when it was written, without those that come in last. */
const received = ({ deliveries }: Decision) => deliveries.filter(d => d.mode !== 'last')

/**
 * The last post waits for a word, everyone has read it, and nobody came back on it. From an agent it is a question, since
 * agents also tell people how things ended. From a person to another it is whatever they wrote, unless it answers them.
 */
function dangling(state: State, decisions: Decision[], caused: Map<string | undefined, Decision[]>): [ThreadStatus, string[]] | undefined {
  const last = decisions.findLast(d => !d.suppressed)
  if (!last || last.correction || last.answer || last.options || received(last).length === 0 || caused.has(last.ref)) return
  const asked = asks(state.messages.get(last.ref)?.text ?? ''), answered = last.cause && state.decisions.get(last.cause.ref)?.sender
  const people = last.deliveries.filter(d => d.mode === 'told' && (asked || (isPerson(last.sender) && d.agent !== answered))).map(d => d.agent)
  return people.length > 0 ? ['reply', people] : asked ? ['silent', [last.sender]] : undefined
}

/**
 * Whether the one who started it got a word back: what an ended request is worth, without judging its content.
 * `elsewhere`: what was written in other threads because of it.
 */
function ending(state: State, [first, ...later]: Decision[], elsewhere: Decision[]): ThreadStatus {
  if (state.corrections.has(first!.ref)) return 'wrong'
  const asker = first!.sender
  // To a person, a post in their thread is a word back even when it names nobody
  const isWordBack = (d: Decision) => !d.correction && !state.corrections.has(d.ref) && d.sender !== asker
    && (d.deliveries.some(x => x.agent === asker) || (isPerson(asker) && d.deliveries.length + d.unknown.length === 0))
  const told = elsewhere.some(d => !d.correction && d.sender !== asker && d.deliveries.some(x => x.agent === asker))
  if (told || later.some(isWordBack)) return 'answered'
  const callsNoAgent = first!.unknown.length === 0 && first!.deliveries.every(d => d.mode === 'told' || d.reasons.includes('interest'))
  if (callsNoAgent && !isPerson(asker) && !asks(state.messages.get(first!.ref)?.text ?? '')) return 'noted'
  return [first!, ...later].every(d => received(d).length === 0) ? 'nobody' : 'silent'
}

/** Latest first. `view`: what whoever looks may know. The rest does not show in the status either. */
export function threadsOf(state: State, isRunning: (agent: string) => boolean, view?: View): Thread[] {
  const visible = decisionsIn(state, view)
  const caused = Map.groupBy(visible.filter(d => !d.suppressed), d => d.cause?.ref)
  const open = (decisions: Decision[], ...outcomes: string[]) =>
    [...new Set(decisions.flatMap(d => d.deliveries.filter(delivery => outcomes.includes(outcomeOf(state, d.ref, delivery))).map(delivery => delivery.agent)))]
  const follow = (ref: string): Decision[] => (caused.get(ref) ?? []).flatMap(d => [d, ...follow(d.ref)])
  return [...Map.groupBy(visible, d => threadKey(d.forum, d.conversation)).values()].map((decisions): Thread => {
    const { conversation: id, forum } = decisions[0]!
    const asked = open(decisions, 'asked')
    const next = open(decisions, 'running', 'waiting').filter(agent => !state.agents.get(agent)?.stopped)
    const working = next.filter(isRunning)
    const beyond = [...new Set(decisions.flatMap(d => follow(d.ref)))].filter(d => threadKey(d.forum, d.conversation) !== threadKey(forum, id))
    const holdingUp = beyond.findLast(d => open([d], 'asked', 'running', 'waiting').length > 0)
    // A problem that somebody went on from, or that a person wrote after, is part of the story. The others are where it got stuck.
    const spoke = decisions.findLastIndex(d => isPerson(d.sender) && !d.suppressed)
    const problem = decisions.filter((d, i) => !caused.has(d.ref) && i >= spoke).map(d => problemOf(state, d)).find(p => p)
    const last = decisions.findLast(d => !d.suppressed)
    const [status, on]: [ThreadStatus, string[]] =
      asked.length > 0 ? ['person', asked]
      : working.length > 0 ? ['moving', working]
      : state.unjudged.has(decisions[0]!.ref) ? ['matching', []]
      : last?.done ? ['closed', [last.sender]]
      : problem ? ['stuck', problem.agent ? [problem.agent] : []]
      : next.length > 0 ? ['paused', next]
      : holdingUp ? ['away', open([holdingUp], 'asked', 'running', 'waiting')]
      : dangling(state, decisions, caused)
      ?? [ending(state, decisions, decisions.flatMap(d => caused.get(d.ref) ?? []).filter(d => threadKey(d.forum, d.conversation) !== threadKey(forum, id))), []]
    const everyone = [...new Set(decisions.flatMap(d => [d.sender, ...d.deliveries.map(x => x.agent)]))]
    const at = decisions.map(d => state.messages.get(d.ref)?.at ?? d.at)
    const refs = new Set(decisions.map(d => d.ref))
    const asker = decisions[0]!.sender
    /** Nobody takes it: it is back with the person it is for. */
    const back = isPerson(asker) ? asker : personOf(state.agents.get(asker)?.owner ?? '')
    return {
      id, forum, status, on: status === 'nobody' ? [back] : on, problem: status === 'stuck' ? problem : undefined, away: status === 'away' ? holdingUp?.ref : status === 'silent' ? beyond.at(-1)?.ref : undefined,
      markedBy: decisions.map(d => state.corrections.get(d.ref)?.by).find(by => by),
      restsOn: decisions.map(d => restsOn(state, d.ref)).find(ref => ref && !refs.has(ref)),
      refs: decisions.map(d => d.ref),
      agents: everyone.filter(e => !isPerson(e)), people: everyone.filter(isPerson),
      startedAt: Math.min(...at), lastAt: Math.max(...at),
    }
  }).sort((a, b) => b.lastAt - a.lastAt)
}
