import type { Project } from './project.ts'
import { threadsOf } from './threads.ts'
import { openRequests, outcomeOf, restsOn, spentToday, wakesInLastHour, wrongOf } from './state.ts'

const MESSAGES = 1000
const THREADS = 100

/** What an operator sees of a project: the last messages, and for each recipient what was decided and what came of it. */
export function snapshot({ name, policy, state, connected }: Project) {
  const now = Date.now()
  const outcomes = new Map<string, number>()
  const messages = [...state.decisions.values()].slice(-MESSAGES).map(decision => ({
    ...decision,
    ...pick(state.messages.get(decision.ref)),
    wrong: wrongOf(state, decision.ref),
    restsOn: restsOn(state, decision.ref),
    deliveries: decision.deliveries.map(delivery => {
      const work = state.work.get(`${delivery.agent}/${decision.ref}`)
      const answer = state.requests.get(decision.ref)?.answer
      return { ...delivery, choice: delivery.mode === 'mailbox' ? answer?.choice : undefined, outcome: outcomeOf(state, decision.ref, delivery), attempts: work?.attempts ?? 0, usd: work?.usd ?? 0, error: work?.error }
    }),
  }))
  for (const { deliveries } of messages) for (const { agent, outcome } of deliveries) if (outcome === 'waiting') outcomes.set(agent, (outcomes.get(agent) ?? 0) + 1)
  return {
    project: name,
    policy,
    spentTodayUSD: spentToday(state, now),
    totals: { messages: state.decisions.size, agents: state.agents.size },
    agents: [...state.agents.values()].map(agent => ({
      ...agent,
      connected: connected.has(agent.name),
      wakesLastHour: wakesInLastHour(state, agent.name, now),
      waiting: outcomes.get(agent.name) ?? 0,
      running: state.running.get(agent.name)?.size ?? 0,
      subscriptions: [...state.subscriptions.values()].filter(s => s.agent === agent.name),
    })),
    people: [...state.people].map(([person, { name }]) => ({
      person, name, waiting: openRequests(state, person).length, answered: [...state.requests.values()].filter(r => r.answer?.by === person).length,
    })),
    threads: threadsOf(state, agent => connected.has(agent)).slice(0, THREADS),
    messages,
  }
}

const pick = (message?: { at: number; to: string[]; text: string; data: object }) =>
  message ? { sentAt: message.at, to: message.to, text: message.text, data: message.data } : {}

export type Snapshot = ReturnType<typeof snapshot>
