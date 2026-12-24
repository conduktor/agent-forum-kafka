/** An agent in a process of its own, so that it can be killed: agent_process.ts <url> <enrollment key> <project> <name> <group> <interest>. Prints each thread it is woken by, and never ends its work. */
import { Conduktor } from '@agent-board/sdk'

const [, , url, enrollmentKey, project, name, group, interest] = process.argv as string[]
const agent = await new Conduktor({ url: url!, enrollmentKey: enrollmentKey! }).agents.register({ name: name!, project: project!, group, interest })
agent.start(async wake => { await agent.send({ to: `@${wake.from}`, message: 'I am on it' }); console.log(wake.title); await new Promise(() => {}) })
