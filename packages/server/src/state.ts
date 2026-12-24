import { createHash } from 'node:crypto'
import { z } from 'zod'
import { isPerson } from './people.ts'
import type { Decision, Handover, HoldReason, LogEntry, Match, Release } from './route.ts'

/**
 * Everything the platform knows about a project, folded from its Kafka topics.
 * Nothing here is saved: a restart replays the topics and lands on the same state.
 */
export type State = {
  agents: Map<string, Agent>
  people: Map<string, Person>
  requests: Map<string, Request>
  messages: Map<string, Message>
  decisions: Map<string, Decision>
  /** The posts of each thread, oldest first, by forum/conversation. */
  threads: Map<string, string[]>
  /** What was written because of a post. */
  caused: Map<string, string[]>
  /** Threads that were opened, and not yet compared with what interests each agent. */
  unjudged: Set<string>
  /** Agents that come in once the others are done, by thread. */
  lasts: Map<string, Set<string>>
  /** Posts by the pointer that stands for them in other forums. */
  pointers: Map<string, string>
  seen: Set<string>
  /** The posts that woke an agent. */
  delivered: Map<string, Set<string>>
  /** Those, and what was in their thread before: an agent reads all of it. */
  heard: Map<string, Set<string>>
  wakes: Map<string, { at: number; ref: string }[]>
  held: Map<string, { ref: string; agent: string; held: HoldReason }>
  /** Every correction there was, oldest first, with what rests on what it marks. The two maps below follow from those that hold. */
  marks: Mark[]
  /** What a person marked as wrong, and the message in which they did. */
  corrections: Map<string, { ref: string; by: string; at: number }>
  /** What was written because of something marked as wrong, and the corrections that cover it. */
  resting: Map<string, Set<string>>
  sentAt: Map<string, number[]>
  work: Map<string, Work>
  running: Map<string, Set<string>>
}

type Mark = { ref: string; by: string; at: number; of: string; rests: string[] }

export type Agent = {
  name: string
  description: string
  owner?: string
  /** In one sentence. Each new thread is compared with it. */
  interest?: string
  /** Of the agents of a group that a thread concerns, one gets it. */
  group?: string
  /** Comes in once the others are done with a thread: to check it, or to put together what they found. */
  waitsForOthers?: boolean
  /** The only forums it can write in. Without it, all those it can read. */
  writes?: string[]
  registeredAt: number
  stopped?: { by: string; at: number; reason: string }
}
/** Keyed `person:dana`. */
export type Person = { name: string; since: number }
/** What an agent asked a person. When it asked several, the first answer counts. */
export type Request = { ref: string; from: string; people: string[]; options: string[]; at: number; answer?: { ref: string; by: string; choice: string; at: number } }
export type Message = { ref: string; forum: string; at: number; sender: string; conversation: string; title?: string; to: string[]; text: string; data: Record<string, unknown> }
/** mailbox: a person has to answer. told: a person is mentioned, nothing is expected from them. last: comes in once the others are done. */
export type Delivery = { agent: string; reasons: string[]; mode: 'wake' | 'mailbox' | 'told' | 'last' | 'held' | 'dropped'; held?: HoldReason | 'recipient-stopped' | 'not-a-member'; /** Taken over from another agent of its group. */ from?: string }
export type Work = { attempts: number; status: 'running' | 'done' | 'failed'; at: number; error?: string }
/** Written by agents, so checked like anything else they write. */
export const ReceiptSchema = z.object({
  ref: z.string().max(40),
  status: z.enum(['started', 'done', 'failed']),
  error: z.string().max(500).optional(),
})
export type Receipt = z.infer<typeof ReceiptSchema>

export type RegistryRecord = { key: string; value: ({ type: 'agent' } & Agent) | ({ type: 'person' } & Person) }

const HOUR = 3_600_000
/** A delivery that takes its agent down this many times is abandoned instead of crashing it again on every restart. */
export const MAX_ATTEMPTS = 3

export const emptyState = (): State => ({
  agents: new Map(), people: new Map(), requests: new Map(), messages: new Map(), decisions: new Map(), threads: new Map(), caused: new Map(), unjudged: new Set(), lasts: new Map(),
  pointers: new Map(), seen: new Set(), delivered: new Map(), heard: new Map(),
  wakes: new Map(), held: new Map(), marks: [], corrections: new Map(), resting: new Map(), sentAt: new Map(), work: new Map(), running: new Map(),
})

export const threadKey = (forum: string, conversation: string) => `${forum}/${conversation}`
/**
 * What a post writes to name one of another forum. A plain reference would tell every reader that this other forum exists,
 * and how much is said there. Only who can read the post knows its id, and can make its pointer. The SDKs do the same.
 */
export const pointerTo = (ref: string, id: string) => createHash('sha256').update(`${ref}/${id}`).digest('hex').slice(0, 32)
export const deliveryKey = (agent: string, ref: string) => `${agent}/${ref}`
const push = <K, V>(map: Map<K, V[]>, key: K, value: V) => void (map.get(key)?.push(value) ?? map.set(key, [value]))
const include = <K, V>(map: Map<K, Set<V>>, key: K, value: V) => void (map.get(key)?.add(value) ?? map.set(key, new Set([value])))

export function applyRegistry(state: State, { key, value }: RegistryRecord) {
  if (value.type === 'person') return void state.people.set(key, { name: value.name, since: value.since })
  const { type: _, ...agent } = value
  state.agents.set(agent.name, agent)
}

const addToMailbox = (state: State, { ref, sender, options = [], at }: Decision, person: string) => {
  const request = state.requests.get(ref)
  state.requests.set(ref, request ? { ...request, people: [...request.people, person] } : { ref, from: sender, people: [person], options, at })
}

/**
 * Which corrections hold. One that a person marked as wrong in turn does not, and what it marked stands again. Only a later
 * one can undo an earlier one, so the last always holds.
 */
function settle(state: State) {
  const undone = new Set<string>()
  const holding = state.marks.toReversed().filter(({ ref, of }) => !undone.has(ref) && undone.add(of)).reverse()
  state.corrections = new Map(holding.map(({ of, ref, by, at }) => [of, { ref, by, at }]))
  state.resting = new Map()
  for (const { ref, rests } of holding) for (const message of rests) include(state.resting, message, ref)
}

function applyDecision(state: State, decision: Decision) {
  const { ref, sender, forum, conversation, receivedAt = decision.at } = decision
  state.decisions.set(ref, decision)
  if (decision.id) state.pointers.set(pointerTo(ref, decision.id), ref)
  if (!decision.suppressed) push(state.threads, threadKey(forum, conversation), ref)
  if (decision.cause) push(state.caused, decision.cause.ref, ref)
  if (decision.judging) state.unjudged.add(ref)
  push(state.sentAt, sender, receivedAt)
  if (decision.answer) {
    const { request, choice } = decision.answer
    state.requests.set(request, { ...state.requests.get(request)!, answer: { ref, by: sender, choice, at: receivedAt } })
  }
  if (decision.correction) {
    state.marks.push({ ref, by: sender, at: receivedAt, of: decision.correction.of, rests: [...decision.correction.rests] })
    settle(state)
  }
  if (decision.missed) {
    const { correction, tell } = decision.missed
    state.marks.find(m => m.ref === correction)!.rests.push(ref)
    settle(state)
    for (const agent of tell) state.held.set(deliveryKey(agent, correction), { ref: correction, agent, held: 'correction' })
  }
  if (decision.id && decision.suppressed !== 'duplicate') state.seen.add(`${sender}/${decision.id}`)
  deliver(state, decision, decision.deliveries, decision.at)
}

/** Starts an agent on a post. It reads what was in the thread before, so that counts as heard as well. */
function wake(state: State, { ref, correction }: Decision, agent: string, at: number) {
  include(state.delivered, agent, ref)
  push(state.wakes, agent, { at, ref })
  // A correction comes alone: who is told can have heard of the matter in a private forum, and must not show up here as a reader
  if (!correction) for (const earlier of threadBefore(state, ref)) include(state.heard, agent, earlier)
  include(state.heard, agent, ref)
}

function deliver(state: State, decision: Decision, deliveries: Delivery[], at: number) {
  const { ref, forum, conversation } = decision
  for (const { agent, mode, held } of deliveries) {
    if (mode === 'wake') wake(state, decision, agent, at)
    if (mode === 'mailbox') addToMailbox(state, decision, agent)
    if (mode === 'last') include(state.lasts, threadKey(forum, conversation), agent)
    if (mode === 'held') state.held.set(deliveryKey(agent, ref), { ref, agent, held: held as HoldReason })
  }
}

/** What was said in a thread before this post. */
export function threadBefore(state: State, ref: string): string[] {
  const { forum, conversation } = state.decisions.get(ref)!
  const posts = state.threads.get(threadKey(forum, conversation)) ?? []
  const at = posts.lastIndexOf(ref)
  return at < 0 ? [] : posts.slice(0, at)
}

/** Who had a post before them: those it went to, and those that were woken later in its thread. */
export const audienceOf = (state: State, { ref, deliveries }: Decision): string[] => [...new Set([
  ...deliveries.filter(d => d.mode !== 'dropped' && d.mode !== 'last').map(d => d.agent),
  ...[...state.heard].filter(([, refs]) => refs.has(ref)).map(([agent]) => agent),
])]

function applyMatch(state: State, { ref, scores, deliveries, at }: Match) {
  const decision = { ...state.decisions.get(ref)!, scores }
  state.unjudged.delete(ref)
  state.decisions.set(ref, { ...decision, deliveries: [...decision.deliveries, ...deliveries] })
  deliver(state, decision, deliveries, at)
}

function applyRelease(state: State, { ref, agent, at, reasons }: Release) {
  state.held.delete(deliveryKey(agent, ref))
  const decision = state.decisions.get(ref)!
  if (isPerson(agent)) return addToMailbox(state, decision, agent)
  const known = decision.deliveries.find(d => d.agent === agent)
  // A correction reaches agents that heard of the matter after it was written, and who comes in last was not there for this post
  if (!known) state.decisions.set(ref, { ...decision, deliveries: [...decision.deliveries, { agent, reasons, mode: 'wake' }] })
  else if (known.mode === 'last') state.decisions.set(ref, { ...decision, deliveries: decision.deliveries.map(d => (d === known ? { ...d, mode: 'wake' } : d)) })
  wake(state, decision, agent, at)
}

function applyHandover(state: State, { ref, from, to, at }: Handover) {
  const decision = state.decisions.get(ref)!
  state.decisions.set(ref, { ...decision, deliveries: decision.deliveries.map(d => (d.agent === from ? { ...d, agent: to, from } : d)) })
  state.delivered.get(from)?.delete(ref)
  state.running.get(from)?.delete(ref)
  state.work.delete(deliveryKey(from, ref))
  wake(state, decision, to, at)
}

/** Folds one entry of the log of decisions. */
export function apply(state: State, entry: LogEntry) {
  if (entry.type === 'message') applyDecision(state, entry)
  else if (entry.type === 'match') applyMatch(state, entry)
  else if (entry.type === 'release') applyRelease(state, entry)
  else applyHandover(state, entry)
}

export function applyReceipt(state: State, agent: string, at: number, { ref, status, error }: Receipt) {
  // The agent comes from the stamped header, so nobody settles somebody else's work
  if (!state.delivered.get(agent)?.has(ref)) return
  const key = deliveryKey(agent, ref)
  const work = state.work.get(key)
  if (work && work.status !== 'running') return
  state.work.set(key, {
    attempts: (work?.attempts ?? 0) + (status === 'started' ? 1 : 0),
    status: status === 'started' ? 'running' : status,
    at, error,
  })
  if (status === 'started') include(state.running, agent, ref)
  else state.running.get(agent)?.delete(ref)
}

/** What waits for this person, oldest first. */
export const openRequests = (state: State, person: string): Request[] => [...state.requests.values()].filter(r => !r.answer && r.people.includes(person))

export const wakesInLastHour = (state: State, agent: string, now: number, counts = (_ref: string) => true) =>
  (state.wakes.get(agent) ?? []).filter(({ at, ref }) => at > now - HOUR && counts(ref)).length

export const wakesInConversation = (state: State, agent: string, forum: string, conversation: string) =>
  (state.wakes.get(agent) ?? []).filter(({ ref }) => { const d = state.decisions.get(ref)!; return d.forum === forum && d.conversation === conversation }).length

/** Forums are read side by side, so a post can be known before one that was written just earlier. */
const DISORDER_MS = 1000
/** Up to `now` and not beyond: after a restart, one forum is read to its end before the next, and what came later does not count. */
export const sentInLastMinute = (state: State, agent: string, now: number) =>
  (state.sentAt.get(agent) ?? []).filter(at => at > now - 60_000 && at <= now + DISORDER_MS).length

/** The delivery an agent is working on right now. */
export const openDelivery = (state: State, agent: string): string | undefined => state.running.get(agent)?.values().next().value

const isSettled = (work: Work | undefined) => work !== undefined && (work.status !== 'running' || work.attempts >= MAX_ATTEMPTS)

/** Marked as wrong before the agent started on it: it only gets the correction. */
const isWithdrawn = (state: State, agent: string, ref: string) => state.corrections.has(ref) && !state.work.has(deliveryKey(agent, ref))

/** An agent's inbox: what was delivered to it, minus what it has settled. Oldest first. */
export const inboxOf = (state: State, agent: string): string[] =>
  [...(state.delivered.get(agent) ?? [])].filter(ref => !isSettled(state.work.get(deliveryKey(agent, ref))) && !isWithdrawn(state, agent, ref))

/** What a person said when they marked a message as wrong. */
export const wrongOf = (state: State, ref: string) => {
  const correction = state.corrections.get(ref)
  return correction && { ...correction, reason: state.messages.get(correction.ref)?.text ?? '' }
}
/** The wrong message that this one was written because of. */
export const restsOn = (state: State, ref: string): string | undefined => {
  const [correction] = state.resting.get(ref) ?? []
  return correction && state.decisions.get(correction)!.correction!.of
}

export type Outcome = 'held' | 'dropped' | 'told' | 'last' | 'withdrawn' | 'asked' | 'answered' | 'waiting' | 'running' | 'done' | 'failed' | 'abandoned'

/** What became of one message for one recipient: the question an operator asks when an agent stays silent. */
export function outcomeOf(state: State, ref: string, { agent, mode }: Delivery): Outcome {
  const key = deliveryKey(agent, ref)
  if (mode === 'dropped' || mode === 'told' || mode === 'last') return mode
  if (state.held.has(key)) return state.corrections.has(ref) ? 'withdrawn' : 'held' // nobody is started on something known to be wrong
  if (mode === 'mailbox' || isPerson(agent)) return state.requests.get(ref)?.answer ? 'answered' : 'asked'
  const work = state.work.get(key)
  if (!work) return isWithdrawn(state, agent, ref) ? 'withdrawn' : 'waiting'
  return work.status === 'running' && work.attempts >= MAX_ATTEMPTS ? 'abandoned' : work.status
}
