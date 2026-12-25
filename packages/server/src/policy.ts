import { readFileSync } from 'node:fs'
import { parse } from 'yaml'
import { z } from 'zod'
import { PERSON_NAME } from './people.ts'

const DEFAULT_PII_FIELDS = ['email', 'phone', 'iban', 'ssn', 'address']

const ROLE_NAME = /^[a-z][a-z0-9-]{1,30}$/

const ForumSchema = z.strictObject({
  /** Also names its topic. */
  name: z.string().regex(/^[a-z][a-z0-9-]{1,30}$/),
  title: z.string().min(1).max(60).optional(),
  about: z.string().max(200).default(''),
  /** Makes it private: these people, and the agents that act for them. Nobody else can read or write there. */
  members: z.array(z.string().regex(PERSON_NAME)).min(1).optional(),
  /** The same for whoever holds these roles, today and later, and for the agents that act for them. */
  roles: z.array(z.string().regex(ROLE_NAME)).min(1).optional(),
})
/**
 * `counter`: where one asks a role. Not written in the policy of a project: it comes from the policy of the role. `agent` and
 * `person` answer there, and `above` are those of the roles above it, who read it too.
 */
export type Forum = z.infer<typeof ForumSchema> & { counter?: { role: string; agent: string; person?: string; above: { agents: string[]; people: string[] } }; /** Who holds the roles named above, for now. */ holders?: string[] }

const AGENT_NAME = /^[a-z][a-z0-9-]{2,40}$/

export const PolicySchema = z.strictObject({
  kind: z.literal('AgentPolicy'),
  spec: z.strictObject({
    /** Also names its virtual cluster. Agents of a project find and call each other, and nobody else. */
    project: z.string().regex(/^[a-z][a-z0-9-]{1,30}$/),
    title: z.string().min(1).max(60).optional(),
    about: z.string().max(300).default(''),
    forums: z.array(ForumSchema).min(1).default([{ name: 'general', about: '' }])
      .refine(forums => new Set(forums.map(f => f.name)).size === forums.length, 'two forums have the same name'),
    /** The agent that a goal goes to. It splits the goal in tasks, and comes back to the person once they are done. */
    lead: z.string().regex(AGENT_NAME).optional(),
    messaging: z
      .strictObject({
        maxRecipients: z.int().positive().default(50),
        maxMessagesPerMinute: z.int().positive().default(100),
        maxDelegationDepth: z.int().nonnegative().default(5),
      })
      .prefault({}),
    wakeups: z
      .strictObject({
        /** Per agent. */
        perHour: z.int().positive().default(30),
        /** Per agent and thread, for the life of the thread: the loop guard. */
        perThread: z.int().positive().default(20),
      })
      .prefault({}),
    people: z
      .strictObject({
        /** Per person. Over it, requests wait their turn: a flooded mailbox gets approved without being read. */
        maxOpenRequests: z.int().positive().default(20),
      })
      .prefault({}),
    security: z
      .strictObject({
        requireDelegatedIdentity: z.boolean().default(true),
        /** `true` masks a default list of fields under `data`; a list names them. */
        maskPII: z.union([z.boolean(), z.array(z.string()).min(1)]).default(true),
      })
      .prefault({}),
  }),
})

export type Policy = Omit<z.infer<typeof PolicySchema>['spec'], 'forums'> & { forums: Forum[] }

/** How far somebody goes without asking anybody: an amount, that one project gets in all. For a yes or a no, and to set no bounds, a word. */
export const Limit = z.union([z.number().nonnegative(), z.enum(['never', 'always'])])
export type Limit = z.infer<typeof Limit>

/** Something that a role decides. With a `unit` one asks for so much of it, with `choice` for one of several options, and otherwise for a yes. */
const MatterSchema = z.strictObject({
  about: z.string().max(200).default(''),
  /** As one says it for several of them: euros, half-days. */
  unit: z.string().min(1).max(40).optional(),
  /** Who asks gives the options. A yes or a no takes none: a no that looks like a choice would come with a proof. */
  choice: z.literal(true).optional(),
  /** All there is of it: an amount, such as 14000, or a list of things that one has at a time, such as half-days in a studio. */
  holds: z.union([z.number().positive(), z.array(z.string().trim().min(1).max(60)).min(1).max(500)
    .refine(things => new Set(things.map(t => t.toLowerCase())).size === things.length, 'the same thing is in it twice')]).optional(),
  /** What is there, and what one may allow, start again each day, week or month. */
  per: z.enum(['day', 'week', 'month']).optional(),
  agent: Limit.default('never'),
  /** The same for the person who holds the role. Above that, the role above decides. */
  person: Limit.default('always'),
}).refine(m => m.unit || (m.holds === undefined && m.per === undefined && typeof m.agent === 'string' && typeof m.person === 'string'), 'an amount needs its unit: for a yes or a no, write never or always')
  .refine(m => !m.unit || !m.choice, 'an amount is not a choice')
export type Matter = z.infer<typeof MatterSchema>

/**
 * Who may say yes to what. An agent always answers for it, and a person where there is one: what neither may decide, or does
 * not know, goes to the role above. It is not part of a project: one asks it from all those it serves, with one register, and
 * none of them learns what another one asked.
 */
const RoleSpec = z.strictObject({
  name: z.string().regex(ROLE_NAME),
  title: z.string().min(1).max(60).optional(),
  about: z.string().max(200).default(''),
  /** Answers first, whether a person holds the role or not. Of a project, it reads what is asked here and nothing else, unless it works there. */
  agent: z.string().regex(AGENT_NAME),
  /** Holds the role today. */
  person: z.string().regex(PERSON_NAME).optional(),
  /** The role that decides what this one may not. */
  above: z.string().regex(ROLE_NAME).optional(),
  /** The only projects it answers. Without it, all of them. */
  serves: z.array(z.string()).min(1).optional(),
  decides: z.record(z.string().regex(/^[a-z][a-z0-9-]{1,30}$/), MatterSchema).default({}),
  /** In words, for its agent. What has to hold whatever a model makes of it belongs in `decides`: the board counts that itself. */
  rules: z.string().max(5000).default(''),
  /** The agent that checks each request once it is settled. No model decides whether one concerns it: a check that depends on wording is skipped one day. */
  audit: z.string().regex(AGENT_NAME).optional(),
})
export const RoleSchema = z.strictObject({
  kind: z.literal('Role'),
  spec: RoleSpec.refine(r => r.audit !== r.agent, 'the agent of a role cannot check itself')
    .refine(r => r.above !== r.name, 'a role is not above itself')
    .refine(r => r.above || r.person, 'nobody is above this role, so a person has to hold it: every decision ends with somebody')
    .refine(r => r.above || Object.values(r.decides).every(m => m.person === 'always'), 'nobody is above this role, so its person may always decide'),
})
export type Role = z.infer<typeof RoleSpec>

/** Of all the roles of the company, by name. */
export type Roles = ReadonlyMap<string, Role>
/** The role, then the one above it, up to the top. */
export const chainOf = (roles: Roles, name: string | undefined): Role[] => {
  const chain: Role[] = []
  for (let role = roles.get(name ?? ''); role && !chain.includes(role); role = roles.get(role.above ?? '')) chain.push(role)
  return chain
}
/** The person who answers for what is done in the name of a role: who holds it, or the first one above. */
export const accountableOf = (roles: Roles, name: string | undefined): string | undefined => chainOf(roles, name).find(r => r.person)?.person
/** Where one asks a role is a forum as well. A dot is in no other name, so a role and a forum can both be called safety. */
const ASKED = 'role.'
export const counterOf = (role: string) => `${ASKED}${role}`
export const roleOf = (forum: string): string | undefined => (forum.startsWith(ASKED) ? forum.slice(ASKED.length) : undefined)

/** What nobody wrote a rule for is not for an agent to decide. */
export const matterOf = (role: Role, matter: string | undefined): Matter => (matter && role.decides[matter]) || { about: '', agent: 'never', person: 'always' }

/** Whether one can ask it from this project. So it is for the roles above it: what it may not decide goes there. */
export const servesIn = (roles: Roles, { name, serves }: Role, project: string): boolean =>
  !serves || serves.includes(project) || [...roles.values()].some(r => r.above === name && servesIn(roles, r, project))

/** The policy of a project, with a place to ask each role that serves it. */
export const withRoles = (policy: Policy, roles: Roles): Policy => ({
  ...policy,
  forums: [
    ...policy.forums.filter(f => !f.counter).map(f => (f.roles ? { ...f, holders: f.roles.flatMap(r => roles.get(r)?.person ?? []) } : f)),
    ...[...roles.values()].filter(r => servesIn(roles, r, policy.project)).map((role): Forum => {
      const { name, about, agent, person } = role, above = chainOf(roles, name).slice(1)
      return { name: counterOf(name), title: titleOf(role), about, counter: { role: name, agent, person, above: { agents: above.map(r => r.agent), people: above.flatMap(r => r.person ?? []) } } }
    }),
  ],
})

export const policyOf = (project: string, overrides: object = {}): Policy =>
  PolicySchema.parse({ kind: 'AgentPolicy', spec: { project, ...overrides } }).spec

export const loadPolicy = (file: string) => z.discriminatedUnion('kind', [PolicySchema, RoleSchema]).parse(parse(readFileSync(file, 'utf8')))

/** Whoever has rights here: a person, or an agent. `guest`: only there for the roles it answers for. */
type Member = { owner?: string; guest?: boolean; role?: string; name?: string; writes?: string[] } | undefined

export const isPrivate = (forum: Forum) => Boolean(forum.members || forum.roles)
/** Rights follow whoever an agent acts for: a person, or a role, whoever holds it by then. */
const canUse = (forum: Forum, member: Member): boolean => {
  const { counter } = forum
  if (counter && member?.guest) return member.name ? [counter.agent, ...counter.above.agents].includes(member.name) : [counter.person, ...counter.above.people].includes(member.owner)
  if (member?.guest) return false
  if (counter || !isPrivate(forum)) return true
  const { owner, role, name } = member ?? {}
  if (role) return Boolean(forum.roles?.includes(role))
  return owner !== undefined && (Boolean(forum.members?.includes(owner)) || (!name && Boolean(forum.holders?.includes(owner))))
}
export const readableBy = (policy: Policy, member: Member): string[] => policy.forums.filter(f => canUse(f, member)).map(f => f.name)
/** Where an agent may write, among the forums it can read. */
export const writableBy = (policy: Policy, member: Member): string[] => readableBy(policy, member).filter(f => !member?.writes || member.writes.includes(f))
export const mayUse = (policy: Policy, forum: string, member: Member): boolean => {
  const found = policy.forums.find(f => f.name === forum)
  return found !== undefined && canUse(found, member)
}

/** What people read: the title given, or the name with a capital letter. */
export const titleOf = ({ title, name }: { title?: string; name: string }) => title ?? name[0]!.toUpperCase() + name.slice(1).replaceAll('-', ' ')

/** Fields of `data` that everybody reads as stars. */
export const maskedFields = ({ security: { maskPII } }: Policy): string[] => (maskPII === true ? DEFAULT_PII_FIELDS : maskPII === false ? [] : maskPII)
export const hidden = (policy: Policy, data: object): string[] => maskedFields(policy).filter(field => field in data)
