import { isPerson, personOf } from './people.ts'
import type { Policy } from './policy.ts'
import type { Entry } from './register.ts'
import type { Decision } from './route.ts'
import type { Delivery, State, Task } from './state.ts'
import { deliveryKey, isOngoing, openerOf, outcomeOf, restsOn, threadKey, wakesInConversation } from './state.ts'
import { TRIES } from './register.ts'
import { originOf } from './role.ts'
import { roleOf } from './policy.ts'
import { heirsOf } from './tasks.ts'
import type { View } from './trace.ts'
import { decisionsIn } from './trace.ts'

/**
 * matching: the decision model is looking for who it concerns. nobody: it called nobody, and concerns no agent. person: a
 * person has to decide. stuck: it ended on a problem. moving: an agent is on it. paused: the next agent is
 * offline. away: it went on in another thread, which is not over. reply: it ends on a question to a person. When nobody
 * has anything left to do: closed if a person said so, answered if whoever asked was written back to, silent if not, or if it ends on a question that
 * nobody came back on, noted if it was a report that expects no answer, wrong if a person marked what started it as wrong.
 * A task is done when whoever has it says so, and not before. A request to a role waits in line, is given, refused, or
 * was given and came back.
 */
export type ThreadStatus = 'matching' | 'nobody' | 'person' | 'stuck' | 'silent' | 'moving' | 'paused' | 'away' | 'reply' | 'closed' | 'answered' | 'noted' | 'wrong' | 'done' | 'line' | 'given' | 'refused' | 'returned' | 'withdrawn'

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
  /** Work that one agent at a time has: who has it, who had it before, what it is a part of and what it was split into, by the post that opens each. */
  task?: Pick<Task, 'ref' | 'by' | 'status' | 'holder' | 'named' | 'had' | 'result'> & { parent?: string; parts: { ref: string; status: Task['status'] | 'wrong'; holder?: string }[] }
  /** A request to a role, and the post of another thread that it came from. */
  entry?: Entry
  origin?: string
  /** Its messages, oldest first. The first one says what it is about, the last one where it got to. */
  refs: string[]
  agents: string[]
  people: string[]
  startedAt: number
  lastAt: number
}

/** Said twice, by a retry or a double click: the first one did the work. */
const REPEATS = new Set(['duplicate', 'already-answered', 'already-marked'])
/** It changed nothing: the task or the request of the thread goes on without it. The post says why. */
const HARMLESS = new Set(['not-there', 'parts-open', 'not-the-holder', 'not-for-you', 'nothing-to-settle', 'already-used'])

const problemOf = (state: State, { ref, suppressed, unknown, deliveries }: Decision): Thread['problem'] => {
  if (suppressed && HARMLESS.has(suppressed)) return
  if (suppressed && !REPEATS.has(suppressed)) return { ref, why: suppressed }
  if (deliveries.length === 0 && unknown.length > 0) return { ref, agent: unknown[0], why: 'unknown-recipient' }
  for (const delivery of deliveries) {
    const outcome = outcomeOf(state, ref, delivery)
    if (['waiting', 'running'].includes(outcome) && state.agents.get(delivery.agent)?.stopped) return { ref, agent: delivery.agent, why: 'stopped-meanwhile' }
    if (outcome === 'failed') return { ref, agent: delivery.agent, why: state.work.get(deliveryKey(delivery.agent, ref))?.error ?? 'failed' }
    if (outcome === 'abandoned') return { ref, agent: delivery.agent, why: 'abandoned' }
    if (delivery.held === 'correction') continue // told when it is let back in
    if (outcome === 'dropped' && state.agents.get(delivery.agent)?.guest) continue // it only answers for its role, and the post says so. The thread goes on without it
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

const placeOf = (state: State, ref: string): [string, string] => { const { forum, conversation } = state.decisions.get(ref)!; return [forum, conversation] }

/** A task or a request is over when somebody says so, whatever else was written in its thread. */
function settledBy(state: State, policy: Policy, thread: string, parts: Task[], isRunning: (agent: string) => boolean): [ThreadStatus, string[], Thread['problem']?] | undefined {
  const task = state.tasks.get(thread), entry = state.entries.get(thread)
  const forgot = (agent: string, ref: string): [ThreadStatus, string[], Thread['problem']?] => ['stuck', [agent], { ref, agent, why: 'left-hanging' }]
  if (task && state.corrections.has(task.ref)) return
  if (task?.status === 'done') return ['done', [task.holder!]]
  if (task?.status === 'closed') return ['closed', [state.decisions.get(task.result!)!.sender]]
  if (task?.status === 'open') {
    const heirs = state.unjudged.has(task.ref) ? [] : heirsOf(state, policy, task).map(a => a.name)
    if (heirs.length > 0) return ['paused', heirs.slice(0, 1)]
    // The agent that gave it is told, and finds another way or asks a person. When it does neither, people have to
    const opener = openerOf(state, task), again = opener && state.again.get(deliveryKey(opener.agent, opener.on)), work = opener && state.work.get(deliveryKey(opener.agent, opener.on))
    const isLeft = again?.reasons.includes('nobody') && work && work.status !== 'running' && ![...state.requests.values()].some(r => r.from === opener!.agent && !r.answer)
    return ['nobody', opener && !state.agents.get(opener.agent)?.stopped && !isLeft ? [opener.agent] : []]
  }
  if (task?.status === 'held') {
    const open = parts.filter(t => isOngoing(state, t))
    if (open.length > 0) return ['away', [...new Set(open.flatMap(t => t.holder ?? []))]]
    const holder = task.holder!
    if (wakesInConversation(state, holder, ...placeOf(state, task.ref)) >= policy.wakeups.perThread) return ['stuck', [holder], { ref: task.ref, agent: holder, why: 'thread-cap' }]
    if (!isRunning(holder)) return ['paused', [holder]]
    return task.reminded ? forgot(holder, task.ref) : ['moving', [holder]]
  }
  if (entry?.status === 'open') {
    const agent = policy.forums.find(f => f.counter?.role === entry.stands)?.counter?.agent ?? entry.stands
    // What nobody can give, no other one can give either
    if (entry.retry && entry.missed! >= TRIES) return ['stuck', [agent], { ref: entry.turn, agent, why: 'empty-promises' }]
    return state.delivered.get(agent)?.has(entry.turn) && isRunning(agent) ? ['moving', [agent]] : ['paused', [agent]]
  }
  if (entry?.status === 'held') return ['given', [entry.by!]]
  if (entry && entry.status !== 'asked') return [entry.status, []]
}

/** Latest first. `view`: what whoever looks may know. The rest does not show in the status either. */
export function threadsOf(state: State, policy: Policy, isRunning: (agent: string) => boolean, view?: View): Thread[] {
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
    const thread = threadKey(forum, id), task = state.tasks.get(thread), entry = state.entries.get(thread)
    const seen = (ref: string | undefined) => ref !== undefined && (!view || view.sees(state.decisions.get(ref)!.forum))
    const parts = [...state.tasks.values()].filter(t => t.parent === thread && seen(t.ref))
    const settled = settledBy(state, policy, thread, parts, isRunning), isPending = settled?.[0] === 'moving' || settled?.[0] === 'stuck'
    const [status, on, forgotten]: [ThreadStatus, string[], Thread['problem']?] =
      asked.length > 0 ? ['person', asked]
      : working.length > 0 ? ['moving', working]
      : state.unjudged.has(decisions[0]!.ref) && !task?.holder ? ['matching', []]
      : last?.done && isPerson(last.sender) ? ['closed', [last.sender]]
      : settled?.[0] === 'away' && holdingUp && open([holdingUp], 'asked').length > 0 ? ['away', open([holdingUp], 'asked')] // the parts wait for a person
      : settled && !isPending ? settled
      : problem ? ['stuck', problem.agent ? [problem.agent] : []]
      : next.length > 0 ? ['paused', next]
      : holdingUp ? ['away', open([holdingUp], 'asked', 'running', 'waiting')]
      : settled ?? dangling(state, decisions, caused)
      ?? [ending(state, decisions, decisions.flatMap(d => caused.get(d.ref) ?? []).filter(d => threadKey(d.forum, d.conversation) !== threadKey(forum, id))), []]
    // Told to a role, and nothing asked: that it was read is all there is to it
    const isTold = roleOf(forum) !== undefined && !entry && ['silent', 'nobody'].includes(status)
    const everyone = [...new Set(decisions.flatMap(d => [d.sender, ...d.deliveries.map(x => x.agent)]))]
    const at = decisions.map(d => state.messages.get(d.ref)?.at ?? d.at)
    const refs = new Set(decisions.map(d => d.ref))
    const asker = decisions[0]!.sender
    /** Nobody takes it: it is back with the person it is for. */
    const back = isPerson(asker) ? asker : personOf(state.agents.get(asker)?.owner ?? '')
    return {
      id, forum, status: isTold ? 'noted' : status, on: status === 'nobody' && on.length === 0 ? [back] : on, problem: status === 'stuck' ? (forgotten ?? problem) : undefined, away: status === 'away' ? holdingUp?.ref : status === 'silent' ? beyond.at(-1)?.ref : undefined,
      markedBy: decisions.map(d => state.corrections.get(d.ref)?.by).find(by => by),
      restsOn: decisions.map(d => restsOn(state, d.ref)).find(ref => ref && !refs.has(ref)),
      task: task && {
        ref: task.ref, by: task.by, status: task.status, holder: task.holder, named: task.named, had: task.had, result: seen(task.result) ? task.result : undefined,
        parent: (ref => (seen(ref) ? ref : undefined))(task.parent && state.tasks.get(task.parent)!.ref),
        parts: parts.map(t => ({ ref: t.ref, status: state.corrections.has(t.ref) ? 'wrong' : t.status, holder: t.holder })),
      },
      entry, origin: (ref => (seen(ref) ? ref : undefined))(entry && originOf(state, policy, entry.ref)),
      refs: decisions.map(d => d.ref),
      agents: everyone.filter(e => !isPerson(e)), people: everyone.filter(isPerson),
      startedAt: Math.min(...at), lastAt: Math.max(...at),
    }
  }).sort((a, b) => b.lastAt - a.lastAt)
}
