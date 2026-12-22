import { constants } from 'node:fs'
import { lstat, mkdtemp, open, rm, type FileHandle } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import prettyBytes from 'pretty-bytes'

import type { NoteInfo } from '../shared/api.js'
import {
  NyanbinError,
  decodeBase64Url,
  decryptPayload,
  escapeTerminal,
  escapeTerminalLine,
  markFilename,
  validatePayload,
  type PrivateFile,
  type PrivatePayload,
} from '../shared/protocol.js'
import { O_NOFOLLOW, errorMessage, explained, findNote, writeAll, type Output } from '../utils/utils.js'

export type DownloadOptions = {
  all?: boolean
  password?: string
  raw?: boolean
  /** Ends the request under way. */
  signal?: AbortSignal
}

const OUTPUT_FLAGS = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (O_NOFOLLOW ?? 0)
// Characters Windows refuses in a file name. Portable names already exclude
// controls, slashes and colons, so this leaves " * < > ? and |.
const WINDOWS_RESERVED_CHARACTERS = /[\u0000-\u001f"*/:<>?\\|]/g

/**
 * The name an attachment is saved under, before collision numbering. Protocol
 * names stay as they are, so notes that already exist keep opening; only the
 * name on disk changes where the platform would refuse it.
 */
export function localFileName(name: string, platform: string = process.platform): string {
  return platform === 'win32' ? name.replace(WINDOWS_RESERVED_CHARACTERS, '_') : name
}

/** An output file, from its name to its last byte. */
type OutputFile = { state: 'taken' } | UnfinishedFile | { state: 'complete'; path: string }
type UnfinishedFile = { state: 'unfinished'; path: string; handle: FileHandle }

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

async function startFile(path: string): Promise<OutputFile> {
  // Windows has no O_NOFOLLOW, and there an exclusive create still follows a
  // link whose target is missing, even a junction, which needs no privilege.
  // So any existing entry counts as taken.
  if (O_NOFOLLOW === undefined && (await pathExists(path))) return { state: 'taken' }
  let handle: FileHandle
  try {
    handle = await open(path, OUTPUT_FLAGS, 0o600)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST' || (error as NodeJS.ErrnoException).code === 'ELOOP') return { state: 'taken' }
    throw error
  }
  try {
    if (O_NOFOLLOW === undefined) await confirmCreated(handle, path)
    return { state: 'unfinished', path, handle }
  } catch (error) {
    await handle.close()
    throw error
  }
}

async function finishFile({ path, handle }: UnfinishedFile, data: Uint8Array): Promise<OutputFile> {
  try {
    await handle.writeFile(data).finally(() => handle.close())
    return { state: 'complete', path }
  } catch (error) {
    // Under its real name, half a file would pass for the whole one.
    await rm(path, { force: true })
    throw error
  }
}

async function createOutputFile(directory: string, name: string, data: Uint8Array): Promise<string> {
  for (let index = 0; index < 10_000; index++) {
    let file = await startFile(resolve(directory, index === 0 ? name : markFilename(name, ` (${index})`)))
    if (file.state === 'unfinished') file = await finishFile(file, data)
    if (file.state === 'complete') return file.path
  }
  throw new Error(`could not choose an unused output name for ${escapeTerminalLine(name)}`)
}

/** Which files to keep. */
type Choice =
  | { save: 'these'; files: PrivateFile[] }
  | { save: 'all'; because?: string }
  | { save: 'none' }

async function askWhichFiles(files: readonly PrivateFile[]): Promise<Choice> {
  // Readline takes Ctrl-D and the end of its input as the end of its work: it
  // pauses the input, and the question would then wait forever.
  const left = new AbortController()
  const leave = () => left.abort()
  process.stdin.once('pause', leave)
  try {
    const { default: checkbox } = await import('@inquirer/checkbox')
    const chosen = await checkbox(
      {
        message: 'The note is already revealed. Which files should be saved?',
        choices: files.map((file) => ({
          value: file,
          name: `${file.name} - ${escapeTerminalLine(file.type)} - ${prettyBytes(file.size, { binary: true })}`,
          short: file.name,
          checked: true,
        })),
      },
      // Drawn on stderr so that stdout carries nothing but note text.
      { output: process.stderr, signal: left.signal }
    )
    return chosen.length === 0 ? { save: 'none' } : { save: 'these', files: chosen }
  } catch {
    // The read is already spent: keeping every file beats losing all of them.
    return { save: 'all', because: 'The question was not answered, so all files are saved.' }
  } finally {
    process.stdin.off('pause', leave)
  }
}

function chooseFiles(files: readonly PrivateFile[], all: boolean): Choice | Promise<Choice> {
  if (all) return { save: 'all' }
  // The question reads stdin and is drawn on stderr, so both must be terminals.
  if (process.stdin.isTTY && process.stderr.isTTY) return askWhichFiles(files)
  return { save: 'all', because: 'No terminal to ask which files to save, so all of them are saved, as with --all.' }
}

// The read is spent, so a file that `directory` cannot take is worth a second
// place. Returns its path and what to tell about it.
async function saveFile(file: PrivateFile, directory: string, secondDirectory: () => Promise<string>): Promise<{ path: string; report: string }> {
  const name = localFileName(file.name)
  const data = decodeBase64Url(file.data)
  try {
    const path = await createOutputFile(directory, name, data)
    const local = basename(path)
    return { path, report: local === file.name ? local : `${file.name} as ${local}` }
  } catch (error) {
    try {
      const path = await createOutputFile(await secondDirectory(), name, data)
      return { path, report: `${file.name} as ${path}, because it could not be saved here (${errorMessage(error)})` }
    } catch (secondError) {
      throw new Error(`${file.name} (${errorMessage(error)}; in the temporary directory: ${errorMessage(secondError)})`, { cause: error })
    }
  }
}

/** Saves the files of a revealed note, reports each on stderr, and returns their paths. Asks which ones unless `all` is set. */
export async function saveFiles(payload: PrivatePayload, all: boolean, directory = '.'): Promise<string[]> {
  validatePayload(payload)
  if (payload.files.length === 0) return []
  const choice = await chooseFiles(payload.files, all)
  if (choice.save === 'none') {
    console.error('No file was saved.')
    return []
  }
  if (choice.save === 'all' && choice.because) console.error(choice.because)
  const files = choice.save === 'these' ? choice.files : payload.files

  let created: Promise<string> | undefined
  const secondDirectory = () => (created ??= mkdtemp(join(tmpdir(), 'nyanbin-')))
  // Every file gets its own attempt: one that cannot be written does not stop the others.
  const results = await Promise.allSettled(files.map((file) => saveFile(file, directory, secondDirectory)))
  const saved = results.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : []))
  const failures = results.flatMap((result) => (result.status === 'rejected' ? [result.reason] : []))
  for (const { report } of saved) console.error(`Saved: ${escapeTerminalLine(report)}`)
  if (failures.length > 0) throw new AggregateError(failures, `could not save ${failures.map(errorMessage).join(', ')}`)
  return saved.map(({ path }) => path)
}

export async function writeNoteText(text: string, raw: boolean, output: Output = process.stdout): Promise<void> {
  try {
    await writeAll(output, raw ? text : `${escapeTerminal(text)}\n`)
  } catch (error) {
    // The reader has seen enough, as with `| head`.
    if ((error as NodeJS.ErrnoException).code === 'EPIPE') return
    // Nobody can reveal the text again, so it goes where it can still be read.
    console.error(escapeTerminal(text))
    throw new Error(`could not write the note text to standard output: ${errorMessage(error)}`, { cause: error })
  }
}

/** What opens a note, or why revealing it would only waste a read. */
type Key =
  | { kind: 'link secret'; secret: Uint8Array; password?: string }
  | { kind: 'password'; password: string; secret?: Uint8Array }
  | { kind: 'missing'; reason: string }

// Each kind keeps the other key if it was given: a v1.4.0 note needs both, and
// for any other note one too many does no harm.
function chooseKey({ passwordProtected }: NoteInfo, secret?: Uint8Array, password?: string): Key {
  if (passwordProtected) {
    if (password) return { kind: 'password', password, secret }
    return { kind: 'missing', reason: 'this note is password protected; pass its password with --password or --password-stdin' }
  }
  if (secret) return { kind: 'link secret', secret, password }
  return { kind: 'missing', reason: 'this link is incomplete: it is missing the secret after the #' }
}

export async function download(input: URL | string, options: DownloadOptions = {}): Promise<PrivatePayload> {
  const { api, id, secret } = await findNote(input, options.signal)
  // Info is passive: whatever makes the note impossible to open has to come out here, before the read is spent.
  const info = await api.info(id)
  const key = chooseKey(info, secret, options.password)
  if (key.kind === 'missing') throw new NyanbinError('INVALID_LINK', `${key.reason}. No read was used.`)
  const { envelope } = await api.reveal(id).catch((error: unknown) => {
    throw error instanceof NyanbinError && error.uncertain ? explained(error, 'The read may have been used.') : error
  })
  const payload = await decryptPayload(envelope, { id, lifecycle: info.lifecycle, secret: key.secret, password: key.password }).catch((error: unknown) => {
    throw explained(error, 'Revealing the note consumed a read.')
  })

  // Only note text goes to stdout; every status line goes to stderr.
  const writeText = async () => { if (payload.text !== '') await writeNoteText(payload.text, options.raw ?? false) }
  const save = async () => { await saveFiles(payload, options.all ?? false) }
  // In a terminal the text comes first, before the question about the files. Whatever else reads it
  // can keep it waiting, as a pager does, or end this process once it has read enough, as
  // Select-Object does in Windows PowerShell. By then the files have to be saved.
  const failures: unknown[] = []
  for (const step of process.stdout.isTTY ? [writeText, save] : [save, writeText]) await step().catch((error: unknown) => failures.push(error))
  if (failures.length > 1) throw new AggregateError(failures, failures.map(errorMessage).join('; '))
  if (failures.length === 1) throw failures[0]
  return payload
}
