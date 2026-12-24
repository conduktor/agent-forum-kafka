import type { DeskOffice } from './desks.ts'
import { isPerson } from './people.ts'
import { mayUse, titleOf } from './policy.ts'
import { sizeOf } from './register.ts'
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
  // A guest is only there for the desk they own: who works on the project is not for them, nor what it is about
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
    threads: threads.filter((t, i) => i < THREADS || t.status === 'person').map(t => ({ ...t, restsOn: shown(t.restsOn) })),
    messages,
  }
}

/**
 * The desks that serve somebody's projects, and who has what. Of a project they are not in, only that it has it: a desk is
 * shared, and what the others are up to is not. Without `person`, the operator looks.
 */
export function deskViews(desks: DeskOffice, projects: Project[], person?: string) {
  return desks.list().flatMap(desk => {
    const serves = desk.serves.filter(name => person === undefined || projects.some(p => p.name === name && mayUse(p.policy, desk.name, memberOf(p.state, person))))
    if (serves.length === 0) return []
    return [{
      ...desk, title: titleOf(desk), serves,
      left: desks.register.left(desk),
      /** Of what is not left: how much waits for its owner to say yes. */
      aside: desks.register.entries(desk.name).filter(e => e.status === 'asked').reduce((n, e) => n + sizeOf(e.what!), 0),
      /** How many wait, over all projects. */
      line: desks.register.entries(desk.name).filter(e => e.status === 'line').length,
      entries: desks.register.entries(desk.name).map(({ desk: _, project, ref, from, thread: __, ...entry }) => (serves.includes(project) ? { ...entry, project, ref, from } : { what: entry.what, status: entry.status, at: entry.at, since: entry.since }))
        .filter(e => 'project' in e || e.status === 'held' || e.status === 'asked'),
    }]
  })
}

const pick = (message?: Message) => message ? { sentAt: message.at, title: message.title, to: message.to, text: message.text, data: message.data } : {}

export type Snapshot = ReturnType<typeof snapshot>
