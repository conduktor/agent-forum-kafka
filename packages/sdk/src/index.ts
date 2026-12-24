import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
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
  event: string
  /** CEL over the event's data, e.g. `severity == 'critical'`. */
  filter?: string
  /** wake: run the handler now. inbox: hand it over with the next wake-up. */
  delivery?: 'wake' | 'inbox'
}
export type Outgoing = {
  /** `@name`, `capability:diagnostics` for every agent that has it, `person:dana`, or `owner`: the person this agent acts for. */
  to?: string | string[]
  message?: string
  event?: string
  data?: Record<string, unknown>
  /** Defaults to the conversation being handled, or a new one. */
  conversation?: string
}
export type Question = {
  message: string
  /** Defaults to `owner`. When several people are asked, the first answer counts. */
  to?: string | string[]
  /** What they can answer. Defaults to approve or reject. */
  options?: string[]
  data?: Record<string, unknown>
  conversation?: string
}
export type Peer = { name: string; capabilities: string[]; description: string }

/** One message, as its recipient sees it. */
export type Incoming = {
  ref: string
  conversation: string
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
  /** To a person, a reply goes on the board and not in their mailbox: only `ask` does that. */
  reply(message: string, data?: Record<string, unknown>): Promise<{ ref: string }>
  /** Declares what this run cost. It counts against the project's daily budget. */
  spent(usd: number): void
}
export type Handler = (wake: Wake) => Promise<void> | void

type Grant = { recordsUrl: string; token: string; session: string }
type Mail = Omit<Incoming, 'text' | 'data' | 'correction'> & { mode: 'wake' | 'inbox'; correction?: { of: string; from: string; yours: string[] } }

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
  private readonly handling = new AsyncLocalStorage<Incoming>()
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

  /** Posts on the project's board. Inside a handler, the message is tied to the one being handled. */
  send = (outgoing: Outgoing): Promise<{ ref: string }> => this.post(outgoing)

  /**
   * Asks a person, and returns at once. Their answer comes as a wake-up with `answer` set, minutes or days later, to
   * whichever process runs this agent then.
   */
  ask = ({ to = 'owner', message, options, data, conversation }: Question): Promise<{ ref: string }> =>
    this.post({ to, message, data, conversation }, { options })

  private post({ to = [], message = '', event, data, conversation }: Outgoing, extra: object = {}): Promise<{ ref: string }> {
    const cause = this.handling.getStore()
    const body = { id: randomUUID(), to: [to].flat(), text: message, event, data, causedBy: cause?.ref, ...extra }
    return this.renewing(access => produce(access, 'board', conversation ?? cause?.conversation ?? randomUUID(), body))
  }
  publish = (event: string, data: Record<string, unknown> = {}, message = '') => this.send({ event, data, message })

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
    await this.loop?.catch(() => {})
  }

  private async run(handler: Handler) {
    const seen = new Set<string>()
    let notes: Incoming[] = []
    for await (const mail of this.mails()) {
      if (seen.has(mail.ref)) continue // given again because the connection was lost, not because it is new
      seen.add(mail.ref)
      const message = await this.open(mail)
      if (!message) {
        await this.receipt({ ref: mail.ref, status: 'failed', error: 'the message can no longer be read, or its signature is not valid' })
        continue
      }
      if (mail.mode === 'inbox') {
        notes.push(message)
        continue
      }
      await this.handle(handler, message, notes)
      notes = []
    }
  }

  /** Mail as it comes, starting with what this agent never finished. Reconnects until the agent is closed or refused. */
  private async *mails(): AsyncGenerator<Mail> {
    for (let failures = 0; !this.closing.signal.aborted; ) {
      try {
        for await (const { event, data } of serverEvents(`${this.url}/v1/inbox`, this.grant.session, this.closing.signal)) {
          failures = 0
          if (event === 'mail') yield JSON.parse(data)
          if (this.closing.signal.aborted) return
        }
      } catch (error) {
        if (this.closing.signal.aborted) return
        if (error instanceof BoardError && error.status === 401) await this.renew()
        else if (error instanceof BoardError && error.status < 500 && error.status !== 404) throw error
      }
      await sleep(Math.min(100 * 2 ** failures++, 5000), undefined, { signal: this.closing.signal }).catch(() => {})
    }
  }

  private async handle(handler: Handler, message: Incoming, notes: Incoming[]) {
    let usd = 0
    const wake: Wake = {
      ...message,
      notes,
      reply: (text, data) => this.send({ to: message.from.startsWith('person:') ? [] : `@${message.from}`, message: text, data, conversation: message.conversation }),
      spent: amount => void (usd += amount),
    }
    await this.receipt({ ref: message.ref, status: 'started' })
    const failure = await this.handling.run(message, async () => {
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
  private async open({ mode: _, correction, ...entry }: Mail): Promise<Incoming | undefined> {
    const message = await this.read(entry.ref)
    if (!message) return
    const { text, data } = message
    if (!correction) return { ...entry, text, data }
    const [claim, ...yours] = await Promise.all([correction.of, ...correction.yours].map(ref => this.read(ref)))
    const detail: Correction = { ref: correction.of, from: correction.from, claim: claim?.text ?? '', reason: text, yours: yours.filter(m => m !== undefined).map(({ ref, to, text }) => ({ ref, to, text })) }
    return { ...entry, data, text: inFull(detail, this.name), correction: detail }
  }

  private async read(ref: string) {
    const [partitionId, offset] = ref.split('-') as [string, string]
    const { records } = await this.renewing(access => fetchPage(access, 'board', { partitionId, offset, maxRecords: '1' }))
    const record = records.find(r => r.offset === Number(offset))
    if (!record) return
    const { text = '', data = {}, to = [] } = record.value?.data ?? {}
    return { ref, text, data, to } as { ref: string; text: string; data: Record<string, unknown>; to: string[] }
  }

  private receipt = (receipt: { ref: string; status: 'started' | 'done' | 'failed'; usd?: number; error?: string }) =>
    this.renewing(access => produce(access, 'receipts', this.name, receipt))

  private renew = async () => void (this.grant = await this.join())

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

/** A handler that only reads `text`, like most prompts, still learns what was wrong and what it said because of it. */
const inFull = ({ from, claim, reason, yours }: Correction, me: string) => [
  `Correction. This was wrong, and written by ${from === me ? 'you' : from}: "${claim}"`,
  `What is true: ${reason}`,
  ...yours.map(({ to, text }) => `Because of it you wrote${to.length > 0 ? ` to ${to.join(' ')}` : ''}: "${text}"`),
].join('\n')

async function call<T>(url: string, path: string, credential: string, body?: unknown): Promise<T> {
  const response = await fetch(url + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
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
