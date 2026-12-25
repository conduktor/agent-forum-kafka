import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Access, GatewayConfig } from './gateway.ts'
import { CONSOLE, GatewayAdmin, ROUTER, writeAs } from './gateway.ts'
import { accountOf, isPerson, nameOf, personOf } from './people.ts'
import { differences, RoleOffice } from './office.ts'
import type { Limit, Matter, Policy, Role, Roles } from './policy.ts'
import { accountableOf, chainOf, maskedFields, matterOf, mayUse, readableBy, RoleSchema, servesIn, titleOf, withRoles, writableBy } from './policy.ts'
import type { Services } from './project.ts'
import { forumsOf, Project } from './project.ts'
import type { What } from './register.ts'
import { isPending, isTaken, startOf } from './register.ts'
import type { Decision } from './route.ts'
import { isVerdict } from './route.ts'
import type { Agent, Person } from './state.ts'
import { memberOf, pointerTo } from './state.ts'

/** The turn of whoever changes roles. No project has a space in its name. */
const ROLES = 'the roles'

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
  readonly office: RoleOffice
  private readonly projects = new Map<string, Project>()
  /** Known to the Gateway, and not open yet or any more. */
  private readonly opening = new Set<string>()
  /** Who opens each project: whoever started last. Two at once would push each other out for ever. */
  private readonly claims = new Map<string, symbol>()
  private closed = false
  private readonly services: Services
  private readonly log: (line: string) => void
  private readonly turns = new Map<string, Promise<unknown>>()
  /** The name of the agent of a role that is being saved: nobody else takes it meanwhile. */
  private readonly reserved = new Set<string>()

  /** `roles`: the virtual cluster that keeps the roles and their register. Servers of different companies on one Gateway need one each. */
  constructor(config: GatewayConfig, services: Omit<Services, 'office'>, log: (line: string) => void = console.log, roles = 'roles') {
    this.gateway = new GatewayAdmin(config)
    this.office = new RoleOffice(this.gateway, roles)
    this.services = { ...services, office: this.office }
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
    await this.office.open() // a project cannot be opened without them: it would forget what is asked there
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
      await this.office.ready()
      const project = await Project.open(this.gateway, this.services, name)
      if (isOver()) return await project.close()
      await this.letIn(project, isOver)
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

  /** Roles can change while a project is being opened, and nobody finds it in the list then: it catches up once it is in there. */
  private async letIn(project: Project, isOver = () => false) {
    const { version } = this.office
    await this.seat(project)
    if (isOver()) return project.close()
    this.keepOpen(project)
    // In its turn, like every other change to who may do what in it. Not waited for: this can be a turn already
    if (version !== this.office.version || forumsOf(project.policy) !== project.openedWith) void this.inTurn(project.name, () => this.catchUp(project)).catch(error => this.log(`${project.name}: ${(error as Error).message}`))
  }

  /** On the roles of today, when it is still the one that is open. */
  private async catchUp(project: Project) {
    if (this.projects.get(project.name) !== project) return
    await this.seat(project)
    if (forumsOf(project.policy) !== project.openedWith) await this.openAgain(project)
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
    if (policy.project === this.office.cluster) throw new Refused(400, `${policy.project} is where the roles are kept: give the project another name`)
    const known = this.projects.get(policy.project)
    if (!known) {
      // Without its registry nobody knows who has rights in it, and applying the policy would take them all away
      const exists = (await this.gateway.projects()).includes(policy.project) && (await Project.isCreated(this.gateway, policy.project).catch(() => true))
      if (exists) throw new Refused(503, `${policy.project} exists and is not open yet, try again in a moment`)
      // New, or its creation failed half way: nobody had time to join
      this.claim(policy.project)
      this.opening.delete(policy.project)
    }
    await this.gateway.applyAccess(policy.project, known ? accessOf(known, {}, withRoles(policy, this.office.roles)) : { agents: [], stopped: [], people: [] })
    await this.gateway.applyInterceptors(policy)
    if (!known) {
      try {
        return await this.letIn(await Project.open(this.gateway, this.services, policy.project, policy))
      } catch (error) {
        // Once its policy is saved it exists, and opens like the others
        if (await Project.isCreated(this.gateway, policy.project).catch(() => true)) void this.reopen(policy.project)
        throw error
      }
    }
    await known.savePolicy(policy)
    if (forumsOf(known.policy) !== known.openedWith) await this.openAgain(known)
  })

  /** Forums came or went: on the topics of today. */
  private async openAgain(project: Project) {
    this.projects.delete(project.name)
    this.opening.add(project.name)
    await project.close()
    await this.reopen(project.name)
  }

  /** The system that hands something over shows the ticket of who got it, as it was given: signed, and good for once. */
  use = async (projectName: string, gift: string) => {
    const used = await this.project(projectName).use(gift)
    if (!used) throw new Refused(409, 'this was used already, given back, or taken back')
    return used
  }

  /**
   * Creates a role, or changes what its file says otherwise than the last time. The rest stands: people move limits on the
   * board meanwhile, and to apply a file again does not undo that.
   */
  applyRole = (role: Role) => this.inTurn(ROLES, async () => {
    const known = this.office.roles.get(role.name), changed = differences(this.office.filed(role.name), role)
    if (!known) return this.changeTo(role, 'operator', role)
    if (changed.length === 0) return
    const next: Record<string, unknown> = { ...known }, decides: Record<string, object> = Object.fromEntries(Object.entries(known.decides).filter(([matter]) => role.decides[matter]))
    for (const { field, to } of changed) {
      const [matter, key] = field.split('.') as [string, string | undefined]
      if (!key) next[field] = to
      else if (role.decides[matter]) decides[matter] = { ...decides[matter], [key]: to }
    }
    await this.changeTo({ ...next, decides } as Role, 'operator', role)
  })

  /**
   * What a person changes on the board. Whoever holds the role says how far its agent goes, and never further than they may
   * go themselves. How far they go, and who holds the role, is for those above.
   */
  changeRole = (name: string, person: string, { matter, agent, person: limit, rules, holder }: { matter?: string; agent?: Limit; person?: Limit; rules?: string; holder?: string | null }) => this.inTurn(ROLES, async () => {
    const role = this.role(name), { roles } = this.office, by = nameOf(person), held = chainOf(roles, name).filter(r => r.person === by)
    const isAbove = held.some(r => r.name !== name)
    if (held.length === 0) throw new Refused(403, `${titleOf(role)} is not yours to change`)
    if ((holder !== undefined || limit !== undefined) && !isAbove) throw new Refused(403, `who holds ${titleOf(role)}, and how far they go, is decided above it`)
    if (matter !== undefined && !Object.hasOwn(role.decides, matter)) throw new Refused(404, `${titleOf(role)} has no rule for ${matter}`)
    // Nobody lets somebody else go further than they may themselves, or they could go around their own limit that way
    const mine = (m: string) => held.map(r => matterOf(r, m)).reduce((a, b) => (goesFurther(b, 'person', a, 'person') ? b : a))
    const next: Role = { ...role, ...(rules === undefined ? {} : { rules }), ...(holder === undefined ? {} : { person: holder ?? undefined }) }
    if (matter !== undefined) {
      const before = role.decides[matter]!, isMore = (whose: 'agent' | 'person') => inFigures(changed[whose]) > inFigures(before[whose])
      const changed = { ...before, ...(agent === undefined ? {} : { agent }), ...(limit === undefined ? {} : { person: limit }) }
      if ((isMore('agent') && goesFurther(changed, 'agent', mine(matter), 'person')) || (isMore('person') && goesFurther(changed, 'person', mine(matter), 'person'))) throw new Refused(403, 'nobody can let others go further than they may themselves')
      next.decides = { ...role.decides, [matter]: changed }
    }
    // The same for whoever gets the role: what its file says of them was for the one who wrote it to give
    if (holder) next.decides = Object.fromEntries(Object.entries(next.decides).map(([m, rule]) => { const most = mine(m).person; return [m, inFigures(rule.person) > inFigures(most) ? { ...rule, person: most } : rule] }))
    await this.changeTo(next, person)
  })

  private async changeTo(role: Role, by: string, filed?: Role) {
    this.reserved.add(role.agent)
    try {
      await this.change(role, by, filed)
    } finally {
      this.reserved.delete(role.agent)
    }
  }

  private async change(role: Role, by: string, filed?: Role) {
    const parsed = RoleSchema.shape.spec.safeParse(role)
    if (!parsed.success) throw new Refused(400, parsed.error.issues.map(i => i.message).join('. '))
    const { name, agent, above, person } = role, { roles, register } = this.office, known = roles.get(name), next: Roles = new Map([...roles, [name, role]])
    if (above && !roles.has(above)) throw new Refused(400, `there is no role ${above} above it yet: apply that one first`)
    if (chainOf(next, name).at(-1)!.above) throw new Refused(400, `${name} cannot be above itself, not even through others`)
    // What it asked, its account and what it gave are in the name of the agent
    if (known && known.agent !== agent) throw new Refused(409, `${known.agent} answers for ${name}, and that does not change: make another role`)
    const other = [...roles.values()].find(r => r.name !== name && r.agent === agent)
    if (other) throw new Refused(409, `${agent} already answers for ${other.name}`)
    const open = this.list(), serves = (all: Roles, project: Project) => all.has(name) && servesIn(all, all.get(name)!, project.name)
    for (const project of open.filter(p => serves(next, p))) {
      const stranger = project.state.agents.get(agent)
      if (stranger && stranger.role !== name) throw new Refused(409, `${agent} is an agent of ${project.name}, and does not act for ${name}`)
      if (person && project.state.agents.has(person)) throw new Refused(409, `${person} is an agent in ${project.name}`)
    }
    const left = open.find(p => serves(roles, p) && !serves(next, p) && register.entries(name).some(e => e.project === p.name && (isPending(e) || isTaken(e))))
    if (left) throw new Refused(409, `${left.name} still has something from ${name}: it has to come back first`)
    for (const [matter, rule] of Object.entries(known?.decides ?? {})) {
      const now = role.decides[matter], kind = (m?: Matter) => m && `${m.unit}/${m.choice}/${Array.isArray(m.holds)}`
      const waits = register.entries(name).filter(e => e.matter === matter && (isPending(e) || (e.status === 'held' && !e.used && rule.holds !== undefined && e.since >= startOf(rule.per, Date.now()))))
      if (kind(now) !== kind(rule) && waits.length > 0) throw new Refused(409, `${matter} of ${name} is not the same kind of thing any more, and ${waits.length} of them wait or were given: settle those first, or give it another name`)
    }
    await this.office.save(role, by, filed)
    // Those that are open by now. One that is being opened catches up by itself
    await Promise.all(this.list().map(project => this.inTurn(project.name, () => this.catchUp(project))))
  }

  /** What the key of its agent is good for. */
  role(name: string): Role {
    const role = this.office.roles.get(name)
    if (!role) throw new Refused(404, `no role ${name}`)
    return role
  }

  /**
   * Brings a project in line with who holds which role by now. Their agents go on, and act for whoever answers for the role. A
   * person who holds a role is a member where its agents work, and elsewhere only sees what is asked of it. Both end with the role.
   */
  private async seat(project: Project) {
    const { roles } = this.office, { agents, people } = project.state, serving = [...roles.values()].filter(r => servesIn(roles, r, project.name))
    for (const agent of [...agents.values()]) {
      const owner = agent.role && accountableOf(roles, agent.role)
      if (owner && owner !== agent.owner) await project.saveAgent({ ...agent, owner })
    }
    const members = new Map<string, boolean>()
    for (const { name, person } of serving) if (person) members.set(person, Boolean(members.get(person)) || [...agents.values()].some(a => a.role === name && !a.guest))
    const save = (name: string, isMember: boolean) => project.savePerson(personOf(name), { name, guest: isMember ? undefined : true, through: 'role' })
    for (const [name, isMember] of members) {
      const known = people.get(personOf(name))
      if (!known || (isMember ? known.guest : !known.guest && known.through === 'role')) await save(name, isMember)
    }
    for (const { name, guest, through } of [...people.values()]) if (through === 'role' && !guest && !members.has(name)) await save(name, false)
    await this.gateway.applyAccess(project.name, accessOf(project))
  }

  register = (projectName: string, request: Omit<Agent, 'registeredAt' | 'stopped'>) => this.inTurn(projectName, async () => {
    const project = this.project(projectName)
    const { name, role, writes, guest } = request, { roles } = this.office
    const answers = [...roles.values()].find(r => r.agent === name)
    if (this.reserved.has(name)) throw new Refused(503, `${name} is about to answer for a role, try again in a moment`)
    if (answers && answers.name !== role) throw new Refused(409, `${name} answers for ${titleOf(answers)}, and takes the key of that role`)
    const owner = role ? accountableOf(roles, role) : request.owner
    const nowhere = writes?.find(forum => !project.policy.forums.some(f => f.name === forum))
    if (nowhere) throw new Refused(400, `the key of ${name} lets it write in ${nowhere}, and there is no such forum in ${projectName}`)
    if (!/^[a-z][a-z0-9-]{2,40}$/.test(name) || name === ROUTER || name === CONSOLE) throw new Refused(400, `invalid agent name: ${name}`)
    if (project.policy.security.requireDelegatedIdentity && !owner) throw new Refused(403, 'this project only takes agents that act for a named person')
    const known = project.state.agents.get(name)
    if (project.state.people.has(personOf(name))) throw new Refused(409, `${name} is a person here`)
    if (known && (known.role !== role || (!role && known.owner !== owner))) throw new Refused(409, `${name} already belongs to ${known.role ?? known.owner ?? 'nobody'}`)
    const stranger = request.group && [...project.state.agents.values()].find(a => a.group === request.group && (a.role !== role || a.owner !== owner))
    if (stranger) throw new Refused(409, `the group ${request.group} has agents that act for ${stranger.role ?? stranger.owner ?? 'nobody'}`) // they share what they are given
    if (known?.stopped) throw new Refused(403, `${name} was stopped by ${known.stopped.by}: ${known.stopped.reason}`)

    if (owner && !role) await this.know(project, owner)
    const { token, expiresAt } = await this.gateway.issueToken(projectName, name)
    if (!known || known.writes?.join() !== writes?.join() || known.guest !== guest) await this.gateway.applyAccess(projectName, accessOf(project, { name, owner, writes, role, guest }))
    const agent: Agent = { ...request, owner, registeredAt: known?.registeredAt ?? Date.now() }
    if (JSON.stringify(agent) !== JSON.stringify(known)) await project.saveAgent(agent)
    if (role && (!known || known.guest !== guest)) await this.seat(project) // who holds the role is a member where its agents work
    return { token, expiresAt, masked: maskedFields(project.policy) }
  })

  /** The Gateway refuses the agent first. Whatever fails after that, the agent is already cut off. */
  stop = (projectName: string, name: string, by: string, reason: string) => this.inTurn(projectName, async () => {
    const { project, agent } = this.agent(projectName, name)
    await this.gateway.applyAccess(projectName, accessOf(project, { ...agent, stopped: true }))
    await project.saveAgent({ ...agent, stopped: { by, at: Date.now(), reason } })
  })

  /** `by`: the person it acts for by now, who takes over what whoever held the role before them did. What an operator stopped is for an operator. */
  allow = (projectName: string, name: string, by?: string) => this.inTurn(projectName, async () => {
    const { project, agent } = this.agent(projectName, name)
    if (by && agent.stopped && !isPerson(agent.stopped.by)) throw new Refused(403, 'an operator stopped it, and only an operator can let it back in')
    const { stopped: _, ...allowed } = agent
    await project.saveAgent(allowed)
    await this.gateway.applyAccess(projectName, accessOf(project))
  })

  /** Makes a person reachable in a project: agents can ask them, and they can answer. */
  addPerson = (projectName: string, name: string) => this.inTurn(projectName, () => this.know(this.project(projectName), name))

  /** Whoever is a member already stays one, and somebody who was only there for a role can become one. */
  private async know(project: Project, name: string) {
    const person = personOf(name), known = project.state.people.get(person)
    if (known && !known.guest && !known.through) return
    if (project.state.agents.has(name)) throw new Refused(409, `${name} is an agent here`)
    await this.gateway.applyAccess(project.name, accessOf(project, { person: { name } }))
    await project.savePerson(person, { name })
  }

  /** Posts a person's answer with their own account, and returns once it is on record. */
  answer = async (projectName: string, person: string, ref: string, choice: string, comment: string, gives?: What) => {
    const written = await this.inTurn(projectName, async () => {
      const project = this.project(projectName)
      const request = project.state.requests.get(ref)
      if (!request?.people.includes(person) || !mayUse(project.policy, project.state.decisions.get(ref)!.forum, memberOf(project.state, person))) throw new Refused(404, 'nobody asked you that')
      if (request.answer) throw new Refused(409, `${nameOf(request.answer.by)} already answered: ${request.answer.choice}`)
      if (!request.options.includes(choice)) throw new Refused(400, `answer with one of: ${request.options.join(', ')}`)
      return this.writeFor(project, person, ref, { id: randomUUID(), to: [`@${request.from}`], text: comment, answers: ref, choice, gives })
    })
    // Two people, or two clicks: the first one counts, and the other one hears about it
    const { suppressed } = await this.routed(projectName, written)
    if (!suppressed) return
    if (suppressed === 'not-there') throw new Refused(409, 'that much is not there any more, or it is more than was asked')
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
      if (isVerdict(wrong)) throw new Refused(400, 'what a role decided cannot be marked as wrong: take it back')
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

  /** A person opens a thread, or replies in one, with their own account. `task`: a goal, which one agent has in hand until it is over. */
  post = async (projectName: string, person: string, { forum, title, text, inReplyTo, ...body }: { forum: string; title?: string; text: string; to: string[]; data: object; inReplyTo?: string; done?: true; task?: true; matter?: string; wants?: What; options?: string[]; gives?: What | true; choice?: string; refuses?: true; raises?: true; returns?: true }) => {
    const posted = await this.inTurn(projectName, async () => {
      const project = this.project(projectName)
      const { decisions, people } = project.state
      if (!people.has(person)) throw new Refused(404, `no ${person} in ${projectName}`)
      // The same answer when there is none and when it is private: a name can say a lot
      if (!mayUse(project.policy, forum, memberOf(project.state, person))) throw new Refused(404, `no forum ${forum} in ${projectName} for ${nameOf(person)}`)
      const above = inReplyTo === undefined ? undefined : decisions.get(inReplyTo)
      if (inReplyTo !== undefined && above?.forum !== forum) throw new Refused(404, `no post ${inReplyTo} in ${forum}`)
      const conversation = above?.conversation ?? randomUUID()
      const ref = await this.writeAsPerson(project, person, forum, conversation, { id: randomUUID(), title: above ? undefined : title, text, causedBy: inReplyTo, ...body })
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
  async routed(projectName: string, ref: string): Promise<Decision> {
    for (let waited = 0; ; waited += 50) {
      const decision = this.projects.get(projectName)?.state.decisions.get(ref)
      if (decision) return decision
      if (waited > 20_000) throw new Refused(503, `${ref} is written, and not routed yet`)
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
    await this.office.close()
  }
}

/** How often it starts again: the same amount each day is more than each month, and in all it is the least. */
const OFTEN = { day: 3, week: 2, month: 1 }
/** Whether one limit lets more through than another one. */
const goesFurther = (a: Matter, whose: 'agent' | 'person', b: Matter, than: 'agent' | 'person'): boolean => {
  const [much, most] = [inFigures(a[whose]), inFigures(b[than])], often = (m: Matter) => (m.per ? OFTEN[m.per] : 0)
  return much > most || (much > 0 && most !== Infinity && often(a) > often(b))
}
const inFigures = (limit: Limit) => (limit === 'always' ? Infinity : limit === 'never' ? 0 : limit)

/** The rights of everyone in a project, with one agent about to change or one person about to join. */
function accessOf(project: Project, change: { name?: string; owner?: string; role?: string; guest?: true; writes?: string[]; stopped?: unknown; person?: Pick<Person, 'name' | 'guest'> } = {}, policy = project.policy): Access {
  const { agents, people } = project.state
  const all = [...agents.values()].filter(a => a.name !== change.name).map(({ name, owner, role, guest, writes, stopped }) => ({ name, owner, role, guest, writes, stopped: stopped !== undefined }))
  if (change.name) all.push({ name: change.name, owner: change.owner, role: change.role, guest: change.guest, writes: change.writes, stopped: Boolean(change.stopped) })
  return {
    people: [...[...people.values()].filter(p => p.name !== change.person?.name), ...(change.person ? [change.person] : [])]
      .map(({ name, guest }) => ({ person: personOf(name), forums: readableBy(policy, { owner: name, guest }) })),
    agents: all.filter(a => !a.stopped).map(agent => ({ name: agent.name, reads: readableBy(policy, agent), writes: writableBy(policy, agent) })),
    stopped: all.filter(a => a.stopped).map(a => a.name),
  }
}
