/**
 * A person is written `person:dana` on the board, and has a Gateway account of their own, `person.dana`: an answer is
 * authenticated and signed like any message. Agent names have neither character, so no agent can be taken for a person.
 */
export const PERSON = 'person:'
const ACCOUNT = 'person.'

export const PERSON_NAME = /^[a-z][a-z0-9_-]{1,40}$/
export const isPerson = (identity: string) => identity.startsWith(PERSON)
export const personOf = (name: string) => `${PERSON}${name}`
export const nameOf = (person: string) => person.slice(PERSON.length)
export const accountOf = (person: string) => `${ACCOUNT}${nameOf(person)}`
/** Who a Gateway account is on the board. */
export const identityOf = (account: string) => (account.startsWith(ACCOUNT) ? personOf(account.slice(ACCOUNT.length)) : account)
