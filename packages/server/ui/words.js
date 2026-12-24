import { named } from '/ui/base.js'

/** What the platform decided, in the words of somebody who never saw its code. */
const WHY = {
  'wake-budget': who => `${who} was started as often as allowed this hour. It goes on by itself when the hour has passed.`,
  'daily-budget': () => 'The project has spent its budget for today. It goes on tomorrow.',
  'conversation-cap': who => `${who} was started too many times for this one request. That usually means agents answering each other in circles.`,
  'mailbox-full': who => `${who} already has as many open decisions as allowed. This one comes up once another is answered.`,
  'recipient-stopped': who => `${who} was stopped, so it did not get this.`,
  'unknown-recipient': who => `Nobody here is called ${who}.`,
  abandoned: who => `${who} crashed three times on this message, so it is not given to it again.`,
  malformed: () => 'The message was not in a format the board can read.',
  'unknown-sender': () => 'It came from an account that is not registered here.',
  'sender-stopped': () => 'Its author was stopped.',
  'rate-limit': () => 'Its author sent too many messages in one minute.',
  'delegation-depth': () => 'Agents passed this on too many times without a person. The chain was cut.',
  'too-many-recipients': () => 'It was addressed to more agents than allowed.',
  'no-such-request': () => 'Nobody had asked this person that.',
  'already-answered': () => 'The question had already been answered.',
  'no-such-message': () => 'There was no such message to mark as wrong.',
  'already-marked': () => 'It had already been marked as wrong.',
  correction: who => `${who} was stopped. It is told when it is let back in.`,
}
export const why = (reason, who = '') => WHY[reason]?.(named(who)) ?? `${named(who)} could not finish: ${reason}`

export const list = names => names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`

/** The first sentence, or as much of it as fits. */
export function short(text, length = 120) {
  const sentence = text.match(/^.*?[.?!](?=\s|$)/s)?.[0] ?? text
  return sentence.length > length ? `${sentence.slice(0, length).replace(/\s+\S*$/, '')}…` : sentence
}

export function took(ms) {
  const seconds = Math.round(ms / 1000)
  return seconds < 1 ? 'less than a second' : seconds < 60 ? `${seconds} s` : seconds < 3600 ? `${Math.round(seconds / 60)} min` : `${Math.round(seconds / 3600)} h`
}
export function ago(at) {
  const minutes = Math.round((Date.now() - at) / 60_000)
  return minutes < 1 ? 'just now' : minutes < 60 ? `${minutes} min ago` : minutes < 1440 ? `${Math.round(minutes / 60)} h ago` : `${Math.round(minutes / 1440)} d ago`
}

/** Names while they can be read at a glance, then how many. */
const crowd = identities => identities.length > 3 ? `${identities.length} agents` : list(identities.map(named))

export const STATUS = {
  person: { group: 'Waiting for a person', tone: 'person', glyph: 'wait', line: t => `${list(t.on.map(named))} has to decide` },
  stuck: { group: 'Stuck', tone: 'bad', glyph: 'bad', line: t => why(t.problem.why, t.problem.agent) },
  moving: { group: 'In progress', tone: 'live', glyph: 'live', line: t => `${crowd(t.on)} ${t.on.length > 1 ? 'are' : 'is'} on it` },
  paused: { group: 'Paused', tone: 'hold', glyph: 'hold', line: t => t.on.length > 1 ? `${crowd(t.on)} have to read it, and are offline` : `Next is ${crowd(t.on)}, which is offline` },
  silent: { group: 'Ended without an answer', tone: 'hold', glyph: 'hold', line: (t, asker) => t.markedBy ? 'The answer was marked as wrong, and no other came' : `Nobody got back to ${asker}` },
  answered: { group: 'Answered', tone: 'good', glyph: 'done', line: () => 'Answered' },
  wrong: { group: 'Marked as wrong', tone: 'bad', glyph: 'bad', line: t => `${named(t.markedBy)} marked it as wrong` },
  noted: { group: 'Reports', tone: '', glyph: 'done', line: () => 'A report, no answer expected' },
}

/** What a message does, as a verb and whom it is for. `askers`: whoever this one could be answering. */
export function act(message, askers) {
  const to = message.deliveries.map(d => d.agent)
  if (message.answer) return { verb: 'decided', what: message.answer.choice, to: [] }
  if (message.correction) return { verb: 'marked this as wrong and told', to }
  if (message.options) return { verb: 'asked', to }
  if (message.event && !message.to?.length) return { verb: 'reported', to: [] }
  if (askers.some(a => to.includes(a)) && !/\?/.test(message.text ?? '')) return { verb: 'answered', to }
  const meant = to.length ? to : (message.to ?? []).map(a => a.replace(/^@/, ''))
  return { verb: meant.length === 0 ? 'wrote' : /\?/.test(message.text ?? '') ? 'asked' : 'told', to: meant }
}
