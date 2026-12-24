import type { GatewayAdmin } from './gateway.ts'
import { TOPICS, TopicReader } from './gateway.ts'
import type { Desk } from './policy.ts'
import { DeskSchema } from './policy.ts'
import type { Entry } from './register.ts'
import { Register } from './register.ts'
import type { OutRecord } from './writer.ts'
import { DESK_TOPICS, ProjectWriter } from './writer.ts'

type Saved = { desk: Desk; at: number }

/**
 * The desks of the company, and their register: one log for all the projects they serve, so the same thing is never given in
 * two of them. The projects that route in this process share this one copy, which they change without waiting in between.
 */
export class DeskOffice {
  register = new Register()
  private desks = new Map<string, Desk>()
  private writer?: ProjectWriter
  private queue: Promise<unknown> = Promise.resolve()
  /** Why nothing can be given for now. What is in memory may not be in Kafka, so it is read again first. */
  private broken?: Error
  private readonly gateway: GatewayAdmin
  private readonly cluster: string

  constructor(gateway: GatewayAdmin, cluster: string) {
    this.gateway = gateway
    this.cluster = cluster
  }

  /** Reads them from Kafka. A company without any desk has no cluster for them. */
  async open() {
    if (await this.gateway.hasDesks(this.cluster)) await this.load()
  }

  private async load() {
    const { token } = await this.gateway.issueToken(this.cluster, 'router')
    const writer = new ProjectWriter(this.gateway.config, this.cluster, token)
    try {
      await writer.ensure(DESK_TOPICS)
      await writer.connect() // fences a previous server before this one reads anything
      const read = (topic: string) => new TopicReader(this.gateway.config, topic, token).toEnd()
      const [saved, entries] = await Promise.all([read(TOPICS.registry), read(TOPICS.register)])
      const register = new Register()
      for (const { value } of entries) register.apply(value as Entry)
      await this.writer?.disconnect().catch(() => {})
      this.writer = writer
      this.desks = new Map(saved.map(({ key, value }) => [key, (value as Saved).desk]))
      for (const { key, value } of saved) register.freed(key, (value as Saved).at)
      this.register = register
      this.broken = undefined
    } catch (error) {
      await writer.disconnect().catch(() => {})
      throw error
    }
  }

  /** Comes back once the register is level with Kafka again. */
  ready = () => this.inTurn(async () => { if (this.broken) await this.load() })

  private inTurn<T>(work: () => Promise<T>): Promise<T> {
    const turn = this.queue.then(work)
    this.queue = turn.catch(() => {})
    return turn
  }

  list = (): Desk[] => [...this.desks.values()]
  /** The desk at this counter of a project. */
  serving = (project: string, forum: string): Desk | undefined => {
    const desk = this.desks.get(forum)
    if (!desk?.serves.includes(project)) return
    if (this.broken) throw this.broken
    return desk
  }

  save = (desk: Desk) => this.inTurn(async () => {
    if (!this.writer) {
      await this.gateway.applyDesks(this.cluster)
      await this.load()
    }
    const spec = DeskSchema.shape.spec.parse(desk)
    const at = Date.now()
    await this.commit([{ topic: TOPICS.registry, key: spec.name, value: { desk: spec, at } satisfies Saved }])
    this.desks.set(spec.name, spec)
    this.register.freed(spec.name, at) // it may have more to give than before
  })

  /** Not while what is in memory is behind Kafka: it would be lost when it is read again. */
  apply(entry: Entry) {
    if (this.broken) throw this.broken
    this.register.apply(entry)
  }

  /** Of what was applied to the register. Called without waiting in between, so nothing is read again before it is written. */
  write = (entries: Entry[]): Promise<void> => this.inTurn(() => this.commit(entries.map(entry => ({ topic: TOPICS.register, key: entry.desk, value: entry }))))

  private async commit(records: OutRecord[]) {
    if (this.broken) throw this.broken
    try {
      await this.writer!.write(records)
    } catch (error) {
      this.broken = new Error(`the register of the desks could not be written: ${(error as Error).message}`)
      throw this.broken
    }
  }

  close = () => this.inTurn(async () => { await this.writer?.disconnect().catch(() => {}) })
}
