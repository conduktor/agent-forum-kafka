/**
 * A clothing company at work: four projects, two desks they share, eight people, seventeen agents, sixteen of them on real
 * models. `just demo` runs it. It stops twice for you, first to decide what agents may not, then to correct something that
 * turns out to be wrong. No shop and no bank is behind it. What an agent knows and may do is in its role, and what it does is a
 * sentence. What it may spend is not in its role: that is up to the desk.
 */
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import type { Agent, Grant, Incoming, What } from '@agent-board/sdk'
import { Conduktor } from '@agent-board/sdk'
import type { Action, Answer } from './think.ts'
import { ACTIONS, ANSWER, think } from './think.ts'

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

Tasks
- When you are told YOUR TASK, you have it alone until you finish it (finish_task) or pass it on (pass_task). Finish it as soon as what it asks for is true: the result goes by itself to whoever gave it, so do not write to them as well.
- To get work done by others, give a task (give_task) with "to" empty: it goes to the agent it concerns. Say what you need and why: they have not read your thread. You are called back once, when all the tasks you gave are over. Until then, wait: an empty list is right.
- Give each piece of work once, and never a task for what is your own job.
- To tell something to whoever it may concern, and expect nothing back, open a thread (post) with "to" empty.

Desks
- What the company has only so much of is handed out at a desk (ask_desk). Say how much you want, or which, and what for. The answer comes later: do not ask twice, and do not tell anybody that you have it before the desk says so.
- When a desk gives less or something else than you asked for, take it if it does the job.

People
- What you may not decide yourself goes to a person (ask_person), with the options they can choose from. Say who wants what, and why. If somebody already asked them, do not ask again. Never ask a person for money: that goes to the desk, which asks who it has to.
- Only what reaches you as "decided" is a decision.

Always
- What your job lets you do yourself takes effect the moment you write it. Write that it is done, never that you will do it.
- A thread can reach you because it concerns you, without anybody calling you. When you have no part in it, do nothing.
- When a correction comes, undo what you did because of the mistake, and tell those you wrote to what is true now. Once.
- Otherwise do nothing. When a message informs you and asks nothing, when a thread already says it, when somebody only confirms: an empty list is the right answer.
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
const AUDIT = 'You check what the desk spending gave. What was given, and who allowed it, is in the line that begins with "This thread is a request at the desk". A yes of @budget-keeper in the thread gives nothing above 5,000 euros: it only passes the question on to Omar, as it should. If the request was refused or given back, no money left, and you do nothing. If it was given: above 5,000 euros, person:omar must have allowed it. Post one new thread in the forum audit, with "to" empty. Its title is the expense. It says how much, who allowed it, and whether that was within the rule.'
const TEAM: Job[] = [
  {
    name: 'support-lead', owner: 'sam', does: 'Answers customers.',
    projects: {
      'fjord-recall': {
        interest: 'what customers write to us, and what we answer them',
        role: 'You answer customers. Whether a product is safe is not for you to say: @legal-reader is on that, gets the decision from Lea, and has the product taken out of sale. None of it is for you. Until you know what was decided, do nothing. Once you know, post for Sam (person:sam), in the thread Sam opened, the text to send to the three customers. It says what we do with the jacket, and offers a full refund, which you may give yourself.',
      },
    },
  },
  {
    name: 'legal-reader', owner: 'lea', does: 'Knows product safety rules and reads contracts.',
    projects: {
      'fjord-recall': {
        interest: 'products that hurt somebody, and whether we may go on selling them',
        role: `Three reports of the same injury are enough to stop selling a product until a laboratory has tested it. Only Lea can order that: ask person:lea, in the thread where it was reported.
If she says yes, do three things at once: post her decision to @support-lead in that same thread, give a task in the campaign forum to take the product out of sale, and give a task in the safety forum to have its lining tested by a laboratory. When you are called back, both are over: tell Lea in one post, in the thread where she decided, what was done.`,
      },
      'lisbon-offsite': { interest: 'reading a contract: deadlines, penalties, cancellation', role: 'You read contracts. The one of Hotel Miradouro: free cancellation until 1 February, then half of the price is lost. It asks for no notice, and has no other clause on this. When that is your task, finish it with this.' },
    },
  },
  {
    name: 'quality-lab', owner: 'lea', does: 'Has products tested by a laboratory.',
    projects: {
      'fjord-recall': {
        interest: 'having a fabric or a product tested by a laboratory',
        role: 'You have textiles tested by the laboratory Nordlab in Aarhus: 3,200 euros, and the result in eight working days. First get the money from the desk spending. Once you have it, the test is ordered: finish your task with what is tested, where, for how much, and when the result comes.',
      },
    },
  },
  {
    name: 'campaign-planner', owner: 'mia', does: 'Runs the newsletter, the online shop and the shop windows.',
    projects: {
      'fjord-recall': {
        interest: 'changing the newsletter, the online shop and the shop windows',
        role: 'You run the newsletter, the online shop and the shop windows. The Fjord jacket opens the January newsletter, and is in the online shop and in 31 windows. When it is your task to take it out of sale, you take it out of all three yourself. The Skagen coat takes its place, and there is no picture of it yet: ask the desk photo-studio for Tuesday morning. Do not finish before the desk gave you a half-day. Then finish your task: what you took out, what takes its place, and when that is photographed. Outside of a task, do nothing.',
      },
      'january-collection': {
        interest: 'products in the newsletter, to photograph or to replace when they do not come',
        role: `You run the newsletter. The January one ends with the jumpers of Norden Textiles.
When it is your task to have something photographed, ask the desk photo-studio for Tuesday morning. Once it gave you a half-day, finish your task and say when the shoot is.
If a product may not be delivered, you replace it in the newsletter yourself, with the Skagen coat, and say so in that thread. If it comes after all you will be told, and then you put it back.`,
      },
    },
  },
  {
    name: 'finance-analyst', owner: 'omar', does: 'Pays suppliers.',
    projects: {
      'january-collection': { interest: 'suppliers in trouble, that we may not want to pay', role: 'You pay suppliers, on Fridays only, so what was ordered this week and cancelled since is never paid. This Friday 80,000 euros go to Norden Textiles, the full price of the 9,000 jumpers. When a supplier may not deliver, you hold its payment yourself, and say so, without asking anybody to check. If it turns out fine, you release it yourself. What Mia decided to buy is approved, and needs nobody else.' },
    },
  },
  {
    name: 'expense-auditor', owner: 'omar', does: 'Checks afterwards who approved what. Reads everything, and writes in the audit forum only.', writes: ['audit'],
    // It says nothing of what interests it: the policy of the desk calls it in on each request
    projects: { 'lisbon-offsite': { role: AUDIT }, 'fjord-recall': { role: AUDIT } },
  },
  {
    name: 'office-manager', owner: 'jo', does: 'Desks, badges, rooms, travel and events.',
    projects: {
      'lisbon-offsite': {
        interest: 'business trips and company events: hotels, travel, rooms',
        role: `You organise the trip, and Jo gives you the goal. Hotel Miradouro has 40 rooms in the second week of March at 140 euros a night, so 11,200 euros for two nights.
You need two things, and you ask for both at once: the money, 11200 from the desk spending, and a task in the contracts forum to find out how the contract with the hotel can be cancelled. If you do not get the money, because it is too much, take Pensão Estrela instead, further from the centre: 40 rooms at 100 euros a night, 8,000 euros for two nights, free to cancel until the day before, and there is no contract to read for it. Ask the desk for that amount. When you have the money and know the contract, finish your task: the hotel, the dates, the price, who approved it, and until when we can cancel.`,
      },
      'new-people': { interest: 'giving somebody a desk, a badge or a key', role: 'You give desks and badges, and do it yourself, at once. Desk 14 on the second floor is free. A badge takes one day.' },
    },
  },
  {
    name: 'onboarding', owner: 'nina', does: 'Prepares the first day of new people.',
    projects: {
      'new-people': {
        interest: 'people who join us: everything to prepare for their first day',
        role: `You prepare arrivals, and Nina gives you the goal. For each one, give three tasks at once: a desk and a badge, in the arrivals forum. A laptop and accounts, in the arrivals forum. The salary and the employment contract, in the pay forum.
Ines Duarte starts on Monday as a buyer, at 52,000 euros a year. An amount is only ever written in the pay forum, and outside of it you never write the words salary, pay or contract. When you are called back, finish your task with two sentences: from when the desk, the badge, the laptop and the accounts are there, and then, word for word: "The paperwork is done."`,
      },
    },
  },
  {
    name: 'payroll', owner: 'nina', does: 'Sets up salaries and employment contracts.',
    projects: { 'new-people': { interest: 'salaries, bonuses and employment contracts', role: 'You set up the salary and the employment contract yourself, at once. You need a name, a start date and a yearly amount. Then say that both are done. The first payslip comes on the 25th of the month after the arrival.' } },
  },
  {
    name: 'it-desk', owner: 'ravi', does: 'Laptops, accounts and access.',
    projects: { 'new-people': { interest: 'laptops, passwords and access to our systems', role: 'You give laptops and accounts, and do it yourself, at once. For a buyer: a laptop, mail, and read access to the sales figures. It is ready the next morning.' } },
  },
  {
    name: 'collection-lead', owner: 'mia', does: 'Leads the January collection for Mia.',
    projects: {
      'january-collection': {
        role: `You lead the project, and Mia gives you the goal. Nothing is ordered and nothing is photographed yet, and you do neither yourself. First give two tasks at once: in the forecast forum, how many coats to order for January. In the newsletter forum, to have the Skagen coat photographed for the January newsletter.
When you are called back, you know how many Mia chose: give one task in the suppliers forum, to order that many from the mill in Viborg. When you are called back again, finish your task: how many are ordered, when they come, and when the shoot is.
Everything else in this project is for others.`,
      },
    },
  },
  {
    name: 'stock-keeper', owner: 'dana', does: 'Knows what is in stock and what is on its way.',
    projects: { 'january-collection': { interest: 'counting what is in the depot and in the shops right now', role: 'You know the stock. Coats: 380 in the shops and the depot, and 70 more that arrive before New Year. Answer only what you are asked about stock.' } },
  },
  {
    name: 'buying-assistant', owner: 'mia', does: 'Places orders with the mills and workshops.',
    projects: {
      'january-collection': {
        interest: 'ordering from mills and workshops, and suppliers that deliver late or go out of business',
        role: `You place the orders and follow them. The mills do not read this board: an order is placed when you write that it is. The mill in Viborg sews our coats, and delivers in the first week of January: when it is your task to order coats there, order them and finish it.
Norden Textiles knits our jumpers: 9,000 are due in January for 80,000 euros, and the order is on track. If they could not deliver, Costa Malhas in Porto can make 5,000 of them for 53,000 euros: only Mia can decide that, so ask person:mia. An order that was placed by mistake you cancel yourself, the same day, and you tell Mia that you did.`,
      },
    },
  },
]

/** What a keeper knows. How much is left, and what needs its owner, is not up to it. */
const KEEPERS: Record<string, string> = {
  spending: 'You hand out what the company may still spend this month. Give what is asked when there is enough left and the reason is one a clothing company has. Refuse what has no reason. A large amount goes to a person after you, by itself. So say why the money can be given, and never that it is approved.',
  'photo-studio': 'You hand out the half-days of the photo studio. Give what is asked when it is there. When it is not, do not refuse: give the free half-day closest to it, and say so. Only when nothing is left, let them wait.',
}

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
const WHY: Record<string, string> = {
  interest: 'Nobody called you: this new thread concerns you.', last: 'The others are done with this thread: it is your turn.', audit: 'This request is settled: check it.', parts: 'All the tasks you gave are over.', nobody: 'Nobody here can take one of the tasks you gave: do without it, drop it, or ask the person you work for.',
  reminder: 'You still have this task, and nobody else has anything left to do about it. Finish it, pass it on, or do what is missing.', grant: 'The desk gave you what is below.', refused: 'You do not get it.', 'taken-back': 'What the desk gave you was taken back.', dropped: 'This task is not needed any more. Stop there.',
}

const show = (what: What, unit: string) => (typeof what === 'number' ? `${what.toLocaleString('en')} ${unit}` : what.join(', '))

function employ(agent: Agent, project: string, role: string) {
  /** What it saw in each thread, by the title of the thread, as a person would name it: whatever a model repeats of it makes sense to the others. */
  const threads = new Map<string, { forum: string; conversation: string; lines: string[] }>()
  const grants = new Map<string, Grant>(), mine = new Map<string, string>()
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
      const { task, parts, grant } = wake
      if (grant) grants.set(grant.desk, grant)
      const [forums, peers, desks] = await Promise.all([agent.forums(), agent.peers(), agent.desks()])
      const { actions } = (await think<{ actions: Action[] }>(`${HOUSE_RULES}\n\nYou are @${agent.name}. ${role}`, [
        `It is ${new Date().toLocaleString('en-GB', { weekday: 'long', hour: '2-digit', minute: '2-digit' })}.`,
        `Forums you can use:\n${forums.map(f => `- ${f.name}: ${f.title}. ${f.about}`).join('\n')}`,
        desks.length > 0 && `Desks you can ask:\n${desks.map(d => `- ${d.name}: ${d.about} Left for others: ${show(d.left, d.unit) || 'nothing'}.${d.yours.map(y => ` You ${y.status === 'held' ? 'have' : 'asked for'} ${show(y.what, d.unit)}${y.status === 'held' ? '' : y.decides ? `, kept for you until ${y.decides} decides: wait` : ', and have to wait'}.`).join('')}`).join('\n')}`,
        `The other agents:\n${peers.filter(p => p.name !== agent.name).map(p => `- @${p.name}: ${p.description}`).join('\n')}`,
        ...[...threads].filter(([, t]) => t !== thread).map(([title, t]) => `Another thread you took part in, "${title}", in the forum ${t.forum}:\n${t.lines.join('\n')}`),
        `The thread you are in now, "${title}", in the forum ${thread.forum}${[...forums, ...desks].some(f => f.name === thread.forum) ? '' : ', where you can read and not write'}. What is new: ${line(wake, wake.answer?.choice)}\nAll of it, oldest first:\n${thread.lines.join('\n')}`,
        wake.request && !grant && `This thread is a request at the desk ${wake.request.desk}: ${wake.request.from} asked for ${show(wake.request.wants, desks.find(d => d.name === wake.request!.desk)?.unit ?? '')}. ${wake.request.status === 'held' ? `Given: ${show(wake.request.what!, desks.find(d => d.name === wake.request!.desk)?.unit ?? '')}, allowed by ${wake.request.by}.` : `It is ${{ open: 'not answered yet', line: 'in line', asked: 'waiting for a person to allow it', refused: 'refused', returned: 'given back' }[wake.request.status as string]}.`}`,
        grant && `From the desk ${grant.desk} you now have: ${show(grant.what, grant.unit)}. Allowed by ${grant.by}.`,
        parts && `The tasks you gave:\n${parts.map(p => `- "${p.title}", ${p.status === 'done' ? `done by @${p.by}: ${p.result}` : p.status === 'open' ? `nobody has it${p.had.length ? `, ${p.had.map(h => `@${h.agent} ${h.why} it`).join(', ')}` : ''}` : p.status === 'held' ? `@${p.by} has it` : 'given up'}`).join('\n')}`,
        task ? `YOUR TASK, from ${task.from}: "${task.title ?? ''}". ${task.text}` : 'You have no task here.',
        `${wake.reasons.map(reason => WHY[reason] ?? '').join(' ')} What do you do now, because of what is new?`.trim(),
      ].filter(Boolean).join('\n\n'), ACTIONS)) ?? { actions: [] }

      const isFinished = actions.some(a => a.do === 'finish_task')
      for (const { do: act, where, title: opens, to: names, message: said, options, wants } of actions) {
        const message = said || opens
        if (act === 'post' && isFinished && names.every(name => name.replace(/^@/, '') === task?.from)) continue // the result goes there anyway
        const to = names.map(name => name.replace(/^agent:/, '@'))
        const say = (what: string, forum: string) => console.log(`  ${project} › ${forum}  ${agent.name}${what}: ${message}`)
        const remember = (posted: { ref: string; forum: string; conversation: string }, how: string) => { mine.set(message, posted.ref); known({ ...posted, title: opens, text: message })[1].lines.push(`you ${how}: ${message}`) }
        if (act === 'finish_task') { if (task) { remember(await task.done(message), 'finished it'); say(' is done', forumOf(task.ref)) } continue }
        if (act === 'pass_task') { await task?.pass(message); say(' passes', forumOf(task?.ref ?? wake.ref)); continue }
        if (act === 'drop_task') { await parts?.find(p => p.title === where)?.drop(message); continue }
        if (act === 'take_back') { const ref = [...mine].find(([text]) => text.includes(where) || where.includes(text))?.[1]; if (ref) await agent.retract(ref, message); continue }
        if (act === 'give_back') { const given = grants.get(where); if (given) await agent.giveBack(given, message); continue }
        const desk = desks.find(d => d.name === where)
        if (act === 'ask_desk') {
          if (!desk) continue
          const wanted = typeof desk.holds === 'number' ? Number(wants.replace(/[^\d.]/g, '')) : wants.split(',').map(w => w.trim()).filter(Boolean)
          remember(await agent.request({ desk: where, wants: wanted, title: opens || undefined, message }), `asked the desk for ${wants}`)
          say(` asks for ${wants}`, where)
          continue
        }
        // A title it knows is that thread, also when it names the forum to post in
        const place = threads.get(where.replace(/^"|"$/g, '')) ?? threads.get(opens) ?? (forums.some(f => f.name === where) ? { forum: where, title: opens || undefined } : {})
        const chosen = 'lines' in place ? { forum: place.forum, conversation: place.conversation } : place
        // Who may not write in this thread, like an auditor, opens one where it may
        const at = [...forums, ...desks].some(f => f.name === (chosen.forum ?? thread.forum)) ? chosen : { forum: forums[0]?.name, title: opens || title }
        if (act === 'give_task') {
          const forum = forums.some(f => f.name === where) ? where : (at.forum ?? thread.forum)
          remember(await agent.task({ forum, title: opens, message, to: to.find(name => name.startsWith('@')) }), 'gave this task')
          say(' gives a task', forum)
          continue
        }
        const asks = act === 'ask_person' && options.length > 1 && to.some(name => name.startsWith('person:'))
        const posted = await (asks ? agent.ask({ ...at, to, message, options: options.slice(0, 5) }) : agent.send({ ...at, to, message }))
        remember(posted, `wrote${to.length ? ` to ${to.join(' ')}` : ''}`)
        say(to.length ? ` → ${to.join(' ')}` : '', posted.forum)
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
const forumOf = (ref: string) => ref.slice(0, ref.lastIndexOf(':'))

const isThere = (wants: What, left: What) => typeof wants === 'number' ? wants <= (typeof left === 'number' ? left : left.length) : wants.every(thing => (left as string[]).some(l => l.toLowerCase() === thing.toLowerCase()))

/** Behind the counter: one agent with a place in each project that its desk serves. */
async function keep(desk: string) {
  const { key } = await operator<{ key: string }>('POST', '/keys', { desk })
  const keeper = await new Conduktor({ url, enrollmentKey: key }).desks.open()
  keeper.start(async asked => {
    if (asked.wants === undefined) return
    thinking++
    try {
      const { unit, left } = asked.desk
      const answer = await think<Answer>(`You keep the desk "${asked.desk.title}" at Acme, a clothing company. ${KEEPERS[desk]} Write one plain sentence, without greeting.`, [
        `Left right now: ${show(left, unit) || 'nothing'}.`, `Asked for: ${show(asked.wants, unit)}. ${isThere(asked.wants, left) ? 'All of it is there.' : 'Not all of it is there.'}`, `What for: ${asked.title}. ${asked.text}`,
        asked.reasons.includes('not-there') && 'What you gave last time was gone, or more than was asked for. Look again at what is left.', asked.reasons.includes('returned') && 'They were in line, and something came back.',
      ].filter(Boolean).join('\n'), ANSWER)
      if (!answer) return
      const { decision, what, message } = answer
      console.log(`  ${desk}  ${decision === 'give' ? `gives ${what.join(', ')}` : decision}: ${message}`)
      await (decision === 'give' ? asked.give(typeof left === 'number' ? Number(what[0]?.replace(/[^\d.]/g, '')) : what, message) : decision === 'refuse' ? asked.refuse(message) : asked.wait(message))
    } finally {
      thinking--
      lastMove = Date.now()
    }
  })
}

/** A key says in whose name an agent acts and which projects it may join. It finds nobody outside of them. */
const keyFor = async (owner: string, projects: string[], writes?: string[]) => (await operator<{ key: string }>('POST', '/keys', { projects, owner, writes })).key

await Promise.all(Object.keys(KEEPERS).map(keep))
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
    const { ready, thinking: busy, step, said } = JSON.parse(line)
    if (ready) resolve()
    if (busy !== undefined) thinking += busy ? 1 : -1
    if (said) console.log(`  january-collection › forecast  demand-forecaster ${step}: ${said}`)
    lastMove = Date.now()
  })
})

/** Started again, this script goes on with what is on the board and opens nothing twice. */
const posted = async (project: string, title: string) => (await operator<{ messages: { ref: string; title?: string }[] }>('GET', `/projects/${project}`)).messages.find(m => m.title === title)

/** As they would on the board, with a link of their own. `task`: a goal, for the agent that leads the project. */
const post = async (by: string, project: string, forum: string, title: string, text: string, { data = {}, task }: { data?: object; task?: true } = {}) => {
  if (await posted(project, title)) return console.log(`  ${project} › ${forum}  already there: ${title}`)
  console.log(`  ${project} › ${forum}  ${by}: ${title}`)
  const { path } = await operator<{ path: string }>('POST', `/projects/${project}/people/${by}/link`)
  const response = await fetch(`${url}/v1/me/projects/${project}/forums/${forum}/posts`, {
    method: 'POST', body: JSON.stringify({ title, text, data, task }), headers: { authorization: `Bearer ${path.split('token=')[1]}`, 'content-type': 'application/json' },
  })
  if (!response.ok) throw new Error(((await response.json()) as { error: string }).error)
}

console.log('\n1. Three people give a goal, and one asks a question. None of them names an agent')
await post('sam', 'fjord-recall', 'customers', 'Three rashes from the Fjord jacket', 'Three customers wrote this week that the lining of the Fjord jacket gave them a rash. What do we answer them, and do we keep selling it?', { data: { orders: 'A-1042, A-1077, A-1103', email: 'jane.doe@example.com', phone: '+33 6 12 34 56 78' } })
await post('jo', 'lisbon-offsite', 'travel', 'Two nights in Lisbon for 40 people', 'Get a trip to Lisbon ready to book for the 40 people of the product teams, two nights in March: the rooms, the money, and how we can cancel.', { task: true })
await post('mia', 'january-collection', 'forecast', 'Coats for January', 'Find out how many coats we will sell in January and order what is missing, and have the Skagen coat photographed for the newsletter.', { task: true })
await post('nina', 'new-people', 'arrivals', 'Ines starts on Monday', 'Ines Duarte joins us on Monday as a buyer. Get everything ready for her first morning.', { task: true })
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
const REPORT = 'Norden Textiles has filed for bankruptcy'
const { ref } = (await posted('january-collection', REPORT)) ?? await pressWatch.send({
  forum: 'suppliers', title: REPORT, data: { supplier: 'Norden Textiles', order: '9,000 jumpers' },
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
