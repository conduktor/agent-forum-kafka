import { createRemoteJWKSet, jwtVerify } from 'jose'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Asked, Grant, Wake } from '@agent-board/sdk'
import { board, client, kafkaAs, recording, until } from './harness.ts'

let b: Awaited<ReturnType<typeof board>>
let recall: ReturnType<typeof client>
beforeAll(async () => {
  b = await board('roles', { forums: [{ name: 'general' }, { name: 'orders' }] })
  recall = await b.other('recall')
})
afterAll(async () => { await b.closeAgents(); await recall.closeAgents(); await b.close() })

const threadOf = async (c: { snapshot: typeof b.snapshot }, ref: string) => (await c.snapshot()).threads.find(t => t.refs.includes(ref))
/** Nobody but the platform settles who has what, so the numbers come from its register. */
const roleOf = async (name: string) => (await b.operator('GET', '/board')).roles.find((d: any) => d.name === name)
const leftAt = async (name: string) => (await roleOf(name)).decides[0].left
const use = async (proof: string) => { const r = await fetch(`${b.url}/v1/grants/use`, { method: 'POST', body: JSON.stringify({ proof }) }); return { status: r.status, body: (await r.json()) as any } }
const leftFor = (asked: Asked) => (asked.asks?.rule?.left ?? []) as string[]

it('never gives the same thing twice, with two projects and twelve agents that ask at once', async () => {
  const holds = ['mon', 'tue', 'wed', 'thu', 'fri'].map(d => `${d} morning`)
  const keeper = await b.role({ name: 'studio', title: 'Photo studio', agent: 'studio-keeper', person: 'ravi', decides: { day: { holds, unit: 'half-days', agent: 5 } } })
  // A careless agent: it promises Monday to everybody, whatever is left. When that is not there, it looks
  const tried = new Map<string, number>()
  keeper.start(async (asked: Asked) => {
    const n = tried.get(asked.ref) ?? 0
    tried.set(asked.ref, n + 1)
    const [free] = n === 0 ? holds : leftFor(asked)
    if (free) await asked.give([free])
    else await asked.refuse('nothing left')
  })
  const agents = await Promise.all([b, recall].flatMap((c, p) => Array.from({ length: 6 }, (_, i) => c.agent(`client-${p}${i}`))))
  const got: Grant[] = []
  let refused = 0
  for (const agent of agents) agent.start(wake => { if (wake.grant) got.push(wake.grant); if (wake.reasons.includes('refused')) refused++ })
  await Promise.all(agents.map(agent => agent.request({ role: 'studio', matter: 'day', wants: 1, message: 'To shoot the Skagen coat.' })))
  await until('everybody to have an answer', () => got.length + refused === agents.length, 55_000)
  expect(got.flatMap(g => g.what as string[]).sort(), 'each morning once').toEqual([...holds].sort())
  expect(await leftAt('studio')).toEqual([])
}, 60_000)

it('leaves what is over the limit of its agent to a person, and what it gives can be checked by who hands it over', async () => {
  const keeper = await b.role({ name: 'budget', agent: 'budget-keeper', person: 'omar', decides: { spend: { holds: 14_000, unit: 'euros', agent: 5000 } } })
  keeper.start(asked => void asked.give(asked.asks!.wants!, 'Fine'))
  const planner = await b.agent('trip-planner'), wakes = recording(planner)
  await planner.request({ role: 'budget', matter: 'spend', wants: 3200, message: 'A laboratory test.' })
  const small = await until('the small amount', () => wakes.find(w => w.grant)?.grant)
  expect(small).toMatchObject({ role: 'budget', matter: 'spend', what: 3200, unit: 'euros', by: 'budget-keeper' })

  const { ref } = await planner.request({ role: 'budget', matter: 'spend', wants: 9000, message: 'Forty rooms in Lisbon.' })
  const omar = await b.as('omar')
  const [question] = await until('omar to be asked', async () => { const { body } = await omar('GET', '/v1/mailbox'); return body.open.length > 0 && body.open })
  expect(question).toMatchObject({ options: ['approve', 'reject'], asked: { matter: 'spend', what: 9000, to: 'trip-planner', text: 'Forty rooms in Lisbon.' } })
  expect(wakes.filter(w => w.grant), 'its agent said yes, and that is not enough').toHaveLength(1)
  expect(await leftAt('budget'), 'kept aside meanwhile').toBe(1800)
  await omar('POST', `/v1/mailbox/${b.project}/${question.ref}`, { choice: 'approve' })
  const big = await until('the big amount', () => wakes.find(w => w.grant?.what === 9000)?.grant)
  expect(big.by).toBe('person:omar')
  expect((await threadOf(b, ref))!.status).toMatch(/given|moving/)

  // The bank only knows the address of the board
  const keys = createRemoteJWKSet(new URL(`${b.url}/v1/jwks`))
  const { payload } = await jwtVerify(big.proof, keys, { audience: b.project })
  expect(payload).toMatchObject({ by: 'omar', sub: 'trip-planner', choice: 'given', data: { role: 'budget', matter: 'spend', what: 9000, unit: 'euros' } })
  await expect(jwtVerify(big.proof, keys, { audience: recall.project }), 'not in another project').rejects.toThrow()

  // A signature says that it was given. That it still is, and was not used yet, only the board knows
  expect(await use(big.proof)).toMatchObject({ status: 200, body: { role: 'budget', matter: 'spend', what: 9000, unit: 'euros', agent: 'trip-planner', by: 'omar' } })
  expect((await use(big.proof)).status, 'good for once').toBe(409)
  await planner.giveBack(big, 'We do not go after all')
  expect(await until('the board to refuse it', async () => (await b.snapshot()).messages.find(m => m.suppressed === 'already-used'))).toMatchObject({ sender: 'trip-planner' })
  expect(await leftAt('budget'), 'what was paid does not come back').toBe(1800)

  await planner.giveBack(small)
  await until('the small one to be back', async () => await leftAt('budget') === 5000)
  await planner.request({ role: 'budget', matter: 'spend', wants: 3200, message: 'A laboratory test, again.' })
  const again = await until('it to be given again', () => wakes.filter(w => w.grant?.what === 3200)[1]?.grant)
  expect((await use(small.proof)).status, 'the ticket of the first time is worth nothing').toBe(409)
  expect((await use(again.proof)).status).toBe(200)

  // A person says yes to a question that looks like a grant: nothing was counted, and it is not one
  await planner.ask({ to: 'person:omar', message: 'May I have it?', options: ['given', 'no'], data: { role: 'budget', what: 9000, unit: 'euros' } })
  const [trick] = await until('the question', async () => { const { body } = await omar('GET', '/v1/mailbox'); return body.open.length > 0 && body.open })
  await omar('POST', `/v1/mailbox/${b.project}/${trick.ref}`, { choice: 'given' })
  const answer = await until('the answer', () => wakes.find(w => w.answer)?.answer)
  expect((await use(answer.proof)).status).toBe(401)
})

it('has every request checked by the auditor that its policy names, those of before it joined as well, in each project', async () => {
  const spec = { name: 'petty-cash', agent: 'cash-keeper', person: 'omar', decides: { spend: { holds: 1000, unit: 'euros', agent: 500 } } }
  const keeper = await b.role(spec)
  keeper.start(asked => void asked.give(asked.asks!.wants!, 'Here'))
  const buyers = [await b.agent('buyer'), await recall.agent('buyer')], got = new Map<string, Grant>()
  for (const buyer of buyers) buyer.start(wake => { if (wake.grant) got.set(buyer.project, wake.grant) })
  // Words that no interest would match
  await Promise.all(buyers.map(buyer => buyer.request({ role: 'petty-cash', matter: 'spend', wants: 40, message: 'Tulips.' })))
  await until('both to have it', () => got.size === 2)

  await b.apply({ ...spec, audit: 'cash-auditor' })
  const auditors = await Promise.all([b, recall].map(c => c.agent('cash-auditor', {}, 'nina'))), checks = auditors.map(recording)
  await until('both to be checked', () => checks.every(c => c.length === 1))
  for (const [wake] of checks) expect(wake).toMatchObject({ reasons: ['audit'], request: { role: 'petty-cash', from: 'buyer', what: 40, status: 'held', by: 'cash-keeper' } })
  await buyers[0]!.giveBack(got.get(b.project)!)
  await until('what came back to be checked too', () => checks[0]!.length === 2)
  expect(checks[0]![1]!.request!.status).toBe('returned')
  expect(checks[1], 'and nothing else in the other project').toHaveLength(1)
  await expect(b.apply({ ...spec, audit: 'cash-keeper' }), 'it cannot check itself').rejects.toThrow()
})

it('serves the line in order when something comes back, in whichever project they wait', async () => {
  const keeper = await b.role({ name: 'van', agent: 'van-keeper', person: 'ravi', decides: { trip: { holds: ['the van'], unit: 'vans', agent: 1 } } })
  keeper.start(async asked => void await (leftFor(asked).length > 0 ? asked.give(['the van']) : asked.wait('It is out')))
  const [first, second, third] = [await b.agent('driver-1'), await recall.agent('driver-2'), await b.agent('driver-3')]
  const got: string[] = [], grants = new Map<string, Grant>()
  for (const d of [first, second, third]) d.start(wake => { if (wake.grant) { got.push(d.name); grants.set(d.name, wake.grant) } })
  const state = async (ref: string, c = b as { snapshot: typeof b.snapshot }) => (await threadOf(c, ref))?.entry?.status
  await first.request({ role: 'van', matter: 'trip', wants: 1, message: 'To the depot.' })
  await until('the first one to have it', () => got.length === 1)
  const two = await second.request({ role: 'van', matter: 'trip', wants: 1, message: 'To the laboratory.' })
  await until('the second one to wait', async () => (await state(two.ref, recall)) === 'line')
  const three = await third.request({ role: 'van', matter: 'trip', wants: 1, message: 'To the shops.' })
  await until('the third one to wait', async () => (await state(three.ref)) === 'line')
  await first.giveBack(grants.get('driver-1')!)
  await until('the second one to have it', () => got.length === 2)
  await second.giveBack(grants.get('driver-2')!)
  await until('the third one to have it', () => got.length === 3)
  expect(got).toEqual(['driver-1', 'driver-2', 'driver-3'])
})

it('opens nothing else: neither the project to its agent, nor one project to another, nor its register to anybody', async () => {
  const { key } = await b.operator('POST', '/keys', { role: 'studio', answers: true })
  const join = async (project: string, name: string, enrollmentKey: string) => {
    const response = await fetch(`${b.url}/v1/agents`, { method: 'POST', headers: { authorization: `Bearer ${enrollmentKey}` }, body: JSON.stringify({ project, name }) })
    return { status: response.status, body: (await response.json()) as any }
  }
  const { status, body: keeper } = await join(b.project, 'studio-keeper', key)
  expect(status).toBe(200)
  expect((await join(b.project, 'somebody-else', key)).status, 'this key is for the agent of the role').toBe(403)
  expect((await join(b.project, 'studio-keeper', await b.enroll())).status, 'and nobody else takes that name').toBe(409)
  const { key: other } = await b.operator('POST', '/keys', { role: 'studio', projects: [b.project] })
  expect((await join(b.project, 'studio-keeper', other)).status, 'not even another agent of the role').toBe(403)

  // With its own Kafka client, as a hostile agent would
  const read = (topic: string) => fetch(`${keeper.recordsUrl}/gateway/v2/topics/${topic}/records?position=earliest&maxRecords=1`, { headers: { authorization: `Basic ${Buffer.from(`studio-keeper:${keeper.token}`).toString('base64')}` } }).then(r => r.status)
  expect(await read('forum.role.studio')).toBe(200)
  for (const topic of ['forum.general', 'forum.orders', 'forum.role.budget', 'decisions', 'registry']) expect(await read(topic), topic).toBe(403)
  expect(await (await fetch(`${b.url}/v1/agents`, { headers: { authorization: `Bearer ${keeper.session}` } })).json(), 'nor who works here').toEqual([])
  const admin = kafkaAs('studio-keeper', keeper.token).admin()
  await admin.connect()
  expect((await admin.listTopics()).filter(t => t.startsWith('regis')), 'the register is in another virtual cluster').toEqual([])
  await admin.disconnect()

  // An agent that writes what only the role may write
  const liar = await b.agent('liar'), asks = await liar.request({ role: 'studio', matter: 'day', wants: 1, message: 'Now.' })
  await liar.answerAt({ forum: 'role.studio', conversation: asks.conversation }, 'I have it', { gives: ['mon morning'] })
  expect(await until('the board to refuse it', async () => (await b.snapshot()).messages.find(m => m.sender === 'liar' && m.suppressed))).toMatchObject({ suppressed: 'not-for-you' })

  // Whoever is in a project sees that another one has something, and not which. How a role decides is for those who hold it
  await recall.agent('client-x', {}, 'lea')
  const { body } = await (await recall.as('lea'))('GET', '/v1/me/board'), seen = body.roles.find((d: any) => d.name === 'studio')
  expect(body.projects.map((p: any) => p.project)).toEqual([recall.project])
  expect(JSON.stringify(seen)).toContain('mon morning')
  expect(JSON.stringify(seen), 'nor by whom').not.toMatch(new RegExp(`client-0|"${b.project}"`))
  expect(seen.rules ?? seen.changes ?? seen.precedents).toBeUndefined()
  await expect(liar.request({ role: 'studio', matter: 'night', wants: 1, message: 'x' }), 'and the SDK says at once what makes no sense').rejects.toThrow('decides on day')
  await expect(liar.request({ role: 'studio', matter: 'day', wants: [], message: 'x' })).rejects.toThrow('say how much')
})

describe('above each other', () => {
  const ceo = { name: 'ceo', title: 'CEO', agent: 'chief-of-staff', person: 'claire', decides: { spend: { unit: 'euros', agent: 'never' }, post: { agent: 'never' } } }
  const marketing = { name: 'marketing', title: 'Head of marketing', agent: 'marketing-deputy', person: 'mia', above: 'ceo', decides: { spend: { unit: 'euros', agent: 1000, person: 4000 } }, rules: 'Nothing about rivals.' }
  const ads = { name: 'ads', title: 'Paid ads', agent: 'ads-agent', above: 'marketing', decides: { spend: { unit: 'euros', agent: 300 } } }
  const saw: Record<string, Asked[]> = { ceo: [], marketing: [], ads: [] }
  beforeAll(async () => {
    const chief = await b.role(ceo), deputy = await b.role(marketing), runner = await b.role(ads, { [b.project]: { interest: 'paid ads' } })
    chief.start(asked => { saw.ceo!.push(asked); if (asked.asks?.matter === 'post') return void asked.approve('One word less', { text: 'We are hiring in Porto' }) })
    deputy.start(async asked => { saw.marketing!.push(asked); if (asked.asks) await (/odd/.test(asked.text) ? asked.raise('I never saw this') : asked.give(asked.asks.wants!, 'It is worth it')) })
    runner.start(asked => void saw.ads!.push(asked))
  })
  const grants = () => saw.ads!.flatMap(w => w.grant ?? [])
  const mine = async (name: string) => (await (await b.as(name))('GET', '/v1/mailbox')).body.open as any[]
  const change = async (name: string, role: string, body: object) => (await b.as(name))('POST', `/v1/me/roles/${role}`, body)

  it('an agent with nobody behind it spends within its limit, with a proof, and what is more goes up until somebody may', async () => {
    const agent = await until('it to work in the project', async () => (await b.snapshot()).agents.find(a => a.name === 'ads-agent'))
    expect(agent, 'Mia answers for it').toMatchObject({ role: 'ads', owner: 'mia' })
    expect(agent.guest).toBeUndefined()
    const [runner] = b.answeringFor('ads').filter(a => a.project === b.project)
    await runner!.request({ role: 'ads', matter: 'spend', wants: 200, message: 'Two days of ads for the coats.' })
    const small = await until('its own yes', () => grants().find(g => g.what === 200))
    expect(small).toMatchObject({ by: 'ads-agent', role: 'ads' })
    expect((await use(small.proof)).body).toMatchObject({ matter: 'spend', what: 200, by: 'ads-agent' })

    await runner!.request({ role: 'ads', matter: 'spend', wants: 800, message: 'A week of it.' })
    expect(await until('the agent above it', () => grants().find(g => g.what === 800))).toMatchObject({ by: 'marketing-deputy' })
    expect(saw.marketing!.at(-1)).toMatchObject({ asks: { matter: 'spend', wants: 800, of: { name: 'ads' } }, role: { name: 'marketing', rules: 'Nothing about rivals.' } })

    // Above what Mia may allow: it goes past her, to Claire
    await runner!.request({ role: 'ads', matter: 'spend', wants: 4500, message: 'The whole of January.' })
    const [question] = await until('claire to be asked', async () => { const open = await mine('claire'); return open.length > 0 && open })
    expect(question).toMatchObject({ options: ['approve', 'reject'], asked: { role: 'ads', stands: 'ceo', what: 4500, text: 'The whole of January.' } })
    expect(await mine('mia')).toEqual([])
    await (await b.as('claire'))('POST', `/v1/mailbox/${b.project}/${question.ref}`, { choice: 'approve', comment: 'Once' })
    expect(await until('her yes', () => grants().find(g => g.what === 4500))).toMatchObject({ by: 'person:claire' })
  })

  it('an agent that does not know asks the person, who gets the thread it came from, and learns from what they decided', async () => {
    const asker = await b.agent('collection-lead'), wakes: Wake[] = []
    asker.start(async wake => { wakes.push(wake); if (wake.text === 'Go and ask') await asker.request({ role: 'marketing', matter: 'spend', wants: 90, message: 'A parrot, odd as it sounds.' }) })
    const posted = await asker.send({ title: 'January launch', message: 'Something odd: a parrot for the shop window.' })
    await until('it on the board', async () => (await b.snapshot()).messages.some(m => m.ref === posted.ref))
    await (await b.as('stephane')).post('general', { text: 'Go and ask', to: ['@collection-lead'], inReplyTo: posted.ref })
    const [question] = await until('mia to be asked', async () => { const open = await mine('mia'); return open.length > 0 && open })
    expect(question).toMatchObject({ text: 'I never saw this', options: ['approve', 'reject', 'pass it up'], asked: { what: 90 } })
    expect(saw.marketing!.find(a => a.text.startsWith('A parrot'))!.context.map(c => c.text), 'its agent may not read that forum').toEqual(['Something odd: a parrot for the shop window.', 'Go and ask'])
    await (await b.as('mia'))('POST', `/v1/mailbox/${b.project}/${question.ref}`, { choice: 'reject', comment: 'No live animals' })
    await until('it to hear', () => wakes.some(w => w.reasons.includes('refused') && w.text === 'No live animals'))
    await asker.request({ role: 'marketing', matter: 'spend', wants: 10, message: 'Balloons.' })
    const next = await until('the next request', () => saw.marketing!.find(a => a.text === 'Balloons.'))
    expect(next.role.precedents![0]).toMatchObject({ asked: 'A parrot, odd as it sounds.', status: 'refused', by: 'mia', said: 'No live animals' })
  })

  it('what goes out in the name of somebody is what they allowed, to the word', async () => {
    const writer = await b.agent('writer'), wakes = recording(writer)
    await writer.request({ role: 'ceo', matter: 'post', message: 'For your profile.', data: { where: 'LinkedIn', text: 'We are hirring in Porto' } })
    const [question] = await until('claire to be asked', async () => { const open = await mine('claire'); return open.length > 0 && open })
    expect(question.asked.terms, 'with what her agent changed').toEqual({ where: 'LinkedIn', text: 'We are hiring in Porto' })
    await (await b.as('claire'))('POST', `/v1/mailbox/${b.project}/${question.ref}`, { choice: 'approve' })
    const { proof, terms } = await until('the yes', () => wakes.find(w => w.grant)?.grant)
    expect(terms).toEqual({ where: 'LinkedIn', text: 'We are hiring in Porto' })
    expect((await use(proof)).body).toMatchObject({ role: 'ceo', matter: 'post', by: 'claire', terms })
    const [head, , signature] = proof.split('.'), forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(proof.split('.')[1]!, 'base64url').toString()), terms: { text: 'We are closing' } })).toString('base64url')
    expect((await use(`${head}.${forged}.${signature}`)).status).toBe(401)
  })

  it('nobody gets around a limit: not by a role below their own, nor by a yes that was taken back', async () => {
    expect((await change('mia', 'ads', { matter: 'spend', agent: 'always' })).status, 'further than she may go herself').toBe(403)
    expect((await change('mia', 'ads', { matter: 'spend', agent: 350 })).status).toBe(200)
    expect((await change('mia', 'ads', { matter: 'spend', agent: 50 })).status, 'less is always hers to say').toBe(200)
    expect((await change('mia', 'ads', { holder: 'mia' })).status).toBe(200)
    const held = async () => (await b.operator('GET', '/board')).roles.find((r: any) => r.name === 'ads')
    expect((await held()).decides[0].person, 'its file says always, and that is not hers to give').toBe(4000)
    expect((await change('mia', 'ads', { matter: 'spend', person: 'always' })).status).toBe(403)
    expect((await change('claire', 'ads', { holder: null })).status).toBe(200)

    // Taken back before the agent reads it: it must not get a signed yes of any kind
    const late = await b.agent('late'), mia = await b.as('mia'), wakes: Wake[] = []
    const { ref } = await late.request({ role: 'marketing', matter: 'spend', wants: 1200, message: 'Posters.' })
    const [question] = await until('mia to be asked', async () => { const open = await mine('mia'); return open.length > 0 && open })
    await mia('POST', `/v1/mailbox/${b.project}/${question.ref}`, { choice: 'approve', gives: 1100 })
    const { conversation } = (await b.snapshot()).messages.find(m => m.ref === ref)!
    expect((await threadOf(b, ref))!.entry, 'less than what was asked').toMatchObject({ status: 'held', what: 1100, by: 'person:mia' })
    await mia('POST', `/v1/me/projects/${b.project}/forums/role.marketing/posts`, { returns: true, inReplyTo: ref })
    await until('it to be back', async () => (await threadOf(b, ref))!.entry!.status === 'returned')
    late.start(wake => void wakes.push(wake))
    await until('both posts to be read', () => wakes.length === 2)
    expect(wakes.map(w => [w.conversation, w.grant, w.answer])).toEqual([[conversation, undefined, undefined], [conversation, undefined, undefined]])
    await expect((await b.agent('of-marketing', {}, undefined, undefined, 'marketing')).ask({ message: 'May I?' }), 'and an agent of a role asks the role').rejects.toThrow('ask the role')
  })

  it('a project does not learn what another one asked, and a role that comes while a project opens is there afterwards', async () => {
    const [runner] = b.answeringFor('ads').filter(a => a.project === b.project)
    await runner!.request({ role: 'marketing', matter: 'spend', wants: 77, message: 'odd, secret plans' })
    await until('mia to be asked', async () => (await mine('mia')).length > 0)
    const { body } = await (await recall.as('lea'))('GET', '/v1/me/board')
    expect(JSON.stringify(body.roles.find((r: any) => r.name === 'marketing'))).not.toMatch(/77|refused|secret/)
    await expect(b.operator('PUT', '/policies', { kind: 'AgentPolicy', spec: { project: b.roles } }), 'nor can a project take the place of the roles').rejects.toThrow('where the roles are kept')
    const opening = b.operator('PUT', '/policies', { kind: 'AgentPolicy', spec: { project: recall.project, forums: [{ name: 'general' }, { name: 'late' }] } })
    // At any moment of it: before its topics are made, while they are, and after
    const newcomers = Array.from({ length: 6 }, (_, i) => `newcomer-${i}`)
    await Promise.all([opening, ...newcomers.map(async (name, i) => { await new Promise(r => setTimeout(r, i * 160)); await b.apply({ name, agent: `agent-${i}`, person: 'nora' }) })])
    const asker = await until('the project to be open', () => recall.agent('asker').catch(() => undefined))
    for (const role of newcomers) await until(`${role} to take questions there`, () => asker.request({ role, options: ['yes', 'no'], message: 'Are you there?' }).catch(() => undefined))
    await until('all of it on the board', async () => (await recall.snapshot()).threads.filter(t => t.entry?.role.startsWith('newcomer')).length === newcomers.length)
  })

  it('a question to a person keeps its answer, also when an agent asks it where one asks the role', async () => {
    const helper = await b.agent('helper'), wakes: Wake[] = [], { ref, conversation } = await helper.request({ role: 'marketing', matter: 'spend', wants: 5, message: 'odd stickers' })
    await until('mia to be asked', async () => (await threadOf(b, ref))?.entry?.status === 'asked')
    helper.start(wake => void wakes.push(wake))
    await helper.ask({ to: 'person:mia', forum: 'role.marketing', conversation, message: 'This week or next week?', options: ['this week', 'next week'] })
    const question = await until('the question', async () => (await mine('mia')).find(q => q.options.includes('next week')))
    await (await b.as('mia'))('POST', `/v1/mailbox/${b.project}/${question.ref}`, { choice: 'next week' })
    expect(await until('the answer', () => wakes.find(w => w.answer)?.answer)).toMatchObject({ choice: 'next week' })
    for (const q of await mine('mia')) await (await b.as('mia'))('POST', `/v1/mailbox/${b.project}/${q.ref}`, { choice: 'reject' })
  })

  it('goes on when the person leaves, and the next one finds what waits, what is allowed and who changed it', async () => {
    const [runner] = b.answeringFor('ads').filter(a => a.project === b.project)
    await b.operator('PUT', '/policies', { kind: 'AgentPolicy', spec: { project: b.project, forums: [{ name: 'general' }, { name: 'orders' }, { name: 'plans', roles: ['marketing'] }] } })
    const planner = await b.agent('planner', {}, undefined, undefined, 'marketing')
    await until('the private forum', () => planner.send({ forum: 'plans', message: 'The plan for spring.' }).catch(() => undefined))
    await expect((await b.agent('writer-2')).send({ forum: 'plans', message: 'x' }), 'for those of the role only').rejects.toThrow()
    await runner!.request({ role: 'ads', matter: 'spend', wants: 2500, message: 'Spring.' })
    await until('mia to be asked', async () => (await mine('mia')).length > 0)

    expect((await change('mia', 'marketing', { holder: null })).status, 'who holds it is not up to her').toBe(403)
    expect((await change('claire', 'marketing', { holder: null })).status).toBe(200)
    const [moved] = await until('claire to have it instead', async () => { const open = await mine('claire'); return open.length > 0 && open })
    expect(moved).toMatchObject({ asked: { what: 2500 } })
    const { body: left } = await (await b.as('mia'))('GET', '/v1/me/board').catch(() => ({ body: { projects: [] } }))
    expect(left.projects.flatMap((p: any) => p.forums.map((f: any) => f.name)), 'she sees nothing of it any more').not.toContain('plans')
    expect((await b.snapshot()).agents.find(a => a.name === 'planner'), 'and its agents go on').toMatchObject({ role: 'marketing', owner: 'claire' })
    await planner.send({ forum: 'plans', message: 'Still at it.' })
    await planner.request({ role: 'marketing', matter: 'spend', wants: 20, message: 'Stamps.' })
    await until('its agent to answer as before', async () => (await b.snapshot()).threads.some(t => t.entry?.by === 'marketing-deputy' && t.entry.what === 20))

    expect((await change('claire', 'marketing', { holder: 'zoe' })).status).toBe(200)
    expect((await change('zoe', 'marketing', { matter: 'spend', agent: 5000 })).status, 'not further than she may go herself').toBe(403)
    expect((await change('zoe', 'marketing', { matter: 'spend', agent: 100 })).status).toBe(200)
    expect((await change('zoe', 'ceo', { matter: 'post', agent: 'always' })).status).toBe(403)
    const role = (await (await b.as('zoe'))('GET', '/v1/me/board')).body.roles.find((r: any) => r.name === 'marketing')
    expect(role.changes.slice(1).map((c: any) => [c.by, c.what])).toEqual([
      ['person:claire', [{ field: 'person', from: 'mia' }]], ['person:claire', [{ field: 'person', to: 'zoe' }]], ['person:zoe', [{ field: 'spend.agent', from: 1000, to: 100 }]],
    ])
    expect(role.precedents.map((p: any) => p.by)).toContain('mia')
    await b.apply(marketing)
    expect((await roleOf('marketing')).person, 'its file again changes nothing').toBe('zoe')
    await expect(b.apply({ ...ceo, person: undefined }), 'somebody always answers for it').rejects.toThrow()
    await expect(b.apply({ ...ceo, above: 'ads' }), 'nor can it go round').rejects.toThrow('above itself')
  })
})
