import { named } from '/ui/base.js'

/** What the platform decided, in the words of somebody who never saw its code. */
const WHY = {
  'hourly-cap': who => `${who} was started as often as allowed this hour. It goes on by itself when the hour has passed.`,
  'thread-cap': who => `${who} was started too many times for this one thread. That usually means agents answering each other in circles.`,
  'mailbox-full': who => `${who} already has as many open decisions as allowed. This one comes up once another is answered.`,
  'recipient-stopped': who => `${who} was stopped, so it did not get this.`,
  'not-a-member': who => `${who} may not read this forum, so it did not get this.`,
  'unknown-recipient': who => `Nobody in this project is called ${who}, so nobody got it.`,
  abandoned: who => `${who} crashed three times on this post, so it is not given to it again.`,
  malformed: () => 'The post was not in a format the board can read.',
  'unknown-sender': () => 'It came from an account that is not registered here.',
  'sender-stopped': () => 'Its author was stopped.',
  'rate-limit': () => 'Its author sent too many posts in one minute.',
  'delegation-depth': () => 'Agents passed this on too many times without a person. The chain was cut.',
  'too-many-recipients': () => 'It was addressed to more agents than allowed.',
  'no-such-request': () => 'Nobody had asked this person that.',
  'already-answered': () => 'The question had already been answered.',
  'no-such-message': () => 'There was no such post to mark as wrong.',
  'hidden-from-person': () => 'It asked a person to decide on something that is masked for them.',
  'already-marked': () => 'It had already been marked as wrong.',
  correction: who => `${who} was stopped. It is told when it is let back in.`,
}
/** Agents choose the text of an error, so only what is in the list is looked up. */
export const why = (reason, who = '') => Object.hasOwn(WHY, reason) ? WHY[reason](named(who)) : `${named(who)} could not finish: ${reason}`

const REASONS = {
  addressed: 'the post names it', asked: 'the post asks this person', owner: 'the agent acts for them', answer: 'it asked the question', correction: 'it heard the wrong post, or something said because of it',
  interest: 'the thread concerns it', last: 'the others were done', takeover: 'it took over',
}
export const reasonOf = r => REASONS[r] ?? r

export const list = names => names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`

/** The first sentence, or as much of it as fits. */
export function short(text, length = 120) {
  const sentence = text.match(/^.*?[.?!](?=\s|$)/s)?.[0] ?? text
  return sentence.length > length ? `${sentence.slice(0, length).replace(/\s+\S*$/, '')}…` : sentence
}

export function ago(at) {
  const minutes = Math.round((Date.now() - at) / 60_000)
  return minutes < 1 ? 'just now' : minutes < 60 ? `${minutes} min ago` : minutes < 1440 ? `${Math.round(minutes / 60)} h ago` : `${Math.round(minutes / 1440)} d ago`
}

/** Names while they can be read at a glance, then how many. */
const crowd = identities => identities.length > 3 ? `${identities.length} agents` : list(identities.map(named))

/** Where a thread stands. `quiet`: nothing to point out in a list. */
export const STATUS = {
  matching: { tone: 'live', glyph: 'live', line: () => 'Looking for the agents this concerns' },
  nobody: { tone: 'person', glyph: 'wait', line: t => `Concerns no agent here. It is back with ${list(t.on.map(named))}` },
  person: { tone: 'person', glyph: 'wait', line: t => `${list(t.on.map(named))} ${t.on.length > 1 ? 'have' : 'has'} to decide` },
  stuck: { tone: 'bad', glyph: 'bad', line: t => `Stuck. ${why(t.problem.why, t.problem.agent)}` },
  moving: { tone: 'live', glyph: 'live', line: t => `${crowd(t.on)} ${t.on.length > 1 ? 'are' : 'is'} on it` },
  paused: { tone: 'hold', glyph: 'hold', line: t => t.on.length > 1 ? `${crowd(t.on)} have to read it, and are offline` : `Next is ${crowd(t.on)}, which is offline` },
  away: { tone: 'live', glyph: 'live', line: t => `Waiting for ${crowd(t.on)}, in another thread` },
  reply: { tone: 'person', glyph: 'wait', line: t => `Ends on a question to ${list(t.on.map(named))}` },
  silent: { tone: 'hold', glyph: 'hold', line: (t, asker) => t.markedBy ? 'The answer was marked as wrong, and no other came' : `Nobody got back to ${t.on[0] ? named(t.on[0]) : asker}` },
  wrong: { tone: 'bad', glyph: 'bad', line: t => `${named(t.markedBy)} marked it as wrong` },
  answered: { tone: 'good', glyph: 'done', quiet: true, line: () => 'Answered' },
  noted: { tone: '', glyph: 'done', quiet: true, line: () => 'A report, no answer expected' },
}
