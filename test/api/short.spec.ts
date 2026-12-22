import { expect, test } from '@playwright/test'
import { expectError, request, SERVER, shorten, storeNote, valkeyCli } from '../utils'

test('short creation is refused for notes without a password', async () => {
  const note = await storeNote(SERVER)
  await expectError(await shorten(SERVER, note), 409, 'short_link_requires_password')
})

test('short creation requires the real delete capability', async () => {
  const note = await storeNote(SERVER, { password: 'nyan' })
  await expectError(await shorten(SERVER, { ...note, deleteToken: 'A'.repeat(43) }), 403, 'invalid_delete_token')
})

test('short codes resolve to the note id and are idempotent per note', async () => {
  const note = await storeNote(SERVER, { password: 'nyan' })
  const [first, again] = [await shorten(SERVER, note), await shorten(SERVER, note)]
  expect([first.status, again.status]).toEqual([201, 200])
  const { code } = await first.json()
  expect(await again.json()).toEqual({ code })
  expect(await (await request(SERVER, 'GET', `short/${code}`)).json()).toEqual({ id: note.id })
})

test('a short code is removed together with its note', async () => {
  const [deleted, readOnce] = await Promise.all(
    [5, 1].map(async (maxReads) => {
      const note = await storeNote(SERVER, { password: 'nyan', maxReads })
      const { code } = await (await shorten(SERVER, note)).json()
      return { ...note, key: `nyanbin:test:short:${code}` }
    }),
  )
  const left = () => valkeyCli('EXISTS', deleted.key, readOnce.key)
  expect(await left()).toBe('2')
  await request(SERVER, 'DELETE', `notes/${deleted.id}`, { deleteToken: deleted.deleteToken })
  await request(SERVER, 'POST', `notes/${readOnce.id}/reveal`)

  // Both codes stop resolving either way. They must also be gone from the
  // store: a key left behind keeps its code taken until the note's expiry.
  expect(await left()).toBe('0')
})
