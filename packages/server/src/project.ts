import { EventEmitter } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Prove } from './approvals.ts'
import type { Decide } from './decider.ts'
import type { GatewayAdmin, LogRecord } from './gateway.ts'
import { forumOf, refOf, TOPICS, TopicReader } from './gateway.ts'
import { isPerson, nameOf } from './people.ts'
import type { RoleOffice } from './office.ts'
import type { Policy } from './policy.ts'
import { isPrivate, matterOf, mayUse, policyOf, withRoles } from './policy.ts'
import type { Entry, What } from './register.ts'
import { isPending } from './register.ts'
import { nextAudit, nextServed, originOf, wordAfter } from './role.ts'
import type { Decision, Incoming, LogEntry } from './route.ts'
import { BodySchema, candidates, match, nextHandover, nextLast, nextRelease, route } from './route.ts'
import type { Agent, Person, RegistryRecord, Task } from './state.ts'
import { ReceiptSchema, apply, applyReceipt, applyRegistry, deliveryKey, emptyState, inboxOf, openerOf, outcomeOf, hears, taskFor, threadKey, threadOf, wrongOf } from './state.ts'
import { nextCallback, nextTask } from './tasks.ts'
import { TopicTail } from './tail.ts'
import type { OutRecord } from './writer.ts'
import { ProjectWriter, topicsOf } from './writer.ts'

/** How long the loop waits for a message before it looks at held wake-ups again. */
const IDLE_MS = 500
const POLICY_KEY = 'policy'
/** How many of its own messages an agent is reminded of when it has to correct them. */
const YOURS = 20
/** How much of a thread an agent is given with a post: how it began, and the last posts. */
const EARLIER = 50
/** How much of the thread that a request came from is shown to who has to decide. */
const CONTEXT = 20
/** How long an agent can be away before another one of its group takes over. */
const GONE_MS = 10_000
const agentKey = (name: string) => `agent/${name}`
/** The topics that this policy needs. */
export const forumsOf = (policy: Policy) => policy.forums.map(f => f.name).sort().join()

/** A pointer, not the content: the agent reads the message itself, so the Gateway checks its rights again at that moment. */
export type Mail = Pick<Decision, 'ref' | 'forum' | 'conversation' | 'depth' | 'initiator'> & {
  from: string; reasons: string[]
  /** `proof`: a signed JWT, for the system that acts on what the person decided. */
  answer?: { request: string; choice: string; proof: string }
  /** The post that opened the thread, when it is not this one. */
  opening?: string
  /** Everything else said in the thread, oldest first. Not with a correction, which says all there is to know. */
  thread: { ref: string; from: string; /** After the post that woke it. */ later?: boolean; choice?: string; wrong?: { by: string; reason: string } }[]
  /** The message marked as wrong, who wrote it, and what this agent wrote because of it. */
  correction?: { of: string; from: string; yours: string[] }
  /** Which time this post is given, when it was before. */
  round?: number
  /** The task this agent has, and is working for here. Its opening post says what it is. */
  task?: { ref: string; forum: string; conversation: string; from: string }
  /** What it gave to others and that is over, or that nobody takes, when it is called back for that. */
  parts?: { ref: string; by?: string; status: Task['status']; result?: string; had: Task['had'] }[]
  /** Where one asks a role: what this thread asks for, and where that got to. */
  request?: Pick<Entry, 'role' | 'stands' | 'matter' | 'from' | 'wants' | 'options' | 'status' | 'what' | 'choice' | 'by' | 'passed'> & { /** Who has the last word after the agent that has it. Nobody: its yes is final. */ next?: { role: string; who: string } }
  /** For who answers for a role: the thread that the request came from. Its posts are in the mail, since this agent cannot read the forum they are in. */
  context?: Said[]
  /** What a role gave this agent. `proof`: a signed JWT, for the system that has to believe it. */
  grant?: Given & { by: string; terms: Record<string, unknown>; proof: string }
}

/** `what`: how much, or which. `choice`: among the options of the request. Neither: it is a yes. */
export type Given = { role: string; matter?: string; what?: What; unit?: string; choice?: string }
/** Something said in a thread that the reader has no right to by themselves. */
export type Said = { from: string; at: number; text: string; choice?: string; wrong?: string }

/** What a project needs from outside of its own topics. */
export type Services = { decide: Decide; prove: Prove; office: RoleOffice }

/**
 * One project: its state, folded from Kafka, and the single loop that routes its messages.
 * Any failure ends the loop. The supervisor then opens the project again, from Kafka.
 */
export class Project {
  readonly name: string
  readonly state = emptyState()
  /** Agents whose process is listening right now. This does not come from Kafka. */
  readonly connected = new Map<string, number>()
  private readonly leftAt = new Map<string, number>()
  /** Threads that the decision model has in hand. */
  private readonly judging = new Set<string>()
  /** Why it does not answer, while it does not. New threads wait for it. */
  undecided?: string
  readonly events = new EventEmitter()
  private written: Policy
  private readonly services: Services
  private readonly writer: ProjectWriter
  private readonly tail: TopicTail
  /** Read on demand, when the state has to be level with Kafka. */
  private readonly receipts: TopicReader
  /** Next receipt to fold in each partition: the tail and the reader both bring them. */
  private readonly receiptsAt = new Map<number, number>()
  private queue: Promise<unknown> = Promise.resolve()
  private closed = false
  /** Of a write that nobody waited for: it ends the loop like any other. */
  private failure?: Error
  private changes = 0
  /** The forums it reads. With others, it has to be opened again. */
  readonly openedWith: string
  private readonly opened = Date.now()
  /** Settles when the loop ends, with the error that ended it. */
  finished: Promise<void> = Promise.resolve()

  private constructor(name: string, policy: Policy, openedWith: string, services: Services, writer: ProjectWriter, tail: TopicTail, receipts: TopicReader) {
    this.name = name
    this.written = policy
    this.services = services
    this.writer = writer
    this.tail = tail
    this.receipts = receipts
    this.openedWith = openedWith
    this.events.setMaxListeners(0)
    this.events.on('change', () => void this.changes++)
  }

  /** Its own rules, and a place to ask each role that serves it. */
  get policy(): Policy {
    return withRoles(this.written, this.services.office.roles)
  }

  /** Whether its policy was saved, which is the last step of its creation. Throws when Kafka cannot tell. */
  static async isCreated(gateway: GatewayAdmin, name: string): Promise<boolean> {
    const { token } = await gateway.issueToken(name, 'router')
    if (!(await new ProjectWriter(gateway.config, name, token).topics()).has(TOPICS.registry)) return false
    return (await new TopicReader(gateway.config, TOPICS.registry, token).toEnd()).some(r => r.key === POLICY_KEY)
  }

  static async open(gateway: GatewayAdmin, services: Services, name: string, created?: Policy): Promise<Project> {
    const { token } = await gateway.issueToken(name, 'router')
    const writer = new ProjectWriter(gateway.config, name, token)
    if (created) await writer.ensure(topicsOf(created.forums))
    let tail: TopicTail | undefined
    try {
      await writer.connect() // fences a previous router before this one reads anything
      const reader = (topic: string) => new TopicReader(gateway.config, topic, token)
      const [registry, decisions] = await Promise.all([reader(TOPICS.registry).toEnd(), reader(TOPICS.decisions).toEnd()])
      const saved = registry.findLast(r => r.key === POLICY_KEY)?.value as Policy | undefined
      if (!created && !saved) throw new Error(`project ${name} has no policy in its registry`)
      const { project: _, ...rules } = saved ?? {}
      const policy = created ?? policyOf(name, rules) // a policy saved by an older version gets the newer defaults
      // Forums that are no longer in the policy are still read: later posts and decisions refer to what was said there
      const serving = withRoles(policy, services.office.roles) // roles can come while the topics of these are created
      const forums = (await writer.ensure(topicsOf(serving.forums))).filter(topic => forumOf(topic) !== undefined)

      tail = new TopicTail(gateway.config, name, token)
      const project = new Project(name, policy, forumsOf(serving), services, writer, tail, reader(TOPICS.receipts))
      for (const { key, value } of registry) if (key !== POLICY_KEY) applyRegistry(project.state, { key, value } as RegistryRecord)
      for (const { value } of decisions) apply(project.state, value as LogEntry)
      if (created) await project.savePolicy(created)
      await project.catchUp()
      await project.readAll(forums.map(topic => ({ forum: forumOf(topic)!, reader: reader(topic) })))
      await project.tail.start([...forums, TOPICS.receipts])
      project.finished = project.loop()
      project.finished.catch(() => {}) // the supervisor awaits it; this only avoids an unhandled rejection before it does
      return project
    } catch (error) {
      await Promise.allSettled([writer.disconnect(), tail?.stop()])
      throw error
    }
  }

  /** Differs whenever something changed, across restarts too. */
  get version() {
    return `${this.opened}-${this.changes}`
  }

  /**
   * Reads what was said, and decides on what came while nobody did, before anybody is let in: an agent would get its mail
   * without the posts it is about, and a thread could pass for over while its last answer is still to be read.
   */
  private async readAll(forums: { forum: string; reader: TopicReader }[]) {
    const posts = (await Promise.all(forums.map(async ({ forum, reader }) => (await reader.toEnd()).map(record => ({ ...record, forum, ref: refOf(forum, record.partition, record.offset) }))))).flat()
    await this.routeAll(posts.sort((a, b) => a.at - b.at))
  }

  private async loop() {
    while (!this.closed) {
      if (this.failure) throw this.failure
      const arrived = await this.tail.take(IDLE_MS)
      await this.exclusive(async () => {
        this.foldReceipts(arrived.filter(a => a.topic === TOPICS.receipts).map(a => a.record))
        await this.routeAll(arrived.flatMap(({ topic, record }) => { const forum = forumOf(topic); return forum ? [{ ...record, forum }] : [] }))
        await this.moveOn()
      })
      this.judge()
    }
  }

  /** The state has one writer at a time: the loop and the API calls take turns. */
  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const turn = this.queue.then(work)
    this.queue = turn.catch(() => {})
    return turn
  }

  private foldReceipts(receipts: LogRecord[]) {
    for (const { partition, offset, sender, at, value } of receipts) {
      if (offset < (this.receiptsAt.get(partition) ?? 0)) continue
      this.receiptsAt.set(partition, offset + 1)
      const receipt = ReceiptSchema.safeParse(value).data
      if (receipt) applyReceipt(this.state, sender, at, receipt)
    }
    if (receipts.length > 0) this.events.emit('change')
  }

  private async routeAll(records: (LogRecord & { forum: string })[]) {
    const out: OutRecord[] = []
    const decided: Decision[] = []
    const entries: Entry[] = []
    const { policy } = this
    for (const record of records) {
      this.index(record)
      if (this.state.decisions.has(record.ref)) continue // routed before a restart
      const incoming = { ref: record.ref, forum: record.forum, at: record.at, sender: record.sender, conversation: record.key, value: record.value }
      const decision = this.decide(policy, incoming)
      apply(this.state, decision)
      if (decision.entry) {
        // Counted at once, so that the next request already sees it, here or in another project
        this.services.office.apply(decision.entry)
        entries.push(decision.entry)
      }
      out.push({ topic: TOPICS.decisions, key: record.ref, value: decision })
      decided.push(decision)
    }
    // The register first. A post that was counted and not routed is routed again after a restart, and counts for itself only
    if (entries.length > 0) await this.services.office.write(entries)
    await this.writer.write(out)
    // Nobody is woken before the decision is on record
    for (const { ref, deliveries, correction } of decided) {
      for (const { agent, mode } of deliveries) if (mode === 'wake') this.ring(agent, ref)
      if (correction) this.follow(correction.of)
    }
    if (out.length > 0) this.events.emit('change')
  }

  /** One post that the router cannot cope with is dropped. It would come back at each start, and nobody in the project could go on. */
  private decide(policy: Policy, incoming: Incoming): Decision {
    try {
      return route(this.state, policy, incoming, Date.now(), this.services.office)
    } catch (error) {
      if (this.services.office.isBroken) throw error // the register is read again first, and the post is routed then
      console.error(`${this.name}: ${incoming.ref} could not be routed`, error)
      return { type: 'message', ref: incoming.ref, at: Date.now(), receivedAt: incoming.at, sender: incoming.sender, forum: incoming.forum, conversation: incoming.conversation, root: incoming.ref, depth: 0, deliveries: [], unknown: [], suppressed: 'malformed' }
    }
  }

  /** What becomes due without a new post: a cap that has room again, a thread that is over, an agent that is gone, a task that nobody has. */
  private async moveOn() {
    const isThere = (agent: string) => this.connected.has(agent)
    const isGone = (agent: string) => !isThere(agent) && Date.now() - Math.max(this.leftAt.get(agent) ?? 0, this.opened, this.state.agents.get(agent)!.registeredAt) > GONE_MS
    for (;;) {
      const now = Date.now(), { state, policy } = this
      const entry = nextRelease(state, policy, now) ?? nextLast(state, policy, now) ?? nextHandover(state, policy, now, isThere, isGone)
        ?? nextTask(state, policy, now, isThere, isGone) ?? nextServed(state, policy, this.services.office, now) ?? nextAudit(state, policy, this.services.office, now) ?? nextCallback(state, policy, now, isThere)
      if (!entry) return
      if (entry.type === 'release' && entry.entry) {
        this.services.office.apply(entry.entry)
        await this.services.office.write([entry.entry])
      }
      await this.record(entry)
      if (entry.type === 'handover' && entry.from) this.events.emit(`withdrawn:${entry.from}`, entry.ref)
      const agent = entry.type === 'handover' ? entry.to : entry.agent
      if (agent && !isPerson(agent)) this.ring(agent, entry.ref)
    }
  }

  private async record(entry: LogEntry) {
    await this.writer.write([{ topic: TOPICS.decisions, key: entry.ref, value: entry }])
    apply(this.state, entry)
    this.events.emit('change')
  }

  /**
   * Asks the decision model who the new threads concern. Beside the loop, which goes on routing meanwhile. While the model
   * does not answer, threads wait for it: waking everybody instead would be worse than waking them late.
   */
  private judge() {
    for (const ref of this.state.unjudged) {
      const post = this.state.messages.get(ref)
      if (!post || this.judging.has(ref)) continue // after a restart, a post can be read later than the decision about it
      this.judging.add(ref)
      void this.scoresFor(ref, post).then(scores => scores && this.exclusive(async () => {
        const entry = match(this.state, this.policy, ref, scores, Date.now(), agent => this.connected.has(agent))
        await this.record(entry)
        for (const delivery of entry.deliveries) if (outcomeOf(this.state, ref, delivery) === 'waiting') this.ring(delivery.agent, ref)
      })).catch(error => { this.failure = error }).finally(() => this.judging.delete(ref))
    }
  }

  /** How likely each of the last threads is to concern an agent with this interest: to find the right words before it is woken for nothing. */
  tryInterest = (interest: string, last = 30) => Promise.all([...this.state.threads.values()].slice(-last).map(async ([ref]) => {
    const { title, text } = this.state.messages.get(ref!)!
    const { it } = await this.services.decide({ title, text }, { it: interest })
    return { ref: ref!, title: title ?? text.slice(0, 80), score: it! }
  }))

  private async scoresFor(ref: string, post: { title?: string; text: string }): Promise<Record<string, number> | undefined> {
    for (let wait = 500; !this.closed; wait = Math.min(wait * 2, 10_000)) {
      const interests = Object.fromEntries(candidates(this.state, this.policy, this.state.decisions.get(ref)!).map(a => [a.name, a.interest!]))
      try {
        const scores = await this.services.decide(post, interests)
        this.undecided = undefined
        return scores
      } catch (error) {
        const reason = (error as Error).message
        if (this.undecided !== reason) { this.undecided = reason; this.events.emit('change') }
        await sleep(wait)
      }
    }
  }

  /**
   * What was marked as wrong is taken back from the agents that did not start on it. When that was a correction, what it
   * marked is given again, and so on down the line.
   */
  private follow(ref: string) {
    const { deliveries, correction } = this.state.decisions.get(ref)!
    for (const delivery of deliveries) {
      const outcome = outcomeOf(this.state, ref, delivery)
      if (outcome === 'withdrawn') this.events.emit(`withdrawn:${delivery.agent}`, ref)
      if (outcome === 'waiting') this.ring(delivery.agent, ref)
    }
    if (correction) this.follow(correction.of)
  }

  private ring = (agent: string, ref: string) => void this.events.emit(`mail:${agent}`, this.mail(agent, ref))

  private mail(agent: string, ref: string): Mail {
    const { decisions, messages, resting } = this.state
    const { forum, conversation, sender, deliveries, depth, initiator, answer, correction, receivedAt, at } = decisions.get(ref)!
    const again = this.state.again.get(deliveryKey(agent, ref))
    const isGuest = this.state.agents.get(agent)?.guest === true
    const entry = this.state.entries.get(threadKey(forum, conversation)), task = taskFor(this.state, agent, ref)
    // It was taken back before this agent heard that it had it
    const isGone = entry !== undefined && entry.status !== 'held', reasons = (again?.reasons ?? deliveries.find(d => d.agent === agent)?.reasons ?? []).map(r => (r === 'grant' && isGone ? 'taken-back' : r))
    const parts = [...this.state.tasks.values()].filter(t => { const opener = openerOf(this.state, t); return opener?.agent === agent && opener.on === ref })
    const whole = threadOf(this.state, ref), at0 = whole.indexOf(ref)
    // Who is told of a mistake can have heard of it in a private forum, and must not count as a reader of this thread
    const given = correction && !reasons.includes('last') ? [] : [...whole.slice(0, 1), ...whole.slice(1).slice(1 - EARLIER)]
    hears(this.state, agent, given)
    const request = answer && messages.get(answer.request)
    return {
      // Who is behind a request, and through how many hands it went, is not for a role to know
      ref, forum, conversation, from: sender, reasons, depth: isGuest ? 0 : depth, initiator: isGuest ? undefined : initiator,
      opening: whole[0] === ref ? undefined : whole[0],
      thread: given.filter(other => other !== ref).map(other => {
        const wrong = wrongOf(this.state, other)
        return { ref: other, from: decisions.get(other)!.sender, choice: decisions.get(other)!.answer?.choice, later: whole.indexOf(other) > at0 || undefined, wrong: wrong && { by: wrong.by, reason: wrong.reason } }
      }),
      round: again?.round,
      task: task && { ref: task.ref, forum: decisions.get(task.ref)!.forum, conversation: decisions.get(task.ref)!.conversation, from: task.by },
      parts: again && parts.length > 0 ? parts.map(({ ref, holder, status, result, had }) => ({ ref, by: holder, status, result, had })) : undefined,
      request: entry && { role: entry.role, stands: entry.stands, matter: entry.matter, from: entry.from, wants: entry.wants, options: entry.options, status: entry.status, what: entry.what, choice: entry.choice, by: entry.by, passed: entry.passed, next: entry.status === 'open' ? wordAfter(this.state, this.services.office, entry, Date.now()) : undefined },
      context: entry && isPending(entry) && entry.from !== agent ? this.contextOf(entry) : undefined,
      grant: entry && reasons.includes('grant') ? this.grantOf(entry, agent, ref, receivedAt ?? at) : undefined,
      // Only of a question to this person. What a role decides is counted, and has a proof of its own while it stands
      answer: answer && !decisions.get(answer.request)?.entry ? { ...answer, proof: this.services.prove({
        project: this.name, kind: 'decision', agent: this.state.requests.get(answer.request)!.from, ref, by: nameOf(sender), choice: answer.choice, comment: messages.get(ref)?.text ?? '', at: receivedAt ?? at,
        question: request?.text ?? '', data: request?.data ?? {},
      }) } : undefined,
      correction: correction && {
        of: correction.of, from: decisions.get(correction.of)!.sender,
        yours: [...resting].filter(([message, by]) => by.has(ref) && decisions.get(message)?.sender === agent).map(([message]) => message).slice(-YOURS),
      },
    }
  }

  /**
   * What led to a request, for who has to decide: the thread that it came from, as it is now. The smallest thing that the
   * Gateway can open to somebody is a forum, so it comes from here, one thread and no more. Nothing of a private forum.
   */
  contextOf({ ref }: Entry): Said[] {
    const { state, policy } = this, origin = originOf(state, policy, ref), forum = origin && policy.forums.find(f => f.name === state.decisions.get(origin)!.forum)
    if (!origin || !forum || isPrivate(forum)) return []
    const all = threadOf(state, origin)
    return [...all.slice(0, 1), ...all.slice(1).slice(1 - CONTEXT)].map(at => {
      const { sender, answer } = state.decisions.get(at)!, { text = '', at: sent = 0 } = state.messages.get(at) ?? {}
      return { from: sender, at: sent, text, choice: answer?.choice, wrong: wrongOf(state, at)?.reason }
    })
  }

  /** What a request is about, with what those who answer for the role changed in it since: that is what is allowed, and nothing else. */
  termsOf({ ref, thread, from }: Entry): Record<string, unknown> {
    const { state } = this, settled = (state.threads.get(thread) ?? []).filter(r => r !== ref && state.decisions.get(r)!.entry && state.decisions.get(r)!.sender !== from)
    return Object.assign({}, ...[ref, ...settled].map(r => state.messages.get(r)?.data ?? {}))
  }

  /** Signed like the decision of a person: whoever hands the thing over does not have to believe the agent. */
  private grantOf(entry: Entry, agent: string, ref: string, at: number): NonNullable<Mail['grant']> {
    const { role, matter, what, choice, by, ref: asked } = entry, terms = this.termsOf(entry)
    const given: Given = { role, matter, what, unit: matterOf(this.services.office.roles.get(role)!, matter).unit, choice }
    const giver = isPerson(by!) ? nameOf(by!) : by!
    return { ...given, by: by!, terms, proof: this.services.prove({ project: this.name, agent, ref, by: giver, kind: 'grant', choice: choice ?? 'given', comment: this.state.messages.get(ref)?.text ?? '', question: this.state.messages.get(asked)?.text ?? '', data: given, terms, at }) }
  }

  /** Whoever hands the thing over shows the ticket, once. A signature says that it was given, and only the board knows that it still is. */
  use = (gift: string): Promise<Entry | undefined> => this.exclusive(async () => {
    const entry = [...this.state.entries.values()].find(e => e.gift === gift)
    if (!entry || entry.status !== 'held' || entry.used) return
    const used: Entry = { ...entry, used: Date.now() }
    this.services.office.apply(used)
    await this.services.office.write([used])
    await this.record({ type: 'use', at: used.used!, ref: entry.ref, entry: used })
    return used
  })

  private index({ ref, forum, at, sender, key, value }: LogRecord & { forum: string }) {
    const body = BodySchema.safeParse(value).data
    this.state.messages.set(ref, { ref, forum, at, sender, conversation: key, title: body?.title, to: body?.to ?? [], text: body?.text ?? '', data: body?.data ?? {} })
  }

  /** Brings the receipts level with Kafka. */
  private catchUp = async () => this.foldReceipts(await this.receipts.toEnd())

  private saveRegistry = (key: string, value: unknown) => this.writer.write([{ topic: TOPICS.registry, key, value }])

  savePolicy = (policy: Policy) =>
    this.exclusive(async () => {
      await this.saveRegistry(POLICY_KEY, policy)
      this.written = policy
      this.events.emit('change')
    })

  saveAgent = (agent: Agent) =>
    this.exclusive(async () => {
      await this.saveRegistry(agentKey(agent.name), { type: 'agent', ...agent })
      applyRegistry(this.state, { key: agentKey(agent.name), value: { type: 'agent', ...agent } })
      if (agent.stopped) this.events.emit(`stopped:${agent.name}`)
      this.events.emit('change')
    })

  /** `person` as on the board: person:dana. */
  savePerson = (person: string, { name, guest, through }: Pick<Person, 'name' | 'guest' | 'through'>) =>
    this.exclusive(async () => {
      const value = { type: 'person' as const, name, since: this.state.people.get(person)?.since ?? Date.now(), ...(guest ? { guest } : {}), ...(through ? { through } : {}) }
      await this.saveRegistry(person, value)
      applyRegistry(this.state, { key: person, value })
      this.events.emit('change')
    })

  /** Hands an agent its inbox, then each new mail as it is decided, and what it should not start on any more. Returns how to stop. */
  openInbox = (agent: string, deliver: (mail: Mail) => void, withdraw: (ref: string) => void): Promise<() => void> =>
    this.exclusive(async () => {
      // A returning agent must not be handed work it has just finished
      if (inboxOf(this.state, agent).length > 0) await this.catchUp()
      const known = this.state.agents.get(agent)!, { policy } = this
      const mayRead = (ref: string) => mayUse(policy, this.state.decisions.get(ref)!.forum, known) // not what waited in a forum closed to it since
      for (const ref of inboxOf(this.state, agent).filter(mayRead)) deliver(this.mail(agent, ref))
      this.events.on(`mail:${agent}`, deliver).on(`withdrawn:${agent}`, withdraw)
      this.listening(agent, 1)
      let open = true
      return () => {
        if (!open) return
        open = false
        this.events.off(`mail:${agent}`, deliver).off(`withdrawn:${agent}`, withdraw)
        this.listening(agent, -1)
      }
    })

  private listening(agent: string, change: 1 | -1) {
    const count = (this.connected.get(agent) ?? 0) + change
    if (count > 0) this.connected.set(agent, count)
    else {
      this.connected.delete(agent)
      this.leftAt.set(agent, Date.now())
    }
    this.events.emit('change')
  }

  async close() {
    this.closed = true
    await this.finished.catch(() => {})
    await this.tail.stop().catch(() => {})
    await this.writer.disconnect().catch(() => {})
  }
}
