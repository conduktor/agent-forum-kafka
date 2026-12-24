import { z } from 'zod'
import { isPerson } from './people.ts'
import type { Decision, HoldReason, Release } from './route.ts'

/**
 * Everything the platform knows about a project, folded from its Kafka topics.
 * Nothing here is saved: a restart replays the topics and lands on the same state.
 */
export type State = {
  agents: Map<string, Agent>
  people: Map<string, Person>
  requests: Map<string, Request>
  subscriptions: Map<string, Subscription>
  messages: Map<string, Message>
  decisions: Map<string, Decision>
  seen: Set<string>
  delivered: Map<string, Set<string>>
  wakes: Map<string, { at: number; conversation: string }[]>
  held: Map<string, { ref: string; agent: string; held: HoldReason }>
  /** What a person marked as wrong, and the message in which they did. */
  corrections: Map<string, { ref: string; by: string; at: number }>
  /** What was written because of something marked as wrong, and the correction that covers it. */
  resting: Map<string, string>
  sentAt: Map<string, number[]>
  work: Map<string, Work>
  running: Map<string, Set<string>>
  spendByDay: Map<string, number>
}

export type Agent = {
  name: string
  capabilities: string[]
  description: string
  owner?: string
  registeredAt: number
  stopped?: { by: string; at: number; reason: string }
}
/** Keyed `person:dana`. */
export type Person = { name: string; since: number }
/** What an agent asked a person. When it asked several, the first answer counts. */
export type Request = { ref: string; from: string; people: string[]; options: string[]; at: number; answer?: { ref: string; by: string; choice: string; at: number } }
export type Subscription = { id: string; agent: string; event: string; filter?: string; delivery: 'wake' | 'inbox' }
export type Message = { ref: string; at: number; sender: string; conversation: string; event?: string; to: string[]; text: string; data: Record<string, unknown> }
export type Delivery = { agent: string; reasons: string[]; mode: 'wake' | 'inbox' | 'mailbox' | 'held' | 'dropped'; held?: HoldReason | 'recipient-stopped' }
export type Work = { attempts: number; status: 'running' | 'done' | 'failed'; at: number; usd: number; error?: string }
/** Written by agents, so checked like anything else they write. */
export const ReceiptSchema = z.object({
  ref: z.string().max(40),
  status: z.enum(['started', 'done', 'failed']),
  usd: z.number().nonnegative().max(1000).optional(),
  error: z.string().max(500).optional(),
})
export type Receipt = z.infer<typeof ReceiptSchema>

export type RegistryRecord = { key: string; value: ({ type: 'agent' } & Agent) | ({ type: 'subscription' } & Subscription) | ({ type: 'person' } & Person) | null }

const HOUR = 3_600_000
/** A delivery that takes its agent down this many times is abandoned instead of crashing it again on every restart. */
export const MAX_ATTEMPTS = 3

export const emptyState = (): State => ({
  agents: new Map(), people: new Map(), requests: new Map(), subscriptions: new Map(), messages: new Map(), decisions: new Map(), seen: new Set(), delivered: new Map(),
  wakes: new Map(), held: new Map(), corrections: new Map(), resting: new Map(), sentAt: new Map(), work: new Map(), running: new Map(), spendByDay: new Map(),
})

export const deliveryKey = (agent: string, ref: string) => `${agent}/${ref}`
const day = (at: number) => new Date(at).toISOString().slice(0, 10)
const push = <K, V>(map: Map<K, V[]>, key: K, value: V) => void (map.get(key)?.push(value) ?? map.set(key, [value]))
const include = <K, V>(map: Map<K, Set<V>>, key: K, value: V) => void (map.get(key)?.add(value) ?? map.set(key, new Set([value])))

export function applyRegistry(state: State, { key, value }: RegistryRecord) {
  if (value === null) {
    state.subscriptions.delete(key)
  } else if (value.type === 'agent') {
    const { type: _, ...agent } = value
    state.agents.set(agent.name, agent)
  } else if (value.type === 'person') {
    state.people.set(key, { name: value.name, since: value.since })
  } else {
    const { type: _, ...subscription } = value
    state.subscriptions.set(key, subscription)
  }
}

const addToMailbox = (state: State, { ref, sender, options = [], at }: Decision, person: string) => {
  const request = state.requests.get(ref)
  state.requests.set(ref, request ? { ...request, people: [...request.people, person] } : { ref, from: sender, people: [person], options, at })
}

function applyCorrection(state: State, { ref, sender, correction }: Decision, at: number) {
  const { of, rests } = correction!
  // A correction that was itself wrong: what it marked stands again
  const undone = state.decisions.get(of)!.correction
  if (undone) {
    state.corrections.delete(undone.of)
    for (const [message, by] of state.resting) if (by === of) state.resting.delete(message)
  }
  state.corrections.set(of, { ref, by: sender, at })
  for (const message of rests) state.resting.set(message, ref)
  // Nobody is started any more on something known to be wrong
  for (const [key, held] of state.held) if (held.ref === of) state.held.delete(key)
}

export function applyDecision(state: State, decision: Decision, receivedAt = decision.at) {
  const { ref, sender, conversation } = decision
  state.decisions.set(ref, decision)
  push(state.sentAt, sender, receivedAt)
  if (decision.answer) {
    const { request, choice } = decision.answer
    state.requests.set(request, { ...state.requests.get(request)!, answer: { ref, by: sender, choice, at: receivedAt } })
  }
  if (decision.correction) applyCorrection(state, decision, receivedAt)
  if (decision.missed) {
    state.resting.set(ref, decision.missed)
    // Whoever hears this has to hear the correction too
    for (const { agent, mode } of decision.deliveries)
      if (mode !== 'dropped' && !isPerson(agent) && !state.delivered.get(agent)?.has(decision.missed)) state.held.set(deliveryKey(agent, decision.missed), { ref: decision.missed, agent, held: 'correction' })
  }
  if (decision.id && decision.suppressed !== 'duplicate') state.seen.add(`${sender}/${decision.id}`)
  for (const { agent, mode, held } of decision.deliveries) {
    if (mode === 'wake' || mode === 'inbox') include(state.delivered, agent, ref)
    if (mode === 'wake') push(state.wakes, agent, { at: decision.at, conversation })
    if (mode === 'mailbox') addToMailbox(state, decision, agent)
    if (mode === 'held') state.held.set(deliveryKey(agent, ref), { ref, agent, held: held as HoldReason })
  }
}

export function applyRelease(state: State, { ref, agent, at }: Release) {
  state.held.delete(deliveryKey(agent, ref))
  const decision = state.decisions.get(ref)!
  if (isPerson(agent)) return addToMailbox(state, decision, agent)
  // A correction reaches agents that heard of the matter after it was written
  if (!decision.deliveries.some(d => d.agent === agent)) state.decisions.set(ref, { ...decision, deliveries: [...decision.deliveries, { agent, reasons: ['correction'], mode: 'wake' }] })
  include(state.delivered, agent, ref)
  push(state.wakes, agent, { at, conversation: decision.conversation })
}

export function applyReceipt(state: State, agent: string, at: number, { ref, status, usd = 0, error }: Receipt) {
  // The agent comes from the stamped header, so nobody settles somebody else's work
  if (!state.delivered.get(agent)?.has(ref)) return
  const key = deliveryKey(agent, ref)
  const work = state.work.get(key)
  if (work && work.status !== 'running') return
  state.work.set(key, {
    attempts: (work?.attempts ?? 0) + (status === 'started' ? 1 : 0),
    status: status === 'started' ? 'running' : status,
    at, usd, error,
  })
  if (status === 'started') include(state.running, agent, ref)
  else state.running.get(agent)?.delete(ref)
  if (usd > 0) state.spendByDay.set(day(at), (state.spendByDay.get(day(at)) ?? 0) + usd)
}

/** What waits for this person, oldest first. */
export const openRequests = (state: State, person: string): Request[] => [...state.requests.values()].filter(r => !r.answer && r.people.includes(person))

export const wakesInLastHour = (state: State, agent: string, now: number) =>
  (state.wakes.get(agent) ?? []).filter(({ at }) => at > now - HOUR).length

export const wakesInConversation = (state: State, agent: string, conversation: string) =>
  (state.wakes.get(agent) ?? []).filter(wake => wake.conversation === conversation).length

export const sentInLastMinute = (state: State, agent: string, now: number) =>
  (state.sentAt.get(agent) ?? []).filter(at => at > now - 60_000).length

export const spentToday = (state: State, now: number) => state.spendByDay.get(day(now)) ?? 0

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
export const restsOn = (state: State, ref: string): string | undefined => state.decisions.get(state.resting.get(ref) ?? '')?.correction?.of

export type Outcome = 'held' | 'dropped' | 'withdrawn' | 'asked' | 'answered' | 'waiting' | 'running' | 'done' | 'failed' | 'abandoned'

/** What became of one message for one recipient: the question an operator asks when an agent stays silent. */
export function outcomeOf(state: State, ref: string, { agent, mode }: Delivery): Outcome {
  const key = deliveryKey(agent, ref)
  if (mode === 'dropped') return 'dropped'
  if (state.held.has(key)) return 'held'
  if (mode === 'mailbox' || isPerson(agent)) return state.requests.get(ref)?.answer ? 'answered' : 'asked'
  const work = state.work.get(key)
  if (!work) return isWithdrawn(state, agent, ref) ? 'withdrawn' : 'waiting'
  return work.status === 'running' && work.attempts >= MAX_ATTEMPTS ? 'abandoned' : work.status
}
