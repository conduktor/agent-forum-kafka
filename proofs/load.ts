/**
 * How many agents one Gateway and one router carry on this machine: `node proofs/load.ts [agents...]`.
 * Agents do no inference. Each sends one message a second to three others, picked at random.
 */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { Agent } from '@agent-board/sdk'
import { board, until } from './harness.ts'

const SECONDS = 8
const RECIPIENTS = 3
const unlimited = { messaging: { maxMessagesPerMinute: 1e6 }, inference: { maxWakeupsPerHour: 1e6, maxWakeupsPerConversation: 1e6 } }
const quantile = (sorted: number[], q: number) => Math.round(sorted[Math.floor(sorted.length * q)] ?? NaN)
const gatewayUse = async () => (await promisify(execFile)('docker', ['stats', '--no-stream', '--format', '{{.CPUPerc}} {{.MemUsage}}', 'agent-board-gateway-1'])).stdout.trim()

for (const count of process.argv.slice(2).map(Number)) {
  const b = await board('load', unlimited)
  const agents: Agent[] = []
  for (let i = 0; i < count; i += 10) agents.push(...(await Promise.all(Array.from({ length: Math.min(10, count - i) }, (_, j) => b.agent(`agent-${i + j}`)))))

  const latencies: number[] = []
  let failures = 0
  for (const agent of agents) agent.start(wake => void latencies.push(Date.now() - Number(wake.text)))
  await new Promise(resolve => setTimeout(resolve, 2000)) // let idle polling settle
  const idle = await gatewayUse()

  let sent = 0
  const end = Date.now() + SECONDS * 1000
  const work = Promise.all(agents.map(async (agent, i) => {
    await new Promise(resolve => setTimeout(resolve, (i / count) * 1000))
    while (Date.now() < end) {
      const next = Date.now() + 1000
      const to = Array.from({ length: RECIPIENTS }, (_, k) => `@agent-${(i + 1 + k + Math.floor(Math.random() * (count - RECIPIENTS))) % count}`)
      await agent.send({ to, message: String(Date.now()) }).then(() => sent++, () => failures++)
      await new Promise(resolve => setTimeout(resolve, Math.max(0, next - Date.now())))
    }
  }))
  await new Promise(resolve => setTimeout(resolve, 2000))
  const cpu = process.cpuUsage()
  const from = performance.now()
  const busy = await gatewayUse()
  await work
  const { user, system } = process.cpuUsage(cpu)
  const processCpu = `${Math.round((user + system) / 10 / (performance.now() - from))}%`
  const onTime = latencies.length
  const { state } = b.platform.project(b.project)
  await until('the router to catch up', () => state.decisions.size >= sent, 30_000)
  const deliveries = [...state.decisions.values()].reduce((n, d) => n + d.deliveries.length, 0)
  await until('every delivery', () => latencies.length >= deliveries, 30_000).catch(() => {})
  latencies.sort((x, y) => x - y)
  console.log(JSON.stringify({
    agents: count, sentPerSecond: Math.round(sent / SECONDS), deliveriesPerSecond: Math.round(deliveries / SECONDS), received: `${latencies.length}/${deliveries}`,
    lateAtEnd: deliveries - onTime, latencyMs: { p50: quantile(latencies, 0.5), p95: quantile(latencies, 0.95), max: quantile(latencies, 0.9999) }, failures, gateway: { idle, busy }, thisProcess: processCpu,
  }))
  await b.closeAgents()
  await b.close()
}
process.exit(0)
