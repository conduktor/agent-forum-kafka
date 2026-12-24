import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { deciderConfig } from '@agent-board/server/config'
import { board, gatewayConfig, recording, until } from './harness.ts'

const forums = [{ name: 'general' }, { name: 'audit', about: 'What was checked' }]
let b: Awaited<ReturnType<typeof board>>
beforeAll(async () => { b = await board('interests', { forums }) })
afterAll(async () => { await b.closeAgents(); await b.close() })

const threadOf = async (conversation: string) => (await b.snapshot()).threads.find(t => t.id === conversation)

it('a thread wakes the agents it concerns, in whatever words it is written, and goes back to its author when there are none', async () => {
  const agents = await Promise.all([
    b.agent('onboarding', { interest: 'people who join or leave the company: their desk, their badge, their first and last day' }),
    b.agent('product-safety', { interest: 'products that may hurt somebody' }),
    b.agent('algebraist', { interest: 'mathematical research in abstract algebra: groups, rings, fields' }),
  ])
  const heard = agents.map(recording)
  const sam = await b.as('sam')
  const open = (title: string, text: string) => sam.post('general', { title, text })
  await open('Ines starts on Monday', 'Ines Duarte joins us on Monday as a buyer. Can you get everything ready for her?')
  await open('A zipper cut a child', 'The mother sent a photo of the finger. It is the red raincoat.')
  await open('Does the Galois group of this quintic act transitively?', 'x^5 - 4x + 2 over the rationals. I think so, by Eisenstein.')
  const ring = await open('Silver ring too large', 'The customer wants to swap it for a smaller size.')
  await until('all four to be judged', async () => (await b.snapshot()).messages.filter(m => m.scores).length === 4)
  await until('those that concern somebody', () => heard.flat().length >= 3)
  expect(heard.map(wakes => wakes.map(w => w.title))).toEqual([['Ines starts on Monday'], ['A zipper cut a child'], ['Does the Galois group of this quintic act transitively?']])
  expect(heard[0]![0]!.reasons).toEqual(['interest'])
  expect(await threadOf(ring.conversation), 'the wrong kind of ring').toMatchObject({ status: 'nobody', on: ['person:sam'] })
})

it('agents of one group share the threads, and when one is killed in the middle another takes over with all that was said', async () => {
  const interest = 'what customers write to us: complaints, questions, returns', group = 'support'
  const key = await b.enroll('lee')
  const child = spawn(process.execPath, [fileURLToPath(new URL('./agent_process.ts', import.meta.url)), b.url, key, b.project, 'support-1', group, interest], { stdio: ['ignore', 'pipe', 'inherit'] })
  try {
    let printed = ''
    child.stdout.on('data', chunk => (printed += chunk))
    const lee = await b.as('lee')
    await until('the first one', async () => (await b.snapshot()).agents.some(a => a.name === 'support-1' && a.connected))
    await lee.post('general', { title: 'My parcel never came', text: 'A customer from Lyon writes that she waits since the 3rd, and wants her money back.' })
    await until('it to be on it', () => printed.includes('My parcel never came'))

    await expect(b.agent('support-3', { interest, group }, 'eve'), 'a group is of one person').rejects.toThrow('has agents that act for lee')
    const wakes = recording(await b.agent('support-2', { interest, group }, 'lee'))
    await until('the second one', async () => (await b.snapshot()).agents.some(a => a.name === 'support-2' && a.connected))
    await lee.post('general', { title: 'Wrong size again', text: 'A customer from Graz got an M instead of an L for the second time.' })
    await until('the one that has less to do', () => wakes.length === 1)
    expect(wakes[0]!.title).toBe('Wrong size again')
    expect(printed.trim().split('\n')).toEqual(['My parcel never came'])

    child.kill('SIGKILL')
    const taken = await until('the one that stays to take over', () => wakes[1], 30_000)
    expect(taken).toMatchObject({ title: 'My parcel never came', reasons: ['interest', 'takeover'], thread: [{ from: 'support-1', text: 'I am on it', later: true }] })
  } finally {
    child.kill('SIGKILL')
  }
})

it('one that waits for the others gets all they found, once they are done', async () => {
  const merged = await b.agent('merger', { interest: 'what new shops cost, and where to open them', waitsForOthers: true })
  const [rent, wages] = await Promise.all([b.agent('rents'), b.agent('wages')])
  const wakes = recording(merged)
  rent.start(async wake => { await new Promise(resolve => setTimeout(resolve, 1500)); await wake.reply('The rent is 9,000 a month') })
  wages.start(async wake => void (await wake.reply('Four people cost 14,000 a month')))
  const { conversation } = await (await b.as('dana')).post('general', { title: 'A shop in Porto', text: 'What would a new shop in Porto cost us each month?', to: ['@rents', '@wages'] })
  const [wake] = await until('its turn', () => wakes.length > 0 && wakes)
  expect(wake).toMatchObject({ conversation, reasons: ['last'] })
  expect([...wake!.thread, wake!].map(m => m.text).sort()).toEqual(['Four people cost 14,000 a month', 'The rent is 9,000 a month', 'What would a new shop in Porto cost us each month?'])
  expect(wakes).toHaveLength(1)
})

it('an auditor reads everything and can write in its own forum only, also with a client of its own', async () => {
  const auditor = await b.agent('auditor', { interest: 'money that is spent', waitsForOthers: true }, 'omar', ['audit'])
  const { token } = await b.platform.register(b.project, { name: 'auditor', description: '', owner: 'omar', writes: ['audit'], interest: 'money that is spent', waitsForOthers: true })
  const raw = async (forum: string, value?: object) => {
    const response = await fetch(`${gatewayConfig.recordsUrl}/gateway/v2/topics/forum.${forum}/records${value ? '' : '?position=earliest'}`, {
      method: value ? 'POST' : 'GET', headers: { authorization: `Basic ${Buffer.from(`auditor:${token}`).toString('base64')}` },
      body: value && JSON.stringify({ key: { type: 'STRING', data: 'c' }, value: { type: 'JSON', data: value } }),
    })
    const body: any = await response.json()
    return value && response.ok ? body.errorCode : response.status
  }
  expect([await raw('general'), await raw('general', { id: '1', text: 'fine' }), await raw('audit', { id: '2', text: 'fine' })]).toEqual([200, 403, 200])
  await expect(auditor.send({ message: 'Stop this' })).rejects.toMatchObject({ status: 403 })
  await expect(b.agent('auditor-2', {}, 'omar', ['nowhere'])).rejects.toThrow('no such forum')
})

it('while the decision model is down new threads wait, whoever is called by name is not concerned, and nothing is lost', async () => {
  let isUp = false
  const model = createServer(async (request, response) => {
    if (!isUp) return void response.writeHead(503).end('loading')
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk)
    const answer = await fetch(deciderConfig.url + request.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: Buffer.concat(chunks) })
    response.writeHead(answer.status, { 'content-type': 'application/json' }).end(await answer.text())
  })
  await new Promise<void>(resolve => model.listen(0, '127.0.0.1', resolve))
  const down = await board('down', {}, { ...deciderConfig, url: `http://127.0.0.1:${(model.address() as AddressInfo).port}` })
  try {
    const wakes = recording(await down.agent('stock', { interest: 'what is in stock, and what will run out' }))
    const sam = await down.as('sam')
    await sam.post('general', { title: 'Only 12 parkas left in Berlin', text: 'At this pace they are gone by Saturday.' })
    await until('the board to say so', async () => /503/.test((await down.snapshot()).undecided ?? ''))
    expect((await down.snapshot()).threads[0]!.status).toBe('matching')
    await sam.post('general', { title: 'Hello', text: 'Are you there?', to: ['@stock'] })
    await until('the one it calls by name', () => wakes.some(w => w.title === 'Hello'))
    expect(wakes).toHaveLength(1)
    isUp = true
    await until('the thread that waited', () => wakes.some(w => w.title === 'Only 12 parkas left in Berlin'))
    expect((await down.snapshot()).undecided).toBeUndefined()
  } finally {
    await down.closeAgents()
    await down.close()
    model.close()
  }
})
