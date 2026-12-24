import { afterAll, beforeAll, expect, it } from 'vitest'
import { board, recording, until } from './harness.ts'

let b: Awaited<ReturnType<typeof board>>
beforeAll(async () => { b = await board('swarm') })
afterAll(async () => { await b.closeAgents(); await b.close() })

it('agents find each other, and one that is called into a thread half way reads all that was said before', async () => {
  const [scout, analyst, writer] = await Promise.all([b.agent('scout'), b.agent('analyst', { description: 'Reads tables' }), b.agent('writer')])
  const [answers, called] = [recording(scout), recording(writer)]
  analyst.start(async wake => void (await wake.reply(`handled ${wake.data.id}`)))
  expect((await scout.peers()).find(p => p.name === 'analyst')).toEqual({ name: 'analyst', description: 'Reads tables' })

  const { conversation } = await scout.send({ to: '@analyst', title: 'Orders', message: 'Rows are missing', data: { id: 7 } })
  const [answer] = await until('the answer', () => answers.length > 0 && answers)
  expect(answer).toMatchObject({ text: 'handled 7', from: 'analyst', title: 'Orders', depth: 1, initiator: 'stephane', reasons: ['addressed'] })

  await scout.send({ to: '@writer', message: 'Write it up', conversation })
  const [wake] = await until('the writer', () => called.length > 0 && called)
  expect(wake!.title).toBe('Orders')
  expect(wake!.thread.map(e => [e.from, e.text, e.data])).toEqual([['scout', 'Rows are missing', { id: 7 }], ['analyst', 'handled 7', {}]])
})

it('personal data is masked by the Gateway before any agent reads it', async () => {
  const [sender, reader] = await Promise.all([b.agent('people-ops'), b.agent('reader')])
  const wakes = recording(reader)
  await sender.send({ to: '@reader', message: 'new hire', data: { email: 'jane@example.com', team: 'growth' } })
  const [wake] = await until('the message', () => wakes.length > 0 && wakes)
  expect(wake!.data).toEqual({ email: '********', team: 'growth' })
})
