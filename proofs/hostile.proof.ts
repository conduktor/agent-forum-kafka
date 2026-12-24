import { afterAll, beforeAll, expect, it } from 'vitest'
import { board, kafkaAs, recording, until } from './harness.ts'

let b: Awaited<ReturnType<typeof board>>
let mallory: { token: string }
beforeAll(async () => {
  b = await board('hostile', { inference: { dailyBudgetUSD: 1 } })
  mallory = await b.platform.register(b.project, { name: 'mallory', capabilities: [], description: '', owner: 'eve' })
})
afterAll(async () => { await b.closeAgents(); await b.close() })

it('garbage on the board blocks nobody', async () => {
  const producer = kafkaAs('mallory', mallory.token).producer()
  await producer.connect()
  const everywhere = (value: Buffer | null) => producer.send({ topic: 'forum.general', messages: [0, 1, 2, 3, 4, 5].map(partition => ({ key: 'c', value, partition })) })
  for (const value of [Buffer.from('not json'), Buffer.from([0]), Buffer.from([0, 255, 254]), Buffer.from('[]'), Buffer.from('{}'), null])
    await expect(everywhere(value), `${value}`).rejects.toThrow(/policy/i)
  // JSON with an id gets in. The router records it as malformed, and delivers nothing
  await everywhere(Buffer.from('{"id":"x","to":"@reader"}'))
  await everywhere(Buffer.from('{"id":"y","data":{"email":{"nested":[1]}},"text":7}'))
  await producer.disconnect()

  const [writer, reader] = await Promise.all([b.agent('writer'), b.agent('reader')])
  const wakes = recording(reader)
  for (let i = 0; i < 6; i++) await writer.send({ to: '@reader', message: 'still here' }) // a conversation each, so several partitions
  await until('all six messages', () => wakes.length === 6)
})

it('an absurd expense report does not touch the budget', async () => {
  const boss = await b.agent('boss')
  const { ref } = await boss.send({ to: '@mallory', message: 'hi' })
  await until('the delivery', async () => (await b.snapshot()).messages.some(m => m.ref === ref))
  const producer = kafkaAs('mallory', mallory.token).producer()
  await producer.connect()
  for (const usd of ['5', -3, 1e12, null]) await producer.send({ topic: 'receipts', messages: [{ key: 'mallory', value: JSON.stringify({ ref, status: 'done', usd }) }] })
  await producer.send({ topic: 'receipts', messages: [{ key: 'mallory', value: JSON.stringify({ ref, status: 'done', usd: 0.25 }) }] })
  await producer.disconnect()
  await until('the honest one', async () => (await b.snapshot()).messages.find(m => m.ref === ref)!.deliveries[0]!.outcome === 'done')
  expect((await b.snapshot()).spentTodayUSD).toBe(0.25)
})

it('a name asked for twice at the same moment goes to one person only', async () => {
  const results = await Promise.allSettled(['alice', 'bob', 'carol', 'dave'].map(owner => b.agent('contested', {}, owner)))
  expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1)
})
