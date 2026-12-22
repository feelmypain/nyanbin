import type { APIClient, ReserveRequest } from './api.js'
import {
  AES_GCM_TAG_BYTES,
  ENVELOPE_HEADER_BYTES,
  NyanbinError,
  PORTABLE_FILENAME_BYTES,
  PROTOCOL_VERSION,
  buildNoteUrl,
  encryptPayload,
  generateSecret,
  hashDeleteToken,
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
  const stem = Array.from(name.slice(0, name.length - extension.length))
  while (encoder.encode(stem.join('')).length > room(end)) stem.pop()
  return stem.join('') + end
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
  try {
    await api.commit(id, {
      protocol: PROTOCOL_VERSION,
      envelope,
      lifecycle,
      deleteTokenHash: await hashDeleteToken(deleteToken),
      ...(passwordProtected ? { passwordProtected } : {}),
    })
  } catch (cause) {
    // The answer can get lost after the note was stored, and a browser that then repeats the
    // request on its own is told the reservation is gone. Nobody else knows this id, so a
    // note found under it is this one.
    if (!(cause instanceof NyanbinError) || !(cause.uncertain || cause.status === 409)) throw cause
    try {
      await api.info(id)
    } catch (error) {
      throw error instanceof NyanbinError && error.code === 'note_not_found' ? cause : new UnconfirmedNoteError(note, cause)
    }
  }
  return note
}
