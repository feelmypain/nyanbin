#!/usr/bin/env node

import { readFileSync } from 'node:fs'

import { Argument, Option, program } from '@commander-js/extra-typings'
import prettyBytes from 'pretty-bytes'

import { deleteNoteByLink } from './actions/delete.js'
import { download } from './actions/download.js'
import { upload } from './actions/upload.js'
import { createAPI } from './shared/api.js'
import { UnconfirmedNoteError, type SealStage, type SealedNote } from './shared/note.js'
import { TEXT_FORMATS, escapeTerminalLine, type Lifecycle, type TextFormat } from './shared/protocol.js'
import { parseDuration, parseFile, parseMaxReads } from './utils/parsers.js'
import { getStdin, getStdinText } from './utils/stdin.js'
import { errorMessage, resolveLifecycle, writeAll } from './utils/utils.js'

const defaultServer = process.env['NYANBIN_SERVER'] || 'https://nyan.ist'
const server = new Option('-s, --server <url>', 'Nyanbin server URL').default(defaultServer)
const expires = new Option('-e, --expires <duration>', 'lifetime in seconds or with s/m/h/d suffix').argParser(parseDuration)
const maxReads = new Option('-r, --max-reads <number>', 'maximum successful reveals; 0 or unlimited for no limit').argParser(parseMaxReads)
// A password note is keyed by its password alone and gets a bare link with no secret.
const createPassword = new Option('-p, --password <string>', 'encrypt with this password instead of a link secret; the link it prints is bare').conflicts('passwordStdin')
const createPasswordStdin = new Option('--password-stdin', 'read that password from standard input').conflicts('password')
const openPassword = new Option('-p, --password <string>', 'password of a password-protected note (or of a v1.4.0 link that needs one)').conflicts('passwordStdin')
const openPasswordStdin = new Option('--password-stdin', 'read that password from standard input').conflicts('password')
const format = new Option('-f, --format <format>', 'text format').choices(TEXT_FORMATS).default('plain' as const)
const attachments = new Option('--file <path>', 'attach a file (repeatable)').argParser(parseFile).default([] as string[])
const raw = new Option('--raw', 'write decrypted note text verbatim (unsafe on untrusted terminals)').default(false)
const all = new Option('-a, --all', 'save every file without asking (always the case without a terminal)').default(false)
const deleteToken = new Option('-t, --delete-token <token>', 'creator delete token').makeOptionMandatory()
const link = new Argument('<url>', 'Nyanbin note link or short link')
/** Ctrl-C, and what `kill` and `timeout` send. */
const STOP_SIGNALS = ['SIGINT', 'SIGTERM'] as const

if (Number(process.versions.node.split('.')[0]) < 22) {
  console.error('Nyanbin requires Node.js 22 or newer')
  process.exit(1)
}

async function readPassword(options: { password?: string; passwordStdin?: true }): Promise<string | undefined> {
  const password = options.passwordStdin ? await getStdin() : options.password
  if (password === '') throw new Error('password must not be empty')
  return password
}

// The link exists nowhere else, so it goes to stderr where stdout is full or closed.
async function printNote({ url, deleteToken }: SealedNote): Promise<void> {
  const lines = `Note: ${url}\nDelete token: ${deleteToken}`
  try {
    await writeAll(process.stdout, `${lines}\n`)
  } catch (error) {
    console.error(`Could not write to standard output (${errorMessage(error)}):\n${lines}`)
    process.exitCode = 1
  }
}

function describeLifecycle({ expiresAt, maxReads }: Lifecycle): string {
  const expiry = new Date(expiresAt).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'long' })
  const reads = maxReads === undefined ? 'any number of times' : maxReads === 1 ? 'once' : `${maxReads} times`
  return `The note expires on ${expiry} and can be revealed ${reads}.`
}

type CreateOptions = {
  server: string
  expires?: number
  maxReads?: number
  password?: string
  passwordStdin?: true
  format?: TextFormat
}

async function createNote(text: string, files: string[], options: CreateOptions): Promise<void> {
  // Once the note is on its way, Ctrl-C ends only the request: the server may have stored it, and its link is known only here.
  const interrupt = new AbortController()
  const stop = () => interrupt.abort()
  const onStage = (stage: SealStage) => { if (stage === 'uploading') for (const signal of STOP_SIGNALS) process.once(signal, stop) }

  const api = createAPI({ server: options.server, signal: interrupt.signal })
  const password = await readPassword(options)
  if (password && /[\r\n]/.test(password)) {
    console.error("Warning: this password has a line break inside. The web app's password field cannot enter one, so only the CLI can open the note.")
  }
  const status = await api.status()
  const lifecycle = resolveLifecycle({ expiresIn: options.expires, maxReads: options.maxReads }, status)
  try {
    const note = await upload(text, { ...lifecycle, password, format: options.format, files, maxEnvelopeBytes: status.limits.maxEnvelopeBytes, onStage }, api)
    await printNote(note)
    // Only for people: Windows PowerShell can end a script at the first line on a redirected standard error.
    if (process.stderr.isTTY) console.error(describeLifecycle(note.lifecycle))
  } catch (error) {
    if (error instanceof UnconfirmedNoteError) await printNote(error.note)
    throw error
  } finally {
    for (const signal of STOP_SIGNALS) process.off(signal, stop)
  }
}

/**
 * An argument in the wrong place can be the text of a note, even a private key, or a link with its
 * secret, and errors end up in logs. So an error repeats one only if it looks like what it was taken
 * for. An unknown name with a suggestion behind it does: it resembles an option or a command.
 */
function discreet(message: string): string {
  if (/^error: unknown command '[^]*'\n$/.test(message)) {
    return "error: unknown command\nThe command comes first: nyanbin create text 'text', or nyanbin open 'link'\n"
  }
  // Commander takes `-pin 1234` for the option -p and its value, but it can be the text of a note as well.
  const dashed = process.argv.slice(2).some((argument) => /^-[a-z][^]/i.test(argument))
  const brief = message.replace(/^(error: (unknown option|option '[^']*' argument)) '([^]*)'(?=\n$| is invalid\.)/, (whole, before: string, kind: string, typed: string) => {
    const ordinary = kind === 'unknown option' ? /^(?:-[a-z]|--[a-z-]+)$/i : /^\S{1,20}$/
    return !dashed && ordinary.test(typed) ? whole : before
  })
  if (!dashed && brief === message) return message
  return `${brief}A note text that starts with a dash needs -- before it: nyanbin create text -- '-text'\n`
}

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }

// Commands made with command() take these two over, so they have to come before them.
program.allowExcessArguments(false).configureOutput({ outputError: (message, write) => write(discreet(message)) })
program.name('nyanbin').description('Create and open end-to-end encrypted Nyanbin notes').version(version)

program
  .command('info')
  .description('show server limits and defaults')
  .addOption(server)
  .action(async (options) => {
    const api = createAPI({ server: options.server })
    const response = await api.status()
    console.table({
      protocol: response.protocol,
      version: response.version,
      max_envelope: prettyBytes(response.limits.maxEnvelopeBytes),
      max_expiry_seconds: response.limits.maxExpiresIn,
      max_reads: response.limits.maxReads,
      default_expiry_seconds: response.defaults.expiresIn,
      default_reads: response.defaults.maxReads ?? 'unlimited',
    })
  })

const create = program.command('create').alias('send').description('create an encrypted note')

create
  .command('text')
  .description('create a text note, optionally with files')
  .addArgument(new Argument('<text>', 'note text, or - to read it from standard input'))
  .addOption(server)
  .addOption(expires)
  .addOption(maxReads)
  .addOption(createPassword)
  .addOption(createPasswordStdin)
  .addOption(format)
  .addOption(attachments)
  .action(async (text, options) => {
    if (text === '-' && options.passwordStdin) throw new Error('the note text and the password cannot both come from standard input')
    await createNote(text === '-' ? await getStdinText() : text, options.file, options)
  })

create
  .command('file')
  .description('create a note containing one or more files')
  .addArgument(new Argument('<file...>', 'files to encrypt').argParser(parseFile))
  .addOption(server)
  .addOption(expires)
  .addOption(maxReads)
  .addOption(createPassword)
  .addOption(createPasswordStdin)
  .action((files, options) => createNote('', files, options))

program
  .command('open')
  .description('reveal and decrypt a note')
  .addArgument(link)
  .addOption(openPassword)
  .addOption(openPasswordStdin)
  .addOption(all)
  .addOption(raw)
  .action(async (url, options) => {
    const password = await readPassword(options)
    // The first Ctrl-C ends only the request: an interrupted reveal may have used the read, and what it brought exists nowhere else.
    const interrupt = new AbortController()
    process.once('SIGINT', () => interrupt.abort())
    await download(url, { all: options.all, raw: options.raw, password, signal: interrupt.signal })
  })

program
  .command('delete')
  .description('delete a note using its creator token')
  .addArgument(link)
  .addOption(deleteToken)
  .action(async (url, options) => {
    await deleteNoteByLink(url, options.deleteToken)
    console.log('Note deleted.')
  })

program.parseAsync().catch((error: unknown) => {
  // exitCode, not exit(): note text already written to a pipe must still be
  // flushed when, say, one of its files could not be saved.
  console.error(escapeTerminalLine(errorMessage(error)))
  process.exitCode = 1
})
