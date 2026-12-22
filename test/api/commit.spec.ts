import { expect, test } from '@playwright/test'
import { commitBody, expectError, request, reserveNote, SERVER, UNKNOWN_NOTE, type ApiReservation } from '../utils'
import { overOneConnection } from './connection'

const YEAR = 365 * 86_400_000

test('a reservation outside the limits of the server is refused', async () => {
  const { limits } = await (await request(SERVER, 'GET', 'status')).json()
  for (const [body, code] of [
    [{ expiresIn: limits.maxExpiresIn + 1 }, 'invalid_lifecycle'],
    [{ expiresIn: 0 }, 'invalid_lifecycle'],
    [{ expiresIn: 3600, maxReads: limits.maxReads + 1 }, 'invalid_lifecycle'],
    [{ expiresIn: 3600, other: 1 }, 'invalid_json'],
    [[3600, 1], 'invalid_json'],
  ] as const) {
    await expectError(await request(SERVER, 'POST', 'notes/reserve', body), 400, code)
  }
})

test('a wrong commit is refused, stores nothing, and leaves the reservation to the right one', async () => {
  const reservation = await reserveNote(SERVER, { maxReads: 1 })
  const { id, deleteToken, lifecycle } = reservation
  const right = await commitBody(reservation)
  // What a client commits that took the reservation for a different one, envelope included.
  const taken = (change: Partial<ApiReservation>) => commitBody({ ...reservation, ...change })
  const moreReads = await taken({ lifecycle: { ...lifecycle, maxReads: 100 } })
  const longerLife = await taken({ lifecycle: { ...lifecycle, expiresAt: lifecycle.expiresAt + YEAR } })
  const otherNote = await taken({ id: 'A'.repeat(32) })

  for (const [what, commit, status, code] of [
    ['more reads than reserved', moreReads, 409, 'reservation_mismatch'],
    ['a longer life than reserved', longerLife, 409, 'reservation_mismatch'],
    ['the delete token of someone else', await taken({ deleteToken: 'A'.repeat(43) }), 409, 'reservation_mismatch'],
    ['an envelope for more reads', { ...right, envelope: moreReads.envelope }, 409, 'reservation_mismatch'],
    ['an envelope for a longer life', { ...right, envelope: longerLife.envelope }, 409, 'reservation_mismatch'],
    ['an envelope for another note', { ...right, envelope: otherNote.envelope }, 400, 'invalid_envelope'],
    // The first character is the upper part of the version.
    ['an envelope of another version', { ...right, envelope: right.envelope.replace('A', 'B') }, 400, 'invalid_envelope'],
    ['an envelope without its end', { ...right, envelope: right.envelope.slice(0, 116) }, 400, 'invalid_envelope'],
    ['an envelope with padding', { ...right, envelope: `${right.envelope}=` }, 400, 'invalid_envelope'],
    ['a malformed hash', { ...right, deleteTokenHash: right.deleteTokenHash.toUpperCase() }, 400, 'invalid_request'],
    ['another protocol', { ...right, protocol: 2 }, 400, 'invalid_request'],
    ['zero reads', { ...right, lifecycle: { ...lifecycle, maxReads: 0 } }, 400, 'invalid_lifecycle'],
    ['an unknown field', { ...right, other: 1 }, 400, 'invalid_json'],
    ['an unknown field in the lifecycle', { ...right, lifecycle: { ...lifecycle, other: 1 } }, 400, 'invalid_json'],
    ['an array', Object.values(right), 400, 'invalid_json'],
    ['an array for the lifecycle', { ...right, lifecycle: Object.values(lifecycle) }, 400, 'invalid_json'],
  ] as const) {
    await test.step(what, async () => {
      await expectError(await request(SERVER, 'PUT', `notes/${id}`, commit), status, code)
      await expectError(await request(SERVER, 'GET', `notes/${id}`), 404, 'note_not_found')
    })
  }
  expect((await request(SERVER, 'PUT', `notes/${id}`, right)).status).toBe(201)

  // An array does not pass for the object around a delete token either.
  for (const [method, path] of [['DELETE', id], ['POST', `${id}/short`]] as const) {
    await expectError(await request(SERVER, method, `notes/${path}`, [deleteToken]), 400, 'invalid_json')
  }
})

test('a note is stored once, however often its commit arrives', async () => {
  const reservation = await reserveNote(SERVER)
  const commit = await commitBody(reservation)
  const send = () => request(SERVER, 'PUT', `notes/${reservation.id}`, commit)
  const answers = await Promise.all([send(), send(), send(), send(), send(), send()])
  const [stored, ...repeated] = answers.sort((one, other) => one.status - other.status)
  expect(stored.status).toBe(201)
  for (const answer of repeated) await expectError(answer, 409, 'reservation_mismatch')

  // Once the note is gone, nothing tells its reservation from one that never was.
  const { id, deleteToken } = reservation
  expect((await request(SERVER, 'DELETE', `notes/${id}`, { deleteToken })).status).toBe(204)
  await expectError(await send(), 404, 'reservation_not_found')
})

test('an envelope may be as large as the server says, and not a byte larger', async () => {
  const { limits } = await (await request(SERVER, 'GET', 'status')).json()
  const reservation = await reserveNote(SERVER)
  const { envelope } = await commitBody(reservation, { textBytes: 1 })
  const largestText = limits.maxEnvelopeBytes - Math.floor((envelope.length * 3) / 4) + 1
  const send = (commit: object) => request(SERVER, 'PUT', `notes/${reservation.id}`, commit)

  const tooLarge = await commitBody(reservation, { textBytes: largestText + 1 })
  await expectError(await send(tooLarge), 413, 'payload_too_large')
  await expectError(await send({ ...tooLarge, envelope: tooLarge.envelope.replace('A', 'B') }), 400, 'invalid_envelope')
  expect((await send(await commitBody(reservation, { textBytes: largestText }))).status).toBe(201)
  await request(SERVER, 'DELETE', `notes/${reservation.id}`, { deleteToken: reservation.deleteToken })
})

test('only a commit may be larger than 16 KiB, and the connection survives what is not', async () => {
  const send = (method: string, path: string, bytes: number) => ({ method, path: `/api/${path}`, body: ' '.repeat(bytes) })
  const answers = await overOneConnection(SERVER, [
    send('POST', 'notes/reserve', 16_384),
    send('POST', 'notes/reserve', 16_385),
    send('DELETE', UNKNOWN_NOTE, 16_385),
    send('POST', `${UNKNOWN_NOTE}/short`, 16_385),
    send('POST', 'notes/reserve', 3_000_000),
    send('PUT', UNKNOWN_NOTE, 16_385),
  ])
  expect(answers).toEqual([
    { status: 400, code: 'invalid_json', reused: false },
    ...Array(4).fill({ status: 413, code: 'payload_too_large', reused: true }),
    { status: 400, code: 'invalid_json', reused: true },
  ])
})
