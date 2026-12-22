import { expect, test } from '@playwright/test'
import http from 'node:http'
import { request, reserveNote, SERVER, shorten, storeNote, valkeyCli } from '../utils'

const secondsLeft = async (key: string) => Number(await valkeyCli('TTL', `nyanbin:test:${key}`))

async function valkeyTimeMs(): Promise<number> {
  const [seconds, microseconds] = (await valkeyCli('TIME')).split(/\s+/).map(Number)
  return seconds * 1000 + Math.floor(microseconds / 1000)
}

test('reservation expiry is minted from Valkey time and explicit zero removes the read cap', async () => {
  const before = await valkeyTimeMs()
  const { lifecycle } = await reserveNote(SERVER, { maxReads: 0 })
  const after = await valkeyTimeMs()

  expect(lifecycle.expiresAt).toBeGreaterThanOrEqual(before + 3_600_000)
  expect(lifecycle.expiresAt).toBeLessThanOrEqual(after + 3_600_000)
  expect(lifecycle).not.toHaveProperty('maxReads')
})

test('omitted maxReads uses the configured default', async () => {
  const response = await request(SERVER, 'POST', 'notes/reserve', { expiresIn: 3600 })
  expect(response.status).toBe(201)
  expect(await response.json()).toMatchObject({ lifecycle: { maxReads: 1 } })
})

test('the store itself ends a reservation, a note and its short code', async () => {
  const { id } = await reserveNote(SERVER)
  const reserved = await secondsLeft(`reservation:${id}`)
  expect(reserved).toBeGreaterThan(100)
  expect(reserved).toBeLessThanOrEqual(120)

  const note = await storeNote(SERVER, { password: 'nyan' })
  const { code } = await (await shorten(SERVER, note)).json()
  for (const key of [`note:${note.id}`, `short:${code}`]) {
    expect(await valkeyCli('PEXPIRETIME', `nyanbin:test:${key}`), key).toBe(String(note.lifecycle.expiresAt))
  }
})

test('a commit that is still arriving keeps its reservation alive', async () => {
  const { id } = await reserveNote(SERVER)
  const upload = http.request(`${SERVER}/api/notes/${id}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', 'content-length': 800_000 },
  })
  upload.on('error', () => {}) // It is broken off below.
  upload.write('{')
  try {
    // The usual 120 seconds, plus one for every 8,000 bytes on their way.
    await expect.poll(() => secondsLeft(`reservation:${id}`)).toBeGreaterThan(200)
    expect(await secondsLeft(`reservation:${id}`)).toBeLessThanOrEqual(220)
  } finally {
    upload.destroy()
  }
})

test('concurrent reveal consumes exactly the configured read cap', async () => {
  const { id } = await storeNote(SERVER, { maxReads: 3 })
  const reveal = async () => (await request(SERVER, 'POST', `notes/${id}/reveal`)).status
  const statuses = await Promise.all(Array.from({ length: 16 }, reveal))
  expect(statuses.sort()).toEqual([...Array(3).fill(200), ...Array(13).fill(404)])
})
