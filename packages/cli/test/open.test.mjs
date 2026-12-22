import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

import { buildNoteUrl, deleteNoteByLink, download, localFileName } from '../dist/index.js'
import { INFO, INTERRUPTED, REVEAL, deleteToken, file, id, info, moveTemporary, note, noteServer, runCli, runNode, secret, temporaryDirectory } from './helpers.mjs'

const { version } = JSON.parse(await readFile(resolve('package.json'), 'utf8'))
const lines = (text) => text.split(/\r?\n/)

test('open without --all saves every file when no terminal can answer the prompt', async (t) => {
  const server = await noteServer(t, note('meow\u001b[2J', [file('one.txt', 'first'), file('what?.txt', 'second')]))
  const directory = await temporaryDirectory(t)
  const result = await runCli(['open', server.link], { cwd: directory })
  assert.equal(result.code, 0, result.stderr)
  assert.equal(result.stdout, 'meow\\u{001b}[2J\n')
  assert.match(result.stderr, /as with --all/)
  // Windows cannot store "?": the file is saved under a mapped name there, and the line says so.
  const local = localFileName('what?.txt')
  assert.ok(lines(result.stderr).includes('Saved: one.txt'), result.stderr)
  assert.ok(lines(result.stderr).includes(local === 'what?.txt' ? 'Saved: what?.txt' : `Saved: what?.txt as ${local}`), result.stderr)
  assert.deepEqual((await readdir(directory)).sort(), ['one.txt', local].sort())
  assert.equal(await readFile(join(directory, 'one.txt'), 'utf8'), 'first')
  assert.equal(await readFile(join(directory, local), 'utf8'), 'second')
  assert.equal(server.reveals(), 1)
})

test('open --raw --all writes only the note text to stdout', async (t) => {
  const text = `first line\nsecond line${String.fromCharCode(27)}[0m`
  const server = await noteServer(t, note(text, [file('cat.txt')]))
  const result = await runCli(['open', server.link, '--raw', '--all'], { cwd: await temporaryDirectory(t) })
  assert.equal(result.code, 0, result.stderr)
  assert.equal(result.stdout, text)
  assert.deepEqual(lines(result.stderr).filter(Boolean), ['Saved: cat.txt'])
})

test('a password note opened without its password is refused before a read is spent', async (t) => {
  const server = await noteServer(t, note('meow'), { password: 'neko' })
  for (const link of [server.link, buildNoteUrl(server.origin, id, secret)]) {
    const refused = await runCli(['open', link])
    assert.equal(refused.code, 1)
    assert.match(refused.stderr, /password protected; pass its password with --password or --password-stdin\. No read was used\./)
  }
  assert.equal(server.reveals(), 0)
  // A wrong password is only found out after the reveal, so the error says the read is gone.
  const wrong = await runCli(['open', server.link, '--password', 'inu'])
  assert.equal(wrong.code, 1)
  assert.match(wrong.stderr, /^envelope authentication failed; .*\. Revealing the note consumed a read\.$/m)
  assert.equal(wrong.stdout, '')
  assert.equal(server.reveals(), 1)
  const right = await runCli(['open', server.link, '--password', 'neko'])
  assert.equal(right.code, 0, right.stderr)
  assert.equal(right.stdout, 'meow\n')
  assert.equal(server.reveals(), 2)
})

test('a rate-limited request says how long to wait', async (t) => {
  const limited = (response) => response.writeHead(429, { 'Retry-After': '17' }).end(JSON.stringify({ code: 'rate_limited', message: 'Too many requests' }))
  const server = await noteServer(t, note('meow'), { [INFO]: limited })
  const result = await runCli(['open', server.link])
  assert.equal(result.code, 1)
  assert.match(result.stderr, /^Too many requests \(try again in 17 seconds\)$/m)
  assert.equal(server.reveals(), 0)
})

test('notes opened and deleted at the same time stay on their own servers', async (t) => {
  const DELETE = `DELETE /api/notes/${id}`
  const deleted = (response) => response.writeHead(204).end()
  let release
  const released = new Promise((resolve) => { release = resolve })
  const late = (response) => released.then(() => response.end(JSON.stringify(info)))
  const first = await noteServer(t, note(''), { [INFO]: late, [DELETE]: deleted })
  const second = await noteServer(t, note(''), { [DELETE]: deleted })
  const opening = download(first.link)
  await download(second.link)
  release()
  await opening
  await Promise.all([first, second].map(({ link }) => deleteNoteByLink(link, deleteToken)))
  for (const { seen } of [first, second]) assert.deepEqual(seen.map(({ route }) => route), [INFO, REVEAL, DELETE])
})

// Node.js 22.0 to 22.11 cannot require() an ES module; this flag restores that.
const withoutRequireEsm = (await runNode(['--no-experimental-require-module', '-e', ''])).code === 0
  ? [[], ['--no-experimental-require-module']]
  : [[]]

test('every command loads without require(esm), as on Node.js 22.0 to 22.11', async (t) => {
  if (withoutRequireEsm.length === 1) return t.skip('this Node.js has no --no-experimental-require-module')
  for (const args of [['--version'], ['open', '--help']]) {
    const result = await runCli(args, { nodeArgs: ['--no-experimental-require-module'] })
    assert.equal(result.code, 0, result.stderr)
    if (args[0] === '--version') assert.equal(result.stdout.trim(), version)
  }
})

// Drives the checkbox prompt through a stand-in terminal, as a program that uses the library and listens
// to `listened`. The keys, or the name of a signal, come as JSON; without any, the terminal goes away instead.
const promptDriver = `
import { readdirSync } from 'node:fs'
import { PassThrough } from 'node:stream'
const [index, directory, listened, keys] = process.argv.slice(1)
const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode() { return this } })
Object.defineProperty(process, 'stdin', { configurable: true, value: input })
Object.defineProperty(process.stderr, 'isTTY', { configurable: true, value: true })
const report = process.stdout.write.bind(process.stdout)
let stdout = ''
process.stdout.write = (chunk) => { stdout += chunk; return true }
let asked = false, heard
for (const signal of listened.split(' ').filter(Boolean)) process.once(signal, () => { heard = readdirSync(directory) })
const writeError = process.stderr.write.bind(process.stderr)
process.stderr.write = (chunk, ...rest) => {
  if (!asked && String(chunk).includes('Which files should be saved?')) {
    asked = true
    setImmediate(() => !keys ? input.end() : keys.includes('SIG') ? process.emit(JSON.parse(keys), JSON.parse(keys)) : input.write(JSON.parse(keys)))
  }
  return writeError(chunk, ...rest)
}
const { encodeBase64Url, saveFiles } = await import(index)
const file = (name, text) => ({ name, type: 'text/plain', size: text.length, data: encodeBase64Url(Buffer.from(text)) })
const timer = setTimeout(() => { report(JSON.stringify({ error: 'the prompt never finished' })); process.exit(1) }, 15000)
saveFiles({ kind: 'text', format: 'plain', text: '', files: [file('one.txt', '1'), file('two.txt', '2')] }, false, directory).then(
  (saved) => { clearTimeout(timer); report(JSON.stringify({ saved, asked, stdout, heard })) },
  (error) => { clearTimeout(timer); report(JSON.stringify({ error: String((error && error.stack) || error) })) },
)
`

function runPrompt(directory, keys, { flags = [], listened = 'SIGHUP SIGINT SIGTERM' } = {}) {
  return runNode([...flags, '--input-type=module', '-e', promptDriver, pathToFileURL(resolve('dist/index.js')).href, directory, listened, ...(keys ? [JSON.stringify(keys)] : [])])
}

test('the file prompt draws only on stderr', async (t) => {
  for (const flags of withoutRequireEsm) {
    const directory = await temporaryDirectory(t)
    // Untick the first file, then confirm.
    const result = await runPrompt(directory, ' \r', { flags })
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
  // A program that uses the library hears of the key only when the files are safe, and may end then.
  for (const [keys, saved, told, heard] of [
    ['\u0003', ['one.txt', 'two.txt'], left, ['one.txt', 'two.txt']],
    ['\u0004', ['one.txt', 'two.txt'], left],
    ['', ['one.txt', 'two.txt'], left],
    ['SIGHUP', ['one.txt', 'two.txt'], left, []],
    ['SIGINT', ['one.txt', 'two.txt'], left, []],
    ['SIGTERM', ['one.txt', 'two.txt'], left, []],
    ['a\r', [], /No file was saved\./],
  ]) {
    const directory = await temporaryDirectory(t)
    const result = await runPrompt(directory, keys)
    assert.equal(result.code, 0, result.stderr)
    const outcome = JSON.parse(result.stdout)
    assert.equal(outcome.error, undefined, outcome.error)
    assert.equal(outcome.asked, true)
    assert.deepEqual(outcome.saved.map((path) => basename(path)), saved)
    assert.deepEqual(outcome.heard, heard)
    assert.deepEqual(await readdir(directory), saved)
    assert.match(result.stderr, told)
    assert.match(result.stderr, /The note is already revealed\./)
  }
})

test('a program that listens to no signal ends of one at the file prompt, once every file is saved', async (t) => {
  for (const [keys, signal] of [['\u0003', 'SIGINT'], ['SIGHUP', 'SIGHUP'], ['SIGINT', 'SIGINT'], ['SIGTERM', 'SIGTERM']]) {
    const directory = await temporaryDirectory(t)
    const result = await runPrompt(directory, keys, { listened: '' })
    assert.deepEqual([result.code, result.stdout], [process.platform === 'win32' ? INTERRUPTED : signal, ''], result.stderr)
    assert.deepEqual(await readdir(directory), ['one.txt', 'two.txt'])
  }
  // It cannot tell any more where the files are that did not fit.
  moveTemporary(t, await temporaryDirectory(t))
  const result = await runPrompt(join(await temporaryDirectory(t), 'gone'), '\u0003', { listened: '' })
  assert.equal(result.code, INTERRUPTED)
  assert.match(result.stderr, /^could not save one\.txt \(ENOENT.*; it is now .*one\.txt\)/m)
})
