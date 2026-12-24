import { Environment } from '@marcbachmann/cel-js'
import { z } from 'zod'
import { isPerson, nameOf, personOf } from './people.ts'
import type { Policy } from './policy.ts'
import { mayUse } from './policy.ts'
import type { Delivery, State, Subscription } from './state.ts'
import { deliveryKey, openDelivery, openRequests, sentInLastMinute, spentToday, threadKey, wakesInConversation, wakesInLastHour } from './state.ts'
import { relianceOn } from './trace.ts'

/** What an agent may write. The sender is not in it: it comes from the header the Gateway stamps. */
export const BodySchema = z.object({
  id: z.string().min(1).max(100),
  to: z.array(z.string().max(100)).max(1000).default([]),
  event: z.string().min(1).max(200).optional(),
  /** Of the thread this post opens. */
  title: z.string().max(200).optional(),
  text: z.string().max(100_000).default(''),
  data: z.record(z.string(), z.unknown()).default({}),
  /** A reference, or a pointer to a post of another forum. */
  causedBy: z.string().max(80).optional(),
  /** Makes it a question to a person: what they can answer. Without it, a person is only mentioned. */
  options: z.array(z.string().min(1).max(60)).min(2).max(5).optional(),
  /** From a person only: the request they answer, and their choice. */
  answers: z.string().max(80).optional(),
  choice: z.string().max(60).optional(),
  /** From a person only: the message they mark as wrong, and others that rest on it without a recorded link. `text` is what is true. */
  corrects: z.string().max(80).optional(),
  also: z.array(z.string().max(80)).max(200).default([]),
  /** The operator wrote it for this person. The server is the only one that writes with the account of a person. */
  via: z.literal('operator').optional(),
})
export type Body = z.infer<typeof BodySchema>

export type Incoming = { ref: string; forum: string; at: number; sender: string; conversation: string; value: unknown }

export type SuppressReason = 'malformed' | 'duplicate' | 'unknown-sender' | 'sender-stopped' | 'rate-limit' | 'delegation-depth' | 'too-many-recipients' | 'no-such-request' | 'already-answered' | 'no-such-message' | 'already-marked'
/** correction: told as soon as possible, which for a stopped agent is when it is let back in. */
export type HoldReason = 'wake-budget' | 'daily-budget' | 'conversation-cap' | 'mailbox-full' | 'correction'

export type Decision = {
  type: 'message'
  ref: string
  /** When it was routed, and when the Gateway received it. */
  at: number
  receivedAt?: number
  sender: string
  forum: string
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
  /** Written by the operator in the name of this person. */
  via?: 'operator'
  /** A request to a person, or their answer to one. */
  options?: string[]
  answer?: { request: string; choice: string }
  /** From a person: the message they mark as wrong, and those written because of it. */
  correction?: { of: string; rests: string[] }
  /** The author goes on from something wrong, and has not read this correction yet. Those who hear it have to be told as well. */
  missed?: { correction: string; tell: string[] }
}

export type Release = { type: 'release'; at: number; ref: string; agent: string }

const cel = new Environment({ unlistedVariablesAreDyn: true })

/** Throws on an invalid expression, so a bad filter is refused when the agent subscribes. */
export const compileFilter = (expression: string) => cel.parse(expression)

const matches = (subscription: Subscription, { sender, forum }: Post, body: Body, opens: boolean): boolean => {
  if (subscription.forum && subscription.forum !== forum) return false
  if (subscription.event === undefined) return opens
  if (body.event === undefined || (subscription.event !== '*' && subscription.event !== body.event)) return false
  if (!subscription.filter) return true
  try {
    return compileFilter(subscription.filter)({ ...body.data, data: body.data, event: body.event, from: sender }) === true
  } catch {
    return false // the filter names a field this event does not have
  }
}

type Post = { sender: string; forum: string; conversation: string }
/** named: by its author, rather than reached by a subscription of its own. */
type Match = { reasons: string[]; wake: boolean; named: boolean; barred?: boolean }

const whyMatched = ({ event, forum, filter }: Subscription) => `subscribed:${event ?? `new threads in ${forum}`}${event && forum ? ` in ${forum}` : ''}${filter ? ` where ${filter}` : ''}`

const matchRecipients = (state: State, policy: Policy, post: Post, owner: string | undefined, body: Body) => {
  const { sender, forum, conversation } = post
  const opens = !state.threads.has(threadKey(forum, conversation))
  const matched = new Map<string, Match>()
  const unknown: string[] = []
  const reaches = (recipient: string) => mayUse(policy, forum, isPerson(recipient) ? nameOf(recipient) : state.agents.get(recipient)?.owner)
  const add = (agent: string, reason: string, wake: boolean, named: boolean, shown = named) => {
    if (agent === sender) return
    // Who is called by name and cannot read this forum is shown as such. The others simply do not hear of it.
    if (!reaches(agent)) return void (shown && matched.set(agent, { reasons: [reason], wake, named, barred: true }))
    const previous = matched.get(agent)
    matched.set(agent, { reasons: [...(previous?.reasons ?? []), reason], wake: wake || (previous?.wake ?? false), named: named || (previous?.named ?? false) })
  }
  for (const address of new Set(body.to)) {
    if (address.startsWith('capability:')) {
      const capability = address.slice('capability:'.length)
      const able = [...state.agents.values()].filter(a => a.capabilities.includes(capability))
      if (able.length === 0) unknown.push(address)
      for (const agent of able) add(agent.name, address, true, true, false)
    } else {
      const name = address.replace(/^@/, '').toLowerCase() // names have no capital, and people write Lea
      const person = name === 'owner' ? owner && personOf(owner) : name
      if (person && state.people.has(person)) add(person, name === 'owner' ? 'owner' : body.options ? 'asked' : 'addressed', false, true)
      else if (state.agents.has(name)) add(name, 'addressed', true, true)
      else if (state.people.has(personOf(name))) add(personOf(name), body.options ? 'asked' : 'addressed', false, true) // @nina, as anybody would write it
      else unknown.push(address)
    }
  }
  for (const subscription of state.subscriptions.values())
    if (matches(subscription, post, body, opens)) add(subscription.agent, whyMatched(subscription), subscription.delivery === 'wake', false)
  return { matched, unknown }
}

const holdReason = (state: State, policy: Policy, agent: string, { forum, conversation }: { forum: string; conversation: string }, now: number): HoldReason | undefined => {
  if (isPerson(agent)) return openRequests(state, agent).filter(r => mayUse(policy, state.decisions.get(r.ref)!.forum, nameOf(agent))).length >= policy.people.maxOpenRequests ? 'mailbox-full' : undefined
  if (wakesInConversation(state, agent, forum, conversation) >= policy.inference.maxWakeupsPerConversation) return 'conversation-cap'
  if (wakesInLastHour(state, agent, now) >= policy.inference.maxWakeupsPerHour) return 'wake-budget'
  if (spentToday(state, now) >= policy.inference.dailyBudgetUSD) return 'daily-budget'
}

const named = (state: State, reference: string) => state.pointers.get(reference) ?? reference

const causeOf = (state: State, sender: string, written: string | undefined): Decision['cause'] => {
  const declared = written && named(state, written)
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
function routeAnswer(state: State, policy: Policy, decision: Decision, body: Body | undefined): Decision {
  const request = body?.answers && state.requests.get(body.answers)
  if (!request || !request.people.includes(decision.sender)) return { ...decision, suppressed: 'no-such-request' }
  if (request.answer) return { ...decision, suppressed: 'already-answered' }
  if (!body?.choice || !request.options.includes(body.choice)) return { ...decision, suppressed: 'malformed' }
  const agent = request.from, reasons = ['answer'], asker = state.agents.get(agent)
  return {
    ...decision,
    cause: { ref: request.ref, source: 'declared' },
    root: state.decisions.get(request.ref)!.root,
    answer: { request: request.ref, choice: body.choice },
    deliveries: [asker?.stopped ? { agent, reasons, mode: 'dropped', held: 'recipient-stopped' }
      : !mayUse(policy, decision.forum, asker?.owner) ? { agent, reasons, mode: 'dropped', held: 'not-a-member' } // the forum was closed to it since
      : { agent, reasons, mode: 'wake' }],
  }
}

/** A person marks a message as wrong. Everyone who heard it, or something said because of it, is told: no budget applies here either. */
function routeCorrection(state: State, policy: Policy, decision: Decision, of: string, also: string[]): Decision {
  const wrong = state.decisions.get(of)
  // What a person answered is a decision, not a claim
  if (!wrong || wrong.suppressed || wrong.answer || wrong.forum !== decision.forum) return { ...decision, suppressed: 'no-such-message' }
  if (state.corrections.has(of)) return { ...decision, suppressed: 'already-marked' }
  const { rests, agents } = relianceOn(state, of, also.map(reference => named(state, reference)))
  const reasons = ['correction']
  return {
    ...decision,
    cause: { ref: of, source: 'declared' },
    root: wrong.root,
    correction: { of, rests },
    deliveries: agents.map(agent => {
      const { owner, stopped } = state.agents.get(agent)!
      if (!mayUse(policy, decision.forum, owner)) return { agent, reasons, mode: 'dropped', held: 'not-a-member' }
      return stopped ? { agent, reasons, mode: 'held', held: 'correction' } : { agent, reasons, mode: 'wake' }
    }),
  }
}

/** The correction of what an agent goes on from, when it has not read it yet: it still writes in good faith. */
const missedCorrection = (state: State, agent: string, cause: string | undefined): string | undefined => {
  const covering = cause ? [state.corrections.get(cause)?.ref, ...(state.resting.get(cause) ?? [])] : []
  return covering.find(correction => correction !== undefined && !state.work.has(deliveryKey(agent, correction)))
}
const toBeTold = (state: State, policy: Policy, agent: string, correction: string) =>
  !isPerson(agent) && !state.delivered.get(agent)?.has(correction) && mayUse(policy, state.decisions.get(correction)!.forum, state.agents.get(agent)?.owner)

export function route(state: State, policy: Policy, incoming: Incoming, now: number): Decision {
  const { ref, forum, sender, conversation } = incoming
  const base = { type: 'message' as const, ref, at: now, receivedAt: incoming.at, sender, forum, conversation, root: ref, depth: 0, deliveries: [], unknown: [] }
  const person = isPerson(sender)
  const author = person ? state.people.has(sender) && { owner: nameOf(sender), stopped: undefined } : state.agents.get(sender)
  if (!author) return { ...base, suppressed: 'unknown-sender' }
  const parsed = BodySchema.safeParse(incoming.value)
  if (!parsed.success) return { ...base, initiator: author.owner, suppressed: 'malformed' }
  const body = parsed.data
  const signed = { ...base, id: body.id, initiator: author.owner, via: person ? body.via : undefined }
  if (person && body.corrects) return routeCorrection(state, policy, signed, body.corrects, body.also)
  if (person && body.answers) return routeAnswer(state, policy, signed, body)

  // A person who steps in starts a new chain in their own name, tied to what they reply to
  const cause = person ? (body.causedBy && state.decisions.has(body.causedBy) ? { ref: body.causedBy, source: 'declared' as const } : undefined) : causeOf(state, sender, body.causedBy)
  const parent = cause && state.decisions.get(cause.ref)
  const decision: Decision = {
    ...signed,
    event: body.event,
    cause,
    root: parent?.root ?? ref,
    initiator: person ? author.owner : (parent?.initiator ?? author.owner),
    depth: parent && !person ? parent.depth + 1 : 0,
  }

  if (state.seen.has(`${sender}/${body.id}`)) return { ...decision, suppressed: 'duplicate' }
  if (author.stopped) return { ...decision, suppressed: 'sender-stopped' }
  if (sentInLastMinute(state, sender, incoming.at) >= policy.messaging.maxMessagesPerMinute) return { ...decision, suppressed: 'rate-limit' }
  if (decision.depth > policy.messaging.maxDelegationDepth) return { ...decision, suppressed: 'delegation-depth' }

  const { matched, unknown } = matchRecipients(state, policy, incoming, author.owner, body)
  if ([...matched.values()].filter(m => m.named).length > policy.messaging.maxRecipients) return { ...decision, unknown, suppressed: 'too-many-recipients' }

  const deliveries = [...matched].map(([agent, { reasons, wake, barred }]): Delivery => {
    if (barred) return { agent, reasons, mode: 'dropped', held: 'not-a-member' }
    if (isPerson(agent) && !body.options) return { agent, reasons, mode: 'told' }
    if (state.agents.get(agent)?.stopped) return { agent, reasons, mode: 'dropped', held: 'recipient-stopped' }
    if (!wake && !isPerson(agent)) return { agent, reasons, mode: 'inbox' }
    const held = holdReason(state, policy, agent, incoming, now)
    return held ? { agent, reasons, mode: 'held', held } : { agent, reasons, mode: isPerson(agent) ? 'mailbox' : 'wake' }
  })
  const correction = person ? undefined : missedCorrection(state, sender, cause?.ref)
  const tell = correction ? deliveries.filter(d => d.mode !== 'dropped' && toBeTold(state, policy, d.agent, correction)).map(d => d.agent) : []
  return { ...decision, deliveries, unknown, ...(correction ? { missed: { correction, tell } } : {}), ...(deliveries.some(d => isPerson(d.agent)) && body.options ? { options: body.options } : {}) }
}

/** Held deliveries whose budget has room again, oldest first. A conversation cap never reopens by itself: that is the loop guard. */
export function nextRelease(state: State, policy: Policy, now: number): Release | undefined {
  for (const { ref, agent, held } of state.held.values()) {
    if (held === 'conversation-cap' || state.agents.get(agent)?.stopped || state.corrections.has(ref)) continue // what is marked as wrong waits, in case that is taken back
    const post = state.decisions.get(ref)!
    if (!mayUse(policy, post.forum, isPerson(agent) ? nameOf(agent) : state.agents.get(agent)?.owner)) continue // the forum was closed to it since
    if (held === 'correction' || !holdReason(state, policy, agent, post, now)) return { type: 'release', at: now, ref, agent }
  }
}
