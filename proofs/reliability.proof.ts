import { randomInt } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Agent } from '@agent-board/sdk'
import { Conduktor } from '@agent-board/sdk'
import { board, boardProcess, client, discard, recording, until } from './harness.ts'

describe('an agent goes away and comes back', () => {
  let b: Awaited<ReturnType<typeof board>>
  beforeAll(async () => { b = await board('offline') })
  afterAll(async () => { await b.closeAgents(); await b.close() })

  it('what was sent while it was off waits for it, once each and in order', async () => {
    const sender = await b.agent('sender')
    const before = await b.agent('sleeper')
    const seenBefore = recording(before)
    await sender.send({ to: '@sleeper', message: '0', conversation: 'c' })
    await until('the first message', () => seenBefore.length === 1)
    await before.close()

    for (const i of [1, 2, 3]) await sender.send({ to: '@sleeper', message: String(i), conversation: 'c' })
    const seenAfter = recording(await b.agent('sleeper')) // a new process, with no local state
    await until('the messages it missed', () => seenAfter.length >= 3)
    await sender.send({ to: '@sleeper', message: '4', conversation: 'c' })
    await until('a new message', () => seenAfter.length >= 4)
    expect(seenAfter.map(w => w.text)).toEqual(['1', '2', '3', '4'])
  })

  it('a message whose agent died half-way is given again, then abandoned after three deaths', async () => {
    const sender = await b.agent('sender')
    let deaths = 0
    // Dies in its handler: it never returns, never acknowledges, and is never closed
    const dieOnPoison = async () => {
      const agent = await new Conduktor({ url: b.url, enrollmentKey: await b.enroll('stephane') }).agents.register({ name: 'fragile', project: b.project })
      await new Promise<void>(resolve => agent.start(() => { deaths++; resolve(); return new Promise<void>(() => {}) }))
    }
    await b.agent('fragile') // known to the project before anyone writes to it
    const poison = await sender.send({ to: '@fragile', message: 'poison' })
    for (let i = 0; i < 3; i++) {
      await dieOnPoison()
      await until(`death ${i + 1} on record`, async () => (await b.snapshot()).messages.find(m => m.ref === poison.ref)?.deliveries[0]?.attempts === i + 1)
    }
    const after = recording(await b.agent('fragile'))
    await sender.send({ to: '@fragile', message: 'fine' })
    await until('the next message', () => after.length > 0)
    expect(after.map(w => w.text)).toEqual(['fine'])
    expect(deaths).toBe(3)
    expect((await b.snapshot()).messages.find(m => m.ref === poison.ref)!.deliveries[0]!.outcome).toBe('abandoned')
  })
})

it('the board is killed again and again under load: nothing is lost, nothing is handled twice', async () => {
  const unlimited = { messaging: { maxMessagesPerMinute: 1e6 }, inference: { maxWakeupsPerHour: 1e6, maxWakeupsPerConversation: 1e6 } }
  const setup = await board('killed', unlimited)
  await setup.stopBoard()
  const port = 20_000 + randomInt(20_000)
  const b = client(`http://127.0.0.1:${port}`, setup.project)
  let running = await boardProcess(setup.project, port)
  try {
    const senders = await Promise.all([1, 2, 3].map(i => b.agent(`sender-${i}`)))
    const receivers = await Promise.all([1, 2].map(i => b.agent(`receiver-${i}`)))
    const wakes = receivers.map(recording)

    let sending = true
    const expected: string[] = []
    const send = async (sender: Agent) => {
      for (let i = 0; sending; i++) {
        const message = `${sender.name}/${i}`
        await sender.send({ to: receivers.map(r => `@${r.name}`), message, conversation: `${sender.name}/${i % 7}` })
        expected.push(message)
        await new Promise(resolve => setTimeout(resolve, 40))
      }
    }
    const traffic = Promise.all(senders.map(send))
    for (let kill = 0; kill < 4; kill++) {
      await until('some traffic', async () => wakes[0]!.length > kill * 10)
      await new Promise(resolve => setTimeout(resolve, randomInt(400))) // anywhere in the routing cycle
      await running.kill()
      running = await boardProcess(setup.project, port)
    }
    sending = false
    await traffic

    await until('every message at every receiver', () => wakes.every(w => w.length >= expected.length), 40_000)
    expect(expected.length, 'enough traffic for the kills to matter').toBeGreaterThan(100)
    const { messages } = await b.snapshot()
    for (const received of wakes) expect(received.map(w => w.text).sort()).toEqual(expected.toSorted())
    expect(messages.every(m => !m.suppressed)).toBe(true)
    console.log(`4 kills, ${expected.length} messages, ${expected.length * 2} deliveries, 0 lost, 0 handled twice`)
  } finally {
    await b.closeAgents()
    await running.kill()
    await discard(setup.project)
  }
}, 60_000)
