import { InvalidOptionArgumentError } from '@commander-js/extra-typings'
import { resolve } from 'node:path'

export function parseFile(value: string, before: string[] = []): string[] {
  return [...before, resolve(value)]
}

/** The server takes 0 for a note without a read limit. */
export function parseMaxReads(value: string): number {
  if (value === 'unlimited') return 0
  if (!/^(?:0|[1-9]\d*)$/.test(value)) throw new InvalidOptionArgumentError('must be a positive integer, or 0 or unlimited for no limit')
  const number = Number(value)
  if (!Number.isSafeInteger(number)) throw new InvalidOptionArgumentError('is too large')
  return number
}

export function parseDuration(value: string): number {
  const match = /^([1-9]\d*)([smhd]?)$/.exec(value)
  if (!match) throw new InvalidOptionArgumentError('must be a positive duration such as 30m, 12h, or 7d')
  const amount = Number(match[1])
  const multiplier = { '': 1, s: 1, m: 60, h: 3_600, d: 86_400 }[match[2]!]!
  const seconds = amount * multiplier
  if (!Number.isSafeInteger(seconds)) throw new InvalidOptionArgumentError('is too large')
  return seconds
}
