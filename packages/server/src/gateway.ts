import { setTimeout as sleep } from 'node:timers/promises'
import { accountOf, identityOf } from './people.ts'
import type { Policy } from './policy.ts'
import { maskedFields } from './policy.ts'

export type GatewayConfig = {
  adminUrl: string
  recordsUrl: string
  bootstrap: string
  user: string
  password: string
  vault: { uri: string; token: string; secretKeyUri: string }
}

export const ROUTER = 'router'
/** Conduktor Console reads a project as this account. */
export const CONSOLE = 'console'
export const SENDER_HEADER = 'x-agent'
export const RECEIVED_HEADER = 'x-received-at'
export const TOPICS = { receipts: 'receipts', decisions: 'decisions', registry: 'registry', /** What was asked of the roles, and who got what. Not in a project: in the cluster of the roles. */ register: 'register' } as const
const FORUM = 'forum.'
/** A forum is a topic, a thread is a key in it, a post is a record. */
export const topicOf = (forum: string) => `${FORUM}${forum}`
export const forumOf = (topic: string): string | undefined => (topic.startsWith(FORUM) ? topic.slice(FORUM.length) : undefined)
/** Names a post by its place, e.g. legal:3-12, so whoever holds it can read it there, if they may. */
export const refOf = (forum: string, partition: number, offset: number | string) => `${forum}:${partition}-${offset}`
const LABEL = 'agent-board'
const ANY_FORUM = 'forum\\..*'
const TOKEN_SECONDS = 24 * 3600

const basic = (user: string, password: string) => `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`

const acl = (user: string, resourceType: string, name: string, operation: string, permissionType: 'ALLOW' | 'DENY' = 'ALLOW') => ({
  resourcePattern: { resourceType, name, patternType: 'LITERAL' }, principal: `User:${user}`, host: '*', operation, permissionType,
})

/** Who takes part in a project, and the forums each may use. */
export type Access = { agents: { name: string; reads: string[]; writes: string[] }[]; stopped: string[]; people: { person: string; forums: string[] }[] }

/**
 * What an agent can reach, whatever its code does. Everything absent from this list is refused by the Gateway.
 * One entry per agent rather than one for all: an account nobody registered has no rights, and Console shows each by name.
 */
const projectAcls = ({ agents, stopped, people }: Access) => [
  ...agents.flatMap(({ name, reads, writes }) => [
    ...reads.map(forum => acl(name, 'TOPIC', topicOf(forum), 'READ')),
    ...writes.map(forum => acl(name, 'TOPIC', topicOf(forum), 'WRITE')),
    acl(name, 'TOPIC', TOPICS.receipts, 'WRITE'),
  ]),
  ...stopped.map(agent => acl(agent, 'TOPIC', '*', 'ALL', 'DENY')),
  ...people.flatMap(({ person, forums }) => forums.map(forum => acl(accountOf(person), 'TOPIC', topicOf(forum), 'WRITE'))),
  ...['READ', 'WRITE', 'CREATE'].map(operation => acl(ROUTER, 'TOPIC', '*', operation)),
  acl(ROUTER, 'TRANSACTIONAL_ID', '*', 'WRITE'),
  acl(ROUTER, 'GROUP', '*', 'READ'),
  ...['READ', 'DESCRIBE_CONFIGS'].map(operation => acl(CONSOLE, 'TOPIC', '*', operation)),
  ...['DESCRIBE', 'DESCRIBE_CONFIGS'].map(operation => acl(CONSOLE, 'CLUSTER', 'kafka-cluster', operation)),
  acl(CONSOLE, 'GROUP', '*', 'DESCRIBE'),
]

export class GatewayAdmin {
  readonly config: GatewayConfig
  constructor(config: GatewayConfig) {
    this.config = config
  }

  private async call(method: string, path: string, body?: unknown): Promise<any> {
    const response = await fetch(`${this.config.adminUrl}/gateway/v2${path}`, {
      method,
      headers: { authorization: basic(this.config.user, this.config.password), 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await response.text()
    if (!response.ok) throw new Error(`Gateway refused ${method} ${path}: ${response.status} ${text}`)
    return text ? JSON.parse(text) : null
  }
  private apply = (path: string, kind: string, metadata: object, spec: object) =>
    this.call('PUT', path, { apiVersion: 'gateway/v2', kind, metadata, spec })

  private async clusters(kind: 'project' | 'roles'): Promise<string[]> {
    const clusters: any[] = await this.call('GET', '/virtual-cluster')
    return clusters.filter(c => c.metadata.labels?.[LABEL] === kind).map(c => c.metadata.name)
  }
  /** The Gateway holds the list of projects, so the server has nothing of its own to remember. */
  projects = () => this.clusters('project')
  hasRoles = async (cluster: string) => (await this.clusters('roles')).includes(cluster)

  applyAccess = (project: string, access: Access) => this.applyCluster(project, 'project', access)
  private applyCluster = (name: string, kind: 'project' | 'roles', access: Access) =>
    this.apply('/virtual-cluster', 'VirtualCluster', { name, labels: { [LABEL]: kind } }, {
      type: 'Standard', aclEnabled: true, aclMode: 'REST_API', acls: projectAcls(access),
    })

  /** Where the roles keep their register. No agent has an account here, nor any person. */
  async applyRoles(cluster: string) {
    await this.applyCluster(cluster, 'roles', { agents: [], stopped: [], people: [] })
    await this.applyStamps(cluster)
  }

  /** Every record says who wrote it, and is signed: one that comes from behind the Gateway is not read. */
  private async applyStamps(project: string) {
    const interceptor = this.interceptorIn(project), { uri, token, secretKeyUri } = this.config.vault
    const keyProviderConfig = { vault: { uri, type: 'TOKEN', token } }
    // failOnError: a record the Gateway cannot stamp must be refused, or the sender's own header would go through
    await interceptor('stamp', 'DynamicHeaderInjectionPlugin', {
      topic: '.*', target: 'PRODUCE', overrideIfExists: true, failOnError: true,
      headers: { [SENDER_HEADER]: '{{user}}', [RECEIVED_HEADER]: '{{timestampMillis}}' },
    })
    await interceptor('sign', 'integrity.ProduceIntegrityPolicyPlugin', { topic: '.*', secretKeyUri, keyProviderConfig })
    await interceptor('verify', 'integrity.FetchIntegrityPolicyPlugin', { topic: '.*', missingSignaturePolicy: 'SKIP', keyProviderConfig })
  }

  private interceptorIn = (project: string) => (name: string, pluginClass: string, config: object) =>
    this.apply('/interceptor', 'Interceptor', { name: `${project}-${name}`, scope: { vCluster: project } }, {
      pluginClass: `io.conduktor.gateway.interceptor.${pluginClass}`, priority: 10, config,
    })

  async applyInterceptors(policy: Policy) {
    const { project } = policy, interceptor = this.interceptorIn(project)
    await this.applyStamps(project)
    // Reads a field of the message to refuse what is not JSON with an id, before it is in a forum: every reader can rely on it
    await interceptor('shape', 'DynamicHeaderInjectionPlugin', {
      topic: ANY_FORUM, target: 'PRODUCE', overrideIfExists: true, failOnError: true, headers: { 'x-message-id': '{{record.value.id}}' },
    })
    const fields = maskedFields(policy).map(field => `data.${field}`)
    if (fields.length > 0)
      await interceptor('mask', 'FieldLevelDataMaskingPlugin', {
        topic: ANY_FORUM, errorPolicy: 'fail_fetch', policies: [{ name: 'pii', rule: { type: 'MASK_ALL' }, fields }],
      })
    else await this.call('DELETE', `/interceptor/${project}-mask`, { vCluster: project }).catch(ignoreMissing)
  }

  /** One service account per agent: this is the identity the Gateway stamps on every message. */
  async issueToken(project: string, name: string, seconds = TOKEN_SECONDS): Promise<{ token: string; expiresAt: number }> {
    await this.apply('/service-account', 'GatewayServiceAccount', { name, vCluster: project }, { type: 'LOCAL' })
    const { token } = await this.call('POST', '/token', { vCluster: project, username: name, lifeTimeSeconds: seconds })
    return { token, expiresAt: Date.now() + seconds * 1000 }
  }
}

/** Writes one post as a person, with their own Gateway account. */
export async function writeAs(config: GatewayConfig, account: string, token: string, forum: string, conversation: string, body: object): Promise<string> {
  const response = await fetch(`${config.recordsUrl}/gateway/v2/topics/${topicOf(forum)}/records`, {
    method: 'POST',
    headers: { authorization: basic(account, token), 'content-type': 'application/json' },
    body: JSON.stringify({ key: { type: 'STRING', data: conversation }, value: { type: 'JSON', data: body } }),
  })
  const result: any = await response.json()
  // The outcome of the record is in the body, under an HTTP 200
  if (!response.ok || result.errorCode !== 200) throw new Error(`Gateway refused what ${account} wrote: ${result.message ?? result.title}`)
  return refOf(forum, result.partitionId, result.offset)
}

const ignoreMissing = (error: Error) => {
  if (!/ 404 /.test(error.message)) throw error
}

export type LogRecord = { partition: number; offset: number; ref: string; key: string; value: unknown; sender: string; at: number }

/** Reads a topic to its end, then on from there, over the Gateway's records API: no consumer group, the position is a cursor. */
export class TopicReader {
  private cursor?: string
  private readonly url: string
  private readonly authorization: string
  private readonly topic: string

  constructor(config: GatewayConfig, topic: string, token: string) {
    this.topic = topic
    this.url = `${config.recordsUrl}/gateway/v2/topics/${topic}/records`
    this.authorization = basic(ROUTER, token)
  }

  async page(): Promise<{ records: LogRecord[]; hasMore: boolean }> {
    const query = new URLSearchParams({ maxRecords: '500', ...(this.cursor ? { cursor: this.cursor } : { position: 'earliest' }) })
    const read = () => fetch(`${this.url}?${query}`, { headers: { authorization: this.authorization } })
    let response = await read()
    // 429: the records API is out of memory for new calls. 503: Kafka did not answer in time. 404: the topic was just created, and
    // the Gateway does not see it yet. All three pass.
    for (let attempt = 0; attempt < 8 && [404, 429, 503].includes(response.status); attempt++) {
      await sleep(Math.min(100 * 2 ** attempt, 3000) * (0.5 + Math.random() / 2))
      response = await read()
    }
    if (!response.ok) throw new Error(`Gateway refused a read: ${response.status} ${await response.text()}`)
    const page: any = await response.json()
    this.cursor = page.cursor
    const records: LogRecord[] = page.records.map((r: any) => {
      const headers = Object.fromEntries((r.headers ?? []).map((h: any) => [h.name, Buffer.from(h.value ?? '', 'base64').toString()]))
      return {
        partition: r.partitionId, offset: r.offset, ref: refOf(this.topic, r.partitionId, r.offset), key: r.key?.data ?? '', value: r.value?.data ?? null,
        sender: identityOf(headers[SENDER_HEADER] ?? ''), at: Number(headers[RECEIVED_HEADER]),
      }
    })
    return { records, hasMore: page.hasMore }
  }

  async toEnd(): Promise<LogRecord[]> {
    const all: LogRecord[] = []
    for (let more = true; more; ) {
      const { records, hasMore } = await this.page()
      all.push(...records)
      more = hasMore
    }
    return all
  }
}
