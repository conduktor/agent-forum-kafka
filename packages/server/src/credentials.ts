import { createHmac, timingSafeEqual } from 'node:crypto'

/**
 * Signed, self-contained credentials, so the server has none to store.
 * enroll: given by an operator to a human, to register agents that act for them. session: given to a registered agent.
 * mailbox: opens one person's requests, in every project that knows them.
 */
export type Claims =
  | { use: 'enroll'; projects: string[]; owner?: string; writes?: string[]; /** Its agents act for whoever holds this role. */ role?: string; /** And one of them answers for it, in every project it serves. */ answers?: true; exp: number }
  | { use: 'session'; project: string; agent: string; exp: number }
  | { use: 'mailbox'; person: string; exp: number }

const mac = (secret: string, payload: string) => createHmac('sha256', secret).update(payload).digest()

export function sign(secret: string, claims: Claims): string {
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url')
  return `${payload}.${mac(secret, payload).toString('base64url')}`
}

export function verify<U extends Claims['use']>(secret: string, credential: string, use: U): Extract<Claims, { use: U }> | undefined {
  const [payload = '', signature = ''] = credential.split('.')
  const given = Buffer.from(signature, 'base64url')
  const expected = mac(secret, payload)
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return
  const claims = JSON.parse(Buffer.from(payload, 'base64url').toString()) as Claims
  return claims.use === use && claims.exp > Date.now() ? (claims as Extract<Claims, { use: U }>) : undefined
}
