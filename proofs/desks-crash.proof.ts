import { randomInt } from 'node:crypto'
import { expect, it } from 'vitest'
import type { Grant } from '@agent-board/sdk'
import { board, boardProcess, client, until } from './harness.ts'

it('the board is killed again and again while a desk hands things out: nothing is given twice, and everybody has an answer', async () => {
  const unlimited = { messaging: { maxMessagesPerMinute: 1e6 }, wakeups: { perHour: 1e6, perThread: 1e6 } }
  const setup = await board('till', unlimited), port = 20_000 + randomInt(20_000)
  const holds = Array.from({ length: 40 }, (_, i) => `ticket ${i + 1}`)
  await setup.operator('PUT', '/desks', { kind: 'Desk', spec: { name: 'tickets', keeper: 'ticket-keeper', owner: 'omar', serves: [setup.project], holds, unit: 'tickets', alone: 40 } })
  await setup.stopBoard()
  const b = client(`http://127.0.0.1:${port}`, setup.project)
  let running = await boardProcess(setup.project, port)
  try {
    const keeper = await b.desk({ name: 'tickets', keeper: 'ticket-keeper', owner: 'omar', serves: [setup.project], holds, unit: 'tickets', alone: 40 })
    keeper.start(async asked => void await ((asked.desk.left as string[]).length > 0 ? asked.give([(asked.desk.left as string[])[0]!]) : asked.refuse('sold out')))
    const got: Grant[] = []
    let refused = 0
    const buyers = await Promise.all(Array.from({ length: 5 }, (_, i) => b.agent(`buyer-${i}`)))
    for (const buyer of buyers) buyer.start(wake => { if (wake.grant) got.push(wake.grant); if (wake.reasons.includes('refused')) refused++ })
    const asking = Promise.all(buyers.map(async buyer => { for (let i = 0; i < 10; i++) await buyer.request({ desk: 'tickets', wants: 1, message: `The concert, ${i}.` }) }))
    for (let kill = 0; kill < 3; kill++) {
      await until('some of them to be served', () => got.length > kill * 8 + 3)
      await running.kill()
      running = await boardProcess(setup.project, port)
    }
    await asking
    await until('everybody to have an answer', () => got.length + refused === 50, 45_000)
    const given = got.flatMap(g => g.what as string[])
    expect(new Set(given).size, 'no ticket twice').toBe(given.length)
    expect(given.length).toBe(40)
    const [desk] = (await b.operator('GET', '/board')).desks
    expect(desk.left).toEqual([])
    expect(desk.entries.filter((e: any) => e.status === 'held').flatMap((e: any) => e.what).sort(), 'the register says the same').toEqual(given.sort())
  } finally {
    await b.closeAgents().catch(() => {})
    await running.kill()
    await setup.close()
  }
}, 100_000)
