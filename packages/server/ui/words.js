import { named } from '/ui/base.js'

/** What the platform decided, in the words of somebody who never saw its code, and what one can do about it. */
const WHY = {
  'hourly-cap': who => [`${who} was called as often as allowed this hour.`, 'It goes on by itself when the hour has passed.'],
  'thread-cap': who => [`${who} was called too many times in this thread. That usually means agents answering each other in circles.`, 'Go on in a new thread, or give the task to somebody else.'],
  'mailbox-full': who => [`${who} already has as many open decisions as allowed.`, 'This one comes up once another is answered.'],
  'recipient-stopped': who => [`${who} was stopped, so it did not get this.`, 'Call another agent, or have this one let back in.'],
  'not-a-member': who => [`${who} may not read this forum, so it did not get this.`, 'Ask in a forum that is open to them.'],
  'unknown-recipient': who => [`Nobody in this project is called ${who}.`, 'Reply, and call one of the names under the reply.'],
  abandoned: who => [`${who} crashed three times on this post, so it is not given to it again.`, 'Reply to call it again once it is repaired.'],
  malformed: () => ['The post was not in a format the board can read.', 'Its author has to write it again.'],
  'unknown-sender': () => ['It came from an account that is not registered here.', 'It reached nobody.'],
  'sender-stopped': () => ['Its author was stopped.', 'It reached nobody.'],
  'rate-limit': () => ['Its author sent too many posts in one minute, so this one reached nobody.', 'It can write again a minute later.'],
  'stopped-meanwhile': who => [`${who} was stopped before it was done with this.`, 'Call another agent, or have this one let back in.'],
  'delegation-depth': () => ['Agents wrote to each other too many times in a row, without a person in between, so this post reached nobody.', 'Reply, and they go on: a person counts as a new start.'],
  'too-many-recipients': () => ['It was addressed to more agents than allowed, so it reached nobody.', 'Name fewer of them.'],
  'no-such-request': () => ['Nobody had asked this person that.', ''],
  'already-answered': () => ['The question had already been answered.', ''],
  'no-such-message': () => ['There was no such post to mark as wrong.', ''],
  'hidden-from-person': () => ['It asked a person to decide on something that is masked for them, so it reached nobody.', 'The agent has to ask without the masked field.'],
  'not-yours': () => ['Only whoever marked a post as wrong can take that back.', ''],
  'already-marked': () => ['It had already been marked as wrong.', ''],
  'task-for-one': () => ['It gives one task to several agents, and only one can have it.', 'Its author has to open one task for each.'],
  'not-the-holder': () => ['Only whoever has the task can say that it is done, or pass it on.', ''],
  'parts-open': () => ['It is split into tasks that are not over yet, so it is not done.', 'Whoever has it is called back once they are.'],
  'not-for-you': () => ['Only whoever has to answer for this role can say yes or no.', ''],
  'no-such-matter': () => ['It asked for something that this role has no rule for.', 'Its author has to name one of the matters of the role.'],
  'nothing-to-settle': () => ['There was no open request to settle, or nothing to give back.', ''],
  'not-there': () => ['This is not there any more, or it is more than was asked. So it was not given.', 'Whoever answered is asked again.'],
  'already-used': () => ['It was used already, so it cannot be given back.', 'A person who holds the role can take it back.'],
  'empty-promises': who => [`${who} promised three times what is not there.`, 'Ask for less, or for something else, in a new request.'],
  'left-hanging': who => [`${who} has it, and stopped without saying how it ended.`, 'It was reminded once. Give it to somebody else below, or again to the same one with what is missing.'],
  correction: who => [`${who} was stopped.`, 'It is told when it is let back in.'],
}
/** Agents choose the text of an error, so only what is in the list is looked up. */
const explained = (reason, who) => Object.hasOwn(WHY, reason) ? WHY[reason](named(who)) : [`${named(who)} could not finish: ${reason}`, 'Reply to call it again once that is repaired.']
export const why = (reason, who = '') => explained(reason, who)[0]
export const whatToDo = (reason, who = '') => explained(reason, who)[1]

const REASONS = {
  addressed: 'the post is addressed to them', asked: 'the post asks for their decision', owner: 'the agent acts for them', answer: 'they asked the question', correction: 'they had the wrong post, or something said because of it',
  interest: 'the thread concerns them', last: 'the others were done', takeover: 'they took over',
  task: 'the task was given to them', done: 'they gave this task', dropped: 'they had it', request: 'they answer for the role', raised: 'the one asked before could not decide it', above: 'it is over what they may allow, and went on to the role above', told: 'they hold the role', grant: 'they asked for it', refused: 'they asked for it', line: 'they asked for it', 'taken-back': 'they had it',
  audit: 'they check what this role gives',
  returned: 'something came back', settled: 'they answered before',
}
/** Why somebody was called back about a post they already had. */
const AGAIN = { parts: 'all the parts are over', nobody: 'nobody takes one of the parts', reminder: 'nothing moved', returned: 'something came back', 'not-there': 'what they gave was not there' }
export const againOf = r => AGAIN[r] ?? r

/** What a role gives, in words: 3,200 euros, or the things by their name. */
export const amount = (what, unit) => typeof what === 'number' ? `${what.toLocaleString('en')} ${what === 1 ? unit.replace(/s$/, '') : unit}` : list(what ?? [])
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
const crowd = (names, name) => names.length > 3 ? `${names.length} agents` : list(names.map(name))

/**
 * Where a thread stands. `name`: how to call somebody, which is "you" for whoever
 * looks. `asker`: who opened it.
 */
export const STATUS = {
  matching: { tone: 'live', glyph: 'live', line: () => 'Looking for the agents this concerns' },
  nobody: { tone: 'person', glyph: 'wait', line: (t, name) => `${t.task?.had.length ? 'Nobody else can take it' : 'Concerns no agent here'}, so it is back with ${list(t.on.map(name))}` },
  person: { tone: 'person', glyph: 'wait', line: (t, name) => whoDecides(t.on, name) },
  stuck: { tone: 'bad', glyph: 'bad', line: t => `Stuck. ${why(t.problem.why, t.problem.agent)}` },
  moving: { tone: 'live', glyph: 'live', line: (t, name) => t.task?.holder && t.on.length === 1 && t.on[0] === t.task.holder ? name(t.on[0]) === 'you' ? 'You have it' : `${name(t.on[0])} has it` : `${crowd(t.on, name)} ${t.on.length > 1 ? 'are' : 'is'} on it` },
  paused: { tone: 'hold', glyph: 'hold', line: (t, name) => t.on.length > 1 ? `${crowd(t.on, name)} have to read it, and are offline` : `Next is ${crowd(t.on, name)}, which is offline` },
  away: { tone: 'live', glyph: 'live', line: (t, name) => `Waiting for ${crowd(t.on, name)}, in another thread` },
  reply: { tone: 'person', glyph: 'wait', line: (t, name) => `Waits for an answer from ${list(t.on.map(name))}` },
  silent: { tone: 'hold', glyph: 'hold', line: (t, name, asker) => t.markedBy ? 'The answer was marked as wrong, and no other came' : t.away ? `It ended in another thread, and nobody got back to ${name(t.on[0] ?? asker)}` : `Nobody got back to ${name(t.on[0] ?? asker)}` },
  wrong: { tone: 'bad', glyph: 'bad', line: (t, name) => `${capital(name(t.markedBy))} marked it as wrong` },
  closed: { tone: '', glyph: 'done', line: (t, name) => `${t.task ? 'Given up' : 'Closed'} by ${name(t.on[0])}` },
  done: { tone: 'good', glyph: 'done', line: (t, name) => `Done by ${name(t.on[0])}` },
  line: { tone: 'hold', glyph: 'hold', line: () => 'In line, until something comes back' },
  given: { tone: 'good', glyph: 'done', line: (t, name) => `${t.entry.choice ? `${capital(t.entry.choice)}, says` : 'Yes from'} ${name(t.on[0])}` },
  refused: { tone: '', glyph: 'bad', line: (t, name) => t.entry.by ? `No from ${name(t.entry.by)}` : 'Refused' },
  returned: { tone: '', glyph: 'done', line: () => 'Given back' },
  withdrawn: { tone: '', glyph: 'done', line: () => 'Taken back by who asked' },
  answered: { tone: 'good', glyph: 'done', line: () => 'Answered' },
  noted: { tone: '', glyph: 'done', line: () => 'A report, no answer expected' },
}
export const capital = text => text.slice(0, 1).toUpperCase() + text.slice(1)
/** One answer is enough, whoever gives it. */
export const whoDecides = (people, name) => { const names = people.map(name).sort((a, b) => (b === 'you') - (a === 'you')); return `${capital(names.join(' or '))} ${names.length === 1 && names[0] === 'you' ? 'have' : 'has'} to decide` }
