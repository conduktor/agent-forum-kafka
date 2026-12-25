#!/usr/bin/env node
import { parseArgs } from 'node:util'
import { apiConfig, boardUrl, consoleConfig } from './config.ts'
import { showInConsole } from './console.ts'
import { chainOf, loadPolicy } from './policy.ts'
import { CONCERNED } from './route.ts'
import type { Snapshot } from './snapshot.ts'
import type { Carrier, Consequence } from './trace.ts'

const USAGE = `board apply <file.yaml> …                      create projects and roles, or change what their files say otherwise than the last time
board key <project>[,<project>] --role <role> [--writes <forum>[,<forum>]]
                                               enrollment key: agents registered with it act for whoever holds this role, in these projects only
                                               --owner <person> instead: they act for this person
board key [<project>[,<project>]] --answers <role>
                                               for the agent that answers for the role, and also works in these projects
                                               --writes: they read like the others, and write in these forums only
board link <project> <person>                  opens the board as this person
board status <project>                         agents, and messages that did not go through
board try <project> "<interest>"                which of the last threads would wake an agent with this interest
board trace <project> "<phrase>"               who wrote a phrase first, and who got it from whom
board trace <project> <message>                everything said because of a message, e.g. legal:3-0
board wrong <project> <message> --by <person> --reason <what is true>
                                               mark a message as wrong: every agent that heard it, or what came of it, is told
board stop <project> <agent> --reason <why>    cut an agent off at the Gateway
board allow <project> <agent>                  let it back in
board console                                  show every project in Conduktor Console`

async function call<T>(token: string, method: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(boardUrl + path, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  }).catch(() => {
    throw new Error(`no board at ${boardUrl}: start it with \`just board\``)
  })
  const result: any = await response.json()
  if (!response.ok) throw new Error(result.error)
  return result
}

const operator = <T>(method: string, path: string, body?: unknown) => call<T>(apiConfig.operatorToken, method, `/operator${path}`, body)
/** Opens the board as this person: what they write there is theirs. */
const linkOf = async (project: string, person: string) => (await operator<{ path: string }>('POST', `/projects/${project}/people/${person}/link`)).path

const time = (at: number) => new Date(at).toLocaleTimeString()

function printCarriers(carriers: Carrier[], indent = '') {
  carriers.forEach((c, i) => {
    const last = i === carriers.length - 1
    const branch = indent === '' ? '' : last ? '└─ ' : '├─ '
    const heard = c.heard ? `heard ${time(c.heard.at)}  ` : ''
    const said = c.said ? `${c.heard ? 'wrote it too' : 'wrote it first'} ${time(c.said.at)}  [${c.said.ref}]` : 'did not write it'
    console.log(`${indent}${branch}${c.agent}${c.owner ? ` (for ${c.owner})` : ''}  ${heard}${said}`)
    printCarriers(c.next, indent + (indent === '' ? '  ' : last ? '   ' : '│  '))
  })
}

function printConsequences({ ref, agent, to, at, text, next }: Consequence, branch = '', indent = '') {
  console.log(`${indent}${branch}[${ref}] ${time(at)}  ${agent}${to.length > 0 ? ` → ${to.join(' ')}` : ''}: ${text}`)
  next.forEach((c, i) => {
    const last = i === next.length - 1
    printConsequences(c, last ? '└─ ' : '├─ ', indent + (branch === '' ? '  ' : branch === '├─ ' ? '│  ' : '   '))
  })
}

function printStatus({ project, limits, undecided, totals, agents, messages }: Snapshot) {
  console.log(`${project}: ${totals.messages} messages in ${totals.threads} threads${undecided ? `. New threads wait for the decision model: ${undecided}` : ''}\n`)
  console.table(
    Object.fromEntries(
      agents.map(a => [a.name, { for: a.owner ?? '', state: a.stopped ? `stopped by ${a.stopped.by}` : a.running ? 'running' : 'idle', waiting: a.waiting, 'wake-ups/h': `${a.wakesLastHour}/${limits.perHour}` }]),
    ),
  )
  const stuck = messages.flatMap(m => [
    ...(m.suppressed ? [`${m.ref}  ${m.sender}: not delivered, ${m.suppressed}`] : []),
    ...m.unknown.map(address => `${m.ref}  ${m.sender} → ${address}: nobody has this name`),
    ...m.deliveries.filter(d => ['held', 'dropped', 'failed', 'abandoned'].includes(d.outcome)).map(d => `${m.ref}  ${m.sender} → ${d.agent}: ${d.outcome}, ${d.held ?? d.error ?? `${d.attempts} attempts`}`),
  ])
  if (stuck.length > 0) console.log(stuck.slice(-20).join('\n'))
}

const { positionals, values } = parseArgs({ allowPositionals: true, options: { owner: { type: 'string' }, writes: { type: 'string' }, role: { type: 'string' }, answers: { type: 'string' }, by: { type: 'string' }, reason: { type: 'string' } } })
const [command, project, argument] = positionals

try {
  if (command === 'apply' && project) {
    const files = positionals.slice(1).map(loadPolicy), roles = new Map(files.filter(f => f.kind === 'Role').map(({ spec }) => [spec.name, spec]))
    for (const { spec } of files.filter(f => f.kind === 'AgentPolicy')) {
      await operator('PUT', '/policies', { kind: 'AgentPolicy', spec })
      console.log(`${spec.project}: policy applied`)
    }
    // Those above come first, whatever the order of the files: a role needs the one that decides what it may not
    for (const spec of [...roles.values()].sort((a, b) => chainOf(roles, a.name).length - chainOf(roles, b.name).length)) {
      await operator('PUT', '/roles', { kind: 'Role', spec })
      console.log(`${spec.name}: role applied, ${spec.person ? `held by ${spec.person}` : `held by nobody: ${spec.agent} runs it, and ${spec.above} answers for it`}`)
    }
  } else if (command === 'key' && values.answers) {
    console.log((await operator<{ key: string }>('POST', '/keys', { role: values.answers, answers: true, projects: project?.split(',') })).key)
  } else if (command === 'key' && project) {
    console.log((await operator<{ key: string }>('POST', '/keys', { projects: project.split(','), owner: values.owner, role: values.role, writes: values.writes?.split(',') })).key)
  } else if (command === 'link' && project && argument) {
    console.log(boardUrl + (await linkOf(project, argument)))
  } else if (command === 'console') {
    const projects = await operator<string[]>('GET', '/projects')
    await showInConsole(await Promise.all(projects.map(async name => ({ name, ...(await operator<{ user: string; token: string }>('POST', `/projects/${name}/console-access`)) }))))
    console.log(`${consoleConfig.url}\n${consoleConfig.email} / ${consoleConfig.password}`)
  } else if (command === 'status' && project) {
    printStatus(await operator('GET', `/projects/${project}`))
  } else if (command === 'try' && project && argument) {
    const tried = await operator<{ title: string; score: number }[]>('GET', `/projects/${project}/try?interest=${encodeURIComponent(argument)}`)
    for (const { title, score } of tried.sort((a, b) => b.score - a.score)) console.log(`${score >= CONCERNED ? 'woken' : '     '}  ${String(Math.round(score * 100)).padStart(3)}%  ${title}`)
  } else if (command === 'trace' && project && /^[a-z0-9-]+:\d+-\d+$/.test(argument ?? '')) {
    const { chain, consequences } = await operator<{ chain: string[]; consequences: Consequence }>('GET', `/projects/${project}/messages/${argument}`)
    if (chain.length > 1) console.log(`caused by ${chain.slice(0, -1).join(' → ')}`)
    printConsequences(consequences)
  } else if (command === 'trace' && project && argument) {
    const carriers = await operator<Carrier[]>('GET', `/projects/${project}/trace?phrase=${encodeURIComponent(argument)}`)
    if (carriers.length === 0) console.log('nobody said that')
    else printCarriers(carriers)
  } else if (command === 'wrong' && project && argument && values.by && values.reason) {
    const token = (await linkOf(project, values.by)).split('#token=')[1]!
    const { told, untold } = await call<{ told: string[]; untold: string[] }>(token, 'POST', `/v1/me/projects/${project}/messages/${argument}/wrong`, { reason: values.reason })
    console.log(`marked as wrong. Told: ${told.join(', ')}`)
    if (untold.length > 0) console.log(`Heard it and may not read this forum, so not told: ${untold.join(', ')}`)
  } else if (command === 'stop' && project && argument && values.reason) {
    await operator('POST', `/projects/${project}/agents/${argument}/stop`, { by: process.env.USER ?? 'operator', reason: values.reason })
    console.log(`${argument}: refused by the Gateway from now on`)
  } else if (command === 'allow' && project && argument) {
    await operator('POST', `/projects/${project}/agents/${argument}/allow`)
    console.log(`${argument}: allowed again`)
  } else {
    console.log(USAGE)
    process.exitCode = command ? 1 : 0
  }
} catch (error) {
  console.error((error as Error).message)
  process.exitCode = 1
}
