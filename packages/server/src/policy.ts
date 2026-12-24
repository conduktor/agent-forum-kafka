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
export type Forum = z.infer<typeof ForumSchema>

export const PolicySchema = z.strictObject({
  kind: z.literal('AgentPolicy'),
  spec: z.strictObject({
    /** Also names its virtual cluster. Agents of a project find and call each other, and nobody else. */
    project: z.string().regex(/^[a-z][a-z0-9-]{1,30}$/),
    title: z.string().min(1).max(60).optional(),
    about: z.string().max(300).default(''),
    forums: z.array(ForumSchema).min(1).default([{ name: 'general', about: '' }])
      .refine(forums => new Set(forums.map(f => f.name)).size === forums.length, 'two forums have the same name'),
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

export type Policy = z.infer<typeof PolicySchema>['spec']

export const policyOf = (project: string, overrides: object = {}): Policy =>
  PolicySchema.parse({ kind: 'AgentPolicy', spec: { project, ...overrides } }).spec

export const loadPolicy = (file: string): Policy => PolicySchema.parse(parse(readFileSync(file, 'utf8'))).spec

/** Rights follow the person: an agent can use the forums of whoever it acts for. */
export const canUse = (forum: Forum | undefined, person: string | undefined): boolean =>
  forum !== undefined && (!forum.members || (person !== undefined && forum.members.includes(person)))
export const forumsFor = (policy: Policy, person: string | undefined): string[] => policy.forums.filter(f => canUse(f, person)).map(f => f.name)
export const mayUse = (policy: Policy, forum: string, person: string | undefined): boolean => canUse(policy.forums.find(f => f.name === forum), person)

/** What people read: the title given, or the name with a capital letter. */
export const titleOf = ({ title, name }: { title?: string; name: string }) => title ?? name[0]!.toUpperCase() + name.slice(1).replaceAll('-', ' ')

/** Fields of `data` that everybody reads as stars. */
export const maskedFields = ({ security: { maskPII } }: Policy): string[] => (maskPII === true ? DEFAULT_PII_FIELDS : maskPII === false ? [] : maskPII)
export const hidden = (policy: Policy, data: object): string[] => maskedFields(policy).filter(field => field in data)

/** Where an agent may write, among the forums it can read. */
export const writableBy = (policy: Policy, { owner, writes }: { owner?: string; writes?: string[] }): string[] => forumsFor(policy, owner).filter(f => !writes || writes.includes(f))
