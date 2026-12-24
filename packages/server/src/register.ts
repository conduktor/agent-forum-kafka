import { isPerson } from './people.ts'
import type { Desk } from './policy.ts'

/** An amount, or a list of things by name. */
export type What = number | string[]
export const sizeOf = (what: What): number => (typeof what === 'number' ? what : what.length)

/**
 * One request at a desk, and where it got to. A thread at the counter is one request, so its thread names it.
 * open: its keeper has it. line: it waits for something to come back. asked: the owner of the desk has to decide, and nobody
 * else can get it meanwhile. held: given. refused, returned, withdrawn by who asked: over.
 */
export type Entry = {
  desk: string
  project: string
  thread: string
  /** The post that asks. */
  ref: string
  from: string
  wants: What
  status: 'open' | 'line' | 'asked' | 'held' | 'refused' | 'returned' | 'withdrawn'
  /** What was given, and who by: the keeper itself, or the person who allowed it. */
  what?: What
  by?: string
  /** The post that gave it: the ticket of whoever got it. */
  gift?: string
  /** Since when it was handed over for good. Only the owner of the desk can take it back from then on. */
  used?: number
  /** When it was asked, and since when it is where it is. */
  at: number
  since: number
  /** Called out of the line: something came back. */
  called?: true
  /** How many times its keeper promised what is not there, and whether it has to look again. */
  missed?: number
  retry?: true
}

/** How long the line waits for the answer to the one that was called. */
const CALL_MS = 120_000

const idOf = ({ project, thread }: Pick<Entry, 'project' | 'thread'>) => `${project}/${thread}`
const isTaken = ({ status }: Entry) => status === 'held' || status === 'asked'
/** Amounts have decimals, and 0.1 + 0.2 must not be more than 0.3. */
const round = (amount: number) => Math.round(amount * 1e6) / 1e6
const sum = (entries: Entry[]) => round(entries.reduce((n, e) => n + sizeOf(e.what!), 0))

/** Who has what, at every desk of the company. Folded from one topic, in the order in which it was decided. */
export class Register {
  private readonly desks = new Map<string, Map<string, Entry>>()
  private readonly freedAt = new Map<string, number>()

  apply(entry: Entry) {
    const entries = this.desks.get(entry.desk) ?? new Map<string, Entry>()
    this.desks.set(entry.desk, entries)
    const before = entries.get(idOf(entry))
    if (before && isTaken(before) && !isTaken(entry)) this.freed(entry.desk, entry.since)
    entries.set(idOf(entry), entry)
  }

  /** There is more to give than before: those in the line are called again. */
  freed = (desk: string, at: number) => void this.freedAt.set(desk, Math.max(at, this.freedAt.get(desk) ?? 0))

  /** Oldest request first. */
  entries = (desk: string): Entry[] => [...(this.desks.get(desk)?.values() ?? [])].sort((a, b) => a.at - b.at)

  private others = (desk: Desk, but?: Pick<Entry, 'project' | 'thread'>) => this.entries(desk.name).filter(e => isTaken(e) && (!but || idOf(e) !== idOf(but)))

  /** What can still be given. `but`: a request, whose own part does not count. */
  left(desk: Desk, but?: Pick<Entry, 'project' | 'thread'>): What {
    const taken = this.others(desk, but)
    if (typeof desk.holds === 'number') return Math.max(0, round(desk.holds - sum(taken)))
    // The policy can spell it in another way than when it was given
    const gone = new Set(taken.flatMap(e => e.what as string[]).map(thing => thing.toLowerCase()))
    return desk.holds.filter(thing => !gone.has(thing.toLowerCase()))
  }

  /** Whether the keeper may give this much without its owner: what the project already got that way counts. */
  isAlone(desk: Desk, entry: Entry, what: What): boolean {
    const alone = this.others(desk, entry).filter(e => e.project === entry.project && e.by && !isPerson(e.by))
    return round(sum(alone) + sizeOf(what)) <= desk.alone
  }

  /**
   * What is given, in the words of the policy, if it is there and not more than was asked. A model writes "Monday Morning"
   * for "monday morning", and promises what is gone.
   */
  fits(desk: Desk, entry: Entry, what: What): What | undefined {
    const left = this.left(desk, entry)
    if (typeof left === 'number') return typeof what === 'number' && what > 0 && what <= left && what <= sizeOf(entry.wants) ? round(what) : undefined
    if (typeof what === 'number') return
    const things = what.map(name => left.find(thing => thing.toLowerCase() === name.trim().toLowerCase()))
    if (things.length === 0 || things.includes(undefined) || new Set(things).size < things.length || things.length > sizeOf(entry.wants)) return
    return things as string[]
  }

  /**
   * The first in the line that was not called since something came back. One at a time, or all would be promised the same
   * thing. But a keeper that does not answer for one of them does not hold up the others for ever.
   */
  next({ name, serves }: Desk, now: number): Entry | undefined {
    const entries = this.entries(name).filter(e => serves.includes(e.project)), freedAt = this.freedAt.get(name) ?? 0
    if (entries.some(e => e.status === 'open' && e.called && now - e.since < CALL_MS)) return
    return entries.find(e => e.status === 'line' && e.since < freedAt)
  }
}
