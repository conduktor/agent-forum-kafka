import { readFileSync } from 'node:fs'
import { parse } from 'yaml'
import { z } from 'zod'
import { PERSON_NAME } from './people.ts'

const DEFAULT_PII_FIELDS = ['email', 'phone', 'iban', 'ssn', 'address']

const ForumSchema = z.strictObject({
  /** Also names its topic. */
  name: z.string().regex(/^[a-z][a-z0-9-]{1,30}$/),
  title: z.string().min(1).max(60).optional(),
  about: z.string().max(200).default(''),
  /** Makes it private: these people, and the agents that act for them. Nobody else can read or write there. */
  members: z.array(z.string().regex(PERSON_NAME)).min(1).optional(),
})
/** `desk`: the counter of a desk, and the agent that keeps it. Not written in the policy of a project: it comes from the policy of the desk. */
export type Forum = z.infer<typeof ForumSchema> & { desk?: { keeper: string; owner: string } }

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

/**
 * Something the company has only so much of, which one agent hands out. It is not part of a project: it serves several, with
 * one register, and none of them learns who has what in another.
 */
export const DeskSchema = z.strictObject({
  kind: z.literal('Desk'),
  spec: z.strictObject({
    /** Also names its forum, in each project it serves. */
    name: z.string().regex(/^[a-z][a-z0-9-]{1,30}$/),
    title: z.string().min(1).max(60).optional(),
    about: z.string().max(200).default(''),
    /** The agent that decides who gets what. Of a project, it reads what is asked here and nothing else. */
    keeper: z.string().regex(AGENT_NAME),
    /** The person it acts for, who decides what it may not. */
    owner: z.string().regex(PERSON_NAME),
    serves: z.array(z.string()).min(1),
    /** An amount, such as 14000, or a list of things that one has at a time, such as half-days in a studio. */
    holds: z.union([z.number().positive(), z.array(z.string().trim().min(1).max(60)).min(1).max(500)
      .refine(things => new Set(things.map(t => t.toLowerCase())).size === things.length, 'the same thing is in it twice')]),
    /** As one says it for several of them: euros, half-days. */
    unit: z.string().min(1).max(40),
    /** How much its keeper gives a project without asking, all that this project has together. Above, `owner` decides. */
    alone: z.number().nonnegative(),
    /** The agent that checks each request once it is settled. No model decides whether one concerns it: a check that depends on wording is skipped one day. */
    audit: z.string().regex(AGENT_NAME).optional(),
  }).refine(d => d.audit !== d.keeper, 'the keeper of a desk cannot check itself'),
})
export type Desk = z.infer<typeof DeskSchema>['spec']

/** The policy of a project, with a forum for each desk that serves it. */
export const withDesks = (policy: Policy, desks: Desk[]): Policy => ({
  ...policy,
  forums: [...policy.forums.filter(f => !f.desk), ...desks.filter(d => d.serves.includes(policy.project)).map(({ name, title, about, keeper, owner }) => ({ name, title, about, desk: { keeper, owner } }))],
})

export const policyOf = (project: string, overrides: object = {}): Policy =>
  PolicySchema.parse({ kind: 'AgentPolicy', spec: { project, ...overrides } }).spec

export const loadPolicy = (file: string) => z.discriminatedUnion('kind', [PolicySchema, DeskSchema]).parse(parse(readFileSync(file, 'utf8')))

/** Whoever has rights here: a person, or an agent. */
type Member = { owner?: string; guest?: boolean; desk?: string; name?: string; writes?: string[] } | undefined

/** Rights follow the person: an agent can use the forums of whoever it acts for. The keeper of a desk and its owner only have its counter. */
const canUse = (forum: Forum, member: Member): boolean =>
  member?.desk ? forum.name === member.desk && forum.desk?.keeper === member.name
  : member?.guest ? forum.desk?.owner === member.owner
  : !forum.members || (member?.owner !== undefined && forum.members.includes(member.owner))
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
