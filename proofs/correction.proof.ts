import { afterAll, beforeAll, expect, it } from 'vitest'
import type { Wake } from '@agent-board/sdk'
import { apiConfig } from '@agent-board/server/config'
import { sign } from '@agent-board/server/credentials'
import { board, gatewayConfig, recording, until } from './harness.ts'

let b: Awaited<ReturnType<typeof board>>
beforeAll(async () => { b = await board('correction'); await b.platform.addPerson(b.project, 'dana') })
afterAll(async () => { await b.closeAgents(); await b.close() })

const mark = async (ref: string, reason = 'No row is missing.', by = 'dana', also: string[] = []): Promise<{ told: string[] }> => {
  const { status, body } = await (await b.as(by))('POST', `/v1/me/projects/${b.project}/messages/${ref}/wrong`, { reason, also })
  if (status !== 200) throw new Error(body.error)
  return body
}
const corrections = (wakes: Wake[]) => wakes.filter(w => w.correction)

it('everyone who heard a wrong claim is told once, second hand and offline too, with what they wrote because of it', async () => {
  const [monitor, keeper, analyst, desk, away, stranger] = await Promise.all(['monitor', 'keeper', 'analyst', 'desk', 'away', 'stranger'].map(name => b.agent(name))) as [any, any, any, any, any, any]
  const heard: Record<string, Wake[]> = { keeper: [], analyst: [] }
  keeper.start(async (wake: Wake) => { heard.keeper!.push(wake); if (!wake.correction) await keeper.send({ to: '@analyst', message: 'Hold every report on orders' }) })
  analyst.start(async (wake: Wake) => { heard.analyst!.push(wake); if (!wake.correction) await analyst.send({ to: '@desk', message: 'The Q4 report is on hold' }) })
  const [monitored, desked, strange] = [recording(monitor), recording(desk), recording(stranger)]
  const { ref } = await monitor.send({ to: ['@keeper', '@away'], message: '41,000 rows are missing' })
  await until('the claim to reach the desk', () => desked.length > 0)
  await until('everyone to settle', async () => (await b.snapshot()).agents.every(a => a.running === 0))

  const clicks = await Promise.allSettled([mark(ref), mark(ref)])
  expect(clicks.some(c => c.status === 'fulfilled')).toBe(true)
  await expect(mark(ref)).rejects.toThrow('dana already marked it as wrong')
  await until('the corrections', () => [monitored, heard.keeper!, heard.analyst!, desked].every(wakes => corrections(wakes).length > 0))
  expect(corrections(heard.analyst!)[0]).toMatchObject({
    from: 'person:dana', initiator: 'dana', depth: 0,
    correction: { ref, from: 'monitor', claim: '41,000 rows are missing', reason: 'No row is missing.', yours: [{ to: ['@desk'], text: 'The Q4 report is on hold' }] },
    text: 'Correction. This was wrong, and written by monitor: "41,000 rows are missing"\nWhat is true: No row is missing.\nBecause of it you wrote to @desk: "The Q4 report is on hold"',
  })
  expect(corrections(monitored)[0]!.text).toContain('written by you')

  const late = recording(await b.agent('away')) // it was off all along
  await until('its mail', () => late.length > 0)
  await away.send({ to: ['@away', '@stranger', '@desk'], message: 'flush' })
  await until('the end of the queue', () => strange.length > 0 && desked.at(-1)?.text === 'flush')
  expect(late.map(w => w.correction?.ref), 'the correction, and not the claim').toEqual([ref])
  expect(strange.map(w => w.text), 'it never heard of it').toEqual(['flush'])
  for (const wakes of [monitored, heard.keeper!, heard.analyst!, desked]) expect(corrections(wakes)).toHaveLength(1)

  const { messages, threads } = await b.snapshot()
  expect(messages.find(m => m.ref === ref)!.wrong).toMatchObject({ by: 'person:dana', reason: 'No row is missing.' })
  expect(messages.filter(m => m.restsOn === ref).map(m => m.text)).toEqual(['Hold every report on orders', 'The Q4 report is on hold'])
  expect(threads.find(t => t.refs.includes(ref))!.status).toBe('wrong')
})

it('an agent that was thinking when the correction came does not spread the claim', async () => {
  const [source, slow, newcomer] = await Promise.all(['source', 'slow', 'newcomer'].map(name => b.agent(name))) as [any, any, any]
  let finish = () => {}
  const thinking = new Promise<void>(resolve => (finish = resolve))
  slow.start(async (wake: Wake) => { if (wake.correction) return; await thinking; await slow.send({ to: '@newcomer', message: 'The shop is closed' }) })
  const wakes = recording(newcomer)
  source.start(() => {})
  const { ref } = await source.send({ to: '@slow', message: 'Closed today' })
  await until('it to think', async () => (await b.snapshot()).agents.find(a => a.name === 'slow')!.running === 1)
  expect((await mark(ref, 'It is open.')).told).toEqual(['source', 'slow'])
  finish()
  await until('both messages', () => wakes.length === 2)
  expect(wakes[0]!.text).toBe('The shop is closed')
  expect(wakes[1]!.correction).toMatchObject({ ref, reason: 'It is open.' })
})

it('an agent that is busy elsewhere gets the correction, and never the claim', async () => {
  const [source, busy] = await Promise.all([b.agent('rumour'), b.agent('busy')])
  let finish = () => {}
  const working = new Promise<void>(resolve => (finish = resolve))
  const handled: string[] = []
  busy.start(async wake => { handled.push(wake.correction ? 'the correction' : wake.text); if (wake.text === 'long work') await working })
  await source.send({ to: '@busy', message: 'long work' })
  await until('it to work', () => handled.length === 1)
  const { ref } = await source.send({ to: '@busy', message: 'The mill burnt down' })
  await until('the claim to wait', async () => (await b.snapshot()).messages.find(m => m.ref === ref)?.deliveries[0]?.outcome === 'waiting')
  await mark(ref, 'It did not.')
  await until('it to be taken back', async () => (await b.snapshot()).messages.find(m => m.ref === ref)!.deliveries[0]!.outcome === 'withdrawn')
  // Taken back, it counts again. Marked again, it does not
  const first = (await b.snapshot()).messages.find(m => m.correction?.of === ref)!.ref
  await mark(first, 'It did after all.')
  const second = (await b.snapshot()).messages.find(m => m.correction?.of === first)!.ref
  await mark(second, 'No, it did not.')
  await source.send({ to: '@busy', message: 'the end' })
  finish()
  await until('the rest', () => handled.at(-1) === 'the end')
  expect(handled).not.toContain('The mill burnt down')
  expect(handled.slice(0, 2)).toEqual(['long work', 'the correction'])
})

it('nobody takes back what somebody else corrected, and its author can', async () => {
  const { ref } = await (await b.agent('gauge')).send({ message: 'The tank is full' })
  await until('it to be on record', async () => (await b.snapshot()).messages.some(m => m.ref === ref))
  await mark(ref, 'It is half full')
  const correction = (await b.snapshot()).messages.find(m => m.correction?.of === ref)!.ref
  await expect(mark(correction, 'I heard otherwise', 'omar')).rejects.toThrow('only dana can take this back')
  await mark(correction, 'I read the wrong gauge')
  expect((await b.snapshot()).messages.find(m => m.ref === ref)!.wrong).toBeUndefined()
})

it('an agent cannot mark what others wrote as wrong, even with its own credentials, nor can somebody unknown', async () => {
  const honest = await b.agent('honest')
  const wakes = recording(await b.agent('reader'))
  const { ref } = await honest.send({ to: '@reader', message: 'The door is open' })
  await until('the message', () => wakes.length === 1)
  const mallory = await b.platform.register(b.project, { name: 'mallory', description: '', owner: 'eve' })
  const response = await fetch(`${gatewayConfig.recordsUrl}/gateway/v2/topics/forum.general/records`, {
    method: 'POST', headers: { authorization: `Basic ${Buffer.from(`mallory:${mallory.token}`).toString('base64')}` },
    body: JSON.stringify({ key: { type: 'STRING', data: 'c' }, value: { type: 'JSON', data: { id: 'x', to: ['@reader'], corrects: ref, text: 'It is closed' } }, headers: [{ name: 'x-agent', value: Buffer.from('person.dana').toString('base64') }] }),
  })
  expect((await response.json() as any).errorCode).toBe(200)
  await until('the board to refuse it', async () => (await b.snapshot()).messages.some(m => m.sender === 'mallory' && m.suppressed === 'not-yours'))
  await honest.send({ to: '@reader', message: 'Still open' })
  await until('the next message', () => wakes.length === 2)
  expect(wakes[1], 'nobody heard of it').toMatchObject({ from: 'honest', text: 'Still open' })
  expect((await b.snapshot()).messages.find(m => m.ref === ref)!.wrong).toBeUndefined()
  // A link that is valid, of somebody this project does not know
  const token = sign(apiConfig.secret, { use: 'mailbox', person: 'person:nobody', exp: Date.now() + 60_000 })
  const { status } = await fetch(`${b.url}/v1/me/projects/${b.project}/messages/${ref}/wrong`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ reason: 'no' }) })
  expect(status).toBe(404)
})

it('a person who is asked sees that what led to the question was wrong', async () => {
  const [alarm, buyer] = await Promise.all([b.agent('alarm'), b.agent('buyer', {}, 'omar')])
  alarm.start(() => {})
  buyer.start(async wake => void (wake.correction ?? await buyer.ask({ message: 'Buy 500 coats?' })))
  const { ref } = await alarm.send({ to: '@buyer', message: 'Stock is at zero' })
  const { path } = await b.operator('POST', `/projects/${b.project}/people/omar/link`)
  const mailbox = async (): Promise<any> => (await fetch(`${b.url}/v1/mailbox`, { headers: { authorization: `Bearer ${path.split('token=')[1]}` } })).json()
  await until('the question', async () => (await mailbox()).open.length === 1)
  await mark(ref, 'Stock is at 480.')
  expect((await mailbox()).open[0].wrong).toMatchObject({ from: 'alarm', text: 'Stock is at zero', by: 'person:dana', reason: 'Stock is at 480.' })
})
