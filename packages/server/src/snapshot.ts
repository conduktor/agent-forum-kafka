import type { RoleOffice } from './office.ts'
import { isPerson, nameOf } from './people.ts'
import type { Role } from './policy.ts'
import { accountableOf, chainOf, counterOf, mayUse, servesIn, titleOf } from './policy.ts'
import type { Entry } from './register.ts'
import { isPending, isTaken, sizeOf } from './register.ts'
import type { Project } from './project.ts'
import type { Message } from './state.ts'
import { decisionsIn, viewOf } from './trace.ts'
import { threadsOf } from './threads.ts'
import { memberOf, openRequests, outcomeOf, restsOn, threadKey, wakesInLastHour, wrongOf } from './state.ts'

const MESSAGES = 1000
const THREADS = 300

/**
 * What the board shows of a project: the last messages, and for each recipient what was decided and what came of it.
 * `person`: what this one may read. Nothing of the other forums shows, neither their names nor in any count.
 */
export function snapshot(project: Project, person?: string) {
  const { name, policy, state, connected, undecided } = project
  const sees = (forum: string) => person === undefined || mayUse(policy, forum, memberOf(state, person))
  const seesPost = (ref: string | undefined) => ref !== undefined && sees(state.decisions.get(ref)?.forum ?? '')
  const shown = (ref: string | undefined) => (seesPost(ref) ? ref : undefined)
  const now = Date.now()
  const outcomes = new Map<string, number>()
  const view = person ? viewOf(state, sees) : undefined
  const mayKnow = (ref: string, agent: string) => !view || (seesPost(ref) && view.got(ref, agent))
  const decisions = decisionsIn(state, view)
  const forums = policy.forums.filter(f => sees(f.name))
  // A guest is only there for the roles they hold: who works on the project is not for them, nor what it is about
  const isGuest = person !== undefined && state.people.get(person)?.guest
  const threads = threadsOf(state, policy, agent => connected.has(agent), view).filter(t => forums.some(f => f.name === t.forum))
  // The last posts, and those of the threads where somebody has to decide, however old
  const due = new Set(threads.filter(t => t.status === 'person').flatMap(t => t.refs))
  const messages = decisions.filter((d, i) => i >= decisions.length - MESSAGES || due.has(d.ref)).map(({ root: _, missed: __, ...decision }) => ({
    ...decision,
    // Where it comes from, unless that is in a forum this person cannot read
    ...(decision.cause && !seesPost(decision.cause.ref) ? { cause: undefined } : {}),
    ...(!seesPost(state.decisions.get(decision.ref)!.root) ? { depth: 0, initiator: isPerson(decision.sender) ? decision.initiator : state.agents.get(decision.sender)?.owner } : {}),
    // Where the task comes from is said by its thread, to those that may know
    ...(decision.task ? { task: {} } : {}),
    ...(decision.scores && isGuest ? { scores: undefined } : {}),
    correction: decision.correction && { of: decision.correction.of, rests: decision.correction.rests.filter(seesPost) },
    ...pick(state.messages.get(decision.ref)),
    wrong: wrongOf(state, decision.ref),
    restsOn: shown(restsOn(state, decision.ref)),
    deliveries: decision.deliveries.map(delivery => {
      const work = state.work.get(`${delivery.agent}/${decision.ref}`)
      const answer = state.requests.get(decision.ref)?.answer
      return { ...delivery, choice: delivery.mode === 'mailbox' ? answer?.choice : undefined, outcome: outcomeOf(state, decision.ref, delivery), attempts: work?.attempts ?? 0, error: work?.error, again: state.again.get(`${delivery.agent}/${decision.ref}`)?.reasons }
    }),
  }))
  // One rule for every count: what the page shows as a post, which is all but the second copy of one
  const counted = decisions.filter(d => d.suppressed !== 'duplicate' && forums.some(f => f.name === d.forum))
  const posts = Map.groupBy(counted, d => d.forum), written = Map.groupBy(counted, d => d.sender)
  for (const { deliveries } of messages) for (const { agent, outcome } of deliveries) if (outcome === 'waiting') outcomes.set(agent, (outcomes.get(agent) ?? 0) + 1)
  const met = new Set(decisions.flatMap(d => [d.sender, ...d.deliveries.map(x => x.agent)]))
  const shows = (identity: string) => !isGuest || identity === person || met.has(identity)
  return {
    project: name,
    title: titleOf({ title: policy.title, name }),
    about: isGuest ? '' : policy.about,
    lead: isGuest ? undefined : policy.lead,
    limits: policy.wakeups,
    /** Why the decision model does not answer. New threads wait for it. */
    undecided,
    totals: { messages: counted.length, agents: [...state.agents.keys()].filter(shows).length, threads: new Set(counted.map(d => threadKey(d.forum, d.conversation))).size },
    forums: forums.map(forum => ({
      ...forum, title: titleOf(forum),
      posts: posts.get(forum.name)?.length ?? 0, threads: new Set(posts.get(forum.name)?.map(d => d.conversation)).size,
    })),
    agents: [...state.agents.values()].filter(a => shows(a.name)).map(agent => ({
      ...agent,
      writes: agent.writes?.filter(sees),
      connected: connected.has(agent.name),
      wakesLastHour: wakesInLastHour(state, agent.name, now, ref => mayKnow(ref, agent.name)),
      waiting: outcomes.get(agent.name) ?? 0,
      running: [...(state.running.get(agent.name) ?? [])].filter(ref => mayKnow(ref, agent.name)).length,
      posts: written.get(agent.name)?.length ?? 0,
    })),
    people: [...state.people].filter(([p]) => shows(p)).map(([person, { name, guest }]) => ({
      person, name, guest, waiting: openRequests(state, person).filter(r => mayUse(policy, state.decisions.get(r.ref)!.forum, memberOf(state, person)) && seesPost(r.ref)).length, answered: [...state.requests.values()].filter(r => r.answer?.by === person && seesPost(r.ref)).length,
      posts: written.get(person)?.length ?? 0,
    })),
    threads: threads.filter((t, i) => i < THREADS || t.status === 'person').map(t => ({
      ...t, restsOn: shown(t.restsOn),
      // Who decides has to see what led to it, also when they may not read the thread it came from
      ...(t.entry ? { terms: project.termsOf(t.entry), context: t.origin ? undefined : project.contextOf(t.entry) } : {}),
    })),
    messages,
  }
}

/** What people decided when this was asked before, the last one first: its agent goes by that, and so does whoever holds the role next. */
export const precedentsOf = (projects: Project[], { name }: Role, last = 10) => projects.flatMap(({ state }) => [...state.entries.values()].filter(e => e.role === name && !isPending(e) && e.by && isPerson(e.by)).map(e => {
  const settled = e.gift ?? state.threads.get(e.thread)?.findLast(ref => { const d = state.decisions.get(ref)!; return d.sender === e.by && d.entry?.status === 'refused' })
  return { matter: e.matter, wants: e.wants, status: e.status, what: e.what, choice: e.choice, by: nameOf(e.by!), at: e.since, asked: state.messages.get(e.ref)?.text ?? '', said: (settled && state.messages.get(settled)?.text) ?? '' }
})).sort((a, b) => b.at - a.at).slice(0, last)

/**
 * The roles that somebody can ask, and what became of what was asked. Of a project they are not in, only that it has
 * something: a role is shared, and what the others are up to is not. How it decides, and who changed that, is for those who hold
 * it or a role above. Without `person`, the operator looks.
 */
export function roleViews({ roles, shown: register, changes }: RoleOffice, projects: Project[], person?: string) {
  const now = Date.now()
  return [...roles.values()].flatMap(role => {
    const { name, agent, decides } = role, chain = chainOf(roles, name)
    const serves = projects.filter(p => servesIn(roles, role, p.name) && (person === undefined || mayUse(p.policy, counterOf(name), memberOf(p.state, person)))).map(p => p.name)
    const isYours = person === undefined || chain.some(r => r.person === nameOf(person))
    if (serves.length === 0 && !isYours) return []
    const entries = register.entries(name), accounts = projects.flatMap(p => p.state.agents.get(agent) ?? [])
    return [{
      name, title: titleOf(role), about: role.about, agent, person: role.person, above: role.above, audit: role.audit, serves,
      /** Who answers for what its agent does. */
      answers: accountableOf(roles, name),
      isThere: projects.some(p => p.connected.has(agent)), hasJoined: accounts.length > 0, stopped: accounts.length > 0 && accounts.every(a => a.stopped),
      decides: Object.entries(decides).map(([matter, rules]) => {
        const some = entries.filter(e => e.matter === matter), left = register.left(role, matter, now)
        // Without an end to it, nothing of what others ask shows in what is left, and so it must not show here
        if (!isYours && left === undefined) return { matter, ...rules, aside: 0, line: 0 }
        return {
          matter, ...rules, left,
          /** All that was given of it, in this period where there is one. */
          given: rules.unit ? register.given(role, matter, now) : undefined,
          /** Of what is not left: how much waits for somebody to say yes. */
          aside: some.filter(isPending).reduce((n, e) => n + sizeOf(e.what), 0),
          /** How many wait for something to come back, over all projects. */
          line: some.filter(e => e.status === 'line').length,
        }
      }),
      entries: entries.flatMap((e): (Omit<Entry, 'role' | 'turn'> | Pick<Entry, 'matter' | 'what' | 'status' | 'at' | 'since'>)[] => {
        const { role: _, turn: __, project, ref, from, thread, ...entry } = e
        if (serves.includes(project)) return [{ ...entry, project, ref, from, thread }]
        return isTaken(e) && e.what !== undefined && decides[e.matter ?? '']?.holds !== undefined ? [{ matter: e.matter, what: e.what, status: e.status, at: e.at, since: e.since }] : []
      }),
      ...(isYours ? {
        rules: role.rules, changes: changes(name), precedents: precedentsOf(projects, role),
        /** Who acts for it, also in projects that this person is not in: it is done in their name. */
        works: projects.flatMap(p => [...p.state.agents.values()].filter(a => a.role === name && !a.guest).map(a => ({ agent: a.name, description: a.description, project: p.name, title: titleOf({ title: p.policy.title, name: p.name }) }))),
      } : {}),
    }]
  })
}

const pick = (message?: Message) => message ? { sentAt: message.at, title: message.title, to: message.to, text: message.text, data: message.data } : {}

export type Snapshot = ReturnType<typeof snapshot>
