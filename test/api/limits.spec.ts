import { expect, test } from '@playwright/test'
import { randomInt } from 'node:crypto'
import {
  admin,
  commitNote,
  expectError,
  forget,
  OPS_SERVER,
  request,
  reserveNote,
  SERVER,
  storeNote,
  UNKNOWN_NOTE,
  valkeyCli,
  waitReady,
} from '../utils'
import { overOneConnection } from './connection'

// The ops service takes the word of X-Forwarded-For, so every test is a client that it has never seen before.
const group = () => randomInt(0x10000).toString(16)
const newClient = () => `2001:db8:${group()}:${group()}::1`

// Every test goes over its limit at the start of a window of a minute.
const WINDOW = { least: 50, most: 60 }

function expectSeconds(seconds: string | null, { least, most }: typeof WINDOW): void {
  expect(Number(seconds)).toBeGreaterThanOrEqual(least)
  expect(Number(seconds)).toBeLessThanOrEqual(most)
}

/** Expects a refusal that says how many seconds to wait. */
async function expectLimited(response: Response, wait: typeof WINDOW): Promise<void> {
  await expectError(response, 429, 'rate_limited')
  expectSeconds(response.headers.get('retry-after'), wait)
}

test.beforeAll(() => waitReady(OPS_SERVER))

// The limits of docker-compose.dev.yaml, and the answer below them. Requests count whether they succeed or fail.
for (const [operation, limit, method, path, status] of [
  ['reserve', 6, 'POST', 'notes/reserve', 400],
  ['commit', 6, 'PUT', 'notes/{id}', 400],
  ['info', 5, 'GET', 'notes/{id}', 200],
  ['reveal', 4, 'POST', 'notes/{id}/reveal', 200],
  ['delete', 3, 'DELETE', 'notes/{id}', 400],
] as const) {
  test(`${operation} is limited to ${limit} requests per client`, async () => {
    const { id } = await storeNote(OPS_SERVER, { client: newClient() })
    const client = newClient()
    const send = (from: string) => request(OPS_SERVER, method, path.replace('{id}', id), undefined, from)
    for (let sent = 0; sent < limit; sent += 1) expect((await send(client)).status).toBe(status)
    await expectLimited(await send(client), WINDOW)
    expect((await send(newClient())).status).toBe(status)
  })
}

test('short lookups are limited to 2 per client, and to fewer while the operator holds them down', async () => {
  const lookUpThrice = async () => {
    const client = newClient()
    // Not a possible code, or it would count as a guess and set off the tripwire in the end.
    const lookUp = async () => (await request(OPS_SERVER, 'GET', 'short/0', undefined, client)).status
    return [await lookUp(), await lookUp(), await lookUp()]
  }
  expect(await lookUpThrice()).toEqual([400, 400, 429])
  await admin('ops', 'switch', 'resolve_hardened', 'on')
  try {
    expect(await lookUpThrice()).toEqual([400, 429, 429])
  } finally {
    await admin('ops', 'switch', 'resolve_hardened', 'off')
  }
  expect(await lookUpThrice()).toEqual([400, 400, 429])
})

test('new short links are limited to 1 per client and 2 in total', async () => {
  const total = 'nyanbin:ops:rate:short_create:global'
  await forget(total)
  const create = (client: string) =>
    request(OPS_SERVER, 'POST', `${UNKNOWN_NOTE}/short`, { deleteToken: 'A'.repeat(43) }, client)
  const client = newClient()
  expect((await create(client)).status).toBe(404)
  await expectLimited(await create(client), WINDOW)
  // What was refused does not count for the others.
  expect((await create(newClient())).status).toBe(404)
  await expectLimited(await create(newClient()), WINDOW)

  // A counter from a time when the window was longer must not outlive the one set now.
  await valkeyCli('EXPIRE', total, '3600')
  await expectLimited(await create(newClient()), WINDOW)
  expectSeconds(await valkeyCli('TTL', total), WINDOW)
})

test('a client over its hourly quota is refused, and the operator can find, block and unblock it', async () => {
  const client = newClient()
  const commit = async () =>
    commitNote(OPS_SERVER, await reserveNote(OPS_SERVER, { client }), { client, textBytes: 60_000 })
  // Only the first five are shown, and clients of earlier runs could be ahead of this one.
  await forget('nyanbin:ops:rej:*')
  await forget('nyanbin:ops:block:*')
  // The table of refused clients is full. A newcomer takes the place of the lowest and counts on from there, or it would
  // never show up. There are two tables, in case the hour ends meanwhile.
  const hour = Math.floor(Date.now() / 3_600_000)
  const tables = [hour, hour + 1].map((at) => `nyanbin:ops:rej:commit:${at}`)
  const crowd = "for other = 1, 1024 do redis.call('ZADD', KEYS[1], 5, KEYS[1] .. other) end"
  for (const table of tables) await valkeyCli('EVAL', crowd, '1', table)

  // 128 KiB an hour are enough for two of these notes.
  for (let stored = 0; stored < 2; stored += 1) expect((await commit()).status).toBe(201)
  for (let refused = 0; refused < 3; refused += 1) await expectLimited(await commit(), { least: 1, most: 3600 })
  const listed = /^ {2}commit ([0-9a-f]{32})=8$/m
  const [refusals, busiest] = (await admin('ops', 'stats')).split('\nbusiest_buckets:\n')
  expect(refusals).toMatch(listed)
  const [, bucket] = listed.exec(refusals) ?? []
  expect(busiest).toContain(`  commit ${bucket}=5`)
  for (const table of tables) expect(await valkeyCli('ZCARD', table)).toBe('1024')

  const info = (from = client) => request(OPS_SERVER, 'GET', UNKNOWN_NOTE, undefined, from)
  const block = `nyanbin:ops:block:${bucket}`
  expect(await admin('ops', 'block', bucket, '--ttl', '300')).toBe(`block ${bucket}=on ttl=300`)
  expectSeconds(await valkeyCli('TTL', block), { least: 290, most: 300 })
  // Half a second over a whole number. A client that waits as long as it is told has to find the block gone.
  await valkeyCli('PEXPIRE', block, '299499')
  const refused = await info()
  await expectLimited(refused, { least: 290, most: 300 })
  const wait = Number(refused.headers.get('retry-after')) * 1000
  expect(Number(await valkeyCli('PTTL', block))).toBeLessThanOrEqual(wait)
  expect((await info(newClient())).status).toBe(404)
  const blocked = await admin('ops', 'stats')
  expect(blocked).toContain('blocked_buckets=1\n')
  expect(blocked).toContain(`  info ${bucket}=1`)
  expect(await admin('ops', 'unblock', bucket)).toBe(`block ${bucket}=off`)
  expect((await info()).status).toBe(404)
})

test('a client that is refused has had its whole request read', async () => {
  // The limiter never looks at a body. If the refusal went out before the body had arrived, the client would see a
  // broken connection in place of it.
  const attempt = { method: 'DELETE', path: `/api/${UNKNOWN_NOTE}` }
  const large = { ...attempt, body: ' '.repeat(3_000_000) }
  const calls = [attempt, attempt, attempt, large, { method: 'GET', path: '/api/live' }]
  const answers = await overOneConnection(OPS_SERVER, calls, newClient())
  expect(answers.map(({ status, reused }) => [status, reused])).toEqual([
    [400, false],
    [400, true],
    [400, true],
    [429, true],
    [200, true],
  ])
})

test('without a trusted proxy, X-Forwarded-For names nobody', async () => {
  const counters = 'nyanbin:test:rate:info:address:*'
  await forget(counters)
  for (let sent = 0; sent < 3; sent += 1) await request(SERVER, 'GET', UNKNOWN_NOTE, undefined, newClient())
  // One key and no more: whatever runs beside this test reaches the default instance from the same address.
  expect(await valkeyCli('KEYS', counters)).toMatch(/^\S+$/)
})
