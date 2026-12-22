import { constants, fstatSync } from 'node:fs'
import { lstat, mkdtemp, open, rm, type FileHandle } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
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

type Report = (line: string) => void

/** What ends a command from outside: a closed terminal, Ctrl-C, and `kill` or `timeout`. */
const END_SIGNALS = ['SIGHUP', 'SIGINT', 'SIGTERM'] as const

/** Which files to keep. Whoever leaves the question keeps all of them, because the read is already spent. */
async function askWhichFiles(files: readonly PrivateFile[], report: Report): Promise<readonly PrivateFile[]> {
  const left = new AbortController()
  const leave = () => left.abort()
  // Readline takes Ctrl-D and the end of its input as the end of its work: it
  // pauses the input, and the question would then wait forever.
  process.stdin.once('pause', leave)
  // Not once(): the question brings a listener of its own, which ends the process if it is the only one left.
  for (const signal of END_SIGNALS) process.on(signal, leave)
  try {
    const { default: checkbox } = await import('@inquirer/checkbox')
    return await checkbox(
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
  } catch {
    report('The question was not answered, so all files are saved.')
    return files
  } finally {
    process.stdin.off('pause', leave)
    for (const signal of END_SIGNALS) process.off(signal, leave)
  }
}

async function chooseFiles(files: readonly PrivateFile[], mayAsk: boolean, report: Report): Promise<readonly PrivateFile[]> {
  // The question reads stdin and is drawn on stderr, so both must be terminals.
  if (mayAsk && process.stdin.isTTY && process.stderr.isTTY) return askWhichFiles(files, report)
  report('Nobody was asked which files to save, so all of them are saved, as with --all.')
  return files
}

async function saveFile(file: PrivateFile, directory: string, secondDirectory: () => Promise<string>): Promise<{ name: string; path: string }> {
  const name = localFileName(file.name)
  const data = decodeBase64Url(file.data)
  try {
    return { name: file.name, path: await createOutputFile(directory, name, data) }
  } catch (error) {
    // The read is spent, so the file is worth a second place. That is still not where it was wanted.
    const outcome = await secondDirectory().then((second) => createOutputFile(second, name, data)).then(
      (path) => `it is now ${path}`,
      (secondError: unknown) => `in the temporary directory: ${errorMessage(secondError)}`
    )
    throw new Error(`${file.name} (${errorMessage(error)}; ${outcome})`, { cause: error })
  }
}

/**
 * Saves the files of a revealed note in `directory`, reports each, and returns their paths. Asks
 * which ones unless `all` is set. If a file cannot be saved there, the error says where it is.
 */
export async function saveFiles(
  payload: PrivatePayload,
  all: boolean,
  directory = '.',
  { mayAsk = true, report = console.error }: { mayAsk?: boolean; report?: Report } = {}
): Promise<string[]> {
  validatePayload(payload)
  if (payload.files.length === 0) return []
  const files = all ? payload.files : await chooseFiles(payload.files, mayAsk, report)
  if (files.length === 0) report('No file was saved.')

  let created: Promise<string> | undefined
  const secondDirectory = () => (created ??= mkdtemp(join(tmpdir(), 'nyanbin-')))
  // Every file gets its own attempt: one that cannot be written does not stop the others.
  const results = await Promise.allSettled(files.map((file) => saveFile(file, directory, secondDirectory)))
  const saved = results.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : []))
  const failures = results.flatMap((result) => (result.status === 'rejected' ? [result.reason] : []))
  for (const { name, path } of saved) {
    const local = basename(path)
    report(`Saved: ${escapeTerminalLine(local === name ? name : `${name} as ${local}`)}`)
  }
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

/**
 * Windows PowerShell can end a script at the first line on a redirected standard error, and then
 * drops what it has not read yet of the text. So the text gets this head start before one.
 */
const HEAD_START_MS = process.platform === 'win32' ? 250 : 0

/** Whether standard output keeps what is written there, whatever becomes of this process. A pipe does not: nobody has to read it to its end. */
function isLasting(): boolean {
  try {
    return process.stdout.isTTY || fstatSync(process.stdout.fd).isFile()
  } catch {
    return false
  }
}

/** Hands over a revealed note. It exists nowhere else, so each part has to be safe before anything can end this process. */
async function deliver(payload: PrivatePayload, all: boolean, raw: boolean): Promise<void> {
  const failures: unknown[] = []
  const attempt = (work: Promise<unknown>) => work.catch((error: unknown) => failures.push(error))
  // Only note text goes to stdout; every status line goes to stderr.
  const writeText = async () => { if (payload.text !== '') await writeNoteText(payload.text, raw) }
  if (isLasting()) {
    await attempt(writeText())
    await attempt(saveFiles(payload, all))
  } else {
    // Whatever reads the text can keep it waiting, as a pager does, or end this process once it has read
    // enough, as Select-Object does in Windows PowerShell. So the files come first, and without a question.
    const reports: string[] = []
    const report = process.stderr.isTTY ? console.error : (line: string) => reports.push(line)
    await attempt(saveFiles(payload, all, '.', { mayAsk: false, report }))
    await attempt(writeText())
    if (!process.stderr.isTTY && reports.length + failures.length > 0) await sleep(HEAD_START_MS)
    for (const line of reports) console.error(line)
  }
  if (failures.length > 1) throw new AggregateError(failures, failures.map(errorMessage).join('; '))
  if (failures.length === 1) throw failures[0]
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
  await deliver(payload, options.all ?? false, options.raw ?? false)
  return payload
}
