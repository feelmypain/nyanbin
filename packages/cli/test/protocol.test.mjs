import assert from 'node:assert/strict'
import { createDecipheriv, createHash, pbkdf2Sync } from 'node:crypto'
import test, { mock } from 'node:test'

import {
  NyanbinError,
  canonicalAadString,
  decodeBase64Url,
  decryptPayload,
  encodeBase64Url,
  encryptPayload,
  escapeTerminal,
  parseEnvelope,
  parseEnvelopeHeader,
  parseNoteReference,
  portableFilename,
  validatePayload,
  validatePortableFilename,
} from '../dist/shared/protocol.js'

const id = '0123456789abcdefghijklmnopqrstuv'
const lifecycle = { expiresAt: 1_900_000_000_000, maxReads: 3 }
const secret = Uint8Array.from({ length: 32 }, (_, index) => index)
const payload = {
  kind: 'text',
  format: 'markdown',
  text: 'Nyan 🐈\nこんにちは',
  files: [
    {
      name: 'blue cat.txt',
      type: 'text/plain',
      size: 5,
      data: encodeBase64Url(new TextEncoder().encode('nya!\n')),
    },
  ],
}

function errorCode(code) {
  return (error) => error instanceof NyanbinError && error.code === code
}

test('canonical AAD is deterministic and binds the complete immutable header', () => {
  assert.equal(
    canonicalAadString(id, lifecycle),
    '{"protocol":1,"id":"0123456789abcdefghijklmnopqrstuv","expiresAt":1900000000000,"maxReads":3}'
  )
  assert.equal(
    canonicalAadString(id, { expiresAt: lifecycle.expiresAt }),
    '{"protocol":1,"id":"0123456789abcdefghijklmnopqrstuv","expiresAt":1900000000000,"maxReads":null}'
  )
})

test('base64url has one spelling for each value', () => {
  assert.deepEqual(decodeBase64Url('AA'), new Uint8Array([0]))
  // Padding, the standard alphabet, other characters, a length that no value has, and what is no text.
  for (const value of ['AA==', 'A+', 'A/', 'A ', 'A\n', 'A\u00e9', 'A', undefined, null, 7, ['AA']]) {
    assert.throws(() => decodeBase64Url(value), { code: 'INVALID_BASE64URL', message: 'value must be canonical unpadded base64url' })
  }
  assert.throws(() => decodeBase64Url('AA', { length: 2, label: 'sample' }), { code: 'INVALID_BASE64URL', message: 'sample must decode to 2 bytes' })
  // Of the tails with two and three characters, only those pass whose unused low bits are zero.
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
  let refused = 0
  for (const second of alphabet) {
    for (const third of ['', ...alphabet]) {
      try {
        decodeBase64Url(`Z${second}${third}`)
      } catch (error) {
        assert.equal(error.message, 'value has non-zero trailing bits')
        refused += 1
      }
    }
  }
  assert.equal(refused, 60 + 64 * 48)
})

test('fixed random bytes produce a deterministic interoperable envelope', async (t) => {
  let next = 0
  t.mock.method(globalThis.crypto, 'getRandomValues', (array) => {
    for (const index of array.keys()) array[index] = next++
    return array
  })
  const envelope = await encryptPayload(payload, { id, lifecycle, secret, password: 'correct horse' })
  assert.equal(
    envelope,
    'ATAxMjM0NTY3ODlhYmNkZWZnaGlqa2xtbm9wcXJzdHV2AAABumDTOAAAAAADAAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaG73yTK1MHrPUQ0c0as5YqIcxFYW8vykFnMeQEvcTZMwwycimB1YW3VChQYJ9YwCwM4xGiu7TqKIBAp87alwE9h5Qcsg4VkX7YCgbdEparp1RkztkR_M8g692W1H-gDzc1lklRbD5UIB7YrRY_SXpzXhVcT8t2R20wvGUG53qQuzrRzka5EPjj9fQF-5yFSscBauZNet1lLUyrDF6weIFb2rpOp5ElZrA'
  )
  assert.deepEqual(parseEnvelope(envelope).lifecycle, lifecycle)
  // The secret takes no part in it, so the password alone opens the note.
  assert.deepEqual(await decryptPayload(envelope, { id, lifecycle, password: 'correct horse' }), payload)
})

test('a changed ciphertext fails authentication', async () => {
  const bytes = decodeBase64Url(await encryptPayload(payload, { id, lifecycle, secret }))
  bytes[bytes.length - 1] ^= 1
  await assert.rejects(decryptPayload(encodeBase64Url(bytes), { id, lifecycle, secret }), errorCode('AUTHENTICATION_FAILED'))
})

test('header tampering and malformed links fail before decryption', async () => {
  const envelope = await encryptPayload(payload, { id, lifecycle, secret })
  const bytes = decodeBase64Url(envelope)
  bytes[1] = 'Z'.charCodeAt(0)
  await assert.rejects(
    decryptPayload(encodeBase64Url(bytes), { id, lifecycle, secret }),
    errorCode('INVALID_ENVELOPE')
  )
  // Nor may a server tell of another lifecycle than the one that was sealed.
  for (const other of [{ expiresAt: lifecycle.expiresAt + 1 }, { maxReads: 2 }]) {
    await assert.rejects(decryptPayload(envelope, { id, lifecycle: { ...lifecycle, ...other }, secret }), errorCode('INVALID_ENVELOPE'))
  }
})

// Made by the v1.4.0 protocol code with the fixed random bytes 0, 1, 2, ...:
// the link secret and the password were both mixed into the key.
const legacyEnvelope =
  'ATAxMjM0NTY3ODlhYmNkZWZnaGlqa2xtbm9wcXJzdHV2AAABumDTOAAAAAADAAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaG59CLReEDYJzNc2hlzdB_0V3gCIaZStBCOH8API-Wh8XWxC0abCxp44VlSax2JA2uwd-mY6S4c4U8XCe9OlD02kR2okVozSkJjLXPvumwzxUs6aZyHg'
const legacyPayload = { kind: 'text', format: 'plain', text: 'sealed by v1.4.0', files: [] }

// Counts PBKDF2 runs: each one is 600,000 iterations.
async function countDerivations(operation) {
  const derive = mock.method(globalThis.crypto.subtle, 'deriveBits')
  try {
    return { result: await operation(), runs: derive.mock.callCount() }
  } finally {
    derive.mock.restore()
  }
}

test('a link-secret note is sealed and opened without running PBKDF2', async () => {
  const sealed = await countDerivations(() => encryptPayload(payload, { id, lifecycle, secret }))
  assert.equal(sealed.runs, 0)
  for (const password of [undefined, '', 'typed by mistake']) {
    const opened = await countDerivations(() => decryptPayload(sealed.result, { id, lifecycle, secret, password }))
    assert.deepEqual(opened.result, payload)
    assert.equal(opened.runs, 0)
  }
  // Two notes share the salt but never the secret or the IV.
  const again = parseEnvelope(await encryptPayload(payload, { id, lifecycle, secret }))
  const { salt, iv } = parseEnvelope(sealed.result)
  assert.deepEqual(again.salt, salt)
  assert.notDeepEqual(again.iv, iv)
  await assert.rejects(decryptPayload(sealed.result, { id, lifecycle, secret: secret.toReversed() }), errorCode('AUTHENTICATION_FAILED'))
  await assert.rejects(decryptPayload(sealed.result, { id, lifecycle, password: 'typed by mistake' }), errorCode('AUTHENTICATION_FAILED'))
})

test('the built-in key factor is what other v1 clients derive from the shared salt', async () => {
  // Written out from the format description: SHA-256("nyanbin-v1\0" + secret + PBKDF2("", salt)).
  const envelope = parseEnvelope(await encryptPayload(payload, { id, lifecycle, secret }))
  assert.equal(new TextDecoder().decode(envelope.salt), 'nyanbin-v1-link\0')
  const factor = pbkdf2Sync('', envelope.salt, 600_000, 32, 'sha256')
  const key = createHash('sha256').update('nyanbin-v1\0').update(secret).update(factor).digest()
  const decipher = createDecipheriv('aes-256-gcm', key, envelope.iv).setAAD(Buffer.from(canonicalAadString(id, lifecycle)))
  decipher.setAuthTag(envelope.ciphertext.subarray(-16))
  const plaintext = Buffer.concat([decipher.update(envelope.ciphertext.subarray(0, -16)), decipher.final()])
  assert.deepEqual(JSON.parse(plaintext.toString()), payload)
})

// Made by the 1.7.2 protocol code, which gave every link-secret note a random salt.
const randomSaltEnvelope = 'ATAxMjM0NTY3ODlhYmNkZWZnaGlqa2xtbm9wcXJzdHV2AAABumDTOAAAAAADAAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaG9pGiJ5XkO12CNUKj-1TzsnJzEaAej65eF0MPNn07SX5PruQux7M-jckRXHVfyUXZg9Y380S9G9OBXOjDTTV7BQBcPupDkZvGgfOfZL-IrQR6F4nH28O1SQy35e5dyel8HxgTm8ljrhXGltUWpUl6yn2B34GcCc8Xy5qfL_YwcSj6sfKljPVA0AcQkqG6sXzanRYyeBQ14b-YftO2gJA5BLSYmiKOfBs'

test('a link-secret note with a random salt, as clients up to 1.7.2 made them, still opens', async () => {
  const opened = await countDerivations(() => decryptPayload(randomSaltEnvelope, { id, lifecycle, secret }))
  assert.deepEqual(opened.result, payload)
  assert.equal(opened.runs, 1)
  // With a stray password: one run for both keys that involve it, one for the empty password.
  const stray = await countDerivations(() => decryptPayload(randomSaltEnvelope, { id, lifecycle, secret, password: 'typed by mistake' }))
  assert.deepEqual(stray.result, payload)
  assert.equal(stray.runs, 2)
})

test('a password note still opens only with its password', async () => {
  const envelope = await encryptPayload(payload, { id, lifecycle, password: 'right' })
  const opened = await countDerivations(() => decryptPayload(envelope, { id, lifecycle, password: 'right' }))
  assert.deepEqual(opened.result, payload)
  assert.equal(opened.runs, 1)
  await assert.rejects(decryptPayload(envelope, { id, lifecycle, password: 'wrong' }), errorCode('AUTHENTICATION_FAILED'))
  // A link secret is no way around the password, with a wrong password or none.
  await assert.rejects(decryptPayload(envelope, { id, lifecycle, secret, password: 'wrong' }), errorCode('AUTHENTICATION_FAILED'))
  await assert.rejects(decryptPayload(envelope, { id, lifecycle, secret }), errorCode('AUTHENTICATION_FAILED'))
})

test('a v1.4.0 note keyed by its link secret and password still opens', async () => {
  const opened = await countDerivations(() => decryptPayload(legacyEnvelope, { id, lifecycle, secret, password: 'correct horse' }))
  assert.deepEqual(opened.result, legacyPayload)
  // The failed password-only key already derived the factor this key needs.
  assert.equal(opened.runs, 1)
  await assert.rejects(decryptPayload(legacyEnvelope, { id, lifecycle, secret, password: 'wrong' }), errorCode('AUTHENTICATION_FAILED'))
  await assert.rejects(decryptPayload(legacyEnvelope, { id, lifecycle, secret }), errorCode('AUTHENTICATION_FAILED'))
  await assert.rejects(decryptPayload(legacyEnvelope, { id, lifecycle, password: 'correct horse' }), errorCode('AUTHENTICATION_FAILED'))
})

test('the header of an envelope is checked field by field, whether or not the rest is decoded', async () => {
  const envelope = await encryptPayload(payload, { id, lifecycle, secret })
  const bytes = decodeBase64Url(envelope)
  const changed = (offset, ...values) => {
    const copy = bytes.slice()
    copy.set(values, offset)
    return encodeBase64Url(copy)
  }
  for (const [damaged, code, message] of [
    [changed(0, 2), 'INVALID_ENVELOPE', 'encrypted envelope protocol is unsupported'],
    [changed(1, 0xff), 'INVALID_ENVELOPE', 'encrypted envelope id is not ASCII'],
    [changed(5, 0x2d), 'INVALID_ID', 'note id must be 32 base62 characters'],
    [changed(33, 0xff), 'INVALID_ENVELOPE', 'encrypted envelope expiry is out of range'],
    [changed(33, 0, 0, 0, 0, 0, 0, 0, 0), 'INVALID_LIFECYCLE', 'expiresAt must be a positive integer Unix timestamp in milliseconds'],
    // Too short for the header and a tag, and characters that no envelope has, which come first.
    [encodeBase64Url(bytes.subarray(0, 73 + 15)), 'INVALID_ENVELOPE', 'encrypted envelope is too short'],
    [`${changed(0, 2)}==`, 'INVALID_BASE64URL', 'envelope must be canonical unpadded base64url'],
  ]) {
    for (const parse of [parseEnvelope, parseEnvelopeHeader]) assert.throws(() => parse(damaged), { code, message })
  }
  const unlimited = changed(41, 0, 0, 0, 0)
  assert.deepEqual(parseEnvelopeHeader(unlimited).lifecycle, { expiresAt: lifecycle.expiresAt })
  for (const valid of [envelope, unlimited, encodeBase64Url(bytes.subarray(0, 73 + 16))]) {
    const { ciphertext, ...header } = parseEnvelope(valid)
    assert.deepEqual(parseEnvelopeHeader(valid), header)
  }
})

test('payload validation checks attachment sizes without decoding, with the same errors', () => {
  const file = (data, size) => ({ name: 'cat.bin', type: 'application/octet-stream', size, data })
  const note = (files) => ({ kind: 'text', format: 'plain', text: '', files })
  assert.doesNotThrow(() => validatePayload(note([file('', 0), file(encodeBase64Url(new Uint8Array(5)), 5)].map((value, index) => ({ ...value, name: `cat ${index}.bin` })))))
  for (const [data, size, code, message] of [
    ['AB', 1, 'INVALID_BASE64URL', 'data for cat.bin has non-zero trailing bits'],
    ['AA==', 1, 'INVALID_BASE64URL', 'data for cat.bin must be canonical unpadded base64url'],
    ['A', 0, 'INVALID_BASE64URL', 'data for cat.bin must be canonical unpadded base64url'],
    ['AAAA', 2, 'INVALID_PAYLOAD', 'private file size does not match data for cat.bin'],
    ['AAA', 3, 'INVALID_PAYLOAD', 'private file size does not match data for cat.bin'],
  ]) {
    assert.throws(() => validatePayload(note([file(data, size)])), (error) => error.code === code && error.message === message, data)
  }
})

test('a link names its note by id or by short code, and a query string changes nothing', () => {
  const link = `https://notes.example/note/${id}`
  const fragment = `#${encodeBase64Url(secret)}`
  assert.deepEqual(parseNoteReference(link + fragment), { server: 'https://notes.example', id, secret })
  assert.deepEqual(parseNoteReference(`${link}/?utm_source=mail&x=1${fragment}`), { server: 'https://notes.example', id, secret })
  assert.deepEqual(parseNoteReference('http://notes.example:8080/s/012345'), { server: 'http://notes.example:8080', code: '012345' })
  for (const damaged of ['nonsense', 'ftp://notes.example/s/012345', 'https://me:pw@notes.example/s/012345', 'https://notes.example/s/12345', `${link}x`, `${link}#AAAA`]) {
    assert.throws(() => parseNoteReference(damaged), NyanbinError, damaged)
  }
})

test('a file name that is not portable is named with the rule it breaks', () => {
  for (const [name, message] of [
    ['', 'the file name "" is not portable: it is empty'],
    ['é'.repeat(128), `the file name "${'é'.repeat(128)}" is not portable: it is longer than 255 bytes`],
    ['a\u202eb', 'the file name "a\\u{202e}b" is not portable: it contains a control or text direction character'],
    ['a/b', 'the file name "a/b" is not portable: it contains a slash, a backslash or a colon'],
    ['.env', 'the file name ".env" is not portable: it starts or ends with a dot or a space'],
    ['nul.txt', 'the file name "nul.txt" is not portable: Windows reserves it for a device'],
  ]) assert.throws(() => validatePortableFilename(name), { code: 'INVALID_PAYLOAD', message })
  // A stranger's note may hold a name without end.
  assert.throws(() => validatePortableFilename('x'.repeat(1_000_000)), (error) => error.message.length < 400)
})

test('a name is changed only as far as it takes to be portable', () => {
  for (const [name, portable] of [
    ['report (final).txt', 'report (final).txt'],
    ['猫.txt', '猫.txt'],
    ['.env', '_env'],
    ['..', '__'],
    ['notes.', 'notes_'],
    ['', '_'],
    ['12:30/draft\\a.txt', '12_30_draft_a.txt'],
    ['a\u202eb\n', 'a_b_'],
    ['aux.tex', '_aux.tex'],
    [`${'é'.repeat(200)}.txt`, `${'é'.repeat(125)}.txt`],
  ]) assert.equal(portableFilename(name), portable)
})

test('every name can be made portable', () => {
  // Joined at random, these reach every rule, and the cases where mending one fault makes another.
  const parts = ['.', ' ', '/', ':', '\\', '\n', '\u202e', '猫', '🐈', 'a', 'CON', 'com1', 'nul', '.txt', `.${'x'.repeat(250)}`, ' '.repeat(260), 'é'.repeat(120), '\ud800']
  // A small generator with a fixed start keeps failures reproducible.
  let state = 1
  const next = (limit) => (state = (state * 48_271) % 2_147_483_647) % limit
  for (let round = 0; round < 20_000; round += 1) {
    const name = Array.from({ length: next(6) }, () => parts[next(parts.length)]).join('')
    assert.doesNotThrow(() => validatePortableFilename(portableFilename(name)), JSON.stringify(name))
  }
  assert.equal(portableFilename('x'.repeat(1_000_000)), 'x'.repeat(255))
})

test('Windows line endings stay, but a lone carriage return is escaped', () => {
  assert.equal(escapeTerminal('one\r\n\ttwo\rthree\r'), 'one\r\n\ttwo\\u{000d}three\\u{000d}')
})
