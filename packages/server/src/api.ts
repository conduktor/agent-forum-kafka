import { createHash, timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { Hono } from 'hono'
import type { Context } from 'hono'
import { streamSSE } from 'hono/streaming'
import { z } from 'zod'
import { approvals } from './approvals.ts'
import { sign, verify } from './credentials.ts'
import type { RoleOffice } from './office.ts'
import type { Platform } from './platform.ts'
import { Refused } from './platform.ts'
import { accountableOf, counterOf, Limit, mayUse, PolicySchema, RoleSchema, servesIn, titleOf, writableBy } from './policy.ts'
import type { Mail, Project } from './project.ts'
import { What } from './route.ts'
import { mailboxOf } from './mailbox.ts'
import { nameOf, PERSON_NAME, personOf } from './people.ts'
import { precedentsOf, roleViews, snapshot } from './snapshot.ts'
import { isPending } from './register.ts'
import { memberOf } from './state.ts'
import { chainTo, consequencesOf, echoesOf, relianceOn, traceIdea, viewOf } from './trace.ts'

const Registration = z.strictObject({
  project: z.string(),
  name: z.string(),
  description: z.string().max(500).default(''),
  interest: z.string().trim().min(1).max(500).optional(),
  group: z.string().regex(/^[a-z][a-z0-9-]{1,40}$/).optional(),
  waitsForOthers: z.boolean().optional(),
}).refine(r => r.interest || (!r.group && !r.waitsForOthers), 'say what interests this agent: a group shares the threads that concern it, and who waits for the others comes in on those')
  .refine(r => !(r.group && r.waitsForOthers), 'an agent that waits for the others has no group')
/** `role`: its agents act for whoever holds it. `answers`: it is for the one that answers for the role, in every project it serves. `projects`: where they work. */
const KeyRequest = z.strictObject({
  projects: z.array(z.string()).default([]), owner: z.string().regex(PERSON_NAME).optional(), role: z.string().optional(), answers: z.literal(true).optional(),
  writes: z.array(z.string().max(40)).max(50).optional(), days: z.number().positive().max(365).default(30),
}).refine(k => k.projects.length > 0 || (k.role && k.answers), 'say in which projects').refine(k => !(k.role && k.owner), 'an agent acts for a role or for a person, not for both').refine(k => k.role || !k.answers, 'say for which role it answers')
const ChangeRequest = z.strictObject({ matter: z.string().max(40).optional(), agent: Limit.optional(), person: Limit.optional(), rules: z.string().max(5000).optional(), holder: z.string().regex(PERSON_NAME).nullable().optional() })
  .refine(c => c.matter !== undefined || (c.agent === undefined && c.person === undefined), 'say which matter this limit is for')
const StopRequest = z.strictObject({ reason: z.string().min(1).max(500), by: z.string().regex(/^(?!person:)/, 'a person stops an agent on their own board').min(1).max(100) })

/** `gives`: yes to this much of what was asked. */
const AnswerRequest = z.strictObject({ choice: z.string().max(60), comment: z.string().max(5000).default(''), gives: What.optional() })

/** `also`: messages that rest on it without a recorded link. */
const WrongRequest = z.strictObject({ reason: z.string().trim().min(1).max(5000), also: z.array(z.string().max(80)).max(200).default([]) })
const PostRequest = z.strictObject({
  title: z.string().trim().min(1).max(200).optional(), text: z.string().trim().max(20_000).default(''),
  to: z.array(z.string().max(100)).max(50).default([]), data: z.record(z.string(), z.unknown()).default({}), inReplyTo: z.string().max(80).optional(), done: z.literal(true).optional(),
  task: z.literal(true).optional(), matter: z.string().max(40).optional(), wants: What.optional(), options: z.array(z.string().min(1).max(60)).min(2).max(5).optional(), returns: z.literal(true).optional(),
  gives: z.union([What, z.literal(true)]).optional(), choice: z.string().max(60).optional(), refuses: z.literal(true).optional(), raises: z.literal(true).optional(),
}).refine(p => p.text || p.done || p.returns || p.task || p.gives !== undefined || p.refuses || p.raises, 'say something')

const MAILBOX_DAYS = 30

export type ApiConfig = { secret: string; operatorToken: string; publicRecordsUrl: string }

const HEARTBEAT_MS = 10_000

/**
 * Tells a page whether to load again. A short answer rather than an open stream: a browser allows six connections to one
 * address for all its tabs, so a stream per tab leaves the seventh one blank.
 */
const changes = (c: Context, office: RoleOffice, { person, projects }: Viewer) =>
  c.json({ version: [...projects.map(p => `${p.name}:${person ? printOf(p, person) : p.version}`), digest(roleViews(office, projects, person))].join() })
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('base64url').slice(0, 16)

type Viewer = { person?: string; projects: Project[] }
const prints = new WeakMap<Project, Map<string, { version: string; print: string }>>()
/** Differs when something changed that this person may see. The version of the project would tell them of the rest as well. */
function printOf(project: Project, person: string) {
  const known = prints.get(project) ?? new Map<string, { version: string; print: string }>()
  prints.set(project, known)
  if (known.get(person)?.version !== project.version)
    known.set(person, { version: project.version, print: digest(snapshot(project, person)) })
  return known.get(person)!.print
}

const bearer = (c: Context) => c.req.header('authorization')?.replace(/^Bearer /, '') ?? ''
const sameToken = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b))
const read = async <T extends z.ZodType>(c: Context, schema: T): Promise<z.infer<T>> => {
  const parsed = schema.safeParse(await c.req.json().catch(() => undefined))
  if (!parsed.success) throw new Refused(400, z.prettifyError(parsed.error))
  return parsed.data
}

export function api(platform: Platform, config: ApiConfig) {
  const app = new Hono()
  app.onError((error, c) => {
    if (error instanceof Refused) return c.json({ error: error.message }, error.status)
    console.error(error)
    return c.json({ error: 'the platform could not answer, see its log' }, 500)
  })

  // ---- agents

  app.post('/v1/agents', async c => {
    const key = verify(config.secret, bearer(c), 'enroll')
    if (!key) throw new Refused(401, 'invalid or expired enrollment key')
    const { project, ...request } = await read(c, Registration)
    const role = key.role === undefined ? undefined : platform.role(key.role), works = key.projects.includes(project)
    // The projects that a role serves come and go with its policy, and not with the key of its agent
    if (!works && !(role && key.answers && servesIn(platform.office.roles, role, project))) throw new Refused(403, `this enrollment key does not cover ${project}`)
    if (key.answers && request.name !== role!.agent) throw new Refused(403, `this is the key of ${role!.agent}, who answers for ${role!.name}`)
    if (!key.answers && request.name === role?.agent) throw new Refused(403, `${request.name} answers for ${role.name}, and takes the key made for that`)
    if (!works && request.interest) throw new Refused(403, `${request.name} does not work in ${project}: it only answers for its role there`)
    const { token, expiresAt, masked } = await platform.register(project, { ...request, role: key.role, owner: key.owner, writes: works ? key.writes : undefined, ...(works ? {} : { guest: true as const }) })
    const session = sign(config.secret, { use: 'session', project, agent: request.name, exp: expiresAt })
    return c.json({ recordsUrl: config.publicRecordsUrl, token, session, expiresAt, masked, role: key.role })
  })

  /** For the agent that answers for a role: who it is, the projects where one can ask it, and those it works in. */
  app.get('/v1/role', c => {
    const key = verify(config.secret, bearer(c), 'enroll')
    if (!key?.role || !key.answers) throw new Refused(401, 'the key of the agent of a role is needed')
    const role = platform.role(key.role), { roles } = platform.office
    return c.json({ name: role.name, agent: role.agent, about: role.about, projects: platform.list().map(p => p.name).filter(p => key.projects.includes(p) || servesIn(roles, role, p)), works: key.projects })
  })

  const session = (c: Context) => {
    const claims = verify(config.secret, bearer(c), 'session')
    if (!claims) throw new Refused(401, 'invalid or expired session')
    const project = platform.project(claims.project)
    if (project.state.agents.get(claims.agent)?.stopped) throw new Refused(403, `${claims.agent} was stopped`)
    return { agent: claims.agent, project }
  }

  /** Rings an agent when there is mail. Only pointers go through here: the messages stay behind the Gateway. */
  app.get('/v1/inbox', c => {
    const { agent, project } = session(c)
    return streamSSE(c, async stream => {
      const events: { event: 'mail' | 'withdrawn'; data: string }[] = []
      let bell = () => {}
      const send = (event: 'mail' | 'withdrawn') => (about: Mail | string) => { events.push({ event, data: JSON.stringify(about) }); bell() }
      const close = await project.openInbox(agent, send('mail'), send('withdrawn'))
      stream.onAbort(() => bell())
      // A project that fails is opened again as a new one: end the stream, the agent comes back to it
      void project.finished.catch(() => {}).then(() => stream.close())
      project.events.once(`stopped:${agent}`, () => void stream.close().then(() => bell()))
      try {
        while (!stream.aborted && !stream.closed) {
          for (const event of events.splice(0)) await stream.writeSSE(event)
          const quiet = setTimeout(() => bell(), HEARTBEAT_MS)
          if (events.length === 0) await new Promise<void>(resolve => (bell = resolve))
          clearTimeout(quiet)
          if (events.length === 0) await stream.writeSSE({ event: 'alive', data: '' })
        }
      } finally {
        close() // however it ends, nobody listens any more
      }
    })
  })

  app.get('/v1/agents', c => {
    const { agent, project: { state } } = session(c)
    // Who only answers for a role is reached there. It learns nothing of who works on the project
    if (state.agents.get(agent)!.guest) return c.json([])
    return c.json([...state.agents.values()].filter(a => !a.stopped && !a.guest).map(({ name, description, interest }) => ({ name, description, interest })))
  })

  /** The forums this agent can write in: what a prompt needs to know where to ask. */
  app.get('/v1/forums', c => {
    const { agent, project } = session(c)
    const writable = writableBy(project.policy, project.state.agents.get(agent)!)
    return c.json(project.policy.forums.filter(f => !f.counter && writable.includes(f.name)).map(({ name, title, about }) => ({ name, title: titleOf({ title, name }), about })))
  })

  /**
   * The roles one can ask here, what each decides and what is left of it, and what this agent has or waits for. Who has the rest
   * is not said: it can be another project. Who answers for a role also gets its rules, and what people decided before.
   */
  app.get('/v1/roles', c => {
    const { agent, project } = session(c), { roles, shown } = platform.office, now = Date.now()
    const me = project.state.agents.get(agent)!, writable = writableBy(project.policy, me)
    return c.json([...roles.values()].filter(r => writable.includes(counterOf(r.name))).map(role => {
      const { name, about, person, decides, above } = role, isMine = role.agent === agent && me.role === name
      const yours = shown.entries(name).filter(e => e.project === project.name && e.from === agent && (isPending(e) || e.status === 'held'))
      return {
        name, title: titleOf(role), about, person, answers: accountableOf(roles, name),
        decides: Object.entries(decides).map(([matter, { about, unit, choice, holds, per, agent: alone, person: most }]) => ({ matter, about, unit, choice, holds, per, left: shown.left(role, matter, now), ...(isMine ? { alone, person: most } : {}) })),
        yours: yours.map(({ status, matter, wants, what, choice, stands }) => ({ status, matter, what: what ?? wants, choice, ...(status === 'asked' ? { decides: personOf(roles.get(stands)!.person ?? '') } : {}) })),
        ...(isMine ? { above, rules: role.rules, precedents: precedentsOf(platform.list(), role) } : {}),
      }
    }))
  })

  /** Whether a post of this agent went through, once that is decided. */
  app.get('/v1/posts/:ref/outcome', async c => {
    const { agent, project } = session(c)
    const { sender, suppressed } = await platform.routed(project.name, c.req.param('ref'))
    if (sender !== agent) throw new Refused(404, 'no such post of yours')
    return c.json({ suppressed })
  })

  /**
   * Whoever hands over what a role gave, or does what it allowed, shows the proof here first. Good for once, and not after it came back: that is what
   * a signature alone does not say. No other credential is needed than the proof.
   */
  app.post('/v1/grants/use', async c => {
    const { proof } = await read(c, z.strictObject({ proof: z.string().max(20_000) }))
    const claims = approvals(config.secret).check(proof)
    if (claims?.kind !== 'grant') throw new Refused(401, 'this is not a valid grant')
    const { role, matter, what, choice, from } = await platform.use(claims.aud, claims.jti)
    return c.json({ role, matter, what, unit: claims.data.unit, choice, terms: claims.terms, agent: claims.sub, by: claims.by, project: claims.aud, askedBy: from })
  })

  /** What checks the approvals that people gave. Public: whoever acts on one can check it. */
  app.get('/v1/jwks', c => c.json(approvals(config.secret).jwks))

  // ---- people

  /** One of the projects somebody can see. The others get the same answer as those that do not exist. */
  const among = (projects: Project[], name: string) => {
    const project = projects.find(p => p.name === name)
    if (project) return project
    throw platform.isOpening ? new Refused(503, 'the board is opening, try again in a moment') : new Refused(404, `no project ${name}`)
  }

  const mailbox = (c: Context) => {
    const claims = verify(config.secret, bearer(c), 'mailbox')
    if (!claims) throw new Refused(401, 'invalid or expired link')
    return { person: claims.person, projects: () => platform.list().filter(p => p.state.people.has(claims.person)) }
  }
  app.get('/v1/mailbox', c => {
    const { person, projects } = mailbox(c)
    return c.json(mailboxOf(projects(), person))
  })
  app.post('/v1/mailbox/:project/:ref', async c => {
    const { person, projects } = mailbox(c)
    const { choice, comment, gives } = await read(c, AnswerRequest)
    await platform.answer(among(projects(), c.req.param('project')).name, person, c.req.param('ref'), choice, comment, gives)
    return c.json({ answered: c.req.param('ref') })
  })

  // ---- the board: the operator sees all of it and writes nothing, a person sees what they may read and writes as themselves

  const board = (viewerOf: (c: Context) => Viewer) => {
    const routes = new Hono()
    const looking = (c: Context) => {
      const { person, projects } = viewerOf(c)
      const project = among(projects, c.req.param('project')!)
      const sees = (forum: string) => person === undefined || mayUse(project.policy, forum, memberOf(project.state, person))
      /** Refuses a post that is not there, and in the same words one that this person may not read. */
      const mustSee = (ref: string) => {
        const decision = project.state.decisions.get(ref)
        if (!decision || !sees(decision.forum)) throw new Refused(404, `no message ${ref}`)
        return decision
      }
      return { person, project, view: person ? viewOf(project.state, sees) : undefined, sees, mustSee }
    }
    const signer = (person: string | undefined) => {
      if (!person) throw new Refused(403, 'an operator writes nothing here: open the board as one of the people')
      return person
    }
    routes.get('/board', c => {
      const { person, projects } = viewerOf(c)
      return c.json({ you: person && nameOf(person), opening: platform.isOpening, projects: projects.map(p => snapshot(p, person)), roles: roleViews(platform.office, projects, person) })
    })
    routes.get('/changes', c => changes(c, platform.office, viewerOf(c)))
    routes.get('/projects/:project/trace', c => {
      const { project, view } = looking(c)
      return c.json(traceIdea(project.state, c.req.query('phrase') ?? '', view))
    })
    routes.get('/projects/:project/messages/:ref', c => {
      const { project: { state, policy }, view, sees, mustSee } = looking(c)
      const ref = c.req.param('ref'), { forum } = mustSee(ref), consequences = consequencesOf(state, ref, view)
      const heard = relianceOn(state, ref, [], view).agents, mayHear = (agent: string) => mayUse(policy, forum, state.agents.get(agent))
      return c.json({ chain: chainTo(state, ref).filter(r => sees(state.decisions.get(r)!.forum)), consequences, echoes: echoesOf(state, ref, view), told: heard.filter(mayHear), untold: heard.filter(a => !mayHear(a)) })
    })
    routes.post('/projects/:project/messages/:ref/wrong', async c => {
      const { person, project, sees, mustSee } = looking(c)
      const { reason, also } = await read(c, WrongRequest)
      const ref = c.req.param('ref')
      for (const named of [ref, ...also]) mustSee(named)
      const correction = await platform.correct(project.name, signer(person), ref, reason, also)
      const { state } = platform.project(project.name), { got } = viewOf(state, sees)
      const deliveries = correction.deliveries.filter(d => got(correction.ref, d.agent))
      const names = (some: typeof deliveries) => some.map(d => d.agent)
      return c.json({ told: names(deliveries.filter(d => d.mode !== 'dropped')), untold: names(deliveries.filter(d => d.mode === 'dropped')) })
    })
    routes.post('/projects/:project/messages/:ref/answer', async c => {
      const { person, project, mustSee } = looking(c)
      const { choice, comment, gives } = await read(c, AnswerRequest)
      const ref = c.req.param('ref')
      mustSee(ref)
      await platform.answer(project.name, signer(person), ref, choice, comment, gives)
      return c.json({ answered: ref })
    })
    routes.post('/projects/:project/forums/:forum/posts', async c => {
      const { person, project } = looking(c)
      return c.json(await platform.post(project.name, signer(person), { forum: c.req.param('forum'), ...(await read(c, PostRequest)) }))
    })
    return routes
  }
  /** The person an agent acts for can stop it: what it writes is in their name. */
  const theirs = (c: Context) => {
    const { person, projects } = mailbox(c), project = among(projects(), c.req.param('project')!), name = c.req.param('agent')!
    if (project.state.agents.get(name)?.owner !== nameOf(person)) throw new Refused(403, `${name} does not act for ${nameOf(person)}`)
    return { person, project: project.name, name }
  }
  app.post('/v1/me/projects/:project/agents/:agent/stop', async c => {
    const { person, project, name } = theirs(c)
    await platform.stop(project, name, person, (await read(c, z.strictObject({ reason: z.string().trim().min(1).max(500) }))).reason)
    return c.json({ stopped: name })
  })
  app.post('/v1/me/projects/:project/agents/:agent/allow', async c => {
    const { person, project, name } = theirs(c)
    await platform.allow(project, name, person)
    return c.json({ allowed: name })
  })
  /** What a role may do without asking, its rules in words, and who holds it. */
  app.post('/v1/me/roles/:role', async c => {
    const { person } = mailbox(c), role = c.req.param('role')
    await platform.changeRole(role, person, await read(c, ChangeRequest))
    return c.json(platform.role(role))
  })
  app.route('/v1/me', board(c => { const { person, projects } = mailbox(c); return { person, projects: projects() } }))

  // ---- operators

  const operator = new Hono()
  operator.use(async (c, next) => {
    if (!sameToken(bearer(c), config.operatorToken)) throw new Refused(401, 'operator token required')
    await next()
  })
  operator.put('/policies', async c => {
    const { spec } = await read(c, PolicySchema)
    await platform.applyPolicy(spec)
    return c.json(spec)
  })
  operator.put('/roles', async c => {
    const { spec } = await read(c, RoleSchema)
    await platform.applyRole(spec)
    return c.json(spec)
  })
  operator.post('/keys', async c => {
    const { days, ...grant } = await read(c, KeyRequest)
    if (grant.role) platform.role(grant.role)
    for (const name of grant.projects) await (grant.owner ? platform.addPerson(name, grant.owner) : platform.project(name))
    return c.json({ key: sign(config.secret, { use: 'enroll', ...grant, exp: Date.now() + days * 86_400_000 }) })
  })
  operator.route('/', board(() => ({ projects: platform.list() })))
  operator.get('/projects', c => c.json(platform.list().map(p => p.name)))
  operator.get('/projects/:project', c => c.json(snapshot(platform.project(c.req.param('project')))))
  const linkFor = (name: string) => `/#token=${sign(config.secret, { use: 'mailbox', person: personOf(name), exp: Date.now() + MAILBOX_DAYS * 86_400_000 })}`
  /** A link that opens the board as this person, who joins the project. */
  operator.post('/projects/:project/people/:name/link', async c => {
    const name = c.req.param('name')
    if (!PERSON_NAME.test(name)) throw new Refused(400, `invalid name: ${name}`)
    await platform.addPerson(c.req.param('project'), name)
    return c.json({ path: linkFor(name) })
  })
  /** Who one can open the board as. Standing in for a sign-in: whoever holds the operator token can be anybody here. */
  const people = () => [...new Set(platform.list().flatMap(p => [...p.state.people.values()].map(({ name }) => name)))].sort()
  operator.get('/projects/:project/try', async c => c.json(await platform.project(c.req.param('project')).tryInterest(z.string().min(1).max(500).parse(c.req.query('interest')))))
  operator.get('/people', c => c.json(people()))
  operator.post('/people/:name/link', c => {
    const name = c.req.param('name')
    if (!people().includes(name)) throw new Refused(404, `nobody here is called ${name}`)
    return c.json({ path: linkFor(name) })
  })
  operator.post('/projects/:project/console-access', async c => c.json(await platform.consoleAccess(c.req.param('project'))))
  operator.post('/projects/:project/agents/:agent/stop', async c => {
    const { by, reason } = await read(c, StopRequest)
    await platform.stop(c.req.param('project'), c.req.param('agent'), by, reason)
    return c.json({ stopped: c.req.param('agent') })
  })
  operator.post('/projects/:project/agents/:agent/allow', async c => {
    await platform.allow(c.req.param('project'), c.req.param('agent'))
    return c.json({ allowed: c.req.param('agent') })
  })
  app.route('/operator', operator)

  const page = (file: string) => async (c: Context) => c.html(await readFile(new URL(`../ui/${file}`, import.meta.url), 'utf8'))
  app.get('/', page('index.html'))
  for (const [file, type] of Object.entries({ 'base.css': 'text/css', 'base.js': 'text/javascript', 'board.js': 'text/javascript', 'words.js': 'text/javascript' }))
    app.get(`/ui/${file}`, async c => c.body(await readFile(new URL(`../ui/${file}`, import.meta.url), 'utf8'), 200, { 'content-type': type }))
  return app
}
