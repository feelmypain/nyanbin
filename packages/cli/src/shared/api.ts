import {
  DELETE_TOKEN_BYTES,
  NyanbinError,
  PROTOCOL_VERSION,
  isTextFormat,
  parseEnvelopeHeader,
  serverOrigin,
  validateBase64Url,
  validateDeleteTokenHash,
  validateId,
  validateLifecycle,
  validateShortCode,
  type Lifecycle,
  type TextFormat,
} from './protocol.js'

export type ReserveRequest = {
  expiresIn: number
  maxReads?: number
}

export type ReserveResponse = {
  id: string
  deleteToken: string
  lifecycle: Lifecycle
}

export type CreateRequest = {
  protocol: typeof PROTOCOL_VERSION
  envelope: string
  lifecycle: Lifecycle
  deleteTokenHash: string
  passwordProtected?: boolean
}

export type CreateResponse = {
  id: string
}

export type InfoLifecycle = {
  expiresAt: number
  maxReads?: number
  remainingReads?: number
}

export type NoteInfo = {
  protocol: typeof PROTOCOL_VERSION
  lifecycle: InfoLifecycle
  passwordProtected: boolean
}

export type RevealResponse = {
  protocol: typeof PROTOCOL_VERSION
  envelope: string
}

export type DeleteRequest = {
  deleteToken: string
}

export type ShortCreateResponse = {
  code: string
}

export type ShortResolveResponse = {
  id: string
}

export type Status = {
  protocol: typeof PROTOCOL_VERSION
  version: string
  limits: {
    maxEnvelopeBytes: number
    maxExpiresIn: number
    maxReads: number
  }
  defaults: {
    expiresIn: number
    maxReads?: number
  }
  capabilities: {
    files: boolean
    passwords: boolean
    formats: TextFormat[]
  }
  branding: {
    name: string
    description: string
    logoUrl: string
    imprintUrl: string
    abuseContact: string
  }
}

// Without a limit, a server that accepts the connection and never answers
// holds the caller for as long as the platform allows, which is minutes.
const DEFAULT_TIMEOUT_MS = 120_000
// 64 kbit/s, a poor mobile connection.
const UPLOAD_BYTES_PER_MS = 8
const PIECE_LENGTH = 65_536
// The longest time a timer can hold. A longer one would run out at once.
const MAX_TIMER_MS = 2 ** 31 - 1

export type ClientOptions = {
  readonly server: string
  readonly fetch: typeof globalThis.fetch
  /**
   * The longest silence, not the length of a request: how long the server may take to begin its
   * answer, and then to send the next piece of it. A body to send adds time for its size.
   */
  readonly timeoutMs: number
  /** Ends the request under way, and every later one. */
  readonly signal?: AbortSignal
}

export type APIClient = {
  readonly server: string
  readonly reserve: (request: ReserveRequest) => Promise<ReserveResponse>
  readonly commit: (id: string, request: CreateRequest) => Promise<CreateResponse>
  readonly info: (id: string) => Promise<NoteInfo>
  readonly reveal: (id: string) => Promise<RevealResponse>
  readonly deleteNote: (id: string, deleteToken: string) => Promise<void>
  readonly createShort: (id: string, deleteToken: string) => Promise<ShortCreateResponse>
  readonly resolveShort: (code: string) => Promise<ShortResolveResponse>
  readonly status: () => Promise<Status>
}

/** Returns one part of an answer as what it has to be, or fails and names it. */
type Check<T> = (value: unknown, label: string) => T

function invalid(message: string): never {
  throw new NyanbinError('INVALID_RESPONSE', message)
}

const isPositive = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0
const isCount = (value: unknown): value is number => value === 0 || isPositive(value)

const checkFor = <T>(matches: (value: unknown) => value is T, description: string): Check<T> => (value, label) =>
  matches(value) ? value : invalid(`${label} must be ${description}`)
const asString = checkFor((value) => typeof value === 'string', 'a string')
const asBoolean = checkFor((value) => typeof value === 'boolean', 'a boolean')
const asPositive = checkFor(isPositive, 'a positive integer')
const asCount = checkFor(isCount, 'a non-negative integer')

const optional = <T>(check: Check<T>): Check<T | undefined> => (value, label) => (value === undefined ? undefined : check(value, label))

// The v1 HTTP contract is additive-only: every known field is checked, and new
// ones from a newer compatible server are left out.
function asObject<T>(fields: { [K in keyof T]-?: Check<T[K]> }): Check<T> {
  return (value, label) => {
    if (typeof value !== 'object' || value === null) invalid(`${label} is not a JSON object`)
    const checked = Object.entries<Check<unknown>>(fields).map(([key, check]) => [key, check((value as Record<string, unknown>)[key], `${label} ${key}`)])
    return Object.fromEntries(checked.filter(([, field]) => field !== undefined)) as T
  }
}

const asProtocol: Check<typeof PROTOCOL_VERSION> = (value) => (value === PROTOCOL_VERSION ? value : invalid('server protocol is unsupported'))

// The protocol's own checks name what they refuse.
const asValid = <T>(validate: (value: unknown) => asserts value is T) => (value: unknown): T => {
  validate(value)
  return value
}
const asId = asValid<string>(validateId)
const asShortCode = asValid<string>(validateShortCode)
const asLifecycle = asValid<Lifecycle>(validateLifecycle)

function asDeleteToken(value: unknown): string {
  validateBase64Url(value as string, { length: DELETE_TOKEN_BYTES, label: 'delete token' })
  return value as string
}

// A format this client does not know is no use to it, but no reason to fail either.
const asFormats: Check<TextFormat[]> = (value, label) => (Array.isArray(value) ? value.filter(isTextFormat) : invalid(`${label} must be a list`))

const asReservation = asObject<ReserveResponse>({ id: asId, deleteToken: asDeleteToken, lifecycle: asLifecycle })
const asNoteInfo = asObject<NoteInfo>({
  protocol: asProtocol,
  lifecycle: asObject({ expiresAt: asPositive, maxReads: optional(asPositive), remainingReads: optional(asCount) }),
  passwordProtected: asBoolean,
})
const asRevealed = asObject<RevealResponse>({ protocol: asProtocol, envelope: asString })
const asStatus = asObject<Status>({
  protocol: asProtocol,
  version: asString,
  limits: asObject({ maxEnvelopeBytes: asPositive, maxExpiresIn: asPositive, maxReads: asPositive }),
  defaults: asObject({ expiresIn: asPositive, maxReads: optional(asPositive) }),
  capabilities: asObject({ files: asBoolean, passwords: asBoolean, formats: asFormats }),
  branding: asObject({ name: asString, description: asString, logoUrl: asString, imprintUrl: asString, abuseContact: asString }),
})

// `Retry-After` is either whole seconds or an HTTP date.
function retryAfterSeconds(response: Response): number | undefined {
  const value = response.headers.get('Retry-After')?.trim()
  if (!value) return undefined
  if (/^\d+$/.test(value)) return Number(value)
  const date = Date.parse(value)
  return Number.isNaN(date) ? undefined : Math.max(0, Math.ceil((date - Date.now()) / 1000))
}

// Node says why a connection failed only in the causes of its error. Browsers do not say it at all.
function causeCode(error: unknown): string {
  for (let cause = error; cause instanceof Error; cause = cause.cause) {
    if ('code' in cause && typeof cause.code === 'string') return ` (${cause.code})`
  }
  return ''
}

// Node ends any request after five minutes without an answer, even in the middle of its upload,
// unless the body comes in pieces: then each piece it sends starts that time again.
function inPieces(body: string): string | Blob {
  if (body.length < 16 * PIECE_LENGTH) return body
  return new Blob(Array.from({ length: Math.ceil(body.length / PIECE_LENGTH) }, (_, index) => body.slice(index * PIECE_LENGTH, (index + 1) * PIECE_LENGTH)))
}

/** Sends one request and reads its whole answer. Fails only when no whole answer came back. */
async function exchange(client: ClientOptions, method: string, path: string, body?: string): Promise<{ response: Response; text: string }> {
  // A code of its own, because nothing is uncertain about a request that never left.
  if (client.signal?.aborted) throw new NyanbinError('INTERRUPTED', 'the request was interrupted', { cause: client.signal.reason })
  const silence = new AbortController()
  const signal = client.signal ? AbortSignal.any([silence.signal, client.signal]) : silence.signal
  let timer: ReturnType<typeof setTimeout> | undefined
  const allow = (milliseconds: number) => {
    clearTimeout(timer)
    timer = setTimeout(() => silence.abort(), Math.min(milliseconds, MAX_TIMER_MS))
  }
  let response: Response | undefined
  let text = ''
  try {
    // fetch does not report the progress of an upload, so a body gets its time in advance.
    allow(client.timeoutMs + (body?.length ?? 0) / UPLOAD_BYTES_PER_MS)
    response = await client.fetch(`${client.server}/api${path}`, {
      method,
      body: body && inPieces(body),
      mode: 'cors',
      headers: body === undefined ? { Accept: 'application/json' } : { Accept: 'application/json', 'Content-Type': 'application/json' },
      signal,
    })
    // Read in pieces, because only they show that a slow answer is still arriving.
    const reader = response.body?.getReader()
    const decoder = new TextDecoder()
    while (reader) {
      allow(client.timeoutMs)
      const { done, value } = await reader.read()
      if (done) break
      text += decoder.decode(value, { stream: true })
    }
    return { response, text: text + decoder.decode() }
  } catch (cause) {
    // The status of a refusal says enough, even if the rest of it is lost.
    if (response && !response.ok) return { response, text }
    let message = (response ? 'the connection to the Nyanbin server broke off' : 'could not reach the Nyanbin server') + causeCode(cause)
    if (client.signal?.aborted) message = 'the request was interrupted'
    if (silence.signal.aborted) message = 'the Nyanbin server did not respond in time'
    throw new NyanbinError('NETWORK_ERROR', message, { cause, status: response?.status })
  } finally {
    clearTimeout(timer)
  }
}

// The server explains a refusal in JSON. Whatever stands in front of it may answer in its own way.
function refusal(status: number, text: string): { code: string; message: string } {
  try {
    const { code, message } = JSON.parse(text)
    if (typeof code === 'string' && typeof message === 'string') return { code, message }
  } catch {
    // Not a JSON error body: keep the generic HTTP error.
  }
  return { code: 'API_ERROR', message: `Nyanbin server returned HTTP ${status}` }
}

/** Sends one request and returns its answer once `check` accepts it. A 204 answer is `undefined`. */
async function call<T>(client: ClientOptions, method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, check: Check<T>, body?: object): Promise<T> {
  // Only a web page has a server of its own to fall back on.
  const origin = client.server || globalThis.location?.origin
  if (origin === undefined) throw new NyanbinError('INVALID_LINK', 'no server was given')
  const { response, text } = await exchange(client, method, path, body === undefined ? undefined : JSON.stringify(body))
  // A redirect can turn any request into a plain GET, so after one the address itself is suspect.
  const target = response.redirected ? new URL(response.url).origin : origin
  const advice = target === origin ? '' : `. This address redirects; use ${target} instead`
  const failure = (code: string, message: string, cause?: unknown) =>
    new NyanbinError(code, message + advice, { cause, status: response.status, retryAfter: response.status === 429 ? retryAfterSeconds(response) : undefined })
  if (!response.ok) {
    const { code, message } = refusal(response.status, text)
    throw failure(code, message)
  }
  try {
    return check(response.status === 204 ? undefined : JSON.parse(text), 'server response')
  } catch (cause) {
    throw cause instanceof NyanbinError ? failure(cause.code, cause.message, cause) : failure('INVALID_RESPONSE', 'server returned invalid JSON', cause)
  }
}

export function createAPI(options: Partial<ClientOptions> = {}): APIClient {
  const { timeoutMs = DEFAULT_TIMEOUT_MS, fetch = globalThis.fetch.bind(globalThis), signal } = options
  if (!isPositive(timeoutMs)) throw new RangeError('timeoutMs must be a positive integer')
  const address = options.server?.replace(/\/$/, '') ?? ''
  const server = address === '' ? '' : serverOrigin(address).origin
  const client = { server, fetch, timeoutMs, signal }

  return Object.freeze<APIClient>({
    server,

    async reserve({ expiresIn, maxReads, ...unknown }) {
      if (!isPositive(expiresIn)) throw new NyanbinError('INVALID_LIFECYCLE', 'expiresIn must be a positive integer')
      if (maxReads !== undefined && !isCount(maxReads)) throw new NyanbinError('INVALID_LIFECYCLE', 'maxReads must be a non-negative integer')
      if (Object.keys(unknown).length > 0) throw new NyanbinError('INVALID_LIFECYCLE', 'reserve request contains unknown fields')
      return call(client, 'POST', '/notes/reserve', asReservation, { expiresIn, maxReads })
    },

    async commit(id, request) {
      const { protocol, envelope, lifecycle, deleteTokenHash, passwordProtected, ...unknown } = request
      validateId(id)
      if (protocol !== PROTOCOL_VERSION) throw new NyanbinError('INVALID_ENVELOPE', 'create protocol must be 1')
      validateLifecycle(lifecycle)
      validateDeleteTokenHash(deleteTokenHash)
      if (passwordProtected !== undefined && typeof passwordProtected !== 'boolean') throw new NyanbinError('INVALID_ENVELOPE', 'passwordProtected must be a boolean')
      if (Object.keys(unknown).length > 0) throw new NyanbinError('INVALID_ENVELOPE', 'create request contains unknown fields')
      // Only the header is compared; the whole envelope is still checked as canonical base64url.
      const header = parseEnvelopeHeader(envelope)
      if (header.id !== id || header.lifecycle.expiresAt !== lifecycle.expiresAt || header.lifecycle.maxReads !== lifecycle.maxReads) {
        throw new NyanbinError('INVALID_ENVELOPE', 'envelope header does not match the reserved note lifecycle')
      }
      const asCreated = asObject<CreateResponse>({ id: (value) => (value === id ? id : invalid('created note id does not match reservation')) })
      return call(client, 'PUT', `/notes/${id}`, asCreated, request)
    },

    async info(id) {
      return call(client, 'GET', `/notes/${asId(id)}`, asNoteInfo)
    },

    async reveal(id) {
      return call(client, 'POST', `/notes/${asId(id)}/reveal`, (value, label) => {
        const revealed = asRevealed(value, label)
        // decryptPayload decodes the whole envelope later; here the header is enough.
        if (parseEnvelopeHeader(revealed.envelope).id !== id) throw new NyanbinError('INVALID_ENVELOPE', 'revealed envelope does not match note id')
        return revealed
      })
    },

    async deleteNote(id, deleteToken) {
      const body: DeleteRequest = { deleteToken: asDeleteToken(deleteToken) }
      return call(client, 'DELETE', `/notes/${asId(id)}`, (value) => (value === undefined ? value : invalid('the server did not confirm the deletion')), body)
    },

    async createShort(id, deleteToken) {
      return call(client, 'POST', `/notes/${asId(id)}/short`, asObject<ShortCreateResponse>({ code: asShortCode }), { deleteToken: asDeleteToken(deleteToken) })
    },

    async resolveShort(code) {
      return call(client, 'GET', `/short/${asShortCode(code)}`, asObject<ShortResolveResponse>({ id: asId }))
    },

    async status() {
      return call(client, 'GET', '/status', asStatus)
    },
  })
}

export const API: APIClient = createAPI()
