import { expect, test } from '@playwright/test'
import {
  admin,
  commitNote,
  expectError,
  FULL_SERVER,
  inContainer,
  request,
  reserveNote,
  shorten,
  storeNote,
  UNKNOWN_NOTE,
  waitReady,
} from '../utils'

// One after the other, because each test puts the whole store out of order for a while.
test.describe.configure({ mode: 'serial' })

const BALLAST = 'nyanbin:full:ballast'
const store = (...args: string[]) => inContainer('valkey-tiny', 'valkey-cli', '--raw', ...args)
const reserve = () => request(FULL_SERVER, 'POST', 'notes/reserve', { expiresIn: 60 })
const expectUnavailable = (response: Response) => expectError(response, 503, 'storage_unavailable')
let limit: string | undefined

/** Runs `steps` while the store holds more than it may. */
async function whileFull(steps: () => Promise<void>): Promise<void> {
  // Valkey looks at its memory before a command and not after it, so one command can go far over the limit.
  await store('SETRANGE', BALLAST, `${limit}`, 'x')
  try {
    await steps()
  } finally {
    await store('DEL', BALLAST)
  }
}

test.beforeAll(async () => {
  ;[, limit] = (await store('CONFIG', 'GET', 'maxmemory')).split('\n')
  test.skip(!limit, 'This store knows no `maxmemory`')
  await store('DEL', BALLAST)
  await waitReady(FULL_SERVER)
})

test('a full store takes nothing new, but notes in it can still be read and deleted', async () => {
  const reveal = (id: string) => request(FULL_SERVER, 'POST', `notes/${id}/reveal`)
  const unlimited = await storeNote(FULL_SERVER, { maxReads: 0 })
  const thrice = await storeNote(FULL_SERVER, { maxReads: 3 })
  const once = await storeNote(FULL_SERVER, { maxReads: 1 })
  const shortened = await storeNote(FULL_SERVER, { password: 'nyan' })
  const { code } = await (await shorten(FULL_SERVER, shortened)).json()
  const unshortened = await storeNote(FULL_SERVER, { password: 'nyan' })
  const waiting = await reserveNote(FULL_SERVER)

  await whileFull(async () => {
    await expectUnavailable(await reserve())
    await expectUnavailable(await commitNote(FULL_SERVER, waiting))
    await expectUnavailable(await shorten(FULL_SERVER, unshortened))

    const info = await request(FULL_SERVER, 'GET', `notes/${thrice.id}`)
    expect(await info.json()).toMatchObject({ lifecycle: { remainingReads: 3 } })
    for (const { id } of [unlimited, thrice, thrice, thrice, once]) expect((await reveal(id)).status).toBe(200)
    for (const { id } of [thrice, once]) await expectError(await reveal(id), 404, 'note_not_found')

    const lookUp = await request(FULL_SERVER, 'GET', `short/${code}`)
    expect(await lookUp.json()).toEqual({ id: shortened.id })
    await expectError(await request(FULL_SERVER, 'GET', 'short/000000'), 404, 'note_not_found')
    for (const { id, deleteToken } of [unlimited, shortened, unshortened]) {
      expect((await request(FULL_SERVER, 'DELETE', `notes/${id}`, { deleteToken })).status).toBe(204)
    }
  })
  expect((await commitNote(FULL_SERVER, waiting)).status).toBe(201)
})

test('the operator can still act on a full store', async () => {
  const { id } = await storeNote(FULL_SERVER)
  const bucket = 'f'.repeat(32)
  await whileFull(async () => {
    expect(await admin('full', 'switch', 'writes_off', 'on')).toBe('switch writes_off=on')
    await expectError(await reserve(), 503, 'writes_disabled')
    expect(await admin('full', 'switch', 'writes_off', 'off')).toBe('switch writes_off=off')
    expect(await admin('full', 'block', bucket)).toBe(`block ${bucket}=on ttl=3600`)
    expect(await admin('full', 'unblock', bucket)).toBe(`block ${bucket}=off`)
    expect(await admin('full', 'resync')).toMatch(/^storage bytes=\d+ notes=\d+$/)
    expect(await admin('full', 'revoke', id, '--yes')).toBe(`revoke ${id}=deleted`)
  })
})

test('while the store does not answer, the server is alive but not ready, and refuses everything else', async () => {
  // Longer than the two seconds that the server waits for an answer.
  await store('CLIENT', 'PAUSE', '4000')
  const [live, ...others] = await Promise.all([
    request(FULL_SERVER, 'GET', 'live'),
    request(FULL_SERVER, 'GET', 'ready'),
    request(FULL_SERVER, 'GET', UNKNOWN_NOTE),
    reserve(),
  ])
  expect(live.status).toBe(200)
  for (const response of others) await expectUnavailable(response)
  await waitReady(FULL_SERVER)
})
