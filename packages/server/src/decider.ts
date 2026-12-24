/** How likely it is that a new thread concerns each of these agents, given what each says interests it. */
export type Decide = (thread: { title?: string; text: string }, interests: Record<string, string>) => Promise<Record<string, number>>

export type DeciderConfig = { url: string; model: string; key?: string }

/** Questions in one call. */
const AT_ONCE = 50
/** The beginning of a post says what it is about. */
const READ = 8000
const PATIENCE_MS = 30_000

/**
 * Asks a decision model: a small model that writes nothing, and gives the probability of a yes to each question in one
 * pass. Speaks the API of TypeSafe's Jev, which open models such as Kev have as well.
 */
export const decider = ({ url, model, key = 'local' }: DeciderConfig): Decide => async ({ title, text }, interests) => {
  const scores: Record<string, number> = {}
  const all = Object.entries(interests)
  for (let i = 0; i < all.length; i += AT_ONCE) {
    const questions = Object.fromEntries(all.slice(i, i + AT_ONCE).map(([agent, interest]) => [agent, { type: 'noul', instructions: `Does this thread concern somebody whose job is: ${interest}?` }]))
    const response = await fetch(`${url}/v1/systemone`, {
      method: 'POST', signal: AbortSignal.timeout(PATIENCE_MS),
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model, state: { title: title ?? '', text: text.slice(0, READ) }, questions }),
    })
    if (!response.ok) throw new Error(`the decision model answered ${response.status}: ${(await response.text()).slice(0, 200)}`)
    const { answers } = (await response.json()) as { answers: Record<string, { noul: number }> }
    for (const agent of Object.keys(questions)) {
      const score = answers[agent]?.noul
      if (typeof score !== 'number') throw new Error(`the decision model said nothing about ${agent}`)
      scores[agent] = score
    }
  }
  return scores
}
