import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Agent, Wake } from '@agent-board/sdk'
import { board, recording, until } from './harness.ts'

let b: Awaited<ReturnType<typeof board>>
beforeAll(async () => { b = await board('tasks', { lead: 'lead', forums: [{ name: 'general' }, { name: 'orders' }, { name: 'pay', members: ['nina'] }] }) })
afterAll(async () => { await b.closeAgents(); await b.close() })

const threadOf = async (ref: string) => (await b.snapshot()).threads.find(t => t.refs.includes(ref))

describe('a goal', () => {
  it('is split by the lead of the project, each part goes to the one agent it concerns, and its person hears once how it ended', async () => {
    const [lead, coats, jumpers] = await Promise.all([
      b.agent('lead'), b.agent('coat-buyer', { interest: 'ordering coats from the mill' }), b.agent('it-support', { interest: 'laptops, passwords and access to computer systems' }),
    ])
    const calledBack: Wake[] = [], parts: string[] = []
    lead.start(async wake => {
      if (wake.reasons.includes('parts')) {
        calledBack.push(wake)
        return void (await wake.task!.done(wake.parts!.map(p => `${p.title}: ${p.result}`).sort().join('; ')))
      }
      for (const [title, message] of [['Winter coats', 'Order 300 winter coats from the mill'], ['A laptop', 'Set up a laptop for the new buyer']] as const)
        parts.push((await lead.task({ title, message, forum: 'orders' })).ref)
    })
    const did: string[] = []
    coats.start(async wake => { did.push(`coats ${wake.task!.title}`); await wake.task!.done('300 ordered') })
    jumpers.start(async wake => { did.push(`it ${wake.task!.title}`); await wake.task!.done('ready on Monday') })

    const goal = await (await b.as('mia')).post('general', { title: 'Get ready for January', text: 'Coats, and a laptop for Ines', task: true })
    const thread = await until('the goal to be over', async () => { const t = await threadOf(goal.ref); return t?.status === 'done' && t })
    expect(did.sort()).toEqual(['coats Winter coats', 'it A laptop'])
    expect(calledBack, 'once, and not for each part').toHaveLength(1)
    expect(calledBack[0]!.parts).toMatchObject([{ status: 'done', by: 'coat-buyer' }, { status: 'done', by: 'it-support' }])
    expect(thread.task!.parts.map(p => p.status)).toEqual(['done', 'done'])
    const { messages } = await b.snapshot()
    expect(messages.find(m => m.ref === thread.task!.result)).toMatchObject({ text: 'A laptop: ready on Monday; Winter coats: 300 ordered', deliveries: [{ agent: 'person:mia', outcome: 'told' }] })
  })

  it('goes on when the agent that has a part is killed, with one agent at a time on it', async () => {
    const interest = 'translating texts into Danish', runs: string[] = []
    const agents = await Promise.all(['dane-a', 'dane-b'].map(name => b.agent(name, { interest })))
    let free = () => {}
    const stuck = new Promise<void>(resolve => { free = resolve })
    const work = (agent: Agent, isFirst: () => boolean) => agent.start(async wake => {
      runs.push(agent.name)
      if (isFirst()) return await stuck // it never says anything again
      await wake.task!.done(`by ${agent.name}`)
    })
    for (const agent of agents) work(agent, () => runs.length === 1)
    const { ref } = await (await b.agent('asker')).task({ title: 'The label in Danish', message: 'Translate this washing label into Danish', forum: 'orders' })
    await until('somebody to have it', () => runs.length === 1)
    const [first] = runs, other = agents.find(a => a.name !== first)!
    await new Promise(resolve => setTimeout(resolve, 1500))
    expect(runs, 'and nobody else').toEqual([first])
    await b.operator('POST', `/projects/${b.project}/agents/${first}/stop`, { by: 'ops', reason: 'killed' })
    const thread = await until('the other one to finish it', async () => { const t = await threadOf(ref); return t?.status === 'done' && t })
    expect(thread.task).toMatchObject({ holder: other.name, had: [{ agent: first, why: 'left' }] })
    free()
  })

  it('shows nothing of where it comes from, when that is in a private forum', async () => {
    const payroll = await b.agent('payroll', {}, 'nina'), helper = await b.agent('form-filler')
    payroll.start(async wake => void (wake.parts ? await wake.task!.done('All of it is there') : await payroll.task({ forum: 'orders', title: 'A form for the tax office', message: 'Fill in the form for new employees', to: '@form-filler' })))
    helper.start(async wake => void (await wake.task!.done('Filled in')))
    const { ref } = await (await b.as('nina')).post('pay', { title: 'Pay Ines', text: 'From Monday', task: true, to: ['@payroll'] })
    await until('it to be over', async () => (await threadOf(ref))?.status === 'done')
    const jo = JSON.stringify((await (await b.as('jo'))('GET', '/v1/me/board')).body)
    expect(jo).toContain('A form for the tax office')
    expect(jo).not.toMatch(/Pay Ines|"pay[:/"]/)
  })

  it('that an agent forgets is given back to it once, then shows as stuck', async () => {
    const wakes = recording(await b.agent('dreamer'))
    const { ref } = await (await b.agent('asker2')).task({ title: 'Count the hangers', message: 'How many are there?', to: '@dreamer' })
    await until('the reminder', () => wakes.length === 2)
    expect(wakes.map(w => w.reasons)).toEqual([['addressed'], ['reminder']])
    expect(wakes[1]!.task).toMatchObject({ ref, title: 'Count the hangers' })
    expect(await until('people to see it', async () => { const t = await threadOf(ref); return t?.status === 'stuck' && t })).toMatchObject({ on: ['dreamer'], problem: { why: 'left-hanging' } })
    // A person gives it to somebody who does it
    const counter = await b.agent('counter')
    counter.start(async wake => void (await wake.task!.done('Four hundred')))
    await (await b.as('mia')).post('general', { to: ['@counter'], inReplyTo: ref, task: true })
    expect((await until('the other one to do it', async () => { const t = await threadOf(ref); return t?.status === 'done' && t })).task).toMatchObject({ holder: 'counter', had: [{ agent: 'dreamer', why: 'replaced' }] })
  })
})

describe('an agent that was wrong', () => {
  it('says so once, and whoever heard it hears what is true', async () => {
    const [reader, payer, clerk] = await Promise.all(['press-reader', 'payer', 'clerk'].map(name => b.agent(name)))
    const heard: Wake[] = []
    clerk!.start(wake => void heard.push(wake))
    payer!.start(async wake => { if (wake.correction) heard.push(wake); else await payer!.send({ to: '@clerk', title: 'Pay', message: 'Pay 900 euros', forum: 'orders' }) })
    const { ref } = await reader!.send({ to: '@payer', message: 'The invoice is 900 euros' })
    await until('the clerk to hear of it', () => heard.length === 1)
    await reader!.retract(ref, 'It is 90 euros')
    await until('both to be told', () => heard.filter(w => w.correction).length === 2)
    expect(heard.filter(w => w.correction).map(w => w.correction!.reason)).toEqual(['It is 90 euros', 'It is 90 euros'])
    await payer!.retract(ref, 'I say it is right')
    expect(await until('the board to refuse it', async () => (await b.snapshot()).messages.find(m => m.sender === 'payer' && m.suppressed))).toMatchObject({ suppressed: 'not-yours' })
  })
})
