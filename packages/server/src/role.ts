import { isPerson, personOf } from './people.ts'
import type { Policy, Role, Roles } from './policy.ts'
import { chainOf, matterOf, mayUse, roleOf, servesIn } from './policy.ts'
import type { Entry, Passed, Register, What } from './register.ts'
import { isPending, TRIES } from './register.ts'
import type { Body, Decision, Release } from './route.ts'
import { holdReason, SETTLED_MS } from './route.ts'
import type { Agent, Delivery, State } from './state.ts'
import { deliveryKey, isOngoing, MAX_ATTEMPTS, threadKey, wakesInLastHour } from './state.ts'

/** The roles of the company, which are not part of a project. */
export type Office = { roles: Roles; register: Register }
/** The role that one asks in this forum. */
export const roleAt = ({ roles }: Pick<Office, 'roles'>, project: string, forum: string): Role | undefined => {
  const role = roles.get(roleOf(forum) ?? '')
  return role && servesIn(roles, role, project) ? role : undefined
}

export const YES = 'approve'
export const NO = 'reject'
/** What a person answers when it is not for them to say either. */
export const UP = 'pass it up'
/** Who gets what a request asks for: its author, or whoever has the task it was for by now. */
export function applicantOf(state: State, { ref, from }: Entry): string {
  if (isPerson(from) || !state.decisions.has(ref)) return from // it asks right now
  for (let at: string | undefined = ref; at; at = state.decisions.get(at)?.cause?.ref) {
    const { forum, conversation } = state.decisions.get(at)!, task = state.tasks.get(threadKey(forum, conversation))
    // Only of one's own task: who was asked to get something for the task of another one gets it
    if (task) return isOngoing(state, task) && task.holder && task.had.some(h => h.agent === from) ? task.holder : from
  }
  return from
}

/** The post of the project that led to a request. One request can lead to another, such as the same for less. */
export function originOf(state: State, policy: Policy, ref: string): string | undefined {
  const isAsked = (forum: string) => policy.forums.some(f => f.name === forum && f.counter)
  let at = state.decisions.get(ref)?.cause?.ref
  while (at) {
    const { forum, conversation } = state.decisions.get(at)!
    if (!isAsked(forum)) return at
    at = state.decisions.get(state.threads.get(threadKey(forum, conversation))?.[0] ?? '')?.cause?.ref
  }
}

/** The agent that answers for a role here. Another one of the same name, which acts for somebody else, has no say. */
const agentOf = (state: State, role: Role): Agent | undefined => { const agent = state.agents.get(role.agent); return agent?.role === role.name ? agent : undefined }

type Stand = { role: Role; to: 'agent' | 'person'; who: string }
/** Who had it last, and why it goes on. */
type After = Pick<Stand, 'to'> & { role: string; why: Passed['why']; /** When that is not who holds the role by now. */ who?: string }
/** Everybody who can settle a request, in the order in which it reaches them: the agent of the role, its person, and then those of the role above. */
const standsOf = (roles: Roles, name: string): Stand[] => chainOf(roles, name).flatMap(role => [
  { role, to: 'agent' as const, who: role.agent }, ...(role.person ? [{ role, to: 'person' as const, who: personOf(role.person) }] : []),
])
const mayAllow = ({ register }: Office, { role, to, who }: Stand, entry: Entry, what: What | undefined, now: number): boolean => {
  const matter = matterOf(role, entry.matter)
  return register.mayAllow(who, matter[to], entry, what ?? entry.wants, matter.per, now)
}

/** The next one who may allow that much, and those it goes past. Nobody when `after` was the last one: the role at the top has a person who may always decide. */
function nextUp(state: State, office: Office, entry: Entry, after: Pick<After, 'role' | 'to'>, now: number): { next?: Stand; past: Passed[] } {
  const { roles } = office, all = standsOf(roles, entry.role), past: Passed[] = []
  const beyond = all.slice(all.findIndex(s => s.role.name === after.role && s.to === after.to) + 1)
  // The role it leaves, or goes past, without a person: whoever holds it next gets what waits
  const isVacant = (role: Role, to: Stand['to']) => to === 'agent' && !role.person && past.push({ role: role.name, to: 'person', why: 'vacant' })
  const left = roles.get(after.role)
  if (left && !left.person) isVacant(left, 'agent')
  for (const [i, stand] of beyond.entries()) {
    const { role, to, who } = stand, agent = to === 'agent' ? agentOf(state, role) : undefined
    const isThere = to === 'person' || (agent !== undefined && !agent.stopped)
    if (i === beyond.length - 1 || (isThere && mayAllow(office, stand, entry, entry.what, now))) return { next: stand, past }
    if (isThere) past.push({ role: role.name, to, who, why: 'limit' })
    isVacant(role, to)
  }
  return { past }
}

/** Who has the last word on a request after the agent it is with, or nobody when that agent may settle it. */
export function wordAfter(state: State, office: Office, entry: Entry, now: number): { role: string; who: string } | undefined {
  const at = office.roles.get(entry.stands), role = office.roles.get(entry.role)
  if (!at || !role || mayAllow(office, { role: at, to: 'agent', who: at.agent }, entry, entry.what ?? office.register.whole(role, entry, now), now)) return
  const { next } = nextUp(state, office, entry, { role: entry.stands, to: 'agent' }, now)
  return next && { role: next.role.name, who: next.who }
}

/** Where a request goes that somebody could not settle, or may not. The people it goes past are told. */
function climb(state: State, policy: Policy, office: Office, entry: Entry, { why, ...after }: After, turn: Pick<Decision, 'ref' | 'forum' | 'conversation'>, now: number): { entry: Entry; options?: string[]; deliveries: Delivery[]; to: Delivery } | undefined {
  const { next: stand, past } = nextUp(state, office, entry, after, now)
  if (!stand) return
  const { role, to, who } = stand, applicant = applicantOf(state, entry), before = office.roles.get(after.role)
  // Without a role before it, it starts again
  const last: Passed[] = before ? [{ role: before.name, to: after.to, why, who: after.who ?? (after.to === 'agent' ? before.agent : before.person && personOf(before.person)) }] : []
  const held = holdReason(state, policy, who, turn, now), reasons = [to === 'agent' ? 'raised' : 'asked']
  const next: Delivery = held && held !== 'thread-cap' ? { agent: who, reasons, mode: 'held', held } : { agent: who, reasons, mode: to === 'agent' ? 'wake' : 'mailbox' }
  const seen = past.flatMap(p => (p.to === 'person' && p.who ? [p.who] : []))
  // What is not there, and never was, nobody can give
  const answers = entry.options ?? (entry.wants !== undefined && entry.what === undefined ? [NO] : [YES, NO])
  return {
    entry: { ...entry, stands: role.name, status: to === 'agent' ? 'open' : 'asked', turn: turn.ref, since: now, called: undefined, missed: undefined, retry: undefined, passed: [...(entry.passed ?? []), ...last, ...past] },
    ...(to === 'person' ? { options: [...answers, ...(role.above ? [UP] : [])] } : {}),
    to: next,
    deliveries: [next, ...[...new Set([...seen, applicant])].filter(name => name !== who).map((agent): Delivery => ({ agent, reasons: [seen.includes(agent) ? 'above' : 'asked'], mode: 'told' }))],
  }
}

/** Straight to whoever asked: it is a decision, and no limit on wake-ups applies. */
const backTo = (state: State, applicant: string, reason: string): Delivery => {
  const reasons = [reason]
  if (isPerson(applicant)) return { agent: applicant, reasons, mode: 'told' }
  return state.agents.get(applicant)?.stopped ? { agent: applicant, reasons, mode: 'dropped', held: 'recipient-stopped' } : { agent: applicant, reasons, mode: 'wake' }
}

/** What a post asks of a role, or undefined when it asks for nothing. */
function askedOf(role: Role, { matter, wants, options }: Body): Pick<Entry, 'matter' | 'wants' | 'options'> | 'malformed' | 'no-such-matter' | undefined {
  if (matter === undefined && !options) return wants === undefined ? undefined : 'malformed'
  if (options?.includes(UP)) return 'malformed' // that is for whoever has to choose to say
  if (matter === undefined) return wants === undefined ? { options } : 'malformed'
  if (!Object.hasOwn(role.decides, matter)) return 'no-such-matter'
  const { unit, holds, choice } = role.decides[matter]!
  if ((unit !== undefined) !== (wants !== undefined) || Boolean(choice) !== Boolean(options) || (Array.isArray(wants) && !Array.isArray(holds))) return 'malformed'
  return { matter, wants, options }
}

/**
 * What a post does where one asks a role. Its agent answers, and says so when it does not know. How much is left, how much
 * each may allow alone and who comes next is not up to it: a model that miscounts cannot give the same thing twice, nor more
 * than it may. Nothing when the post asks for nothing and settles nothing: it goes its way like in any forum.
 */
export function routeAtRole(state: State, policy: Policy, role: Role, office: Office, decision: Decision, body: Body, opens: boolean, now: number): Decision | undefined {
  const { ref, sender, forum, conversation } = decision, { roles, register } = office
  const thread = threadKey(forum, conversation), entry = state.entries.get(thread)
  const no = (suppressed: Decision['suppressed']): Decision => ({ ...decision, suppressed })
  const settles = body.gives !== undefined || body.refuses || body.line || body.raises
  const up = (moved: Entry, after: After): Decision => {
    const climbed = climb(state, policy, office, moved, after, decision, now)
    if (!climbed) return no('nothing-to-settle') // nobody is above the last one
    const { to: _, ...rest } = climbed
    return { ...decision, ...rest }
  }
  const inLine = (moved: Entry): Decision => ({ ...decision, entry: { ...moved, what: undefined, since: entry!.since, status: 'line' }, deliveries: [{ agent: applicantOf(state, entry!), reasons: ['line'], mode: 'told' }] })

  if (opens) {
    if (settles || body.returns) return no('nothing-to-settle')
    const asked = askedOf(role, body)
    if (typeof asked === 'string') return no(asked)
    if (!asked) return
    const opened: Entry = { role: role.name, stands: role.name, project: policy.project, thread, ref, turn: ref, from: sender, ...asked, status: 'open', at: decision.receivedAt ?? now, since: now }
    // The agent of the role itself: it made up its mind, and may do it or not
    if (sender === role.agent && agentOf(state, role)) {
      const what = register.whole(role, opened, now)
      if (opened.wants !== undefined && what === undefined && register.exists(role, opened)) return { ...decision, entry: { ...opened, status: 'line' } }
      const mine = { ...opened, what }, isThere = opened.wants === undefined || what !== undefined
      return isThere && !opened.options && mayAllow(office, { role, to: 'agent', who: sender }, mine, what, now) ? { ...decision, entry: { ...mine, status: 'held', by: sender, gift: ref }, deliveries: [backTo(state, sender, 'grant')] } : up(mine, { role: role.name, to: 'agent', why: 'limit' })
    }
    const known = agentOf(state, role)
    if (known?.stopped || (!known && state.agents.has(role.agent))) {
      const what = register.whole(role, opened, now)
      if (opened.wants !== undefined && what === undefined && register.exists(role, opened)) return { ...decision, entry: { ...opened, status: 'line' }, deliveries: [{ agent: sender, reasons: ['line'], mode: 'told' }] }
      return up({ ...opened, what }, { role: role.name, to: 'agent', why: known ? 'stopped' : 'absent' })
    }
    // Without its agent it waits: `nextServed` gives it to them when they are there
    const reasons = ['request'], held = known && holdReason(state, policy, role.agent, decision, now)
    return { ...decision, deliveries: !known ? [] : [held ? { agent: role.agent, reasons, mode: 'held', held } : { agent: role.agent, reasons, mode: 'wake' }], entry: opened }
  }
  if (!settles && !body.returns) return
  if (!entry) return no('nothing-to-settle')
  const applicant = applicantOf(state, entry), all = standsOf(roles, role.name), isAgentOf = sender === role.agent && agentOf(state, role) !== undefined
  const next = { ...entry, since: now, called: undefined, retry: undefined, missed: undefined }

  if (body.returns) {
    const isAbove = all.some(s => s.to === 'person' && s.who === sender)
    if (entry.status !== 'held' || !(sender === applicant || sender === entry.from || isAgentOf || isAbove)) return no('nothing-to-settle')
    if (entry.used && !isAbove) return no('already-used')
    return { ...decision, entry: { ...next, status: 'returned' }, deliveries: [...(sender === role.agent || !state.agents.has(role.agent) ? [] : [{ agent: role.agent, reasons: ['returned'], mode: 'told' as const }]), ...(sender === applicant ? [] : [backTo(state, applicant, 'taken-back')])] }
  }
  // An agent said no. The person who asked can have it looked at by a person, and that goes for people only: agents would never stop
  if (body.raises && entry.status === 'refused' && entry.by && !isPerson(entry.by) && isPerson(sender) && sender === applicant && !state.corrections.has(entry.ref)) {
    const open = { ...next, by: undefined, what: undefined }, what = register.whole(role, open, now) // what there is by now, and not what was kept aside before
    return entry.wants !== undefined && what === undefined && register.exists(role, open) ? inLine(open) : up({ ...open, what }, { role: entry.stands, to: 'agent', why: 'refused' })
  }
  // The agent it stands with, or without waiting for it a person from there up
  const from = all.findIndex(s => s.role.name === entry.stands), stand = from < 0 ? undefined : all.slice(from).find(s => s.who === sender && (s.to === 'person' || (s.role.name === entry.stands && agentOf(state, s.role))))
  if (!stand) return no('not-for-you')
  if (entry.status !== 'open' && entry.status !== 'line') return no('nothing-to-settle')
  const after = { role: stand.role.name, to: stand.to }, isAgent = stand.to === 'agent'
  if (body.refuses) return { ...decision, entry: { ...next, what: undefined, stands: stand.role.name, status: 'refused', by: sender }, deliveries: [backTo(state, applicant, 'refused')] }
  if (body.line || body.raises) {
    const what = register.whole(role, entry, now), isGone = entry.wants !== undefined && what === undefined && register.exists(role, entry)
    // Since it was asked or called, and not since now: something can have come back while its agent was thinking. Nobody above can give it either
    if (isGone || (body.line && register.cameBack(role, entry, now))) return inLine(next)
    // To let somebody wait for what is there, or never was, is to say that one does not know
    return { ...up({ ...next, what }, { ...after, why: 'raised' }), raised: true }
  }

  const { gives } = body, what = entry.wants === undefined || gives === undefined ? undefined : gives === true ? register.whole(role, entry, now) : register.fits(role, entry, gives, now)
  if (entry.options ? !entry.options.includes(body.choice ?? '') : entry.wants !== undefined && what === undefined)
    return { ...no('not-there'), ...(isAgent ? { entry: { ...next, since: entry.since, called: entry.called, missed: (entry.missed ?? 0) + 1, retry: true } } : {}) }
  const settled = { ...next, what, ...(entry.options ? { choice: body.choice } : {}) }
  return mayAllow(office, stand, settled, what, now) ? { ...decision, entry: { ...settled, stands: stand.role.name, status: 'held', by: sender, gift: ref }, deliveries: [backTo(state, applicant, 'grant')] } : up(settled, { ...after, why: 'limit' })
}

/**
 * What a person decided about a request that reached them. It goes straight to whoever asked, or one role up. Their limit is
 * looked at now, and not when they were asked: they can have said yes to others meanwhile. `gives`: less than what was asked.
 */
export function settleByPerson(state: State, policy: Policy, office: Office, decision: Decision, entry: Entry, { choice, gives }: Pick<Body, 'choice' | 'gives'>, now: number): Pick<Decision, 'entry' | 'deliveries' | 'options' | 'suppressed' | 'raised'> {
  const { ref, sender } = decision, { roles, register } = office, at = roles.get(entry.stands), role = roles.get(entry.role)!
  // Somebody else holds the role by now, or it is not above the one that was asked any more
  if (!at?.person || personOf(at.person) !== sender || !chainOf(roles, role.name).includes(at)) return { deliveries: [], suppressed: 'no-such-request' }
  const up = (moved: Entry, why: Passed['why']) => { const climbed = climb(state, policy, office, moved, { role: entry.stands, to: 'person', why }, decision, now); return climbed && { entry: climbed.entry, options: climbed.options, deliveries: climbed.deliveries } }
  if (choice === UP) { const climbed = up(entry, 'raised'); return climbed ? { ...climbed, raised: true } : { deliveries: [], suppressed: 'nothing-to-settle' } }
  const applicant = applicantOf(state, entry), asker = state.decisions.get(entry.turn)!.sender, isGiven = entry.options ? true : choice === YES
  const less = isGiven && gives !== undefined && gives !== true && entry.wants !== undefined ? register.fits(role, entry, gives, now) : undefined
  if (isGiven && ((gives !== undefined && gives !== true && less === undefined) || (entry.wants !== undefined && entry.what === undefined))) return { deliveries: [], suppressed: 'not-there' }
  const settled = { ...entry, what: less ?? entry.what, ...(entry.options ? { choice } : {}) }
  // A yes that is over their limit is one that somebody else has to give
  if (isGiven && !mayAllow(office, { role: at, to: 'person', who: sender }, settled, settled.what, now)) { const climbed = up(settled, 'limit'); if (climbed) return climbed }
  return {
    entry: { ...settled, by: sender, since: now, ...(isGiven ? { status: 'held', gift: ref } : { status: 'refused', what: undefined }) },
    deliveries: [...(asker === applicant || isPerson(asker) ? [] : [{ agent: asker, reasons: ['settled'], mode: 'told' as const }]), backTo(state, applicant, isGiven ? 'grant' : 'refused')],
  }
}

/**
 * The auditor of a role, once a request is settled, and again each time that changes. It follows from the register and not
 * from a delivery made when the request came in: an auditor that joins later still gets those of before.
 */
export function nextAudit(state: State, policy: Policy, office: Office, now: number): Release | undefined {
  for (const entry of state.entries.values()) {
    const { thread, status } = entry
    if (isPending(entry)) continue
    const auditor = state.agents.get(office.roles.get(entry.role)?.audit ?? '')
    if (!auditor || auditor.stopped) continue
    const ref = state.threads.get(thread)?.findLast(r => state.decisions.get(r)!.entry?.status === status)
    if (!ref || state.delivered.get(auditor.name)?.has(ref) || !mayUse(policy, state.decisions.get(ref)!.forum, auditor)) continue
    // However long the thread is. When it was called too often this hour, it comes later
    if (wakesInLastHour(state, auditor.name, now) < policy.wakeups.perHour) return { type: 'release', at: now, ref, agent: auditor.name, reasons: ['audit'] }
  }
}

/**
 * Requests that somebody has to look at, or look at again. None stays with an agent that is stopped or says nothing, nor with
 * a person who does not hold the role any more: it goes on to whoever comes next.
 */
export function nextServed(state: State, policy: Policy, office: Office, now: number): Release | undefined {
  const { roles, register } = office
  for (const entry of state.entries.values()) {
    const { ref, turn, thread, status } = entry
    if (!isPending(entry) || state.corrections.has(ref)) continue
    const role = roles.get(entry.role), post = state.decisions.get(turn)!
    if (!role) continue
    const chain = chainOf(roles, role.name), at = chain.find(r => r.name === entry.stands)
    const asked = status === 'asked' ? post.deliveries.find(d => d.reasons.includes('asked') && d.mode !== 'told')?.agent : undefined
    const moveTo = (person: string, moved: Entry, options = post.options): Release => ({ type: 'release', at: now, ref: turn, agent: person, reasons: ['asked'], entry: { ...moved, status: 'asked', since: now }, options, ...(asked ? { instead: asked } : {}) })
    const onward = (moved: Entry, after: After): Release | undefined => {
      if (moved.wants !== undefined && moved.what === undefined && register.exists(role, moved)) return // nobody above can give what is all taken either
      const climbed = climb(state, policy, office, moved, after, post, now)
      if (!climbed) return
      const { entry: next, options, to: { agent, reasons, held } } = climbed
      return held && held !== 'mailbox-full' ? undefined : { type: 'release', at: now, ref: turn, agent, reasons, entry: next, ...(options ? { options } : {}), ...(asked ? { instead: asked } : {}) }
    }

    // The roles stand in another order by now: it starts again, from the one that was asked
    if (!at) {
      const release = onward({ ...entry, passed: undefined, what: register.whole(role, entry, now) }, { role: '', to: 'agent', why: 'left' })
      if (release) return release
      continue
    }
    // Somebody holds a role that nobody held when it went past
    const holder = entry.passed?.flatMap(p => { const r = p.why === 'vacant' ? chain.find(x => x.name === p.role) : undefined; return r?.person ? [r] : [] })
      .find(r => chain.indexOf(r) < chain.indexOf(at))
    const whole = register.whole(role, entry, now)
    if (holder && (entry.wants === undefined || whole !== undefined) && mayAllow(office, { role: holder, to: 'person', who: personOf(holder.person!) }, entry, whole, now))
      return moveTo(personOf(holder.person!), { ...entry, what: whole, stands: holder.name, passed: entry.passed!.slice(0, entry.passed!.findIndex(p => p.role === holder.name && p.why === 'vacant')) }, [...(entry.options ?? [YES, NO]), ...(holder.above ? [UP] : [])])

    if (status === 'asked') {
      const person = at.person && personOf(at.person)
      if (!asked || asked === person) continue
      // Whoever was asked does not hold the role any more
      const release = person && mayAllow(office, { role: at, to: 'person', who: person }, entry, entry.what, now) ? moveTo(person, entry) : onward(entry, { role: at.name, to: 'person', why: 'left', who: asked })
      if (release) return release
      continue
    }

    const agent = at.agent, known = agentOf(state, at)
    if (!known && !state.agents.has(agent)) continue // it did not join yet
    if (!known || known.stopped) {
      const release = onward({ ...entry, what: register.whole(role, entry, now) }, { role: at.name, to: 'agent', why: known ? 'stopped' : 'absent' })
      if (release) return release
      continue
    }
    if (!mayUse(policy, post.forum, known)) continue
    const key = deliveryKey(agent, turn), work = state.work.get(key), had = state.delivered.get(agent)?.has(turn)
    const release = (reasons: string[], more: Partial<Release> = {}): Release => ({ type: 'release', at: now, ref: turn, agent, reasons, ...more })
    if (!had && !state.held.has(key)) return release([turn === ref ? 'request' : 'raised'])
    if (!work || (work.status === 'running' && work.attempts < MAX_ATTEMPTS)) continue
    if (status === 'line') {
      // The register is ahead when the server died in between: this one was called, and does not know it yet
      const saved = register.entries(role.name).find(e => e.project === policy.project && e.thread === thread)
      const isCalled = saved?.status === 'open' && saved.called, isNext = saved !== undefined && register.next(role, entry.matter, now, project => servesIn(roles, role, project)) === saved
      if (isCalled || isNext) return release(['returned'], { again: true, entry: { ...entry, status: 'open', called: true, since: now } })
      continue
    }
    const held = holdReason(state, policy, agent, post, now), isLost = work.status === 'running' // it crashed on it each time
    if (held === 'hourly-cap') continue
    const isReminded = state.again.get(key)?.reasons.includes('reminder')
    if (entry.retry && entry.missed! < TRIES && !held) return release(['not-there'], { again: true, entry: { ...entry, retry: undefined, since: now } })
    if (!entry.retry && now - work.at <= SETTLED_MS) continue
    // It read the request and said nothing that settles it: once more, and then it is for whoever comes next
    if (!entry.retry && !isReminded && !held && !isLost) return release(['reminder'], { again: true })
    const onwards = onward({ ...entry, what: register.whole(role, entry, now) }, { role: at.name, to: 'agent', why: 'silent' })
    if (onwards) return onwards
  }
}
