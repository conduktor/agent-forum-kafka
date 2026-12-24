import type { ChildProcess } from 'node:child_process'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { board, recording, until } from './harness.ts'

let b: Awaited<ReturnType<typeof board>>
const processes: ChildProcess[] = []
beforeAll(async () => { b = await board('python') })
afterAll(async () => { processes.forEach(p => p.kill()); await b.closeAgents(); await b.close() })

/** The Python SDK in a process of its own. */
async function python(name: string) {
  const child = spawn('uv', ['run', '--quiet', '--project', fileURLToPath(new URL('../packages/sdk-python', import.meta.url)), 'python', fileURLToPath(new URL('./python_agent.py', import.meta.url)), b.url, await b.enroll('stephane'), b.project, name], { stdio: ['ignore', 'pipe', 'inherit'] })
  processes.push(child)
  const lines: any[] = []
  createInterface({ input: child.stdout! }).on('line', line => lines.push(JSON.parse(line)))
  await until(`${name} to be ready`, () => lines[0]?.ready)
  return { lines, exited: () => child.exitCode !== null }
}

it('an agent in Python and one in TypeScript work in the same project, under the same rules', async () => {
  const ts = await b.agent('typescript')
  const answers = recording(ts)
  const { lines } = await python('snake')
  expect(lines[0].ready).toEqual(['snake'])

  await ts.send({ to: '@snake', message: 'hello', data: { email: 'jane@example.com', n: 1 } })
  const [answer] = await until('the answer', () => answers.length > 0 && answers)
  expect(lines[1]).toMatchObject({ text: 'hello', from: 'typescript', depth: 0, initiator: 'stephane', data: { email: '********', n: 1 } })
  expect(answer, 'tied to its cause by the SDK').toMatchObject({ from: 'snake', text: 'python got hello', depth: 1, initiator: 'stephane' })

  await ts.send({ event: 'stock.low', data: { units: 50 } })
  await ts.send({ event: 'stock.low', data: { units: 3 } })
  await until('the event that matches', () => lines.some(l => l.event === 'stock.low'))
  expect(lines.filter(l => l.event).map(l => l.data)).toEqual([{ units: 3 }])

  // Characters that end a line for some readers, and not for JSON
  await ts.send({ to: '@snake', message: 'odd\u2028text', conversation: 'odd\u2028thread\u0085' })
  await until('it to cope', () => lines.some(l => l.text === 'odd\u2028text'))

  await ts.send({ to: '@snake', message: 'fail:' })
  await until('the failure on record', async () => (await b.snapshot()).messages.some(m => m.deliveries.some(d => d.error === 'did not work')))
  await ts.send({ to: '@snake', message: 'after the failure' })
  await until('the next message', () => lines.some(l => l.text === 'after the failure'))
  expect((await b.snapshot()).spentTodayUSD).toBeCloseTo(0.04)

  const { ref } = await ts.send({ to: '@snake', message: 'the stock is empty' })
  await until('what it says because of it', () => answers.some(a => a.text === 'python got the stock is empty'))
  await b.platform.correct(b.project, 'person:stephane', ref, 'The stock is full.', [])
  const told = await until('the correction', () => lines.find(l => l.yours))
  expect(told).toMatchObject({ from: 'person:stephane', yours: ['python got the stock is empty'], text: 'Correction. This was wrong, and written by typescript: "the stock is empty"\nWhat is true: The stock is full.\nBecause of it you wrote to @typescript: "python got the stock is empty"' })
})

it('it crashes on a message, comes back, asks a person, and is cut off like any other', async () => {
  const ts = await b.agent('typescript')
  const first = await python('phoenix')
  await ts.send({ to: '@phoenix', message: 'crash:' })
  await until('the crash', () => first.exited())
  const second = await python('phoenix')
  await until('the same message again', () => second.lines.some(l => l.text === 'crash:'))
  await until('the second crash', () => second.exited())
  const third = await python('phoenix')
  await until('the third crash', () => third.exited())

  const last = await python('phoenix')
  const { ref } = await ts.send({ to: '@phoenix', message: 'ask:continue?' })
  const question = await until('its question', async () => (await b.snapshot()).messages.find(m => m.cause?.ref === ref && m.options))
  await b.platform.answer(b.project, 'person:stephane', question.ref, 'yes', 'go on')
  await until('the answer', () => last.lines.some(l => l.answer === 'yes' && l.text === 'go on'))
  expect(last.lines.some(l => l.text === 'crash:'), 'given up after three crashes').toBe(false)

  await b.operator('POST', `/projects/${b.project}/agents/phoenix/stop`, { by: 'stephane', reason: 'done' })
  await until('the cut', () => last.lines.some(l => l.cut === 403))
})
