export const PROTOCOL_VERSION = 1 as const
export const SECRET_BYTES = 32
export const DELETE_TOKEN_BYTES = 32
export const ID_LENGTH = 32
export const SHORT_CODE_LENGTH = 6
export const PBKDF2_ITERATIONS = 600_000
export const PBKDF2_SALT_BYTES = 16
export const AES_GCM_IV_BYTES = 12
export const AES_GCM_TAG_BYTES = 16
export const ENVELOPE_HEADER_BYTES = 73
export const MAX_HEADER_READS = 0xffff_ffff
export const TEXT_FORMATS = ['plain', 'source', 'markdown'] as const

const BASE64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
const ID_PATTERN = /^[A-Za-z0-9]{32}$/
const HEX_HASH_PATTERN = /^[0-9a-f]{64}$/
const SHORT_CODE_PATTERN = /^[0-9]{6}$/
const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })
const BASE64URL_CODES = encoder.encode(BASE64URL)
const BASE64URL_VALUES = new Uint8Array(128)
BASE64URL_CODES.forEach((code, value) => {
  BASE64URL_VALUES[code] = value
})
const KEY_DOMAIN = encoder.encode('nyanbin-v1\0')
const KEY_DOMAIN_PASSWORD = encoder.encode('nyanbin-v1-password\0')

export type NyanbinErrorCode =
  | 'INVALID_BASE64URL'
  | 'INVALID_ID'
  | 'INVALID_LINK'
  | 'INVALID_LIFECYCLE'
  | 'INVALID_PAYLOAD'
  | 'INVALID_ENVELOPE'
  | 'INVALID_DELETE_TOKEN'
  | 'AUTHENTICATION_FAILED'
  | 'INVALID_RESPONSE'
  | 'INTERRUPTED'
  | 'NETWORK_ERROR'
  | 'API_ERROR'

export class NyanbinError extends Error {
  readonly code: NyanbinErrorCode | (string & {})
  readonly status?: number
  /** Seconds to wait before retrying, from `Retry-After` on an HTTP 429. */
  readonly retryAfter?: number

  constructor(
    code: NyanbinErrorCode | (string & {}),
    message: string,
    options?: { cause?: unknown; status?: number; retryAfter?: number },
  ) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'NyanbinError'
    this.code = code
    this.status = options?.status
    this.retryAfter = options?.retryAfter
  }

  /**
   * True when the request may have taken effect all the same: its answer got lost, could not be
   * read, or was a failure from somewhere behind the address. Only a 4xx is a refusal.
   */
  get uncertain(): boolean {
    if (this.status === undefined) return this.code === 'NETWORK_ERROR' || this.code === 'INVALID_RESPONSE'
    return this.status < 400 || this.status === 408 || this.status >= 500
  }
}

export type Lifecycle = {
  expiresAt: number
  maxReads?: number
}

export type PrivateFile = {
  name: string
  type: string
  size: number
  data: string
}

export type TextFormat = (typeof TEXT_FORMATS)[number]

export type PrivatePayload = {
  kind: 'text'
  format: TextFormat
  text: string
  files: PrivateFile[]
}

export type ParsedEnvelope = {
  protocol: typeof PROTOCOL_VERSION
  id: string
  lifecycle: Lifecycle
  salt: Uint8Array<ArrayBuffer>
  iv: Uint8Array<ArrayBuffer>
  ciphertext: Uint8Array<ArrayBuffer>
}

export type EnvelopeHeader = Omit<ParsedEnvelope, 'ciphertext'>

export type EncryptOptions = {
  id: string
  lifecycle: Lifecycle
  /** The key of a note without a password. A password makes it unused: that note opens with the password alone. */
  secret?: Uint8Array | string
  password?: string
}

export type DecryptOptions = Omit<EncryptOptions, 'lifecycle'> & {
  lifecycle?: { expiresAt: number; maxReads?: number; remainingReads?: number }
}

/** What a link says about its note. A short link names it by a code, which `resolveShort` turns into the id. */
export type NyanbinReference = { server: string; secret?: Uint8Array } & ({ id: string; code?: undefined } | { id?: undefined; code: string })

function fail(code: NyanbinErrorCode, message: string): never {
  throw new NyanbinError(code, message)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasOnlyKeys(value: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): boolean {
  const allowed = new Set([...required, ...optional])
  return required.every((key) => Object.hasOwn(value, key)) && Object.keys(value).every((key) => allowed.has(key))
}

function concatBytes(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const result = new Uint8Array(parts.reduce((total, part) => total + part.length, 0))
  let offset = 0
  for (const part of parts) {
    result.set(part, offset)
    offset += part.length
  }
  return result
}

// Envelopes and attachments reach tens of megabytes and pass through here
// several times per note, on the browser main thread: both directions work
// on typed arrays with table lookups instead of per-character strings.
export function encodeBase64Url(data: Uint8Array): string {
  const output = new Uint8Array(Math.ceil((data.length * 4) / 3))
  const whole = data.length - (data.length % 3)
  let offset = 0
  let index = 0
  for (; index < whole; index += 3) {
    const value = (data[index]! << 16) | (data[index + 1]! << 8) | data[index + 2]!
    output[offset++] = BASE64URL_CODES[value >>> 18]!
    output[offset++] = BASE64URL_CODES[(value >>> 12) & 63]!
    output[offset++] = BASE64URL_CODES[(value >>> 6) & 63]!
    output[offset++] = BASE64URL_CODES[value & 63]!
  }
  if (index < data.length) {
    const first = data[index]!
    output[offset++] = BASE64URL_CODES[first >>> 2]!
    if (index + 1 < data.length) {
      const second = data[index + 1]!
      output[offset++] = BASE64URL_CODES[((first & 3) << 4) | (second >>> 4)]!
      output[offset++] = BASE64URL_CODES[(second & 15) << 2]!
    } else {
      output[offset++] = BASE64URL_CODES[(first & 3) << 4]!
    }
  }
  return decoder.decode(output)
}

export function decodeBase64Url(value: string, options: { length?: number; label?: string } = {}): Uint8Array<ArrayBuffer> {
  // The check also keeps every character code inside the table.
  const output = new Uint8Array(validateBase64Url(value, options))
  const whole = value.length - (value.length % 4)
  let offset = 0
  let index = 0
  for (; index < whole; index += 4) {
    const bits =
      (BASE64URL_VALUES[value.charCodeAt(index)]! << 18) |
      (BASE64URL_VALUES[value.charCodeAt(index + 1)]! << 12) |
      (BASE64URL_VALUES[value.charCodeAt(index + 2)]! << 6) |
      BASE64URL_VALUES[value.charCodeAt(index + 3)]!
    output[offset++] = bits >>> 16
    output[offset++] = (bits >>> 8) & 0xff
    output[offset++] = bits & 0xff
  }
  if (index < value.length) {
    // Two or three trailing characters carry one or two bytes.
    const second = BASE64URL_VALUES[value.charCodeAt(index + 1)]!
    output[offset++] = (BASE64URL_VALUES[value.charCodeAt(index)]! << 2) | (second >>> 4)
    if (offset < output.length) output[offset] = (second << 4) | (BASE64URL_VALUES[value.charCodeAt(index + 2)]! >>> 2)
  }
  return output
}

/**
 * Checks `value` exactly as decodeBase64Url does, failing with the same code
 * and message, but without decoding it. Returns the decoded length in bytes.
 */
export function validateBase64Url(value: string, options: { length?: number; label?: string } = {}): number {
  const label = options.label ?? 'value'
  if (typeof value !== 'string' || value.length % 4 === 1 || !/^[A-Za-z0-9_-]*$/.test(value)) {
    fail('INVALID_BASE64URL', `${label} must be canonical unpadded base64url`)
  }
  // Only the last character of a two- or three-character tail has unused low
  // bits: four of them after two characters, two after three. They must be
  // zero, which makes the unpadded encoding canonical.
  const tail = value.length % 4
  if (tail !== 0 && (BASE64URL_VALUES[value.charCodeAt(value.length - 1)]! & (tail === 2 ? 15 : 3)) !== 0) {
    fail('INVALID_BASE64URL', `${label} has non-zero trailing bits`)
  }
  const length = Math.floor((value.length * 3) / 4)
  if (options.length !== undefined && length !== options.length) {
    fail('INVALID_BASE64URL', `${label} must decode to ${options.length} bytes`)
  }
  return length
}

export function validateId(id: unknown): asserts id is string {
  if (typeof id !== 'string' || !ID_PATTERN.test(id)) fail('INVALID_ID', `note id must be ${ID_LENGTH} base62 characters`)
}

export function validateShortCode(code: unknown): asserts code is string {
  if (typeof code !== 'string' || !SHORT_CODE_PATTERN.test(code)) {
    fail('INVALID_LINK', `short code must be ${SHORT_CODE_LENGTH} digits`)
  }
}

export function validateLifecycle(value: unknown): asserts value is Lifecycle {
  if (!isRecord(value) || !hasOnlyKeys(value, ['expiresAt'], ['maxReads'])) fail('INVALID_LIFECYCLE', 'lifecycle has an invalid shape')
  if (!Number.isSafeInteger(value.expiresAt) || (value.expiresAt as number) <= 0) {
    fail('INVALID_LIFECYCLE', 'expiresAt must be a positive integer Unix timestamp in milliseconds')
  }
  if (
    value.maxReads !== undefined &&
    (!Number.isSafeInteger(value.maxReads) || (value.maxReads as number) <= 0 || (value.maxReads as number) > MAX_HEADER_READS)
  ) {
    fail('INVALID_LIFECYCLE', `maxReads must be an integer between 1 and ${MAX_HEADER_READS}`)
  }
}

export function validateDeleteTokenHash(hash: unknown): asserts hash is string {
  if (typeof hash !== 'string' || !HEX_HASH_PATTERN.test(hash)) {
    fail('INVALID_DELETE_TOKEN', 'delete token hash must be 64 lowercase hexadecimal characters')
  }
}

const TERMINAL_OR_BIDI_CONTROL = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/gu
const visible = (character: string) => `\\u{${character.codePointAt(0)!.toString(16).padStart(4, '0')}}`

/** Shows terminal and bidirectional controls as visible escapes, line breaks and tabs included. */
export function escapeTerminalLine(value: string): string {
  return value.replace(TERMINAL_OR_BIDI_CONTROL, visible)
}

/** The same for text of several lines: tabs, line feeds, and the carriage returns of Windows line endings stay. */
export function escapeTerminal(value: string): string {
  return value.replace(TERMINAL_OR_BIDI_CONTROL, (character, index: number) =>
    character === '\n' || character === '\t' || (character === '\r' && value[index + 1] === '\n') ? character : visible(character)
  )
}

export const PORTABLE_FILENAME_BYTES = 255
const WINDOWS_DEVICE_BASENAME = /^(?:CON|PRN|AUX|NUL|CLOCK\$|CONIN\$|CONOUT\$|COM[1-9¹²³]|LPT[1-9¹²³])[ .]*(?:\.|$)/i
/** What makes a name unusable somewhere, and the change that ends it. */
const FILENAME_FAULTS: ReadonlyArray<{ reason: string; applies: (name: string) => boolean; mend: (name: string) => string }> = [
  { reason: 'it is empty', applies: (name) => name === '', mend: () => '_' },
  {
    reason: 'it contains a control or text direction character',
    applies: (name) => escapeTerminalLine(name) !== name,
    mend: (name) => name.replace(TERMINAL_OR_BIDI_CONTROL, '_'),
  },
  { reason: 'it contains a slash, a backslash or a colon', applies: (name) => /[\\/:]/.test(name), mend: (name) => name.replace(/[\\/:]/g, '_') },
  {
    reason: `it is longer than ${PORTABLE_FILENAME_BYTES} bytes`,
    applies: (name) => encoder.encode(name).length > PORTABLE_FILENAME_BYTES,
    mend: (name) => markFilename(name, ''),
  },
  { reason: 'it starts or ends with a dot or a space', applies: (name) => /^[ .]|[ .]$/.test(name), mend: (name) => name.replace(/^[ .]|[ .]$/g, '_') },
  { reason: 'Windows reserves it for a device', applies: (name) => WINDOWS_DEVICE_BASENAME.test(name), mend: (name) => `_${name}` },
]
const MIME_TYPE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+\/[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/

export function validatePortableFilename(name: unknown): asserts name is string {
  if (typeof name !== 'string') fail('INVALID_PAYLOAD', 'private file name is not a string')
  const fault = FILENAME_FAULTS.find(({ applies }) => applies(name))
  // The name may come from a stranger's note, so the message shows it cut and escaped.
  if (fault) fail('INVALID_PAYLOAD', `the file name "${escapeTerminalLine(name.slice(0, PORTABLE_FILENAME_BYTES))}" is not portable: ${fault.reason}`)
}

/** `name`, changed as little as it takes to be portable: `.env` becomes `_env`. */
export function portableFilename(name: string): string {
  const fault = FILENAME_FAULTS.find(({ applies }) => applies(name))
  return fault ? portableFilename(fault.mend(name)) : name
}

/**
 * `name` with `mark` before its extension: `image.png` and `-2` give `image-2.png`. A leading dot
 * starts the stem, not an extension. The stem gives up characters where the mark would push the
 * name past the protocol's limit, and an extension too long to leave it any is cut as part of it.
 */
export function markFilename(name: string, mark: string): string {
  const room = (end: string) => PORTABLE_FILENAME_BYTES - encoder.encode(end).length
  const dot = name.lastIndexOf('.')
  // A character takes up to four bytes.
  const extension = dot > 0 && room(mark + name.slice(dot)) >= 4 ? name.slice(dot) : ''
  const end = mark + extension
  const stem = Array.from(name.slice(0, name.length - extension.length)).slice(0, room(end))
  while (encoder.encode(stem.join('')).length > room(end)) stem.pop()
  return stem.join('') + end
}

export function validateMimeType(type: unknown): asserts type is string {
  if (typeof type !== 'string' || type.length > 255 || !MIME_TYPE.test(type)) {
    fail('INVALID_PAYLOAD', 'private file MIME type is invalid')
  }
}

export function isTextFormat(value: unknown): value is TextFormat {
  return TEXT_FORMATS.some((format) => format === value)
}

export function validatePayload(value: unknown): asserts value is PrivatePayload {
  if (!isRecord(value) || !hasOnlyKeys(value, ['kind', 'format', 'text', 'files'])) fail('INVALID_PAYLOAD', 'private payload has an invalid shape')
  if (value.kind !== 'text') fail('INVALID_PAYLOAD', 'private payload kind must be text')
  if (!isTextFormat(value.format)) fail('INVALID_PAYLOAD', 'private payload format is invalid')
  if (typeof value.text !== 'string' || !Array.isArray(value.files)) fail('INVALID_PAYLOAD', 'private payload text or files are invalid')
  const names = new Set<string>()
  for (const file of value.files) {
    if (!isRecord(file) || !hasOnlyKeys(file, ['name', 'type', 'size', 'data'])) fail('INVALID_PAYLOAD', 'private file has an invalid shape')
    validatePortableFilename(file.name)
    if (names.has(file.name)) fail('INVALID_PAYLOAD', `private file names must be unique, but two are "${file.name}"`)
    names.add(file.name)
    validateMimeType(file.type)
    if (!Number.isSafeInteger(file.size) || (file.size as number) < 0) fail('INVALID_PAYLOAD', 'private file size is invalid')
    if (typeof file.data !== 'string') fail('INVALID_PAYLOAD', 'private file data is invalid')
    // The size follows from the canonical length; decoding is left to whoever needs the bytes.
    const length = validateBase64Url(file.data, { label: `data for ${file.name}` })
    if (length !== file.size) fail('INVALID_PAYLOAD', `private file size does not match data for ${file.name}`)
  }
}

export function canonicalAadString(id: string, lifecycle: Lifecycle): string {
  validateId(id)
  validateLifecycle(lifecycle)
  return `{"protocol":${PROTOCOL_VERSION},"id":${JSON.stringify(id)},"expiresAt":${lifecycle.expiresAt},"maxReads":${lifecycle.maxReads ?? 'null'}}`
}

export function canonicalAad(id: string, lifecycle: Lifecycle): Uint8Array<ArrayBuffer> {
  return encoder.encode(canonicalAadString(id, lifecycle))
}

export function generateSecret(): Uint8Array<ArrayBuffer> {
  const secret = new Uint8Array(SECRET_BYTES)
  globalThis.crypto.getRandomValues(secret)
  return secret
}

function normalizeSecret(secret: Uint8Array | string): Uint8Array<ArrayBuffer> {
  const bytes = typeof secret === 'string' ? decodeBase64Url(secret, { length: SECRET_BYTES, label: 'link secret' }) : secret
  if (!(bytes instanceof Uint8Array) || bytes.length !== SECRET_BYTES) fail('INVALID_LINK', `link secret must contain ${SECRET_BYTES} bytes`)
  return bytes.buffer instanceof ArrayBuffer
    ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    : new Uint8Array(bytes)
}

// A note without a password is keyed by 256 random bits, which key stretching
// cannot make any harder to guess. Format v1 still mixes in the PBKDF2 output
// of an empty password, so these notes share one salt whose output is this
// known constant, and nobody has to run the 600,000 iterations to get it.
// Clients up to 1.7.2 chose random salts here; they read this one like any other.
const LINK_SECRET_SALT = encoder.encode('nyanbin-v1-link\0')
const LINK_SECRET_FACTOR = decodeBase64Url('HILTA9I3BVaFALFQ4JizgVIyGznKqxvDweiRUo_FDUE', { length: 32 })

function hasLinkSecretSalt(salt: Uint8Array): boolean {
  return salt.every((byte, index) => byte === LINK_SECRET_SALT[index])
}

async function passwordFactor(password: string, salt: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  if (password === '' && hasLinkSecretSalt(salt)) return LINK_SECRET_FACTOR
  // WebKit rejects a zero-length PBKDF2 import. HMAC-SHA-256 pads both an
  // empty key and a 64-byte all-zero key to the same block, so this preserves
  // the protocol output while using a portable non-empty representation.
  const materialBytes = password === '' ? new Uint8Array(64) : encoder.encode(password)
  const material = await globalThis.crypto.subtle.importKey('raw', materialBytes, 'PBKDF2', false, ['deriveBits'])
  return new Uint8Array(
    await globalThis.crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: PBKDF2_ITERATIONS }, material, 256)
  )
}

async function importAesKey(preimage: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  const rawKey = await globalThis.crypto.subtle.digest('SHA-256', preimage)
  return globalThis.crypto.subtle.importKey('raw', rawKey, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt'])
}

// Both key forms take the PBKDF2 output as `factor`, so decryption can reuse
// one derivation for every candidate key that shares a password.
//
// Password-protected notes are keyed by the password alone, so bare links (no #fragment) can decrypt.
function derivePasswordKey(factor: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  return importAesKey(concatBytes(KEY_DOMAIN_PASSWORD, factor))
}

// Link-secret notes mix the secret with the factor of an empty password. v1.4.0
// mixed in the note password instead; kept so outstanding links decrypt.
function deriveSecretKey(secret: Uint8Array<ArrayBuffer>, factor: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  return importAesKey(concatBytes(KEY_DOMAIN, secret, factor))
}

export function parseEnvelope(envelope: string): ParsedEnvelope {
  const bytes = decodeBase64Url(envelope, { label: 'envelope' })
  if (bytes.length < ENVELOPE_HEADER_BYTES + AES_GCM_TAG_BYTES) fail('INVALID_ENVELOPE', 'encrypted envelope is too short')
  return { ...parseHeader(bytes), ciphertext: bytes.slice(ENVELOPE_HEADER_BYTES) }
}

// 100 characters are 25 whole groups, 75 bytes: the 73-byte header and two more.
// Any envelope that passes the length check is at least 119 characters long.
const HEADER_CHARACTERS = 100

/**
 * Validates a whole envelope as parseEnvelope does, with the same error codes
 * in the same order, but decodes only the header.
 */
export function parseEnvelopeHeader(envelope: string): EnvelopeHeader {
  const length = validateBase64Url(envelope, { label: 'envelope' })
  if (length < ENVELOPE_HEADER_BYTES + AES_GCM_TAG_BYTES) fail('INVALID_ENVELOPE', 'encrypted envelope is too short')
  return parseHeader(decodeBase64Url(envelope.slice(0, HEADER_CHARACTERS), { label: 'envelope' }))
}

// `bytes` holds at least ENVELOPE_HEADER_BYTES.
function parseHeader(bytes: Uint8Array<ArrayBuffer>): EnvelopeHeader {
  if (bytes[0] !== PROTOCOL_VERSION) fail('INVALID_ENVELOPE', 'encrypted envelope protocol is unsupported')
  let id: string
  try {
    id = decoder.decode(bytes.subarray(1, 33))
  } catch (cause) {
    throw new NyanbinError('INVALID_ENVELOPE', 'encrypted envelope id is not ASCII', { cause })
  }
  validateId(id)
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const expiresAtBigInt = view.getBigUint64(33, false)
  if (expiresAtBigInt > BigInt(Number.MAX_SAFE_INTEGER)) fail('INVALID_ENVELOPE', 'encrypted envelope expiry is out of range')
  const encodedMaxReads = view.getUint32(41, false)
  const lifecycle: Lifecycle = {
    expiresAt: Number(expiresAtBigInt),
    ...(encodedMaxReads === 0 ? {} : { maxReads: encodedMaxReads }),
  }
  validateLifecycle(lifecycle)
  return {
    protocol: PROTOCOL_VERSION,
    id,
    lifecycle,
    salt: bytes.slice(45, 61),
    iv: bytes.slice(61, ENVELOPE_HEADER_BYTES),
  }
}

export async function encryptPayload(payload: PrivatePayload, options: EncryptOptions): Promise<string> {
  validatePayload(payload)
  validateId(options.id)
  validateLifecycle(options.lifecycle)
  const password = options.password ?? ''
  if (password === '' && options.secret === undefined) fail('INVALID_LINK', 'a link secret is required when no password is set')
  const salt = password === '' ? LINK_SECRET_SALT : globalThis.crypto.getRandomValues(new Uint8Array(PBKDF2_SALT_BYTES))
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(AES_GCM_IV_BYTES))
  const key = password === ''
    ? await deriveSecretKey(normalizeSecret(options.secret!), await passwordFactor('', salt))
    : await derivePasswordKey(await passwordFactor(password, salt))
  const plaintext = encoder.encode(JSON.stringify(payload))
  const ciphertext = new Uint8Array(
    await globalThis.crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: canonicalAad(options.id, options.lifecycle), tagLength: AES_GCM_TAG_BYTES * 8 },
      key,
      plaintext
    )
  )
  const header = new Uint8Array(ENVELOPE_HEADER_BYTES)
  header[0] = PROTOCOL_VERSION
  header.set(encoder.encode(options.id), 1)
  const headerView = new DataView(header.buffer)
  headerView.setBigUint64(33, BigInt(options.lifecycle.expiresAt), false)
  headerView.setUint32(41, options.lifecycle.maxReads ?? 0, false)
  header.set(salt, 45)
  header.set(iv, 61)
  return encodeBase64Url(concatBytes(header, ciphertext))
}

export async function decryptPayload(envelope: string, options: DecryptOptions): Promise<PrivatePayload> {
  validateId(options.id)
  const parsed = parseEnvelope(envelope)
  if (parsed.id !== options.id) fail('INVALID_ENVELOPE', 'encrypted envelope id does not match the note link')
  if (options.lifecycle !== undefined) {
    if (!Number.isSafeInteger(options.lifecycle.expiresAt) || options.lifecycle.expiresAt <= 0) {
      fail('INVALID_LIFECYCLE', 'note information expiry is invalid')
    }
    if (parsed.lifecycle.expiresAt !== options.lifecycle.expiresAt) {
      fail('INVALID_ENVELOPE', 'encrypted envelope expiry does not match note information')
    }
    if (options.lifecycle.maxReads !== undefined && parsed.lifecycle.maxReads !== options.lifecycle.maxReads) {
      fail('INVALID_ENVELOPE', 'encrypted envelope read limit does not match note information')
    }
  }
  const password = options.password ?? ''
  const secret = options.secret === undefined ? undefined : normalizeSecret(options.secret)
  if (password === '' && secret === undefined) fail('INVALID_LINK', 'a link secret or password is required to decrypt')
  // Each PBKDF2 run costs 600,000 iterations, so keys are derived one at a time
  // and only after the previous candidate failed, and a factor is never derived twice.
  const factors = new Map<string, Promise<Uint8Array<ArrayBuffer>>>()
  const factor = (value: string) => {
    let derived = factors.get(value)
    if (derived === undefined) factors.set(value, (derived = passwordFactor(value, parsed.salt)))
    return derived
  }
  const candidates: Array<() => Promise<CryptoKey>> = []
  if (password !== '') {
    // A password note: the password alone.
    candidates.push(async () => derivePasswordKey(await factor(password)))
    // A v1.4.0 note, which mixed both.
    if (secret !== undefined) candidates.push(async () => deriveSecretKey(secret, await factor(password)))
  }
  if (secret !== undefined) {
    // A link-secret note, perhaps opened with a password it never had, typed or
    // autofilled. Its own salt gives it away, and then this key costs nothing.
    const linkSecretKey = async () => deriveSecretKey(secret, await factor(''))
    if (hasLinkSecretSalt(parsed.salt)) candidates.unshift(linkSecretKey)
    else candidates.push(linkSecretKey)
  }
  let plaintext: ArrayBuffer | undefined
  let lastCause: unknown
  for (const candidate of candidates) {
    try {
      plaintext = await globalThis.crypto.subtle.decrypt(
        {
          name: 'AES-GCM',
          iv: parsed.iv,
          additionalData: canonicalAad(parsed.id, parsed.lifecycle),
          tagLength: AES_GCM_TAG_BYTES * 8,
        },
        await candidate(),
        parsed.ciphertext
      )
      break
    } catch (cause) {
      lastCause = cause
    }
  }
  if (plaintext === undefined) {
    throw new NyanbinError('AUTHENTICATION_FAILED', 'envelope authentication failed; the link, password, or ciphertext is incorrect', { cause: lastCause })
  }
  let value: unknown
  try {
    value = JSON.parse(decoder.decode(plaintext))
  } catch (cause) {
    throw new NyanbinError('INVALID_PAYLOAD', 'decrypted private payload is not valid UTF-8 JSON', { cause })
  }
  validatePayload(value)
  return value
}

export async function hashDeleteToken(token: string): Promise<string> {
  const bytes = decodeBase64Url(token, { length: DELETE_TOKEN_BYTES, label: 'delete token' })
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes))
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

function httpUrl(value: string, label: string): URL {
  let url: URL
  try {
    url = new URL(value)
  } catch (cause) {
    throw new NyanbinError('INVALID_LINK', `${label} must be an absolute HTTP(S) URL`, { cause })
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') fail('INVALID_LINK', `${label} must use HTTP or HTTPS`)
  if (url.username || url.password) fail('INVALID_LINK', `${label} must not contain credentials`)
  return url
}

/** Reads the address of a server, which must be a bare HTTP(S) origin. */
export function serverOrigin(server: string): URL {
  const url = httpUrl(server, 'server')
  if (url.search || url.hash || url.pathname !== '/') fail('INVALID_LINK', 'server URL must be a bare HTTP(S) origin')
  return url
}

export function buildNoteUrl(server: string, id: string, secret?: Uint8Array | string): string {
  validateId(id)
  const url = serverOrigin(server)
  url.pathname = `/note/${id}`
  if (secret !== undefined) url.hash = encodeBase64Url(normalizeSecret(secret))
  return url.toString()
}

export function buildShortUrl(server: string, code: string): string {
  validateShortCode(code)
  const url = serverOrigin(server)
  url.pathname = `/s/${code}`
  return url.toString()
}

/** Reads a note link or a short link. A query string is ignored: chats and mail programs add their own. */
export function parseNoteReference(input: string): NyanbinReference {
  const url = httpUrl(input, 'note link')
  const match = /^\/(?:note\/([A-Za-z0-9]{32})|s\/([0-9]{6}))\/?$/.exec(url.pathname)
  if (!match) fail('INVALID_LINK', 'note link path must be /note/{id} or /s/{code}')
  const [, id, code] = match
  const secret = url.hash === '' ? undefined : decodeBase64Url(url.hash.slice(1), { length: SECRET_BYTES, label: 'link secret' })
  return { server: url.origin, ...(id === undefined ? { code } : { id }), ...(secret === undefined ? {} : { secret }) }
}
