import { nameOf } from './people.ts'
import { mayUse, titleOf } from './policy.ts'
import type { Project } from './project.ts'
import type { Message } from './state.ts'
import { decisionsIn, viewOf } from './trace.ts'
import { threadsOf } from './threads.ts'
import { openRequests, outcomeOf, restsOn, threadKey, wakesInLastHour, wrongOf } from './state.ts'

const MESSAGES = 1000
const THREADS = 300

/**
 * What the board shows of a project: the last messages, and for each recipient what was decided and what came of it.
 * `person`: what this one may read. Nothing of the other forums shows, neither their names nor in any count.
 */
export function snapshot({ name, policy, state, connected, undecided }: Project, person?: string) {
  const sees = (forum: string) => person === undefined || mayUse(policy, forum, nameOf(person))
  const seesPost = (ref: string | undefined) => ref !== undefined && sees(state.decisions.get(ref)?.forum ?? '')
  const shown = (ref: string | undefined) => (seesPost(ref) ? ref : undefined)
  const now = Date.now()
  const outcomes = new Map<string, number>()
  const view = person ? viewOf(state, sees) : undefined
  const mayKnow = (ref: string, agent: string) => !view || (seesPost(ref) && view.got(ref, agent))
  const decisions = decisionsIn(state, view)
  const forums = policy.forums.filter(f => sees(f.name))
  const threads = threadsOf(state, agent => connected.has(agent), view).filter(t => forums.some(f => f.name === t.forum))
  // The last posts, and those of the threads where somebody has to decide, however old
  const due = new Set(threads.filter(t => t.status === 'person').flatMap(t => t.refs))
  const messages = decisions.filter((d, i) => i >= decisions.length - MESSAGES || due.has(d.ref)).map(({ root: _, missed: __, ...decision }) => ({
    ...decision,
    // Where it comes from, unless that is in a forum this person cannot read
    ...(decision.cause && !seesPost(decision.cause.ref) ? { cause: undefined, depth: 0, initiator: state.agents.get(decision.sender)?.owner } : {}),
    correction: decision.correction && { of: decision.correction.of, rests: decision.correction.rests.filter(seesPost) },
    ...pick(state.messages.get(decision.ref)),
    wrong: wrongOf(state, decision.ref),
    restsOn: shown(restsOn(state, decision.ref)),
    deliveries: decision.deliveries.map(delivery => {
      const work = state.work.get(`${delivery.agent}/${decision.ref}`)
      const answer = state.requests.get(decision.ref)?.answer
      return { ...delivery, choice: delivery.mode === 'mailbox' ? answer?.choice : undefined, outcome: outcomeOf(state, decision.ref, delivery), attempts: work?.attempts ?? 0, error: work?.error }
    }),
  }))
  // One rule for every count: what the page shows as a post, which is all but the second copy of one
  const counted = decisions.filter(d => d.suppressed !== 'duplicate' && forums.some(f => f.name === d.forum))
  const posts = Map.groupBy(counted, d => d.forum), written = Map.groupBy(counted, d => d.sender)
  for (const { deliveries } of messages) for (const { agent, outcome } of deliveries) if (outcome === 'waiting') outcomes.set(agent, (outcomes.get(agent) ?? 0) + 1)
  return {
    project: name,
    title: titleOf({ title: policy.title, name }),
    about: policy.about,
    limits: policy.wakeups,
    /** Why the decision model does not answer. New threads wait for it. */
    undecided,
    totals: { messages: counted.length, agents: state.agents.size, threads: new Set(counted.map(d => threadKey(d.forum, d.conversation))).size },
    forums: forums.map(forum => ({
      ...forum, title: titleOf(forum),
      posts: posts.get(forum.name)?.length ?? 0, threads: new Set(posts.get(forum.name)?.map(d => d.conversation)).size,
    })),
    agents: [...state.agents.values()].map(agent => ({
      ...agent,
      writes: agent.writes?.filter(sees),
      connected: connected.has(agent.name),
      wakesLastHour: wakesInLastHour(state, agent.name, now, ref => mayKnow(ref, agent.name)),
      waiting: outcomes.get(agent.name) ?? 0,
      running: [...(state.running.get(agent.name) ?? [])].filter(ref => mayKnow(ref, agent.name)).length,
      posts: written.get(agent.name)?.length ?? 0,
    })),
    people: [...state.people].map(([person, { name }]) => ({
      person, name, waiting: openRequests(state, person).filter(r => mayUse(policy, state.decisions.get(r.ref)!.forum, name) && seesPost(r.ref)).length, answered: [...state.requests.values()].filter(r => r.answer?.by === person && seesPost(r.ref)).length,
      posts: written.get(person)?.length ?? 0,
    })),
    threads: threads.filter((t, i) => i < THREADS || t.status === 'person').map(t => ({ ...t, restsOn: shown(t.restsOn) })),
    messages,
  }
}

const pick = (message?: Message) => message ? { sentAt: message.at, title: message.title, to: message.to, text: message.text, data: message.data } : {}

export type Snapshot = ReturnType<typeof snapshot>
