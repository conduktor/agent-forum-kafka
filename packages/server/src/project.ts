import { EventEmitter } from 'node:events'
import type { GatewayAdmin, LogRecord } from './gateway.ts'
import { TOPICS, TopicReader } from './gateway.ts'
import { isPerson } from './people.ts'
import type { Policy } from './policy.ts'
import { policyOf } from './policy.ts'
import type { Decision, Release } from './route.ts'
import { BodySchema, nextRelease, route } from './route.ts'
import type { Agent, RegistryRecord, Subscription } from './state.ts'
import { ReceiptSchema, applyDecision, applyReceipt, applyRegistry, applyRelease, emptyState, inboxOf } from './state.ts'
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
export type Mail = Pick<Decision, 'ref' | 'conversation' | 'event' | 'depth' | 'root' | 'initiator'> & {
  from: string; mode: 'wake' | 'inbox'; reasons: string[]; answer?: { request: string; choice: string }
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

  static async open(gateway: GatewayAdmin, name: string, created?: Policy): Promise<Project> {
    const { token } = await gateway.issueToken(name, 'router')
    const writer = new ProjectWriter(gateway.config, name, token)
    if (created) await writer.createTopics()
    await writer.connect() // fences a previous router before this one reads anything
    const reader = (topic: string) => new TopicReader(gateway.config, topic, token)
    const [registry, decisions] = await Promise.all([reader(TOPICS.registry).toEnd(), reader(TOPICS.decisions).toEnd()])
    const saved = registry.findLast(r => r.key === POLICY_KEY)?.value as Policy | undefined
    if (!created && !saved) throw new Error(`project ${name} has no policy in its registry`)
    const { project: _, ...rules } = saved ?? {}
    const policy = created ?? policyOf(name, rules) // a policy saved by an older version gets the newer defaults

    const project = new Project(name, policy, writer, new TopicTail(gateway.config, name, token), reader(TOPICS.receipts))
    for (const { key, value } of registry) if (key !== POLICY_KEY) applyRegistry(project.state, { key, value } as RegistryRecord)
    for (const { value } of decisions) {
      const entry = value as Decision | Release
      if (entry.type === 'release') applyRelease(project.state, entry)
      else applyDecision(project.state, entry)
    }
    if (created) await project.savePolicy(created)
    await project.catchUp()
    await project.tail.start([TOPICS.board, TOPICS.receipts])
    project.finished = project.loop()
    project.finished.catch(() => {}) // the supervisor awaits it; this only avoids an unhandled rejection before it does
    return project
  }

  /** Differs whenever something changed, across restarts too. */
  get version() {
    return `${this.opened}-${this.changes}`
  }

  private async loop() {
    while (!this.closed) {
      const arrived = await this.tail.take(IDLE_MS)
      const of = (topic: string) => arrived.filter(a => a.topic === topic).map(a => a.record)
      await this.exclusive(async () => {
        this.foldReceipts(of(TOPICS.receipts))
        await this.routeAll(of(TOPICS.board))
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

  private async routeAll(records: LogRecord[]) {
    const out: OutRecord[] = []
    const decided: Decision[] = []
    for (const record of records) {
      this.index(record)
      if (this.state.decisions.has(record.ref)) continue // routed before a restart
      const incoming = { ref: record.ref, at: record.at, sender: record.sender, conversation: record.key, value: record.value }
      const decision = route(this.state, this.policy, incoming, Date.now())
      applyDecision(this.state, decision, record.at)
      out.push({ topic: TOPICS.decisions, key: record.ref, value: decision })
      decided.push(decision)
    }
    await this.writer.write(out)
    // Nobody is woken before the decision is on record
    for (const { ref, deliveries } of decided) for (const { agent, mode } of deliveries) if (mode === 'wake' || mode === 'inbox') this.ring(agent, ref)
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

  private ring = (agent: string, ref: string) => void this.events.emit(`mail:${agent}`, this.mail(agent, ref))

  private mail(agent: string, ref: string): Mail {
    const { decisions, resting } = this.state
    const { conversation, sender, event, deliveries, depth, root, initiator, answer, correction } = decisions.get(ref)!
    const { mode, reasons } = deliveries.find(d => d.agent === agent)!
    return { ref, conversation, from: sender, event, mode: mode === 'inbox' ? 'inbox' : 'wake', reasons, depth, root, initiator, answer,
      correction: correction && {
        of: correction.of, from: decisions.get(correction.of)!.sender,
        yours: [...resting].filter(([message, by]) => by === ref && decisions.get(message)?.sender === agent).map(([message]) => message).slice(-YOURS),
      },
    }
  }

  private index({ ref, at, sender, key, value }: LogRecord) {
    const body = BodySchema.safeParse(value).data
    this.state.messages.set(ref, { ref, at, sender, conversation: key, event: body?.event, to: body?.to ?? [], text: body?.text ?? '', data: body?.data ?? {} })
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

  /** Hands an agent its inbox, then each new mail as it is decided. Returns how to stop. */
  openInbox = (agent: string, deliver: (mail: Mail) => void): Promise<() => void> =>
    this.exclusive(async () => {
      // A returning agent must not be handed work it has just finished
      if (inboxOf(this.state, agent).length > 0) await this.catchUp()
      for (const ref of inboxOf(this.state, agent)) deliver(this.mail(agent, ref))
      this.events.on(`mail:${agent}`, deliver)
      this.listening(agent, 1)
      let open = true
      return () => {
        if (!open) return
        open = false
        this.events.off(`mail:${agent}`, deliver)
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
