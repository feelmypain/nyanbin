import assert from 'node:assert/strict'
import { createDecipheriv, createHash, pbkdf2Sync } from 'node:crypto'
import test from 'node:test'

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
  validateBase64Url,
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

test('base64url decoder rejects padding, aliases, and non-zero trailing bits', () => {
  assert.deepEqual(decodeBase64Url('AA'), new Uint8Array([0]))
  assert.throws(() => decodeBase64Url('AA=='), errorCode('INVALID_BASE64URL'))
  assert.throws(() => decodeBase64Url('AB'), errorCode('INVALID_BASE64URL'))
  assert.throws(() => decodeBase64Url('A'), errorCode('INVALID_BASE64URL'))
})

test('fixed random bytes produce a deterministic interoperable envelope', async () => {
  const original = globalThis.crypto.getRandomValues.bind(globalThis.crypto)
  let next = 0
  Object.defineProperty(globalThis.crypto, 'getRandomValues', {
    configurable: true,
    value(array) {
      for (let index = 0; index < array.length; index++) array[index] = next++ & 0xff
      return array
    },
  })
  try {
    next = 0
    const first = await encryptPayload(payload, { id, lifecycle, secret, password: 'correct horse' })
    next = 0
    const second = await encryptPayload(payload, { id, lifecycle, secret, password: 'correct horse' })
    assert.equal(first, second)
    assert.equal(
      first,
      'ATAxMjM0NTY3ODlhYmNkZWZnaGlqa2xtbm9wcXJzdHV2AAABumDTOAAAAAADAAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaG73yTK1MHrPUQ0c0as5YqIcxFYW8vykFnMeQEvcTZMwwycimB1YW3VChQYJ9YwCwM4xGiu7TqKIBAp87alwE9h5Qcsg4VkX7YCgbdEparp1RkztkR_M8g692W1H-gDzc1lklRbD5UIB7YrRY_SXpzXhVcT8t2R20wvGUG53qQuzrRzka5EPjj9fQF-5yFSscBauZNet1lLUyrDF6weIFb2rpOp5ElZrA'
    )
    assert.deepEqual(parseEnvelope(first).lifecycle, lifecycle)
    assert.deepEqual(await decryptPayload(first, { id, lifecycle, secret, password: 'correct horse' }), payload)
  } finally {
    Object.defineProperty(globalThis.crypto, 'getRandomValues', { configurable: true, value: original })
  }
})

test('wrong password and ciphertext tampering fail authentication', async () => {
  const envelope = await encryptPayload(payload, { id, lifecycle, secret, password: 'right' })
  await assert.rejects(
    decryptPayload(envelope, { id, lifecycle, secret, password: 'wrong' }),
    errorCode('AUTHENTICATION_FAILED')
  )
  const bytes = decodeBase64Url(envelope)
  bytes[bytes.length - 1] ^= 1
  await assert.rejects(
    decryptPayload(encodeBase64Url(bytes), { id, lifecycle, secret, password: 'right' }),
    errorCode('AUTHENTICATION_FAILED')
  )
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
  const subtle = globalThis.crypto.subtle
  assert.equal(globalThis.crypto.subtle, subtle)
  const deriveBits = subtle.deriveBits
  let runs = 0
  Object.defineProperty(subtle, 'deriveBits', {
    configurable: true,
    value(...parameters) {
      runs++
      return deriveBits.apply(subtle, parameters)
    },
  })
  try {
    return { result: await operation(), runs }
  } finally {
    delete subtle.deriveBits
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

// A small seeded generator keeps failures reproducible.
function random(seed) {
  let state = seed >>> 0
  return (limit) => {
    state = (state + 0x6d2b79f5) >>> 0
    let value = state
    value = Math.imul(value ^ (value >>> 15), value | 1)
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61)
    return (((value ^ (value >>> 14)) >>> 0) % limit)
  }
}

function outcome(operation) {
  try {
    return { value: operation() }
  } catch (error) {
    assert.ok(error instanceof NyanbinError, error)
    return { code: error.code, message: error.message }
  }
}

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
// Padding, the standard alphabet, whitespace, and a non-ASCII letter.
const OUTSIDERS = ['=', '+', '/', ' ', '\n', '.', String.fromCharCode(0xe9)]

test('validateBase64Url agrees with decodeBase64Url on every input', () => {
  const agree = (value, options) => {
    const decoded = outcome(() => decodeBase64Url(value, options).length)
    assert.deepEqual(outcome(() => validateBase64Url(value, options)), decoded, JSON.stringify({ value, options }))
    return decoded
  }
  // Every tail length after zero and one whole group, with every possible last
  // character: only those whose unused low bits are zero may pass.
  let accepted = 0
  for (const group of ['', 'Zm9v']) {
    agree(group)
    for (const first of ALPHABET) {
      agree(group + first)
      for (const second of ALPHABET) if ('value' in agree(group + first + second)) accepted++
    }
    for (const first of 'Az_') {
      for (const second of ALPHABET) {
        for (const third of ALPHABET) if ('value' in agree(group + first + second + third, { label: 'tail' })) accepted++
      }
    }
  }
  assert.equal(accepted, 2 * (64 * 4 + 3 * 64 * 16))
  // Longer strings with every tail length, canonical or damaged, with and without an expected length.
  const next = random(1)
  for (let round = 0; round < 5_000; round++) {
    const bytes = Uint8Array.from({ length: next(40) }, () => next(256))
    let value = encodeBase64Url(bytes)
    const damage = next(4)
    if (damage === 1 && value.length > 0) {
      const at = next(value.length)
      value = value.slice(0, at) + OUTSIDERS[next(OUTSIDERS.length)] + value.slice(at + 1)
    } else if (damage === 2 && value.length > 0) {
      value = value.slice(0, -1) + ALPHABET[next(64)]
    } else if (damage === 3) {
      value += ALPHABET.slice(0, next(4))
    }
    const options = next(3) === 0 ? { length: bytes.length + next(3) - 1, label: 'sample' } : { label: 'sample' }
    agree(value, options)
  }
  for (const value of [undefined, null, 7, ['AA']]) agree(value)
})

test('the header parser fails like the full parser and agrees with it on success', async () => {
  const envelope = await encryptPayload(payload, { id, lifecycle, secret })
  const bytes = decodeBase64Url(envelope)
  const header = ({ ciphertext, ...rest }) => rest
  const agree = (value) => {
    const full = outcome(() => header(parseEnvelope(value)))
    assert.deepEqual(outcome(() => parseEnvelopeHeader(value)), full, value.slice(0, 120))
    return full
  }
  assert.deepEqual(agree(envelope).value.lifecycle, lifecycle)
  const withBytes = (changes) => {
    const copy = bytes.slice()
    for (const [offset, value] of changes) copy[offset] = value
    return encodeBase64Url(copy)
  }
  const failures = new Set()
  const check = (value) => {
    const result = agree(value)
    if ('code' in result) failures.add(`${result.code}: ${result.message}`)
  }
  // Header fields: version, id, expiry, read limit; then salt and IV, which parse as anything.
  check(withBytes([[0, 2]]))
  check(withBytes([[1, 0xff]]))
  check(withBytes([[5, 0x2d]]))
  check(withBytes([[33, 0xff]]))
  check(withBytes([[33, 0], [34, 0], [35, 0], [36, 0], [37, 0], [38, 0], [39, 0], [40, 0]]))
  check(withBytes([[41, 0], [42, 0], [43, 0], [44, 0]]))
  check(withBytes([[50, 0x55], [70, 0x55]]))
  // Length: every cut around the minimum, and a few longer ones.
  const minimum = Math.ceil((73 + 16) * 4 / 3)
  for (let cut = 0; cut < envelope.length; cut += cut < minimum + 8 ? 1 : 37) check(envelope.slice(0, cut))
  // Characters: outside the alphabet anywhere, padding, and damaged trailing bits.
  const next = random(2)
  for (let round = 0; round < 500; round++) {
    const at = next(envelope.length)
    check(envelope.slice(0, at) + (next(2) ? OUTSIDERS[next(OUTSIDERS.length)] : ALPHABET[next(64)]) + envelope.slice(at + 1))
  }
  check(`${envelope}==`)
  check(envelope.slice(0, -1) + ALPHABET[(ALPHABET.indexOf(envelope.at(-1)) + 1) % 64])
  // Every kind of failure was reached at least once.
  const codes = new Set([...failures].map((failure) => failure.split(':')[0]))
  assert.deepEqual([...codes].sort(), ['INVALID_BASE64URL', 'INVALID_ENVELOPE', 'INVALID_ID', 'INVALID_LIFECYCLE'])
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
  let seed = 1
  const random = (limit) => (seed = (seed * 48_271) % 2_147_483_647) % limit
  for (let round = 0; round < 20_000; round += 1) {
    const name = Array.from({ length: random(6) }, () => parts[random(parts.length)]).join('')
    assert.doesNotThrow(() => validatePortableFilename(portableFilename(name)), JSON.stringify(name))
  }
  assert.equal(portableFilename('x'.repeat(1_000_000)), 'x'.repeat(255))
})

test('Windows line endings stay, but a lone carriage return is escaped', () => {
  assert.equal(escapeTerminal('one\r\n\ttwo\rthree\r'), 'one\r\n\ttwo\\u{000d}three\\u{000d}')
})

test('a note sealed with a secret and a password opens with the password alone', async () => {
  const envelope = await encryptPayload(payload, { id, lifecycle, secret, password: 'right' })
  assert.deepEqual(await decryptPayload(envelope, { id, lifecycle, password: 'right' }), payload)
})
