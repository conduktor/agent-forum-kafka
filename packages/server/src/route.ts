import { z } from 'zod'
import { isPerson, nameOf, PERSON, personOf } from './people.ts'
import type { Policy } from './policy.ts'
import { hidden, mayUse } from './policy.ts'
import type { Entry } from './register.ts'
import { isPending } from './register.ts'
import type { Agent, Delivery, State, Task } from './state.ts'
import { deliveryKey, inboxOf, isOngoing, memberOf, openDelivery, openerOf, openRequests, outcomeOf, sentInLastMinute, taskFor, threadKey, wakesInConversation, wakesInLastHour } from './state.ts'
import type { Office } from './role.ts'
import { roleAt, routeAtRole, settleByPerson } from './role.ts'
import { relianceOn } from './trace.ts'

export const What = z.union([z.number().positive(), z.array(z.string().trim().min(1).max(60)).min(1).max(500)])

/** What an agent may write. The sender is not in it: it comes from the header the Gateway stamps. */
export const BodySchema = z.object({
  id: z.string().min(1).max(100),
  to: z.array(z.string().max(100)).max(1000).default([]),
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
  /** What its author marks as wrong, and others that rest on it without a recorded link. `text` is what is true. An agent can only take back what it wrote itself. */
  corrects: z.string().max(80).optional(),
  also: z.array(z.string().max(80)).max(200).default([]),
  /** From a person: nothing more to do in this thread, and the next post opens it again. From whoever has the task of the thread: it is over, and this is how it ended. From whoever gave it: it is not needed any more. */
  done: z.literal(true).optional(),
  /** Opens a task: one agent at a time has it. In the thread of a task, from a person or from whoever gave it: it goes to the agent that is named. */
  task: z.literal(true).optional(),
  /** From whoever has the task: not for me. It goes to the next one. */
  pass: z.literal(true).optional(),
  /** Asks a role for something it decides, as its policy calls it, and how much of it, or which. With `options`, to choose one. */
  matter: z.string().max(40).optional(),
  wants: What.optional(),
  /** From who answers for the role, in the thread of a request: yes, to all of it or to this much. With `choice` when there are options. */
  gives: z.union([What, z.literal(true)]).optional(),
  refuses: z.literal(true).optional(),
  /** It has to wait until something comes back. */
  line: z.literal(true).optional(),
  /** Not for me to say, or I do not know: it goes to whoever comes next. */
  raises: z.literal(true).optional(),
  /** What was given comes back. */
  returns: z.literal(true).optional(),
})
export type Body = z.infer<typeof BodySchema>

export type Incoming = { ref: string; forum: string; at: number; sender: string; conversation: string; value: unknown }

export type SuppressReason = 'malformed' | 'duplicate' | 'unknown-sender' | 'sender-stopped' | 'rate-limit' | 'delegation-depth' | 'too-many-recipients' | 'no-such-request' | 'already-answered' | 'no-such-message' | 'already-marked' | 'hidden-from-person' | 'not-yours'
  | 'already-used' | 'task-for-one' | 'not-the-holder' | 'parts-open' | 'not-for-you' | 'nothing-to-settle' | 'not-there' | 'no-such-matter'
/** correction: told as soon as possible, which for a stopped agent is when it is let back in. */
export type HoldReason = 'hourly-cap' | 'thread-cap' | 'mailbox-full' | 'correction'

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
  suppressed?: SuppressReason
  cause?: { ref: string; source: 'declared' | 'inferred' }
  /** First message of the causal chain, and the human its author acts for. */
  root: string
  initiator?: string
  depth: number
  deliveries: Delivery[]
  unknown: string[]
  /** It opens a thread that has to be compared with what interests each agent. */
  judging?: true
  /** How likely it is to concern each of them, once that is known. */
  scores?: Record<string, number>
  /** A request to a person, or their answer to one. */
  options?: string[]
  answer?: { request: string; choice: string }
  /** A person closed the thread with it, or whoever had the task says how it ended. */
  done?: true
  /** It opens a task: what this one is a part of, or the post its author was working on. */
  task?: { parent?: string; on?: string }
  /** The task of this thread goes to this agent, whoever has it. */
  handed?: string
  pass?: true
  /** The request of this thread to a role, as it is after this post. `raised`: its author did not know, or left it to who comes next. */
  entry?: Entry
  raised?: true
  /** From a person: the message they mark as wrong, and those written because of it. */
  correction?: { of: string; rests: string[] }
  /** The author goes on from something wrong, and has not read this correction yet. Those who hear it have to be told as well. */
  missed?: { correction: string; tell: string[] }
}

/** Which agents a new thread concerns. `tell`: it was marked as wrong meanwhile, so they get the correction. */
export type Match = { type: 'match'; at: number; ref: string; scores: Record<string, number>; deliveries: Delivery[]; tell?: { correction: string; agents: string[] } }
/**
 * A post that had to wait goes to its agent. `again`: it had it before, and something changed since. With `entry`, a request
 * goes on: `options` to a person who has to decide, `instead` of somebody who does not have to any more.
 */
export type Release = { type: 'release'; at: number; ref: string; agent: string; reasons: string[]; again?: true; entry?: Entry; options?: string[]; instead?: string }
/** Its agent left before it was done, and another one takes over. Without `from`, nobody had this task. Without `to`, nobody else can take it. */
export type Handover = { type: 'handover'; at: number; ref: string; from?: string; to?: string; why?: 'left' | 'failed' }
/** What a role gave was handed over, by a system that showed its ticket. It cannot be given back any more. */
export type Use = { type: 'use'; at: number; ref: string; entry: Entry }
export type LogEntry = Decision | Match | Release | Handover | Use

/** From this probability on, a thread concerns an agent. The same for all: who is woken for nothing words its interest better. */
export const CONCERNED = 0.5

type Post = { sender: string; forum: string; conversation: string }
type Recipient = { reasons: string[]; barred?: boolean }
const matchRecipients = (state: State, policy: Policy, { sender, forum, conversation }: Post, owner: string | undefined, body: Body) => {
  // Whoever is only there for a role must not find out who works on the project by trying names
  const isOutsider = isPerson(sender) ? state.people.get(sender)?.guest : state.agents.get(sender)?.guest
  const met = isOutsider ? new Set((state.threads.get(threadKey(forum, conversation)) ?? []).map(ref => state.decisions.get(ref)!.sender)) : undefined
  const matched = new Map<string, Recipient>()
  const unknown: string[] = []
  const add = (recipient: string, reason: string) => {
    if (recipient === sender) return
    if (met && !met.has(recipient) && recipient !== (owner && personOf(owner))) return void unknown.push(isPerson(recipient) ? nameOf(recipient) : `@${recipient}`)
    const reaches = mayUse(policy, forum, memberOf(state, recipient))
    matched.set(recipient, { reasons: [...(matched.get(recipient)?.reasons ?? []), reason], barred: !reaches })
  }
  for (const address of new Set(body.to)) {
    const name = address.replace(/^@/, '').toLowerCase() // names have no capital, and people write Lea
    const person = name === 'owner' ? owner && personOf(owner) : name
    if (person && state.people.has(person)) add(person, name === 'owner' ? 'owner' : body.options ? 'asked' : 'addressed')
    else if (state.people.has(personOf(name))) add(personOf(name), body.options ? 'asked' : 'addressed') // @nina, as anybody would write it
    else if (state.agents.has(name.replace(PERSON, ''))) add(name.replace(PERSON, ''), 'addressed') // models also write person:payroll, and no agent has the name of a person
    else unknown.push(address)
  }
  return { matched, unknown }
}

export const holdReason = (state: State, policy: Policy, agent: string, { forum, conversation }: { forum: string; conversation: string }, now: number): HoldReason | undefined => {
  if (isPerson(agent)) return openRequests(state, agent).filter(r => mayUse(policy, state.decisions.get(r.ref)!.forum, memberOf(state, agent))).length >= policy.people.maxOpenRequests ? 'mailbox-full' : undefined
  if (wakesInConversation(state, agent, forum, conversation) >= policy.wakeups.perThread) return 'thread-cap'
  if (wakesInLastHour(state, agent, now) >= policy.wakeups.perHour) return 'hourly-cap'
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
 * A person's answer goes straight to the agent that asked: no cap applies, a human already decided. It starts
 * a new chain of delegation in that person's name.
 */
function routeAnswer(state: State, policy: Policy, office: Office | undefined, decision: Decision, body: Body, now: number): Decision {
  const request = body.answers && state.requests.get(body.answers)
  if (!request || !request.people.includes(decision.sender)) return { ...decision, suppressed: 'no-such-request' }
  if (request.answer || request.withdrawn) return { ...decision, suppressed: 'already-answered' }
  if (!body.choice || !request.options.includes(body.choice)) return { ...decision, suppressed: 'malformed' }
  const answered: Decision = { ...decision, cause: { ref: request.ref, source: 'declared' }, root: state.decisions.get(request.ref)!.root, answer: { request: request.ref, choice: body.choice } }
  const entry = state.entries.get(threadKey(decision.forum, decision.conversation))
  if (office && entry?.status === 'asked' && entry.turn === request.ref) {
    const settled = settleByPerson(state, policy, office, answered, entry, body, now)
    return settled.suppressed ? { ...decision, suppressed: settled.suppressed } : { ...answered, ...settled } // refused, it is no answer: they can give another one
  }
  const agent = request.from, reasons = ['answer'], asker = state.agents.get(agent)
  return {
    ...answered,
    deliveries: [asker?.stopped ? { agent, reasons, mode: 'dropped', held: 'recipient-stopped' }
      : !mayUse(policy, decision.forum, asker) ? { agent, reasons, mode: 'dropped', held: 'not-a-member' } // the forum was closed to it since
      : { agent, reasons, mode: 'wake' }],
  }
}

/** It settled a request, or passed it on to who may: not something one said. */
export const isVerdict = ({ ref, entry }: Decision) => entry !== undefined && entry.ref !== ref

/**
 * A person marks a message as wrong, or an agent takes back its own. Everyone who heard it, or something said because of it,
 * is told, however long their thread is. An agent cannot start others without end that way: the hourly limit stands.
 */
function routeCorrection(state: State, policy: Policy, decision: Decision, of: string, also: string[], now: number): Decision {
  const wrong = state.decisions.get(of)
  // What a person answered or a role gave is a decision, not a claim
  if (!wrong || wrong.suppressed || wrong.answer || isVerdict(wrong) || wrong.forum !== decision.forum) return { ...decision, suppressed: 'no-such-message' }
  if (!isPerson(decision.sender) && wrong.sender !== decision.sender) return { ...decision, suppressed: 'not-yours' }
  // Taking a correction back is for whoever made it: nobody undoes what somebody else said without them
  if (wrong.correction && wrong.sender !== decision.sender) return { ...decision, suppressed: 'not-yours' }
  if (state.corrections.has(of)) return { ...decision, suppressed: 'already-marked' }
  // A request that is taken back asks for nothing any more. What was given already has to be given back
  const entry = state.entries.get(threadKey(wrong.forum, wrong.conversation)), isWithdrawn = entry?.ref === of && isPending(entry)
  const { rests, agents } = relianceOn(state, of, also.map(reference => named(state, reference)))
  const reasons = ['correction']
  return {
    ...decision,
    cause: { ref: of, source: 'declared' },
    root: wrong.root,
    correction: { of, rests },
    ...(isWithdrawn ? { entry: { ...entry!, status: 'withdrawn' as const, since: now } } : {}),
    deliveries: agents.filter(agent => agent !== decision.sender).map(agent => {
      const known = state.agents.get(agent)!, { stopped } = known
      if (!mayUse(policy, decision.forum, known)) return { agent, reasons, mode: 'dropped', held: 'not-a-member' }
      if (stopped) return { agent, reasons, mode: 'held', held: 'correction' }
      return !isPerson(decision.sender) && wakesInLastHour(state, agent, now) >= policy.wakeups.perHour ? { agent, reasons, mode: 'held', held: 'hourly-cap' } : { agent, reasons, mode: 'wake' }
    }),
  }
}

/** The correction of what an agent goes on from, when it has not read it yet: it still writes in good faith. */
const missedCorrection = (state: State, agent: string, cause: string | undefined): string | undefined => {
  const covering = cause ? [state.corrections.get(cause)?.ref, ...(state.resting.get(cause) ?? [])] : []
  return covering.find(correction => correction !== undefined && !state.work.has(deliveryKey(agent, correction)))
}
const toBeTold = (state: State, policy: Policy, agent: string, correction: string) =>
  !isPerson(agent) && !state.delivered.get(agent)?.has(correction) && mayUse(policy, state.decisions.get(correction)!.forum, state.agents.get(agent))

export function route(state: State, policy: Policy, incoming: Incoming, now: number, office?: Office): Decision {
  const { ref, forum, sender, conversation } = incoming
  const base = { type: 'message' as const, ref, at: now, receivedAt: incoming.at, sender, forum, conversation, root: ref, depth: 0, deliveries: [], unknown: [] }
  const person = isPerson(sender)
  const author = person ? state.people.has(sender) && { owner: nameOf(sender), stopped: undefined } : state.agents.get(sender)
  if (!author) return { ...base, suppressed: 'unknown-sender' }
  const parsed = BodySchema.safeParse(incoming.value)
  if (!parsed.success) return { ...base, initiator: author.owner, suppressed: 'malformed' }
  const body = parsed.data
  const signed = { ...base, id: body.id, initiator: author.owner, }
  if (person && body.corrects) return routeCorrection(state, policy, signed, body.corrects, body.also, now)
  if (person && body.answers) return routeAnswer(state, policy, office, signed, body, now)

  // A person who steps in starts a new chain in their own name, tied to what they reply to
  const cause = person ? (body.causedBy && state.decisions.has(body.causedBy) ? { ref: body.causedBy, source: 'declared' as const } : undefined) : causeOf(state, sender, body.causedBy)
  const parent = cause && state.decisions.get(cause.ref)
  const thread = threadKey(forum, conversation), opens = !state.opened.has(thread)
  const role = office && roleAt(office, policy.project, forum), entry = state.entries.get(thread)
  const stands = role && (office.roles.get(entry?.stands ?? '') ?? role), isAnswering = entry !== undefined && stands?.agent === sender && state.agents.get(sender)?.role === stands.name && entry.from !== sender
  const task = state.tasks.get(thread), isHolder = !person && task?.holder === sender && isOngoing(state, task)
  const isDropped = !person && !isHolder && task && isOngoing(state, task) && openerOf(state, task)?.agent === sender && body.done
  // The platform calls it in once the work is over. What it says is not one more step of that work
  const comesLast = parent?.deliveries.some(d => d.agent === sender && (d.reasons.includes('last') || d.reasons.includes('audit')))
  const decision: Decision = {
    ...signed,
    cause,
    root: parent?.root ?? ref,
    initiator: person ? author.owner : (parent?.initiator ?? author.owner),
    // To say how a task ended is to go back up, not one step further. So is the answer of a role
    depth: (isHolder && (body.done || body.pass)) || isDropped ? state.decisions.get(task.ref)!.depth : isAnswering ? state.decisions.get(entry.ref)!.depth : parent && !person && !comesLast ? parent.depth + 1 : 0,
  }

  if (state.seen.has(`${sender}/${body.id}`)) return { ...decision, suppressed: 'duplicate' }
  if (author.stopped) return { ...decision, suppressed: 'sender-stopped' }
  if (sentInLastMinute(state, sender, incoming.at) >= policy.messaging.maxMessagesPerMinute) return { ...decision, suppressed: 'rate-limit' }
  if (body.corrects) return routeCorrection(state, policy, decision, body.corrects, [], now)
  if (decision.depth > policy.messaging.maxDelegationDepth) return { ...decision, suppressed: 'delegation-depth' }

  if (!person && (body.done || body.pass) && !isHolder && !isDropped) return { ...decision, suppressed: 'not-the-holder' }
  if (isHolder && body.done && [...state.tasks.values()].some(t => t.parent === thread && isOngoing(state, t))) return { ...decision, suppressed: 'parts-open' }
  // A person must not approve what they cannot see: these fields are masked for them too
  if ((body.options || body.matter !== undefined || body.gives !== undefined || body.raises) && hidden(policy, body.data).length > 0) return { ...decision, suppressed: 'hidden-from-person' }
  const settled = role && routeAtRole(state, policy, role, office, decision, body, opens, now)
  if (settled) return settled

  if (role && body.task) return { ...decision, suppressed: 'malformed' } // one asks a role, and gives work to agents
  const isTask = opens && body.task === true, isHanded = !opens && body.task === true && task !== undefined && isOngoing(state, task) && (person || (!isHolder && openerOf(state, task)?.agent === sender))
  if (body.task && !opens && !isHanded) return { ...decision, suppressed: 'not-the-holder' }
  const lead = isTask && person && body.to.length === 0 && policy.lead && state.agents.get(policy.lead)
  const { matched, unknown } = matchRecipients(state, policy, incoming, author.owner, lead ? { ...body, to: [lead.name] } : body)
  if (matched.size > policy.messaging.maxRecipients) return { ...decision, unknown, suppressed: 'too-many-recipients' }
  const named = [...matched].filter(([name, { barred }]) => !isPerson(name) && !barred && !state.agents.get(name)!.stopped).map(([name]) => name)
  if (isTask ? [...matched.keys()].filter(name => !isPerson(name)).length > 1 : isHanded && named.length !== 1) return { ...decision, unknown, suppressed: 'task-for-one' }
  // Who asks a role and who answers for it talk to each other without a name
  if (role && stands && !body.done) {
    const opener = opens ? undefined : state.decisions.get(state.threads.get(thread)?.[0] ?? '')?.sender, holder = stands.person && personOf(stands.person)
    const other = sender === stands.agent || sender === holder ? opener : stands.agent
    if (other && other !== sender && !matched.has(other) && (opens || matched.size === 0) && (isPerson(other) || state.agents.has(other))) matched.set(other, { reasons: ['addressed'] })
    // It asks for nothing: the person who holds the role should know of it as well
    if (opens && holder && holder !== sender && state.people.has(holder) && !matched.has(holder)) matched.set(holder, { reasons: ['told'] })
  }
  // It hears of all the parts together, once the last one is over: not of each by itself
  const opener = isHolder && body.done ? (openerOf(state, task)?.agent ?? task.by) : undefined
  if (opener) matched.set(opener, { reasons: ['done'] })
  if (isDropped && task.holder) matched.set(task.holder, { reasons: ['dropped'] })

  const deliveries = [...matched].map(([agent, { reasons, barred }]): Delivery => {
    if (barred) return { agent, reasons, mode: 'dropped', held: 'not-a-member' }
    if (agent === opener || (isPerson(agent) && !body.options)) return { agent, reasons, mode: 'told' }
    if (state.agents.get(agent)?.stopped) return { agent, reasons, mode: 'dropped', held: 'recipient-stopped' }
    const held = holdReason(state, policy, agent, incoming, now)
    return held ? { agent, reasons, mode: 'held', held } : { agent, reasons, mode: isPerson(agent) ? 'mailbox' : 'wake' }
  })
  const correction = person ? undefined : missedCorrection(state, sender, cause?.ref)
  const tell = correction ? deliveries.filter(d => d.mode !== 'dropped' && toBeTold(state, policy, d.agent, correction)).map(d => d.agent) : []
  const above = isTask && !person ? taskFor(state, sender, cause?.ref) : undefined
  const opened = isTask ? { task: { ...(above ? { parent: above.thread } : cause ? { on: cause.ref } : {}) } } : {}
  return {
    ...decision, ...opened, deliveries, unknown,
    ...(isHanded ? { handed: named[0]! } : {}), ...(body.done && !opens ? { done: true } : {}), ...(body.pass && isHolder ? { pass: true } : {}),
    ...(opens && !comesLast && candidates(state, policy, { forum, sender, deliveries, ...opened }).length > 0 ? { judging: true } : {}),
    ...(correction ? { missed: { correction, tell } } : {}), ...(deliveries.some(d => isPerson(d.agent)) && body.options ? { options: body.options } : {}),
  }
}

/**
 * The agents that a new thread could concern: those that say what interests them, and may read it. Not the group of its
 * author. When its author called somebody by name, only those that wait for the others. What such an agent opens itself is
 * a conclusion about work that is over: it wakes nobody but those it names, or the work would start again.
 * For a task, everyone it could go to, whoever has it now: that one may pass it on.
 * Where one asks a role, nobody: its agent gets what is asked there, and its auditor what was settled.
 */
export function candidates(state: State, policy: Policy, { forum, sender, deliveries, task }: Pick<Decision, 'forum' | 'sender' | 'deliveries' | 'task'>): Agent[] {
  const author = state.agents.get(sender), group = author?.group
  if (author?.waitsForOthers || policy.forums.find(f => f.name === forum)?.counter) return []
  const called = new Set(task ? [] : deliveries.map(d => d.agent))
  return [...state.agents.values()].filter(a => a.interest && !a.stopped && a.name !== sender && !called.has(a.name)
    && (called.size === 0 || a.waitsForOthers) && !(group && a.group === group) && mayUse(policy, forum, a))
}

/** Of a group: one that is there, that may still be started this hour, and with the least to do. Then the one that did the least lately. */
export const readiest = (state: State, policy: Policy, now: number, isThere: (agent: string) => boolean, agents: Agent[]): Agent | undefined => {
  const rank = ({ name }: Agent) => { const lately = wakesInLastHour(state, name, now); return [Number(lately >= policy.wakeups.perHour), Number(!isThere(name)), inboxOf(state, name).length, lately] }
  const ranked = agents.map(agent => ({ agent, by: rank(agent) }))
  return ranked.sort((a, b) => a.by.map((n, i) => n - b.by[i]!).find(d => d !== 0) ?? a.agent.name.localeCompare(b.agent.name))[0]?.agent
}

/**
 * Who a new thread wakes, now that we know how likely it is to concern each agent. Those that wait for the others come in
 * later.
 */
export function match(state: State, policy: Policy, ref: string, scores: Record<string, number>, now: number, isThere: (agent: string) => boolean): Match {
  const post = state.decisions.get(ref)!
  // A task goes to one agent at a time, which `nextTask` finds
  const concerned = candidates(state, policy, post).filter(a => (!post.task || a.waitsForOthers) && (scores[a.name] ?? 0) >= CONCERNED && !state.heard.get(a.name)?.has(ref)) // it can have been called in while the model was asked
  const deliveries = [...Map.groupBy(concerned, a => (a.group ? `group ${a.group}` : a.name)).values()].map((some): Delivery => {
    const { name: agent, waitsForOthers } = readiest(state, policy, now, isThere, some)!
    const reasons = ['interest']
    if (waitsForOthers) return { agent, reasons, mode: 'last' }
    const held = holdReason(state, policy, agent, post, now)
    return held ? { agent, reasons, mode: 'held', held } : { agent, reasons, mode: 'wake' }
  })
  const correction = state.corrections.get(ref)?.ref
  const agents = deliveries.filter(d => d.mode === 'wake').map(d => d.agent)
  return { type: 'match', at: now, ref, scores, deliveries, ...(correction && agents.length > 0 ? { tell: { correction, agents } } : {}) }
}

/** Held deliveries whose cap has room again, oldest first. The cap of a thread never reopens by itself: that is the loop guard. */
export function nextRelease(state: State, policy: Policy, now: number): Release | undefined {
  for (const { ref, agent, held } of state.held.values()) {
    if (held === 'thread-cap' || state.agents.get(agent)?.stopped || state.corrections.has(ref)) continue // what is marked as wrong waits, in case that is taken back
    const post = state.decisions.get(ref)!
    if (!mayUse(policy, post.forum, memberOf(state, agent))) continue // the forum was closed to it since
    // Taking back what one said is no loop, however long the thread is
    const over = post.correction ? wakesInLastHour(state, agent, now) >= policy.wakeups.perHour : holdReason(state, policy, agent, post, now)
    if (held === 'correction' || !over) return { type: 'release', at: now, ref, agent, reasons: [held === 'correction' ? 'correction' : 'released'] }
  }
}

/** Posts and receipts come by different ways: what an agent wrote last can be known after it says that it is done. */
export const SETTLED_MS = 2000

/**
 * Whether nobody but those that wait for the others, or check a role, has anything left to do about these posts, nor about what was written
 * because of them, in any thread. `but`: a task that does not count, to find out whether its holder is all it waits for.
 */
export function isOver(state: State, policy: Policy, refs: string[], now: number, but?: Task): boolean {
  const all = new Set(refs)
  for (const ref of all) for (const later of state.caused.get(ref) ?? []) all.add(later)
  return [...all].every(ref => {
    const post = state.decisions.get(ref)!, thread = threadKey(post.forum, post.conversation)
    const task = post.task && state.tasks.get(thread), entry = post.entry && state.entries.get(thread)
    if ((task && task.thread !== but?.thread && isOngoing(state, task)) || (entry && isPending(entry))) return false
    return !state.unjudged.has(ref) && now - (post.receivedAt ?? post.at) > SETTLED_MS && post.deliveries.every(delivery => {
      const agent = state.agents.get(delivery.agent)
      if (agent && (agent.waitsForOthers || delivery.reasons.includes('audit') || agent.stopped || !mayUse(policy, post.forum, agent))) return true
      const outcome = outcomeOf(state, ref, delivery)
      if (outcome === 'held') return delivery.held === 'thread-cap' // that one never goes
      if (['waiting', 'running', 'asked'].includes(outcome)) return false
      return now - (state.work.get(deliveryKey(delivery.agent, ref))?.at ?? 0) > SETTLED_MS
    })
  })
}

/** An agent that waits for the others, once they are done with a thread. It gets the last post, and with it all that was said. */
export function nextLast(state: State, policy: Policy, now: number): Release | undefined {
  for (const [thread, agents] of state.lasts) {
    const refs = state.threads.get(thread)!
    // What such agents write is no news to each other: they would answer one another for ever. Nor is it that a person closed the thread
    const ref = refs.findLast(r => { const { sender, done } = state.decisions.get(r)!; return !done && !state.agents.get(sender)?.waitsForOthers })
    const pending = ref ? [...agents].filter(agent => !state.delivered.get(agent)?.has(ref)) : []
    if (!ref || pending.length === 0) continue
    const post = state.decisions.get(ref)!
    const ready = pending.find(agent => {
      const known = state.agents.get(agent)!
      return !known.stopped && mayUse(policy, post.forum, known) && !holdReason(state, policy, agent, post, now)
    })
    // Nobody did anything yet: there is nothing to check or to put together
    const worked = refs.some(r => state.decisions.get(r)!.deliveries.some(d => state.work.has(deliveryKey(d.agent, r))))
    if (ready && worked && !state.corrections.has(ref) && isOver(state, policy, refs, now)) return { type: 'release', at: now, ref, agent: ready, reasons: ['last'] }
  }
}

/**
 * A thread of an agent that left before it was done with it, when another one of its group is there. Only what came because
 * it concerns them: who was called by name, asked something or has to correct itself is this one agent, and not its group.
 * Never back to one that had it already: a post that crashes its agent would go round for ever.
 */
export function nextHandover(state: State, policy: Policy, now: number, isThere: (agent: string) => boolean, isGone: (agent: string) => boolean): Handover | undefined {
  for (const agent of state.agents.values()) {
    if (!agent.group || !(agent.stopped || isGone(agent.name))) continue
    const others = [...state.agents.values()].filter(a => a.group === agent.group && a !== agent && !a.stopped && isThere(a.name))
    if (others.length === 0) continue
    const held = [...state.held.values()].filter(h => h.agent === agent.name && h.held === 'hourly-cap').map(h => h.ref)
    for (const ref of [...inboxOf(state, agent.name), ...held]) {
      const { forum, deliveries } = state.decisions.get(ref)!
      const mine = deliveries.find(d => d.agent === agent.name)
      if (!mine?.reasons.includes('interest') || state.corrections.has(ref)) continue
      const to = readiest(state, policy, now, isThere, others.filter(a => !mine.had?.includes(a.name) && !deliveries.some(d => d.agent === a.name) && mayUse(policy, forum, a)))
      if (to && wakesInLastHour(state, to.name, now) < policy.wakeups.perHour) return { type: 'handover', at: now, ref, from: agent.name, to: to.name }
    }
  }
}
