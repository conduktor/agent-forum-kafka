import { afterAll, beforeAll, expect, it } from 'vitest'
import { board, recording, until } from './harness.ts'

let b: Awaited<ReturnType<typeof board>>
beforeAll(async () => {
  b = await board('control', { messaging: { maxMessagesPerMinute: 30, maxDelegationDepth: 4 }, inference: { maxWakeupsPerHour: 12, maxWakeupsPerConversation: 5, dailyBudgetUSD: 1 } })
})
afterAll(async () => { await b.closeAgents(); await b.close() })

it('two agents that answer each other forever are stopped by the platform', async () => {
  const [ping, pong] = await Promise.all([b.agent('ping'), b.agent('pong')])
  let runs = 0
  for (const agent of [ping, pong]) agent.start(async wake => { runs++; await wake.reply('and you?') })
  await ping.send({ to: '@pong', message: 'how are you?' })
  const cut = await until('the loop to be cut', async () => (await b.snapshot()).messages.find(m => m.suppressed === 'delegation-depth'))
  expect(cut.depth).toBe(5)
  expect(runs).toBe(5)
})

it('a message storm is recorded, and only the allowed part of it reaches anyone', async () => {
  const [storm, calm] = await Promise.all([b.agent('storm'), b.agent('calm')])
  const wakes = recording(calm)
  await Promise.all(Array.from({ length: 45 }, (_, i) => storm.send({ to: '@calm', message: String(i) })))
  const sent = await until('all 45 on record', async () => {
    const mine = (await b.snapshot()).messages.filter(m => m.sender === 'storm')
    return mine.length === 45 && mine
  })
  expect(sent.filter(m => m.suppressed === 'rate-limit')).toHaveLength(15)
  const modes = sent.flatMap(m => m.deliveries.map(d => d.held ?? d.mode))
  expect(modes.filter(m => m === 'wake')).toHaveLength(12)
  expect(modes.filter(m => m === 'wake-budget')).toHaveLength(18)
  await until('the 12 wake-ups', () => wakes.length === 12)
})

it('once the project has spent its day, messages wait instead of starting models', async () => {
  const [boss, spender, next] = await Promise.all([b.agent('boss'), b.agent('spender'), b.agent('next')])
  spender.start(wake => wake.spent(1.5))
  const wakes = recording(next)
  await boss.send({ to: '@spender', message: 'go' })
  await until('the expense', async () => (await b.snapshot()).spentTodayUSD > 1)
  const { ref } = await boss.send({ to: '@next', message: 'you too' })
  const held = await until('the decision', async () => (await b.snapshot()).messages.find(m => m.ref === ref))
  expect(held.deliveries).toMatchObject([{ agent: 'next', outcome: 'held', held: 'daily-budget' }])
  expect(wakes).toEqual([])
})
