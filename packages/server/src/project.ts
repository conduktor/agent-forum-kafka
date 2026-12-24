import { EventEmitter } from 'node:events'
import type { GatewayAdmin, LogRecord } from './gateway.ts'
import { forumOf, TOPICS, TopicReader } from './gateway.ts'
import { isPerson } from './people.ts'
import type { Policy } from './policy.ts'
import { mayUse, policyOf } from './policy.ts'
import type { Decision, Release } from './route.ts'
import { BodySchema, nextRelease, route } from './route.ts'
import type { Agent, RegistryRecord, Subscription } from './state.ts'
import { ReceiptSchema, applyDecision, applyReceipt, applyRegistry, applyRelease, emptyState, inboxOf, outcomeOf, threadKey } from './state.ts'
import { TopicTail } from './tail.ts'
import type { OutRecord } from './writer.ts'
import { ProjectWriter } from './writer.ts'

/** How long the loop waits for a message before it looks at held wake-ups again. */
const IDLE_MS = 500
const POLICY_KEY = 'policy'
/** How many of its own messages an agent is reminded of when it has to correct them. */
const YOURS = 20
const agentKey = (name: string) => `agent/${name}`

/** A pointer, not the content: the agent reads the message itself, so the Gateway checks its rights again at that moment. */
export type Mail = Pick<Decision, 'ref' | 'forum' | 'conversation' | 'event' | 'depth' | 'initiator'> & {
  from: string; mode: 'wake' | 'inbox'; reasons: string[]; answer?: { request: string; choice: string }
  /** The post that opened the thread, when it is not this one. */
  opening?: string
  /** The message marked as wrong, who wrote it, and what this agent wrote because of it. */
  correction?: { of: string; from: string; yours: string[] }
}

/**
 * One project: its state, folded from Kafka, and the single loop that routes its messages.
 * Any failure ends the loop. The supervisor then opens the project again, from Kafka.
 */
export class Project {
  readonly name: string
  readonly state = emptyState()
  /** Agents whose process is listening right now. The only thing here that does not come from Kafka. */
  readonly connected = new Map<string, number>()
  readonly events = new EventEmitter()
  policy: Policy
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

  private constructor(name: string, policy: Policy, writer: ProjectWriter, tail: TopicTail, receipts: TopicReader) {
    this.name = name
    this.policy = policy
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

  static async open(gateway: GatewayAdmin, name: string, created?: Policy): Promise<Project> {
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
      const project = new Project(name, policy, writer, tail, reader(TOPICS.receipts))
      for (const { key, value } of registry) if (key !== POLICY_KEY) applyRegistry(project.state, { key, value } as RegistryRecord)
      for (const { value } of decisions) {
        const entry = value as Decision | Release
        if (entry.type === 'release') applyRelease(project.state, entry)
        else applyDecision(project.state, entry)
      }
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
        await this.releaseHeld()
      })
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
      applyDecision(this.state, decision)
      out.push({ topic: TOPICS.decisions, key: record.ref, value: decision })
      decided.push(decision)
    }
    await this.writer.write(out)
    // Nobody is woken before the decision is on record
    for (const { ref, deliveries, correction } of decided) {
      for (const { agent, mode } of deliveries) if (mode === 'wake' || mode === 'inbox') this.ring(agent, ref)
      if (correction) this.follow(correction.of)
    }
    if (out.length > 0) this.events.emit('change')
  }

  private async releaseHeld() {
    for (let release; (release = nextRelease(this.state, this.policy, Date.now())); ) {
      applyRelease(this.state, release)
      await this.writer.write([{ topic: TOPICS.decisions, key: release.ref, value: release }])
      if (!isPerson(release.agent)) this.ring(release.agent, release.ref)
      this.events.emit('change')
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
    const { decisions, resting, threads } = this.state
    const { forum, conversation, sender, event, deliveries, depth, initiator, answer, correction } = decisions.get(ref)!
    const { mode, reasons } = deliveries.find(d => d.agent === agent)!
    const opening = threads.get(threadKey(forum, conversation))
    return { ref, forum, conversation, opening: opening === ref ? undefined : opening, from: sender, event, mode: mode === 'inbox' ? 'inbox' : 'wake', reasons, depth, initiator, answer,
      correction: correction && {
        of: correction.of, from: decisions.get(correction.of)!.sender,
        yours: [...resting].filter(([message, by]) => by.has(ref) && decisions.get(message)?.sender === agent).map(([message]) => message).slice(-YOURS),
      },
    }
  }

  private index({ ref, forum, at, sender, key, value }: LogRecord & { forum: string }) {
    const body = BodySchema.safeParse(value).data
    this.state.messages.set(ref, { ref, forum, at, sender, conversation: key, title: body?.title, event: body?.event, to: body?.to ?? [], text: body?.text ?? '', data: body?.data ?? {} })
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

  saveSubscription = (subscription: Subscription) =>
    this.exclusive(async () => {
      const key = `subscription/${subscription.agent}/${subscription.id}`
      await this.saveRegistry(key, { type: 'subscription', ...subscription })
      applyRegistry(this.state, { key, value: { type: 'subscription', ...subscription } })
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
    else this.connected.delete(agent)
    this.events.emit('change')
  }

  async close() {
    this.closed = true
    await this.finished.catch(() => {})
    await this.tail.stop().catch(() => {})
    await this.writer.disconnect().catch(() => {})
  }
}
