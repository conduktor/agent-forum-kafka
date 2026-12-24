import { setTimeout as sleep } from 'node:timers/promises'

export type Access = { recordsUrl: string; user: string; token: string }
export type FetchedRecord = { partitionId: number; offset: number; key?: { data: string }; value?: { data: any }; headers?: { name: string; value: string }[] }
export type Page = { records: FetchedRecord[]; cursor: string; hasMore: boolean }

export class RecordsError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

const RETRIES = 6
export const isTransient = (error: unknown) => !(error instanceof RecordsError) || error.status === 429 || error.status >= 500

/** Retries what can succeed later: a network error, a busy Gateway, an unconfirmed write. */
async function patiently<T>(work: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await work()
    } catch (error) {
      if (!isTransient(error) || attempt === RETRIES) throw error
      await sleep(Math.min(200 * 2 ** attempt, 5000) * (0.5 + Math.random() / 2))
    }
  }
}

const authorization = ({ user, token }: Access) => `Basic ${Buffer.from(`${user}:${token}`).toString('base64')}`

/** Writes one JSON record. A retry can write it twice: the caller gives it an id, and the router drops the second one. */
export const produce = (access: Access, topic: string, key: string, value: unknown): Promise<{ place: string }> =>
  patiently(async () => {
    const response = await fetch(`${access.recordsUrl}/gateway/v2/topics/${topic}/records`, {
      method: 'POST',
      headers: { authorization: authorization(access), 'content-type': 'application/json' },
      body: JSON.stringify({ key: { type: 'STRING', data: key }, value: { type: 'JSON', data: value } }),
    })
    const result: any = await response.json().catch(() => ({}))
    // The outcome of the record is in the body, under an HTTP 200
    const status = response.ok ? result.errorCode : response.status
    if (status !== 200) throw new RecordsError(status, result.message ?? result.title ?? `HTTP ${status}`)
    return { place: `${result.partitionId}-${result.offset}` }
  })

export const fetchPage = (access: Access, topic: string, query: Record<string, string>): Promise<Page> =>
  patiently(async () => {
    const response = await fetch(`${access.recordsUrl}/gateway/v2/topics/${topic}/records?${new URLSearchParams(query)}`, {
      headers: { authorization: authorization(access) },
    })
    const page: any = await response.json().catch(() => ({}))
    if (!response.ok) throw new RecordsError(response.status, page.title ?? `HTTP ${response.status}`)
    return page
  })
