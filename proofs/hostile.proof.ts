import { afterAll, beforeAll, expect, it } from 'vitest'
import { board, kafkaAs, recording, until } from './harness.ts'

let b: Awaited<ReturnType<typeof board>>
let mallory: { token: string }
beforeAll(async () => {
  b = await board('hostile')
  mallory = await b.platform.register(b.project, { name: 'mallory', description: '', owner: 'eve' })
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

it('a made-up receipt settles nothing, neither its own work nor that of others', async () => {
  const boss = await b.agent('boss')
  const [mine, theirs] = await Promise.all(['@mallory', '@writer'].map(to => boss.send({ to, message: 'hi' })))
  const outcomes = async () => { const { messages } = await b.snapshot(); return [mine, theirs].map(p => messages.find(m => m.ref === p!.ref)?.deliveries[0]?.outcome) }
  await b.closeAgents()
  await until('the deliveries', async () => (await outcomes()).every(o => o !== undefined))
  const before = await outcomes()
  const producer = kafkaAs('mallory', mallory.token).producer()
  await producer.connect()
  const send = (receipt: object) => producer.send({ topic: 'receipts', messages: [{ key: 'writer', value: JSON.stringify(receipt) }] })
  await send({ ref: mine!.ref, status: 'finished' })
  await send({ ref: 7, status: 'done' })
  await send({ ref: theirs!.ref, status: 'failed', error: 'x' })
  await send({ ref: mine!.ref, status: 'done' })
  await producer.disconnect()
  await until('the honest one', async () => (await outcomes())[0] === 'done')
  expect((await outcomes())[1]).toBe(before[1])
})

it('a name asked for twice at the same moment goes to one person only', async () => {
  const results = await Promise.allSettled(['alice', 'bob', 'carol', 'dave'].map(owner => b.agent('contested', {}, owner)))
  expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1)
})
