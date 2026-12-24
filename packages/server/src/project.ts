import { EventEmitter } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Prove } from './approvals.ts'
import type { Decide } from './decider.ts'
import type { GatewayAdmin, LogRecord } from './gateway.ts'
import { forumOf, TOPICS, TopicReader } from './gateway.ts'
import { isPerson, nameOf } from './people.ts'
import type { Policy } from './policy.ts'
import { mayUse, policyOf } from './policy.ts'
import type { Decision, LogEntry } from './route.ts'
import { BodySchema, candidates, match, nextHandover, nextLast, nextRelease, route } from './route.ts'
import type { Agent, RegistryRecord } from './state.ts'
import { ReceiptSchema, apply, applyReceipt, applyRegistry, emptyState, inboxOf, outcomeOf, threadBefore, wrongOf } from './state.ts'
import { TopicTail } from './tail.ts'
import type { OutRecord } from './writer.ts'
import { ProjectWriter } from './writer.ts'

/** How long the loop waits for a message before it looks at held wake-ups again. */
const IDLE_MS = 500
const POLICY_KEY = 'policy'
/** How many of its own messages an agent is reminded of when it has to correct them. */
const YOURS = 20
/** How much of a thread an agent is given with a post: how it began, and the last posts. */
const EARLIER = 50
/** How long an agent can be away before another one of its group takes over. */
const GONE_MS = 10_000
const agentKey = (name: string) => `agent/${name}`

/** A pointer, not the content: the agent reads the message itself, so the Gateway checks its rights again at that moment. */
export type Mail = Pick<Decision, 'ref' | 'forum' | 'conversation' | 'depth' | 'initiator'> & {
  from: string; reasons: string[]
  /** `proof`: a signed JWT, for the system that acts on what the person decided. */
  answer?: { request: string; choice: string; proof: string }
  /** The post that opened the thread, when it is not this one. */
  opening?: string
  /** What was said in the thread before, oldest first. Not with a correction, which says all there is to know. */
  thread: { ref: string; from: string; choice?: string; wrong?: { by: string; reason: string } }[]
  /** The message marked as wrong, who wrote it, and what this agent wrote because of it. */
  correction?: { of: string; from: string; yours: string[] }
}

/** What a project needs from outside of Kafka. */
export type Services = { decide: Decide; prove: Prove }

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
  policy: Policy
  private readonly services: Services
  private readonly writer: ProjectWriter
  private readonly tail: TopicTail
  /** Read on demand, when the state has to be level with Kafka. */
  private readonly receipts: TopicReader
  /** Next receipt to fold in each partition: the tail and the reader both bring them. */
  private readonly receiptsAt = new Map<number, number>()
  private queue: Promise<unknown> = Promise.resolve()
  private closed = false
  private changes = 0
  private readonly opened = Date.now()
  /** Settles when the loop ends, with the error that ended it. */
  finished: Promise<void> = Promise.resolve()

  private constructor(name: string, policy: Policy, services: Services, writer: ProjectWriter, tail: TopicTail, receipts: TopicReader) {
    this.name = name
    this.policy = policy
    this.services = services
    this.writer = writer
    this.tail = tail
    this.receipts = receipts
    this.events.setMaxListeners(0)
    this.events.on('change', () => void this.changes++)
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
    if (created) await writer.ensureTopics(created.forums)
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
      const forums = await writer.ensureTopics(policy.forums)

      tail = new TopicTail(gateway.config, name, token)
      const project = new Project(name, policy, services, writer, tail, reader(TOPICS.receipts))
      for (const { key, value } of registry) if (key !== POLICY_KEY) applyRegistry(project.state, { key, value } as RegistryRecord)
      for (const { value } of decisions) apply(project.state, value as LogEntry)
      if (created) await project.savePolicy(created)
      await project.catchUp()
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

  private async loop() {
    while (!this.closed) {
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
    for (const record of records) {
      this.index(record)
      if (this.state.decisions.has(record.ref)) continue // routed before a restart
      const incoming = { ref: record.ref, forum: record.forum, at: record.at, sender: record.sender, conversation: record.key, value: record.value }
      const decision = route(this.state, this.policy, incoming, Date.now())
      apply(this.state, decision)
      out.push({ topic: TOPICS.decisions, key: record.ref, value: decision })
      decided.push(decision)
    }
    await this.writer.write(out)
    // Nobody is woken before the decision is on record
    for (const { ref, deliveries, correction } of decided) {
      for (const { agent, mode } of deliveries) if (mode === 'wake') this.ring(agent, ref)
      if (correction) this.follow(correction.of)
    }
    if (out.length > 0) this.events.emit('change')
  }

  /** What becomes due without a new post: a cap that has room again, a thread that is over, an agent that is gone. */
  private async moveOn() {
    const isThere = (agent: string) => this.connected.has(agent)
    const isGone = (agent: string) => !isThere(agent) && Date.now() - Math.max(this.leftAt.get(agent) ?? 0, this.opened, this.state.agents.get(agent)!.registeredAt) > GONE_MS
    for (;;) {
      const now = Date.now()
      const entry = nextRelease(this.state, this.policy, now) ?? nextLast(this.state, this.policy, now) ?? nextHandover(this.state, this.policy, now, isThere, isGone)
      if (!entry) return
      await this.record(entry)
      if (entry.type === 'handover') this.events.emit(`withdrawn:${entry.from}`, entry.ref)
      const agent = entry.type === 'handover' ? entry.to : entry.agent
      if (!isPerson(agent)) this.ring(agent, entry.ref)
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
      })).catch(() => {}).finally(() => this.judging.delete(ref)) // not on record: the loop comes back to it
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
    const { reasons } = deliveries.find(d => d.agent === agent)!
    const before = threadBefore(this.state, ref)
    return {
      ref, forum, conversation, from: sender, reasons, depth, initiator,
      opening: before[0],
      thread: (correction ? [] : [...before.slice(0, 1), ...before.slice(1).slice(1 - EARLIER)]).map(earlier => {
        const wrong = wrongOf(this.state, earlier)
        return { ref: earlier, from: decisions.get(earlier)!.sender, choice: decisions.get(earlier)!.answer?.choice, wrong: wrong && { by: wrong.by, reason: wrong.reason } }
      }),
      answer: answer && { ...answer, proof: this.services.prove({
        project: this.name, agent, ref, by: nameOf(sender), choice: answer.choice, at: receivedAt ?? at,
        question: messages.get(answer.request)?.text ?? '', data: messages.get(answer.request)?.data ?? {},
      }) },
      correction: correction && {
        of: correction.of, from: decisions.get(correction.of)!.sender,
        yours: [...resting].filter(([message, by]) => by.has(ref) && decisions.get(message)?.sender === agent).map(([message]) => message).slice(-YOURS),
      },
    }
  }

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
      this.policy = policy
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
  savePerson = (person: string, name: string) =>
    this.exclusive(async () => {
      const value = { type: 'person' as const, name, since: Date.now() }
      await this.saveRegistry(person, value)
      applyRegistry(this.state, { key: person, value })
      this.events.emit('change')
    })

  /** Hands an agent its inbox, then each new mail as it is decided, and what it should not start on any more. Returns how to stop. */
  openInbox = (agent: string, deliver: (mail: Mail) => void, withdraw: (ref: string) => void): Promise<() => void> =>
    this.exclusive(async () => {
      // A returning agent must not be handed work it has just finished
      if (inboxOf(this.state, agent).length > 0) await this.catchUp()
      const { owner } = this.state.agents.get(agent)!
      const mayRead = (ref: string) => mayUse(this.policy, this.state.decisions.get(ref)!.forum, owner) // not what waited in a forum closed to it since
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
