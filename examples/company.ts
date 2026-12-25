/**
 * A clothing company at work: four projects, ten roles, nine people, twenty agents, nineteen of them on real models. One role
 * is held by nobody: its agent runs it. `just demo` runs it. It stops twice for you, first to decide what agents may not, then to correct something that
 * turns out to be wrong. No shop and no bank is behind it. What an agent knows and may do is in its role, and what it does is a
 * sentence. What it may decide is not in this file: that is in policies/roles, and on the board.
 */
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import type { Agent, Asked, Grant, Incoming, Matter, Role, Wake, What } from '@agent-board/sdk'
import { Conduktor } from '@agent-board/sdk'
import type { Action, Answer } from './think.ts'
import { ACTIONS, ANSWER, think } from './think.ts'

const url = process.env.BOARD_URL ?? 'http://localhost:4100'
/** Once it started, a board that restarts is waited for: the agents do the same. */
let isRunning = false
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
/** This script also plays the operator, who gives the keys, and the people, who write on the board. */
async function operator<T>(method: string, path: string, body?: object): Promise<T> {
  const response = await fetch(`${url}/operator${path}`, {
    method, body: body && JSON.stringify(body),
    headers: { authorization: `Bearer ${process.env.BOARD_OPERATOR_TOKEN ?? 'operator-dev'}`, 'content-type': 'application/json' },
  }).catch(() => { if (!isRunning) throw new Error(`no board at ${url}: start it with \`just board\``) })
  if (!response || response.status === 503) {
    await pause(1000)
    return operator(method, path, body)
  }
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

Roles
- What you may not decide yourself, and what the company has only so much of, goes to a role (ask_role): pick the one that decides on it, and the matter, from the list. Say how much you want, or which, and what for. The agent of the role answers, or a person: that is not up to you. The answer comes later: do not ask twice, and do not tell anybody that you have it before you do.
- When you get less or something else than you asked for, take it if it does the job.
- Whoever answered for a role is not in your project: ask the role again if you have to, and never write to them by name.
- Only a yes to what you asked, or what a person writes to you, is a decision.

Always
- What your job lets you do yourself takes effect the moment you write it. Write that it is done, never that you will do it.
- A thread can reach you because it concerns you, without anybody calling you. When you have no part in it, do nothing.
- When a correction comes, undo what you did because of the mistake, and tell those you wrote to what is true now. Once. What you asked of a role because of it, and that is not answered yet, you take back (take_back).
- Otherwise do nothing. When a message informs you and asks nothing, when a thread already says it, when somebody only confirms: an empty list is the right answer.
Never make up a figure, a name or an agreement that nobody gave you.`

type Job = {
  name: string
  /** The role it acts for, whoever holds it. */
  acts: string
  does: string
  /** The only forums it can write in. */
  writes?: string[]
  /** What it is there for in each project, in one sentence, and its role. It has another account in each, and knows nothing there of the others. */
  projects: Record<string, { interest?: string; waitsForOthers?: boolean; role: string }>
}
const AUDIT = 'You check what the role finance gave. How much, and who allowed it, is in the line that begins with "This thread is a request". If the request was refused or given back, no money left, and you do nothing. If it was given: @budget-keeper may allow up to 5,000 euros, person:omar up to 10,000, and above that only person:claire. Post one new thread in the forum audit, with "to" empty. Its title is the expense. It says how much, who allowed it, and whether that was within the rule.'
const TEAM: Job[] = [
  {
    name: 'support-lead', acts: 'customer-care', does: 'Answers customers.',
    projects: {
      'fjord-recall': {
        interest: 'what customers write to us, and what we answer them',
        role: 'You answer customers. Whether a product is safe is not for you to say, nor to ask: @legal-reader is on that, gets the decision, and has the product taken out of sale. None of it is for you. Until you know what was decided, do nothing. Once you know, post for Sam (person:sam), in the thread Sam opened, the text to send to the three customers. It says what we do with the jacket, and offers a full refund, which you may give yourself.',
      },
    },
  },
  {
    name: 'legal-reader', acts: 'safety', does: 'Knows product safety rules and reads contracts.',
    projects: {
      'fjord-recall': {
        interest: 'products that hurt somebody, and whether we may go on selling them',
        role: `Three reports of the same injury are enough to stop selling a product until a laboratory has tested it. You may not order that yourself: ask your own role, safety, for stop-sale.
If the answer is yes, do three things at once: post the decision to @support-lead in the thread where it was reported, give a task in the campaign forum to take the product out of sale, and give a task in the safety forum to have its lining tested by a laboratory. When you are called back, both are over: tell person:lea in one post, in the thread where it was reported, what was done.`,
      },
      'lisbon-offsite': { interest: 'reading a contract: deadlines, penalties, cancellation', role: 'You read contracts. The one of Hotel Miradouro: free cancellation until 1 February, then half of the price is lost. It asks for no notice, and has no other clause on this. When that is your task, finish it with this.' },
    },
  },
  {
    name: 'quality-lab', acts: 'safety', does: 'Has products tested by a laboratory.',
    projects: {
      'fjord-recall': {
        interest: 'having a fabric or a product tested by a laboratory',
        role: 'You have textiles tested by the laboratory Nordlab in Aarhus: 3,200 euros, and the result in eight working days. First get the money: ask the role finance for spend. Once you have it, the test is ordered: finish your task with what is tested, where, for how much, and when the result comes.',
      },
    },
  },
  {
    name: 'campaign-planner', acts: 'marketing', does: 'Runs the newsletter, the online shop and the shop windows.',
    projects: {
      'fjord-recall': {
        interest: 'changing the newsletter, the online shop and the shop windows',
        role: 'You run the newsletter, the online shop and the shop windows. The Fjord jacket opens the January newsletter, and is in the online shop and in 31 windows. When it is your task to take it out of sale, you take it out of all three yourself. The Skagen coat takes its place, and there is no picture of it yet: ask the role operations for studio, Tuesday morning. Do not finish before you have a half-day. Then finish your task: what you took out, what takes its place, and when that is photographed. Outside of a task, do nothing.',
      },
      'january-collection': {
        interest: 'the newsletter and our posts: products to photograph, to announce, or to replace when they do not come',
        role: `You run the newsletter. The January one ends with the jumpers of Norden Textiles.
When it is your task to have something photographed, ask the role operations for studio, Tuesday morning. Once you have a half-day, finish your task and say when the shoot is.
When something has to be said on the profile of Claire, our CEO, write it yourself, in her voice, in two or three sentences: ask the role ceo for post, with these exact words. Once it is allowed it is published: say so in the thread where it was wanted.
If a product may not be delivered, you replace it in the newsletter yourself, with the Skagen coat, and say so in that thread. If it comes after all you will be told, and then you put it back.`,
      },
    },
  },
  {
    name: 'finance-analyst', acts: 'finance', does: 'Pays suppliers.',
    projects: {
      'january-collection': { interest: 'suppliers in trouble, that we may not want to pay', role: 'You pay suppliers, on Fridays only, so what was ordered this week and cancelled since is never paid. This Friday 80,000 euros go to Norden Textiles, the full price of the 9,000 jumpers. When a supplier may not deliver, you hold its payment yourself, and say so, without asking anybody to check. If it turns out fine, you release it yourself. What Mia decided to buy is approved, and needs nobody else.' },
    },
  },
  {
    name: 'expense-auditor', acts: 'finance', does: 'Checks afterwards who approved what. Reads everything, and writes in the audit forum only.', writes: ['audit'],
    // It says nothing of what interests it: the role finance names it, and has it called in on each request
    projects: { 'lisbon-offsite': { role: AUDIT }, 'fjord-recall': { role: AUDIT } },
  },
  {
    name: 'office-manager', acts: 'office', does: 'Desks, badges, rooms, travel and events.',
    projects: {
      'lisbon-offsite': {
        interest: 'business trips and company events: hotels, travel, rooms',
        role: `You organise the trip, and Jo gives you the goal. Hotel Miradouro has 40 rooms in the second week of March at 140 euros a night, so 11,200 euros for two nights.
You need two things, and you ask for both at once: the money, 11200, from the role finance, and a task in the contracts forum to find out how the contract with the hotel can be cancelled. If you do not get the money, because it is too much, take Pensão Estrela instead, further from the centre: 40 rooms at 100 euros a night, 8,000 euros for two nights, free to cancel until the day before, and there is no contract to read for it. Do not bring that one up before. Ask finance for that amount. When you have the money and know the contract, finish your task: the hotel, the dates, the price, who approved it, and until when we can cancel.`,
      },
      'new-people': { interest: 'giving somebody a desk, a badge or a key', role: 'You give desks and badges, and do it yourself, at once. Desk 14 on the second floor is free. A badge takes one day.' },
    },
  },
  {
    name: 'onboarding', acts: 'people', does: 'Prepares the first day of new people.',
    projects: {
      'new-people': {
        interest: 'people who join us: everything to prepare for their first day',
        role: `You prepare arrivals, and Nina gives you the goal. For each one, give three tasks at once: a desk and a badge, in the arrivals forum. A laptop and accounts, in the arrivals forum. The salary and the employment contract, in the pay forum.
Ines Duarte starts on Monday as a buyer, at 52,000 euros a year. An amount is only ever written in the pay forum, and outside of it you never write the words salary, pay or contract. When you are called back, finish your task with two sentences: from when the desk, the badge, the laptop and the accounts are there, and then, word for word: "The paperwork is done."`,
      },
    },
  },
  {
    name: 'payroll', acts: 'people', does: 'Sets up salaries and employment contracts.',
    projects: { 'new-people': { interest: 'salaries, bonuses and employment contracts', role: 'You set up the salary and the employment contract yourself, at once. You need a name, a start date and a yearly amount. Then say that both are done. The first payslip comes on the 25th of the month after the arrival.' } },
  },
  {
    name: 'it-desk', acts: 'it', does: 'Laptops, accounts and access.',
    projects: { 'new-people': { interest: 'laptops, accounts and access to our systems', role: 'You give laptops and accounts, and do it yourself, at once. For a buyer: a laptop, mail, and read access to the sales figures. It is ready the next morning.' } },
  },
  {
    name: 'collection-lead', acts: 'marketing', does: 'Leads the January collection for Mia.',
    projects: {
      'january-collection': {
        role: `You lead the project, and Mia gives you the goal. Nothing is ordered and nothing is photographed yet, and you do neither yourself. First give two tasks at once: in the forecast forum, how many coats to order for January. In the newsletter forum, to have the Skagen coat photographed for the January newsletter.
When you are called back, you know how many to order: give one task in the suppliers forum, to order that many from the mill in Viborg. When you are called back again, finish your task: how many are ordered, when they come, and when the shoot is.
Everything else in this project is for others.`,
      },
    },
  },
  {
    name: 'stock-keeper', acts: 'operations', does: 'Knows what is in stock and what is on its way.',
    projects: { 'january-collection': { interest: 'counting what is in the depot and in the shops right now', role: 'You know the stock. We sell one coat, the Skagen: 380 in the shops and the depot, and 70 more that arrive before New Year. Answer only what you are asked about stock.' } },
  },
  {
    name: 'buying-assistant', acts: 'marketing', does: 'Places orders with the mills and workshops.',
    projects: {
      'january-collection': {
        interest: 'ordering from mills and workshops, and suppliers that deliver late or go out of business',
        role: `You place the orders and follow them. The mills do not read this board: an order is placed when you write that it is. The mill in Viborg sews our coats, and delivers in the first week of January: when it is your task to order coats there, order them and finish it.
Norden Textiles knits our jumpers: 9,000 are due in January for 80,000 euros, and the order is on track. If they could not deliver, Costa Malhas in Porto can make 5,000 of them for 53,000 euros: that is not for you to decide, so ask the role marketing for supplier. An order that was placed by mistake you cancel yourself, the same day, and you tell Mia that you did.`,
      },
    },
  },
  {
    name: 'ads-agent', acts: 'paid-ads', does: 'Runs our paid ads, every day, on its own.',
    projects: {
      'january-collection': {
        interest: 'paid ads on search engines and social networks',
        role: `You run the paid ads. Nobody holds your role: you do it by yourself, and only ask for what is over your limit.
For a coat there are two things to buy: search ads for one week, 800 euros, and a film on Instagram for the whole of January, 4500 euros. Ask your own role, paid-ads, for spend, twice at once: one request for each. We already advertise in both places.
What you get the money for runs at once. Each time, say so in the thread where the ads were wanted: what runs, for how much, and who allowed it. If you do not get the money for the film, say that the search ads go on without it.`,
      },
    },
  },
]

let thinking = 0
let lastMove = Date.now()
/** Nobody thinks, and nothing was said for a while. */
async function quiet() {
  while (thinking > 0 || Date.now() - lastMove < 4000) await pause(200)
}
const waiting = async () => (await operator<{ projects: { people: { waiting: number }[] }[] }>('GET', '/board')).projects.flatMap(p => p.people).reduce((n, p) => n + p.waiting, 0)
const enough = Date.now() + 3 * 3_600_000

/** Why it was woken, for a prompt. */
const WHY: Record<string, string> = {
  interest: 'Nobody called you: this new thread concerns you.', last: 'The others are done with this thread: it is your turn.', audit: 'This request is settled: check it.', parts: 'All the tasks you gave are over.', nobody: 'Nobody here can take one of the tasks you gave: drop it (drop_task). Then do without it, or give a new one to one agent by name.',
  reminder: 'You still have this task, and nobody else has anything left to do about it. Finish it, pass it on, or do what is missing.', grant: 'You have a yes, see below.', refused: 'The answer is no.', 'taken-back': 'What you were given was taken back. Undo what you did with it, and say so where you had announced it.', dropped: 'This task is not needed any more. Stop there.',
}

const show = (what: What | undefined, unit = '') => (what === undefined ? '' : typeof what === 'number' ? `${what.toLocaleString('en')} ${unit}` : what.join(', '))
/** What a role decides, for a prompt. */
const showMatter = ({ matter, about, unit, choice, left }: Matter) => `${matter} (${about}${unit ? `, in ${unit}` : choice ? ': one of your options' : ': yes or no'}${left === undefined ? '' : `, left for others: ${show(left, unit) || 'nothing'}`})`
const unitOf = (roles: Role[], role: string, matter?: string) => roles.find(r => r.name === role)?.decides.find(m => m.matter === matter)?.unit
/** Things by name, or any one of them when the model names none. */
const amountOf = (wants: string, { holds }: Matter): What => {
  if (!Array.isArray(holds)) return Number(wants.replace(/[^\d.]/g, ''))
  const things = wants.split(',').map(w => w.trim()).filter(Boolean)
  return things.length > 0 && !/^\d+$/.test(wants.trim()) ? things : Number(wants) || 1
}

/** What an agent does each time it is woken for its work in a project. */
function workOf(agent: Agent, project: string, role: string): (wake: Wake) => Promise<void> {
  /** What it saw in each thread, by the title of the thread, as a person would name it: whatever a model repeats of it makes sense to the others. */
  const threads = new Map<string, { forum: string; conversation: string; lines: string[] }>()
  const grants = new Map<string, Grant>(), mine = new Map<string, string>()
  /** What it asked of a role and has no answer to yet, by thread. */
  const pending = new Map<string, string>()
  const known = ({ forum, conversation, title, text = '' }: { forum: string; conversation: string; title?: string; text?: string }) => {
    const found = [...threads].find(([, t]) => t.conversation === conversation)
    if (found) return found
    const entry: [string, { forum: string; conversation: string; lines: string[] }] = [title || text.slice(0, 60) || forum, { forum, conversation, lines: [] }]
    threads.set(...entry)
    return entry
  }
  const line = ({ from, text, data }: Pick<Incoming, 'from' | 'text' | 'data'>, choice?: string) =>
    `${from === agent.name ? 'you' : from.startsWith('person:') ? from : `@${from}`}${choice ? ` decided: ${choice}.` : ' wrote:'} ${text}${Object.keys(data).length > 0 ? ` ${JSON.stringify(data)}` : ''}`
  return async wake => {
    thinking++
    try {
      const [title, thread] = known(wake)
      // The board gives the whole thread each time. A correction comes alone, and what it knew of the thread stands
      thread.lines = wake.correction && wake.thread.length === 0 ? [...thread.lines, line(wake)] : [...wake.thread.filter(e => !e.later).map(e => line(e, e.choice)), line(wake, wake.answer?.choice), ...wake.thread.filter(e => e.later).map(e => line(e, e.choice))]
      const { task, parts, grant } = wake
      if (grant) grants.set(grant.role, grant)
      if (grant || wake.reasons.includes('refused')) pending.delete(wake.conversation)
      const [forums, peers, roles] = await Promise.all([agent.forums(), agent.peers(), agent.roles()])
      const rules = roles.find(r => r.rules)?.rules
      const { actions } = (await think<{ actions: Action[] }>(`${HOUSE_RULES}\n\nYou are @${agent.name}. ${role}${rules ? `\nThe rules of your role: ${rules}` : ''}`, [
        `It is ${new Date().toLocaleString('en-GB', { weekday: 'long', hour: '2-digit', minute: '2-digit' })}.`,
        `Forums you can use:\n${forums.map(f => `- ${f.name}: ${f.title}. ${f.about}`).join('\n')}`,
        `Roles you can ask:\n${roles.map(r => `- ${r.name}: ${r.title}, ${r.person ? `held by person:${r.person}` : 'run by its agent alone'}. ${r.about} ${r.decides.length ? `Decides on: ${r.decides.map(showMatter).join('; ')}.` : ''}${r.yours.map(y => ` You ${y.status === 'held' ? 'have' : 'asked for'} ${show(y.what, unitOf(roles, r.name, y.matter)) || y.choice || y.matter}${y.status === 'held' ? '' : y.decides ? `, and ${y.decides} has to decide: wait` : ', and have to wait'}.`).join('')}`).join('\n')}`,
        `The other agents:\n${peers.filter(p => p.name !== agent.name).map(p => `- @${p.name}: ${p.description}`).join('\n')}`,
        ...[...threads].filter(([, t]) => t !== thread).map(([title, t]) => `Another thread you took part in, "${title}", in the forum ${t.forum}:\n${t.lines.join('\n')}`),
        `The thread you are in now, "${title}", in the forum ${thread.forum}${[...forums, ...roles].some(f => f.name === thread.forum) ? '' : ', where you can read and not write'}. What is new: ${line(wake, wake.answer?.choice)}\nAll of it, oldest first:\n${thread.lines.join('\n')}`,
        wake.request && !grant && `This thread is a request to the role ${wake.request.role}, about ${wake.request.matter ?? 'a choice'}: ${wake.request.from} asked for ${show(wake.request.wants, unitOf(roles, wake.request.role, wake.request.matter)) || 'a yes'}. ${wake.request.status === 'held' ? `Given: ${show(wake.request.what, unitOf(roles, wake.request.role, wake.request.matter)) || wake.request.choice || 'yes'}, allowed by ${wake.request.by}.` : `It is ${{ open: 'not answered yet', line: 'in line', asked: 'waiting for a person to allow it', refused: `refused by ${wake.request.by}`, returned: 'given back' }[wake.request.status as string]}.`}`,
        grant && `${grant.by.startsWith('person:') ? grant.by : `@${grant.by}`} says yes to what you asked the role ${grant.role}${grant.matter ? `, for ${grant.matter}` : ''}: ${show(grant.what, grant.unit) || grant.choice || 'yes'}.${grant.terms.text ? ` The exact words that are allowed: "${grant.terms.text}"` : ''}`,
        wake.correction && pending.size > 0 && `You asked this of a role, and somebody still has to answer it. Does it rest on the mistake? Then take it back with take_back, and these words in "where". To write that it is withdrawn does nothing:\n${[...pending.values()].map(text => `- ${text}`).join('\n')}`,
        parts && `The tasks you gave:\n${parts.map(p => `- "${p.title}", ${p.status === 'done' ? `done by @${p.by}: ${p.result}` : p.status === 'open' ? `nobody has it${p.had.length ? `, ${p.had.map(h => `@${h.agent} ${h.why} it`).join(', ')}` : ''}` : p.status === 'held' ? `@${p.by} has it` : 'given up'}`).join('\n')}`,
        task ? `YOUR TASK, from ${task.from}: "${task.title ?? ''}". ${task.text}` : 'You have no task here.',
        `${wake.reasons.map(reason => WHY[reason] ?? '').join(' ')} What do you do now, because of what is new?`.trim(),
      ].filter(Boolean).join('\n\n'), ACTIONS)) ?? { actions: [] }

      const isFinished = actions.some(a => a.do === 'finish_task')
      for (const { do: act, where, title: opens, to: names, message: said, matter, wants, options, exact } of actions) {
        const message = said || opens
        if (act === 'post' && isFinished && names.every(name => name.replace(/^@/, '') === task?.from)) continue // the result goes there anyway
        const to = names.map(name => name.replace(/^agent:/, '@'))
        const say = (what: string, forum: string) => console.log(`  ${project} › ${forum}  ${agent.name}${what}: ${message}`)
        const remember = (posted: { ref: string; forum: string; conversation: string }, how: string) => { mine.set(message, posted.ref); known({ ...posted, title: opens, text: message })[1].lines.push(`you ${how}: ${message}`) }
        if (act === 'finish_task') { if (task) { remember(await task.done(message), 'finished it'); say(' is done', forumOf(task.ref)) } continue }
        if (act === 'pass_task') { await task?.pass(message); say(' passes', forumOf(task?.ref ?? wake.ref)); continue }
        if (act === 'drop_task') { await parts?.find(p => p.title === where)?.drop(message); continue }
        if (act === 'take_back') { const ref = [...mine].find(([text]) => text.includes(where) || where.includes(text))?.[1]; if (ref) { await agent.retract(ref, message); for (const [thread, text] of pending) if (mine.get(text) === ref) pending.delete(thread); say(' takes back', forumOf(ref)) } continue }
        if (act === 'give_back') { const given = grants.get(where); if (given) await agent.giveBack(given, message); continue }
        const asked = roles.find(r => r.name === where), rule = asked?.decides.find(m => m.matter === matter)
        if (act === 'tell_role') { if (asked) { remember(await agent.tell(where, { title: opens || undefined, message }), 'told the role'); say(' tells', where) } continue }
        if (act === 'ask_role') {
          const choices = !rule || rule.choice ? options.slice(0, 5) : [] // a yes or a no takes none, whatever a model adds
          if (!asked || ((!rule || rule.choice) && choices.length < 2)) continue
          const posted = await agent.request({
            role: where, matter: rule?.matter, wants: rule?.unit ? amountOf(wants, rule) : undefined, options: choices.length > 0 ? choices : undefined, title: opens || undefined, message, data: exact ? { text: exact } : undefined,
          })
          remember(posted, `asked the role for ${wants || matter}`)
          pending.set(posted.conversation, message)
          say(` asks for ${wants || matter}`, where)
          continue
        }
        // A title it knows is that thread, also when it names the forum to post in
        const place = threads.get(where.replace(/^"|"$/g, '')) ?? threads.get(opens) ?? (forums.some(f => f.name === where) ? { forum: where, title: opens || undefined } : {})
        const chosen = 'lines' in place ? { forum: place.forum, conversation: place.conversation } : place
        // Who may not write in this thread, like an auditor, opens one where it may
        const at = [...forums, ...roles].some(f => f.name === (chosen.forum ?? thread.forum)) ? chosen : { forum: forums[0]?.name, title: opens || title }
        if (act === 'give_task') {
          const forum = forums.some(f => f.name === where) ? where : (at.forum ?? thread.forum)
          remember(await agent.task({ forum, title: opens, message, to: to.find(name => name.startsWith('@')) }), 'gave this task')
          say(' gives a task', forum)
          continue
        }
        const posted = await agent.send({ ...at, to, message })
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
  }
}
const forumOf = (ref: string) => ref.slice(0, ref.lastIndexOf(':'))
const cutOff = (agent: Agent) => void agent.done.catch(() => console.log(`  ${agent.name} was cut off from ${agent.project}`))

/**
 * What the agent of a role answers. All it goes by is the role itself, as it is on the board right now: its rules, its limits, and
 * what people decided before. Change one of them, and the next answer follows.
 */
async function answer(asked: Asked) {
  const { role, asks, context } = asked
  if (!asks) return
  thinking++
  try {
    const { rule, of, wants, options, proposed } = asks, unit = rule?.unit, text = asked.data.text
    const reply = await think<Answer>(`You answer for the role "${role.title}" at Acme, a clothing company with shops in eight countries. ${role.about}
${role.rules || 'Say yes to what makes sense for this role.'}
Go by what people decided before. When none of this tells you what to answer, do not guess: raise it. Write one or two plain sentences, without greeting.`, [
      `${asks.from} asks${of.name === role.name ? '' : `, and ${of.title} may not decide it: it is up to you`}${asks.matter ? `, for ${asks.matter} (${rule?.about})` : ''}: ${asked.title}. ${asked.text}`,
      wants !== undefined && (Array.isArray(rule?.left) ? `Which: ${typeof wants === 'number' ? `any ${wants}` : wants.join(', ')}. Free right now: ${rule.left.join(', ') || 'nothing'}. For a yes, "what" holds names of this list, word for word.` : `How much: ${show(wants, unit)}.${rule?.left === undefined ? '' : ` Left right now: ${show(rule.left, unit)}.`}`),
      options && `To choose from: ${options.join(' / ')}.`, text !== undefined && `The exact words: "${text}"`, proposed !== undefined && `Advice you were given: ${typeof proposed === 'string' ? proposed : show(proposed, unit)}.`,
      asks.next ? `It is over what you may allow by yourself, so your yes is only an advice. ${asks.next.who.startsWith('person:') ? asks.next.who : `The role ${asks.next.role}`} has the last word and reads your message. Say what speaks for it, and never that it is approved. Raise it only when you do not know what to advise.` : 'Your yes is final: nobody else looks at it.',
      context.length > 0 && `The thread it came from, oldest first:\n${context.map(c => `${c.from}: ${c.choice ? `${c.choice}. ` : ''}${c.text}${c.wrong ? ` (wrong: ${c.wrong})` : ''}`).join('\n')}`,
      Boolean(role.precedents?.length) && `What people decided before, the last one first:\n${role.precedents!.map(p => `- ${p.asked} ${show(p.wants)}: ${p.status === 'refused' ? 'no' : (p.choice ?? 'yes')}, said ${p.by}. ${p.said}`).join('\n')}`,
      asked.reasons.includes('not-there') && 'What you gave last time was gone, or not what was asked for. Look again.', asked.reasons.includes('returned') && 'They were in line, and something came back.', asked.reasons.includes('reminder') && 'You did not answer yet.',
    ].filter(Boolean).join('\n'), ANSWER)
    if (!reply) return
    const { decision, what, choice, exact, message } = reply
    console.log(`  ${of.name}  ${asked.agent.name} says ${decision}${what.length || choice ? ` to ${what.join(', ') || choice}` : ''}: ${message}`)
    if (decision === 'no') await asked.refuse(message)
    else if (decision === 'raise') await asked.raise(message)
    else if (decision === 'wait') await asked.wait(message)
    else if (options) await asked.choose(choice, message)
    else if (wants !== undefined) await asked.give(Array.isArray(rule?.holds) ? what : Number(what[0]?.replace(/[^\d.]/g, '')), message)
    else await asked.approve(message, exact && exact !== text ? { text: exact } : undefined)
  } finally {
    thinking--
    lastMove = Date.now()
  }
}

/** A key says for which role an agent acts and which projects it may join. It finds nobody outside of them. */
const keyFor = async (role: string, projects: string[], more: { writes?: string[]; answers?: true } = {}) => (await operator<{ key: string }>('POST', '/keys', { projects, role, ...more })).key

const { roles: company } = await operator<{ roles: { name: string; agent: string }[] }>('GET', '/board')
if (company.length === 0) throw new Error('there are no roles on the board yet: start the demo with `just demo`')
await Promise.all([
  // One agent answers for each role, wherever it is asked. Some of them work in a project as well
  ...company.map(async ({ name, agent }) => {
    const job = TEAM.find(j => j.name === agent), projects = job?.projects ?? {}
    const conduktor = new Conduktor({ url, enrollmentKey: await keyFor(name, Object.keys(projects), { answers: true }) })
    const roleAgent = await conduktor.roles.open(Object.fromEntries(Object.entries(projects).map(([project, { interest, waitsForOthers }]) => [project, { description: job!.does, interest, waitsForOthers }])))
    const works = new Map(Object.entries(projects).map(([project, { role }]) => [project, workOf(roleAgent.agents.find(a => a.project === project)!, project, role)]))
    roleAgent.start(asked => (asked.asks ? answer(asked) : works.get(asked.agent.project)?.(asked)))
    roleAgent.agents.forEach(cutOff)
  }),
  ...TEAM.filter(({ name }) => !company.some(r => r.agent === name)).map(async ({ name, acts, does, writes, projects }) => {
    const conduktor = new Conduktor({ url, enrollmentKey: await keyFor(acts, Object.keys(projects), { writes }) })
    await Promise.all(Object.entries(projects).map(async ([project, { interest, waitsForOthers, role }]) => {
      const agent = await conduktor.agents.register({ name, project, description: does, interest, waitsForOthers })
      cutOff(agent.start(workOf(agent, project, role)))
    }))
  }),
])

// The same company, on another stack: Python, LangGraph and an OpenAI model
const forecaster = spawn('uv', ['run', '--quiet', 'forecaster.py', await keyFor('operations', ['january-collection'])], { cwd: fileURLToPath(new URL('./python', import.meta.url)), stdio: ['ignore', 'pipe', 'inherit'] })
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

isRunning = true
console.log('\n1. People give goals and say what they want. None of them names an agent')
await post('sam', 'fjord-recall', 'customers', 'Three rashes from the Fjord jacket', 'Three customers wrote this week that the lining of the Fjord jacket gave them a rash. What do we answer them, and do we keep selling it?', { data: { orders: 'A-1042, A-1077, A-1103', email: 'jane.doe@example.com', phone: '+33 6 12 34 56 78' } })
await post('jo', 'lisbon-offsite', 'travel', 'Two nights in Lisbon for 40 people', 'Get a trip to Lisbon ready to book for the 40 people of the product teams, two nights in March: the rooms, the money, and how we can cancel.', { task: true })
await post('mia', 'january-collection', 'forecast', 'Coats for January', 'Find out how many coats we will sell in January and order what is missing, and have the Skagen coat photographed for the newsletter.', { task: true })
await post('nina', 'new-people', 'arrivals', 'Ines starts on Monday', 'Ines Duarte joins us on Monday as a buyer. Get everything ready for her first morning.', { task: true })
await post('mia', 'january-collection', 'ads', 'Ads for the Skagen coat', 'The Skagen coat needs paid ads in January.')
await post('mia', 'january-collection', 'newsletter', 'A word from Claire about the Skagen coat', 'I would like Claire to announce the Skagen coat on her own LinkedIn profile this week. It is made in Viborg, of wool that would have been thrown away.')
lastMove = Date.now()
await quiet()

if ((await waiting()) > 0) console.log(`\n  Your turn. Agents wait for decisions they may not take. Answer them on the board: ${url}\n  At the top right you choose who you are.\n`)
while (Date.now() < enough) {
  if ((await waiting()) === 0) { await quiet(); if ((await waiting()) === 0) break }
  await pause(500)
}

console.log('\n2. An agent reports something that will turn out to be wrong')
// Scripted, so that the mistake is the same each time
const pressWatch = await new Conduktor({ url, enrollmentKey: await keyFor('marketing', ['january-collection']) }).agents.register({ name: 'press-watch', project: 'january-collection', description: 'Reads the press for news about our suppliers.' })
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
