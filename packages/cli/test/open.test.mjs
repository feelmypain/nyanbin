import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

import { buildNoteUrl, encodeBase64Url, encryptPayload, localFileName } from '../dist/index.js'

const bin = resolve('dist/cli.js')
const { version } = JSON.parse(await readFile(resolve('package.json'), 'utf8'))
const id = '0123456789abcdefghijklmnopqrstuv'
const lifecycle = { expiresAt: Date.now() + 3_600_000, maxReads: 3 }
const secret = new Uint8Array(32).fill(9)

function privateFile(name, contents) {
  const bytes = Buffer.from(contents)
  return { name, type: 'text/plain', size: bytes.length, data: encodeBase64Url(bytes) }
}
function note(text, files = []) { return { kind: 'text', format: 'plain', text, files } }
async function temporaryDirectory(t) {
  const directory = await mkdtemp(join(tmpdir(), 'nyanbin-open-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return directory
}
function lines(text) { return text.split(/\r?\n/) }

// Every stdio stream is a pipe, as when a script or CI job runs the CLI.
async function runNode(args, cwd = resolve('.')) {
  const child = spawn(process.execPath, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'] })
  const stdout = [], stderr = []
  child.stdout.on('data', (chunk) => stdout.push(chunk))
  child.stderr.on('data', (chunk) => stderr.push(chunk))
  child.stdin.end()
  const [code] = await once(child, 'close')
  return { code, stdout: Buffer.concat(stdout).toString(), stderr: Buffer.concat(stderr).toString() }
}
function runCli(args, cwd) { return runNode([bin, ...args], cwd) }

// One note behind passive info and consuming reveal; `reveals` counts spent reads.
async function noteServer(t, { envelope, passwordProtected = false, retryAfter }) {
  const state = { origin: '', reveals: 0 }
  const server = createServer(async (request, response) => {
    for await (const _chunk of request);
    response.setHeader('Content-Type', 'application/json')
    if (retryAfter !== undefined) {
      response.statusCode = 429
      response.setHeader('Retry-After', String(retryAfter))
      response.end(JSON.stringify({ code: 'rate_limited', message: 'Too many requests' }))
    } else if (request.url === `/api/notes/${id}` && request.method === 'GET') {
      response.end(JSON.stringify({ protocol: 1, lifecycle: { ...lifecycle, remainingReads: lifecycle.maxReads - state.reveals }, passwordProtected }))
    } else if (request.url === `/api/notes/${id}/reveal` && request.method === 'POST') {
      state.reveals++
      response.end(JSON.stringify({ protocol: 1, envelope }))
    } else {
      response.statusCode = 404
      response.end(JSON.stringify({ code: 'note_not_found', message: 'note not found' }))
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise((resolveClose) => server.close(resolveClose)))
  state.origin = `http://127.0.0.1:${server.address().port}`
  return state
}

test('open without --all saves every file when no terminal can answer the prompt', async (t) => {
  const envelope = await encryptPayload(note('meow', [privateFile('one.txt', 'first'), privateFile('what?.txt', 'second')]), { id, lifecycle, secret })
  const server = await noteServer(t, { envelope })
  const directory = await temporaryDirectory(t)
  const result = await runCli(['open', buildNoteUrl(server.origin, id, secret)], directory)
  assert.equal(result.code, 0, result.stderr)
  assert.equal(result.stdout, 'meow\n')
  assert.match(result.stderr, /as with --all/)
  // Windows cannot store "?": the file is saved under a mapped name there, and the line says so.
  const local = localFileName('what?.txt')
  assert.ok(lines(result.stderr).includes('Saved: one.txt'), result.stderr)
  assert.ok(lines(result.stderr).includes(local === 'what?.txt' ? 'Saved: what?.txt' : `Saved: what?.txt as ${local}`), result.stderr)
  assert.deepEqual((await readdir(directory)).sort(), ['one.txt', local].sort())
  assert.equal(await readFile(join(directory, 'one.txt'), 'utf8'), 'first')
  assert.equal(await readFile(join(directory, local), 'utf8'), 'second')
  assert.equal(server.reveals, 1)
})

test('open --raw --all writes only the note text to stdout', async (t) => {
  const text = `first line\nsecond line${String.fromCharCode(27)}[0m`
  const envelope = await encryptPayload(note(text, [privateFile('cat.txt', 'nya')]), { id, lifecycle, secret })
  const server = await noteServer(t, { envelope })
  const directory = await temporaryDirectory(t)
  const result = await runCli(['open', buildNoteUrl(server.origin, id, secret), '--raw', '--all'], directory)
  assert.equal(result.code, 0, result.stderr)
  assert.equal(result.stdout, text)
  assert.deepEqual(lines(result.stderr).filter(Boolean), ['Saved: cat.txt'])
})

test('a password note opened without its password is refused before a read is spent', async (t) => {
  const envelope = await encryptPayload(note('meow'), { id, lifecycle, password: 'neko' })
  const server = await noteServer(t, { envelope, passwordProtected: true })
  const directory = await temporaryDirectory(t)
  const bare = buildNoteUrl(server.origin, id)
  for (const link of [bare, buildNoteUrl(server.origin, id, secret)]) {
    const refused = await runCli(['open', link], directory)
    assert.equal(refused.code, 1)
    assert.match(refused.stderr, /password protected; pass its password with --password or --password-stdin\. No read was used\./)
  }
  assert.equal(server.reveals, 0)
  // A wrong password is only found out after the reveal, so the error says the read is gone.
  const wrong = await runCli(['open', bare, '--password', 'inu'], directory)
  assert.equal(wrong.code, 1)
  assert.match(wrong.stderr, /^envelope authentication failed; .*\. Revealing the note consumed a read\.$/m)
  assert.equal(wrong.stdout, '')
  assert.equal(server.reveals, 1)
  const right = await runCli(['open', bare, '--password', 'neko'], directory)
  assert.equal(right.code, 0, right.stderr)
  assert.equal(right.stdout, 'meow\n')
  assert.equal(server.reveals, 2)
})

test('a link-secret note still opens when a stray password is passed', async (t) => {
  const envelope = await encryptPayload(note('meow'), { id, lifecycle, secret })
  const server = await noteServer(t, { envelope })
  const result = await runCli(['open', buildNoteUrl(server.origin, id, secret), '--password', 'autofilled'], await temporaryDirectory(t))
  assert.equal(result.code, 0, result.stderr)
  assert.equal(result.stdout, 'meow\n')
})

test('a rate-limited request says how long to wait', async (t) => {
  const server = await noteServer(t, { retryAfter: 17 })
  const result = await runCli(['open', buildNoteUrl(server.origin, id, secret)], await temporaryDirectory(t))
  assert.equal(result.code, 1)
  assert.match(result.stderr, /^Too many requests \(try again in 17 seconds\)$/m)
  assert.equal(server.reveals, 0)
})

// Node.js 22.0 to 22.11 cannot require() an ES module; this flag restores that.
const withoutRequireEsm = (await runNode(['--no-experimental-require-module', '-e', ''])).code === 0
  ? [[], ['--no-experimental-require-module']]
  : [[]]

test('every command loads without require(esm), as on Node.js 22.0 to 22.11', async (t) => {
  if (withoutRequireEsm.length === 1) return t.skip('this Node.js has no --no-experimental-require-module')
  for (const args of [['--version'], ['open', '--help']]) {
    const result = await runNode(['--no-experimental-require-module', bin, ...args])
    assert.equal(result.code, 0, result.stderr)
    if (args[0] === '--version') assert.equal(result.stdout.trim(), version)
  }
})

// Drives the checkbox prompt through a stand-in terminal. The keys, or the name
// of a signal, come as JSON; without any, the terminal goes away instead.
const promptDriver = `
import { PassThrough } from 'node:stream'
const [index, directory, keys] = process.argv.slice(1)
const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode() { return this } })
Object.defineProperty(process, 'stdin', { configurable: true, value: input })
Object.defineProperty(process.stderr, 'isTTY', { configurable: true, value: true })
const report = process.stdout.write.bind(process.stdout)
let stdout = ''
process.stdout.write = (chunk) => { stdout += chunk; return true }
let asked = false
const writeError = process.stderr.write.bind(process.stderr)
process.stderr.write = (chunk, ...rest) => {
  if (!asked && String(chunk).includes('Which files should be saved?')) {
    asked = true
    setImmediate(() => !keys ? input.end() : keys.includes('SIG') ? process.emit(JSON.parse(keys)) : input.write(JSON.parse(keys)))
  }
  return writeError(chunk, ...rest)
}
const { encodeBase64Url, saveFiles } = await import(index)
const file = (name, text) => ({ name, type: 'text/plain', size: text.length, data: encodeBase64Url(Buffer.from(text)) })
const timer = setTimeout(() => { report(JSON.stringify({ error: 'the prompt never finished' })); process.exit(1) }, 15000)
saveFiles({ kind: 'text', format: 'plain', text: '', files: [file('one.txt', '1'), file('two.txt', '2')] }, false, directory).then(
  (saved) => { clearTimeout(timer); report(JSON.stringify({ saved, asked, stdout })) },
  (error) => { clearTimeout(timer); report(JSON.stringify({ error: String((error && error.stack) || error) })) },
)
`

function runPrompt(directory, keys, flags = []) {
  return runNode([...flags, '--input-type=module', '-e', promptDriver, pathToFileURL(resolve('dist/index.js')).href, directory, ...(keys ? [JSON.stringify(keys)] : [])])
}

test('the file prompt draws only on stderr', async (t) => {
  for (const flags of withoutRequireEsm) {
    const directory = await temporaryDirectory(t)
    // Untick the first file, then confirm.
    const result = await runPrompt(directory, ' \r', flags)
    assert.equal(result.code, 0, result.stderr)
    const outcome = JSON.parse(result.stdout)
    assert.equal(outcome.error, undefined, outcome.error)
    assert.equal(outcome.asked, true)
    assert.equal(outcome.stdout, '')
    assert.deepEqual(outcome.saved.map((path) => basename(path)), ['two.txt'])
    assert.deepEqual(await readdir(directory), ['two.txt'])
  }
})

test('leaving the file prompt saves every file, and choosing none is no failure', async (t) => {
  const left = /The question was not answered, so all files are saved\./
  for (const [keys, saved, told] of [
    ['\u0003', ['one.txt', 'two.txt'], left],
    ['\u0004', ['one.txt', 'two.txt'], left],
    ['', ['one.txt', 'two.txt'], left],
    ['SIGHUP', ['one.txt', 'two.txt'], left],
    ['SIGINT', ['one.txt', 'two.txt'], left],
    ['SIGTERM', ['one.txt', 'two.txt'], left],
    ['a\r', [], /No file was saved\./],
  ]) {
    const directory = await temporaryDirectory(t)
    const result = await runPrompt(directory, keys)
    assert.equal(result.code, 0, result.stderr)
    const outcome = JSON.parse(result.stdout)
    assert.equal(outcome.error, undefined, outcome.error)
    assert.equal(outcome.asked, true)
    assert.deepEqual(outcome.saved.map((path) => basename(path)), saved)
    assert.deepEqual(await readdir(directory), saved)
    assert.match(result.stderr, told)
    assert.match(result.stderr, /The note is already revealed\./)
  }
})
