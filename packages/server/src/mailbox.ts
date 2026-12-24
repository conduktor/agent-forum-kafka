import type { Project } from './project.ts'
import type { Request } from './state.ts'
import { restsOn, wrongOf } from './state.ts'
import { chainTo } from './trace.ts'

const ANSWERED = 50

/** One person's requests in all their projects: what waits for them, and what they decided. */
export function mailboxOf(projects: Project[], person: string) {
  const all = projects.flatMap(({ name, state }) =>
    [...state.requests.values()].filter(r => r.people.includes(person)).map((request: Request) => {
      const message = state.messages.get(request.ref)
      const agent = state.agents.get(request.from)
      const chain = chainTo(state, request.ref)
      const wrong = restsOn(state, request.ref) ?? chain.find(ref => state.corrections.has(ref))
      return {
        ...request, project: name, text: message?.text ?? '', data: message?.data ?? {},
        actsFor: agent?.owner, stopped: agent?.stopped !== undefined,
        comment: request.answer && state.messages.get(request.answer.ref)?.text,
        /** What led to the request turned out to be wrong: the last thing a person should miss before they answer. */
        wrong: wrong && { from: state.messages.get(wrong)?.sender ?? '', text: state.messages.get(wrong)?.text ?? '', ...wrongOf(state, wrong)! },
        // Why the agent asks: a person cannot judge a request without what led to it
        because: chain.slice(0, -1).map(ref => {
          const cause = state.messages.get(ref)
          return { ref, from: cause?.sender ?? '', text: cause?.text ?? '', at: cause?.at ?? 0 }
        }),
      }
    }),
  )
  return {
    person,
    open: all.filter(r => !r.answer).sort((a, b) => a.at - b.at),
    answered: all.filter(r => r.answer).sort((a, b) => b.answer!.at - a.answer!.at).slice(0, ANSWERED),
  }
}
