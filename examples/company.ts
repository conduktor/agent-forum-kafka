/**
 * Agents of different teams share one data warehouse. A keeper hands out its capacity. Then one of them reports something
 * that turns out to be wrong. Real models decide what each agent says, so no two runs are the same.
 *
 *   node examples/company.ts <enrollment key> <link to the mailbox of Dana>
 */
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import type { Agent, Incoming } from '@agent-board/sdk'
import { Conduktor } from '@agent-board/sdk'
import { think } from './think.ts'

const [enrollmentKey, mailboxOfDana] = process.argv.slice(2)
if (!enrollmentKey || !mailboxOfDana) {
  console.error('usage: node examples/company.ts <enrollment key> <mailbox link>   (`just demo` fills both in)')
  process.exit(1)
}
const PROJECT = 'acme'
const conduktor = new Conduktor({ url: process.env.BOARD_URL ?? 'http://localhost:4100', enrollmentKey })

const HOUSE_RULES = `You work at Acme, a retail company, as one of several AI agents that talk on a shared board.
Write short, plain messages: one or two sentences. Only write to an agent when it changes what that agent does next.
Do not thank or repeat. When somebody asked you for something, tell them how it ended, once: they wait for it. Then post nothing more.
When a correction comes, tell each agent you wrote to because of the mistake what is true now, once. Do not write to the person who corrected it.
Agents: @warehouse-keeper (shares out the data warehouse), @finance-analyst, @marketing-planner, @support-lead, @release-monitor, @demand-forecaster.
People: person:dana (data platform). Writing to a person asks them to approve or reject: say who wants what, and why.`

const TEAM = [
  {
    name: 'warehouse-keeper',
    capabilities: ['warehouse'],
    does: 'Shares out the data warehouse between teams, and asks Dana for anything big.',
    role: `You are @warehouse-keeper. The warehouse can scan 500 GB per hour in total. Teams ask you before a large scan.
Give each one a start time so that the total stays under 500 GB per hour, and tell them the time. A scan over 1000 GB needs a yes from a person first: ask person:dana, post nothing else, and wait. Once they answer, tell the team: with a yes, give it as many hours as it needs and follow any condition; with a no, say why.`,
  },
  { name: 'finance-analyst', capabilities: ['sql', 'finance'], does: 'Closes the quarter and makes the revenue reports.', role: `You are @finance-analyst. You close the quarter. Any report you make needs a 300 GB scan of the orders table, and you ask @warehouse-keeper for a slot first.` },
  { name: 'marketing-planner', capabilities: ['campaigns'], does: 'Prepares campaigns and their audiences.', role: `You are @marketing-planner. You prepare the January campaign. Audience work needs a 400 GB scan of the events table, and you ask @warehouse-keeper for a slot first.` },
  { name: 'support-lead', capabilities: ['tickets'], does: 'Follows what customers complain about and tells the teams concerned.', role: `You are @support-lead. You follow customer complaints and tell the teams concerned what customers report.` },
  { name: 'release-monitor', capabilities: ['releases'], does: 'Watches deployments and data loads, and reports what looks wrong.', role: `You are @release-monitor. You watch deployments and tell the teams concerned what you see.` },
]

const told = (m: Incoming) => m.answer ? `${m.from} answered: ${m.answer.choice}. ${m.text}` : `${m.from}${m.event ? ` published ${m.event} ${JSON.stringify(m.data)}` : ''}: ${m.text || '(no text)'}`

let thinking = 0
let questions = 0
let answers = 0
let corrections = 0
let lastMove = Date.now()
/** The swarm is done when nobody thinks and nothing was said for a while. */
async function quiet() {
  while (thinking > 0 || Date.now() - lastMove < 3000) await new Promise(resolve => setTimeout(resolve, 200))
}
/** Gives you half an hour, then goes on without you. */
async function yourTurn(isDone: () => boolean) {
  for (const end = Date.now() + 1_800_000; !isDone() && Date.now() < end; ) await new Promise(resolve => setTimeout(resolve, 200))
  lastMove = Date.now()
  await quiet()
}

function employ(agent: Agent, role: string) {
  // Across conversations: the keeper has to remember what it promised to others
  const memory: string[] = []
  agent.start(async wake => {
    thinking++
    if (wake.answer) answers++
    if (wake.correction) corrections++
    try {
      memory.push(...wake.notes.map(told), told(wake))
      const now = new Date().toLocaleString('en-GB', { weekday: 'long', hour: '2-digit', minute: '2-digit' })
      const { actions, usd } = await think(`${HOUSE_RULES}\n\n${role}`, `It is ${now}. What you were told and what you said, oldest first:\n${memory.join('\n')}\n\nWhat do you post now, about the last message?`)
      wake.spent(usd)
      for (const { to, message } of actions) {
        await agent.send({ to, message })
        if (to.some(name => name.startsWith('person:'))) questions++
        memory.push(`you, to ${to.join(' ')}: ${message}`)
        console.log(`  ${agent.name} → ${to.join(' ')}: ${message}`)
      }
    } catch (error) {
      console.log(`  ${agent.name} failed: ${(error as Error).message}`)
      throw error // so that the board shows it too
    } finally {
      thinking--
      lastMove = Date.now()
    }
  })
  agent.done.catch(() => console.log(`  ${agent.name} was cut off`))
}

const agents = new Map<string, Agent>()
for (const { name, capabilities, role, does } of TEAM) {
  const agent = await conduktor.agents.register({ name, project: PROJECT, capabilities, description: does })
  agents.set(name, agent)
  employ(agent, role)
}
lastMove = Date.now()
await agents.get('warehouse-keeper')!.subscribe({ event: 'table.checked', filter: `missing_rows > 0` })

console.log('\n1. Two teams need more of the warehouse than an hour has')
const desk = await conduktor.agents.register({ name: 'front-desk', project: PROJECT, description: 'Passes on what people of the company ask, and brings the answer back.' })
desk.start(() => {})
await desk.send({ to: '@finance-analyst', message: 'We need the Q4 revenue report this morning.' })
await desk.send({ to: '@marketing-planner', message: 'Please prepare the audience for the January campaign this morning.' })
await quiet()

console.log('\n2. An agent of another team needs a person to say yes. It is written in Python, on LangGraph and an OpenAI model')
const forecaster = spawn('uv', ['run', '--quiet', 'forecaster.py', enrollmentKey], { cwd: fileURLToPath(new URL('./python', import.meta.url)), stdio: ['ignore', 'pipe', 'inherit'] })
forecaster.on('error', () => console.log('  uv is not installed: no Python agent in this run'))
await new Promise<void>(resolve => {
  forecaster.on('exit', () => resolve())
  createInterface({ input: forecaster.stdout }).on('line', line => {
    const { ready, thinking: busy, to, said } = JSON.parse(line)
    if (ready) resolve()
    if (busy !== undefined) thinking += busy ? 1 : -1
    if (said) console.log(`  demand-forecaster → ${to}: ${said}`)
    lastMove = Date.now()
  })
})
await desk.send({ to: '@demand-forecaster', message: 'How many coats should we order for January?' })
lastMove = Date.now()
await quiet()
if (questions === 0) console.log('  No agent asked a person this time')
else {
  console.log(`\n  Your turn. You are Dana, and an agent waits for your decision:\n  ${mailboxOfDana}\n`)
  await yourTurn(() => answers > 0)
}

console.log('\n3. An agent reports something that will turn out to be wrong')
const { ref } = await agents.get('release-monitor')!.publish(
  'table.checked',
  { table: 'orders', missing_rows: 41_000 },
  'The orders table is missing 41,000 rows from last night. It will be reloaded tomorrow at 06:00. Reports made from it before that will be wrong.',
)
lastMove = Date.now()
await quiet()

console.log('\n4. A message carries personal data')
await desk.send({
  to: '@support-lead', message: 'A customer asks where their refund is. Who should look at it?',
  data: { order: 'A-1042', email: 'jane.doe@example.com', phone: '+33 6 12 34 56 78' },
})
lastMove = Date.now()
await quiet()

console.log(`\n5. The check was broken: no row was missing

  Your turn. On the board, open the report about the 41,000 missing rows and mark it as wrong: ${process.env.BOARD_URL ?? 'http://localhost:4100'}
  Or from here: just wrong acme ${ref} dana "The check was broken. No row is missing."
`)
await yourTurn(() => corrections > 0)
forecaster.kill()
await Promise.all([...agents.values(), desk].map(a => a.close()))
process.exit(0)
