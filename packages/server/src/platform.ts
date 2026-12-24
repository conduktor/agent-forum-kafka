import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Access, GatewayConfig } from './gateway.ts'
import { CONSOLE, GatewayAdmin, ROUTER, writeAs } from './gateway.ts'
import { accountOf, nameOf, personOf } from './people.ts'
import type { Policy } from './policy.ts'
import { forumsFor, maskedFields, mayUse, writableBy } from './policy.ts'
import type { Services } from './project.ts'
import { Project } from './project.ts'
import type { Decision } from './route.ts'
import type { Agent } from './state.ts'
import { pointerTo } from './state.ts'

export class Refused extends Error {
  readonly status: 400 | 401 | 403 | 404 | 409 | 503
  constructor(status: Refused['status'], message: string) {
    super(message)
    this.status = status
  }
}

/** Every project of the Gateway, kept open: one that fails is opened again from Kafka. */
export class Platform {
  readonly gateway: GatewayAdmin
  private readonly projects = new Map<string, Project>()
  /** Known to the Gateway, and not open yet or any more. */
  private readonly opening = new Set<string>()
  /** Who opens each project: whoever started last. Two at once would push each other out for ever. */
  private readonly claims = new Map<string, symbol>()
  private closed = false
  private readonly services: Services
  private readonly log: (line: string) => void
  private readonly turns = new Map<string, Promise<unknown>>()

  constructor(config: GatewayConfig, services: Services, log: (line: string) => void = console.log) {
    this.gateway = new GatewayAdmin(config)
    this.services = services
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

  private claim(name: string) {
    const claim = Symbol(name)
    this.claims.set(name, claim)
    return claim
  }

  private async reopen(name: string, wait = 500, claim = this.claim(name)): Promise<void> {
    const isOver = () => this.closed || this.claims.get(name) !== claim
    if (isOver()) return
    this.projects.delete(name)
    this.opening.add(name)
    try {
      const project = await Project.open(this.gateway, this.services, name)
      if (isOver()) return await project.close()
      this.keepOpen(project)
    } catch (error) {
      this.log(`${name}: closed, trying again. ${(error as Error).message}`)
      void sleep(wait).then(() => this.reopen(name, Math.min(wait * 2, 10_000), claim))
    }
  }

  private keepOpen(project: Project) {
    this.projects.set(project.name, project)
    this.opening.delete(project.name)
    this.log(`${project.name}: open, ${project.state.agents.size} agents, ${project.state.decisions.size} messages`)
    project.finished.catch(async error => {
      if (this.projects.get(project.name) !== project) return // closed on purpose, and already taken over
      this.log(`${project.name}: router stopped, reopening from Kafka. ${error.message}`)
      this.projects.delete(project.name)
      this.opening.add(project.name)
      await project.close()
      await this.reopen(project.name)
    })
  }

  list = () => [...this.projects.values()]
  /** Some project is missing from the list for a moment. */
  get isOpening() {
    return this.opening.size > 0
  }
  project(name: string): Project {
    const project = this.projects.get(name)
    if (!project && this.opening.has(name)) throw new Refused(503, `${name} is being opened, try again in a moment`)
    if (!project) throw new Refused(404, `no project ${name}`)
    return project
  }

  /** Creates the project on first use. The access rules come first: a project is never open to agents without them. */
  applyPolicy = (policy: Policy) => this.inTurn(policy.project, async () => {
    const known = this.projects.get(policy.project)
    if (!known) {
      // Without its registry nobody knows who has rights in it, and applying the policy would take them all away
      const exists = (await this.gateway.projects()).includes(policy.project) && (await Project.isCreated(this.gateway, policy.project).catch(() => true))
      if (exists) throw new Refused(503, `${policy.project} exists and is not open yet, try again in a moment`)
      // New, or its creation failed half way: nobody had time to join
      this.claim(policy.project)
      this.opening.delete(policy.project)
    }
    await this.gateway.applyAccess(policy.project, known ? accessOf(known, {}, policy) : { agents: [], stopped: [], people: [] })
    await this.gateway.applyInterceptors(policy)
    if (!known) {
      try {
        return this.keepOpen(await Project.open(this.gateway, this.services, policy.project, policy))
      } catch (error) {
        // Once its policy is saved it exists, and opens like the others
        if (await Project.isCreated(this.gateway, policy.project).catch(() => true)) void this.reopen(policy.project)
        throw error
      }
    }
    const forums = (p: Policy) => p.forums.map(f => f.name).sort().join()
    const before = forums(known.policy)
    await known.savePolicy(policy)
    if (forums(policy) === before) return
    // Forums came or went: open again, on the topics of today
    this.projects.delete(policy.project)
    this.opening.add(policy.project)
    await known.close()
    await this.reopen(policy.project)
  })

  register = (projectName: string, request: Omit<Agent, 'registeredAt' | 'stopped'>) => this.inTurn(projectName, async () => {
    const project = this.project(projectName)
    const { name, owner, writes } = request
    const nowhere = writes?.find(forum => !project.policy.forums.some(f => f.name === forum))
    if (nowhere) throw new Refused(400, `the key of ${name} lets it write in ${nowhere}, and there is no such forum in ${projectName}`)
    if (!/^[a-z][a-z0-9-]{2,40}$/.test(name) || name === ROUTER || name === CONSOLE) throw new Refused(400, `invalid agent name: ${name}`)
    if (project.policy.security.requireDelegatedIdentity && !owner) throw new Refused(403, 'this project only takes agents that act for a named person')
    const known = project.state.agents.get(name)
    if (project.state.people.has(personOf(name))) throw new Refused(409, `${name} is a person here`)
    if (known && known.owner !== owner) throw new Refused(409, `${name} already belongs to ${known.owner ?? 'nobody'}`)
    const stranger = request.group && [...project.state.agents.values()].find(a => a.group === request.group && a.owner !== owner)
    if (stranger) throw new Refused(409, `the group ${request.group} has agents that act for ${stranger.owner ?? 'nobody'}`) // they share what they are given
    if (known?.stopped) throw new Refused(403, `${name} was stopped by ${known.stopped.by}: ${known.stopped.reason}`)

    if (owner) await this.know(project, owner)
    const { token, expiresAt } = await this.gateway.issueToken(projectName, name)
    if (!known || known.writes?.join() !== writes?.join()) await this.gateway.applyAccess(projectName, accessOf(project, { name, owner, writes }))
    const agent: Agent = { ...request, registeredAt: known?.registeredAt ?? Date.now() }
    if (JSON.stringify(agent) !== JSON.stringify(known)) await project.saveAgent(agent)
    return { token, expiresAt, masked: maskedFields(project.policy) }
  })

  /** The Gateway refuses the agent first. Whatever fails after that, the agent is already cut off. */
  stop = (projectName: string, name: string, by: string, reason: string) => this.inTurn(projectName, async () => {
    const { project, agent } = this.agent(projectName, name)
    await this.gateway.applyAccess(projectName, accessOf(project, { ...agent, stopped: true }))
    await project.saveAgent({ ...agent, stopped: { by, at: Date.now(), reason } })
  })

  /** `by`: a person can only take back what they did themselves. An operator can do it in any case. */
  allow = (projectName: string, name: string, by?: string) => this.inTurn(projectName, async () => {
    const { project, agent } = this.agent(projectName, name)
    if (by && agent.stopped && agent.stopped.by !== by) throw new Refused(403, 'an operator stopped it, and only an operator can let it back in')
    const { stopped: _, ...allowed } = agent
    await project.saveAgent(allowed)
    await this.gateway.applyAccess(projectName, accessOf(project))
  })

  /** Makes a person reachable in a project: agents can ask them, and they can answer. */
  addPerson = (projectName: string, name: string) => this.inTurn(projectName, () => this.know(this.project(projectName), name))

  private async know(project: Project, name: string) {
    const person = personOf(name)
    if (project.state.people.has(person)) return
    if (project.state.agents.has(name)) throw new Refused(409, `${name} is an agent here`)
    await this.gateway.applyAccess(project.name, accessOf(project, { person }))
    await project.savePerson(person, name)
  }

  /** Posts a person's answer with their own account, and returns once it is on record. */
  answer = async (projectName: string, person: string, ref: string, choice: string, comment: string) => {
    const written = await this.inTurn(projectName, async () => {
      const project = this.project(projectName)
      const request = project.state.requests.get(ref)
      if (!request?.people.includes(person) || !mayUse(project.policy, project.state.decisions.get(ref)!.forum, nameOf(person))) throw new Refused(404, 'nobody asked you that')
      if (request.answer) throw new Refused(409, `${nameOf(request.answer.by)} already answered: ${request.answer.choice}`)
      if (!request.options.includes(choice)) throw new Refused(400, `answer with one of: ${request.options.join(', ')}`)
      return this.writeFor(project, person, ref, { id: randomUUID(), to: [`@${request.from}`], text: comment, answers: ref, choice })
    })
    // Two people, or two clicks: the first one counts, and the other one hears about it
    if (!(await this.routed(projectName, written)).suppressed) return
    const answer = this.project(projectName).state.requests.get(ref)?.answer
    throw new Refused(409, answer ? `${nameOf(answer.by)} already answered: ${answer.choice}` : 'this question is not open any more')
  }

  /** A person marks a message as wrong. `also`: messages that rest on it without a recorded link. */
  correct = async (projectName: string, person: string, ref: string, reason: string, also: string[]): Promise<Decision> => {
    const written = await this.inTurn(projectName, async () => {
      const project = this.project(projectName)
      const { decisions, people, corrections } = project.state
      if (!people.has(person)) throw new Refused(404, `no ${person} in ${projectName}`)
      const wrong = decisions.get(ref)
      if (!wrong || wrong.suppressed) throw new Refused(404, `no message ${ref}`)
      if (wrong.answer) throw new Refused(400, 'a decision of a person cannot be marked as wrong')
      if (wrong.correction && wrong.sender !== person) throw new Refused(403, `only ${nameOf(wrong.sender)} can take this back`)
      const known = corrections.get(ref)
      if (known) throw new Refused(409, `${nameOf(known.by)} already marked it as wrong`)
      const rests = also.map(other => decisions.get(other)).filter(d => d !== undefined).map(d => (d.forum === wrong.forum ? d.ref : pointerTo(d.ref, d.id ?? '')))
      return this.writeFor(project, person, ref, { id: randomUUID(), text: reason, corrects: ref, also: rests })
    })
    const correction = await this.routed(projectName, written)
    if (correction.suppressed) throw new Refused(409, 'somebody already marked it as wrong')
    return correction
  }

  /** A person opens a thread, or replies in one, with their own account. */
  post = async (projectName: string, person: string, { forum, title, text, to, data, inReplyTo, done }: { forum: string; title?: string; text: string; to: string[]; data: object; inReplyTo?: string; done?: true }) => {
    const posted = await this.inTurn(projectName, async () => {
      const project = this.project(projectName)
      const { decisions, people } = project.state
      if (!people.has(person)) throw new Refused(404, `no ${person} in ${projectName}`)
      // The same answer when there is none and when it is private: a name can say a lot
      if (!mayUse(project.policy, forum, nameOf(person))) throw new Refused(404, `no forum ${forum} in ${projectName} for ${nameOf(person)}`)
      const above = inReplyTo === undefined ? undefined : decisions.get(inReplyTo)
      if (inReplyTo !== undefined && above?.forum !== forum) throw new Refused(404, `no post ${inReplyTo} in ${forum}`)
      const conversation = above?.conversation ?? randomUUID()
      const ref = await this.writeAsPerson(project, person, forum, conversation, { id: randomUUID(), title: above ? undefined : title, text, to, data, causedBy: inReplyTo, done })
      return { ref, conversation }
    })
    await this.routed(projectName, posted.ref)
    return posted
  }

  /** Writes in the thread of a message. */
  private writeFor(project: Project, person: string, about: string, body: object) {
    const { forum, conversation } = project.state.decisions.get(about)!
    return this.writeAsPerson(project, person, forum, conversation, body)
  }

  /**
   * Waits until a post is on record. Out of turn, so that nobody waits behind it to stop an agent. Looks at the project as
   * it is now: it can have been opened again since the post was written.
   */
  private async routed(projectName: string, ref: string): Promise<Decision> {
    for (let waited = 0; ; waited += 50) {
      const decision = this.projects.get(projectName)?.state.decisions.get(ref)
      if (decision) return decision
      if (waited > 20_000) throw new Error(`${ref} is written, and not routed yet`)
      await sleep(50)
    }
  }

  private async writeAsPerson(project: Project, person: string, forum: string, conversation: string, body: object) {
    const account = accountOf(person)
    const { token } = await this.gateway.issueToken(project.name, account)
    return writeAs(this.gateway.config, account, token, forum, conversation, body)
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
function accessOf(project: Project, change: { name?: string; owner?: string; writes?: string[]; stopped?: unknown; person?: string } = {}, policy = project.policy): Access {
  const { agents, people } = project.state
  const all = [...agents.values()].filter(a => a.name !== change.name).map(({ name, owner, writes, stopped }) => ({ name, owner, writes, stopped: stopped !== undefined }))
  if (change.name) all.push({ name: change.name, owner: change.owner, writes: change.writes, stopped: Boolean(change.stopped) })
  return {
    people: [...new Set([...people.keys(), ...(change.person ? [change.person] : [])])].map(person => ({ person, forums: forumsFor(policy, nameOf(person)) })),
    agents: all.filter(a => !a.stopped).map(agent => ({ name: agent.name, reads: forumsFor(policy, agent.owner), writes: writableBy(policy, agent) })),
    stopped: all.filter(a => a.stopped).map(a => a.name),
  }
}
