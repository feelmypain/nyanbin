import { constants } from 'node:fs'
import { exit as exitNode } from 'node:process'
import { API, createAPI, type APIClient, type ReserveRequest, type Status } from '../shared/api.js'
import { NyanbinError, parseNoteReference } from '../shared/protocol.js'

// Undefined on Windows, whatever the type declarations say.
export const O_NOFOLLOW: number | undefined = constants.O_NOFOLLOW

export function exit(message: string): never {
  console.error(message)
  exitNode(1)
}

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
  if (error instanceof NyanbinError || error instanceof Error) return error.message
  return 'unknown error'
}

/** Finds the note behind a link. The server has to say which one a short link stands for. */
export async function findNote(input: URL | string): Promise<{ api: APIClient; id: string; secret?: Uint8Array }> {
  const link = parseNoteReference(input.toString())
  const api = createAPI({ server: link.server })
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

export async function checkConstraints(options: { expiresIn?: number; maxReads?: number }, api: APIClient = API): Promise<ReserveRequest> {
  return resolveLifecycle(options, await api.status())
}

