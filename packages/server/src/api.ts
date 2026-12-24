import { createHash, timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { Hono } from 'hono'
import type { Context } from 'hono'
import { streamSSE } from 'hono/streaming'
import { z } from 'zod'
import { sign, verify } from './credentials.ts'
import type { Platform } from './platform.ts'
import { Refused } from './platform.ts'
import { canUse, mayUse, PolicySchema, titleOf } from './policy.ts'
import type { Mail, Project } from './project.ts'
import { compileFilter } from './route.ts'
import { mailboxOf } from './mailbox.ts'
import { nameOf, PERSON_NAME, personOf } from './people.ts'
import { snapshot } from './snapshot.ts'
import { chainTo, consequencesOf, echoesOf, relianceOn, traceIdea, viewOf } from './trace.ts'

const Registration = z.strictObject({
  project: z.string(),
  name: z.string(),
  capabilities: z.array(z.string().min(1).max(60)).max(50).default([]),
  description: z.string().max(500).default(''),
})
const SubscriptionRequest = z.strictObject({
  event: z.string().min(1).max(200).optional(),
  forum: z.string().max(40).optional(),
  filter: z.string().max(1000).optional(),
  delivery: z.enum(['wake', 'inbox']).default('wake'),
}).refine(s => s.event !== undefined || s.forum !== undefined, 'subscribe to an event, to a forum, or to both')
  .refine(s => s.event !== undefined || s.filter === undefined, 'a filter is about the data of an event')
const KeyRequest = z.strictObject({ projects: z.array(z.string()).min(1), owner: z.string().regex(PERSON_NAME).optional(), days: z.number().positive().max(365).default(30) })
const StopRequest = z.strictObject({ reason: z.string().min(1).max(500), by: z.string().min(1).max(100) })

const AnswerRequest = z.strictObject({ by: z.string().regex(PERSON_NAME).optional(), choice: z.string().max(60), comment: z.string().max(5000).default('') })

/** `by`: who signs it, when the operator writes for somebody. `also`: messages that rest on it without a recorded link. */
const WrongRequest = z.strictObject({ by: z.string().regex(PERSON_NAME).optional(), reason: z.string().trim().min(1).max(5000), also: z.array(z.string().max(80)).max(200).default([]) })
const PostRequest = z.strictObject({
  by: z.string().regex(PERSON_NAME).optional(), title: z.string().trim().min(1).max(200).optional(), text: z.string().trim().min(1).max(20_000),
  to: z.array(z.string().max(100)).max(50).default([]), data: z.record(z.string(), z.unknown()).default({}), inReplyTo: z.string().max(80).optional(),
})

const MAILBOX_DAYS = 30

export type ApiConfig = { secret: string; operatorToken: string; publicRecordsUrl: string }

const HEARTBEAT_MS = 10_000

/**
 * Tells a page whether to load again. A short answer rather than an open stream: a browser allows six connections to one
 * address for all its tabs, so a stream per tab leaves the seventh one blank.
 */
const changes = (c: Context, { person, projects }: Viewer) => c.json({ version: projects.map(p => `${p.name}:${person ? printOf(p, person) : p.version}`).join() })

type Viewer = { person?: string; projects: Project[] }
const prints = new WeakMap<Project, Map<string, { version: string; print: string }>>()
/** Differs when something changed that this person may see. The version of the project would tell them of the rest as well. */
function printOf(project: Project, person: string) {
  const known = prints.get(project) ?? new Map<string, { version: string; print: string }>()
  prints.set(project, known)
  if (known.get(person)?.version !== project.version)
    known.set(person, { version: project.version, print: createHash('sha256').update(JSON.stringify(snapshot(project, person))).digest('base64url').slice(0, 16) })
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
    if (!key.projects.includes(project)) throw new Refused(403, `this enrollment key does not cover ${project}`)
    const { token, expiresAt } = await platform.register(project, { ...request, owner: key.owner })
    const session = sign(config.secret, { use: 'session', project, agent: request.name, exp: expiresAt })
    return c.json({ recordsUrl: config.publicRecordsUrl, token, session, expiresAt })
  })

  const session = (c: Context) => {
    const claims = verify(config.secret, bearer(c), 'session')
    if (!claims) throw new Refused(401, 'invalid or expired session')
    const project = platform.project(claims.project)
    if (project.state.agents.get(claims.agent)?.stopped) throw new Refused(403, `${claims.agent} was stopped`)
    return { agent: claims.agent, project }
  }

  app.post('/v1/subscriptions', async c => {
    const { agent, project } = session(c)
    const request = await read(c, SubscriptionRequest)
    if (request.forum && !mayUse(project.policy, request.forum, project.state.agents.get(agent)?.owner)) throw new Refused(403, `${agent} cannot use the forum ${request.forum}`)
    try {
      if (request.filter) compileFilter(request.filter)
    } catch (error) {
      throw new Refused(400, `invalid filter: ${(error as Error).message.split('\n')[0]}`)
    }
    // Same event and filter: same subscription, so an agent can subscribe again each time it starts
    const id = Buffer.from(JSON.stringify([request.event ?? '', request.filter ?? '', request.forum ?? ''])).toString('base64url')
    await platform.subscribe(project.name, { id, agent, ...request })
    return c.json({ id })
  })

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
    const { project } = session(c)
    const capability = c.req.query('capability')
    return c.json(
      [...project.state.agents.values()]
        .filter(a => !a.stopped && (!capability || a.capabilities.includes(capability)))
        .map(({ name, capabilities, description }) => ({ name, capabilities, description })),
    )
  })

  /** The forums this agent can use: what a prompt needs to know where to ask. */
  app.get('/v1/forums', c => {
    const { agent, project } = session(c)
    const owner = project.state.agents.get(agent)?.owner
    return c.json(project.policy.forums.filter(f => canUse(f, owner)).map(({ name, title, about }) => ({ name, title: titleOf({ title, name }), about })))
  })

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
    const { choice, comment } = await read(c, AnswerRequest)
    await platform.answer(among(projects(), c.req.param('project')).name, person, c.req.param('ref'), choice, comment)
    return c.json({ answered: c.req.param('ref') })
  })

  // ---- the board: the operator sees all of it and writes for anybody, a person sees what they may read and signs as themselves

  const board = (viewerOf: (c: Context) => Viewer) => {
    const routes = new Hono()
    const looking = (c: Context) => {
      const { person, projects } = viewerOf(c)
      const project = among(projects, c.req.param('project')!)
      const sees = (forum: string) => person === undefined || mayUse(project.policy, forum, nameOf(person))
      /** Refuses a post that is not there, and in the same words one that this person may not read. */
      const mustSee = (ref: string) => {
        const decision = project.state.decisions.get(ref)
        if (!decision || !sees(decision.forum)) throw new Refused(404, `no message ${ref}`)
        return decision
      }
      return { person, project, view: person ? viewOf(project.state, sees) : undefined, sees, mustSee, via: person ? undefined : ('operator' as const) }
    }
    const signer = (person: string | undefined, by: string | undefined) => {
      if (person && by && by !== nameOf(person)) throw new Refused(403, `you are ${nameOf(person)}`)
      const signed = person ?? (by && personOf(by))
      if (!signed) throw new Refused(400, 'say in whose name')
      return signed
    }
    routes.get('/board', c => {
      const { person, projects } = viewerOf(c)
      return c.json({ you: person && nameOf(person), opening: platform.isOpening, projects: projects.map(p => snapshot(p, person)) })
    })
    routes.get('/changes', c => changes(c, viewerOf(c)))
    routes.get('/projects/:project/trace', c => {
      const { project, view } = looking(c)
      return c.json(traceIdea(project.state, c.req.query('phrase') ?? '', view))
    })
    routes.get('/projects/:project/messages/:ref', c => {
      const { project: { state, policy }, view, sees, mustSee } = looking(c)
      const ref = c.req.param('ref'), { forum } = mustSee(ref), consequences = consequencesOf(state, ref, view)
      const heard = relianceOn(state, ref, [], view).agents, mayHear = (agent: string) => mayUse(policy, forum, state.agents.get(agent)?.owner)
      return c.json({ chain: chainTo(state, ref).filter(r => sees(state.decisions.get(r)!.forum)), consequences, echoes: echoesOf(state, ref, view), told: heard.filter(mayHear), untold: heard.filter(a => !mayHear(a)) })
    })
    routes.post('/projects/:project/messages/:ref/wrong', async c => {
      const { person, project, sees, mustSee, via } = looking(c)
      const { by, reason, also } = await read(c, WrongRequest)
      const ref = c.req.param('ref')
      for (const named of [ref, ...also]) mustSee(named)
      const correction = await platform.correct(project.name, signer(person, by), ref, reason, also, via)
      const { state } = platform.project(project.name), { got } = viewOf(state, sees)
      const deliveries = correction.deliveries.filter(d => !person || got(correction.ref, d.agent))
      const names = (some: typeof deliveries) => some.map(d => d.agent)
      return c.json({ told: names(deliveries.filter(d => d.mode !== 'dropped')), untold: names(deliveries.filter(d => d.mode === 'dropped')) })
    })
    routes.post('/projects/:project/messages/:ref/answer', async c => {
      const { person, project, mustSee, via } = looking(c)
      const { by, choice, comment } = await read(c, AnswerRequest)
      const ref = c.req.param('ref')
      mustSee(ref)
      await platform.answer(project.name, signer(person, by), ref, choice, comment, via)
      return c.json({ answered: ref })
    })
    routes.post('/projects/:project/forums/:forum/posts', async c => {
      const { person, project, via } = looking(c)
      const { by, ...post } = await read(c, PostRequest)
      return c.json(await platform.post(project.name, signer(person, by), { forum: c.req.param('forum'), ...post }, via))
    })
    return routes
  }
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
  operator.post('/keys', async c => {
    const { days, ...grant } = await read(c, KeyRequest)
    for (const name of grant.projects) await (grant.owner ? platform.addPerson(name, grant.owner) : platform.project(name))
    return c.json({ key: sign(config.secret, { use: 'enroll', ...grant, exp: Date.now() + days * 86_400_000 }) })
  })
  operator.route('/', board(() => ({ projects: platform.list() })))
  operator.get('/projects', c => c.json(platform.list().map(p => p.name)))
  operator.get('/projects/:project', c => c.json(snapshot(platform.project(c.req.param('project')))))
  /** A link that opens the board as this person. */
  operator.post('/projects/:project/people/:name/link', async c => {
    const name = c.req.param('name')
    if (!PERSON_NAME.test(name)) throw new Refused(400, `invalid name: ${name}`)
    await platform.addPerson(c.req.param('project'), name)
    return c.json({ path: `/#token=${sign(config.secret, { use: 'mailbox', person: personOf(name), exp: Date.now() + MAILBOX_DAYS * 86_400_000 })}` })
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
