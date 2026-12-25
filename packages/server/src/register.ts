import type { Limit, Matter, Role } from './policy.ts'
import { matterOf } from './policy.ts'

/** An amount, or a list of things by name. */
export type What = number | string[]
export const sizeOf = (what: What | undefined): number => (what === undefined ? 0 : typeof what === 'number' ? what : what.length)

/**
 * One request to a role, and where it got to. A thread where one asks a role is one request, so its thread names it.
 * open: the agent of `stands` has it. asked: its person has to decide. line: it waits for something to come back. held: yes,
 * it was given. refused, returned, withdrawn by who asked: over.
 */
export type Entry = {
  /** The role one asked. What there is only so much of is counted there, however far up it is decided. */
  role: string
  /** The role that has to answer now, or that did. */
  stands: string
  /** What it is about, as the policy of the role calls it. Without it, a question that no rule covers. */
  matter?: string
  project: string
  thread: string
  /** The post that asks. */
  ref: string
  /** The post that brought it to where it stands: the one that asks, or the one of who could not decide it. */
  turn: string
  from: string
  /** How much, or which. Neither for a yes, nor for a choice between `options`. */
  wants?: What
  options?: string[]
  /** Those it went past, in that order, and why: whoever has to decide sees why it came to them. */
  passed?: Passed[]
  status: 'open' | 'line' | 'asked' | 'held' | 'refused' | 'returned' | 'withdrawn'
  /** What is given, or kept aside until somebody above allows it. */
  what?: What
  choice?: string
  /** Who settled it: an agent alone, or a person. */
  by?: string
  /** The post that gave it: the ticket of whoever got it. */
  gift?: string
  /** Since when it was handed over for good. Only a person of the role can take it back from then on. */
  used?: number
  /** When it was asked, and since when it is where it is. */
  at: number
  since: number
  /** Called out of the line: something came back. */
  called?: true
  /** How many times an agent promised what is not there, and whether it has to look again. */
  missed?: number
  retry?: true
}

/**
 * limit: it is over what they may allow. raised: they did not know, or left it to the next one. refused: an agent said no, and the
 * person who asked wants to hear it from a person. silent: they read it and did not settle it. stopped, left: they are not there
 * any more. absent: another agent has its name here. vacant: nobody held the role.
 */
export type Passed = { role: string; to: 'agent' | 'person'; who?: string; why: 'limit' | 'raised' | 'refused' | 'silent' | 'stopped' | 'left' | 'absent' | 'vacant' }

/** How many times an agent may promise what is not there. */
export const TRIES = 3
/** How long the line waits for the answer to the one that was called. */
const CALL_MS = 120_000

const idOf = ({ project, thread }: Pick<Entry, 'project' | 'thread'>) => `${project}/${thread}`
export const isPending = ({ status }: Pick<Entry, 'status'>) => status === 'open' || status === 'line' || status === 'asked'
/** Given, or kept aside for whoever has to allow it. */
export const isTaken = ({ status, what }: Entry) => status === 'held' || ((status === 'asked' || status === 'open') && what !== undefined)
/** Amounts have decimals, and 0.1 + 0.2 must not be more than 0.3. */
const round = (amount: number) => Math.round(amount * 1e6) / 1e6
const sum = (entries: Entry[]) => round(entries.reduce((n, e) => n + sizeOf(e.what), 0))

/** When the day, the week or the month began, in UTC. */
export function startOf(per: Matter['per'], now: number): number {
  if (!per) return 0
  const day = new Date(now)
  day.setUTCHours(0, 0, 0, 0)
  if (per === 'week') day.setUTCDate(day.getUTCDate() - ((day.getUTCDay() + 6) % 7))
  if (per === 'month') day.setUTCDate(1)
  return day.getTime()
}
/** What is kept aside counts for as long as it is. */
const counts = (per: Matter['per'], now: number) => (e: Entry) => isTaken(e) && (e.status !== 'held' || e.since >= startOf(per, now))

/** Who got what from every role of the company. Folded from one topic, in the order in which it was decided. */
export class Register {
  private readonly roles = new Map<string, Map<string, Entry>>()
  private readonly freedAt = new Map<string, number>()

  apply(entry: Entry) {
    const entries = this.roles.get(entry.role) ?? new Map<string, Entry>()
    this.roles.set(entry.role, entries)
    const before = entries.get(idOf(entry))
    if (before && isTaken(before) && (!isTaken(entry) || sizeOf(entry.what) < sizeOf(before.what))) this.freed(entry.role, entry.since, entry.matter)
    entries.set(idOf(entry), entry)
  }

  /** There is more to give than before: those in the line are called again. Without a matter, of everything. */
  freed(role: string, at: number, matter = '') {
    const key = `${role}/${matter}`
    this.freedAt.set(key, Math.max(at, this.freedAt.get(key) ?? 0))
  }

  private lastFreed = (role: Role, matter: string | undefined, now: number) => Math.max(this.freedAt.get(`${role.name}/`) ?? 0, this.freedAt.get(`${role.name}/${matter ?? ''}`) ?? 0, startOf(matterOf(role, matter).per, now))
  /** Whether something came back since then. */
  cameBack = (role: Role, { matter, since }: Entry, now: number): boolean => this.lastFreed(role, matter, now) > since

  /** Oldest request first. */
  entries = (role: string): Entry[] => [...(this.roles.get(role)?.values() ?? [])].sort((a, b) => a.at - b.at)
  private all = () => [...this.roles.values()].flatMap(entries => [...entries.values()])

  /** What can still be given, or nothing when there is no end to it. `but`: a request, whose own part does not count. */
  left(role: Role, matter: string | undefined, now: number, but?: Pick<Entry, 'project' | 'thread'>): What | undefined {
    const { holds, per } = matterOf(role, matter)
    if (holds === undefined) return
    const taken = this.entries(role.name).filter(e => e.matter === matter && counts(per, now)(e) && (!but || idOf(e) !== idOf(but)))
    if (typeof holds === 'number') return Math.max(0, round(holds - sum(taken)))
    // The policy can spell it in another way than when it was given
    const gone = new Set(taken.flatMap(e => (Array.isArray(e.what) ? e.what : [])).map(thing => thing.toLowerCase()))
    return holds.filter(thing => !gone.has(thing.toLowerCase()))
  }

  /** How much of a matter was given for a role, to all projects. */
  given = ({ name, decides }: Role, matter: string, now: number): number => sum(this.entries(name).filter(e => e.status === 'held' && e.matter === matter && counts(decides[matter]?.per, now)(e)))

  /** How much of a matter somebody allowed this project by themselves, whatever role it was asked from. */
  allowed = (by: string, { project, matter }: Pick<Entry, 'project' | 'matter'>, per: Matter['per'], now: number, but?: Pick<Entry, 'project' | 'thread'>): number =>
    sum(this.all().filter(e => e.status === 'held' && e.by === by && e.project === project && e.matter === matter && counts(per, now)(e) && (!but || idOf(e) !== idOf(but))))

  /** Whether somebody may allow this much without anybody else: what they already allowed this project counts. */
  mayAllow(by: string, limit: Limit, entry: Entry, what: What | undefined, per: Matter['per'], now: number): boolean {
    if (typeof limit === 'string') return limit === 'always'
    return round(this.allowed(by, entry, per, now, entry) + sizeOf(what)) <= limit
  }

  /**
   * What is given, in the words of the policy, if it is there and not more than was asked. A model writes "Monday Morning"
   * for "monday morning", and promises what is gone.
   */
  fits(role: Role, entry: Entry, what: What, now: number): What | undefined {
    const left = this.left(role, entry.matter, now, entry), most = sizeOf(entry.wants)
    if (left === undefined || typeof left === 'number') return typeof what === 'number' && what > 0 && what <= (left ?? Infinity) && what <= most ? round(what) : undefined
    if (typeof what === 'number') return
    const things = what.map(name => left.find(thing => thing.toLowerCase() === name.trim().toLowerCase()))
    if (things.length === 0 || things.includes(undefined) || new Set(things).size < things.length || things.length > most) return
    return things as string[]
  }

  /** Whether there is that much of it at all, also when it is all taken for now. What never was there is not worth waiting for. */
  exists(role: Role, { matter, wants }: Entry): boolean {
    const { holds } = matterOf(role, matter)
    if (holds === undefined || wants === undefined) return true
    if (Array.isArray(wants)) return Array.isArray(holds) && wants.every(thing => holds.some(h => h.toLowerCase() === thing.toLowerCase()))
    return wants <= sizeOf(holds)
  }

  /** All that was asked for, if it is there. Of things that were not named, the first ones. */
  whole(role: Role, entry: Entry, now: number): What | undefined {
    if (entry.what !== undefined || entry.wants === undefined) return entry.what
    const left = this.left(role, entry.matter, now, entry)
    if (!Array.isArray(left) || Array.isArray(entry.wants)) return this.fits(role, entry, entry.wants, now)
    return left.length >= entry.wants ? left.slice(0, entry.wants) : undefined
  }

  /**
   * The first in the line that was not called since something came back. One at a time, or all would be promised the same
   * thing. But an agent that does not answer for one of them does not hold up the others for ever.
   */
  next(role: Role, matter: string | undefined, now: number, serves: (project: string) => boolean): Entry | undefined {
    const entries = this.entries(role.name).filter(e => e.matter === matter && serves(e.project))
    const freedAt = this.lastFreed(role, matter, now)
    if (entries.some(e => e.status === 'open' && e.called && now - e.since < CALL_MS)) return
    return entries.find(e => e.status === 'line' && e.since < freedAt)
  }
}
