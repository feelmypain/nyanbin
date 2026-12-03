import {
  DELETE_TOKEN_BYTES,
  NyanbinError,
  PROTOCOL_VERSION,
  decodeBase64Url,
  parseEnvelopeHeader,
  validateDeleteTokenHash,
  validateId,
  validateLifecycle,
  validateShortCode,
  type Lifecycle,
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
    formats: Array<'plain' | 'source' | 'markdown'>
  }
  branding: {
    name: string
    description: string
    logoUrl: string
    imprintUrl: string
    abuseContact: string
  }
}

// Long enough for a 10 MiB envelope at about 1 Mbit/s. Without a limit, a
// server that accepts the connection and never answers holds the caller for
// as long as the platform allows, which is minutes.
const DEFAULT_TIMEOUT_MS = 120_000

export type ClientOptions = {
  readonly server: string
  readonly fetch: typeof globalThis.fetch
  /** Limit for one whole request, response body included. */
  readonly timeoutMs: number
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

type CallOptions = {
  path: string
  method: 'GET' | 'POST' | 'PUT' | 'DELETE'
  body?: unknown
  empty?: boolean
}

function objectAtBoundary(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new NyanbinError('INVALID_RESPONSE', `${label} is not a JSON object`)
  }
  return value as Record<string, unknown>
}

function requireKeys(value: Record<string, unknown>, required: readonly string[]): void {
  // The v1 HTTP contract is additive-only: require every known mandatory
  // field, but ignore new response fields from a newer compatible server.
  if (!required.every((key) => Object.hasOwn(value, key))) {
    throw new NyanbinError('INVALID_RESPONSE', 'server response contains missing required fields')
  }
}

function validateProtocol(value: unknown): asserts value is typeof PROTOCOL_VERSION {
  if (value !== PROTOCOL_VERSION) throw new NyanbinError('INVALID_RESPONSE', 'server protocol is unsupported')
}

function validatePositiveInteger(value: unknown, label: string, allowZero = false): asserts value is number {
  if (!Number.isSafeInteger(value) || (allowZero ? (value as number) < 0 : (value as number) <= 0)) {
    throw new NyanbinError('INVALID_RESPONSE', `${label} must be ${allowZero ? 'a non-negative' : 'a positive'} integer`)
  }
}

function validateString(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string') throw new NyanbinError('INVALID_RESPONSE', `${label} must be a string`)
}

function normalizeOptions(options: Partial<ClientOptions>): Readonly<ClientOptions> {
  let server = options.server?.replace(/\/$/, '') ?? ''
  if (server !== '') {
    let parsed: URL
    try {
      parsed = new URL(server)
    } catch (cause) {
      throw new NyanbinError('INVALID_LINK', 'server must be an absolute HTTP(S) URL', { cause })
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new NyanbinError('INVALID_LINK', 'server must use HTTP or HTTPS')
    }
    if (parsed.username || parsed.password || parsed.search || parsed.hash || (parsed.pathname !== '' && parsed.pathname !== '/')) {
      throw new NyanbinError('INVALID_LINK', 'server URL must be a bare HTTP(S) origin')
    }
    server = parsed.origin
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new RangeError('timeoutMs must be a positive integer')
  return Object.freeze({
    server,
    fetch: options.fetch ?? globalThis.fetch.bind(globalThis),
    timeoutMs,
  })
}

// `Retry-After` is either whole seconds or an HTTP date.
function retryAfterSeconds(response: Response): number | undefined {
  const value = response.headers.get('Retry-After')?.trim()
  if (!value) return undefined
  if (/^\d+$/.test(value)) return Number(value)
  const date = Date.parse(value)
  return Number.isNaN(date) ? undefined : Math.max(0, Math.ceil((date - Date.now()) / 1000))
}

function unreachable(signal: AbortSignal, cause: unknown, status?: number): NyanbinError {
  return new NyanbinError(
    'NETWORK_ERROR',
    signal.aborted ? 'the Nyanbin server did not respond in time' : 'could not reach the Nyanbin server',
    { cause, status },
  )
}

async function call(client: Readonly<ClientOptions>, options: CallOptions): Promise<unknown> {
  const signal = AbortSignal.timeout(client.timeoutMs)
  let response: Response
  try {
    response = await client.fetch(`${client.server}/api${options.path}`, {
      method: options.method,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      mode: 'cors',
      headers: options.body === undefined ? { Accept: 'application/json' } : { Accept: 'application/json', 'Content-Type': 'application/json' },
      signal,
    })
  } catch (cause) {
    throw unreachable(signal, cause)
  }

  if (!response.ok) {
    let code = 'API_ERROR'
    let message = `Nyanbin server returned HTTP ${response.status}`
    try {
      const error = objectAtBoundary(await response.json(), 'error response')
      if (typeof error.code === 'string' && typeof error.message === 'string') {
        code = error.code
        message = error.message
      }
    } catch {
      // Not a JSON error body: keep the generic HTTP error.
    }
    throw new NyanbinError(code, message, {
      status: response.status,
      ...(response.status === 429 ? { retryAfter: retryAfterSeconds(response) } : {}),
    })
  }

  if (options.empty || response.status === 204) return undefined
  try {
    return await response.json()
  } catch (cause) {
    // The limit covers the body too: a response cut off by it is a network
    // failure, not a malformed one.
    if (signal.aborted) throw unreachable(signal, cause, response.status)
    throw new NyanbinError('INVALID_RESPONSE', 'server returned invalid JSON', { cause, status: response.status })
  }
}

async function reserve(client: Readonly<ClientOptions>, request: ReserveRequest): Promise<ReserveResponse> {
  validatePositiveInteger(request.expiresIn, 'expiresIn')
  if (request.maxReads !== undefined) validatePositiveInteger(request.maxReads, 'maxReads', true)
  if (!Object.keys(request).every((key) => key === 'expiresIn' || key === 'maxReads')) {
    throw new NyanbinError('INVALID_LIFECYCLE', 'reserve request contains unknown fields')
  }
  const data = objectAtBoundary(await call(client, { path: '/notes/reserve', method: 'POST', body: request }), 'reserve response')
  requireKeys(data, ['id', 'deleteToken', 'lifecycle'])
  validateId(data.id)
  if (typeof data.deleteToken !== 'string') throw new NyanbinError('INVALID_RESPONSE', 'deleteToken must be a string')
  decodeBase64Url(data.deleteToken, { length: DELETE_TOKEN_BYTES, label: 'delete token' })
  validateLifecycle(data.lifecycle)
  return { id: data.id, deleteToken: data.deleteToken, lifecycle: data.lifecycle }
}

async function commit(client: Readonly<ClientOptions>, id: string, request: CreateRequest): Promise<CreateResponse> {
  validateId(id)
  if (request.protocol !== PROTOCOL_VERSION) throw new NyanbinError('INVALID_ENVELOPE', 'create protocol must be 1')
  validateLifecycle(request.lifecycle)
  validateDeleteTokenHash(request.deleteTokenHash)
  if (request.passwordProtected !== undefined && typeof request.passwordProtected !== 'boolean') {
    throw new NyanbinError('INVALID_ENVELOPE', 'passwordProtected must be a boolean')
  }
  if (!Object.keys(request).every((key) => key === 'protocol' || key === 'envelope' || key === 'lifecycle' || key === 'deleteTokenHash' || key === 'passwordProtected')) {
    throw new NyanbinError('INVALID_ENVELOPE', 'create request contains unknown fields')
  }
  // Only the header is compared; the whole envelope is still checked as canonical base64url.
  const header = parseEnvelopeHeader(request.envelope)
  if (
    header.id !== id ||
    header.lifecycle.expiresAt !== request.lifecycle.expiresAt ||
    header.lifecycle.maxReads !== request.lifecycle.maxReads
  ) throw new NyanbinError('INVALID_ENVELOPE', 'envelope header does not match the reserved note lifecycle')
  const data = objectAtBoundary(await call(client, { path: `/notes/${id}`, method: 'PUT', body: request }), 'create response')
  requireKeys(data, ['id'])
  validateId(data.id)
  if (data.id !== id) throw new NyanbinError('INVALID_RESPONSE', 'created note id does not match reservation')
  return { id: data.id }
}

async function info(client: Readonly<ClientOptions>, id: string): Promise<NoteInfo> {
  validateId(id)
  const data = objectAtBoundary(await call(client, { path: `/notes/${id}`, method: 'GET' }), 'note info')
  requireKeys(data, ['protocol', 'lifecycle', 'passwordProtected'])
  validateProtocol(data.protocol)
  const lifecycle = objectAtBoundary(data.lifecycle, 'note lifecycle')
  requireKeys(lifecycle, ['expiresAt'])
  validatePositiveInteger(lifecycle.expiresAt, 'expiresAt')
  if (lifecycle.maxReads !== undefined) validatePositiveInteger(lifecycle.maxReads, 'maxReads')
  if (lifecycle.remainingReads !== undefined) validatePositiveInteger(lifecycle.remainingReads, 'remainingReads', true)
  if (typeof data.passwordProtected !== 'boolean') {
    throw new NyanbinError('INVALID_RESPONSE', 'note info passwordProtected must be a boolean')
  }
  return {
    protocol: PROTOCOL_VERSION,
    lifecycle: {
      expiresAt: lifecycle.expiresAt,
      ...(lifecycle.maxReads === undefined ? {} : { maxReads: lifecycle.maxReads }),
      ...(lifecycle.remainingReads === undefined ? {} : { remainingReads: lifecycle.remainingReads }),
    },
    passwordProtected: data.passwordProtected,
  }
}

async function reveal(client: Readonly<ClientOptions>, id: string): Promise<RevealResponse> {
  validateId(id)
  const data = objectAtBoundary(await call(client, { path: `/notes/${id}/reveal`, method: 'POST' }), 'reveal response')
  requireKeys(data, ['protocol', 'envelope'])
  validateProtocol(data.protocol)
  validateString(data.envelope, 'envelope')
  // decryptPayload decodes the whole envelope later; here the header is enough.
  const header = parseEnvelopeHeader(data.envelope)
  if (header.id !== id) throw new NyanbinError('INVALID_ENVELOPE', 'revealed envelope does not match note id')
  return { protocol: PROTOCOL_VERSION, envelope: data.envelope }
}

async function removeNote(client: Readonly<ClientOptions>, id: string, deleteToken: string): Promise<void> {
  validateId(id)
  decodeBase64Url(deleteToken, { length: DELETE_TOKEN_BYTES, label: 'delete token' })
  const body: DeleteRequest = { deleteToken }
  await call(client, { path: `/notes/${id}`, method: 'DELETE', body, empty: true })
}

async function createShort(client: Readonly<ClientOptions>, id: string, deleteToken: string): Promise<ShortCreateResponse> {
  validateId(id)
  decodeBase64Url(deleteToken, { length: DELETE_TOKEN_BYTES, label: 'delete token' })
  const data = objectAtBoundary(
    await call(client, { path: `/notes/${id}/short`, method: 'POST', body: { deleteToken } }),
    'short link response',
  )
  requireKeys(data, ['code'])
  validateShortCode(data.code)
  return { code: data.code }
}

async function resolveShort(client: Readonly<ClientOptions>, code: string): Promise<ShortResolveResponse> {
  validateShortCode(code)
  const data = objectAtBoundary(await call(client, { path: `/short/${code}`, method: 'GET' }), 'short resolve response')
  requireKeys(data, ['id'])
  validateId(data.id)
  return { id: data.id }
}

async function status(client: Readonly<ClientOptions>): Promise<Status> {
  const data = objectAtBoundary(await call(client, { path: '/status', method: 'GET' }), 'status response')
  requireKeys(data, ['protocol', 'version', 'limits', 'defaults', 'capabilities', 'branding'])
  validateProtocol(data.protocol)
  validateString(data.version, 'instance version')
  const limits = objectAtBoundary(data.limits, 'status limits')
  requireKeys(limits, ['maxEnvelopeBytes', 'maxExpiresIn', 'maxReads'])
  validatePositiveInteger(limits.maxEnvelopeBytes, 'maxEnvelopeBytes')
  validatePositiveInteger(limits.maxExpiresIn, 'maxExpiresIn')
  validatePositiveInteger(limits.maxReads, 'maxReads')
  const defaults = objectAtBoundary(data.defaults, 'status defaults')
  requireKeys(defaults, ['expiresIn'])
  validatePositiveInteger(defaults.expiresIn, 'default expiresIn')
  if (defaults.maxReads !== undefined) validatePositiveInteger(defaults.maxReads, 'default maxReads')
  const capabilities = objectAtBoundary(data.capabilities, 'status capabilities')
  requireKeys(capabilities, ['files', 'passwords', 'formats'])
  if (typeof capabilities.files !== 'boolean' || typeof capabilities.passwords !== 'boolean') {
    throw new NyanbinError('INVALID_RESPONSE', 'status capabilities must be boolean')
  }
  if (
    !Array.isArray(capabilities.formats) ||
    capabilities.formats.some((format) => format !== 'plain' && format !== 'source' && format !== 'markdown')
  ) throw new NyanbinError('INVALID_RESPONSE', 'status formats are invalid')
  const branding = objectAtBoundary(data.branding, 'status branding')
  requireKeys(branding, ['name', 'description', 'logoUrl', 'imprintUrl', 'abuseContact'])
  validateString(branding.name, 'branding name')
  validateString(branding.description, 'branding description')
  validateString(branding.logoUrl, 'branding logoUrl')
  validateString(branding.imprintUrl, 'branding imprintUrl')
  validateString(branding.abuseContact, 'branding abuseContact')
  return {
    protocol: PROTOCOL_VERSION,
    version: data.version,
    limits: {
      maxEnvelopeBytes: limits.maxEnvelopeBytes,
      maxExpiresIn: limits.maxExpiresIn,
      maxReads: limits.maxReads,
    },
    defaults: {
      expiresIn: defaults.expiresIn,
      ...(defaults.maxReads === undefined ? {} : { maxReads: defaults.maxReads }),
    },
    capabilities: {
      files: capabilities.files,
      passwords: capabilities.passwords,
      formats: [...capabilities.formats],
    },
    branding: {
      name: branding.name,
      description: branding.description,
      logoUrl: branding.logoUrl,
      imprintUrl: branding.imprintUrl,
      abuseContact: branding.abuseContact,
    },
  }
}

class ImmutableAPIClient implements APIClient {
  readonly server: string

  constructor(private readonly client: Readonly<ClientOptions>) {
    this.server = client.server
    Object.freeze(this)
  }

  reserve(request: ReserveRequest): Promise<ReserveResponse> { return reserve(this.client, request) }
  commit(id: string, request: CreateRequest): Promise<CreateResponse> { return commit(this.client, id, request) }
  info(id: string): Promise<NoteInfo> { return info(this.client, id) }
  reveal(id: string): Promise<RevealResponse> { return reveal(this.client, id) }
  deleteNote(id: string, deleteToken: string): Promise<void> { return removeNote(this.client, id, deleteToken) }
  createShort(id: string, deleteToken: string): Promise<ShortCreateResponse> { return createShort(this.client, id, deleteToken) }
  resolveShort(code: string): Promise<ShortResolveResponse> { return resolveShort(this.client, code) }
  status(): Promise<Status> { return status(this.client) }
}

Object.freeze(ImmutableAPIClient.prototype)

export function createAPI(options: Partial<ClientOptions> = {}): APIClient {
  return new ImmutableAPIClient(normalizeOptions(options))
}

export const API: APIClient = createAPI()
