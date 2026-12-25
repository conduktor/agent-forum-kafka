import { KafkaJS } from '@confluentinc/kafka-javascript'
import type { GatewayConfig } from './gateway.ts'
import { ROUTER, TOPICS, topicOf } from './gateway.ts'

const PARTITIONS = 6
type Topic = { topic: string; numPartitions: number; configEntries: { name: string; value: string }[] }
const forever = [{ name: 'retention.ms', value: '-1' }]
const compacted = [{ name: 'cleanup.policy', value: 'compact' }]

/** Where one asks a role there is little traffic, and one place for each role in each project. */
export const topicsOf = (forums: { name: string; counter?: object }[]): Topic[] => [
  ...forums.map(({ name, counter }) => ({ topic: topicOf(name), numPartitions: counter ? 1 : PARTITIONS, configEntries: forever })),
  { topic: TOPICS.receipts, numPartitions: PARTITIONS, configEntries: forever },
  { topic: TOPICS.decisions, numPartitions: 1, configEntries: forever },
  { topic: TOPICS.registry, numPartitions: 1, configEntries: compacted },
]
export const ROLE_TOPICS: Topic[] = [
  { topic: TOPICS.register, numPartitions: 1, configEntries: forever },
  { topic: TOPICS.registry, numPartitions: 1, configEntries: compacted },
]

export type OutRecord = { topic: string; key: string; value: unknown }

/**
 * The router's only Kafka client. All the records of one batch become visible together or not at all, and a second
 * router started on the same cluster fences this one.
 */
export class ProjectWriter {
  private readonly kafka: KafkaJS.Kafka
  private readonly producer: KafkaJS.Producer

  constructor(config: GatewayConfig, project: string, token: string) {
    this.kafka = new KafkaJS.Kafka({
      kafkaJS: { brokers: [config.bootstrap], ssl: false, sasl: { mechanism: 'plain', username: ROUTER, password: token }, logLevel: KafkaJS.logLevel.NOTHING },
    })
    this.producer = this.kafka.producer({ kafkaJS: { transactionalId: `router-${project}`, transactionTimeout: 15_000 } })
  }

  async topics(): Promise<Set<string>> {
    const admin = this.kafka.admin()
    await admin.connect()
    try {
      return new Set(await admin.listTopics())
    } finally {
      await admin.disconnect()
    }
  }

  /** Creates what is missing, since a policy can add a forum at any time, and returns every topic there is. */
  async ensure(wanted: Topic[]): Promise<string[]> {
    const admin = this.kafka.admin()
    await admin.connect()
    try {
      const known = new Set(await admin.listTopics())
      const topics = wanted.filter(({ topic }) => !known.has(topic))
      if (topics.length > 0) await admin.createTopics({ topics })
      return [...known, ...topics.map(t => t.topic)]
    } finally {
      await admin.disconnect()
    }
  }

  connect = () => this.producer.connect()
  disconnect = () => this.producer.disconnect()

  async write(records: OutRecord[]) {
    if (records.length === 0) return
    const topics = Map.groupBy(records, r => r.topic)
    const transaction = await this.producer.transaction()
    try {
      for (const [topic, group] of topics)
        await transaction.send({
          topic,
          messages: group.map(({ key, value }) => ({ key, value: JSON.stringify(value) })),
        })
      await transaction.commit()
    } catch (error) {
      await transaction.abort().catch(() => {}) // the project restarts from Kafka either way
      throw error
    }
  }
}
