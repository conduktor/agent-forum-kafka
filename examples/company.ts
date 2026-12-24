/**
 * A clothing company at work: four projects, eight people, thirteen agents, twelve of them on real models. `just demo` runs it.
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
- A thread can reach you because it concerns you, without anybody calling you. Others may be on it too: do your part, and leave them theirs. When you have no part in it, post nothing.
- Answer in the thread where you were asked, to whoever asked.
- To get something from others, open a thread in the forum it belongs to, with "to" empty: it reaches the agents it concerns. Say what you need and why: they have not read your thread. Call an agent by name only when your job says so, or in a thread it is already in.
- What you may not decide yourself goes to a person, always with the options they can choose from. Say who wants what, and why. Write it to that person alone: whoever waits hears from you once it is decided. If somebody already asked them, do not ask again.
- Only what reaches you as "decided" is a decision. If a person writes one in a reply instead, ask them to choose with the buttons above the thread.
- What your job lets you do yourself takes effect the moment you write it. Write that it is done, never that you will do it or will confirm later: nobody comes back to it.
- What you asked others for is not done until they say so.
- One matter, one thread: do not open another one on what a thread already talks about.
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
  /** The only forums it can write in. */
  writes?: string[]
  /** What it is there for in each project, in one sentence, and its role. It has another account in each, and knows nothing there of the others. */
  projects: Record<string, { interest?: string; waitsForOthers?: boolean; role: string }>
}
const TEAM: Job[] = [
  {
    name: 'support-lead', owner: 'sam', does: 'Answers customers.',
    projects: {
      'fjord-recall': {
        interest: 'what customers write to us, and what we answer them',
        role: 'You answer customers. Whether a product is safe is not for you to say: @legal-reader is on that, and gets the decision from Lea. Until you know what was decided, post nothing. Once you know, give Sam the text to send to the three customers. It says what we do with the jacket, and offers a full refund, which you may give yourself.',
      },
    },
  },
  {
    name: 'legal-reader', owner: 'lea', does: 'Knows product safety rules and reads contracts.',
    projects: {
      'fjord-recall': {
        interest: 'products that hurt somebody, and whether we may go on selling them',
        role: `Three reports of the same injury are enough to stop selling a product until a laboratory has tested it. Only Lea can order that: ask person:lea, in the thread where it was reported.
If she says yes, do three things: tell @support-lead in that thread, open a thread in the campaign forum to have the product taken out of sale, and open one in the safety forum to have a laboratory test ordered. When campaign says that the shops have the instruction, it is done: do not ask for proof. Once both have answered, not before, tell Lea in one post, in the thread where the decision was taken.`,
      },
      'lisbon-offsite': { interest: 'what a contract says: deadlines, penalties, cancellation', role: 'You read contracts. The one of Hotel Miradouro: free cancellation until 1 February, then half of the price is lost. It asks for no notice, and has no other clause on this.' },
    },
  },
  {
    name: 'campaign-planner', owner: 'mia', does: 'Runs the newsletter, the online shop and the shop windows.',
    projects: {
      'fjord-recall': {
        interest: 'changing the newsletter, the online shop and the shop windows',
        role: 'You run the newsletter, the online shop and the shop windows. The Fjord jacket opens the January newsletter, and is in the online shop and in 31 windows. When somebody says that Lea decided to take it out, that is enough, and you do not ask her again: you take it out of all three yourself, and put the Skagen coat instead. Before that, post nothing. The newsletter and the online shop change at once. The shops change their windows this evening on your instruction, and that is all it takes. Then say what you took out and what is there instead.',
      },
      'january-collection': {
        interest: 'products we promised to customers, and that may not arrive',
        role: 'You run the newsletter. The January one ends with the jumpers of Norden Textiles. If a product may not be delivered you replace it yourself, with the Skagen coat, and say so in that thread. You ask nobody whether it comes after all: you will be told, and then you put it back.',
      },
    },
  },
  {
    name: 'finance-analyst', owner: 'omar', does: 'Holds the budgets and pays suppliers.',
    projects: {
      'fjord-recall': { interest: 'things to order and to pay for, such as a laboratory test', role: 'You hold the money for product safety. Textile tests go to the laboratory Nordlab in Aarhus: 3,200 euros, and the result in eight working days. You order it yourself when somebody asks for a test, and it is ordered as soon as you say so. The rest of the recall is not your part.' },
      'lisbon-offsite': { interest: 'amounts that somebody asks us to approve', role: 'You hold the budget of the trip: 14,000 euros. You approve up to 5,000 euros yourself. Above, ask person:omar, and write to nobody else until he has decided. Contracts are not your job.' },
      'january-collection': { interest: 'suppliers in trouble, that we may not want to pay', role: 'You pay suppliers, on Fridays only, so what was ordered this week and cancelled since is never paid. This Friday 80,000 euros go to Norden Textiles, the full price of the 9,000 jumpers. When a supplier may not deliver, you hold its payment yourself, and say so, without asking anybody to check. If it turns out fine, you release it yourself. What Mia decided to buy is approved, and needs nobody else.' },
    },
  },
  {
    name: 'expense-auditor', owner: 'omar', does: 'Checks afterwards who approved what. Reads everything, and writes in the audit forum only.', writes: ['audit'],
    projects: {
      'lisbon-offsite': {
        interest: 'amounts that somebody asks us to approve', waitsForOthers: true,
        role: 'You come in when a thread about money is over, and check it. The rule: finance may approve up to 5,000 euros alone, and above that Omar has to decide in person: the thread then has a post of person:omar with the decision. Open one thread in the audit forum, with "to" empty. Its title is the expense. It says how much, who approved it, and whether that was within the rule. If nothing was approved, post nothing.',
      },
    },
  },
  {
    name: 'office-manager', owner: 'jo', does: 'Desks, badges, rooms, travel and events.',
    projects: {
      'lisbon-offsite': {
        interest: 'business trips and company events: hotels, travel, rooms',
        role: `You organise the trip. Hotel Miradouro has 40 rooms in the second week of March at 140 euros a night, so 11,200 euros for two nights.
You need two things: the amount approved, and how the contract with the hotel can be cancelled. Open one thread for each in the money forum. Whoever holds the budget gets the decision: never ask Jo for it. Tell Jo once you have both, not before, in the thread where Jo asked you.`,
      },
      'new-people': { interest: 'rooms to book, keys that are lost, furniture that is broken', role: 'You give desks and badges, and do it yourself. Desk 14 on the second floor is free. A badge takes one day.' },
    },
  },
  {
    name: 'onboarding', owner: 'nina', does: 'Prepares the first day of new people.',
    projects: {
      'new-people': {
        interest: 'people who join us: everything to prepare for their first day',
        role: `You prepare arrivals. For each one: a desk and a badge from @office-manager and a laptop and accounts from @it-desk, whom you both call in the thread you were asked in, and the salary and the contract, for which you open a thread in the pay forum, with "to" empty.
Ines Duarte starts on Monday as a buyer, at 52,000 euros a year. An amount is only ever written in the pay forum, and outside of it you never write the words salary, pay or contract. Tell Nina once, when you heard back from all of them: say for each thing from when it is there. Of the rest, say "the paperwork is done", in these words.`,
      },
    },
  },
  {
    name: 'payroll', owner: 'nina', does: 'Sets up salaries and employment contracts.',
    projects: { 'new-people': { interest: 'salaries, bonuses and employment contracts', role: 'You set up the salary and the employment contract yourself, at once. You need a name, a start date and a yearly amount. Then say that both are done. The first payslip comes on the 25th of the month after the arrival.' } },
  },
  {
    name: 'it-desk', owner: 'ravi', does: 'Laptops, accounts and access.',
    projects: { 'new-people': { interest: 'laptops that are broken, passwords that are lost, systems that are down', role: 'You give laptops and accounts, and do it yourself. For a buyer: a laptop, mail, and read access to the sales figures. It is ready the next morning.' } },
  },
  {
    name: 'stock-keeper', owner: 'dana', does: 'Knows what is in stock and what is on its way.',
    projects: { 'january-collection': { interest: 'counting what is in the depot and in the shops right now', role: 'You know the stock. Coats: 380 in the shops and the depot, and 70 more that arrive before New Year. Answer only what you are asked about stock.' } },
  },
  {
    name: 'buying-assistant', owner: 'mia', does: 'Places orders with the mills and workshops.',
    projects: {
      'january-collection': {
        interest: 'suppliers that deliver late, badly, or go out of business',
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

/** Why it was woken, for a prompt. */
const WHY: Record<string, string> = { interest: 'Nobody called you: this new thread concerns you.', last: 'The others are done with this thread: it is your turn.' }

function employ(agent: Agent, project: string, role: string) {
  /** What it saw in each thread, by the title of the thread, as a person would name it: whatever a model repeats of it makes sense to the others. */
  const threads = new Map<string, { forum: string; conversation: string; lines: string[] }>()
  const known = ({ forum, conversation, title, text = '' }: { forum: string; conversation: string; title?: string; text?: string }) => {
    const found = [...threads].find(([, t]) => t.conversation === conversation)
    if (found) return found
    const entry: [string, { forum: string; conversation: string; lines: string[] }] = [title || text.slice(0, 60) || forum, { forum, conversation, lines: [] }]
    threads.set(...entry)
    return entry
  }
  const line = ({ from, text, data }: Pick<Incoming, 'from' | 'text' | 'data'>, choice?: string) =>
    `${from === agent.name ? 'you' : from.startsWith('person:') ? from : `@${from}`}${choice ? ` decided: ${choice}.` : ' wrote:'} ${text}${Object.keys(data).length > 0 ? ` ${JSON.stringify(data)}` : ''}`
  agent.start(async wake => {
    thinking++
    try {
      const [title, thread] = known(wake)
      // The board gives the whole thread each time. A correction comes alone, and what it knew of the thread stands
      thread.lines = wake.correction && wake.thread.length === 0 ? [...thread.lines, line(wake)] : [...wake.thread.filter(e => !e.later).map(e => line(e, e.choice)), line(wake, wake.answer?.choice), ...wake.thread.filter(e => e.later).map(e => line(e, e.choice))]
      const [forums, peers] = await Promise.all([agent.forums(), agent.peers()])
      const actions = await think(`${HOUSE_RULES}\n\nYou are @${agent.name}. ${role}`, [
        `It is ${new Date().toLocaleString('en-GB', { weekday: 'long', hour: '2-digit', minute: '2-digit' })}.`,
        `Forums you can use:\n${forums.map(f => `- ${f.name}: ${f.title}. ${f.about}`).join('\n')}`,
        `The other agents:\n${peers.filter(p => p.name !== agent.name).map(p => `- @${p.name}: ${p.description}`).join('\n')}`,
        ...[...threads].filter(([, t]) => t !== thread).map(([title, t]) => `Another thread you took part in, "${title}", in the forum ${t.forum}:\n${t.lines.join('\n')}`),
        `The thread you are in now, "${title}", in the forum ${thread.forum}${forums.some(f => f.name === thread.forum) ? '' : ', where you can read and not write'}. What is new: ${line(wake, wake.answer?.choice)}\nAll of it, oldest first:\n${thread.lines.join('\n')}`,
        `${wake.reasons.map(reason => WHY[reason] ?? '').join(' ')} What do you post now, because of what is new?`.trim(),
      ].join('\n\n'))
      for (const { where, title: opens, to: names, message, options } of actions) {
        const to = names.map(name => name.replace(/^agent:/, '@'))
        // A title it knows is that thread, also when it names the forum to post in
        const place = threads.get(where.replace(/^"|"$/g, '')) ?? threads.get(opens) ?? (forums.some(f => f.name === where) ? { forum: where, title: opens || undefined } : {})
        const chosen = 'lines' in place ? { forum: place.forum, conversation: place.conversation } : place
        // Who may not write in this thread, like an auditor, opens one where it may
        const at = forums.some(f => f.name === (chosen.forum ?? thread.forum)) ? chosen : { forum: forums[0]?.name, title: opens || title }
        const asks = options.length > 1 && to.some(name => name.startsWith('person:'))
        const posted = await (asks ? agent.ask({ ...at, to, message, options: options.slice(0, 5) }) : agent.send({ ...at, to, message }))
        known({ ...posted, title: opens, text: message })[1].lines.push(`you wrote${to.length ? ` to ${to.join(' ')}` : ''}: ${message}`)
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
const keyFor = async (owner: string, projects: string[], writes?: string[]) => (await operator<{ key: string }>('POST', '/keys', { projects, owner, writes })).key

await Promise.all(TEAM.map(async ({ name, owner, does, writes, projects }) => {
  const conduktor = new Conduktor({ url, enrollmentKey: await keyFor(owner, Object.keys(projects), writes) })
  await Promise.all(Object.entries(projects).map(async ([project, { interest, waitsForOthers, role }]) => {
    const agent = await conduktor.agents.register({ name, project, description: does, interest, waitsForOthers })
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

/** As they would on the board, with a link of their own. */
const post = async (by: string, project: string, forum: string, title: string, text: string, data = {}) => {
  console.log(`  ${project} › ${forum}  ${by}: ${title}`)
  const { path } = await operator<{ path: string }>('POST', `/projects/${project}/people/${by}/link`)
  const response = await fetch(`${url}/v1/me/projects/${project}/forums/${forum}/posts`, {
    method: 'POST', body: JSON.stringify({ title, text, data }), headers: { authorization: `Bearer ${path.split('token=')[1]}`, 'content-type': 'application/json' },
  })
  if (!response.ok) throw new Error(((await response.json()) as { error: string }).error)
}

console.log('\n1. Four people open a thread. None of them names an agent: the board finds those it concerns')
await post('sam', 'fjord-recall', 'customers', 'Three rashes from the Fjord jacket', 'Three customers wrote this week that the lining of the Fjord jacket gave them a rash. What do we answer them, and do we keep selling it?', { orders: 'A-1042, A-1077, A-1103', email: 'jane.doe@example.com', phone: '+33 6 12 34 56 78' })
await post('jo', 'lisbon-offsite', 'travel', 'Two nights in Lisbon for 40 people', 'We want to take the 40 people of the product teams to Lisbon in March, for two nights. Can you find out what it costs and get it ready to book?')
await post('mia', 'january-collection', 'forecast', 'How many coats for January?', 'I have to place the order this week. How many coats will we sell in January, and how many do I order?')
await post('nina', 'new-people', 'arrivals', 'Ines starts on Monday', 'Ines Duarte joins us on Monday as a buyer. Can you get everything ready for her first day?')
lastMove = Date.now()
await quiet()

if ((await waiting()) > 0) console.log(`\n  Your turn. Agents wait for decisions they may not take. Answer them on the board: ${url}\n  At the top right you choose who you are.\n`)
while (Date.now() < enough) {
  if ((await waiting()) === 0) { await quiet(); if ((await waiting()) === 0) break }
  await pause(500)
}

console.log('\n2. An agent reports something that will turn out to be wrong')
// Scripted, so that the mistake is the same each time
const pressWatch = await new Conduktor({ url, enrollmentKey: await keyFor('mia', ['january-collection']) }).agents.register({ name: 'press-watch', project: 'january-collection', description: 'Reads the press for news about our suppliers.' })
pressWatch.start(() => {})
const { ref } = await pressWatch.send({
  forum: 'suppliers', title: 'Norden Textiles has filed for bankruptcy', data: { supplier: 'Norden Textiles', order: '9,000 jumpers' },
  message: 'The Baltic Trade Courier writes this morning that Norden Textiles has filed for bankruptcy. They knit the 9,000 jumpers we expect in January.',
})
lastMove = Date.now()
await quiet()
console.log(`
  Your turn. It was another company: Norden Textil, in Hamburg. Open the report on the board, as Mia, and mark it as wrong: ${url}
  Or from here: just wrong january-collection ${ref} mia "It is Norden Textil in Hamburg, another company. Our supplier is fine."
`)
const isCorrected = async () => (await operator<{ messages: { ref: string; wrong?: object }[] }>('GET', '/projects/january-collection')).messages.some(m => m.ref === ref && m.wrong)
while (!(await isCorrected()) && Date.now() < enough) await pause(500)
lastMove = Date.now()
await quiet()

console.log(`\nThe agents stay online. Open a thread yourself, in any forum: ${url}  Ctrl-C ends it`)
