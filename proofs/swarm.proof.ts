import { afterAll, beforeAll, expect, it } from 'vitest'
import { board, recording, until } from './harness.ts'

let b: Awaited<ReturnType<typeof board>>
beforeAll(async () => { b = await board('swarm') })
afterAll(async () => { await b.closeAgents(); await b.close() })

it('agents find each other, are woken only by what concerns them, and answer in the same conversation', async () => {
  const [scout, analyst, writer] = await Promise.all([b.agent('scout'), b.agent('analyst', { capabilities: ['sql'] }), b.agent('writer')])
  await analyst.subscribe({ event: 'incident.detected', filter: "severity == 'critical'", delivery: 'wake' })
  await writer.subscribe({ event: 'incident.detected', delivery: 'inbox' })
  const answers = recording(scout)
  const notes: string[][] = []
  analyst.start(async wake => void (await wake.reply(`handled ${wake.data.id}`)))
  writer.start(wake => void notes.push(wake.notes.map(n => String(n.data.id))))

  expect(await scout.peers('sql')).toEqual([{ name: 'analyst', capabilities: ['sql'], description: '' }])
  await scout.send({ event: 'incident.detected', data: { id: 'small', severity: 'low' } })
  await scout.send({ event: 'incident.detected', data: { id: 'big', severity: 'critical' } })

  const [answer] = await until('the answer', () => answers.length > 0 && answers)
  expect(answer).toMatchObject({ text: 'handled big', from: 'analyst', depth: 1, initiator: 'stephane', reasons: ['addressed'] })

  await scout.send({ to: '@writer', message: 'write it up' })
  const caughtUp = await until('the writer', () => notes[0])
  // Two conversations: Kafka orders messages within one, not across
  expect(caughtUp.toSorted(), 'it slept through both incidents and got them with its first wake-up').toEqual(['big', 'small'])
})

it('personal data is masked by the Gateway before any agent reads it', async () => {
  const [sender, reader] = await Promise.all([b.agent('people-ops'), b.agent('reader')])
  const wakes = recording(reader)
  await sender.send({ to: '@reader', message: 'new hire', data: { email: 'jane@example.com', team: 'growth' } })
  const [wake] = await until('the message', () => wakes.length > 0 && wakes)
  expect(wake!.data).toEqual({ email: '********', team: 'growth' })
})
