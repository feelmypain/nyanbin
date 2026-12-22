import type { APIClient, CreateRequest, ReserveRequest } from './api.js'
import {
  AES_GCM_TAG_BYTES,
  ENVELOPE_HEADER_BYTES,
  NyanbinError,
  PROTOCOL_VERSION,
  buildNoteUrl,
  encryptPayload,
  generateSecret,
  hashDeleteToken,
  markFilename,
  validatePayload,
  type Lifecycle,
  type PrivateFile,
  type PrivatePayload,
} from './protocol.js'

const encoder = new TextEncoder()
const jsonBytes = (value: unknown) => encoder.encode(JSON.stringify(value)).length

/** What a note's text takes in its envelope, where it is a JSON string. */
export const sealedTextBytes = (text: string): number => jsonBytes(text) - 2

/** What an attachment takes in its envelope: its details, and its content as base64url. */
export const sealedFileBytes = ({ name, type, size }: Omit<PrivateFile, 'data'>): number =>
  jsonBytes({ name, type, size, data: '' }) + Math.ceil((size * 4) / 3)

/** The exact size of a note's envelope, known from the sizes of its parts before anything is encrypted. */
export function sealedBytes(format: PrivatePayload['format'], textBytes: number, fileBytes: readonly number[]): number {
  const commas = Math.max(0, fileBytes.length - 1)
  const manifest = jsonBytes({ kind: 'text', format, text: '', files: [] })
  return ENVELOPE_HEADER_BYTES + AES_GCM_TAG_BYTES + manifest + textBytes + fileBytes.reduce((total, bytes) => total + bytes, commas)
}

/** `name`, or the first numbered form of it that is not `taken`: `image.png` becomes `image-2.png`. */
export function freeFilename(name: string, taken: ReadonlySet<string>): string {
  let free = name
  for (let number = 2; taken.has(free); number += 1) free = markFilename(name, `-${number}`)
  return free
}

/** The steps of sealing a note, in order. The server stores nothing before the last one. */
export type SealStage = 'reserving' | 'encrypting' | 'uploading'

export type SealedNote = {
  id: string
  url: string
  deleteToken: string
  lifecycle: Lifecycle
  passwordProtected: boolean
}

export type SealOptions = ReserveRequest & {
  /** Keys the note by this password alone, and leaves the link without a secret. */
  password?: string
  onStage?: (stage: SealStage) => void
}

/** The server never said whether it stored the note, and could not be asked. `note` opens it if it did. */
export class UnconfirmedNoteError extends NyanbinError {
  constructor(
    readonly note: SealedNote,
    cause: NyanbinError,
  ) {
    super(cause.code, `${cause.message}. The note may have been stored all the same`, { cause, status: cause.status })
    this.name = 'UnconfirmedNoteError'
  }
}

/** Asks what became of an upload. Nobody else knows its id, so a note found under it is this one. */
async function lookUp(id: string, api: APIClient): Promise<'stored' | 'missing' | 'unknown'> {
  try {
    await api.info(id)
    return 'stored'
  } catch (error) {
    return error instanceof NyanbinError && error.code === 'note_not_found' ? 'missing' : 'unknown'
  }
}

// Failures on the way to the server or back. Any other code is the server's own answer.
const UNANSWERED = new Set(['NETWORK_ERROR', 'API_ERROR', 'INVALID_RESPONSE'])

/** Uploads the note. Any error but an `UnconfirmedNoteError` means that it is not stored, and will not be. */
async function store(note: SealedNote, request: CreateRequest, api: APIClient): Promise<void> {
  try {
    await api.commit(note.id, request)
  } catch (cause) {
    // The answer can get lost after the note was stored, and a browser that then repeats the
    // request on its own is told the reservation is gone.
    if (!(cause instanceof NyanbinError) || !(cause.uncertain || cause.status === 409)) throw cause
    const outcome = await lookUp(note.id, api)
    if (outcome === 'stored') return
    if (outcome === 'missing' && !UNANSWERED.has(cause.code)) throw cause
    // Something in between may still hold the upload, and pass it on later.
    if (outcome === 'missing' && (await storeAgain(note.id, request, api))) return
    throw new UnconfirmedNoteError(note, cause)
  }
}

/** Settles what becomes of an unanswered upload with a second one, because the server stores a note only once. Returns whether it is stored now. */
async function storeAgain(id: string, request: CreateRequest, api: APIClient): Promise<boolean> {
  try {
    await api.commit(id, request)
    return true
  } catch (cause) {
    // Without the reservation, the first upload cannot be stored any more either.
    if (cause instanceof NyanbinError && cause.code === 'reservation_not_found') throw cause
    return (await lookUp(id, api)) === 'stored'
  }
}

/** Reserves an id, encrypts for it, and uploads the result. */
export async function sealNote(payload: PrivatePayload, options: SealOptions, api: APIClient): Promise<SealedNote> {
  validatePayload(payload)
  const { expiresIn, maxReads, password = '', onStage } = options
  onStage?.('reserving')
  const { id, deleteToken, lifecycle } = await api.reserve({ expiresIn, ...(maxReads === undefined ? {} : { maxReads }) })
  onStage?.('encrypting')
  const passwordProtected = password !== ''
  const secret = passwordProtected ? undefined : generateSecret()
  const envelope = await encryptPayload(payload, { id, lifecycle, secret, password })
  const note = { id, url: buildNoteUrl(api.server || globalThis.location.origin, id, secret), deleteToken, lifecycle, passwordProtected }
  onStage?.('uploading')
  const deleteTokenHash = await hashDeleteToken(deleteToken)
  await store(note, { protocol: PROTOCOL_VERSION, envelope, lifecycle, deleteTokenHash, ...(passwordProtected ? { passwordProtected } : {}) }, api)
  return note
}
