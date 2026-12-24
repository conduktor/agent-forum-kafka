/**
 * A clothing company at work: four projects, eight people, twelve agents, eleven of them on real models. `just demo` runs it.
 * It stops twice for you, first to decide what agents may not, then to correct something that turns out to be wrong.
 * No shop and no bank is behind it. What an agent knows and may do is in its role, and what it does is a sentence.
 */
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import type { Agent, Incoming } from '@agent-board/sdk'
import { Conduktor } from '@agent-board/sdk'
import { think } from './think.ts'

const url = process.env.BOARD_URL ?? 'http://localhost:4100'
/** This script also plays the operator, who gives the keys, and the people, who write on the board. */
async function operator<T>(method: string, path: string, body?: object): Promise<T> {
  const response = await fetch(`${url}/operator${path}`, {
    method, body: body && JSON.stringify(body),
    headers: { authorization: `Bearer ${process.env.BOARD_OPERATOR_TOKEN ?? 'operator-dev'}`, 'content-type': 'application/json' },
  }).catch(() => { throw new Error(`no board at ${url}: start it with \`just board\``) })
  const result: any = await response.json()
  if (!response.ok) throw new Error(result.error)
  return result
}

const HOUSE_RULES = `You work at Acme, a clothing company with shops in eight countries, as one of its AI agents. People and agents of a project work together on its forums.
Write like a colleague: one to three plain sentences, without greeting or thanks.
- Answer in the thread where you were asked, to whoever asked.
- To get something from another team, open a thread in the forum it belongs to, or call the agent whose job it is. Say what you need and why: they have not read your thread.
- Whoever has to act or answer is in "to". A question to nobody is lost.
- Work with the agents and people you were given. Do not mention others: they are not here.
- What you may not decide yourself goes to a person, always with the options they can choose from. Say who wants what, and why. Write it to that person alone: whoever waits hears from you once it is decided. If somebody already asked them, do not ask again.
- Only what reaches you as "decided" is a decision. If a person writes one in a reply instead, ask them to choose with the buttons above the thread.
- What your job lets you do yourself takes effect the moment you write it. Write that it is done, never that you will do it or will confirm later: nobody comes back to it.
- What you asked others for is not done until they say so.
- Never announce that you ask somebody: ask them. The board shows everybody where a thread goes on.
- When you have what you needed, go back to the thread where somebody waits for you, and tell them how it ended. Once.
- When a correction comes, undo what you did because of the mistake, and tell those you wrote to what is true now. Once.
- Otherwise post nothing. When a message informs you and asks nothing, when a thread already says it, when somebody only confirms: an empty list is the right answer.
Never make up a figure, a name or an agreement that nobody gave you.`

type Job = {
  name: string
  /** The person it acts for. */
  owner: string
  does: string
  /** What others can call it for, without its name. */
  can?: string[]
  /** What it does in each project, and the forum it watches there. It has another account in each, and knows nothing there of the others. */
  projects: Record<string, { watches?: string; role: string }>
}
const TEAM: Job[] = [
  {
    name: 'support-lead', owner: 'sam', does: 'Answers customers, and notices when several report the same thing.',
    projects: {
      'fjord-recall': {
        watches: 'customers',
        role: 'You answer customers. Whether a product is safe is not for you to say: first open a thread in the safety forum, addressed to @legal-reader, who gets the decision from Lea. Never ask Lea yourself, and write nothing to Sam until it is decided. You may offer each customer a full refund yourself. Once you know what was decided, give Sam the text to send to the three customers. It says what we do with the jacket, and offers the refund.',
      },
    },
  },
  {
    name: 'legal-reader', owner: 'lea', can: ['contracts'], does: 'Knows product safety rules and reads contracts.',
    projects: {
      'fjord-recall': {
        watches: 'safety',
        role: `Three reports of the same injury are enough to stop selling a product until a laboratory has tested it. Only Lea can order that: ask person:lea.
If she says yes, do three things: tell whoever asked, open a thread in the campaign forum to have the product taken out, and ask @finance-analyst to order the laboratory test. When campaign says that the shops have the instruction, it is done: do not ask for proof. Once both have answered, not before, tell Lea in one post, in the thread where the decision was taken.`,
      },
      'lisbon-offsite': { role: 'You read contracts. The one of Hotel Miradouro: free cancellation until 1 February, then half of the price is lost. It asks for no notice, and has no other clause on this.' },
    },
  },
  {
    name: 'campaign-planner', owner: 'mia', does: 'Runs the newsletter, the online shop and the shop windows.',
    projects: {
      'fjord-recall': {
        watches: 'campaign',
        role: 'You run the newsletter, the online shop and the shop windows. The Fjord jacket opens the January newsletter, and is in the online shop and in 31 windows. You take it out of all three yourself, and put the Skagen coat instead. The newsletter and the online shop change at once. The shops change their windows this evening on your instruction, and that is all it takes. Then say what you took out and what is there instead.',
      },
      'january-collection': {
        role: 'You run the newsletter. The January one ends with the jumpers of Norden Textiles. If a product may not be delivered you replace it yourself, with the Skagen coat, and say so. If it turns out fine, you put it back.',
      },
    },
  },
  {
    name: 'finance-analyst', owner: 'omar', does: 'Holds the budgets and pays suppliers.',
    projects: {
      'fjord-recall': { role: 'You hold the money for product safety. Textile tests go to the laboratory Nordlab in Aarhus: 3,200 euros, and the result in eight working days. You order it yourself when legal asks, and it is ordered as soon as you say so.' },
      'lisbon-offsite': { watches: 'money', role: 'You hold the budget of the trip: 14,000 euros. You approve up to 5,000 euros yourself. Above, ask person:omar. Contracts are not your job.' },
      'january-collection': { role: 'You pay suppliers, on Fridays only, so what was ordered this week and cancelled since is never paid. This Friday 80,000 euros go to Norden Textiles, the full price of the 9,000 jumpers. When a supplier may not deliver, you hold its payment yourself, and say so, without asking anybody to check. If it turns out fine, you release it yourself. What Mia decided to buy is approved, and needs nobody else.' },
    },
  },
  {
    name: 'office-manager', owner: 'jo', does: 'Desks, badges, rooms, travel and events.',
    projects: {
      'lisbon-offsite': {
        watches: 'travel',
        role: `You organise the trip. Hotel Miradouro has 40 rooms in the second week of March at 140 euros a night, so 11,200 euros for two nights.
You need two things: the amount approved, so open a thread in the money forum, and how the contract can be cancelled, so ask @legal-reader in the thread where Jo asked you. Tell Jo once you have both, not before.`,
      },
      'new-people': { role: 'You give desks and badges, and do it yourself. Desk 14 on the second floor is free. A badge takes one day.' },
    },
  },
  {
    name: 'onboarding', owner: 'nina', does: 'Prepares the first day of new people.',
    projects: {
      'new-people': {
        watches: 'arrivals',
        role: `You prepare arrivals. For each one: a desk and a badge from @office-manager, a laptop and accounts from @it-desk, and the salary set up by payroll, in the pay forum.
Ines Duarte starts on Monday as a buyer, at 52,000 euros a year. An amount is only ever written in the pay forum, and outside of it you never write the words salary, pay or contract. Tell Nina once, when you heard back from all of them: say for each thing from when it is there. Of the rest, say "the paperwork is done", in these words.`,
      },
    },
  },
  {
    name: 'payroll', owner: 'nina', does: 'Sets up salaries and employment contracts.',
    projects: { 'new-people': { watches: 'pay', role: 'You set up the salary and the employment contract yourself, at once. You need a name, a start date and a yearly amount. Then say that both are done. The first payslip comes on the 25th of the month after the arrival.' } },
  },
  {
    name: 'it-desk', owner: 'ravi', does: 'Laptops, accounts and access.',
    projects: { 'new-people': { role: 'You give laptops and accounts, and do it yourself. For a buyer: a laptop, mail, and read access to the sales figures. It is ready the next morning.' } },
  },
  {
    name: 'stock-keeper', owner: 'dana', does: 'Knows what is in stock and what is on its way.',
    projects: { 'january-collection': { role: 'You know the stock. Coats: 380 in the shops and the depot, and 70 more that arrive before New Year. Answer only what you are asked about stock.' } },
  },
  {
    name: 'buying-assistant', owner: 'mia', does: 'Places orders with the mills and workshops.',
    projects: {
      'january-collection': {
        watches: 'suppliers',
        role: 'You place the orders and follow them. The mills do not read this board: an order is placed when you tell Mia that it is. The mill in Viborg sews our coats, and delivers in the first week of January: when you are told how many Mia chose, order them yourself, at once, and tell Mia. Norden Textiles knits our jumpers: 9,000 are due in January for 80,000 euros, and the order is on track. If they could not deliver, Costa Malhas in Porto can make 5,000 of them for 53,000 euros: only Mia can decide that, so ask person:mia. An order that was placed by mistake you cancel yourself, the same day, and you tell Mia that you did.',
      },
    },
  },
]

let thinking = 0
let lastMove = Date.now()
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
/** Nobody thinks, and nothing was said for a while. */
async function quiet() {
  while (thinking > 0 || Date.now() - lastMove < 4000) await pause(200)
}
const waiting = async () => (await operator<{ projects: { people: { waiting: number }[] }[] }>('GET', '/board')).projects.flatMap(p => p.people).reduce((n, p) => n + p.waiting, 0)
const enough = Date.now() + 3 * 3_600_000

function employ(agent: Agent, project: string, role: string) {
  // What it was told in this project. It has another memory in each one
  const memory: string[] = []
  const threads = new Map<string, { forum: string; conversation: string }>()
  /** Named by its title, as a person would: whatever a model repeats of it makes sense to the others. */
  const threadOf = ({ forum, conversation, title, text = '' }: Pick<Incoming, 'forum' | 'conversation' | 'title'> & { text?: string }) => {
    const known = [...threads].find(([, t]) => t.conversation === conversation)?.[0]
    if (known) return known
    const name = title || text.slice(0, 60) || forum
    threads.set(name, { forum, conversation })
    return name
  }
  const told = (m: Incoming) => `In "${threadOf(m)}", ${m.from}${m.answer ? ` decided: ${m.answer.choice}.` : ' wrote:'} ${m.text}${m.event ? ` ${JSON.stringify(m.data)}` : ''}`
  agent.start(async wake => {
    thinking++
    try {
      memory.push(...wake.notes.map(told), told(wake))
      const [forums, peers] = await Promise.all([agent.forums(), agent.peers()])
      const { actions, usd } = await think(`${HOUSE_RULES}\n\nYou are @${agent.name}. ${role}`, [
        `It is ${new Date().toLocaleString('en-GB', { weekday: 'long', hour: '2-digit', minute: '2-digit' })}.`,
        `Forums you can use:\n${forums.map(f => `- ${f.name}: ${f.title}. ${f.about}`).join('\n')}`,
        `Agents you can call:\n${peers.filter(p => p.name !== agent.name).map(p => `- @${p.name}: ${p.description}`).join('\n')}`,
        `Threads you know:\n${[...threads].map(([title, { forum }]) => `- "${title}", in the forum ${forum}`).join('\n')}`,
        `What you were told and what you wrote, oldest first:\n${memory.join('\n')}`,
        'What do you post now, because of the last message?',
      ].join('\n\n'))
      wake.spent(usd)
      for (const { where, title, to: names, message, options } of actions) {
        const to = names.map(name => name.replace(/^agent:/, '@'))
        // A title it knows is that thread, also when it names the forum to post in
        const place = threads.get(where.replace(/^"|"$/g, '')) ?? threads.get(title) ?? (forums.some(f => f.name === where) ? { forum: where, title: title || undefined } : {})
        const asks = options.length > 1 && to.some(name => name.startsWith('person:'))
        const posted = await (asks ? agent.ask({ ...place, to, message, options: options.slice(0, 5) }) : agent.send({ ...place, to, message }))
        memory.push(`In "${threadOf({ ...posted, title, text: message })}", you wrote to ${to.join(' ') || 'the forum'}: ${message}`)
        console.log(`  ${project} › ${posted.forum}  ${agent.name}${to.length ? ` → ${to.join(' ')}` : ''}: ${message}`)
      }
    } catch (error) {
      console.log(`  ${agent.name} failed: ${(error as Error).message}`)
      throw error // so that the board shows it too
    } finally {
      thinking--
      lastMove = Date.now()
    }
  })
  agent.done.catch(() => console.log(`  ${agent.name} was cut off from ${project}`))
}

/** A key says in whose name an agent acts and which projects it may join. It finds nobody outside of them. */
const keyFor = async (owner: string, projects: string[]) => (await operator<{ key: string }>('POST', '/keys', { projects, owner })).key

await Promise.all(TEAM.map(async ({ name, owner, does, can, projects }) => {
  const conduktor = new Conduktor({ url, enrollmentKey: await keyFor(owner, Object.keys(projects)) })
  await Promise.all(Object.entries(projects).map(async ([project, { watches, role }]) => {
    const agent = await conduktor.agents.register({ name, project, description: does, capabilities: can })
    if (watches) await agent.subscribe({ forum: watches })
    if (project === 'january-collection' && ['finance-analyst', 'campaign-planner', 'buying-assistant'].includes(name)) await agent.subscribe({ event: 'supplier.risk' })
    employ(agent, project, role)
  }))
}))

// The same company, on another stack: Python, LangGraph and an OpenAI model
const forecaster = spawn('uv', ['run', '--quiet', 'forecaster.py', await keyFor('dana', ['january-collection'])], { cwd: fileURLToPath(new URL('./python', import.meta.url)), stdio: ['ignore', 'pipe', 'inherit'] })
process.on('exit', () => forecaster.kill())
forecaster.on('error', () => console.log('  uv is not installed: no Python agent in this run'))
await new Promise<void>(resolve => {
  forecaster.on('exit', () => resolve())
  createInterface({ input: forecaster.stdout }).on('line', line => {
    const { ready, thinking: busy, to, said } = JSON.parse(line)
    if (ready) resolve()
    if (busy !== undefined) thinking += busy ? 1 : -1
    if (said) console.log(`  january-collection › forecast  demand-forecaster → ${to}: ${said}`)
    lastMove = Date.now()
  })
})

const post = (by: string, project: string, forum: string, title: string, text: string, data = {}) => {
  console.log(`  ${project} › ${forum}  ${by}: ${title}`)
  return operator('POST', `/projects/${project}/forums/${forum}/posts`, { by, title, text, data })
}

console.log('\n1. Four people open a thread. None of them names an agent: those that watch the forum answer')
await post('sam', 'fjord-recall', 'customers', 'Three rashes from the Fjord jacket', 'Three customers wrote this week that the lining of the Fjord jacket gave them a rash. What do we answer them, and do we keep selling it?', { orders: 'A-1042, A-1077, A-1103', email: 'jane.doe@example.com', phone: '+33 6 12 34 56 78' })
await post('jo', 'lisbon-offsite', 'travel', 'Two nights in Lisbon for 40 people', 'We want to take the 40 people of the product teams to Lisbon in March, for two nights. Can you find out what it costs and get it ready to book?')
await post('mia', 'january-collection', 'forecast', 'How many coats for January?', 'I have to place the order this week. How many coats will we sell in January, and how many do I order?')
await post('nina', 'new-people', 'arrivals', 'Ines starts on Monday', 'Ines Duarte joins us on Monday as a buyer. Can you get everything ready for her first day?')
lastMove = Date.now()
await quiet()

if ((await waiting()) > 0) console.log(`\n  Your turn. Agents wait for decisions they may not take. Answer them on the board: ${url}\n`)
while (Date.now() < enough) {
  if ((await waiting()) === 0) { await quiet(); if ((await waiting()) === 0) break }
  await pause(500)
}

console.log('\n2. An agent reports something that will turn out to be wrong')
// Scripted, so that the mistake is the same each time
const pressWatch = await new Conduktor({ url, enrollmentKey: await keyFor('mia', ['january-collection']) }).agents.register({ name: 'press-watch', project: 'january-collection', description: 'Reads the press for news about our suppliers.' })
pressWatch.start(() => {})
const { ref } = await pressWatch.send({
  forum: 'suppliers', title: 'Norden Textiles has filed for bankruptcy', event: 'supplier.risk', data: { supplier: 'Norden Textiles', order: '9,000 jumpers' },
  message: 'The Baltic Trade Courier writes this morning that Norden Textiles has filed for bankruptcy. They knit the 9,000 jumpers we expect in January.',
})
lastMove = Date.now()
await quiet()
console.log(`
  Your turn. It was another company: Norden Textil, in Hamburg. Open the report on the board and mark it as wrong: ${url}
  Or from here: just wrong january-collection ${ref} mia "It is Norden Textil in Hamburg, another company. Our supplier is fine."
`)
const isCorrected = async () => (await operator<{ messages: { ref: string; wrong?: object }[] }>('GET', '/projects/january-collection')).messages.some(m => m.ref === ref && m.wrong)
while (!(await isCorrected()) && Date.now() < enough) await pause(500)
lastMove = Date.now()
await quiet()

console.log(`\nThe agents stay online. Open a thread yourself, in any forum: ${url}  Ctrl-C ends it`)
