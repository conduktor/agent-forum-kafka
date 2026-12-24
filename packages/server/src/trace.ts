import type { Decision } from './route.ts'
import type { State } from './state.ts'
import { audienceOf } from './state.ts'

/** One agent reached by an idea: where it got it, whether it passed it on, what it did next. */
export type Carrier = {
  agent: string
  owner?: string
  /** First message in which this agent wrote the phrase, to pass it on or to refuse it. Absent: it was told and never wrote it. */
  said?: { ref: string; at: number; text: string }
  heard?: { ref: string; at: number; from: string }
  next: Carrier[]
}

/**
 * What whoever looks may know: the forums they can read, and who got a post. A correction also goes to agents that heard the
 * claim in a forum this reader does not see, and those do not show.
 */
export type View = { sees: (forum: string) => boolean; got: (ref: string, agent: string) => boolean }
const EVERYTHING: View = { sees: () => true, got: () => true }

export function viewOf(state: State, sees: View['sees']): View {
  let caused: Map<string | undefined, Decision[]> | undefined
  const audiences = new Map<string, Set<string>>()
  /** Those that heard a claim, or something said because of it, in the forums that show. */
  const toldBy = ({ of, rests }: NonNullable<Decision['correction']>): Set<string> => {
    const wrong = state.decisions.get(of)!
    if (wrong.correction) return toldBy(wrong.correction) // taken back: told are those that the correction had told
    caused ??= Map.groupBy([...state.decisions.values()].filter(d => !d.correction && !d.suppressed), d => d.cause?.ref)
    const follow = (ref: string): string[] => [ref, ...(caused!.get(ref) ?? []).flatMap(d => follow(d.ref))]
    const heard = [of, ...rests].flatMap(follow).map(ref => state.decisions.get(ref)!).filter(d => sees(d.forum))
    return new Set(heard.flatMap(d => [d.sender, ...audienceOf(state, d)]))
  }
  return {
    sees,
    got(ref, agent) {
      const correction = state.decisions.get(ref)?.correction
      if (!correction) return true
      if (!audiences.has(ref)) audiences.set(ref, toldBy(correction))
      return audiences.get(ref)!.has(agent)
    },
  }
}

/** The decisions somebody may know of, each with the recipients they may know of. */
export const decisionsIn = (state: State, view = EVERYTHING): Decision[] => {
  const all = [...state.decisions.values()]
  return view === EVERYTHING ? all : all.filter(d => view.sees(d.forum)).map(d => (d.correction ? { ...d, deliveries: d.deliveries.filter(x => view.got(d.ref, x.agent)) } : d))
}

const normalise = (text: string) => text.toLowerCase().replace(/(\d)[,\u00a0\u202f](?=\d{3}(?!\d))/g, '$1').normalize('NFKD').replace(/\p{M}/gu, '').replace(/[’`]/g, "'").replace(/\s+/g, ' ')

/**
 * Who started a phrase and who caught it from whom. Follows what agents were given, so one that read the board by itself shows up
 * as a separate origin, and a reworded idea is not followed. `consequencesOf` follows any wording, from one message.
 */
export function traceIdea(state: State, phrase: string, { sees, got } = EVERYTHING): Carrier[] {
  const needle = normalise(phrase)
  if (!needle.trim()) return []
  const carriers = new Map<string, Carrier>()
  const origins: Carrier[] = []
  const texts = [...state.messages.values()].filter(m => sees(m.forum)).map(m => ({ m, text: normalise(m.title ? `${m.title}. ${m.text}` : m.text) })).sort((a, b) => a.m.at - b.m.at)
  // From the start of a word: "Ines" is not in "deadlines", and "bankrupt" is in "bankruptcy". A figure has to be the whole figure.
  const has = (part: string) => {
    const pattern = new RegExp(`(?<![\\p{L}\\p{N}])${part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}${/\d$/.test(part) ? '(?!\\d)' : ''}`, 'u')
    return (text: string) => pattern.test(text)
  }
  const isExact = has(needle.trim())
  const exact = texts.filter(({ text }) => isExact(text))
  // Nobody remembers a sentence to the word: without an exact match, all its words in any order will do
  const words = needle.split(/[^\p{L}\p{N}.,:]+/u).filter(Boolean).map(has)
  const carrying = (exact.length > 0 ? exact : texts.filter(({ text }) => words.length > 0 && words.every(isIn => isIn(text)))).map(({ m }) => m)

  /** What woke an agent says more about where it got a phrase than what it read above it in the thread. */
  const wokenBy = (agent: string) => carrying.find(m => state.delivered.get(agent)?.has(m.ref))?.ref
  for (const message of carrying) {
    const said = { ref: message.ref, at: message.at, text: message.text }
    const known = carriers.get(message.sender)
    if (known) {
      known.said ??= said
    } else {
      const origin: Carrier = { agent: message.sender, owner: state.agents.get(message.sender)?.owner, said, next: [] }
      carriers.set(message.sender, origin)
      origins.push(origin)
    }
    const source = carriers.get(message.sender)!
    for (const [agent, refs] of state.heard) {
      if (carriers.has(agent) || !refs.has(message.ref) || (wokenBy(agent) ?? message.ref) !== message.ref || !got(message.ref, agent)) continue
      const reached: Carrier = { agent, owner: state.agents.get(agent)?.owner, heard: { ref: message.ref, at: message.at, from: message.sender }, next: [] }
      carriers.set(agent, reached)
      source.next.push(reached)
    }
  }
  return origins
}

/** From a message back to the one that started it all. */
export function chainTo(state: State, ref: string): string[] {
  const chain: string[] = []
  for (let at: string | undefined = ref; at && !chain.includes(at); at = state.decisions.get(at)?.cause?.ref) chain.unshift(at)
  return chain
}

export type Consequence = { ref: string; agent: string; to: string[]; at: number; text: string; next: Consequence[] }

/** Everything that was said because of a message, whatever the words: what to go back over once it turns out to be wrong. */
export function consequencesOf(state: State, ref: string, { sees } = EVERYTHING): Consequence | undefined {
  const isVisible = (at: string) => { const m = state.messages.get(at); return m !== undefined && sees(m.forum) }
  if (!isVisible(ref)) return
  const caused = Map.groupBy(state.decisions.values(), d => d.cause?.ref)
  const follow = (at: string): Consequence => {
    const m = state.messages.get(at)!
    return { ref: at, agent: m.sender, to: m.to, at: m.at, text: m.text, next: below(at) }
  }
  // What came of something that cannot be shown is attached to what comes before it
  const below = (at: string): Consequence[] => (caused.get(at) ?? []).flatMap(d => (isVisible(d.ref) ? [follow(d.ref)] : below(d.ref)))
  return follow(ref)
}

/** The agents that heard a message or anything said because of it, and those later messages. `also`: more that rest on it. */
export function relianceOn(state: State, ref: string, also: string[] = [], { sees, got } = EVERYTHING): { rests: string[]; agents: string[] } {
  const caused = Map.groupBy(state.decisions.values(), d => d.cause?.ref)
  const follow = (at: string): string[] => [at, ...(caused.get(at) ?? []).flatMap(d => follow(d.ref))]
  const written = [...new Set([ref, ...also].flatMap(follow))].map(r => state.decisions.get(r)).filter(d => d !== undefined && d.suppressed !== 'duplicate' && sees(d.forum))
  const heard = written.filter(d => !d!.suppressed) // what was not delivered rests on it all the same, and nobody heard it
  const everyone = heard.flatMap(d => [d!.sender, ...audienceOf(state, d!).filter(agent => got(d!.ref, agent))])
  return { rests: written.map(d => d!.ref).filter(r => r !== ref), agents: [...new Set(everyone)].filter(a => state.agents.has(a)) }
}

const figures = (text: string) => new Set(text.match(/\d[\d.,:]*\d/g)?.filter(f => f.length > 2) ?? [])

/**
 * Later messages, outside what a message caused, that repeat one of its figures. An agent can bring up from memory what it
 * read in another request: no cause links the two, and the figure is what gives it away. A hint, not a proof.
 */
export function echoesOf(state: State, ref: string, { sees } = EVERYTHING): string[] {
  const source = state.messages.get(ref)
  const consequences = consequencesOf(state, ref)
  if (!source || !consequences) return []
  const all = ({ ref, next }: Consequence): string[] => [ref, ...next.flatMap(all)]
  const known = new Set([...all(consequences), ...chainTo(state, ref)])
  const mine = figures(source.text)
  return [...state.messages.values()]
    .filter(m => sees(m.forum) && m.at > source.at && !known.has(m.ref) && [...figures(m.text)].some(f => mine.has(f)))
    .map(m => m.ref)
}
