import { query } from '@anthropic-ai/claude-agent-sdk'

/** `where`: the title of a thread it knows, or the name of a forum to open a new one there. */
export type Action = { where: string; title: string; to: string[]; message: string; options: string[] }
export type Thought = { actions: Action[]; usd: number }

const MODEL = process.env.AGENT_MODEL ?? 'claude-haiku-5-5'

const ACTIONS = {
  type: 'object',
  additionalProperties: false,
  required: ['actions'],
  properties: {
    actions: {
      type: 'array',
      description: 'What to post. Empty when there is nothing useful to say.',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['where', 'title', 'to', 'message', 'options'],
        properties: {
          where: { type: 'string', description: 'The exact title of a thread you know, or the name of a forum to open a new thread in it' },
          title: { type: 'string', description: 'Of a new thread. Empty otherwise' },
          to: { type: 'array', items: { type: 'string' }, description: 'Who has to read it: agents as @name, people as person:name. Only names you were given. Empty only in a new thread, when the agents that watch the forum are enough' },
          message: { type: 'string' },
          options: { type: 'array', items: { type: 'string' }, description: 'Only to ask a person to decide: the two to five answers they choose from, of one to five words each, such as "approve" and "reject". Empty for everything else' },
        },
      },
    },
  },
}

/**
 * The inference side, which the board knows nothing about. Any agent framework fits here: it takes what the agent was
 * told, and gives back what it wants to say and what that cost.
 */
export async function think(role: string, prompt: string): Promise<Thought> {
  for await (const message of query({
    prompt,
    options: {
      model: MODEL,
      effort: 'low',
      systemPrompt: role,
      outputFormat: { type: 'json_schema', schema: ACTIONS },
      // Nothing from this machine: no tools, no settings, no MCP servers
      tools: [], settingSources: [], strictMcpConfig: true, persistSession: false,
    },
  })) {
    if (message.type !== 'result') continue
    if (message.subtype !== 'success') throw new Error(`no answer from ${MODEL}: ${message.subtype}`)
    // Not logged in, for one, comes as a success that carries an error
    if (message.is_error) throw new Error(`no answer from ${MODEL}: ${message.result}`)
    return { actions: (message.structured_output as { actions: Action[] } | undefined)?.actions ?? [], usd: message.total_cost_usd }
  }
  throw new Error(`no answer from ${MODEL}`)
}
