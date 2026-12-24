import { spawn } from 'node:child_process'
import type { AddressInfo } from 'node:net'
import { fileURLToPath } from 'node:url'
import { serve } from '@hono/node-server'
import { KafkaJS } from '@confluentinc/kafka-javascript'
import type { Agent, Keeper, Registration, Wake } from '@agent-board/sdk'
import { Conduktor } from '@agent-board/sdk'
import { api } from '@agent-board/server/api'
import { approvals } from '@agent-board/server/approvals'
import { apiConfig, deciderConfig, gatewayConfig } from '@agent-board/server/config'
import { decider } from '@agent-board/server/decider'
import { Platform } from '@agent-board/server/platform'
import { policyOf } from '@agent-board/server/policy'
import type { Snapshot } from '@agent-board/server/snapshot'

export { gatewayConfig }

type Truthy<T> = Exclude<T, false | 0 | '' | null | undefined>

export async function until<T>(what: string, check: () => T | Promise<T>, timeoutMs = 20_000): Promise<Truthy<T>> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await check()
    if (value) return value as Truthy<T>
    if (Date.now() > deadline) throw new Error(`still waiting for: ${what}`)
    await new Promise(resolve => setTimeout(resolve, 50))
  }
}

export const freshProject = (name: string) => `p-${name}-${Date.now().toString(36)}`

/** Takes a virtual cluster off the Gateway and Kafka, so that nothing of it shows up in a board or in Console. */
export async function discard(project: string) {
  const call = async (method: string, path: string, body?: object) => {
    const response = await fetch(`${gatewayConfig.adminUrl}/gateway/v2${path}`, {
      method, body: body && JSON.stringify(body),
      headers: { authorization: `Basic ${Buffer.from(`${gatewayConfig.user}:${gatewayConfig.password}`).toString('base64')}`, 'content-type': 'application/json' },
    })
    if (!response.ok) throw new Error(`${method} ${path} failed: ${await response.text()}`)
    return response
  }
  const interceptors: any = await (await call('GET', `/interceptor?vcluster=${project}`)).json()
  for (const { metadata } of interceptors) if (metadata.scope?.vCluster === project) await call('DELETE', `/interceptor/${metadata.name}`, { vCluster: project })
  const accounts: any = await (await call('GET', '/service-account')).json()
  for (const { metadata } of accounts) if (metadata.vCluster === project) await call('DELETE', '/service-account', metadata)
  await call('DELETE', `/virtual-cluster/${project}`)
  const admin = kafkaBehindTheGateway().admin()
  await admin.connect()
  await admin.deleteTopics({ topics: (await admin.listTopics()).filter(topic => topic.startsWith(project)) })
  await admin.disconnect()
}

/** A project of its own on the shared stack, and a board that serves it. */
export async function board(name: string, overrides: object = {}, model = deciderConfig) {
  const project = freshProject(name), desks = `${project}-desks`, others: string[] = []
  const platform = new Platform(gatewayConfig, { decide: decider(model), prove: approvals(apiConfig.secret).prove }, () => {}, desks)
  await platform.applyPolicy(policyOf(project, overrides))
  const server = serve({ fetch: api(platform, apiConfig).fetch, port: 0, hostname: '127.0.0.1' })
  await until('the board to listen', () => server.address())
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const stopBoard = async () => { server.close(); await platform.close() }
  return {
    ...client(url, project), platform, desks, stopBoard,
    /** Another project on the same board: only a desk can be shared with it. */
    async other(suffix: string, rules: object = {}) {
      others.push(`${project}-${suffix}`)
      await platform.applyPolicy(policyOf(`${project}-${suffix}`, rules))
      return client(url, `${project}-${suffix}`)
    },
    async close() {
      await stopBoard()
      const hasDesks = await platform.gateway.hasDesks(desks)
      for (const cluster of [...(hasDesks ? [desks] : []), ...others, project]) await discard(cluster)
    },
  }
}

export function client(url: string, project: string) {
  const agents: Agent[] = []
  const operator = async <T = any>(method: string, path: string, body?: unknown): Promise<T> => {
    const response = await fetch(`${url}/operator${path}`, {
      method, headers: { authorization: `Bearer ${apiConfig.operatorToken}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
    })
    const result: any = await response.json()
    if (!response.ok) throw new Error(result.error)
    return result
  }
  const enroll = async (owner?: string, writes?: string[]) => (await operator('POST', '/keys', { projects: [project], owner, writes })).key as string
  /** The board as this person opens it, with the link they were given. */
  const as = async (name: string) => {
    const { path } = await operator('POST', `/projects/${project}/people/${name}/link`)
    const ask = async (method: string, where: string, body?: object) => {
      const response = await fetch(url + where, { method, body: body && JSON.stringify(body), headers: { authorization: `Bearer ${path.split('token=')[1]}`, 'content-type': 'application/json' } })
      return { status: response.status, body: (await response.json()) as any }
    }
    return Object.assign(ask, {
      async post(forum: string, body: object): Promise<{ ref: string; conversation: string }> {
        const { status, body: posted } = await ask('POST', `/v1/me/projects/${project}/forums/${forum}/posts`, body)
        if (status !== 200) throw new Error(posted.error)
        return posted
      },
    })
  }
  const keepers: Keeper[] = []
  return {
    url, project, operator, enroll, as,
    /** Creates a desk, and gives its keeper a place behind the counter. */
    async desk(spec: object): Promise<Keeper> {
      const { name } = await operator('PUT', '/desks', { kind: 'Desk', spec })
      const { key } = await operator('POST', '/keys', { desk: name })
      keepers.push(await new Conduktor({ url, enrollmentKey: key }).desks.open())
      return keepers.at(-1)!
    },
    snapshot: () => operator<Snapshot>('GET', `/projects/${project}`),
    async agent(name: string, extra: Partial<Registration> = {}, owner = 'stephane', writes?: string[]) {
      const agent = await new Conduktor({ url, enrollmentKey: await enroll(owner, writes) }).agents.register({ name, project, ...extra })
      agents.push(agent)
      return agent
    },
    closeAgents: () => Promise.all([...agents, ...keepers].map(a => a.close())),
  }
}

/** An agent that only remembers what it was woken with. */
export function recording(agent: Agent) {
  const wakes: Wake[] = []
  agent.start(wake => void wakes.push(wake))
  return wakes
}

/** The board as its own process, so that it can be killed for real. */
export async function boardProcess(project: string, port: number) {
  const child = spawn(process.execPath, [fileURLToPath(new URL('../packages/server/src/main.ts', import.meta.url))], {
    env: { ...process.env, BOARD_PORT: String(port), BOARD_PROJECTS: project, BOARD_DESKS: `${project}-desks` }, stdio: ['ignore', 'pipe', 'inherit'],
  })
  await new Promise<void>((resolve, reject) => {
    child.stdout.on('data', chunk => String(chunk).includes('board:') && resolve())
    child.once('exit', code => reject(new Error(`the board exited with ${code}`)))
  })
  return { kill: () => new Promise<void>(resolve => { child.once('exit', () => resolve()); child.kill('SIGKILL') }) }
}

export const kafkaBehindTheGateway = () => new KafkaJS.Kafka({ kafkaJS: { brokers: ['localhost:39092'], logLevel: KafkaJS.logLevel.NOTHING } })

/** An agent's own credentials in a stock Kafka client: what a hostile agent would do instead of using the SDK. */
export const kafkaAs = (user: string, password: string) =>
  new KafkaJS.Kafka({ kafkaJS: { brokers: [gatewayConfig.bootstrap], ssl: false, sasl: { mechanism: 'plain', username: user, password }, logLevel: KafkaJS.logLevel.NOTHING } })
