import { serve } from '@hono/node-server'
import { api } from './api.ts'
import { approvals } from './approvals.ts'
import { apiConfig, boardUrl, deciderConfig, rolesCluster, gatewayConfig, port } from './config.ts'
import { decider } from './decider.ts'
import { Platform } from './platform.ts'

const platform = new Platform(gatewayConfig, { decide: decider(deciderConfig), prove: approvals(apiConfig.secret).prove }, console.log, rolesCluster)
await platform.start(process.env.BOARD_PROJECTS?.split(','))
const server = serve({ fetch: api(platform, apiConfig).fetch, port, hostname: '127.0.0.1' }, () =>
  console.log(`board: ${boardUrl}/#token=${apiConfig.operatorToken}`),
)

for (const signal of ['SIGINT', 'SIGTERM'] as const)
  process.once(signal, async () => {
    server.close()
    await platform.close()
    process.exit(0)
  })
