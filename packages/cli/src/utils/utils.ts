import { constants, fstatSync, writeFileSync } from 'node:fs'

import { createAPI, type APIClient, type ReserveRequest, type Status } from '../shared/api.js'
import { NyanbinError, parseNoteReference } from '../shared/protocol.js'

// Undefined on Windows, whatever the type declarations say.
export const O_NOFOLLOW: number | undefined = constants.O_NOFOLLOW

function waitingTime(seconds: number): string {
  if (seconds < 120) return `${seconds} second${seconds === 1 ? '' : 's'}`
  const minutes = Math.ceil(seconds / 60)
  if (minutes < 120) return `${minutes} minutes`
  return `${Math.ceil(minutes / 60)} hours`
}

export function errorMessage(error: unknown): string {
  if (error instanceof NyanbinError && error.retryAfter !== undefined) {
    return `${error.message} (${error.retryAfter <= 0 ? 'try again now' : `try again in ${waitingTime(error.retryAfter)}`})`
  }
  return error instanceof Error ? error.message : 'unknown error'
}

/** The same error with one more sentence, for what only its caller knows. */
export function explained(error: unknown, sentence: string): Error {
  const message = `${errorMessage(error)}. ${sentence}`
  return error instanceof NyanbinError
    ? new NyanbinError(error.code, message, { cause: error, status: error.status })
    : new Error(message, { cause: error })
}

/**
 * Tells the person at the terminal something about a note they create. A script gets errors only:
 * Windows PowerShell can end one at the first line on a redirected standard error, and then the link is lost.
 */
export function remark(text: string): void {
  if (process.stderr.isTTY) console.error(text)
}

/** The part of a Node stream that writing needs, so that the package's types need no Node types. */
export type Output = {
  fd?: number
  write(text: string, done: (error?: Error | null) => void): unknown
  on(event: 'error', listener: (error: Error) => void): unknown
  off(event: 'error', listener: (error: Error) => void): unknown
}

/** Whether a stream ends in a file. */
export function isFile(output: Output): output is Output & { fd: number } {
  try {
    // import() reads what the last fstatSync() of plain numbers found, and after a pipe it does not follow
    // links to packages any more, as pnpm makes them. BigInts are kept apart.
    return output.fd !== undefined && fstatSync(output.fd, { bigint: true }).isFile()
  } catch {
    return false
  }
}

/** Writes all of `text`, and fails where console.log would stay silent. */
export async function writeAll(output: Output, text: string): Promise<void> {
  // A stream writes to a file once, and ignores it when a disk that is nearly full takes only a part.
  if (isFile(output)) return writeFileSync(output.fd, Buffer.from(text))
  await new Promise<void>((resolve, reject) => {
    // A failed write is an event as well, and one that nobody listens to ends the program.
    output.on('error', reject)
    output.write(text, (error) => {
      if (error) return reject(error)
      output.off('error', reject)
      resolve()
    })
  })
}

/** Finds the note behind a link. The server has to say which one a short link stands for. */
export async function findNote(input: URL | string, signal?: AbortSignal): Promise<{ api: APIClient; id: string; secret?: Uint8Array }> {
  const link = parseNoteReference(input.toString())
  const api = createAPI({ server: link.server, signal })
  return { api, id: link.id ?? (await api.resolveShort(link.code)).id, secret: link.secret }
}

export function resolveLifecycle(
  options: { expiresIn?: number; maxReads?: number },
  status: Status
): ReserveRequest {
  const expiresIn = options.expiresIn ?? status.defaults.expiresIn
  const maxReads = options.maxReads ?? status.defaults.maxReads
  if (expiresIn > status.limits.maxExpiresIn) {
    throw new Error(`expiry exceeds the server maximum of ${status.limits.maxExpiresIn} seconds`)
  }
  if (maxReads !== undefined && maxReads > status.limits.maxReads) {
    throw new Error(`read limit exceeds the server maximum of ${status.limits.maxReads}`)
  }
  return { expiresIn, ...(maxReads === undefined ? {} : { maxReads }) }
}
