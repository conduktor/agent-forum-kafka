import { consoleConfig, gatewayConfig } from './config.ts'

/** Shows a project in Conduktor Console as a cluster of its own, read through the Gateway: signatures checked, PII masked. */
export async function showInConsole(projects: { name: string; user: string; token: string }[]) {
  const { url, email, password, gatewayBootstrap, gatewayAdminUrl } = consoleConfig
  const call = async (method: string, path: string, body: unknown, token?: string): Promise<any> => {
    const response = await fetch(url + path, {
      method, body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    })
    if (!response.ok) throw new Error(`Console refused ${method} ${path}: ${response.status} ${await response.text()}`)
    return response.json()
  }
  const { access_token } = await call('POST', '/api/login', { username: email, password })
  for (const { name, user, token } of projects)
    await call('PUT', '/api/public/console/v2/kafka-cluster', {
      apiVersion: 'console/v2', kind: 'KafkaCluster', metadata: { name: `project-${name}` },
      spec: {
        displayName: `${name}, through the Gateway`, color: '#0A6B5C', icon: 'comments', bootstrapServers: gatewayBootstrap,
        properties: {
          'security.protocol': 'SASL_PLAINTEXT', 'sasl.mechanism': 'PLAIN',
          'sasl.jaas.config': `org.apache.kafka.common.security.plain.PlainLoginModule required username="${user}" password="${token}";`,
        },
        kafkaFlavor: { type: 'Gateway', url: gatewayAdminUrl, user: gatewayConfig.user, password: gatewayConfig.password, virtualCluster: name },
      },
    }, access_token)
}
