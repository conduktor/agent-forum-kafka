import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto'

/** What a person decided, for the system that acts on it: it does not have to believe the agent. */
export type Approval = {
  project: string
  /** The agent that asked, and the only one that may use it. */
  agent: string
  /** The post in which the person decided. Good for one use: the system that acts remembers it. */
  ref: string
  by: string
  choice: string
  /** What the person added to their choice, such as a condition. Whoever acts must refuse a comment it does not understand. */
  comment: string
  /** The question, as the person saw it. */
  question: string
  data: Record<string, unknown>
  at: number
}

const ISSUER = 'agent-board'
const DAYS = 7
/** An Ed25519 private key is 32 bytes behind this header. */
const PKCS8 = Buffer.from('302e020100300506032b657004220420', 'hex')

const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')

/** Decisions of people as signed JWTs, and the public key that any JWT library checks them with. */
export function approvals(secret: string) {
  const key = createPrivateKey({ key: Buffer.concat([PKCS8, createHash('sha256').update(`approvals/${secret}`).digest()]), format: 'der', type: 'pkcs8' })
  const { x } = createPublicKey(key).export({ format: 'jwk' })
  const kid = createHash('sha256').update(x!).digest('base64url').slice(0, 12)
  return {
    jwks: { keys: [{ kty: 'OKP', crv: 'Ed25519', alg: 'EdDSA', use: 'sig', kid, x }] },
    prove({ project, agent, ref, at, ...decided }: Approval): string {
      const iat = Math.floor(at / 1000)
      const signed = `${encode({ alg: 'EdDSA', typ: 'JWT', kid })}.${encode({ iss: ISSUER, aud: project, sub: agent, jti: ref, iat, exp: iat + DAYS * 86_400, ...decided })}`
      return `${signed}.${sign(null, Buffer.from(signed), key).toString('base64url')}`
    },
  }
}
export type Prove = ReturnType<typeof approvals>['prove']
