import type { GatewayAdmin } from './gateway.ts'
import { TOPICS, TopicReader } from './gateway.ts'
import type { Role } from './policy.ts'
import { RoleSchema } from './policy.ts'
import type { Entry } from './register.ts'
import { Register } from './register.ts'
import type { OutRecord } from './writer.ts'
import { ProjectWriter, ROLE_TOPICS } from './writer.ts'

/** `filed`: as its file says. People change a role on the board as well, and to apply the same file again does not undo that. */
type Saved = { role: Role; filed: Role; at: number }
/** Somebody changed what a role is or may do. `what`: each thing that is not the same any more. */
export type Change = { type: 'change'; role: string; at: number; by: string; what: { field: string; from?: unknown; to?: unknown }[] }

/** What differs between two versions of a role, each matter by itself. */
export function differences(before: Role | undefined, after: Role): Change['what'] {
  const flat = (role: Role | undefined): Record<string, unknown> => {
    if (!role) return {}
    const { name: _, decides, ...rest } = role
    return { ...rest, ...Object.fromEntries(Object.entries(decides).flatMap(([matter, rules]) => Object.entries(rules).map(([k, v]) => [`${matter}.${k}`, v]))) }
  }
  const old = flat(before), now = flat(after)
  return [...new Set([...Object.keys(old), ...Object.keys(now)])].filter(k => JSON.stringify(old[k]) !== JSON.stringify(now[k])).map(field => ({ field, from: old[field], to: now[field] }))
}

/**
 * The roles of the company, and their register: one log for all the projects they serve, so the same thing is never given in
 * two of them. The projects that route in this process share this one copy, which they change without waiting in between.
 */
export class RoleOffice {
  private saved = new Map<string, Saved>()
  private byName = new Map<string, Role>()
  private folded = new Register()
  private history: Change[] = []
  private writer?: ProjectWriter
  private queue: Promise<unknown> = Promise.resolve()
  /** Why nothing can be given for now. What is in memory may not be in Kafka, so it is read again first. */
  private broken?: Error
  private readonly gateway: GatewayAdmin
  readonly cluster: string
  /** Counts the changes to the roles. */
  version = 0

  constructor(gateway: GatewayAdmin, cluster: string) {
    this.gateway = gateway
    this.cluster = cluster
  }

  /** Reads them from Kafka. A company without any role has no cluster for them. */
  async open() {
    if (await this.gateway.hasRoles(this.cluster)) await this.load()
  }

  private async load() {
    const { token } = await this.gateway.issueToken(this.cluster, 'router')
    const writer = new ProjectWriter(this.gateway.config, this.cluster, token)
    try {
      await writer.ensure(ROLE_TOPICS)
      await writer.connect() // fences a previous server before this one reads anything
      const read = (topic: string) => new TopicReader(this.gateway.config, topic, token).toEnd()
      const [saved, log] = await Promise.all([read(TOPICS.registry), read(TOPICS.register)])
      const register = new Register(), history: Change[] = []
      for (const { value } of log) if ((value as Change).type === 'change') history.push(value as Change); else register.apply(value as Entry)
      await this.writer?.disconnect().catch(() => {})
      this.writer = writer
      this.know(new Map(saved.map(({ key, value }) => [key, value as Saved])))
      for (const [name, { at }] of this.saved) register.freed(name, at)
      this.folded = register
      this.history = history
      this.broken = undefined
    } catch (error) {
      await writer.disconnect().catch(() => {})
      throw error
    }
  }

  private know(saved: Map<string, Saved>) {
    this.saved = saved
    this.byName = new Map([...saved].map(([name, { role }]) => [name, role]))
  }

  /** Comes back once the register is level with Kafka again. */
  ready = () => this.inTurn(async () => { if (this.broken) await this.load() })

  private inTurn<T>(work: () => Promise<T>): Promise<T> {
    const turn = this.queue.then(work)
    this.queue = turn.catch(() => {})
    return turn
  }

  get roles(): ReadonlyMap<string, Role> {
    return this.byName
  }
  /** Not while what is in memory is behind Kafka. */
  get register(): Register {
    if (this.broken) throw this.broken
    return this.folded
  }
  /** Whether what one reads from it can be trusted right now. */
  get isBroken(): boolean {
    return this.broken !== undefined
  }
  /** To show it: what is behind is still better than nothing. */
  get shown(): Register {
    return this.folded
  }
  filed = (name: string): Role | undefined => this.saved.get(name)?.filed
  changes = (name: string): Change[] => this.history.filter(c => c.role === name)

  /** `filed`: this is what its file says. Otherwise a person changed it on the board. */
  save = (role: Role, by: string, filed = this.filed(role.name)) => this.inTurn(async () => {
    if (!this.writer) {
      await this.gateway.applyRoles(this.cluster)
      await this.load()
    }
    const spec = RoleSchema.shape.spec.parse(role), at = Date.now()
    const saved: Saved = { role: spec, filed: filed ?? spec, at }, what = differences(this.byName.get(spec.name), spec)
    const change: Change = { type: 'change', role: spec.name, at, by, what }
    await this.commit([{ topic: TOPICS.registry, key: spec.name, value: saved }, ...(what.length > 0 ? [{ topic: TOPICS.register, key: spec.name, value: change }] : [])])
    this.know(new Map([...this.saved, [spec.name, saved]]))
    if (what.length > 0) this.history.push(change)
    this.version++
    this.folded.freed(spec.name, at) // it may have more to give than before
  })

  apply = (entry: Entry) => this.register.apply(entry)

  /** Of what was applied to the register. Called without waiting in between, so nothing is read again before it is written. */
  write = (entries: Entry[]): Promise<void> => this.inTurn(() => this.commit(entries.map(entry => ({ topic: TOPICS.register, key: entry.role, value: entry }))))

  private async commit(records: OutRecord[]) {
    if (this.broken) throw this.broken
    try {
      await this.writer!.write(records)
    } catch (error) {
      this.broken = new Error(`the register of the roles could not be written: ${(error as Error).message}`)
      throw this.broken
    }
  }

  close = () => this.inTurn(async () => { await this.writer?.disconnect().catch(() => {}) })
}
