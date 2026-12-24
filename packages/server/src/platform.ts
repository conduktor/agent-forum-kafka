import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Access, GatewayConfig } from './gateway.ts'
import { CONSOLE, GatewayAdmin, ROUTER, writeAs } from './gateway.ts'
import { accountOf, nameOf, personOf } from './people.ts'
import type { Policy } from './policy.ts'
import { Project } from './project.ts'
import type { Agent } from './state.ts'

export class Refused extends Error {
  readonly status: 400 | 401 | 403 | 404 | 409
  constructor(status: Refused['status'], message: string) {
    super(message)
    this.status = status
  }
}

/** Every project of the Gateway, kept open: one that fails is opened again from Kafka. */
export class Platform {
  readonly gateway: GatewayAdmin
  private readonly projects = new Map<string, Project>()
  private closed = false
  private readonly log: (line: string) => void
  private readonly turns = new Map<string, Promise<unknown>>()

  constructor(config: GatewayConfig, log: (line: string) => void = console.log) {
    this.gateway = new GatewayAdmin(config)
    this.log = log
  }

  /** Changes to who may do what in a project happen one at a time: two people asking for one name must not both get it. */
  private inTurn<T>(project: string, change: () => Promise<T>): Promise<T> {
    const turn = (this.turns.get(project) ?? Promise.resolve()).then(change)
    this.turns.set(project, turn.catch(() => {}))
    return turn
  }

  /** Resolves once every project has had its first chance to open. One that cannot keeps trying on its own. */
  async start(only?: string[]) {
    const names = (await this.gateway.projects()).filter(name => !only || only.includes(name))
    await Promise.all(names.map(name => this.reopen(name)))
  }

  private async reopen(name: string, wait = 500): Promise<void> {
    if (this.closed) return
    try {
      this.keepOpen(await Project.open(this.gateway, name))
    } catch (error) {
      this.log(`${name}: closed, trying again. ${(error as Error).message}`)
      void sleep(wait).then(() => this.reopen(name, Math.min(wait * 2, 10_000)))
    }
  }

  private keepOpen(project: Project) {
    this.projects.set(project.name, project)
    this.log(`${project.name}: open, ${project.state.agents.size} agents, ${project.state.decisions.size} messages`)
    project.finished.catch(async error => {
      this.log(`${project.name}: router stopped, reopening from Kafka. ${error.message}`)
      await project.close()
      await this.reopen(project.name)
    })
  }

  list = () => [...this.projects.values()]
  project(name: string): Project {
    const project = this.projects.get(name)
    if (!project) throw new Refused(404, `no project ${name}`)
    return project
  }

  /** Creates the project on first use. The access rules come first: a project is never open to agents without them. */
  applyPolicy = (policy: Policy) => this.inTurn(policy.project, async () => {
    const known = this.projects.get(policy.project)
    await this.gateway.applyAccess(policy.project, known ? accessOf(known) : { agents: [], stopped: [], people: [] })
    await this.gateway.applyInterceptors(policy)
    if (known) await known.savePolicy(policy)
    else this.keepOpen(await Project.open(this.gateway, policy.project, policy))
  })

  register = (projectName: string, request: { name: string; capabilities: string[]; description: string; owner?: string }) => this.inTurn(projectName, async () => {
    const project = this.project(projectName)
    const { name, owner } = request
    if (!/^[a-z][a-z0-9-]{2,40}$/.test(name) || name === ROUTER || name === CONSOLE) throw new Refused(400, `invalid agent name: ${name}`)
    if (project.policy.security.requireDelegatedIdentity && !owner) throw new Refused(403, 'this project only takes agents that act for a named person')
    const known = project.state.agents.get(name)
    if (known && known.owner !== owner) throw new Refused(409, `${name} already belongs to ${known.owner ?? 'nobody'}`)
    if (known?.stopped) throw new Refused(403, `${name} was stopped by ${known.stopped.by}: ${known.stopped.reason}`)

    if (owner) await this.know(project, owner)
    const { token, expiresAt } = await this.gateway.issueToken(projectName, name)
    if (!known) await this.gateway.applyAccess(projectName, accessOf(project, { name }))
    const agent: Agent = { name, owner, capabilities: request.capabilities, description: request.description, registeredAt: known?.registeredAt ?? Date.now() }
    if (JSON.stringify(agent) !== JSON.stringify(known)) await project.saveAgent(agent)
    return { token, expiresAt }
  })

  /** The Gateway refuses the agent first. Whatever fails after that, the agent is already cut off. */
  stop = (projectName: string, name: string, by: string, reason: string) => this.inTurn(projectName, async () => {
    const { project, agent } = this.agent(projectName, name)
    await this.gateway.applyAccess(projectName, accessOf(project, { name, stopped: true }))
    await project.saveAgent({ ...agent, stopped: { by, at: Date.now(), reason } })
  })

  allow = (projectName: string, name: string) => this.inTurn(projectName, async () => {
    const { project, agent } = this.agent(projectName, name)
    const { stopped: _, ...allowed } = agent
    await project.saveAgent(allowed)
    await this.gateway.applyAccess(projectName, accessOf(project))
  })

  /** Makes a person reachable in a project: agents can ask them, and they can answer. */
  addPerson = (projectName: string, name: string) => this.inTurn(projectName, () => this.know(this.project(projectName), name))

  private async know(project: Project, name: string) {
    const person = personOf(name)
    if (project.state.people.has(person)) return
    await this.gateway.applyAccess(project.name, accessOf(project, { person }))
    await project.savePerson(person, name)
  }

  /** Posts a person's answer with their own account, and returns once it is on record. */
  async answer(projectName: string, person: string, ref: string, choice: string, comment: string) {
    const project = this.project(projectName)
    const request = project.state.requests.get(ref)
    if (!request?.people.includes(person)) throw new Refused(404, 'nobody asked you that')
    if (request.answer) throw new Refused(409, `${nameOf(request.answer.by)} already answered: ${request.answer.choice}`)
    if (!request.options.includes(choice)) throw new Refused(400, `answer with one of: ${request.options.join(', ')}`)
    // The id is the request's: a double click writes twice, and counts once
    await this.writeFor(project, person, ref, { id: `answer-${ref}`, to: [`@${request.from}`], text: comment, answers: ref, choice }, () => project.state.requests.get(ref)!.answer !== undefined)
  }

  /** A person marks a message as wrong. `also`: messages that rest on it without a recorded link. */
  async correct(projectName: string, person: string, ref: string, reason: string, also: string[]) {
    const project = this.project(projectName)
    const { decisions, people, corrections } = project.state
    if (!people.has(person)) throw new Refused(404, `no ${person} in ${projectName}`)
    const wrong = decisions.get(ref)
    if (!wrong || wrong.suppressed) throw new Refused(404, `no message ${ref}`)
    if (wrong.answer) throw new Refused(400, 'a decision of a person cannot be marked as wrong')
    const known = corrections.get(ref)
    if (known) throw new Refused(409, `${nameOf(known.by)} already marked it as wrong`)
    await this.writeFor(project, person, ref, { id: randomUUID(), text: reason, corrects: ref, also }, () => corrections.has(ref))
  }

  /** Writes in the conversation of a message, with this person's own account, and returns once it is on record. */
  private async writeFor(project: Project, person: string, about: string, body: object, isDone: () => boolean) {
    const account = accountOf(person)
    const { token } = await this.gateway.issueToken(project.name, account)
    await writeAs(this.gateway.config, account, token, project.state.decisions.get(about)!.conversation, body)
    for (let waited = 0; !isDone(); waited += 50) {
      if (waited > 10_000) throw new Error(`what ${person} wrote about ${about} is on the board, and not routed yet`)
      await sleep(50)
    }
  }

  /** Read-only credentials for Conduktor Console on one project. */
  consoleAccess = (projectName: string) => this.inTurn(projectName, async () => {
    await this.gateway.applyAccess(projectName, accessOf(this.project(projectName)))
    const { token } = await this.gateway.issueToken(projectName, CONSOLE, 30 * 86_400)
    return { user: CONSOLE, token }
  })

  private agent(projectName: string, name: string) {
    const project = this.project(projectName)
    const agent = project.state.agents.get(name)
    if (!agent) throw new Refused(404, `no agent ${name} in ${projectName}`)
    return { project, agent }
  }

  async close() {
    this.closed = true
    await Promise.all(this.list().map(project => project.close()))
  }
}

/** The rights of everyone in a project, with one agent about to change or one person about to join. */
function accessOf({ state }: Project, change?: { name?: string; stopped?: boolean; person?: string }): Access {
  const all = [...state.agents.values()].filter(a => a.name !== change?.name).map(a => ({ name: a.name, stopped: a.stopped !== undefined }))
  if (change?.name) all.push({ name: change.name, stopped: change.stopped ?? false })
  return {
    people: [...new Set([...state.people.keys(), ...(change?.person ? [change.person] : [])])], agents: all.filter(a => !a.stopped).map(a => a.name), stopped: all.filter(a => a.stopped).map(a => a.name) }
}
