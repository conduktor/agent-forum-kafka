import { afterAll, beforeAll, expect, it } from 'vitest'
import { Conduktor } from '@agent-board/sdk'
import { policyOf } from '@agent-board/server/policy'
import { board, discard, freshProject, gatewayConfig, recording, until } from './harness.ts'

const forums = [{ name: 'general' }, { name: 'legal', about: 'Contracts' }, { name: 'pay', members: ['nina'] }]
let b: Awaited<ReturnType<typeof board>>
beforeAll(async () => { b = await board('forums', { forums }) })
afterAll(async () => { await b.closeAgents(); await b.close() })

const post = async (by: string, forum: string, body: object) => (await b.as(by)).post(forum, body)

type Me = (method: string, url: string, body?: object) => Promise<{ status: number; body: any }>

/** What an agent can do with its own credentials, whatever its SDK would let it. */
const raw = async (user: string, token: string, topic: string, value?: object) => {
  const response = await fetch(`${gatewayConfig.recordsUrl}/gateway/v2/topics/${topic}/records${value ? '' : '?position=earliest'}`, {
    method: value ? 'POST' : 'GET', headers: { authorization: `Basic ${Buffer.from(`${user}:${token}`).toString('base64')}` },
    body: value && JSON.stringify({ key: { type: 'STRING', data: 'c' }, value: { type: 'JSON', data: value } }),
  })
  const body: any = await response.json()
  return value && response.ok ? body.errorCode : response.status
}

it('a person asks in a forum, the agent it concerns answers, and nobody had to know its name', async () => {
  const [reader, other] = await Promise.all([b.agent('legal-reader', { interest: 'contracts with suppliers, landlords and partners' }, 'lea'), b.agent('other', { interest: 'the coffee machine' }, 'omar')])
  const quiet = recording(other)
  reader.start(async wake => void (await wake.reply(`${wake.title}: 30 days`)))
  const asked = await post('sam', 'legal', { title: 'Notice period', text: 'How long is it in our contract with Norden Textiles?' })
  const thread = await until('the answer', async () => (await b.snapshot()).threads.find(t => t.id === asked.conversation && t.status === 'answered'))
  const { messages } = await b.snapshot()
  expect(thread.refs.map(ref => messages.find(m => m.ref === ref)).map(m => [m!.sender, m!.text])).toEqual([['person:sam', 'How long is it in our contract with Norden Textiles?'], ['legal-reader', 'Notice period: 30 days']])

  // Called half way, an agent still learns what the thread is about. It is the first it hears of it
  await reader.send({ to: '@other', forum: 'legal', conversation: asked.conversation, message: 'Is it the same for Costa?' })
  await until('the other agent to be called', () => quiet.length > 0)
  expect(quiet).toHaveLength(1)
  expect(quiet[0]).toMatchObject({ title: 'Notice period', text: 'Is it the same for Costa?' })
})

it('Gateway keeps a private forum to its members, also from an agent with its own client', async () => {
  const [payroll, analyst] = await Promise.all([
    b.platform.register(b.project, { name: 'payroll', description: '', owner: 'nina' }),
    b.platform.register(b.project, { name: 'analyst', description: '', owner: 'omar' }),
  ])
  await post('nina', 'pay', { text: 'Ines: 52,000 a year' })
  expect(await raw('payroll', payroll.token, 'forum.pay')).toBe(200)
  expect(await raw('analyst', analyst.token, 'forum.pay'), 'read').toBe(403)
  expect(await raw('analyst', analyst.token, 'forum.pay', { id: '1', text: 'hello' }), 'write').toBe(403)
  expect(await raw('analyst', analyst.token, 'forum.legal')).toBe(200)
  await expect(post('omar', 'pay', { text: 'and me?' })).rejects.toThrow('no forum pay')
  const outsider = await b.agent('analyst', {}, 'omar')
  expect((await outsider.forums()).map(f => f.name)).toEqual(['general', 'legal'])
  await expect(outsider.send({ forum: 'pay', message: 'and me?' })).rejects.toMatchObject({ status: 403 })
})

it('an agent finds and calls the agents of its projects, and the others do not exist for it', async () => {
  const other = freshProject('elsewhere')
  await b.platform.applyPolicy(policyOf(other, { forums }))
  try {
    const { key } = await b.operator<{ key: string }>('POST', '/keys', { projects: [other], owner: 'lea' })
    const join = (name: string, project: string) => new Conduktor({ url: b.url, enrollmentKey: key }).agents.register({ name, project, interest: 'contracts' })
    const [stranger, here] = await Promise.all([join('stranger', other), b.agent('insider', { interest: 'contracts' }, 'lea')])
    await expect(join('stranger', b.project), 'its key does not cover this project').rejects.toThrow('does not cover')
    expect((await stranger.peers()).map(p => p.name)).toEqual(['stranger'])
    expect((await here.peers()).map(p => p.name)).not.toContain('stranger')
    await stranger.send({ to: '@insider', message: 'Can you read a contract?' })
    const heard = recording(here)
    await stranger.send({ title: 'Our contract with Norden', message: 'Who can read it?' })
    const lost = await until('the decision', async () => (await b.operator('GET', `/projects/${other}`)).messages.find((m: any) => m.to.length > 0))
    expect(lost).toMatchObject({ deliveries: [], unknown: ['@insider'] })
    await until('the other thread to concern nobody', async () => (await b.operator('GET', `/projects/${other}`)).threads.some((t: any) => t.status === 'nobody'))
    expect(heard, 'its interest stops at its project too').toEqual([])
    await stranger.close()
  } finally {
    await b.platform.project(other).close()
    await discard(other)
  }
})

it('a person opens the board as themselves: what they may read, in their own name', async () => {
  const secret = await post('nina', 'pay', { title: 'Ines', text: 'Ines gets 52,000 a year' })
  const [omar, nina] = await Promise.all(['omar', 'nina'].map(async name => { const ask = await b.as(name); return (method: string, url: string, body?: object) => ask(method, `/v1/me${url}`, body) })) as [Me, Me]
  const seen = await omar('GET', '/board')
  expect(seen.body.you).toBe('omar')
  expect(JSON.stringify(seen.body), 'neither the forum, nor a word of it').not.toMatch(/"pay"|52,000|forum\.pay/)
  expect(JSON.stringify((await nina('GET', '/board')).body)).toContain('52,000')
  expect((await omar('GET', `/projects/${b.project}/messages/${secret.ref}`)).status).toBe(404)
  expect((await omar('GET', `/projects/${b.project}/trace?phrase=52,000`)).body).toEqual([])
  expect((await omar('POST', `/projects/${b.project}/messages/${secret.ref}/wrong`, { reason: 'no' })).status).toBe(404)
  expect((await omar('POST', `/projects/${b.project}/forums/pay/posts`, { text: 'let me in' })).status, 'as for a forum that does not exist').toBe(404)
  expect((await omar('POST', `/projects/${b.project}/forums/legal/posts`, { by: 'nina', text: 'I resign' })).status).toBe(400)
  await expect(b.operator('POST', `/projects/${b.project}/forums/legal/posts`, { text: 'We all resign' }), 'nor can the operator').rejects.toThrow('open the board as one of the people')
  const mine = await omar('POST', `/projects/${b.project}/forums/legal/posts`, { text: 'signed by me' })
  const { messages } = await b.snapshot()
  expect(messages.find(m => m.ref === mine.body.ref)).toMatchObject({ sender: 'person:omar' })
  await expect(b.agent('nina', {}, 'omar'), 'an agent cannot take the name of a person').rejects.toThrow('nina is a person here')
})

it('what happens in a private forum shows nowhere else: not in a post it led to, nor in a count, nor by guessing', async () => {
  const clerk = await b.agent('clerk', {}, 'nina')
  clerk.start(async wake => { if (wake.forum === 'pay') await clerk.send({ forum: 'general', title: 'A new badge', message: 'Badge 12 is ready' }) })
  const ask = await b.as('omar')
  const omar: Me = (method, url, body) => ask(method, `/v1/me${url}`, body)
  const countsFor = async () => { const { agents, people, totals } = (await omar('GET', '/board')).body.projects[0]; return { totals: totals.messages, clerk: agents.find((a: any) => a.name === 'clerk').wakesLastHour, nina: people.find((p: any) => p.name === 'nina').answered } }
  const before = await countsFor()
  const secret = await post('nina', 'pay', { to: ['@clerk'], text: 'Badge for Ines' })
  const badge = await until('what it led to', async () => (await b.snapshot()).messages.find(m => m.text === 'Badge 12 is ready'))
  await until('the clerk to be done', async () => (await b.snapshot()).agents.find(a => a.name === 'clerk')!.running === 0)
  expect(badge.cause, 'the board knows where it comes from').toMatchObject({ ref: secret.ref, source: 'declared' })
  expect(await countsFor(), 'one post more, and nothing else').toEqual({ ...before, totals: before.totals + 1 })

  const { token } = await b.platform.register(b.project, { name: 'analyst', description: '', owner: 'omar' })
  const [partitionId = '', offset = ''] = badge.ref.split(':')[1]!.split('-')
  const page = await fetch(`${gatewayConfig.recordsUrl}/gateway/v2/topics/forum.general/records?${new URLSearchParams({ partitionId, offset, maxRecords: '1' })}`, { headers: { authorization: `Basic ${Buffer.from(`analyst:${token}`).toString('base64')}` } })
  expect(await page.text(), 'the record itself, read by an agent of somebody else').toMatch(/^(?=.*Badge 12)(?!.*pay:)/s)

  const mine = await omar('POST', `/projects/${b.project}/forums/general/posts`, { text: 'The door is open' })
  const guess = (also: string) => omar('POST', `/projects/${b.project}/messages/${mine.body.ref}/wrong`, { reason: 'no', also: [also] })
  const [real, invented] = [await guess(secret.ref), await guess('pay:5-999')]
  expect([real.status, invented.status]).toEqual([404, 404])
  expect(real.body.error.replace(secret.ref, '')).toBe(invented.body.error.replace('pay:5-999', ''))
  expect((await b.snapshot()).messages.find(m => m.ref === secret.ref)!.restsOn).toBeUndefined()

  // Nor when the clerk tells somebody there about what it read here, and that turns out to be wrong
  const [teller, listener] = await Promise.all([b.agent('teller', {}, 'nina'), b.agent('hidden-listener', {}, 'nina')])
  teller.start(async wake => { if (!wake.correction) await teller.send({ forum: 'pay', to: '@hidden-listener', message: 'Pay day moves' }) })
  const heard = recording(listener)
  const claim = (await omar('POST', `/projects/${b.project}/forums/general/posts`, { to: ['@teller'], text: 'Pay day is the 31st' })).body.ref
  await until('it to be passed on', () => heard.length === 1)
  await until('every new thread to be judged', async () => (await b.snapshot()).messages.every(m => !m.judging || m.scores))
  await until('the teller to be done with it', async () => (await b.snapshot()).messages.find(m => m.ref === claim)!.deliveries[0]!.outcome === 'done')
  const idle = (await omar('GET', '/changes')).body.version
  await post('nina', 'pay', { text: 'Between us' })
  expect((await omar('GET', '/changes')).body.version, 'the page of Omar has no reason to load again').toBe(idle)
  const marked = await omar('POST', `/projects/${b.project}/messages/${claim}/wrong`, { reason: 'It is the 25th' })
  await until('the correction to reach them', () => heard.length === 2)
  expect(marked.body).toEqual({ told: ['teller'], untold: [] })
  const { messages, threads } = (await omar('GET', '/board')).body.projects[0]
  const details = (await omar('GET', `/projects/${b.project}/messages/${claim}`)).body
  const search = (await omar('GET', `/projects/${b.project}/trace?phrase=25th`)).body
  expect(JSON.stringify([messages, threads, details, search])).not.toContain('hidden-listener')
  expect(JSON.stringify((await b.snapshot()).messages), 'the operator sees it').toContain('hidden-listener')
})

it('a project whose creation stopped half way is created by the next try', async () => {
  const half = freshProject('half')
  await b.platform.gateway.applyAccess(half, { agents: [], stopped: [], people: [] })
  try {
    await b.platform.applyPolicy(policyOf(half))
    expect((await b.operator('GET', `/projects/${half}`)).forums).toHaveLength(1)
  } finally {
    await b.platform.project(half).close()
    await discard(half)
  }
})

it('a forum opens and closes while everybody works', async () => {
  const [keeper, away] = await Promise.all([b.agent('keeper', {}, 'omar'), b.agent('away', {}, 'omar')])
  const wakes = recording(keeper)
  await post('omar', 'legal', { to: ['@away'], text: 'waits in a forum it is about to lose' })
  await b.platform.applyPolicy(policyOf(b.project, { forums: [...forums.filter(f => f.name !== 'legal'), { name: 'legal', members: ['lea'] }, { name: 'office' }] }))
  const { ref } = await until('the new forum', () => keeper.send({ forum: 'office', to: '@keeper', message: 'desk 12' }).catch(() => undefined))
  expect(ref).toMatch(/^office:/)
  await expect(keeper.send({ forum: 'legal', message: 'still here?' })).rejects.toMatchObject({ status: 403 })
  await keeper.send({ to: '@keeper', message: 'nothing to itself' })
  await post('omar', 'office', { to: ['@keeper', '@away'], text: 'still listening?' })
  const back = recording(away)
  await until('the one that was away', () => back.length > 0)
  expect(back.map(w => w.text), 'not what it may no longer read, and that does not stop it').toEqual(['still listening?'])
  await until('its mail after the change', () => wakes.some(w => w.text === 'still listening?'))
  expect((await b.snapshot()).messages.length, 'what was said before is still there').toBeGreaterThan(3)

  // A forum that goes, while people write
  const before = (await b.snapshot()).messages.find(m => m.text === 'desk 12')!
  let changing = true
  const posted: string[] = []
  // In one thread: a new one each time would keep the decision model busy for the other proofs
  const writing = (async () => { for (let i = 0; changing; i++) { await keeper.send({ message: `during ${i}`, conversation: 'during' }); posted.push(`during ${i}`) } })()
  await b.platform.applyPolicy(policyOf(b.project, { forums: [{ name: 'general' }] }))
  changing = false
  await writing
  expect(posted.length, 'enough of them for the change to matter').toBeGreaterThan(5)
  const during = async () => (await b.snapshot()).messages.map(m => m.text ?? '').filter(t => t.startsWith('during'))
  await until('all of them', async () => (await during()).length >= posted.length)
  expect((await during()).sort(), 'each is there, once').toEqual(posted.toSorted())
  expect((await b.operator('GET', `/projects/${b.project}/messages/${before.ref}`)).consequences.text, 'what was said in the forum that is gone').toBe('desk 12')
  await b.platform.applyPolicy(policyOf(b.project, { forums: [...forums, { name: 'office' }] }))
})

it('work goes from one forum to another, and the link is kept', async () => {
  const [support, writer] = await Promise.all([b.agent('support', {}, 'sam'), b.agent('writer', {}, 'mia')])
  support.start(async wake => void (await support.send({ forum: 'office', title: 'Stop the campaign', to: '@writer', message: 'Three people had a rash' })))
  const wakes = recording(writer)
  const asked = await post('sam', 'general', { title: 'Rashes', text: 'What do we do?', to: ['@support'] })
  const [wake] = await until('the other forum', () => wakes.length > 0 && wakes)
  expect(wake).toMatchObject({ forum: 'office', title: 'Stop the campaign', from: 'support', initiator: 'sam', depth: 1 })
  expect(wake!.conversation).not.toBe(asked.conversation)
  expect((await b.snapshot()).messages.find(m => m.ref === wake!.ref)!.cause).toMatchObject({ ref: asked.ref })
})
