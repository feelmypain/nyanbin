import assert from 'node:assert/strict'
import test from 'node:test'

import { API, createAPI } from '../dist/shared/api.js'
import { sealNote } from '../dist/shared/note.js'
import { encryptPayload, hashDeleteToken } from '../dist/shared/protocol.js'
import { deleteToken, id, info, json, lifecycle, note, secret, startServer, status } from './helpers.mjs'

const client = (fetch, options) => createAPI({ server: 'https://notes.example', fetch, ...options })

test('API uses reserve, commit, passive info, consuming reveal, and body delete paths', async () => {
  const envelope = await encryptPayload(note('nya'), { id, lifecycle, secret })
  const calls = []
  const api = client(async (url, init) => {
    calls.push({ url, method: init.method, body: init.body === undefined ? undefined : JSON.parse(init.body) })
    if (url.endsWith('/reserve')) return json({ id, deleteToken, lifecycle })
    if (init.method === 'PUT') return json({ id })
    if (init.method === 'GET') return json(info)
    if (url.endsWith('/reveal')) return json({ protocol: 1, envelope })
    return new Response(null, { status: 204 })
  })

  const reserved = await api.reserve({ expiresIn: 3600, maxReads: 2 })
  assert.deepEqual(reserved.lifecycle, lifecycle)
  await api.commit(id, { protocol: 1, envelope, lifecycle, deleteTokenHash: await hashDeleteToken(deleteToken) })
  await api.info(id)
  await api.reveal(id)
  await api.deleteNote(id, deleteToken)

  assert.deepEqual(calls.map(({ url, method }) => [new URL(url).pathname, method]), [
    ['/api/notes/reserve', 'POST'],
    [`/api/notes/${id}`, 'PUT'],
    [`/api/notes/${id}`, 'GET'],
    [`/api/notes/${id}/reveal`, 'POST'],
    [`/api/notes/${id}`, 'DELETE'],
  ])
  assert.deepEqual(calls[0].body, { expiresIn: 3600, maxReads: 2 })
  assert.deepEqual(calls[4].body, { deleteToken })
})

test('typed API errors preserve server code and reject malformed responses', async () => {
  const gone = client(async () => json({ code: 'NOTE_GONE', message: 'note is gone' }, 404))
  await assert.rejects(gone.info(id), (error) => error.code === 'NOTE_GONE' && error.status === 404)

  const malformed = client(async () => json({ protocol: 1, envelope: 'not base64url!' }))
  await assert.rejects(malformed.reveal(id), (error) => error.code === 'INVALID_BASE64URL')
})

test('clients ignore additive response fields from compatible v1 servers', async () => {
  const { limits, capabilities, branding } = status
  const future = { ...status, limits: { ...limits, more: 1 }, capabilities: { ...capabilities, more: true }, branding: { ...branding, more: '' }, more: true }
  assert.deepEqual(await client(async () => json(future)).status(), status)
})

test('reserve accepts zero as the uncapped request sentinel but lifecycle maxReads stays positive', async () => {
  let requestBody
  const uncapped = client(async (_url, init) => {
    requestBody = JSON.parse(init.body)
    return json({ id, deleteToken, lifecycle: { expiresAt: lifecycle.expiresAt } })
  })
  const reservation = await uncapped.reserve({ expiresIn: 3600, maxReads: 0 })
  assert.deepEqual(requestBody, { expiresIn: 3600, maxReads: 0 })
  assert.deepEqual(reservation.lifecycle, { expiresAt: lifecycle.expiresAt })

  const invalidLifecycle = client(async () => json({ id, deleteToken, lifecycle: { expiresAt: lifecycle.expiresAt, maxReads: 0 } }))
  await assert.rejects(invalidLifecycle.reserve({ expiresIn: 3600, maxReads: 0 }), (error) => error.code === 'INVALID_LIFECYCLE')
})

test('clients are immutable, and notes made at the same time stay on their own servers', async () => {
  const calls = []
  let releaseFirst
  const firstWaiting = new Promise((resolve) => { releaseFirst = resolve })
  const makeFetch = (label, wait) => async (url, init) => {
    calls.push([label, new URL(url).origin, init.method])
    if (wait && url.endsWith('/reserve')) await firstWaiting
    return json({ id, deleteToken, lifecycle })
  }
  const first = createAPI({ server: 'https://first.example/', fetch: makeFetch('first', true) })
  const second = createAPI({ server: 'https://second.example', fetch: makeFetch('second', false) })

  assert.equal(Object.isFrozen(API), true)
  assert.equal('setOptions' in API, false)
  assert.equal('getOptions' in API, false)
  assert.equal(Object.isFrozen(first), true)
  assert.equal(first.server, 'https://first.example')
  const firstNote = sealNote(note('nya'), { expiresIn: 3600 }, first)
  const secondNote = await sealNote(note('nya'), { expiresIn: 3600 }, second)
  releaseFirst()
  assert.equal(new URL((await firstNote).url).origin, first.server)
  assert.equal(new URL(secondNote.url).origin, second.server)
  assert.deepEqual(calls, [
    ['first', 'https://first.example', 'POST'],
    ['second', 'https://second.example', 'POST'],
    ['second', 'https://second.example', 'PUT'],
    ['first', 'https://first.example', 'PUT'],
  ])
})

test('a 429 error carries Retry-After in seconds', async () => {
  const limited = (headers) => client(async () => new Response(JSON.stringify({ code: 'rate_limited', message: 'Too many requests' }), { status: 429, headers }))

  await assert.rejects(
    limited({ 'Retry-After': '17' }).info(id),
    (error) => error.code === 'rate_limited' && error.status === 429 && error.retryAfter === 17,
  )
  // The HTTP date form, as an intermediary may send it.
  await assert.rejects(
    limited({ 'Retry-After': new Date(Date.now() + 90_000).toUTCString() }).info(id),
    (error) => error.retryAfter > 80 && error.retryAfter <= 90,
  )
  await assert.rejects(limited({}).info(id), (error) => error.status === 429 && error.retryAfter === undefined)
  await assert.rejects(limited({ 'Retry-After': 'soon' }).info(id), (error) => error.retryAfter === undefined)

  const unavailable = client(async () => new Response(JSON.stringify({ code: 'writes_disabled', message: 'off' }), { status: 503, headers: { 'Retry-After': '17' } }))
  await assert.rejects(unavailable.info(id), (error) => error.status === 503 && error.retryAfter === undefined)
})

test('a request that outlives the timeout fails as a network error', async () => {
  // A server that never answers: the request ends only when its signal fires.
  const silent = client((_url, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason))
  }), { timeoutMs: 20 })
  await assert.rejects(silent.info(id), (error) => error.code === 'NETWORK_ERROR' && /in time/.test(error.message))

  // A server that sends headers and then stalls inside the body.
  const stalled = client(async (_url, { signal }) => new Response(new ReadableStream({
    start(controller) {
      signal.addEventListener('abort', () => controller.error(signal.reason))
    },
  })), { timeoutMs: 20 })
  await assert.rejects(stalled.info(id), (error) => error.code === 'NETWORK_ERROR' && error.status === 200)

  // A failure that is not the timeout keeps its own message.
  const refused = client(async () => { throw new TypeError('fetch failed') })
  await assert.rejects(refused.info(id), (error) => error.code === 'NETWORK_ERROR' && /could not reach/.test(error.message))

  assert.throws(() => createAPI({ timeoutMs: 0 }), RangeError)
})

const reveal = { protocol: 1, envelope: 'damaged' }
const arrived = () => new Promise((resolve) => setImmediate(resolve))

test('the timeout counts the silence, not the length of the answer', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  // This one has a clock of its own, so a limit made with it would go unnoticed here.
  t.mock.method(AbortSignal, 'timeout', (milliseconds) => {
    const controller = new AbortController()
    setTimeout(() => controller.abort(), milliseconds)
    return controller.signal
  })
  let body
  const slow = client(async (_url, { signal }) => new Response(new ReadableStream({
    start(controller) {
      body = controller
      signal.addEventListener('abort', () => controller.error(signal.reason))
    },
  })), { timeoutMs: 1_000 })
  const answer = slow.info(id)
  for (const byte of new TextEncoder().encode(JSON.stringify(info))) {
    await arrived()
    t.mock.timers.tick(999)
    body.enqueue(Uint8Array.of(byte))
  }
  await arrived()
  body.close()
  assert.deepEqual(await answer, info)

  const stalled = slow.info(id)
  await arrived()
  body.enqueue(Uint8Array.of(0x7b))
  await arrived()
  t.mock.timers.tick(1_000)
  await assert.rejects(stalled, { code: 'NETWORK_ERROR', message: 'the Nyanbin server did not respond in time' })
})

test('a large body gets the time for its upload on top, and goes out in pieces', async (t) => {
  const envelope = await encryptPayload(note('x'.repeat(2_000_000)), { id, lifecycle, secret })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let sent
  const silent = client((_url, init) => new Promise((_resolve, reject) => {
    sent = init
    init.signal.addEventListener('abort', () => reject(init.signal.reason))
  }), { timeoutMs: 1_000 })
  const request = { protocol: 1, envelope, lifecycle, deleteTokenHash: await hashDeleteToken(deleteToken) }
  const commit = silent.commit(id, request)
  await arrived()
  assert.deepEqual(JSON.parse(await sent.body.text()), request)
  for await (const piece of sent.body.stream()) assert.ok(piece.length <= 65_536)
  // 64 kbit/s are eight bytes in a millisecond.
  t.mock.timers.tick(1_000 + Math.floor(sent.body.size / 8) - 1)
  assert.equal(sent.signal.aborted, false)
  t.mock.timers.tick(2)
  await assert.rejects(commit, { code: 'NETWORK_ERROR' })
})

test('a refusal after a redirect names the address to use', async (t) => {
  const target = await startServer(t, {})
  const old = await startServer(t, { 'POST /api/notes/reserve': (response) => response.writeHead(301, { Location: `${target.origin}/api/notes/reserve` }).end() })
  await assert.rejects(createAPI({ server: old.origin }).reserve({ expiresIn: 60 }), (error) =>
    error.status === 404 && error.message.endsWith(`. This address redirects; use ${target.origin} instead`))
  assert.deepEqual(target.seen.map(({ route }) => route), ['GET /api/notes/reserve'])
})

test('a failed connection says why, where the platform tells', async () => {
  const failing = (cause) => client(async () => { throw new TypeError('fetch failed', { cause }) })
  await assert.rejects(failing(Object.assign(new Error('self-signed certificate'), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' })).status(), {
    code: 'NETWORK_ERROR',
    message: 'could not reach the Nyanbin server (DEPTH_ZERO_SELF_SIGNED_CERT)',
  })
  await assert.rejects(failing(undefined).status(), { message: 'could not reach the Nyanbin server' })
})

test('only a 204 confirms a deletion', async () => {
  for (const answer of [() => json({}), () => json([]), () => new Response('<html>')]) {
    await assert.rejects(client(async () => answer()).deleteNote(id, deleteToken), { code: 'INVALID_RESPONSE', status: 200, uncertain: true })
  }
})

test('a request may have taken effect unless it was refused or never sent', async () => {
  const uncertain = async (answer, operation = (api) => api.reveal(id)) => {
    let error
    await operation(client(async () => answer)).catch((cause) => { error = cause })
    return error.uncertain
  }
  assert.equal(await uncertain(json(reveal)), true)
  assert.equal(await uncertain(json({}, 503)), true)
  assert.equal(await uncertain(json({}, 408)), true)
  assert.equal(await uncertain(json({}, 404)), false)
  assert.equal(await uncertain(json(reveal), (api) => api.reveal('too short')), false)
})

test('without a server, a request outside a browser says so', async () => {
  for (const api of [API, createAPI(), createAPI({ server: '' })]) await assert.rejects(api.status(), { code: 'INVALID_LINK', message: 'no server was given' })
})

test('invalid lifecycle arguments are not blamed on the server', async () => {
  const api = client(async () => assert.fail('nothing may be sent'))
  for (const request of [{ expiresIn: 0 }, { expiresIn: 60, maxReads: -1 }, { expiresIn: 60, maxReads: 1.5 }, { expiresIn: 60, views: 1 }]) {
    await assert.rejects(api.reserve(request), { code: 'INVALID_LIFECYCLE' })
  }
})

test('text formats this client does not know are left out', async () => {
  const answer = { ...status, capabilities: { ...status.capabilities, formats: ['plain', 'asciidoc', 7, 'markdown'] } }
  assert.deepEqual((await client(async () => json(answer)).status()).capabilities.formats, ['plain', 'markdown'])
})
