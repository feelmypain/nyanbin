import { constants, type BigIntStats } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { basename, extname } from 'node:path'

import prettyBytes from 'pretty-bytes'
import type { APIClient } from '../shared/api.js'
import { freeFilename, sealNote, sealedBytes, sealedFileBytes, sealedTextBytes, type SealOptions, type SealedNote } from '../shared/note.js'
import { encodeBase64Url, escapeTerminalLine, portableFilename, type PrivateFile, type PrivatePayload, type TextFormat } from '../shared/protocol.js'
import { O_NOFOLLOW, remark } from '../utils/utils.js'

export { sealNote as uploadPayload }
export type UploadResult = SealedNote

export type PayloadOptions = {
  format?: TextFormat
  files?: string[]
  /** The largest envelope the server takes. A larger note is refused before any of its files is read. */
  maxEnvelopeBytes?: number
}

export type UploadOptions = SealOptions & PayloadOptions

// Windows has neither flag. Opening a FIFO that took the place of a file would
// wait for its writer without O_NONBLOCK, which changes nothing for a file.
const INPUT_FLAGS = constants.O_RDONLY | (O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)

/** A file to attach, known from its path alone. */
type Attachment = Omit<PrivateFile, 'data'> & { path: string; entry: BigIntStats }

async function findAttachments(paths: readonly string[]): Promise<Attachment[]> {
  if (paths.length === 0) return []
  // Loaded only here, because its table of types would slow down every start.
  const { default: mime } = await import('mime')
  const attachments: Attachment[] = []
  const names = new Set<string>()
  for (const [index, path] of paths.entries()) {
    const entry = await lstat(path, { bigint: true }).catch(({ code }: NodeJS.ErrnoException) => {
      // Whatever was typed in its place can be a key or a link with its secret, and errors end up in logs.
      throw Object.assign(new Error(`could not find ${paths.length === 1 ? 'the file' : `file ${index + 1} of ${paths.length}`} (${code})`), { code })
    })
    if (entry.isSymbolicLink()) throw Object.assign(new Error(`${path} is a symbolic link`), { code: 'ELOOP' })
    if (!entry.isFile()) throw new Error(`${path} is not a regular file`)
    const ownName = basename(path)
    const portableName = portableFilename(ownName)
    const name = freeFilename(portableName, names)
    if (name !== ownName) {
      const reason = name === portableName ? 'its own name is not portable' : `another file is named ${portableName}`
      remark(`${escapeTerminalLine(path)} is attached as ${name}, because ${reason}.`)
    }
    names.add(name)
    attachments.push({ path, entry, name, type: mime.getType(extname(ownName)) ?? 'application/octet-stream', size: Number(entry.size) })
  }
  return attachments
}

// Opens an attachment without following a symbolic link in its last component,
// and only if it is a regular file. Its contents are then read through the handle.
async function readAttachment({ path, entry, name, type }: Attachment): Promise<PrivateFile> {
  const handle = await open(path, INPUT_FLAGS)
  try {
    const opened = await handle.stat({ bigint: true })
    if (!opened.isFile()) throw new Error(`${path} is not a regular file`)
    // Without O_NOFOLLOW, require that the handle opened the file that was
    // checked: a link swapped in between changes dev or ino.
    if (O_NOFOLLOW === undefined) {
      // A file system that reports no inode numbers cannot show the two are the same file.
      if (entry.ino === 0n || opened.ino === 0n) throw new Error(`cannot confirm that ${path} is the file that was checked`)
      if (opened.dev !== entry.dev || opened.ino !== entry.ino) throw new Error(`${path} changed while it was being opened`)
    }
    const contents = await handle.readFile()
    return { name, type, size: contents.byteLength, data: encodeBase64Url(contents) }
  } finally {
    await handle.close()
  }
}

function refuseOversize(format: TextFormat, text: string, attachments: readonly Attachment[], limit: number): void {
  const textPart = { name: 'the text', bytes: sealedTextBytes(text) }
  const fileParts = attachments.map((file) => ({ name: file.name, bytes: sealedFileBytes(file) }))
  const total = sealedBytes(format, textPart.bytes, fileParts.map(({ bytes }) => bytes))
  if (total <= limit) return
  const largest = [textPart, ...fileParts].reduce((most, part) => (part.bytes > most.bytes ? part : most))
  throw new Error(
    `the note is too large: encrypted it takes ${prettyBytes(total)}, which is ${prettyBytes(total - limit)} over the server's limit of ${prettyBytes(limit)}. ` +
      `The largest part is ${largest.name}, which takes ${prettyBytes(largest.bytes)} of that.`
  )
}

export async function readPrivateFiles(paths: string[]): Promise<PrivateFile[]> {
  return Promise.all((await findAttachments(paths)).map(readAttachment))
}

export async function createPayload(text: string, options: PayloadOptions = {}): Promise<PrivatePayload> {
  const { format = 'plain', files = [], maxEnvelopeBytes = Infinity } = options
  if (text === '' && files.length === 0) throw new Error('a note must contain text or at least one file')
  const attachments = await findAttachments(files)
  refuseOversize(format, text, attachments, maxEnvelopeBytes)
  return { kind: 'text', format, text, files: await Promise.all(attachments.map(readAttachment)) }
}

export async function upload(input: string | string[], options: UploadOptions, api: APIClient): Promise<UploadResult> {
  const payload = Array.isArray(input) ? await createPayload('', { ...options, files: input }) : await createPayload(input, options)
  return sealNote(payload, options, api)
}
