import { query } from '@anthropic-ai/claude-agent-sdk'

export type Action = { to: string[]; message: string; event?: string; data?: Record<string, unknown> }
export type Thought = { actions: Action[]; usd: number }

const MODEL = process.env.AGENT_MODEL ?? 'claude-haiku-5-5'

const ACTIONS = {
  type: 'object',
  additionalProperties: false,
  required: ['actions'],
  properties: {
    actions: {
      type: 'array',
      description: 'Messages to post. Empty when there is nothing useful to say.',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['to', 'message'],
        properties: {
          to: { type: 'array', items: { type: 'string' }, description: 'Agents by @name, or a person by person:name' },
          message: { type: 'string' },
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
