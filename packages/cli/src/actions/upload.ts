import { constants } from 'node:fs'
import { lstat, open, type FileHandle } from 'node:fs/promises'
import { basename, extname } from 'node:path'

import mime from 'mime'
import { type APIClient, type ReserveRequest, type ReserveResponse } from '../shared/api.js'
import {
  PROTOCOL_VERSION,
  buildNoteUrl,
  encodeBase64Url,
  encryptPayload,
  generateSecret,
  hashDeleteToken,
  validatePayload,
  validatePortableFilename,
  type PrivateFile,
  type PrivatePayload,
} from '../shared/protocol.js'
import { O_NOFOLLOW } from '../utils/utils.js'

export type UploadOptions = ReserveRequest & {
  password?: string
  format?: PrivatePayload['format']
  files?: string[]
}

export type UploadResult = {
  id: string
  url: string
  deleteToken: string
  lifecycle: ReserveResponse['lifecycle']
}

// Opens an attachment without following a symbolic link in its last component,
// and only if it is a regular file. Its contents are then read through the handle.
async function openAttachment(path: string): Promise<FileHandle> {
  if (O_NOFOLLOW !== undefined) {
    const handle = await open(path, constants.O_RDONLY | O_NOFOLLOW)
    try {
      const metadata = await handle.stat()
      if (!metadata.isFile()) throw new Error(`${path} is not a regular file`)
      return handle
    } catch (error) {
      await handle.close()
      throw error
    }
  }
  // Without O_NOFOLLOW, check the path itself first, then require that the
  // handle opened that same file: a link swapped in between changes dev or ino.
  const entry = await lstat(path, { bigint: true })
  if (entry.isSymbolicLink()) throw Object.assign(new Error(`${path} is a symbolic link`), { code: 'ELOOP' })
  if (!entry.isFile()) throw new Error(`${path} is not a regular file`)
  const handle = await open(path, constants.O_RDONLY)
  try {
    const opened = await handle.stat({ bigint: true })
    // A file system that reports no inode numbers cannot show the two are the same file.
    if (entry.ino === 0n || opened.ino === 0n) throw new Error(`cannot confirm that ${path} is the file that was checked`)
    if (!opened.isFile() || opened.dev !== entry.dev || opened.ino !== entry.ino) throw new Error(`${path} changed while it was being opened`)
    return handle
  } catch (error) {
    await handle.close()
    throw error
  }
}

export async function readPrivateFiles(paths: string[]): Promise<PrivateFile[]> {
  return Promise.all(
    paths.map(async (path) => {
      const name = basename(path)
      validatePortableFilename(name)
      const handle = await openAttachment(path)
      try {
        const contents = await handle.readFile()
        return {
          name,
          type: mime.getType(extname(name)) ?? 'application/octet-stream',
          size: contents.byteLength,
          data: encodeBase64Url(contents),
        }
      } finally {
        await handle.close()
      }
    })
  )
}

export async function createPayload(text: string, options: Pick<UploadOptions, 'format' | 'files'> = {}): Promise<PrivatePayload> {
  const payload: PrivatePayload = {
    kind: 'text',
    format: options.format ?? 'plain',
    text,
    files: await readPrivateFiles(options.files ?? []),
  }
  validatePayload(payload)
  if (payload.text.length === 0 && payload.files.length === 0) throw new Error('a note must contain text or at least one file')
  return payload
}

export async function uploadPayload(payload: PrivatePayload, options: ReserveRequest & { password?: string }, api: APIClient): Promise<UploadResult> {
  validatePayload(payload)
  const reservation = await api.reserve({
    expiresIn: options.expiresIn,
    ...(options.maxReads === undefined ? {} : { maxReads: options.maxReads }),
  })
  const passwordProtected = options.password !== undefined && options.password !== ''
  // Password notes are keyed by the password alone; their links stay bare (no secret fragment).
  const secret = passwordProtected ? undefined : generateSecret()
  const envelope = await encryptPayload(payload, {
    id: reservation.id,
    lifecycle: reservation.lifecycle,
    ...(secret === undefined ? {} : { secret }),
    ...(passwordProtected ? { password: options.password } : {}),
  })
  const deleteTokenHash = await hashDeleteToken(reservation.deleteToken)
  await api.commit(reservation.id, {
    protocol: PROTOCOL_VERSION,
    envelope,
    lifecycle: reservation.lifecycle,
    deleteTokenHash,
    ...(passwordProtected ? { passwordProtected: true } : {}),
  })
  return {
    id: reservation.id,
    url: buildNoteUrl(api.server, reservation.id, secret),
    deleteToken: reservation.deleteToken,
    lifecycle: reservation.lifecycle,
  }
}

export async function upload(input: string | string[], options: UploadOptions, api: APIClient): Promise<UploadResult> {
  const payload = Array.isArray(input)
    ? await createPayload('', { format: 'plain', files: input })
    : await createPayload(input, { format: options.format, files: options.files })
  return uploadPayload(payload, options, api)
}
