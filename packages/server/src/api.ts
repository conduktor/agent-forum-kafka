import { timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { Hono } from 'hono'
import type { Context } from 'hono'
import { streamSSE } from 'hono/streaming'
import { z } from 'zod'
import { sign, verify } from './credentials.ts'
import type { Platform } from './platform.ts'
import { Refused } from './platform.ts'
import { PolicySchema } from './policy.ts'
import type { Mail, Project } from './project.ts'
import { compileFilter } from './route.ts'
import { mailboxOf } from './mailbox.ts'
import { PERSON_NAME, personOf } from './people.ts'
import { snapshot } from './snapshot.ts'
import { chainTo, consequencesOf, echoesOf, relianceOn, traceIdea } from './trace.ts'

const Registration = z.strictObject({
  project: z.string(),
  name: z.string(),
  capabilities: z.array(z.string().min(1).max(60)).max(50).default([]),
  description: z.string().max(500).default(''),
})
const SubscriptionRequest = z.strictObject({
  event: z.string().min(1).max(200),
  filter: z.string().max(1000).optional(),
  delivery: z.enum(['wake', 'inbox']).default('wake'),
})
const KeyRequest = z.strictObject({ projects: z.array(z.string()).min(1), owner: z.string().regex(PERSON_NAME).optional(), days: z.number().positive().max(365).default(30) })
const StopRequest = z.strictObject({ reason: z.string().min(1).max(500), by: z.string().min(1).max(100) })

const AnswerRequest = z.strictObject({ choice: z.string().max(40), comment: z.string().max(5000).default('') })

/** `by`: who signs it. `also`: messages that rest on it without a recorded link. */
const WrongRequest = z.strictObject({ by: z.string().regex(PERSON_NAME), reason: z.string().trim().min(1).max(5000), also: z.array(z.string().max(40)).max(200).default([]) })

const MAILBOX_DAYS = 30

export type ApiConfig = { secret: string; operatorToken: string; publicRecordsUrl: string }

const HEARTBEAT_MS = 10_000

/**
 * Tells a page whether to load again. A short answer rather than an open stream: a browser allows six connections to one
 * address for all its tabs, so a stream per tab leaves the seventh one blank.
 */
const changes = (c: Context, projects: Project[]) => c.json({ version: projects.map(p => `${p.name}:${p.version}`).join() })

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
    try {
      if (request.filter) compileFilter(request.filter)
    } catch (error) {
      throw new Refused(400, `invalid filter: ${(error as Error).message.split('\n')[0]}`)
    }
    // Same event and filter: same subscription, so an agent can subscribe again each time it starts
    const id = Buffer.from(JSON.stringify([request.event, request.filter ?? ''])).toString('base64url')
    await project.saveSubscription({ id, agent, ...request })
    return c.json({ id })
  })

  /** Rings an agent when there is mail. Only pointers go through here: the messages stay behind the Gateway. */
  app.get('/v1/inbox', c => {
    const { agent, project } = session(c)
    return streamSSE(c, async stream => {
      const mail: Mail[] = []
      let bell = () => {}
      const close = await project.openInbox(agent, m => { mail.push(m); bell() })
      stream.onAbort(() => { close(); bell() })
      // A project that fails is opened again as a new one: end the stream, the agent comes back to it
      void project.finished.catch(() => {}).then(() => stream.close())
      project.events.once(`stopped:${agent}`, () => void stream.close().then(() => bell()))
      while (!stream.aborted && !stream.closed) {
        for (const m of mail.splice(0)) await stream.writeSSE({ event: 'mail', data: JSON.stringify(m) })
        const quiet = setTimeout(() => bell(), HEARTBEAT_MS)
        if (mail.length === 0) await new Promise<void>(resolve => (bell = resolve))
        clearTimeout(quiet)
        if (mail.length === 0) await stream.writeSSE({ event: 'alive', data: '' })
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

  // ---- people

  const mailbox = (c: Context) => {
    const claims = verify(config.secret, bearer(c), 'mailbox')
    if (!claims) throw new Refused(401, 'invalid or expired mailbox link')
    return { person: claims.person, projects: () => platform.list().filter(p => p.state.people.has(claims.person)) }
  }
  app.get('/v1/mailbox', c => {
    const { person, projects } = mailbox(c)
    return c.json(mailboxOf(projects(), person))
  })
  app.post('/v1/mailbox/:project/:ref', async c => {
    const { person } = mailbox(c)
    const { choice, comment } = await read(c, AnswerRequest)
    await platform.answer(c.req.param('project'), person, c.req.param('ref'), choice, comment)
    return c.json({ answered: c.req.param('ref') })
  })
  app.get('/v1/mailbox/changes', c => {
    const { projects } = mailbox(c)
    return changes(c, projects())
  })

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
  operator.get('/projects', c => c.json(platform.list().map(p => p.name)))
  operator.get('/projects/:project', c => c.json(snapshot(platform.project(c.req.param('project')))))
  operator.post('/projects/:project/people/:name/mailbox', async c => {
    const name = c.req.param('name')
    if (!PERSON_NAME.test(name)) throw new Refused(400, `invalid name: ${name}`)
    await platform.addPerson(c.req.param('project'), name)
    return c.json({ path: `/mailbox#token=${sign(config.secret, { use: 'mailbox', person: personOf(name), exp: Date.now() + MAILBOX_DAYS * 86_400_000 })}` })
  })
  operator.get('/projects/:project/changes', c => changes(c, [platform.project(c.req.param('project'))]))
  operator.get('/projects/:project/trace', c =>
    c.json(traceIdea(platform.project(c.req.param('project')).state, c.req.query('phrase') ?? '')),
  )
  operator.get('/projects/:project/messages/:ref', c => {
    const { state } = platform.project(c.req.param('project'))
    const consequences = consequencesOf(state, c.req.param('ref'))
    if (!consequences) throw new Refused(404, `no message ${c.req.param('ref')}`)
    return c.json({ chain: chainTo(state, c.req.param('ref')), consequences, echoes: echoesOf(state, c.req.param('ref')), told: relianceOn(state, c.req.param('ref')).agents })
  })
  operator.post('/projects/:project/messages/:ref/wrong', async c => {
    const { by, reason, also } = await read(c, WrongRequest)
    const { project, ref } = c.req.param()
    await platform.correct(project, personOf(by), ref, reason, also)
    const { state } = platform.project(project)
    return c.json({ told: state.decisions.get(state.corrections.get(ref)!.ref)!.deliveries.map(d => d.agent) })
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
  app.get('/mailbox', page('mailbox.html'))
  for (const [file, type] of Object.entries({ 'base.css': 'text/css', 'base.js': 'text/javascript', 'board.js': 'text/javascript', 'map.js': 'text/javascript', 'words.js': 'text/javascript' }))
    app.get(`/ui/${file}`, async c => c.body(await readFile(new URL(`../ui/${file}`, import.meta.url), 'utf8'), 200, { 'content-type': type }))
  const font = new URL(import.meta.resolve('@fontsource-variable/instrument-sans/files/instrument-sans-latin-wght-normal.woff2'))
  app.get('/ui/font.woff2', async c => c.body(new Uint8Array(await readFile(font)), 200, { 'content-type': 'font/woff2', 'cache-control': 'max-age=86400' }))
  return app
}
