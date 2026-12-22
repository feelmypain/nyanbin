import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

import { buildNoteUrl, encodeBase64Url, encryptPayload } from '../dist/index.js'

export const id = '0123456789abcdefghijklmnopqrstuv'
export const secret = new Uint8Array(32).fill(9)
export const deleteToken = encodeBase64Url(new Uint8Array(32).fill(7))
export const lifecycle = { expiresAt: Date.now() + 3_600_000, maxReads: 2 }
export const info = { protocol: 1, lifecycle: { ...lifecycle, remainingReads: 2 }, passwordProtected: false }
export const status = {
  protocol: 1,
  version: '1.0.0',
  limits: { maxEnvelopeBytes: 10_000_000, maxExpiresIn: 86_400, maxReads: 100 },
  defaults: { expiresIn: 3600, maxReads: 1 },
  capabilities: { files: true, passwords: true, formats: ['plain', 'source', 'markdown'] },
  branding: { name: '', description: '', logoUrl: '', imprintUrl: '', abuseContact: '' },
}
export const INFO = `GET /api/notes/${id}`
export const REVEAL = `POST /api/notes/${id}/reveal`

export const note = (text, files = []) => ({ kind: 'text', format: 'plain', text, files })
export function file(name, contents = 'nya', type = 'text/plain') {
  const bytes = Buffer.from(contents)
  return { name, type, size: bytes.length, data: encodeBase64Url(bytes) }
}
export const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } })

export async function temporaryDirectory(t) {
  const directory = await mkdtemp(join(tmpdir(), 'nyanbin-test-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return directory
}

/** Makes `directory` the system's temporary directory until the test ends. */
export function moveTemporary(t, directory) {
  for (const name of ['TEMP', 'TMPDIR']) {
    const before = process.env[name]
    process.env[name] = directory
    t.after(() => { if (before === undefined) delete process.env[name]; else process.env[name] = before })
  }
}

/** Cuts the connection in place of an answer. */
export const lost = (response) => response.destroy()

/**
 * A stand-in server. `routes` maps `METHOD /path` to a JSON answer or to a function that answers
 * by itself; anything else is a 404. `seen` lists the requests that arrived, with their bodies.
 */
export async function startServer(t, routes) {
  const seen = []
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const route = `${request.method} ${request.url}`
    seen.push({ route, body: chunks.length === 0 ? undefined : JSON.parse(Buffer.concat(chunks).toString()) })
    const answer = routes[route]
    if (typeof answer === 'function') return answer(response)
    response.writeHead(answer === undefined ? 404 : 200, { 'Content-Type': 'application/json' })
    response.end(JSON.stringify(answer ?? { code: 'note_not_found', message: 'Note not found' }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise((resolveClose) => server.close(resolveClose)))
  return { origin: `http://127.0.0.1:${server.address().port}`, seen, body: (route) => seen.find((request) => request.route === route)?.body }
}

/** A server with one note, sealed by its link or by `password`. `routes` replaces single answers. */
export async function noteServer(t, payload, { password, ...routes } = {}) {
  const envelope = await encryptPayload(payload, { id, lifecycle, ...(password ? { password } : { secret }) })
  const server = await startServer(t, { [INFO]: { ...info, passwordProtected: Boolean(password) }, [REVEAL]: { protocol: 1, envelope }, ...routes })
  const reveals = () => server.seen.filter(({ route }) => route === REVEAL).length
  return { ...server, reveals, link: buildNoteUrl(server.origin, id, password ? undefined : secret) }
}

const preload = (code) => ['--import', `data:text/javascript,${encodeURIComponent(code)}`]

// Ctrl-C is `SIGINT`, `kill` is `SIGTERM`, and a terminal that is closed sends `SIGHUP`. On Windows no
// program can do that to another one, so there the CLI raises them itself, with the same effect.
const windows = process.platform === 'win32'
const raise = windows ? '((signal) => process.emit(signal, signal) || process.kill(process.pid))' : '((signal) => process.kill(process.pid, signal))'

/** How a command ends that was interrupted with Ctrl-C: as Ctrl-C ends a program, or a loop in a shell would go on. */
export const INTERRUPTED = windows ? 0xc000013a : 'SIGINT'

/** Options for runCli that `sendSignal` needs. */
export const withSignals = windows ? { stdio: ['pipe', 'pipe', 'pipe', 'ipc'], nodeArgs: preload(`process.on('message', ${raise}); process.channel.unref()`) } : {}

/**
 * Sends the CLI a signal twice, as a closed terminal does, or somebody without patience. The second
 * one can come when all is done already, and then the command may end of it.
 */
export async function sendSignal(child, signal) {
  for (let times = 0; times < 2; times += 1) {
    if (windows) child.send(signal, () => {})
    else child.kill(signal)
    await sleep(1)
  }
}

// Lets the CLI run `code` before it writes an attachment.
const beforeSaving = (code) => preload(`
  import { open } from 'node:fs/promises'
  import { setTimeout as sleep } from 'node:timers/promises'
  const probe = await open(process.execPath)
  await probe.close()
  const { writeFile } = Object.getPrototypeOf(probe)
  Object.getPrototypeOf(probe).writeFile = async function (data) {
    ${code}
    return writeFile.call(this, data)
  }
`)

/** Lets the CLI take its time over writing an attachment. */
export const slowDisk = beforeSaving('await sleep(500)')

/** Raises these signals one after the other while the CLI writes an attachment. */
export const signalWhileSaving = (...signals) => beforeSaving(`for (const signal of ${JSON.stringify(signals)}) { ${raise}(signal); await sleep(20) }`)

/** Lets the same happen while the CLI loads this package. */
export const signalWhileLoading = (name, signal) => preload(`
  import { registerHooks } from 'node:module'
  registerHooks({
    load(url, context, nextLoad) {
      if (url.includes('${name}')) process.emit('${signal}', '${signal}')
      return nextLoad(url, context)
    },
  })
`)

/** Makes these streams look like terminals to the CLI, although they are not. */
export const terminal = (...streams) => preload(streams.map((name) => `process.${name}.isTTY = true`).join(';'))

/** Lets reading from the terminal fail at the question, as it does once a shell took it back. */
export const failingTerminal = preload(`
  const { write } = process.stderr
  process.stderr.write = function (text, ...rest) {
    if (String(text).includes('Which files')) setImmediate(() => process.stdin.destroy(new Error('read EIO')))
    return write.call(this, text, ...rest)
  }
`)

/** Lets the CLI note in a file `order` what it writes, in that order, and whether `cat.txt` exists by then. */
export const recording = preload(`
  import fs from 'node:fs'
  const record = (name, text) => fs.appendFileSync('order', JSON.stringify([name, String(text), fs.existsSync('cat.txt')]) + '\\n')
  for (const name of ['stdout', 'stderr']) {
    const { write } = process[name]
    process[name].write = function (text, ...rest) {
      record(name, text)
      return write.call(this, text, ...rest)
    }
  }
  // To a file, the text goes past its stream.
  const { writeSync } = fs
  fs.writeSync = (fd, data, ...rest) => {
    if (fd === 1) record('stdout', data)
    return writeSync(fd, data, ...rest)
  }
`)

/**
 * Runs a program to its end. Its streams are pipes, as in a script, unless `stdio` says otherwise.
 * `input` is text or bytes, or null to leave standard input open. `code` is its exit status, or the signal that ended it.
 */
export async function run(program, args, { cwd, input = '', stdio = ['pipe', 'pipe', 'pipe'], onStart } = {}) {
  const child = spawn(program, args, { cwd, stdio })
  const output = { stdout: [], stderr: [] }
  for (const name of ['stdout', 'stderr']) child[name]?.on('data', (chunk) => output[name].push(chunk))
  if (input !== null) child.stdin.end(input)
  onStart?.(child)
  const [code, signal] = await once(child, 'close')
  return { code: code ?? signal, stdout: Buffer.concat(output.stdout).toString(), stderr: Buffer.concat(output.stderr).toString() }
}

export const runNode = (args, options) => run(process.execPath, args, options)
export const runCli = (args, { nodeArgs = [], ...options } = {}) => runNode([...nodeArgs, resolve('dist/cli.js'), ...args], options)
