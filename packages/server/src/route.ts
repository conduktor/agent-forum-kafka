import { Environment } from '@marcbachmann/cel-js'
import { z } from 'zod'
import { isPerson, nameOf, personOf } from './people.ts'
import type { Policy } from './policy.ts'
import type { Agent, Delivery, State, Subscription } from './state.ts'
import { deliveryKey, openDelivery, openRequests, sentInLastMinute, spentToday, wakesInConversation, wakesInLastHour } from './state.ts'
import { relianceOn } from './trace.ts'

/** What an agent may write. The sender is not in it: it comes from the header the Gateway stamps. */
export const BodySchema = z.object({
  id: z.string().min(1).max(100),
  to: z.array(z.string().max(100)).max(1000).default([]),
  event: z.string().min(1).max(200).optional(),
  text: z.string().max(100_000).default(''),
  data: z.record(z.string(), z.unknown()).default({}),
  causedBy: z.string().max(40).optional(),
  /** For a message to a person: what they can answer. */
  options: z.array(z.string().min(1).max(40)).min(2).max(5).default(['approve', 'reject']),
  /** From a person only: the request they answer, and their choice. */
  answers: z.string().max(40).optional(),
  choice: z.string().max(40).optional(),
  /** From a person only: the message they mark as wrong, and others that rest on it without a recorded link. `text` is what is true. */
  corrects: z.string().max(40).optional(),
  also: z.array(z.string().max(40)).max(200).default([]),
})
export type Body = z.infer<typeof BodySchema>

export type Incoming = { ref: string; at: number; sender: string; conversation: string; value: unknown }

export type SuppressReason = 'malformed' | 'duplicate' | 'unknown-sender' | 'sender-stopped' | 'rate-limit' | 'delegation-depth' | 'too-many-recipients' | 'no-such-request' | 'already-answered' | 'no-such-message' | 'already-marked'
/** correction: told as soon as possible, which for a stopped agent is when it is let back in. */
export type HoldReason = 'wake-budget' | 'daily-budget' | 'conversation-cap' | 'mailbox-full' | 'correction'

export type Decision = {
  type: 'message'
  ref: string
  at: number
  sender: string
  conversation: string
  id?: string
  event?: string
  suppressed?: SuppressReason
  cause?: { ref: string; source: 'declared' | 'inferred' }
  /** First message of the causal chain, and the human its author acts for. */
  root: string
  initiator?: string
  depth: number
  deliveries: Delivery[]
  unknown: string[]
  /** A request to a person, or their answer to one. */
  options?: string[]
  answer?: { request: string; choice: string }
  /** From a person: the message they mark as wrong, and those written because of it. */
  correction?: { of: string; rests: string[] }
  /** The author goes on from something wrong, and has not read this correction yet. */
  missed?: string
}

export type Release = { type: 'release'; at: number; ref: string; agent: string }

const cel = new Environment({ unlistedVariablesAreDyn: true })

/** Throws on an invalid expression, so a bad filter is refused when the agent subscribes. */
export const compileFilter = (expression: string) => cel.parse(expression)

const matches = (subscription: Subscription, sender: string, body: Body): boolean => {
  if (body.event === undefined || (subscription.event !== '*' && subscription.event !== body.event)) return false
  if (!subscription.filter) return true
  try {
    return compileFilter(subscription.filter)({ ...body.data, data: body.data, event: body.event, from: sender }) === true
  } catch {
    return false // the filter names a field this event does not have
  }
}

type Match = { reasons: string[]; wake: boolean }

const matchRecipients = (state: State, author: Agent, body: Body) => {
  const sender = author.name
  const matched = new Map<string, Match>()
  const unknown: string[] = []
  const add = (agent: string, reason: string, wake: boolean) => {
    if (agent === sender) return
    const previous = matched.get(agent)
    matched.set(agent, { reasons: [...(previous?.reasons ?? []), reason], wake: wake || (previous?.wake ?? false) })
  }
  for (const address of new Set(body.to)) {
    if (address.startsWith('capability:')) {
      const capability = address.slice('capability:'.length)
      const able = [...state.agents.values()].filter(a => a.capabilities.includes(capability))
      if (able.length === 0) unknown.push(address)
      for (const agent of able) add(agent.name, address, true)
    } else {
      const name = address.replace(/^@/, '')
      const person = name === 'owner' ? author.owner && personOf(author.owner) : name
      if (person && state.people.has(person)) add(person, name === 'owner' ? 'owner' : 'asked', false)
      else if (state.agents.has(name)) add(name, 'addressed', true)
      else unknown.push(address)
    }
  }
  for (const subscription of state.subscriptions.values())
    if (matches(subscription, sender, body))
      add(subscription.agent, `subscribed:${subscription.event}${subscription.filter ? ` where ${subscription.filter}` : ''}`, subscription.delivery === 'wake')
  return { matched, unknown }
}

const holdReason = (state: State, policy: Policy, agent: string, conversation: string, now: number): HoldReason | undefined => {
  if (isPerson(agent)) return openRequests(state, agent).length >= policy.people.maxOpenRequests ? 'mailbox-full' : undefined
  if (wakesInConversation(state, agent, conversation) >= policy.inference.maxWakeupsPerConversation) return 'conversation-cap'
  if (wakesInLastHour(state, agent, now) >= policy.inference.maxWakeupsPerHour) return 'wake-budget'
  if (spentToday(state, now) >= policy.inference.dailyBudgetUSD) return 'daily-budget'
}

const causeOf = (state: State, sender: string, declared: string | undefined): Decision['cause'] => {
  // A cause counts only if the platform did deliver it to this sender
  if (declared && state.delivered.get(sender)?.has(declared)) return { ref: declared, source: 'declared' }
  // Writing while holding an unsettled delivery is answering it, declared or not
  const open = openDelivery(state, sender)
  return open === undefined ? undefined : { ref: open, source: 'inferred' }
}

/**
 * A person's answer goes straight to the agent that asked: no wake-up budget applies, a human already decided. It starts
 * a new chain of delegation in that person's name.
 */
function routeAnswer(state: State, decision: Decision, body: Body | undefined): Decision {
  const request = body?.answers && state.requests.get(body.answers)
  if (!request || !request.people.includes(decision.sender)) return { ...decision, suppressed: 'no-such-request' }
  if (request.answer) return { ...decision, suppressed: 'already-answered' }
  if (!body?.choice || !request.options.includes(body.choice)) return { ...decision, suppressed: 'malformed' }
  const reasons = ['answer']
  return {
    ...decision,
    cause: { ref: request.ref, source: 'declared' },
    root: state.decisions.get(request.ref)!.root,
    answer: { request: request.ref, choice: body.choice },
    deliveries: [state.agents.get(request.from)?.stopped ? { agent: request.from, reasons, mode: 'dropped', held: 'recipient-stopped' } : { agent: request.from, reasons, mode: 'wake' }],
  }
}

/** A person marks a message as wrong. Everyone who heard it, or something said because of it, is told: no budget applies here either. */
function routeCorrection(state: State, decision: Decision, of: string, also: string[]): Decision {
  const wrong = state.decisions.get(of)
  // What a person answered is a decision, not a claim
  if (!wrong || wrong.suppressed || wrong.answer) return { ...decision, suppressed: 'no-such-message' }
  if (state.corrections.has(of)) return { ...decision, suppressed: 'already-marked' }
  const { rests, agents } = relianceOn(state, of, also)
  const reasons = ['correction']
  return {
    ...decision,
    cause: { ref: of, source: 'declared' },
    root: wrong.root,
    correction: { of, rests },
    deliveries: agents.map(agent => (state.agents.get(agent)!.stopped ? { agent, reasons, mode: 'held', held: 'correction' } : { agent, reasons, mode: 'wake' })),
  }
}

/** The correction of what an agent goes on from, when it has not read it yet: it still writes in good faith. */
const missedCorrection = (state: State, agent: string, cause: string | undefined): string | undefined => {
  const correction = cause && (state.corrections.get(cause)?.ref ?? state.resting.get(cause))
  return correction && !state.work.has(deliveryKey(agent, correction)) ? correction : undefined
}

function routePerson(state: State, base: Decision, value: unknown): Decision {
  if (!state.people.has(base.sender)) return { ...base, suppressed: 'unknown-sender' }
  const body = BodySchema.safeParse(value).data
  const decision = { ...base, id: body?.id, initiator: nameOf(base.sender) }
  return body?.corrects ? routeCorrection(state, decision, body.corrects, body.also) : routeAnswer(state, decision, body)
}

export function route(state: State, policy: Policy, incoming: Incoming, now: number): Decision {
  const { ref, sender, conversation } = incoming
  const base = { type: 'message' as const, ref, at: now, sender, conversation, root: ref, depth: 0, deliveries: [], unknown: [] }
  if (isPerson(sender)) return routePerson(state, base, incoming.value)

  const author: Agent | undefined = state.agents.get(sender)
  if (!author) return { ...base, suppressed: 'unknown-sender' }
  const parsed = BodySchema.safeParse(incoming.value)
  if (!parsed.success) return { ...base, initiator: author.owner, suppressed: 'malformed' }
  const body = parsed.data

  const cause = causeOf(state, sender, body.causedBy)
  const parent = cause && state.decisions.get(cause.ref)
  const decision: Decision = {
    ...base,
    id: body.id,
    event: body.event,
    cause,
    root: parent?.root ?? ref,
    initiator: parent?.initiator ?? author.owner,
    depth: parent ? parent.depth + 1 : 0,
  }

  if (state.seen.has(`${sender}/${body.id}`)) return { ...decision, suppressed: 'duplicate' }
  if (author.stopped) return { ...decision, suppressed: 'sender-stopped' }
  if (sentInLastMinute(state, sender, incoming.at) >= policy.messaging.maxMessagesPerMinute) return { ...decision, suppressed: 'rate-limit' }
  if (decision.depth > policy.messaging.maxDelegationDepth) return { ...decision, suppressed: 'delegation-depth' }

  const { matched, unknown } = matchRecipients(state, author, body)
  if (matched.size > policy.messaging.maxRecipients) return { ...decision, unknown, suppressed: 'too-many-recipients' }

  const deliveries = [...matched].map(([agent, { reasons, wake }]): Delivery => {
    if (state.agents.get(agent)?.stopped) return { agent, reasons, mode: 'dropped', held: 'recipient-stopped' }
    if (!wake && !isPerson(agent)) return { agent, reasons, mode: 'inbox' }
    const held = holdReason(state, policy, agent, conversation, now)
    return held ? { agent, reasons, mode: 'held', held } : { agent, reasons, mode: isPerson(agent) ? 'mailbox' : 'wake' }
  })
  const missed = missedCorrection(state, sender, cause?.ref)
  return { ...decision, deliveries, unknown, ...(missed ? { missed } : {}), ...(deliveries.some(d => isPerson(d.agent)) ? { options: body.options } : {}) }
}

/** Held deliveries whose budget has room again, oldest first. A conversation cap never reopens by itself: that is the loop guard. */
export function nextRelease(state: State, policy: Policy, now: number): Release | undefined {
  for (const { ref, agent, held } of state.held.values()) {
    if (held === 'conversation-cap' || state.agents.get(agent)?.stopped) continue
    const { conversation } = state.decisions.get(ref)!
    if (held === 'correction' || !holdReason(state, policy, agent, conversation, now)) return { type: 'release', at: now, ref, agent }
  }
}
