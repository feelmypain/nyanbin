import { constants } from 'node:fs'
import { lstat, open, type FileHandle } from 'node:fs/promises'
import { basename, extname, resolve } from 'node:path'
import type { Writable } from 'node:stream'
import pretty from 'pretty-bytes'

import { createAPI } from '../shared/api.js'
import {
  NyanbinError,
  decodeBase64Url,
  decryptPayload,
  parseNoteReference,
  validatePayload,
  type PrivateFile,
  type PrivatePayload,
} from '../shared/protocol.js'
import { O_NOFOLLOW, errorMessage } from '../utils/utils.js'

export type DownloadOptions = {
  all?: boolean
  password?: string
  raw?: boolean
}

const OUTPUT_FLAGS = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (O_NOFOLLOW ?? 0)
const TERMINAL_CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/gu
const TERMINAL_LINE_CONTROL = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/gu
// Characters Windows refuses in a file name. Portable names already exclude
// controls, slashes and colons, so this leaves " * < > ? and |.
const WINDOWS_RESERVED_CHARACTERS = /[\u0000-\u001f"*/:<>?\\|]/g

export function escapeTerminal(value: string): string {
  return value.replace(TERMINAL_CONTROL, (character) => `\\u{${character.codePointAt(0)!.toString(16).padStart(4, '0')}}`)
}
export function escapeTerminalLine(value: string): string {
  return value.replace(TERMINAL_LINE_CONTROL, (character) => `\\u{${character.codePointAt(0)!.toString(16).padStart(4, '0')}}`)
}

/**
 * The name an attachment is saved under, before collision numbering. Protocol
 * names stay as they are, so notes that already exist keep opening; only the
 * name on disk changes where the platform would refuse it.
 */
export function localFileName(name: string, platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? name.replace(WINDOWS_RESERVED_CHARACTERS, '_') : name
}

function utf8Prefix(value: string, maximumBytes: number): string {
  let result = ''
  let bytes = 0
  for (const character of value) {
    const characterBytes = Buffer.byteLength(character)
    if (bytes + characterBytes > maximumBytes) break
    result += character
    bytes += characterBytes
  }
  return result
}

function fitCollisionName(name: string, index: number): string {
  if (index === 0) return name
  const extension = extname(name)
  const suffix = ` (${index})`
  if (Buffer.byteLength(suffix + extension) <= 255) {
    const stem = name.slice(0, extension.length === 0 ? undefined : -extension.length)
    return `${utf8Prefix(stem, 255 - Buffer.byteLength(suffix + extension))}${suffix}${extension}`
  }
  return `${utf8Prefix(name, 255 - Buffer.byteLength(suffix))}${suffix}`
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

// Without O_NOFOLLOW, a link swapped in after the existence check would be
// followed. Nothing is written unless the handle is the regular file at `path`.
async function confirmCreated(handle: FileHandle, path: string): Promise<void> {
  const [opened, entry] = await Promise.all([handle.stat({ bigint: true }), lstat(path, { bigint: true })])
  // An inode number of 0 means the file system has none; the type checks still hold.
  const sameFile = opened.dev === entry.dev && (opened.ino === 0n || entry.ino === 0n || opened.ino === entry.ino)
  if (!entry.isFile() || !opened.isFile() || !sameFile) throw new Error(`${basename(path)} changed while it was being created`)
}

async function createOutputFile(directory: string, name: string, data: Uint8Array): Promise<string> {
  for (let index = 0; index < 10_000; index++) {
    const path = resolve(directory, fitCollisionName(name, index))
    // Windows has no O_NOFOLLOW, and there an exclusive create still follows a
    // link whose target is missing, even a junction, which needs no privilege.
    // So any existing entry counts as taken.
    if (O_NOFOLLOW === undefined && (await pathExists(path))) continue
    let handle: FileHandle
    try {
      handle = await open(path, OUTPUT_FLAGS, 0o600)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST' || (error as NodeJS.ErrnoException).code === 'ELOOP') continue
      throw error
    }
    try {
      if (O_NOFOLLOW === undefined) await confirmCreated(handle, path)
      await handle.writeFile(data)
    } finally {
      await handle.close()
    }
    return path
  }
  throw new Error(`could not choose an unused output name for ${escapeTerminalLine(name)}`)
}

export function writeNoteText(text: string, raw: boolean, output: Writable = process.stdout): void {
  output.write(raw ? text : `${escapeTerminal(text)}\n`)
}

// The file prompt reads stdin and draws on stderr, so both must be terminals.
function isInteractive(): boolean {
  return process.stdin.isTTY === true && process.stderr.isTTY === true
}

async function askWhichFiles(files: readonly PrivateFile[]): Promise<PrivateFile[]> {
  // Loaded here, not at the top: inquirer is an ES module, and a hoisted
  // require() from the CommonJS bin breaks every command on Node.js 22.0 to
  // 22.11 and leaves `.default` as the module namespace on later versions.
  const { createPromptModule } = await import('inquirer')
  // Drawn on stderr so that stdout carries nothing but note text.
  const prompt = createPromptModule({ output: process.stderr })
  const { names } = await prompt<{ names: string[] }>([
    {
      type: 'checkbox',
      message: 'Which files should be saved?',
      name: 'names',
      choices: files.map((file) => ({
        value: file.name,
        name: `${escapeTerminalLine(file.name)} - ${escapeTerminalLine(file.type)} - ${pretty(file.size, { binary: true })}`,
        checked: true,
      })),
    },
  ])
  return files.filter((file) => names.includes(file.name))
}

async function selectFiles(files: PrivateFile[], ask: boolean): Promise<PrivateFile[]> {
  if (!ask) return files
  try {
    return await askWhichFiles(files)
  } catch (error) {
    // The read is already spent: keeping every file beats losing all of them.
    console.error(`Could not ask which files to save (${escapeTerminalLine(errorMessage(error))}); saving all of them.`)
    return files
  }
}

type SaveResult = { file: PrivateFile } & ({ status: 'fulfilled'; path: string } | { status: 'rejected'; reason: unknown })

// Every file gets its own attempt: one that cannot be written does not stop the others.
async function writeFiles(files: readonly PrivateFile[], directory: string): Promise<SaveResult[]> {
  const settled = await Promise.allSettled(
    files.map(async (file) =>
      createOutputFile(
        directory,
        localFileName(file.name),
        decodeBase64Url(file.data, { length: file.size, label: `data for ${escapeTerminalLine(file.name)}` })
      )
    )
  )
  return settled.map((result, index) =>
    result.status === 'fulfilled'
      ? { file: files[index]!, status: 'fulfilled', path: result.value }
      : { file: files[index]!, status: 'rejected', reason: result.reason }
  )
}

async function saveChosenFiles(files: PrivateFile[], ask: boolean, directory: string): Promise<SaveResult[]> {
  const selected = await selectFiles(files, ask)
  if (selected.length === 0) throw new Error('no files selected')
  return writeFiles(selected, directory)
}

export async function saveFiles(payload: PrivatePayload, all: boolean, directory: string = process.cwd()): Promise<string[]> {
  validatePayload(payload)
  if (payload.files.length === 0) return []
  const results = await saveChosenFiles(payload.files, !all && isInteractive(), directory)
  const failures = results.flatMap((result) => (result.status === 'rejected' ? [result] : []))
  if (failures.length > 0) {
    throw new AggregateError(
      failures.map((failure) => failure.reason),
      `could not save ${failures.map((failure) => `${escapeTerminalLine(failure.file.name)} (${errorMessage(failure.reason)})`).join(', ')}`
    )
  }
  return results.flatMap((result) => (result.status === 'fulfilled' ? [result.path] : []))
}

function savedAs(name: string, path: string): string {
  const local = basename(path)
  return local === name ? escapeTerminalLine(name) : `${escapeTerminalLine(name)} as ${escapeTerminalLine(local)}`
}

// Reveal consumes a read before anything is decrypted, so say so on any later failure.
function readConsumed(error: unknown): Error {
  const message = `${errorMessage(error)}. Revealing the note consumed a read.`
  return error instanceof NyanbinError
    ? new NyanbinError(error.code, message, { cause: error, status: error.status })
    : new Error(message, { cause: error })
}

export async function download(input: URL | string, allOrOptions: boolean | DownloadOptions = false, suggestedPassword?: string) {
  const options: DownloadOptions =
    typeof allOrOptions === 'boolean' ? { all: allOrOptions, password: suggestedPassword } : allOrOptions
  const link = parseNoteReference(input.toString())
  const api = createAPI({ server: link.server })
  // Settled before the read is spent. Without a terminal nobody can answer the
  // prompt, so every attachment is saved, exactly as with --all.
  const all = options.all ?? false
  const ask = !all && isInteractive()
  const password = options.password ?? ''

  // Info is passive and catches malformed links before consuming a read. Reveal consumes atomically before decryption.
  const noteInfo = await api.info(link.id)
  if (noteInfo.passwordProtected && password === '') {
    throw new NyanbinError('INVALID_LINK', 'this note is password protected; pass its password with --password or --password-stdin. No read was used.')
  }
  if (link.secret === undefined && password === '') {
    throw new NyanbinError('INVALID_LINK', 'note link is missing its secret fragment. No read was used.')
  }
  const revealed = await api.reveal(link.id)
  let payload: PrivatePayload
  try {
    payload = await decryptPayload(revealed.envelope, {
      id: link.id,
      lifecycle: { expiresAt: noteInfo.lifecycle.expiresAt, ...(noteInfo.lifecycle.maxReads === undefined ? {} : { maxReads: noteInfo.lifecycle.maxReads }) },
      ...(link.secret === undefined ? {} : { secret: link.secret }),
      ...(options.password === undefined ? {} : { password: options.password }),
    })
  } catch (error) {
    throw readConsumed(error)
  }

  // Only note text goes to stdout; every status line goes to stderr.
  if (payload.text.length > 0) writeNoteText(payload.text, options.raw ?? false)
  if (payload.files.length === 0) return payload
  if (!all && !ask) console.error('No terminal to ask which files to save, so all of them are saved, as with --all.')
  const results = await saveChosenFiles(payload.files, ask, process.cwd())
  for (const result of results) {
    if (result.status === 'fulfilled') console.error(`Saved: ${savedAs(result.file.name, result.path)}`)
    else console.error(`Could not save ${escapeTerminalLine(result.file.name)}: ${escapeTerminalLine(errorMessage(result.reason))}`)
  }
  const failed = results.filter((result) => result.status === 'rejected').length
  if (failed > 0) throw new Error(`${failed} of ${results.length} files could not be saved`)
  return payload
}
