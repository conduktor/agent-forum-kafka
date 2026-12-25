import { mayUse, titleOf } from './policy.ts'
import type { Project } from './project.ts'
import type { Message, Request } from './state.ts'
import { memberOf, restsOn, wrongOf } from './state.ts'
import { chainTo } from './trace.ts'

const ANSWERED = 50

/** What a role is asked for, with its agent's word on it: `text` of the request itself is what that agent says. */
function askedOf(project: Project, ref: string) {
  const { state } = project, entry = state.decisions.get(ref)!.entry
  return entry && { role: entry.role, stands: entry.stands, matter: entry.matter, what: entry.what, to: entry.from, text: state.messages.get(entry.ref)?.text ?? '', terms: project.termsOf(entry), context: project.contextOf(entry) }
}

/** Project, forum and thread, as the board titles them. */
function whereIs({ name, policy, state }: Project, message?: Message) {
  const forum = policy.forums.find(f => f.name === message?.forum)
  const opening = message && [...state.messages.values()].find(m => m.forum === message.forum && m.conversation === message.conversation)
  return [titleOf({ title: policy.title, name }), forum && titleOf(forum), opening?.title].filter(Boolean).join(' › ')
}

/** One person's requests in all their projects: what waits for them, and what they decided. */
export function mailboxOf(projects: Project[], person: string) {
  const all = projects.flatMap(project => {
    const { name, policy, state } = project
    // What an agent asks can rest on something said where this person may not read
    const sees = (ref: string) => mayUse(policy, state.decisions.get(ref)!.forum, memberOf(state, person))
    return [...state.requests.values()].filter(r => r.people.includes(person) && sees(r.ref)).map((request: Request) => {
      const message = state.messages.get(request.ref)
      const agent = state.agents.get(request.from)
      const chain = chainTo(state, request.ref)
      const wrong = [restsOn(state, request.ref), ...chain.filter(ref => state.corrections.has(ref))].find(ref => ref !== undefined && sees(ref))
      return {
        ...request, project: name, text: message?.text ?? '', data: message?.data ?? {}, where: whereIs(project, message),
        /** Somebody asked this of a role, and no agent may say yes to it. */
        asked: askedOf(project, request.ref),
        actsFor: agent?.owner, stopped: agent?.stopped !== undefined,
        comment: request.answer && state.messages.get(request.answer.ref)?.text,
        /** What led to the request turned out to be wrong: the last thing a person should miss before they answer. */
        wrong: wrong && { from: state.messages.get(wrong)?.sender ?? '', text: state.messages.get(wrong)?.text ?? '', ...wrongOf(state, wrong)! },
        // Why the agent asks: a person cannot judge a request without what led to it
        because: chain.slice(0, -1).filter(sees).map(ref => {
          const cause = state.messages.get(ref)
          return { ref, from: cause?.sender ?? '', text: cause?.text ?? '', at: cause?.at ?? 0 }
        }),
      }
    })
  })
  return {
    person,
    open: all.filter(r => !r.answer).sort((a, b) => a.at - b.at),
    answered: all.filter(r => r.answer).sort((a, b) => b.answer!.at - a.answer!.at).slice(0, ANSWERED),
  }
}
