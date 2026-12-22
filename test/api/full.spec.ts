import { expect, test } from '@playwright/test'
import {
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
const expectUnavailable = (response: Response) => expectError(response, 503, 'storage_unavailable')
let limit: string | undefined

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

  // Valkey looks at its memory before a command and not after it, so one command can go far over the limit.
  await store('SETRANGE', BALLAST, `${limit}`, 'x')
  try {
    await expectUnavailable(await request(FULL_SERVER, 'POST', 'notes/reserve', { expiresIn: 60 }))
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
  } finally {
    await store('DEL', BALLAST)
  }
  expect((await commitNote(FULL_SERVER, waiting)).status).toBe(201)
})

test('while the store does not answer, the server is alive but not ready, and refuses everything else', async () => {
  // Longer than the two seconds that the server waits for an answer.
  await store('CLIENT', 'PAUSE', '4000')
  const [live, ...others] = await Promise.all([
    request(FULL_SERVER, 'GET', 'live'),
    request(FULL_SERVER, 'GET', 'ready'),
    request(FULL_SERVER, 'GET', UNKNOWN_NOTE),
    request(FULL_SERVER, 'POST', 'notes/reserve', { expiresIn: 60 }),
  ])
  expect(live.status).toBe(200)
  for (const response of others) await expectUnavailable(response)
  await waitReady(FULL_SERVER)
})
