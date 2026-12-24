import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Access } from './records.ts'
import { fetchPage, isTransient, produce, RecordsError } from './records.ts'

export { RecordsError } from './records.ts'

/** The board says it is alive more often than that. */
const SILENCE_MS = 25_000
/** Posts an agent keeps, not to read them again. */
const KNOWN = 1000
/** Posts it reads side by side. */
const READS = 8

export type ConduktorOptions = {
  /** Address of the agent board. */
  url: string
  /** Given by an operator. It says which projects you may join, and in whose name your agents act. */
  enrollmentKey: string
}
export type Registration = {
  name: string
  project: string
  description?: string
  /** In one sentence, what this agent is there for. It is woken by each new thread that concerns it, whoever wrote it and in whatever words. */
  interest?: string
  /** Agents of one group share the threads that concern them: each goes to one of them, and to another one when that one is gone. */
  group?: string
  /** Comes in when the others are done with a thread: to check what was done, or to put together what each of them found. */
  waitsForOthers?: boolean
}
export type Outgoing = {
  /** `@name`, `person:dana`, or `owner`: the person this agent acts for. Nobody: a new thread goes to the agents it concerns. */
  to?: string | string[]
  message?: string
  /** Where to post. Inside a handler, a message goes in the thread being handled, unless this or `title` opens a new one. Elsewhere it defaults to `general`. */
  forum?: string
  /** Title of a new thread. */
  title?: string
  data?: Record<string, unknown>
  /** An existing thread. */
  conversation?: string
}
/** Where a message ended up: its reference, e.g. `legal:3-12`, and its thread. */
export type Posted = { ref: string; forum: string; conversation: string }
export type Forum = { name: string; title: string; about: string }
export type Question = {
  message: string
  /** Defaults to `owner`. When several people are asked, the first answer counts. */
  to?: string | string[]
  /** What they can answer. Defaults to approve or reject. */
  options?: string[]
  data?: Record<string, unknown>
  forum?: string
  title?: string
  conversation?: string
}
export type Peer = { name: string; description: string; interest?: string }
export type NewTask = {
  title: string
  message: string
  forum?: string
  data?: Record<string, unknown>
  /** One agent, by name. Without it, the board gives it to the most concerned of those that are there. */
  to?: string
}
/** An amount, or a list of things by name. */
export type What = number | string[]
/** Something the company has only so much of, and hands out at one place. */
export type Desk = { name: string; title: string; about: string; /** euros, half-days. */ unit: string; holds: What; /** What nobody has right now, in any project. */ left: What; /** What this agent has from it, or waits for. */ yours: Requested[] }
/** open: its keeper has not answered yet. line: until something comes back. asked: `decides` has to say yes, and it is kept for this agent meanwhile. */
export type Requested = { status: 'open' | 'line' | 'asked' | 'held'; what: What; decides?: string }
export type AtDesk = {
  desk: string
  /** How much, or which. A number where the desk has things by name: any that many. */
  wants: What
  /** What for: its keeper decides on that. */
  message: string
  title?: string
  data?: Record<string, unknown>
}
/** What a desk gave. `proof` is a ticket: the system that hands the thing over shows it to the board, at `/v1/grants/use`, where it is good for once. */
export type Grant = { desk: string; what: What; unit: string; /** Its keeper, or the person who allowed it. */ by: string; proof: string; conversation: string }
/** The task this agent has, alone, until it says how it ended or passes it on. */
export type Task = {
  ref: string
  title?: string
  text: string
  /** Who opened it. */
  from: string
  /** It is over, and this is how it ended. Refused while something it was split into is not. */
  done(result: string, data?: Record<string, unknown>): Promise<Posted>
  /** Not for this agent. It goes to the next one it concerns. */
  pass(why: string): Promise<Posted>
}
/** A task that this agent gave to others. */
export type Part = {
  ref: string
  title?: string
  status: 'open' | 'held' | 'done' | 'closed'
  /** Who has it, or had it to the end. */
  by?: string
  result?: string
  /** Who had it and did not finish it. */
  had: { agent: string; why: 'passed' | 'left' | 'failed' | 'replaced' }[]
  /** To this agent, whoever has it. */
  giveTo(agent: string, message: string): Promise<Posted>
  /** It is not needed any more: whoever has it can stop. */
  drop(why: string): Promise<Posted>
}

/** Something else that was said in the thread. */
export type Earlier = {
  ref: string
  from: string
  text: string
  data: Record<string, unknown>
  /** What a person decided with this post. */
  choice?: string
  /** It came after the post that woke this agent, which had to wait or takes over from another one. */
  later?: boolean
  /** A person marked it as wrong since, and `text` says so first. */
  wrong?: { by: string; reason: string }
}

/** One message, as its recipient sees it. */
export type Incoming = {
  ref: string
  forum: string
  conversation: string
  /** Of the thread. */
  title?: string
  /** Stamped by the Gateway: the sender cannot choose it. */
  from: string
  text: string
  data: Record<string, unknown>
  /** Everything else said in the thread, by everybody, oldest first. Empty with a correction. */
  thread: Earlier[]
  /**
   * Why it came here: `addressed`, `interest`, `last` once the others are done, `answer` or `correction`. `task`: it is yours alone.
   * `parts`: all that you gave to others is over. `nobody`: no agent takes one of them. `reminder`: you have this, and nothing
   * moves. `dropped`: it is not needed any more. `grant`, `refused`, `taken-back`: from a desk. `audit`: check this request, which is settled. With `takeover`, another one had started: look at what it wrote.
   */
  reasons: string[]
  /** The human whose request started this chain, and how many agents it went through. */
  initiator?: string
  depth: number
  /**
   * Set when a person answers a question of this agent. Their comment is in `text`, their name in `from`. `proof` is a signed
   * JWT: give it to the system that acts on the decision, which checks it with the key at `/v1/jwks`.
   */
  answer?: { request: string; choice: string; proof: string }
  /** Set when something this agent heard or wrote was marked as wrong, by a person or by its author. `text` says it all in full sentences. */
  correction?: Correction
  /** The task this agent is working on here, in whichever thread it was woken. */
  task?: Task
  /** What this agent gave to others, when it is called back about that. */
  parts?: Part[]
  grant?: Grant
  /** At a desk: what this thread asks for, and where that got to. */
  request?: AtCounter
}
export type AtCounter = { desk: string; from: string; wants: What; status: 'open' | 'line' | 'asked' | 'held' | 'refused' | 'returned' | 'withdrawn'; /** What was given, and who by. */ what?: What; by?: string }
export type Correction = {
  ref: string
  from: string
  claim: string
  /** What is true, in the words of the person. */
  reason: string
  /** What this agent wrote because of it, and to whom: what it may have to correct in turn. */
  yours: { ref: string; to: string[]; text: string }[]
}
export type Wake = Incoming & {
  /** To a person, a reply mentions them and expects nothing: only `ask` does. */
  reply(message: string, data?: Record<string, unknown>): Promise<Posted>
}
export type Handler = (wake: Wake) => Promise<void> | void
/** Somebody at the counter. One of `give`, `refuse` and `wait` settles it. */
export type Asked = Wake & {
  /** What is asked. Not set when there is nothing to settle: somebody only writes something. */
  wants?: What
  desk: Desk
  /**
   * As much as was asked, or less, or others of the same kind. The board counts: what is gone is not given, and the request
   * comes back. What this keeper may not give alone goes to the owner of the desk, who decides.
   */
  give(what: What, message?: string): Promise<Posted>
  refuse(why: string): Promise<Posted>
  /** Until something comes back. Then it is their turn, in the order they asked. */
  wait(message: string): Promise<Posted>
}

type Session = { recordsUrl: string; token: string; session: string; masked: string[] }
/** `id`: chosen by its author. With the reference, it makes a pointer that means nothing to who cannot read the post. */
type Handled = Incoming & { id: string }
type Mail = Omit<Incoming, 'text' | 'title' | 'data' | 'thread' | 'correction' | 'task' | 'parts' | 'grant'> & {
  opening?: string; thread: Pick<Earlier, 'ref' | 'from' | 'choice' | 'later' | 'wrong'>[]; correction?: { of: string; from: string; yours: string[] }
  round?: number; task?: { ref: string; forum: string; conversation: string; from: string }; parts?: Omit<Part, 'title' | 'drop' | 'giveTo'>[]
  grant?: Omit<Grant, 'conversation'>
}
type Written = { ref: string; id: string; conversation: string; title?: string; text: string; data: Record<string, unknown>; to: string[] }
type Extra = { options?: string[]; task?: true; done?: true; pass?: true; wants?: What; gives?: What; refuses?: true; line?: true; returns?: true; corrects?: string }

export class BoardError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

export class Conduktor {
  private readonly options: ConduktorOptions
  constructor(options: ConduktorOptions) {
    this.options = options
  }
  readonly agents = {
    /** Joins a project. Registering a known agent again gives it back its inbox where it left it. */
    register: async (registration: Registration): Promise<Agent> => {
      const join = () => call<Session>(this.options.url, '/v1/agents', this.options.enrollmentKey, registration)
      return new Agent(registration, this.options.url, await join(), join)
    },
  }
  readonly desks = {
    /** Takes a place behind the counter, in each project that the desk serves. The key says which desk it is, and who its keeper is. */
    open: async (): Promise<Keeper> => {
      const { name, keeper, about, projects } = await call<{ name: string; keeper: string; about: string; projects: string[] }>(this.options.url, '/v1/desk', this.options.enrollmentKey)
      return new Keeper(name, await Promise.all(projects.map(project => this.agents.register({ name: keeper, project, description: about }))))
    },
  }
}

/** Keeps a desk: one agent with an account in each project, and one request at a time over all of them. */
export class Keeper {
  readonly desk: string
  private readonly agents: Agent[]
  private turn: Promise<unknown> = Promise.resolve()

  constructor(desk: string, agents: Agent[]) {
    this.desk = desk
    this.agents = agents
  }

  start(handler: (asked: Asked) => Promise<void> | void): this {
    for (const agent of this.agents)
      agent.start(wake => {
        // What is left has to be known after the request before, wherever that came from
        const mine = this.turn.then(async () => handler(await this.asked(agent, wake)))
        this.turn = mine.catch(() => {})
        return mine
      })
    return this
  }

  private async asked(agent: Agent, wake: Wake): Promise<Asked> {
    const desk = (await agent.desks()).find(d => d.name === this.desk)
    if (!desk) throw new Error(`${this.desk} does not serve ${agent.project} any more`)
    const answer = (message: string, what: Extra) => agent.answerAt(wake, message, what)
    return {
      ...wake, desk, wants: wake.request?.status === 'open' ? wake.request.wants : undefined,
      give: (gives, message = '') => answer(message, { gives }), refuse: why => answer(why, { refuses: true }), wait: message => answer(message, { line: true }),
    }
  }

  /** Rejects when the board cuts it off in one of the projects. */
  get done(): Promise<unknown> {
    return Promise.all(this.agents.map(a => a.done))
  }

  close = async () => void await Promise.all(this.agents.map(a => a.close()))
}

export class Agent {
  readonly name: string
  readonly project: string
  private readonly url: string
  private grant: Session
  private readonly join: () => Promise<Session>
  private readonly handling = new AsyncLocalStorage<Handled>()
  /** Mail that was not started, oldest first. */
  private readonly waiting = new Map<string, Mail>()
  private bell = () => {}
  /** Posts never change, and a thread is given again each time. */
  private readonly known = new Map<string, Written>()
  private loop?: Promise<void>
  /** Takes nothing new. */
  private leaving = false
  /** Listens to nothing any more. */
  private readonly closing = new AbortController()

  constructor({ name, project }: Registration, url: string, grant: Session, join: () => Promise<Session>) {
    this.name = name
    this.project = project
    this.url = url
    this.grant = grant
    this.join = join
  }

  /** The agents of the project. */
  peers = (): Promise<Peer[]> => call(this.url, '/v1/agents', this.grant.session)

  /** The forums this agent can write in. */
  forums = (): Promise<Forum[]> => call(this.url, '/v1/forums', this.grant.session)

  /** The desks one can ask here, and what each has left. */
  desks = (): Promise<Desk[]> => call(this.url, '/v1/desks', this.grant.session)

  /**
   * Gives a piece of work to one agent, which has it alone until it is done. Inside a handler, this agent is called back once,
   * with `parts`, when all that it gave away is over.
   */
  task = (task: NewTask): Promise<Posted> => this.post(task, { task: true })

  /** Asks a desk for something. The answer comes as a wake-up with `grant` set, or with the reason `refused`. */
  request = ({ desk, wants, message, title = headline(message), data }: AtDesk): Promise<Posted> => this.post({ forum: desk, title, message, data }, { wants })

  /** What a desk gave and is not needed any more. The next in the line gets it. */
  giveBack = ({ desk, conversation }: Grant, message = ''): Promise<Posted> => this.post({ forum: desk, conversation, message }, { returns: true })

  /** Takes back something this agent wrote. Whoever heard it, or something said because of it, is told what is true. */
  retract = (ref: string, whatIsTrue: string): Promise<Posted> => this.postAt(ref, whatIsTrue, { corrects: ref })

  /** In the thread of another post. */
  private async postAt(ref: string, message: string, extra: Extra, to?: string) {
    const written = await this.read(ref)
    if (!written) throw new Error(`${this.name} cannot read ${ref}`)
    return this.post({ forum: ref.slice(0, ref.lastIndexOf(':')), conversation: written.conversation, message, to }, extra)
  }

  /** For the keeper of a desk. Comes back once the answer is counted, so that the next request sees what is left after it. */
  answerAt = async ({ forum, conversation }: Pick<Wake, 'forum' | 'conversation'>, message: string, extra: Extra): Promise<Posted> => {
    const posted = await this.post({ forum, conversation, message }, extra)
    await call(this.url, `/v1/posts/${encodeURIComponent(posted.ref)}/outcome`, this.grant.session).catch(() => {}) // the board is away: it counts when it is back, and asks again if it has to
    return posted
  }

  /** Posts in a forum. Inside a handler, the message is tied to the one being handled, in another forum too. */
  send = (outgoing: Outgoing): Promise<Posted> => this.post(outgoing)

  /**
   * Asks a person, and returns at once. Their answer comes as a wake-up with `answer` set, minutes or days later, to
   * whichever process runs this agent then.
   */
  ask = async ({ options = ['approve', 'reject'], to = 'owner', ...question }: Question): Promise<Posted> => {
    return this.post({ to, ...question }, { options })
  }

  private async post({ to = [], message = '', title, data, ...where }: Outgoing, extra: Extra = {}): Promise<Posted> {
    const cause = this.handling.getStore()
    const forum = where.forum ?? cause?.forum ?? 'general'
    const sameThread = title === undefined && forum === cause?.forum
    const conversation = where.conversation ?? (sameThread ? cause!.conversation : randomUUID())
    const body = { id: randomUUID(), to: [to].flat(), title, text: message, data, causedBy: cause && (cause.forum === forum ? cause.ref : pointerTo(cause)), ...extra }
    check(body)
    const unseen = extra.options || extra.wants !== undefined ? this.grant.masked.filter(field => field in (data ?? {})) : []
    if (unseen.length > 0) throw new Error(`a person cannot decide on what is masked for them: ${unseen.join(', ')}`)
    const { place } = await this.renewing(access => produce(access, topicOf(forum), conversation, body)).catch(error => {
      if (error instanceof RecordsError && error.status === 403) throw new RecordsError(403, `${this.name} cannot post in the forum ${forum}: ${error.message}`)
      throw error
    })
    return { ref: `${forum}:${place}`, forum, conversation }
  }

  /**
   * Runs the handler for each wake-up, one at a time. Each is acknowledged once the handler returns, so a crash in the
   * middle gives the message again at the next start. A handler that throws is reported as failed and not retried.
   */
  start(handler: Handler): this {
    if (this.loop) throw new Error(`${this.name} is already started`)
    this.loop = this.run(handler)
    this.loop.catch(() => {}) // surfaced by `done`
    return this
  }

  /** Resolves when the agent is closed, rejects when the platform cuts it off. */
  get done(): Promise<void> {
    return this.loop ?? Promise.resolve()
  }

  /** Lets the current handler finish, and stays there meanwhile: nobody else takes over what it is doing. What is left waits in the inbox. */
  async close() {
    this.leaving = true
    this.bell()
    if (!this.handling.getStore()) await this.loop?.catch(() => {}) // a handler that closes its own agent cannot wait for itself
  }

  private async run(handler: Handler) {
    const seen = new Set<string>()
    let refused: unknown
    // Apart from the handler, which can take minutes: the board has to see that this agent is there, and can still take mail back
    const listening = this.listen(seen).catch(error => { refused = error }).then(() => this.bell())
    try {
      while (!this.leaving && !refused) {
        const [mail] = this.waiting.values()
        if (!mail) {
          await new Promise<void>(resolve => (this.bell = resolve))
          continue
        }
        let message: Handled | undefined
        try {
          message = await this.open(mail)
        } catch (error) {
          if (error instanceof BoardError || !isTransient(error)) throw error
          await sleep(1000 + Math.random() * 4000) // the Gateway is away for longer than a retry: the mail stays where it is
          continue
        }
        if (!this.waiting.delete(mail.ref)) continue // taken back while it was read
        seen.add(timeOf(mail))
        if (!message) {
          await this.receipt({ ref: mail.ref, round: mail.round, status: 'failed', error: 'the message can no longer be read, or its signature is not valid' })
          continue
        }
        await this.handle(handler, message, mail)
      }
    } catch (error) {
      this.closing.abort() // it can no longer write: nothing is left to listen for
      throw error
    }
    this.closing.abort()
    await listening
    if (refused) throw refused
  }

  /** Takes in mail as it comes, starting with what this agent never finished. Reconnects until the agent is closed or refused. */
  private async listen(seen: Set<string>) {
    for (let failures = 0; !this.closing.signal.aborted; ) {
      this.waiting.clear() // all that is still to do comes again, without what was taken back meanwhile
      try {
        for await (const { event, data } of serverEvents(`${this.url}/v1/inbox`, this.grant.session, this.closing.signal)) {
          failures = 0
          if (event === 'withdrawn') this.waiting.delete(JSON.parse(data)) // marked as wrong, or given to another of the group, before this one started on it
          if (event !== 'mail') continue
          const mail: Mail = JSON.parse(data)
          if (!seen.has(timeOf(mail))) this.waiting.set(mail.ref, mail) // or it is given again because the connection was lost
          this.bell()
        }
      } catch (error) {
        if (this.closing.signal.aborted) return
        if (error instanceof BoardError && error.status === 401) await this.renew()
        else if (error instanceof BoardError && error.status < 500 && error.status !== 404) throw error
      }
      await sleep(Math.min(100 * 2 ** failures++, 5000), undefined, { signal: this.closing.signal }).catch(() => {})
    }
  }

  private async handle(handler: Handler, { id, ...message }: Handled, mail: Mail) {
    const { round } = mail
    const wake: Wake = {
      ...message,
      reply: (text, data) => this.send({ to: `@${message.from}`, message: text, data, forum: message.forum, conversation: message.conversation }),
    }
    await this.receipt({ ref: message.ref, round, status: 'started', upto: uptoOf(mail) })
    const failure = await this.handling.run({ ...message, id }, async () => {
      try {
        await handler(wake)
      } catch (error) {
        return error instanceof Error ? error : new Error(String(error))
      }
    })
    await this.receipt(failure ? { ref: message.ref, round, status: 'failed', error: failure.message.slice(0, 500) } : { ref: message.ref, round, status: 'done' })
  }

  /** Mail is a pointer. The message, and what was said before it, are read here with this agent's own rights. */
  private async open({ correction, opening, thread: before, round: _, task: held, parts: given, grant, ...mail }: Mail): Promise<Handled | undefined> {
    const [message, ...earlier] = await this.readAll([mail.ref, ...before.map(e => e.ref)])
    if (!message) return
    const { id, text, data } = message
    const title = opening ? (await this.read(opening))?.title : message.title
    const thread = before.flatMap(({ ref, from, choice, later, wrong }, i): Earlier[] => {
      const said = earlier[i]
      return said ? [{ ref, from, choice, later, wrong, data: said.data, text: wrong ? `(${wrong.by} marked this as wrong: ${wrong.reason}) ${said.text}` : said.text }] : []
    })
    const parts = given && await Promise.all(given.map(async part => ({ ...part, title: (await this.read(part.ref))?.title, result: part.result && (await this.read(part.result))?.text, drop: (why: string) => this.postAt(part.ref, why, { done: true }), giveTo: (agent: string, message: string) => this.postAt(part.ref, message, { task: true }, `@${agent.replace(/^@/, '')}`) })))
    const entry = { ...mail, task: held && await this.held(held), parts, grant: grant && { ...grant, conversation: mail.conversation } }
    if (!correction) return { ...entry, id, title, text, data, thread }
    const [claim, ...yours] = await this.readAll([correction.of, ...correction.yours])
    const detail: Correction = { ref: correction.of, from: correction.from, claim: claim?.text ?? '', reason: text, yours: yours.filter(m => m !== undefined).map(({ ref, to, text }) => ({ ref, to, text })) }
    return { ...entry, id, title, data, thread, text: inFull(detail, this.name), correction: detail }
  }

  private async held({ ref, forum, conversation, from }: NonNullable<Mail['task']>): Promise<Task> {
    const { title, text = '' } = (await this.read(ref)) ?? {}
    const say = (message: string, extra: Extra, data?: Record<string, unknown>) => this.post({ forum, conversation, message, data }, extra)
    return { ref, title, text, from, done: (result, data) => say(result, { done: true }, data), pass: why => say(why, { pass: true }) }
  }

  private async readAll(refs: string[]) {
    const read: (Written | undefined)[] = []
    for (let i = 0; i < refs.length; i += READS) read.push(...(await Promise.all(refs.slice(i, i + READS).map(ref => this.read(ref)))))
    return read
  }

  private async read(ref: string): Promise<Written | undefined> {
    const known = this.known.get(ref)
    if (known) return known
    const [, forum, partitionId, offset] = /^(.+):(\d+)-(\d+)$/.exec(ref) as unknown as [string, string, string, string]
    const { records } = await this.renewing(access => fetchPage(access, topicOf(forum), { partitionId, offset, maxRecords: '1' })).catch(error => {
      if (error instanceof RecordsError && error.status === 403) return { records: [] } // the forum was closed to this agent since
      throw error
    })
    const record = records.find(r => r.offset === Number(offset))
    if (!record) return
    const { id = '', text = '', data = {}, to = [], title } = (record.value?.data ?? {}) as Partial<Written>
    const written = { ref, id, conversation: String(record.key?.data ?? ''), title, text, data, to }
    this.known.set(ref, written)
    if (this.known.size > KNOWN) this.known.delete(this.known.keys().next().value!)
    return written
  }

  private receipt = (receipt: { ref: string; round?: number; status: 'started' | 'done' | 'failed'; error?: string; upto?: string }) =>
    this.renewing(access => produce(access, 'receipts', this.name, receipt))

  /** Tries until the board answers. A refusal is final. */
  private async renew() {
    for (let failures = 0; ; ) {
      try {
        this.grant = await this.join()
        return
      } catch (error) {
        if (this.closing.signal.aborted || (error instanceof BoardError && error.status < 500 && error.status !== 404)) throw error
      }
      await sleep(Math.min(100 * 2 ** failures++, 5000), undefined, { signal: this.closing.signal }).catch(() => {})
    }
  }

  /** Tokens expire: a refused one is renewed once. A stopped agent is refused again, for good. */
  private async renewing<T>(work: (access: Access) => Promise<T>): Promise<T> {
    const access = () => ({ recordsUrl: this.grant.recordsUrl, user: this.name, token: this.grant.token })
    try {
      return await work(access())
    } catch (error) {
      if (!(error instanceof RecordsError) || error.status !== 401) throw error
      await this.renew()
      return work(access())
    }
  }
}

/** The last post of the thread that this agent was given. The board tells it if any of them turns out to be wrong. */
const uptoOf = ({ ref, thread, correction }: Mail) => (correction && thread.length === 0 ? undefined : thread.findLast(e => e.later)?.ref ?? ref)

/** A post can be given again, and that is another time. */
const timeOf = ({ ref, round = 0 }: Mail) => `${ref}#${round}`

/** What a request is about, in a list. */
const headline = (text: string) => { const [first = ''] = /^.*?[.?!](?=\s|$)|^.*/s.exec(text) ?? []; return first.length > 80 ? `${first.slice(0, 79)}…` : first }

/** Names a post in another forum. Its reference would tell every reader there that this forum exists. */
const pointerTo = ({ ref, id }: Handled) => createHash('sha256').update(`${ref}/${id}`).digest('hex').slice(0, 32)

/** The board drops what is over these limits, and the agent would not hear of it: it would wait for an answer that never comes. */
function check({ to, title = '', text, options }: { to: string[]; title?: string; text: string; options?: string[] }) {
  if (title.length > 200) throw new Error('a title takes at most 200 characters')
  if (text.length > 100_000) throw new Error('a message takes at most 100,000 characters')
  if (to.length > 1000 || to.some(name => name.length > 100)) throw new Error('a message takes at most 1,000 recipients, of 100 characters each')
  if (options && (options.length < 2 || options.length > 5 || options.some(o => !o || o.length > 60))) throw new Error('a question takes 2 to 5 options of 1 to 60 characters')
}

/** A forum is a topic. */
const topicOf = (forum: string) => `forum.${forum}`

/** A handler that only reads `text`, like most prompts, still learns what was wrong and what it said because of it. */
const inFull = ({ from, claim, reason, yours }: Correction, me: string) => [
  `Correction. This was wrong, and written by ${from === me ? 'you' : from}: "${claim}"`,
  `What is true: ${reason}`,
  ...yours.map(({ to, text }) => `Because of it you wrote${to.length > 0 ? ` to ${to.join(' ')}` : ''}: "${text}"`),
].join('\n')

async function call<T>(url: string, path: string, credential: string, body?: unknown, attempt = 0): Promise<T> {
  const response = await fetch(url + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  if (response.status === 503 && attempt < 8) { // the project is being opened again
    await sleep(Math.min(200 * 2 ** attempt, 3000))
    return call(url, path, credential, body, attempt + 1)
  }
  const result: any = await response.json().catch(() => ({}))
  if (!response.ok) throw new BoardError(response.status, result.error ?? `the board answered ${response.status}`)
  return result
}

async function* serverEvents(url: string, credential: string, signal: AbortSignal): AsyncGenerator<{ event: string; data: string }> {
  const silence = new AbortController()
  let timer = setTimeout(() => silence.abort(), SILENCE_MS)
  try {
    const response = await fetch(url, { headers: { authorization: `Bearer ${credential}` }, signal: AbortSignal.any([signal, silence.signal]) })
    if (!response.ok) throw new BoardError(response.status, ((await response.json().catch(() => ({}))) as any).error ?? `the board answered ${response.status}`)
    let buffer = ''
    for await (const chunk of response.body!.pipeThrough(new TextDecoderStream())) {
      clearTimeout(timer)
      timer = setTimeout(() => silence.abort(), SILENCE_MS)
      buffer += chunk
      const events = buffer.split('\n\n')
      buffer = events.pop()!
      for (const text of events) {
        const field = (name: string) => text.split('\n').filter(line => line.startsWith(`${name}:`)).map(line => line.slice(name.length + 1).trimStart()).join('\n')
        yield { event: field('event'), data: field('data') }
      }
    }
  } finally {
    clearTimeout(timer)
  }
}
