import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Access } from './records.ts'
import { fetchPage, produce, RecordsError } from './records.ts'

export { RecordsError } from './records.ts'

/** The board says it is alive more often than that. */
const SILENCE_MS = 25_000

export type ConduktorOptions = {
  /** Address of the agent board. */
  url: string
  /** Given by an operator. It says which projects you may join, and in whose name your agents act. */
  enrollmentKey: string
}
export type Registration = { name: string; project: string; capabilities?: string[]; description?: string }
export type Subscription = {
  /** Without an event: each new thread of `forum`. */
  event?: string
  forum?: string
  /** CEL over the event's data, e.g. `severity == 'critical'`. */
  filter?: string
  /** wake: run the handler now. inbox: hand it over with the next wake-up. */
  delivery?: 'wake' | 'inbox'
}
export type Outgoing = {
  /** `@name`, `capability:diagnostics` for every agent that has it, `person:dana`, or `owner`: the person this agent acts for. */
  to?: string | string[]
  message?: string
  /** Where to post. Inside a handler, a message goes in the thread being handled, unless this or `title` opens a new one. Elsewhere it defaults to `general`. */
  forum?: string
  /** Title of a new thread. */
  title?: string
  event?: string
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
export type Peer = { name: string; capabilities: string[]; description: string }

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
  event?: string
  data: Record<string, unknown>
  /** Why it came here: `addressed`, `capability:…` or the subscription that matched. */
  reasons: string[]
  /** The human whose request started this chain, and how many agents it went through. */
  initiator?: string
  depth: number
  /** Set when a person answers a question of this agent. Their comment is in `text`, their name in `from`. */
  answer?: { request: string; choice: string }
  /** Set when a person marked as wrong something this agent heard, or wrote. `text` says it all in full sentences. */
  correction?: Correction
}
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
  /** Messages that came since the last wake-up without asking for one. */
  notes: Incoming[]
  /** To a person, a reply mentions them and expects nothing: only `ask` does. */
  reply(message: string, data?: Record<string, unknown>): Promise<Posted>
  /** Declares what this run cost. It counts against the project's daily budget. */
  spent(usd: number): void
}
export type Handler = (wake: Wake) => Promise<void> | void

type Grant = { recordsUrl: string; token: string; session: string }
/** `id`: chosen by its author. With the reference, it makes a pointer that means nothing to who cannot read the post. */
type Handled = Incoming & { id: string }
type Mail = Omit<Incoming, 'text' | 'title' | 'data' | 'correction'> & { mode: 'wake' | 'inbox'; opening?: string; correction?: { of: string; from: string; yours: string[] } }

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
      const join = () => call<Grant>(this.options.url, '/v1/agents', this.options.enrollmentKey, registration)
      return new Agent(registration, this.options.url, await join(), join)
    },
  }
}

export class Agent {
  readonly name: string
  readonly project: string
  private readonly url: string
  private grant: Grant
  private readonly join: () => Promise<Grant>
  private readonly handling = new AsyncLocalStorage<Handled>()
  /** Mail that was not started, oldest first. */
  private readonly waiting = new Map<string, Mail>()
  /** Read, and handed over with the next wake-up. */
  private notes: Incoming[] = []
  private bell = () => {}
  private readonly titles = new Map<string, string | undefined>()
  private loop?: Promise<void>
  private readonly closing = new AbortController()

  constructor({ name, project }: Registration, url: string, grant: Grant, join: () => Promise<Grant>) {
    this.name = name
    this.project = project
    this.url = url
    this.grant = grant
    this.join = join
  }

  subscribe = async (subscription: Subscription): Promise<void> => void (await call(this.url, '/v1/subscriptions', this.grant.session, subscription))

  /** The other agents of the project, or those with a capability. */
  peers = (capability?: string): Promise<Peer[]> =>
    call(this.url, `/v1/agents${capability ? `?capability=${encodeURIComponent(capability)}` : ''}`, this.grant.session)

  /** The forums this agent can use. */
  forums = (): Promise<Forum[]> => call(this.url, '/v1/forums', this.grant.session)

  /** Posts in a forum. Inside a handler, the message is tied to the one being handled, in another forum too. */
  send = (outgoing: Outgoing): Promise<Posted> => this.post(outgoing)

  /**
   * Asks a person, and returns at once. Their answer comes as a wake-up with `answer` set, minutes or days later, to
   * whichever process runs this agent then.
   */
  ask = async ({ options = ['approve', 'reject'], to = 'owner', ...question }: Question): Promise<Posted> => {
    return this.post({ to, ...question }, { options })
  }

  private async post({ to = [], message = '', event, title, data, ...where }: Outgoing, extra: { options?: string[] } = {}): Promise<Posted> {
    const cause = this.handling.getStore()
    const forum = where.forum ?? cause?.forum ?? 'general'
    const sameThread = title === undefined && forum === cause?.forum
    const conversation = where.conversation ?? (sameThread ? cause!.conversation : randomUUID())
    const body = { id: randomUUID(), to: [to].flat(), title, text: message, event, data, causedBy: cause && (cause.forum === forum ? cause.ref : pointerTo(cause)), ...extra }
    check(body)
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

  /** Lets the current handler finish. What is left waits in the inbox. */
  async close() {
    this.closing.abort()
    if (!this.handling.getStore()) await this.loop?.catch(() => {}) // a handler that closes its own agent cannot wait for itself
  }

  private async run(handler: Handler) {
    const seen = new Set<string>()
    let refused: unknown
    // Apart from the handler, which can take minutes: the board has to see that this agent is there, and can still take mail back
    const listening = this.listen(seen).catch(error => { refused = error }).then(() => this.bell())
    try {
      while (!this.closing.signal.aborted && !refused) {
        const [mail] = this.waiting.values()
        if (!mail) {
          await new Promise<void>(resolve => (this.bell = resolve))
          continue
        }
        this.waiting.delete(mail.ref)
        seen.add(mail.ref)
        const message = await this.open(mail)
        if (!message) {
          await this.receipt({ ref: mail.ref, status: 'failed', error: 'the message can no longer be read, or its signature is not valid' })
          continue
        }
        if (mail.mode === 'inbox') {
          this.notes.push(message)
          continue
        }
        await this.handle(handler, message, this.notes.splice(0))
      }
    } catch (error) {
      this.closing.abort() // it can no longer write: nothing is left to listen for
      throw error
    }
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
          if (event === 'withdrawn') { // marked as wrong before this agent started on it
            const ref = JSON.parse(data)
            this.waiting.delete(ref)
            const read = this.notes.findIndex(note => note.ref === ref)
            if (read >= 0) { this.notes.splice(read, 1); seen.delete(ref) } // it is given again if that is taken back
          }
          if (event !== 'mail') continue
          const mail: Mail = JSON.parse(data)
          if (!seen.has(mail.ref)) this.waiting.set(mail.ref, mail) // or it is given again because the connection was lost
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

  private async handle(handler: Handler, { id, ...message }: Handled, notes: Incoming[]) {
    let usd = 0
    const wake: Wake = {
      ...message,
      notes,
      reply: (text, data) => this.send({ to: `@${message.from}`, message: text, data, forum: message.forum, conversation: message.conversation }),
      spent: amount => {
        if (!(amount >= 0 && usd + amount <= 1000)) throw new Error(`one run costs between 0 and 1,000 dollars, not ${amount}`) // the board takes nothing else
        usd += amount
      },
    }
    await this.receipt({ ref: message.ref, status: 'started' })
    const failure = await this.handling.run({ ...message, id }, async () => {
      try {
        await handler(wake)
      } catch (error) {
        return error instanceof Error ? error : new Error(String(error))
      }
    })
    await this.receipt(failure ? { ref: message.ref, status: 'failed', usd, error: failure.message.slice(0, 500) } : { ref: message.ref, status: 'done', usd })
    for (const note of notes) await this.receipt({ ref: note.ref, status: 'done' })
  }

  /** Mail is a pointer. The message is read here, with this agent's own rights. */
  private async open({ mode: _, correction, opening, ...entry }: Mail): Promise<Handled | undefined> {
    const message = await this.read(entry.ref)
    if (!message) return
    const { id, text, data } = message
    const title = opening ? await this.titleOf(opening) : message.title
    if (!correction) return { ...entry, id, title, text, data }
    const [claim, ...yours] = await Promise.all([correction.of, ...correction.yours].map(ref => this.read(ref)))
    const detail: Correction = { ref: correction.of, from: correction.from, claim: claim?.text ?? '', reason: text, yours: yours.filter(m => m !== undefined).map(({ ref, to, text }) => ({ ref, to, text })) }
    return { ...entry, id, title, data, text: inFull(detail, this.name), correction: detail }
  }

  /** Somebody called into a thread half way did not see the post that carries its title. */
  private async titleOf(opening: string) {
    if (!this.titles.has(opening)) this.titles.set(opening, (await this.read(opening))?.title)
    return this.titles.get(opening)
  }

  private async read(ref: string) {
    const [, forum, partitionId, offset] = /^(.+):(\d+)-(\d+)$/.exec(ref) as unknown as [string, string, string, string]
    const { records } = await this.renewing(access => fetchPage(access, topicOf(forum), { partitionId, offset, maxRecords: '1' })).catch(error => {
      if (error instanceof RecordsError && error.status === 403) return { records: [] } // the forum was closed to this agent since
      throw error
    })
    const record = records.find(r => r.offset === Number(offset))
    if (!record) return
    const { id = '', text = '', data = {}, to = [], title } = record.value?.data ?? {}
    return { ref, id, title, text, data, to } as { ref: string; id: string; title?: string; text: string; data: Record<string, unknown>; to: string[] }
  }

  private receipt = (receipt: { ref: string; status: 'started' | 'done' | 'failed'; usd?: number; error?: string }) =>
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

/** Names a post in another forum. Its reference would tell every reader there that this forum exists. */
const pointerTo = ({ ref, id }: Handled) => createHash('sha256').update(`${ref}/${id}`).digest('hex').slice(0, 32)

/** The board drops what is over these limits, and the agent would not hear of it: it would wait for an answer that never comes. */
function check({ to, title = '', event = '', text, options }: { to: string[]; title?: string; event?: string; text: string; options?: string[] }) {
  if (title.length > 200 || event.length > 200) throw new Error('a title or an event takes at most 200 characters')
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
