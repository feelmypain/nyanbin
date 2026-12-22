import { expect, test } from '@playwright/test'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import {
  commitNote,
  PRESSURE_SERVER,
  reserveNote,
  valkeyCli,
  waitReady,
  type ApiReservation,
} from '../utils'

// Strictly in order, because storage pressure and switches change the state of the whole pressure instance.
test.describe.configure({ mode: 'serial' })

// Mirrors the pressure service overrides in docker-compose.dev.yaml.
const STORAGE_BUDGET = 250_000
const LARGE_COMMIT_THRESHOLD = 65_536
const SOFT_PRESSURE_BYTES = (STORAGE_BUDGET / 10) * 9
const HARD_PRESSURE_BYTES = (STORAGE_BUDGET / 50) * 49

// Mirrors `stored_footprint` in packages/backend/src/store.rs: the meter counts
// a note's envelope as stored (base64url text, plus its string header) rounded
// up to the allocator's size class, plus a fixed 1024 bytes per note.
function storedFootprint(envelopeBytes: number): number {
  const stored = Math.ceil((envelopeBytes * 4) / 3) + 16
  let step = 16
  while (step * 8 < stored) step *= 2
  return Math.ceil(stored / step) * step + 1024
}

// Text for a note whose footprint stays within `gap` meter bytes, capped at
// 40 KiB so fills stay far below the large-commit line: base64 adds a third,
// size classes up to a quarter more, and framing ~150 bytes.
function textFor(gap: number): number {
  return Math.min(40 * 1024, Math.max(64, Math.floor((gap - 1024) * 0.6) - 200))
}

const PREFIX = 'nyanbin:pressure'
const committed: Array<Pick<ApiReservation, 'id' | 'deleteToken'>> = []
let occupiedBytes = 0

// Number(…) also turns the shell's trailing newline into nothing.
const valkeyNumber = async (...args: string[]) => Number(await valkeyCli(...args))
const resolveShort = (code: string) => fetch(`${PRESSURE_SERVER}/api/short/${code}`)

// The operator's tool, run where the runbook runs it: inside the app container.
async function admin(...args: string[]): Promise<string> {
  const compose = ['compose', '-f', 'docker-compose.dev.yaml', 'exec', '-T', 'pressure']
  const { stdout } = await promisify(execFile)('docker', [...compose, 'nyanbin-admin', ...args])
  return stdout
}

async function expectErrorBody(response: Response, status: number, code: string): Promise<void> {
  expect(response.status).toBe(status)
  const body = (await response.json()) as Record<string, unknown>
  expect(Object.keys(body).sort()).toEqual(['code', 'message'])
  expect(body.code).toBe(code)
}

// Commits a note expected to succeed and tracks it for meter accounting and cleanup.
async function commitTracked(textBytes: number): Promise<void> {
  const reservation = await reserveNote(PRESSURE_SERVER, { maxReads: 0 })
  const { response, envelopeBytes } = await commitNote(PRESSURE_SERVER, reservation, { textBytes })
  expect([200, 201], `commit of ~${textBytes} bytes must succeed below pressure`).toContain(
    response.status,
  )
  committed.push({ id: reservation.id, deleteToken: reservation.deleteToken })
  occupiedBytes += storedFootprint(envelopeBytes)
}

test.beforeAll(async () => {
  await waitReady(PRESSURE_SERVER)
})

// Deleting the committed notes decrements the storage meter, so local re-runs start from
// a drained budget instead of a poisoned one. Switch keys are likewise removed.
test.afterAll(async () => {
  const switches = ['writes_off', 'writes_small_only', 'short_off', 'resolve_hardened']
  await valkeyCli('DEL', ...switches.map((name) => `${PREFIX}:switch:${name}`))
  for (const note of committed) {
    await fetch(`${PRESSURE_SERVER}/api/notes/${note.id}`, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ deleteToken: note.deleteToken }),
    }).catch(() => {})
  }
})

// Approaches a meter target from below without overshooting the next threshold:
// each chunk fits the remaining gap, and only the last, smallest one crosses it.
async function fillTo(targetBytes: number): Promise<void> {
  while (occupiedBytes < targetBytes) await commitTracked(textFor(targetBytes - occupiedBytes))
}

test('storage held by expired notes is released without waiting for a resync', async () => {
  // Fill past the hard threshold with notes that only live a few seconds.
  let filledBytes = 0
  let lastExpiry = 0
  while (filledBytes < HARD_PRESSURE_BYTES) {
    const reservation = await reserveNote(PRESSURE_SERVER, { expiresIn: 10, maxReads: 0 })
    const { response, envelopeBytes } = await commitNote(PRESSURE_SERVER, reservation, {
      textBytes: textFor(HARD_PRESSURE_BYTES - filledBytes),
    })
    expect([200, 201]).toContain(response.status)
    filledBytes += storedFootprint(envelopeBytes)
    lastExpiry = Math.max(lastExpiry, reservation.lifecycle.expiresAt)
  }
  const whileFull = await reserveNote(PRESSURE_SERVER, { maxReads: 0 })
  const { response: refused } = await commitNote(PRESSURE_SERVER, whileFull, { textBytes: 64 })
  await expectErrorBody(refused, 507, 'storage_pressure')

  // Once they have expired the same commit is accepted. The pressure instance
  // reconciles its meter hourly, so only the release on expiry can explain it.
  const { promise: expired, resolve } = Promise.withResolvers<void>()
  setTimeout(resolve, Math.max(0, lastExpiry - Date.now()) + 500)
  await expired
  await commitTracked(64)
})

test('storage held by a note is released by its final read', async () => {
  const oneRead = await reserveNote(PRESSURE_SERVER, { maxReads: 1 })
  const { response: stored } = await commitNote(PRESSURE_SERVER, oneRead, { textBytes: 120 * 1024 })
  expect([200, 201]).toContain(stored.status)

  // A large note no longer fits next to it ...
  const large = { textBytes: LARGE_COMMIT_THRESHOLD + 4096 }
  const tooEarly = await reserveNote(PRESSURE_SERVER, { maxReads: 0 })
  const { response: refused } = await commitNote(PRESSURE_SERVER, tooEarly, large)
  await expectErrorBody(refused, 507, 'storage_pressure')

  // ... until the only permitted read consumes the first one.
  const read = await fetch(`${PRESSURE_SERVER}/api/notes/${oneRead.id}/reveal`, { method: 'POST' })
  expect(read.status).toBe(200)
  const afterRead = await reserveNote(PRESSURE_SERVER, { maxReads: 0 })
  const { response: accepted } = await commitNote(PRESSURE_SERVER, afterRead, large)
  expect([200, 201]).toContain(accepted.status)

  // Give the bytes back so the tests below start from a near-empty meter.
  const freed = await fetch(`${PRESSURE_SERVER}/api/notes/${afterRead.id}`, {
    method: 'DELETE',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ deleteToken: afterRead.deleteToken }),
  })
  expect(freed.status).toBe(204)
})

test('a switch is on only when its key holds "1"', async () => {
  // What a hand-typed `SET … 0` leaves behind: `nyanbin-admin stats` shows
  // these switches as off, so the server must not enforce them either.
  const writesOff = 'nyanbin:pressure:switch:writes_off'
  const smallOnly = 'nyanbin:pressure:switch:writes_small_only'
  await valkeyCli('MSET', writesOff, '0', smallOnly, '0')
  try {
    const reservation = await reserveNote(PRESSURE_SERVER, { maxReads: 0 })
    const { response: stored } = await commitNote(PRESSURE_SERVER, reservation, {
      textBytes: LARGE_COMMIT_THRESHOLD + 4096,
    })
    expect([200, 201]).toContain(stored.status)
    const freed = await fetch(`${PRESSURE_SERVER}/api/notes/${reservation.id}`, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ deleteToken: reservation.deleteToken }),
    })
    expect(freed.status).toBe(204)
  } finally {
    await valkeyCli('DEL', writesOff, smallOnly)
  }
})

test('storage pressure brownout: large commits go first, then all commits', async () => {
  // Baseline: an empty meter accepts anything.
  await commitTracked(64)

  // Fill just past the soft threshold (chunks stay far below the large-commit line).
  await fillTo(SOFT_PRESSURE_BYTES)
  expect(occupiedBytes).toBeGreaterThanOrEqual(SOFT_PRESSURE_BYTES)
  expect(occupiedBytes).toBeLessThan(HARD_PRESSURE_BYTES)

  // ≥90%: large commits (decoded envelope > 65536 bytes) are refused with 507 ...
  const largeReservation = await reserveNote(PRESSURE_SERVER, { maxReads: 0 })
  const { response: largeCommit, envelopeBytes: largeBytes } = await commitNote(
    PRESSURE_SERVER,
    largeReservation,
    { textBytes: LARGE_COMMIT_THRESHOLD + 4096 },
  )
  expect(largeBytes).toBeGreaterThan(LARGE_COMMIT_THRESHOLD)
  await expectErrorBody(largeCommit, 507, 'storage_pressure')

  // ... while small commits still land.
  await commitTracked(1024)

  // Keep filling just past ≥98%: now every commit is refused, no matter how small.
  await fillTo(HARD_PRESSURE_BYTES)
  const smallReservation = await reserveNote(PRESSURE_SERVER, { maxReads: 0 })
  const { response: refusedCommit } = await commitNote(PRESSURE_SERVER, smallReservation, {
    textBytes: 64,
  })
  await expectErrorBody(refusedCommit, 507, 'storage_pressure')
})

test('the operator tool shows how full the budget is and repairs the ledger', async () => {
  // The test above filled it to 98% or a little more.
  const stats = await admin('stats')
  expect(stats).toContain(`storage_bytes=${occupiedBytes}\nstorage_budget_bytes=${STORAGE_BUDGET}\n`)
  expect(stats).toMatch(/^storage_used_percent=9[89]$/m)

  // One note the ledger has lost, one entry whose note was deleted by hand, and no mark that
  // says all notes were measured.
  const stray = 'n'.repeat(32)
  await valkeyCli('ZREM', `${PREFIX}:meter:expiry`, committed[0].id)
  await valkeyCli('ZADD', `${PREFIX}:meter:expiry`, String(Date.now() + 3_600_000), stray)
  await valkeyCli('HSET', `${PREFIX}:meter:sizes`, stray, '5000')
  await valkeyCli('DEL', `${PREFIX}:meter:measured`)
  expect(await admin('stats')).toMatch(/^storage_measured=false$/m)
  expect((await admin('resync')).trim()).toBe(`storage bytes=${occupiedBytes} notes=${committed.length}`)
  expect(await admin('stats')).toMatch(/^storage_measured=true$/m)
})

test('writes_off switch disables reserve and recovers when cleared', async () => {
  await valkeyCli('SET', 'nyanbin:pressure:switch:writes_off', '1')
  try {
    const refused = await fetch(`${PRESSURE_SERVER}/api/notes/reserve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ expiresIn: 3600 }),
    })
    await expectErrorBody(refused, 503, 'writes_disabled')
  } finally {
    await valkeyCli('DEL', 'nyanbin:pressure:switch:writes_off')
  }

  // Cleared: reserve works again (the storage meter is still hot, so stop at reserve).
  const recovered = await reserveNote(PRESSURE_SERVER, { maxReads: 0 })
  expect(recovered.id).toMatch(/^[0-9A-Za-z]{32}$/)
})

test('short_off switch disables short create and resolve and recovers when cleared', async () => {
  // Short codes require a password-protected note; delete a tracked note first so the
  // hot storage meter accepts this one small commit.
  const sacrifice = committed.pop()
  expect(sacrifice, 'pressure test must have committed notes to reclaim').toBeDefined()
  const freed = await fetch(`${PRESSURE_SERVER}/api/notes/${(sacrifice as ApiReservation).id}`, {
    method: 'DELETE',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ deleteToken: (sacrifice as ApiReservation).deleteToken }),
  })
  expect(freed.status).toBe(204)

  const reservation = await reserveNote(PRESSURE_SERVER, { maxReads: 0 })
  const { response: commit } = await commitNote(PRESSURE_SERVER, reservation, {
    textBytes: 64,
    password: 'nyan',
  })
  expect([200, 201]).toContain(commit.status)
  committed.push({ id: reservation.id, deleteToken: reservation.deleteToken })

  const short = await fetch(`${PRESSURE_SERVER}/api/notes/${reservation.id}/short`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ deleteToken: reservation.deleteToken }),
  })
  expect([200, 201]).toContain(short.status)
  const { code } = (await short.json()) as { code: string }

  await valkeyCli('SET', 'nyanbin:pressure:switch:short_off', '1')
  try {
    const refusedCreate = await fetch(`${PRESSURE_SERVER}/api/notes/${reservation.id}/short`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ deleteToken: reservation.deleteToken }),
    })
    await expectErrorBody(refusedCreate, 503, 'short_disabled')

    const refusedResolve = await fetch(`${PRESSURE_SERVER}/api/short/${code}`)
    await expectErrorBody(refusedResolve, 503, 'short_disabled')
  } finally {
    await valkeyCli('DEL', 'nyanbin:pressure:switch:short_off')
  }

  // Cleared: resolution works again and still points at the note.
  const resolved = await fetch(`${PRESSURE_SERVER}/api/short/${code}`)
  expect(resolved.status).toBe(200)
  await expect(resolved.json()).resolves.toEqual({ id: reservation.id })
})

test('a short code whose note is gone from the store stops resolving and frees its number', async () => {
  // What is left when Valkey evicts a note, or an operator deletes its key by hand.
  const code = '000001'
  await valkeyCli('SET', `${PREFIX}:short:${code}`, 'n'.repeat(32), 'EX', '60')
  await expectErrorBody(await resolveShort(code), 404, 'note_not_found')
  expect(await valkeyNumber('EXISTS', `${PREFIX}:short:${code}`)).toBe(0)
})

test('a surge of unknown short codes arms the tripwire, but never replaces an operator hold', async () => {
  const tripwire = `${PREFIX}:switch:resolve_hardened`
  const surge = async () => {
    // Thirty misses within one minute arm it; twice as many also do so across a minute's end.
    for (let batch = 0; batch < 6; batch += 1) {
      const statuses = await Promise.all(
        Array.from({ length: 10 }, async (_, digit) => (await resolveShort(`99999${digit}`)).status),
      )
      expect(new Set(statuses)).toEqual(new Set([404]))
    }
  }
  // Any value but "1" is off, so it does not stand in the way like a hold does.
  await valkeyCli('SET', tripwire, '0')
  await surge()
  const automatic = await valkeyNumber('TTL', tripwire)
  expect(automatic).toBeGreaterThan(590)
  expect(automatic).toBeLessThanOrEqual(600)

  // From then on requests are counted apart. Together with those let through
  // before, they would use up the smaller limits at once and lock everyone out.
  const counted = await valkeyNumber('GET', `${PREFIX}:rate:short_resolve:global`)
  await expectErrorBody(await resolveShort('999999'), 404, 'note_not_found')
  expect(await valkeyNumber('GET', `${PREFIX}:rate:short_resolve_hardened:global`)).toBeGreaterThanOrEqual(1)
  expect(await valkeyNumber('GET', `${PREFIX}:rate:short_resolve:global`)).toBeLessThanOrEqual(counted)

  // Set without an expiry, as `nyanbin-admin switch resolve_hardened on` does.
  await valkeyCli('SET', tripwire, '1')
  await surge()
  expect(await valkeyNumber('TTL', tripwire)).toBe(-1)
})

test('a blocked client is refused for as long as the block lasts, and counted for the operator', async () => {
  // The bucket is a keyed hash of the address, so take it from the counters this test's requests made.
  const counters = await valkeyCli('KEYS', `${PREFIX}:rate:short_resolve*:address:*`)
  const bucket = counters.trim().split(/\s+/)[0]?.split(':').at(-1) ?? ''
  expect(bucket).toMatch(/^[0-9a-f]{32}$/)
  const reserve = () =>
    fetch(`${PRESSURE_SERVER}/api/notes/reserve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ expiresIn: 3600 }),
    })
  // Half a second over a whole number, which the answer has to round up.
  await valkeyCli('SET', `${PREFIX}:block:${bucket}`, '1', 'PX', '299499')
  try {
    const refused = await reserve()
    const retryAfter = Number(refused.headers.get('retry-after'))
    expect(retryAfter).toBeGreaterThan(290)
    expect(retryAfter).toBeLessThanOrEqual(300)
    // A client that waits as long as it is told finds the block gone.
    expect(await valkeyNumber('PTTL', `${PREFIX}:block:${bucket}`)).toBeLessThanOrEqual(retryAfter * 1000)
    await expectErrorBody(refused, 429, 'rate_limited')
    const hour = Math.floor(Date.now() / 3_600_000)
    const rejected = await Promise.all(
      [hour, hour - 1].map((at) => valkeyNumber('ZSCORE', `${PREFIX}:rej:reserve:${at}`, bucket)),
    )
    expect(Math.max(...rejected)).toBeGreaterThanOrEqual(1)
  } finally {
    await valkeyCli('DEL', `${PREFIX}:block:${bucket}`)
  }
  expect((await reserve()).status).toBe(201)
})

test('the operator tool leads from a flood to the client behind it', async () => {
  const info = () => fetch(`${PRESSURE_SERVER}/api/notes/${'n'.repeat(32)}`)
  let bucket = ''
  const busiest = async () => {
    await info()
    const [, clients = ''] = (await admin('stats')).split('\nbusiest_buckets:\n')
    bucket = /^ {2}info ([0-9a-f]{32})=\d+$/m.exec(clients)?.[1] ?? ''
    return bucket
  }
  // Polled, because the window can end between the request and the look at its counter.
  await expect.poll(busiest).toMatch(/./)

  // The table of refusals is full. Whoever is refused next replaces the lowest entry and comes
  // out above it, or a client that arrives late would never show up. Two tables, in case the
  // hour ends meanwhile.
  const hour = Math.floor(Date.now() / 3_600_000)
  const tables = [hour, hour + 1].map((at) => `${PREFIX}:rej:info:${at}`)
  for (const [half, table] of tables.entries()) {
    const crowd = Array.from({ length: 1024 }, (_, client) => ['5', `${half}-${client}`])
    await valkeyCli('ZADD', table, ...crowd.flat())
  }
  expect((await admin('block', bucket)).trim()).toBe(`block ${bucket}=on ttl=3600`)
  try {
    await expectErrorBody(await info(), 429, 'rate_limited')
    const [refused] = (await admin('stats')).split('\nbusiest_buckets:\n')
    expect(refused).toMatch(new RegExp(`^ {2}info ${bucket}=6$`, 'm'))
    expect(await Promise.all(tables.map((table) => valkeyNumber('ZCARD', table)))).toEqual([1024, 1024])
  } finally {
    await admin('unblock', bucket)
    await valkeyCli('DEL', ...tables)
  }
  await expectErrorBody(await info(), 404, 'note_not_found')
})
