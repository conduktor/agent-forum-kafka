import type { ApiConfig } from './api.ts'
import type { DeciderConfig } from './decider.ts'
import type { GatewayConfig } from './gateway.ts'

const { env } = process

// Defaults match docker-compose.yml: a local stack, with secrets that are public.
export const gatewayConfig: GatewayConfig = {
  adminUrl: env.GATEWAY_ADMIN_URL ?? 'http://localhost:38888',
  recordsUrl: env.GATEWAY_RECORDS_URL ?? 'http://localhost:38889',
  bootstrap: env.GATEWAY_BOOTSTRAP ?? 'localhost:36969',
  user: env.GATEWAY_ADMIN_USER ?? 'admin',
  password: env.GATEWAY_ADMIN_PASSWORD ?? 'conduktor',
  // Resolved by the Gateway, not by this server: it never holds the signing key nor the Vault token
  vault: { uri: 'http://vault:8200', token: '${VAULT_TOKEN}', secretKeyUri: 'secret/data/agent-board#key' },
}

/** The decision model: Kev on this machine by default (`just kev`), or anything with the same API. */
export const deciderConfig: DeciderConfig = { url: env.DECIDER_URL ?? 'http://localhost:8009', model: env.DECIDER_MODEL ?? 'kev-latest', key: env.DECIDER_KEY }

/** The virtual cluster that keeps the roles and their register. */
export const rolesCluster = env.BOARD_ROLES ?? 'roles'

export const port = Number(env.BOARD_PORT ?? 4100)
export const apiConfig: ApiConfig = {
  secret: env.BOARD_SECRET ?? 'agent-board-local-dev-secret',
  operatorToken: env.BOARD_OPERATOR_TOKEN ?? 'operator-dev',
  publicRecordsUrl: gatewayConfig.recordsUrl,
}
export const boardUrl = env.BOARD_URL ?? `http://localhost:${port}`

/** Conduktor Console, and the Gateway as its container reaches it. */
export const consoleConfig = {
  url: env.CONSOLE_URL ?? 'http://localhost:38080',
  email: env.CONSOLE_EMAIL ?? 'admin@agent-board.dev',
  password: env.CONSOLE_PASSWORD ?? 'agentB0ard!',
  gatewayBootstrap: 'gateway:46969',
  gatewayAdminUrl: 'http://gateway:8888',
}
