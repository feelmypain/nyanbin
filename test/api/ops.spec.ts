import { expect, test } from '@playwright/test'
import { setTimeout as sleep } from 'node:timers/promises'
import {
  admin,
  commitNote,
  expectError,
  forget,
  PRESSURE_SERVER,
  request,
  reserveNote,
  shorten,
  storeNote,
  valkeyCli,
  waitReady,
} from '../utils'

// One after the other, because storage and switches are those of the whole pressure instance.
test.describe.configure({ mode: 'serial' })

const PREFIX = 'nyanbin:pressure:'
// The budget of docker-compose.dev.yaml, and the two marks at which the instance gets pickier.
const BUDGET = 1_100_000
const SOFT = (BUDGET / 10) * 9
const HARD = (BUDGET / 50) * 49
// Above the 65,536 bytes that count as small.
const LARGE = { textBytes: 70_000 }

/** Bytes that the notes of the running test count, as far as they came from `store`. */
let held = 0

// What `stored_footprint` in packages/backend/src/store.rs makes of a note: the size that the allocator
// hands out for its envelope, and 1 KiB for the rest.
function footprint({ envelope }: { envelope: string }): number {
  const length = envelope.length + 16
  let step = 16
  while (step * 8 < length) step *= 2
  return Math.ceil(length / step) * step + 1024
}

async function store(options: Parameters<typeof storeNote>[1] = {}) {
  const note = await storeNote(PRESSURE_SERVER, options)
  held += footprint(note)
  return note
}

/** Stores small notes until `held` has just passed `bytes`. Returns when the last one expires. */
async function fillTo(bytes: number, expiresIn?: number): Promise<number> {
  let lastExpiry = 0
  while (held < bytes) {
    // A text takes up to two thirds more in the store.
    const textBytes = Math.min(60_000, Math.max(64, Math.floor((bytes - held) * 0.6) - 1000))
    lastExpiry = (await store({ textBytes, expiresIn })).lifecycle.expiresAt
  }
  return lastExpiry
}

const stats = async () => (await admin('pressure', 'stats')).split('\n')
const lookUp = (code: string) => request(PRESSURE_SERVER, 'GET', `short/${code}`)
const expectStoragePressure = (response: Response) => expectError(response, 507, 'storage_pressure')

test.beforeAll(() => waitReady(PRESSURE_SERVER))

// Every test starts with an empty store, and all switches off.
test.beforeEach(async () => {
  held = 0
  await forget(`${PREFIX}*`)
})

test('storage held by expired notes is released without waiting for a resync', async () => {
  const lastExpiry = await fillTo(HARD, 10)
  const waiting = await reserveNote(PRESSURE_SERVER)
  await expectStoragePressure(await commitNote(PRESSURE_SERVER, waiting))
  // The instance adds up its notes once an hour, so only their expiry can explain what follows.
  await sleep(lastExpiry - Date.now() + 500)
  expect((await commitNote(PRESSURE_SERVER, waiting)).status).toBe(201)
})

test('storage held by a note is released by its final read', async () => {
  // Together they are over the budget.
  const large = { textBytes: 500_000 }
  const { id } = await store({ ...large, maxReads: 1 })
  const waiting = await reserveNote(PRESSURE_SERVER)
  await expectStoragePressure(await commitNote(PRESSURE_SERVER, waiting, large))
  expect((await request(PRESSURE_SERVER, 'POST', `notes/${id}/reveal`)).status).toBe(200)
  expect((await commitNote(PRESSURE_SERVER, waiting, large)).status).toBe(201)
})

test('storage pressure brownout: large commits go first, then all commits', async () => {
  // The last large note that fits below the first mark.
  await fillTo(SOFT - 110_000)
  await store(LARGE)
  await fillTo(SOFT)
  const waiting = await reserveNote(PRESSURE_SERVER)
  await expectStoragePressure(await commitNote(PRESSURE_SERVER, waiting, LARGE))
  await store()
  await fillTo(HARD)
  await expectStoragePressure(await commitNote(PRESSURE_SERVER, waiting))
})

test('each switch refuses what it stands for and nothing else, until it is off', async () => {
  const turn = async (name: string, state: 'on' | 'off') =>
    expect(await admin('pressure', 'switch', name, state)).toBe(`switch ${name}=${state}`)
  const note = await store({ password: 'nyan' })
  const { code } = await (await shorten(PRESSURE_SERVER, note)).json()
  const [small, large] = [await reserveNote(PRESSURE_SERVER), await reserveNote(PRESSURE_SERVER)]
  const reserve = () => request(PRESSURE_SERVER, 'POST', 'notes/reserve', { expiresIn: 60 })
  const commitSmall = () => commitNote(PRESSURE_SERVER, small)
  const commitLarge = () => commitNote(PRESSURE_SERVER, large, LARGE)
  const shortLinks = [() => shorten(PRESSURE_SERVER, note), () => lookUp(code)]

  await turn('writes_off', 'on')
  for (const write of [reserve, commitSmall, commitLarge]) await expectError(await write(), 503, 'writes_disabled')
  for (const link of shortLinks) expect((await link()).status).toBe(200)
  await turn('writes_off', 'off')

  await turn('writes_small_only', 'on')
  await expectStoragePressure(await commitLarge())
  expect((await commitSmall()).status).toBe(201)
  expect((await stats()).filter((line) => line.startsWith('switch.'))).toEqual([
    'switch.writes_off=false',
    'switch.writes_small_only=true',
    'switch.short_off=false',
    'switch.resolve_hardened=false',
  ])
  await turn('writes_small_only', 'off')

  await turn('short_off', 'on')
  for (const link of shortLinks) await expectError(await link(), 503, 'short_disabled')
  expect((await commitLarge()).status).toBe(201)
  await turn('short_off', 'off')
  for (const link of shortLinks) expect((await link()).status).toBe(200)
})

test('a switch is on only when its key holds "1"', async () => {
  // What a hand-typed `SET … 0` leaves behind. `nyanbin-admin stats` shows it as off, so it must be off.
  await valkeyCli('MSET', `${PREFIX}switch:writes_off`, '0', `${PREFIX}switch:writes_small_only`, '0')
  expect(await stats()).toContain('switch.writes_off=false')
  await store(LARGE)
})

test('the operator sees what is stored, can measure it again, and can delete a note', async () => {
  const kept = await store(LARGE)
  const revoked = await store({ password: 'nyan' })
  const { code } = await (await shorten(PRESSURE_SERVER, revoked)).json()
  expect(await stats()).toEqual(
    expect.arrayContaining([
      `storage_bytes=${held}`,
      `storage_budget_bytes=${BUDGET}`,
      `storage_used_percent=${Math.floor((held / BUDGET) * 100)}`,
      '  reserve=2',
      '  commit=2',
      '  short_create=1',
    ]),
  )

  // The count has drifted, and the ledger behind it knows only a note that somebody deleted by hand. The mark that
  // says all notes were measured has gone with every other key before this test.
  const stray = 'n'.repeat(32)
  await valkeyCli('SET', `${PREFIX}meter:bytes`, '7')
  await valkeyCli('DEL', `${PREFIX}meter:expiry`, `${PREFIX}meter:sizes`)
  await valkeyCli('ZADD', `${PREFIX}meter:expiry`, String(Date.now() + 3_600_000), stray)
  await valkeyCli('HSET', `${PREFIX}meter:sizes`, stray, '5000')
  expect(await stats()).toContain('storage_measured=false')
  expect(await admin('pressure', 'resync')).toBe(`storage bytes=${held} notes=2`)
  expect(await stats()).toContain('storage_measured=true')

  const revoke = () => admin('pressure', 'revoke', revoked.id, '--yes')
  expect(await revoke()).toBe(`revoke ${revoked.id}=deleted`)
  expect(await revoke()).toBe(`revoke ${revoked.id}=not_found`)
  await expectError(await request(PRESSURE_SERVER, 'GET', `notes/${revoked.id}`), 404, 'note_not_found')
  expect(await valkeyCli('EXISTS', `${PREFIX}short:${code}`)).toBe('0')
  expect(await stats()).toContain(`storage_bytes=${footprint(kept)}`)
})

test('a request that cannot be counted is refused', async () => {
  const { id } = await store()
  await valkeyCli('SET', `${PREFIX}rate:info:global`, 'not a number')
  await expectError(await request(PRESSURE_SERVER, 'GET', `notes/${id}`), 503, 'storage_unavailable')
})

test('a short code whose note is gone from the store stops resolving and frees its number', async () => {
  // What is left when Valkey evicts a note, or an operator deletes its key by hand.
  await valkeyCli('SET', `${PREFIX}short:000001`, 'n'.repeat(32), 'EX', '60')
  await expectError(await lookUp('000001'), 404, 'note_not_found')
  expect(await valkeyCli('EXISTS', `${PREFIX}short:000001`)).toBe('0')
})

test('a surge of unknown short codes arms the tripwire, but never replaces an operator hold', async () => {
  const tripwire = `${PREFIX}switch:resolve_hardened`
  const valkeyNumber = async (...args: string[]) => Number(await valkeyCli(...args))
  const surge = async () => {
    // Thirty misses within one minute arm it; twice as many also do so across a minute's end.
    for (let batch = 0; batch < 6; batch += 1) {
      const misses = await Promise.all(Array.from({ length: 10 }, (_, digit) => lookUp(`99999${digit}`)))
      expect(new Set(misses.map(({ status }) => status))).toEqual(new Set([404]))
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
  const counted = await valkeyNumber('GET', `${PREFIX}rate:short_resolve:global`)
  await expectError(await lookUp('999999'), 404, 'note_not_found')
  expect(await valkeyNumber('GET', `${PREFIX}rate:short_resolve_hardened:global`)).toBeGreaterThanOrEqual(1)
  expect(await valkeyNumber('GET', `${PREFIX}rate:short_resolve:global`)).toBeLessThanOrEqual(counted)

  await admin('pressure', 'switch', 'resolve_hardened', 'on')
  await surge()
  expect(await valkeyNumber('TTL', tripwire)).toBe(-1)
})
