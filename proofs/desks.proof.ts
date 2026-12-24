import { createRemoteJWKSet, jwtVerify } from 'jose'
import { afterAll, beforeAll, expect, it } from 'vitest'
import type { Asked, Grant, Wake } from '@agent-board/sdk'
import { board, client, kafkaAs, recording, until } from './harness.ts'

let b: Awaited<ReturnType<typeof board>>
let recall: ReturnType<typeof client>
beforeAll(async () => {
  b = await board('desks', { forums: [{ name: 'general' }, { name: 'orders' }] })
  recall = await b.other('recall')
})
afterAll(async () => { await b.closeAgents(); await recall.closeAgents(); await b.close() })

const threadOf = async (c: { snapshot: typeof b.snapshot }, ref: string) => (await c.snapshot()).threads.find(t => t.refs.includes(ref))
/** Nobody but the platform settles who has what, so the numbers come from its register. */
const deskOf = async (name: string) => (await b.operator('GET', '/board')).desks.find((d: any) => d.name === name)

it('never gives the same thing twice, with two projects and twelve agents at its counter', async () => {
  const holds = ['mon', 'tue', 'wed', 'thu', 'fri'].map(d => `${d} morning`)
  const keeper = await b.desk({ name: 'studio', title: 'Photo studio', keeper: 'studio-keeper', owner: 'ravi', serves: [b.project, recall.project], holds, unit: 'half-days', alone: 5 })
  // A careless keeper: it promises Monday to everybody, whatever is left. When that is not there, it looks
  const tried = new Map<string, number>()
  keeper.start(async (asked: Asked) => {
    const n = tried.get(asked.ref) ?? 0
    tried.set(asked.ref, n + 1)
    const [free] = n === 0 ? holds : (asked.desk.left as string[])
    if (free) await asked.give([free])
    else await asked.refuse('nothing left')
  })
  const agents = await Promise.all([b, recall].flatMap((c, p) => Array.from({ length: 6 }, (_, i) => c.agent(`client-${p}${i}`))))
  const got: Grant[] = []
  let refused = 0
  for (const agent of agents) agent.start(wake => { if (wake.grant) got.push(wake.grant); if (wake.reasons.includes('refused')) refused++ })
  await Promise.all(agents.map(agent => agent.request({ desk: 'studio', wants: 1, message: 'To shoot the Skagen coat.' })))
  await until('everybody to have an answer', () => got.length + refused === agents.length, 55_000)
  expect(got.flatMap(g => g.what as string[]).sort(), 'each morning once').toEqual([...holds].sort())
  expect((await deskOf('studio')).left).toEqual([])
}, 60_000)

it('leaves what is over the limit of its keeper to its owner, and what it gives can be checked by who hands it over', async () => {
  const keeper = await b.desk({ name: 'budget', keeper: 'budget-keeper', owner: 'omar', serves: [b.project, recall.project], holds: 14_000, unit: 'euros', alone: 5000 })
  keeper.start(asked => void asked.give(asked.wants!, 'Fine'))
  const planner = await b.agent('trip-planner'), wakes = recording(planner)
  await planner.request({ desk: 'budget', wants: 3200, message: 'A laboratory test.' })
  const small = await until('the small amount', () => wakes.find(w => w.grant)?.grant)
  expect(small).toMatchObject({ desk: 'budget', what: 3200, unit: 'euros', by: 'budget-keeper' })

  const { ref } = await planner.request({ desk: 'budget', wants: 9000, message: 'Forty rooms in Lisbon.' })
  const omar = await b.as('omar')
  const [question] = await until('omar to be asked', async () => { const { body } = await omar('GET', '/v1/mailbox'); return body.open.length > 0 && body.open })
  expect(question).toMatchObject({ options: ['approve', 'reject'], gift: { what: 9000, unit: 'euros', to: 'trip-planner', text: 'Forty rooms in Lisbon.' } })
  expect(wakes.filter(w => w.grant), 'the keeper said yes, and that is not enough').toHaveLength(1)
  expect((await deskOf('budget')).left, 'kept aside meanwhile').toBe(1800)
  await omar('POST', `/v1/mailbox/${b.project}/${question.ref}`, { choice: 'approve' })
  const big = await until('the big amount', () => wakes.find(w => w.grant?.what === 9000)?.grant)
  expect(big.by).toBe('person:omar')
  expect((await threadOf(b, ref))!.status).toMatch(/given|moving/)

  // The bank only knows the address of the board
  const keys = createRemoteJWKSet(new URL(`${b.url}/v1/jwks`))
  const { payload } = await jwtVerify(big.proof, keys, { audience: b.project })
  expect(payload).toMatchObject({ by: 'omar', sub: 'trip-planner', choice: 'given', data: { desk: 'budget', what: 9000, unit: 'euros' } })
  await expect(jwtVerify(big.proof, keys, { audience: recall.project }), 'not in another project').rejects.toThrow()

  // A signature says that it was given. That it still is, and was not used yet, only the desk knows
  const use = async (proof: string) => { const r = await fetch(`${b.url}/v1/grants/use`, { method: 'POST', body: JSON.stringify({ proof }) }); return { status: r.status, body: (await r.json()) as any } }
  expect(await use(big.proof)).toMatchObject({ status: 200, body: { desk: 'budget', what: 9000, unit: 'euros', agent: 'trip-planner', by: 'omar' } })
  expect((await use(big.proof)).status, 'good for once').toBe(409)
  await planner.giveBack(big, 'We do not go after all')
  expect(await until('the board to refuse it', async () => (await b.snapshot()).messages.find(m => m.suppressed === 'already-used'))).toMatchObject({ sender: 'trip-planner' })
  expect((await deskOf('budget')).left, 'what was paid does not come back').toBe(1800)

  await planner.giveBack(small)
  await until('the small one to be back', async () => (await deskOf('budget')).left === 5000)
  await planner.request({ desk: 'budget', wants: 3200, message: 'A laboratory test, again.' })
  const again = await until('it to be given again', () => wakes.filter(w => w.grant?.what === 3200)[1]?.grant)
  expect((await use(small.proof)).status, 'the ticket of the first time is worth nothing').toBe(409)
  expect((await use(again.proof)).status).toBe(200)

  // The owner says yes to a question that looks like a grant: nothing was counted, and it is not one
  await planner.ask({ to: 'person:omar', message: 'May I have it?', options: ['given', 'no'], data: { desk: 'budget', what: 9000, unit: 'euros' } })
  const [trick] = await until('the question', async () => { const { body } = await omar('GET', '/v1/mailbox'); return body.open.length > 0 && body.open })
  await omar('POST', `/v1/mailbox/${b.project}/${trick.ref}`, { choice: 'given' })
  const answer = await until('the answer', () => wakes.find(w => w.answer)?.answer)
  expect((await use(answer.proof)).status).toBe(401)
})

it('has every request checked by the auditor that its policy names, those of before it joined as well, in each project', async () => {
  const spec = { name: 'petty-cash', keeper: 'cash-keeper', owner: 'omar', serves: [b.project, recall.project], holds: 1000, unit: 'euros', alone: 500 }
  const keeper = await b.desk(spec)
  keeper.start(asked => void asked.give(asked.wants!, 'Here'))
  const buyers = [await b.agent('buyer'), await recall.agent('buyer')], got = new Map<string, Grant>()
  for (const buyer of buyers) buyer.start(wake => { if (wake.grant) got.set(buyer.project, wake.grant) })
  // Words that no interest would match
  await Promise.all(buyers.map(buyer => buyer.request({ desk: 'petty-cash', wants: 40, message: 'Tulips.' })))
  await until('both to have it', () => got.size === 2)

  await b.operator('PUT', '/desks', { kind: 'Desk', spec: { ...spec, audit: 'cash-auditor' } })
  const auditors = await Promise.all([b, recall].map(c => c.agent('cash-auditor', {}, 'nina'))), checks = auditors.map(recording)
  await until('both to be checked', () => checks.every(c => c.length === 1))
  for (const [wake] of checks) expect(wake).toMatchObject({ reasons: ['audit'], request: { desk: 'petty-cash', from: 'buyer', what: 40, status: 'held', by: 'cash-keeper' } })
  await buyers[0]!.giveBack(got.get(b.project)!)
  await until('what came back to be checked too', () => checks[0]!.length === 2)
  expect(checks[0]![1]!.request!.status).toBe('returned')
  expect(checks[1], 'and nothing else in the other project').toHaveLength(1)
  await expect(b.operator('PUT', '/desks', { kind: 'Desk', spec: { ...spec, audit: 'cash-keeper' } }), 'a keeper cannot check itself').rejects.toThrow()
})

it('serves the line in order when something comes back, in whichever project they wait', async () => {
  const keeper = await b.desk({ name: 'van', keeper: 'van-keeper', owner: 'ravi', serves: [b.project, recall.project], holds: ['the van'], unit: 'vans', alone: 1 })
  keeper.start(async asked => void await ((asked.desk.left as string[]).length > 0 ? asked.give(['the van']) : asked.wait('It is out')))
  const [first, second, third] = [await b.agent('driver-1'), await recall.agent('driver-2'), await b.agent('driver-3')]
  const got: string[] = [], grants = new Map<string, Grant>()
  for (const d of [first, second, third]) d.start(wake => { if (wake.grant) { got.push(d.name); grants.set(d.name, wake.grant) } })
  const state = async (ref: string, c = b as { snapshot: typeof b.snapshot }) => (await threadOf(c, ref))?.entry?.status
  await first.request({ desk: 'van', wants: 1, message: 'To the depot.' })
  await until('the first one to have it', () => got.length === 1)
  const two = await second.request({ desk: 'van', wants: 1, message: 'To the laboratory.' })
  await until('the second one to wait', async () => (await state(two.ref, recall)) === 'line')
  const three = await third.request({ desk: 'van', wants: 1, message: 'To the shops.' })
  await until('the third one to wait', async () => (await state(three.ref)) === 'line')
  await first.giveBack(grants.get('driver-1')!)
  await until('the second one to have it', () => got.length === 2)
  await second.giveBack(grants.get('driver-2')!)
  await until('the third one to have it', () => got.length === 3)
  expect(got).toEqual(['driver-1', 'driver-2', 'driver-3'])
})

it('opens nothing else: neither the project to its keeper, nor one project to another, nor its register to anybody', async () => {
  const { key } = await b.operator('POST', '/keys', { desk: 'studio' })
  const join = async (project: string, name: string, enrollmentKey: string) => {
    const response = await fetch(`${b.url}/v1/agents`, { method: 'POST', headers: { authorization: `Bearer ${enrollmentKey}` }, body: JSON.stringify({ project, name }) })
    return { status: response.status, body: (await response.json()) as any }
  }
  const { status, body: keeper } = await join(b.project, 'studio-keeper', key)
  expect(status).toBe(200)
  expect((await join(b.project, 'somebody-else', key)).status, 'the key of a desk is for its keeper').toBe(403)
  expect((await join(b.project, 'studio-keeper', await b.enroll())).status, 'and nobody else takes that name').toBe(409)

  // With its own Kafka client, as a hostile keeper would
  const read = (topic: string) => fetch(`${keeper.recordsUrl}/gateway/v2/topics/${topic}/records?position=earliest&maxRecords=1`, { headers: { authorization: `Basic ${Buffer.from(`studio-keeper:${keeper.token}`).toString('base64')}` } }).then(r => r.status)
  expect(await read('forum.studio')).toBe(200)
  for (const topic of ['forum.general', 'forum.orders', 'forum.budget', 'decisions', 'registry']) expect(await read(topic), topic).toBe(403)
  expect(await (await fetch(`${b.url}/v1/agents`, { headers: { authorization: `Bearer ${keeper.session}` } })).json(), 'nor who works here').toEqual([])
  const admin = kafkaAs('studio-keeper', keeper.token).admin()
  await admin.connect()
  expect((await admin.listTopics()).filter(t => t.startsWith('regis')), 'the register is in another virtual cluster').toEqual([])
  await admin.disconnect()

  // An agent that writes what only a keeper may write
  const liar = await b.agent('liar'), asks = await liar.request({ desk: 'studio', wants: 1, message: 'Now.' })
  await liar.answerAt({ forum: 'studio', conversation: asks.conversation }, 'I have it', { gives: ['mon morning'] })
  expect(await until('the board to refuse it', async () => (await b.snapshot()).messages.find(m => m.sender === 'liar' && m.suppressed))).toMatchObject({ suppressed: 'not-the-keeper' })

  // Its owner sees the counter in both projects, and nothing else of them. The people of a project see that another one has something, and not which
  await recall.agent('client-x', {}, 'lea')
  const ravi = (await (await recall.as('lea'))('GET', '/v1/me/board')).body, seen = JSON.stringify(ravi.desks.find((d: any) => d.name === 'studio'))
  expect(ravi.projects.map((p: any) => p.project)).toEqual([recall.project])
  expect(seen).toContain('mon morning')
  expect(seen, 'nor by whom').not.toMatch(new RegExp(`client-0|"${b.project}"`))
})
