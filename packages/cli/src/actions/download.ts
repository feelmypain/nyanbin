import { constants } from 'node:fs'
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
import { deferSignals, placeAtTerminal } from '../utils/signals.js'
import { O_NOFOLLOW, errorMessage, explained, findNote, isFile, writeAll, type Output } from '../utils/utils.js'

export type DownloadOptions = {
  all?: boolean
  password?: string
  raw?: boolean
  /** Ends the request under way. */
  signal?: AbortSignal
  /** Called before the read is spent. From then on, the note exists only here. */
  onReveal?: () => void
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

/** Creates the file at `path`, unless something is there already. */
async function createFile(path: string): Promise<FileHandle | undefined> {
  // Windows has no O_NOFOLLOW, and there an exclusive create still follows a
  // link whose target is missing, even a junction, which needs no privilege.
  // So any existing entry counts.
  if (O_NOFOLLOW === undefined && (await pathExists(path))) return undefined
  let handle: FileHandle
  try {
    handle = await open(path, OUTPUT_FLAGS, 0o600)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST' || (error as NodeJS.ErrnoException).code === 'ELOOP') return undefined
    throw error
  }
  try {
    if (O_NOFOLLOW === undefined) await confirmCreated(handle, path)
    return handle
  } catch (error) {
    await handle.close()
    throw error
  }
}

async function createOutputFile(directory: string, name: string, data: Uint8Array): Promise<string> {
  for (let index = 0; index < 10_000; index++) {
    const path = resolve(directory, index === 0 ? name : markFilename(name, ` (${index})`))
    const handle = await createFile(path)
    if (!handle) continue
    try {
      await handle.writeFile(data).finally(() => handle.close())
      return path
    } catch (error) {
      // Under its real name, half a file would pass for the whole one.
      await rm(path, { force: true })
      throw error
    }
  }
  throw new Error(`could not choose an unused output name for ${escapeTerminalLine(name)}`)
}

type Report = (line: string) => void

/** The question hides the cursor. */
const SHOW_CURSOR = '\u001b[?25h'

/** Does what Ctrl-Z does where it is no mere key, and returns when everybody at the terminal goes on. */
function suspend(): void {
  if (process.platform === 'win32' || placeAtTerminal() !== 'front') return
  process.stdin.setRawMode(false)
  process.stderr.write(SHOW_CURSOR)
  process.kill(0, 'SIGTSTP')
  process.stdin.setRawMode(true)
}

/** Which files to keep. Whoever leaves the question keeps all of them, because the read is already spent. */
async function askWhichFiles(files: readonly PrivateFile[], report: Report, left: AbortController, onCtrlC: () => void): Promise<readonly PrivateFile[]> {
  const { stdin } = process
  const leave = () => left.abort()
  // Readline takes Ctrl-D and the end of its input as the end of its work: it
  // pauses the input, and the question would then wait forever.
  stdin.once('pause', leave)
  const emit = stdin.emit as (event: string, ...rest: unknown[]) => boolean
  stdin.emit = ((event: string, ...rest: [unknown, { ctrl?: boolean; name?: string }?]) => {
    const pressed = event === 'keypress' && rest[1]?.ctrl ? rest[1].name : undefined
    if (pressed === 'c') onCtrlC()
    // Readline would stop this process alone, and a script that waits for it would keep the terminal.
    if (pressed === 'z') suspend()
    // Readline would let the process end of an error, such as from a terminal that was closed or that went
    // back to its shell. While the question is being set up, it could not be left, hence not at once.
    else if (event === 'error') process.nextTick(leave)
    else return emit.call(stdin, event, ...rest)
    return true
  }) as typeof stdin.emit
  try {
    const { default: checkbox } = await import('@inquirer/checkbox')
    // Called with a signal that has come already, the question would never let go of the terminal.
    left.signal.throwIfAborted()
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
    stdin.off('pause', leave)
    stdin.emit = emit as typeof stdin.emit
  }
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

async function storeFiles(files: readonly PrivateFile[], directory: string, report: Report): Promise<string[]> {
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
  const { files } = payload
  if (files.length === 0) return []
  if (all) return storeFiles(files, directory, report)
  // The question reads stdin and is drawn on stderr, so both must be terminals. In the background it would stop this process.
  if (mayAsk && process.stdin.isTTY && process.stdin.readable && process.stderr.isTTY && placeAtTerminal() !== 'behind') {
    return deferSignals(async (left, pressed) => storeFiles(await askWhichFiles(files, report, left, pressed), directory, report))
  }
  report('Nobody was asked which files to save, so all of them are saved, as with --all.')
  return storeFiles(files, directory, report)
}

/**
 * How many bytes a pipe takes at once. A text that fits in goes out in one piece, because some programs
 * read only once. Windows has pipes that take 4 kB, and there the end of a reader leaves it open whether
 * it saw any of a longer text, which then goes to standard error. A script can live with that, but not
 * somebody at a terminal who has just left `more`.
 */
const pipeSize = (): number => (process.platform === 'win32' && process.stderr.isTTY ? 4_096 : 65_536)

export async function writeNoteText(text: string, raw: boolean, output: Output = process.stdout): Promise<void> {
  const shown = raw ? text : `${escapeTerminal(text)}\n`
  // Of a longer text, a little goes ahead, to tell a reader that has seen enough, as with `| head`, from
  // one that was gone already. It ends between two characters.
  const ahead = Buffer.byteLength(shown) <= pipeSize() ? shown : shown.slice(0, 1_024).replace(/[\ud800-\udbff]$/, '')
  let taken = false
  try {
    await writeAll(output, ahead)
    taken = true
    // Never nothing: many a program on Windows takes an empty write for the end.
    if (ahead !== shown) await writeAll(output, shown.slice(ahead.length))
  } catch (error) {
    if (taken && (error as NodeJS.ErrnoException).code === 'EPIPE') return
    // Nobody can reveal the text again, so it goes where it can still be read.
    console.error(escapeTerminal(text))
    throw new Error(`could not write the note text to standard output: ${errorMessage(error)}`, { cause: error })
  }
}

/** What is missing to open a note, so that revealing it would only waste a read. */
function missingKey({ passwordProtected }: NoteInfo, secret?: Uint8Array, password?: string): string | undefined {
  if (passwordProtected && !password) return 'this note is password protected; pass its password with --password or --password-stdin'
  if (!passwordProtected && !secret) return 'this link is incomplete: it is missing the secret after the #'
  return undefined
}

/**
 * Windows PowerShell can end a script at the first line on a redirected standard error, and then
 * drops what it has not read yet of the text. So the text gets this head start before one.
 */
const HEAD_START_MS = process.platform === 'win32' ? 250 : 0

/** Whether standard output keeps what is written there, whatever becomes of this process. A pipe does not: nobody has to read it to its end. */
const isLasting = (): boolean => process.stdout.isTTY || isFile(process.stdout)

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
  const missing = missingKey(info, secret, options.password)
  if (missing) throw new NyanbinError('INVALID_LINK', `${missing}. No read was used.`)
  options.onReveal?.()
  const { envelope } = await api.reveal(id).catch((error: unknown) => {
    throw error instanceof NyanbinError && error.uncertain ? explained(error, 'The read may have been used.') : error
  })
  // A v1.4.0 note needs both keys, and for any other note one too many does no harm.
  const payload = await decryptPayload(envelope, { id, lifecycle: info.lifecycle, secret, password: options.password }).catch((error: unknown) => {
    throw explained(error, 'Revealing the note consumed a read.')
  })
  await deliver(payload, options.all ?? false, options.raw ?? false)
  return payload
}
