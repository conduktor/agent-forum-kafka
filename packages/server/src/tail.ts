import { randomUUID } from 'node:crypto'
import { KafkaJS } from '@confluentinc/kafka-javascript'
import type { GatewayConfig, LogRecord } from './gateway.ts'
import { forumOf, RECEIVED_HEADER, refOf, ROUTER, SENDER_HEADER } from './gateway.ts'
import { identityOf } from './people.ts'

const json = (value: Buffer | null): unknown => {
  try {
    return value && JSON.parse(value.toString())
  } catch {
    return null
  }
}

/**
 * Follows topics as they are written. The records API is enough for an agent. The one process every message goes through
 * keeps a consumer open instead, for latency.
 */
export class TopicTail {
  private readonly consumer: KafkaJS.Consumer
  private pending: { topic: string; record: LogRecord }[] = []
  private wake?: () => void

  constructor(config: GatewayConfig, project: string, token: string) {
    // A group of its own and no commit: what was already handled is known from the state, not from an offset
    this.consumer = new KafkaJS.Kafka({
      kafkaJS: { brokers: [config.bootstrap], ssl: false, sasl: { mechanism: 'plain', username: ROUTER, password: token }, logLevel: KafkaJS.logLevel.NOTHING },
    }).consumer({ kafkaJS: { groupId: `router-${project}-${randomUUID()}`, fromBeginning: true, autoCommit: false } })
  }

  async start(topics: string[]) {
    await this.consumer.connect()
    await this.consumer.subscribe({ topics })
    await this.consumer.run({
      eachBatch: async ({ batch: { topic, partition, messages } }) => {
        const forum = forumOf(topic)
        for (const { offset, key, value, headers } of messages)
          this.pending.push({
            topic,
            record: {
              partition, offset: Number(offset), ref: refOf(forum ?? topic, partition, offset), key: key?.toString() ?? '', value: json(value),
              sender: identityOf(String(headers?.[SENDER_HEADER] ?? '')), at: Number(headers?.[RECEIVED_HEADER]),
            },
          })
        this.wake?.()
      },
    })
  }

  /** What came since the last call, waiting for at most `ms` when there is nothing. */
  async take(ms: number) {
    if (this.pending.length === 0) {
      let timer: NodeJS.Timeout
      await new Promise<void>(resolve => {
        this.wake = resolve
        timer = setTimeout(resolve, ms)
      }).finally(() => clearTimeout(timer))
      this.wake = undefined
    }
    const taken = this.pending
    this.pending = []
    return taken
  }

  stop = () => this.consumer.disconnect()
}
