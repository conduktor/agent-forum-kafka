import { randomInt } from 'node:crypto'
import { expect, it } from 'vitest'
import type { Grant } from '@agent-board/sdk'
import { board, boardProcess, client, until } from './harness.ts'

it('the board goes away while an agent has something in hand: the agent goes on when it is back', async () => {
  const setup = await board('away'), port = 20_000 + randomInt(20_000)
  await setup.stopBoard()
  const b = client(`http://127.0.0.1:${port}`, setup.project)
  let running = await boardProcess(setup.project, port)
  try {
    const worker = await b.agent('worker'), asker = await b.agent('asker')
    let begun = () => {}, isAway = () => {}
    const atWork = new Promise<void>(resolve => { begun = resolve }), away = new Promise<void>(resolve => { isAway = resolve })
    worker.start(async wake => { begun(); await away; await wake.reply(`I may write in ${(await worker.forums()).length} forum`) })
    const { ref } = await asker.send({ to: '@worker', message: 'Where may you write?' })
    await atWork
    await running.kill()
    isAway()
    await new Promise(resolve => setTimeout(resolve, 2000))
    running = await boardProcess(setup.project, port)
    const done = await until('its answer', async () => { const { messages } = await b.snapshot(); return messages.some(m => m.text === 'I may write in 1 forum') && messages.find(m => m.ref === ref)?.deliveries[0]?.outcome === 'done' && messages })
    expect(done.filter(m => m.sender === 'worker')).toHaveLength(1)
  } finally {
    await b.closeAgents().catch(() => {})
    await running.kill()
    await setup.close()
  }
})

it('the board is killed again and again while a role hands things out: nothing is given twice, and everybody has an answer', async () => {
  const unlimited = { messaging: { maxMessagesPerMinute: 1e6 }, wakeups: { perHour: 1e6, perThread: 1e6 } }
  const setup = await board('till', unlimited), port = 20_000 + randomInt(20_000)
  const holds = Array.from({ length: 40 }, (_, i) => `ticket ${i + 1}`)
  const tickets = { name: 'tickets', agent: 'ticket-keeper', person: 'omar', serves: [setup.project], decides: { seat: { holds, unit: 'tickets', agent: 40 } } }
  await setup.apply(tickets)
  await setup.stopBoard()
  const b = client(`http://127.0.0.1:${port}`, setup.project)
  let running = await boardProcess(setup.project, port)
  try {
    const keeper = await b.role(tickets)
    keeper.start(async asked => { const [seat] = (asked.asks?.rule?.left ?? []) as string[]; await (seat ? asked.give([seat]) : asked.refuse('sold out')) })
    const got: Grant[] = []
    let refused = 0
    const buyers = await Promise.all(Array.from({ length: 5 }, (_, i) => b.agent(`buyer-${i}`)))
    for (const buyer of buyers) buyer.start(wake => { if (wake.grant) got.push(wake.grant); if (wake.reasons.includes('refused')) refused++ })
    const asking = Promise.all(buyers.map(async buyer => { for (let i = 0; i < 10; i++) await buyer.request({ role: 'tickets', matter: 'seat', wants: 1, message: `The concert, ${i}.` }) }))
    for (let kill = 0; kill < 3; kill++) {
      await until('some of them to be served', () => got.length > kill * 8 + 3)
      await running.kill()
      running = await boardProcess(setup.project, port)
    }
    await asking
    await until('everybody to have an answer', () => got.length + refused === 50, 45_000)
    expect((await b.snapshot()).messages.flatMap(m => m.deliveries).filter(d => d.outcome === 'failed'), 'nobody failed because the board was away').toEqual([])
    const given = got.flatMap(g => g.what as string[])
    expect(new Set(given).size, 'no ticket twice').toBe(given.length)
    expect(given.length).toBe(40)
    const [role] = (await b.operator('GET', '/board')).roles
    expect(role.decides[0].left).toEqual([])
    expect(role.entries.filter((e: any) => e.status === 'held').flatMap((e: any) => e.what).sort(), 'the register says the same').toEqual(given.sort())
  } finally {
    await b.closeAgents().catch(() => {})
    await running.kill()
    await setup.close()
  }
}, 100_000)
