import assert from 'node:assert/strict'
import test from 'node:test'

import {
  UnconfirmedNoteError,
  createAPI,
  decryptPayload,
  encodeBase64Url,
  freeFilename,
  markFilename,
  parseNoteReference,
  sealNote,
  sealedBytes,
  sealedFileBytes,
  sealedTextBytes,
} from '../dist/shared/shared.js'

const id = '0123456789abcdefghijklmnopqrstuv'
const deleteToken = encodeBase64Url(new Uint8Array(32).fill(7))
const lifecycle = { expiresAt: 1_900_000_000_000, maxReads: 2 }
const file = { name: 'né.txt', type: 'text/plain', size: 5, data: encodeBase64Url(new TextEncoder().encode('hello')) }
const payload = { kind: 'text', format: 'plain', text: 'nya "quoted"\n✓', files: [file, { ...file, name: 'b.txt' }] }

const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } })
const refusal = (status, code) => json({ code, message: code }, status)

const missing = () => refusal(404, 'note_not_found')
const stored = () => json({ protocol: 1, lifecycle: { ...lifecycle, remainingReads: 2 }, passwordProtected: false })
const lost = () => {
  throw new TypeError('fetch failed')
}

// A server that answers as told, each time with the next answer and in the end always with the last one.
function server({ commit, info = missing, signal }) {
  const next = (answers, turn) => [answers].flat().at(turn - 1) ?? [answers].flat().at(-1)
  const seen = { commits: 0, infos: 0 }
  const api = createAPI({
    server: 'https://notes.example',
    signal,
    async fetch(url, init) {
      if (url.endsWith('/reserve')) return json({ id, deleteToken, lifecycle })
      if (init.method === 'PUT') {
        seen.commits += 1
        seen.body = JSON.parse(init.body)
        return next(commit, seen.commits)()
      }
      seen.infos += 1
      return next(info, seen.infos)()
    },
  })
  return { api, seen }
}

test('sealing goes through its stages in order and the link opens the note', async () => {
  const stages = []
  const { api, seen } = server({ commit: () => json({ id }, 201) })
  const note = await sealNote(payload, { expiresIn: 60, onStage: (stage) => stages.push(stage) }, api)
  assert.deepEqual(stages, ['reserving', 'encrypting', 'uploading'])
  assert.deepEqual({ ...note, url: undefined }, { id, url: undefined, deleteToken, lifecycle, passwordProtected: false })
  const { secret } = parseNoteReference(note.url)
  assert.deepEqual(await decryptPayload(seen.body.envelope, { id, lifecycle, secret }), payload)
  assert.equal(seen.infos, 0)
})

test('a password note gets a bare link', async () => {
  const { api, seen } = server({ commit: () => json({ id }, 201) })
  const note = await sealNote(payload, { expiresIn: 60, password: 'neko' }, api)
  assert.equal(note.url, `https://notes.example/note/${id}`)
  assert.equal(seen.body.passwordProtected, true)
  assert.deepEqual(await decryptPayload(seen.body.envelope, { id, lifecycle, password: 'neko' }), payload)
})

test('the envelope size is known before encryption', async () => {
  for (const files of [[], [file], payload.files]) {
    for (const format of ['plain', 'source', 'markdown']) {
      const { api, seen } = server({ commit: () => json({ id }, 201) })
      await sealNote({ ...payload, format, files }, { expiresIn: 60 }, api)
      const predicted = sealedBytes(format, sealedTextBytes(payload.text), files.map(sealedFileBytes))
      assert.equal(predicted, Math.floor((seen.body.envelope.length * 3) / 4))
    }
  }
})

test('a note the server stored is not lost with its answer', async () => {
  const answers = [lost, () => new Response('<html>', { status: 200 }), () => new Response('Bad gateway', { status: 504 }), () => refusal(409, 'reservation_mismatch')]
  for (const commit of answers) {
    const { api, seen } = server({ commit, info: stored })
    assert.equal((await sealNote(payload, { expiresIn: 60 }, api)).id, id)
    assert.deepEqual([seen.commits, seen.infos], [1, 1])
  }
})

test('a note the server did not store fails with its first answer', async () => {
  for (const [status, code] of [[409, 'reservation_mismatch'], [500, 'internal_error'], [503, 'writes_disabled'], [507, 'storage_pressure']]) {
    const { api, seen } = server({ commit: () => refusal(status, code) })
    await assert.rejects(sealNote(payload, { expiresIn: 60 }, api), { code, status })
    assert.equal(seen.commits, 1, code)
  }
})

test('an upload that got no answer and left no note is tried once more', async () => {
  for (const first of [lost, () => new Response('Bad gateway', { status: 502 })]) {
    const { api, seen } = server({ commit: [first, () => json({ id }, 201)] })
    assert.equal((await sealNote(payload, { expiresIn: 60 }, api)).id, id)
    assert.equal(seen.commits, 2)
  }
})

test('only the end of the reservation proves that a lost upload is not stored later', async () => {
  const gone = server({ commit: [lost, () => refusal(404, 'reservation_not_found')] })
  await assert.rejects(sealNote(payload, { expiresIn: 60 }, gone.api), { name: 'NyanbinError', code: 'reservation_not_found' })
  for (const [second, code] of [[lost, 'NETWORK_ERROR'], [() => refusal(429, 'rate_limited'), 'rate_limited'], [() => refusal(507, 'storage_pressure'), 'storage_pressure']]) {
    const { api } = server({ commit: [lost, second] })
    await assert.rejects(sealNote(payload, { expiresIn: 60 }, api), { name: 'UnconfirmedNoteError', code })
  }
})

test('a plain refusal is final and asks nothing more', async () => {
  const { api, seen } = server({ commit: () => refusal(413, 'payload_too_large'), info: stored })
  await assert.rejects(sealNote(payload, { expiresIn: 60 }, api), { code: 'payload_too_large' })
  assert.equal(seen.infos, 0)
})

test('when nobody can say whether it was stored, the error carries the note', async () => {
  const { api } = server({ commit: lost, info: lost })
  await assert.rejects(sealNote(payload, { expiresIn: 60 }, api), (error) => {
    assert.ok(error instanceof UnconfirmedNoteError)
    assert.equal(error.name, 'UnconfirmedNoteError')
    assert.equal(error.code, 'NETWORK_ERROR')
    assert.match(error.note.url, new RegExp(`^https://notes\\.example/note/${id}#[\\w-]{43}$`))
    assert.equal(error.note.deleteToken, deleteToken)
    return true
  })
})

test('an unconfirmed note can be settled later', async () => {
  const limited = () => json({ code: 'rate_limited', message: 'slow down' }, 429)
  for (const [what, commit, info, commits, end] of [
    ['it was stored', [lost], [lost, stored], 1, id],
    ['it never arrived, so it is sent again', [lost, () => json({ id }, 201)], [lost, missing], 2, id],
    ['the first upload arrives just before the second', [lost, () => refusal(409, 'reservation_mismatch')], [lost, missing, stored], 2, id],
    ['it has ended, or never was', [lost, () => refusal(404, 'reservation_not_found')], [lost, missing], 2, { name: 'NyanbinError', code: 'reservation_not_found' }],
    ['it was stored before the refusal, and has ended', [() => refusal(409, 'reservation_mismatch')], [lost, missing], 1, { name: 'NyanbinError', code: 'reservation_mismatch' }],
    ['the server still cannot be asked', [lost], [lost, limited], 1, { name: 'UnconfirmedNoteError', code: 'rate_limited', status: 429 }],
  ]) {
    const { api, seen } = server({ commit, info })
    const error = await sealNote(payload, { expiresIn: 60 }, api).then(() => assert.fail(what), (cause) => cause)
    assert.equal(error.name, 'UnconfirmedNoteError', what)
    if (typeof end === 'string') assert.equal((await error.retry()).url, error.note.url, what)
    else await assert.rejects(error.retry(), end, what)
    assert.equal(seen.commits, commits, what)
  }
})

test('an upload that was interrupted before it left is not uncertain', async () => {
  for (const stage of ['encrypting', 'uploading']) {
    const interrupt = new AbortController()
    const { api, seen } = server({ commit: lost, signal: interrupt.signal })
    const sealing = sealNote(payload, { expiresIn: 60, onStage: (now) => { if (now === stage) interrupt.abort() } }, api)
    await assert.rejects(sealing, { name: 'NyanbinError', code: 'INTERRUPTED', message: 'the request was interrupted', uncertain: false })
    assert.deepEqual([seen.commits, seen.infos], [0, 0])
  }
})

test('taken file names get the first free number before their extension', () => {
  const taken = new Set(['image.png', 'image-2.png', '.env', 'README', `${'x'.repeat(251)}.txt`])
  assert.equal(freeFilename('other.png', taken), 'other.png')
  assert.equal(freeFilename('image.png', taken), 'image-3.png')
  assert.equal(freeFilename('.env', taken), '.env-2')
  assert.equal(freeFilename('README', taken), 'README-2')
  const long = freeFilename(`${'x'.repeat(251)}.txt`, taken)
  assert.equal(long, `${'x'.repeat(249)}-2.txt`)
})

test('a mark goes before the extension, and the name stays within its limit', () => {
  assert.equal(markFilename('report.tar.gz', ' (1)'), 'report.tar (1).gz')
  assert.equal(markFilename(`${'猫'.repeat(83)}.txt`, ' (12)'), `${'猫'.repeat(82)} (12).txt`)
  // No room for a stem before this extension, so the end of the name gives way.
  const name = `a.${'x'.repeat(253)}`
  assert.equal(markFilename(name, '-2'), `${name.slice(0, 253)}-2`)
})
