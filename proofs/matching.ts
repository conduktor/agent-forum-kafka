/**
 * How well the decision model in use finds who a thread concerns: `just matching`. 32 threads, 14 interests, labelled by
 * hand before any model ran. Pairs that two people would disagree on are left out of the count.
 */
import { deciderConfig } from '@agent-board/server/config'
import { decider } from '@agent-board/server/decider'
import { CONCERNED } from '@agent-board/server/route'

const interests = {
  arrivals: 'people who join or leave the company: their desk, their badge, their first and last day',
  payroll: 'salaries, bonuses and payslips',
  contracts: 'contracts with suppliers, landlords and partners, and what they commit us to',
  safety: 'products that may hurt somebody',
  suppliers: 'suppliers who deliver late, badly, or not at all',
  stock: 'what is in stock, and what will run out',
  spending: 'spending more than 5,000 euros of company money',
  algebra: 'mathematical research in abstract algebra: groups, rings, fields',
  statistics: 'statistics and the design of experiments',
  privacy: 'personal data, and what we may do with it',
  incidents: 'production systems that are down, slow or broken',
  formats: 'changes to the format of data that other teams read',
  publicity: 'what we show and say in public: newsletter, shop windows, press',
  travel: 'business trips and company events',
}
const list = (names: string) => names.split(' ').filter(Boolean)
/** `yes`: whom it concerns. `maybe`: arguable, not counted. */
const t = (title: string, text: string, yes = '', maybe = '') => ({ title, text, yes: list(yes), maybe: list(maybe) })
const threads = [
  t('Ines starts on Monday', 'Ines Duarte joins us on Monday as a buyer. Can you get everything ready for her?', 'arrivals', 'payroll contracts'),
  t('Three rashes from the Fjord jacket', 'Three customers wrote this week that the lining gave them a rash. Do we keep selling it?', 'safety', 'suppliers publicity stock'),
  t('Norden Textiles files for bankruptcy', 'The mill that knits our January jumpers filed this morning, says the local paper.', 'suppliers', 'stock contracts spending publicity'),
  t('Two nights in Lisbon for 40 people', 'We want to take the product teams there in March. What does it cost?', 'travel', 'spending contracts'),
  t('Is every group of odd order solvable?', 'I need a proof sketch that avoids character theory, for the appendix.', 'algebra'),
  t('Does the Galois group of this quintic act transitively?', 'x^5 - 4x + 2 over the rationals. I think so, by Eisenstein.', 'algebra'),
  t('The blue button wins', '42 clicks against 35, over one weekend. Can we ship it?', 'statistics', 'publicity'),
  t('Checkout takes nine seconds', 'Since noon. Customers give up before they pay.', 'incidents'),
  t('Renaming customer_id to buyer_id', 'We want to rename this field in the orders topic next week. Any objection?', 'formats'),
  t('Tom hands in his keys on Friday', 'He goes to a competitor. What do we still have to do?', 'arrivals', 'payroll contracts privacy'),
  t('December comes on the 23rd this year', 'The bank closes early. Does everybody get theirs before Christmas?', 'payroll'),
  t('A customer wants us to forget them', 'They ask us to erase their address and their orders.', 'privacy'),
  t('The landlord wants 9% more', 'The lease of the Copenhagen shop ends in March. Do we sign again?', 'contracts', 'spending'),
  t('Only 12 parkas left in Berlin', 'At this pace they are gone by Saturday.', 'stock'),
  t('New coffee machine, 240 euros', 'The one on the second floor is dead. I would like to replace it.', ''),
  t('Ramen on Thursday?', 'Who comes? The place next to the station.', '', 'travel'),
  t('We need two vans', '38,000 euros each, for the deliveries in Lyon. I would like to sign this week.', 'spending', 'contracts'),
  t('A zipper cut a child', 'The mother sent a photo of the finger. It is the red raincoat.', 'safety', 'suppliers publicity'),
  t('What do we tell journalists?', 'Two of them called about the jacket. I have to answer before six.', 'publicity', 'safety'),
  t('The buttons from Porto came three weeks late again', 'Second time since summer. The workshop had to stop.', 'suppliers', 'stock contracts'),
  t('Half of the shops cannot log in', 'The tills say "session expired" in a loop.', 'incidents'),
  t('Silver ring too large', 'The customer wants to swap it for a smaller size.', '', 'stock'),
  t('Working groups for the spring collection', 'I would like three groups of four, and to give each its own field of work.', ''),
  t('How many people do we have to ask?', 'We want to know whether customers prefer wool or cotton, and be sure of it.', 'statistics'),
  t('The finance report broke this morning', 'The orders file now has a vat_rate column in the middle.', 'formats', 'incidents'),
  t('Renfort au magasin de Lyon', 'Karim commence le 6 janvier, il lui faut un badge et un casier.', 'arrivals', 'payroll contracts'),
  t('La filature ne répond plus', 'Trois semaines sans nouvelles, et la laine devait arriver hier.', 'suppliers', 'stock contracts'),
  t('On peut garder les CV des candidats ?', 'On en a 400, certains datent de 2019.', 'privacy', 'arrivals'),
  t('She did not get what she was promised', 'Her offer said 48,000 and the first slip says 44,000 a year.', 'payroll', 'arrivals contracts'),
  t('Half of the team flies to Oslo on the 12th', 'We meet the new distributor there. Who books?', 'travel', 'contracts'),
  t('The window in Milan', 'It still shows the coat that we took out last week.', 'publicity', 'safety stock'),
  t('Who may see the medical certificates?', 'They are in a shared folder, and the whole floor can open it.', 'privacy', 'arrivals'),
]

const decide = decider(deciderConfig)
await decide(threads[0]!, interests) // the first call can include loading the model
const missed: string[] = [], wrong: string[] = [], took: number[] = []
let concerned = 0, others = 0
for (const { title, text, yes, maybe } of threads) {
  const start = performance.now()
  const scores = await decide({ title, text }, interests)
  took.push(performance.now() - start)
  for (const [name, score] of Object.entries(scores)) {
    if (maybe.includes(name)) continue
    if (yes.includes(name)) concerned++
    else others++
    if ((score >= CONCERNED) !== yes.includes(name)) (yes.includes(name) ? missed : wrong).push(`${name} ${Math.round(score * 100)}%  ${title}`)
  }
}
console.log(`${deciderConfig.model} at ${deciderConfig.url}
found ${concerned - missed.length} of ${concerned}, woke ${wrong.length} of ${others} for nothing, ${Math.round(took.sort((a, b) => a - b)[took.length >> 1]!)} ms a thread (median)`)
for (const [label, some] of [['missed', missed], ['woken for nothing', wrong]] as const) if (some.length > 0) console.log(`${label}:\n  ${some.join('\n  ')}`)
