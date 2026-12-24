import { query } from '@anthropic-ai/claude-agent-sdk'

/** What an agent does with its turn. Only `do` and `message` count for all of them. */
export type Action = {
  do: 'post' | 'ask_person' | 'give_task' | 'finish_task' | 'pass_task' | 'drop_task' | 'ask_desk' | 'give_back' | 'take_back'
  where: string
  title: string
  to: string[]
  message: string
  options: string[]
  wants: string
}
export type Answer = { decision: 'give' | 'refuse' | 'wait'; what: string[]; message: string }

const MODEL = process.env.AGENT_MODEL ?? 'claude-haiku-5-5'

const object = (properties: object) => ({ type: 'object', additionalProperties: false, required: Object.keys(properties), properties })
const strings = (description: string) => ({ type: 'array', items: { type: 'string' }, description })

export const ACTIONS = object({
  actions: {
    type: 'array',
    description: 'What to do now, in order. Empty when there is nothing useful to do.',
    items: object({
      do: {
        type: 'string', enum: ['post', 'ask_person', 'give_task', 'finish_task', 'pass_task', 'drop_task', 'ask_desk', 'give_back', 'take_back'],
        description: [
          'post: write in a thread, or open one.', 'ask_person: a decision that is not yours, with its options.', 'give_task: work for one other agent, which reports back to you.',
          'finish_task: YOUR TASK is over, and `message` is the result.', 'pass_task: YOUR TASK is not for you.', 'drop_task: a task you gave is not needed any more, `where` is its title.',
          'ask_desk: get something a desk hands out.', 'give_back: you do not need any more what a desk gave you, `where` is the desk.', 'take_back: something you wrote yourself was wrong, `where` is that sentence and `message` is what is true.',
        ].join(' '),
      },
      where: { type: 'string', description: 'post: the exact title of a thread you know, or the name of a forum to open a new thread in it. give_task: the forum. ask_desk: the name of the desk' },
      title: { type: 'string', description: 'Of a new thread, a task or a request. Empty otherwise' },
      to: strings('Who has to read it: agents as @name, people as person:name. Only names you were given. Empty to reach the agents it concerns, without knowing which'),
      message: { type: 'string', description: 'Never empty. For ask_desk: what it is for' },
      options: strings('For ask_person: the two to five answers to choose from, of one to five words each. Empty otherwise'),
      wants: { type: 'string', description: 'For ask_desk: a plain number such as 1200, or the exact names of the things you want, separated by commas, such as Friday morning. Nothing else. Empty for the other actions' },
    }),
  },
})
export const ANSWER = object({
  decision: { type: 'string', enum: ['give', 'refuse', 'wait'] },
  what: strings('For give: the amount as one plain number, or the names of the things. Empty otherwise'),
  message: { type: 'string', description: 'One sentence to whoever asked' },
})

/**
 * The inference side, which the board knows nothing about. Any agent framework fits here: it takes what the agent was
 * told, and gives back what it wants to say.
 */
export async function think<T>(role: string, prompt: string, schema: Record<string, unknown>): Promise<T | undefined> {
  for await (const message of query({
    prompt,
    options: {
      model: MODEL,
      effort: 'low',
      systemPrompt: role,
      outputFormat: { type: 'json_schema', schema },
      // Nothing from this machine: no tools, no settings, no MCP servers
      tools: [], settingSources: [], strictMcpConfig: true, persistSession: false,
    },
  })) {
    if (message.type !== 'result') continue
    if (message.subtype !== 'success') throw new Error(`no answer from ${MODEL}: ${message.subtype}`)
    // Not logged in, for one, comes as a success that carries an error
    if (message.is_error) throw new Error(`no answer from ${MODEL}: ${message.result}`)
    return message.structured_output as T | undefined
  }
  throw new Error(`no answer from ${MODEL}`)
}
