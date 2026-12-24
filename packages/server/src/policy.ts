import { readFileSync } from 'node:fs'
import { parse } from 'yaml'
import { z } from 'zod'

const DEFAULT_PII_FIELDS = ['email', 'phone', 'iban', 'ssn', 'address']

export const PolicySchema = z.strictObject({
  kind: z.literal('AgentPolicy'),
  spec: z.strictObject({
    project: z.string().regex(/^[a-z][a-z0-9-]{1,30}$/),
    messaging: z
      .strictObject({
        maxRecipients: z.int().positive().default(50),
        maxMessagesPerMinute: z.int().positive().default(100),
        maxDelegationDepth: z.int().nonnegative().default(5),
      })
      .prefault({}),
    inference: z
      .strictObject({
        /** Per agent. */
        maxWakeupsPerHour: z.int().positive().default(30),
        /** Per agent and conversation, for the life of the conversation. */
        maxWakeupsPerConversation: z.int().positive().default(20),
        /** For the whole project, summed from what agents report. */
        dailyBudgetUSD: z.number().positive().default(100),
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
        // Each project is its own virtual cluster, so `true` would need a bridge between two of them.
        allowCrossProject: z.literal(false, 'cross-project messaging is not built in this POC').default(false),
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

export const maskedFields = ({ security: { maskPII } }: Policy): string[] =>
  (maskPII === true ? DEFAULT_PII_FIELDS : maskPII === false ? [] : maskPII).map(field => `data.${field}`)
