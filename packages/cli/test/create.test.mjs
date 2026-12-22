import assert from 'node:assert/strict'
import { mkdir, open, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'

import { decryptPayload, parseNoteReference } from '../dist/index.js'
import { parseDuration } from '../dist/utils/parsers.js'
import { deleteToken, id, info, lifecycle, lost, runCli, startServer, status, temporaryDirectory, terminal, withSignals } from './helpers.mjs'

const RESERVE = 'POST /api/notes/reserve'
const COMMIT = `PUT /api/notes/${id}`
const INFO = `GET /api/notes/${id}`
const TWO_LINES = /^Note: (\S+)\nDelete token: (\S+)\n$/

// A server that takes every note. `routes` replaces single answers.
function noteServer(t, routes = {}) {
  return startServer(t, { 'GET /api/status': status, [RESERVE]: { id, deleteToken, lifecycle }, [COMMIT]: { id }, ...routes })
}
async function openCreated(server, { stdout }, password) {
  const [, url] = TWO_LINES.exec(stdout)
  return decryptPayload(server.body(COMMIT).envelope, { id, lifecycle, secret: parseNoteReference(url).secret, password })
}

test('create prints the link of a note whose confirmation got lost', async (t) => {
  const server = await noteServer(t, { [COMMIT]: lost, [INFO]: info })
  const result = await runCli(['create', 'text', 'nya', '--server', server.origin])
  assert.equal(result.code, 0, result.stderr)
  assert.equal((await openCreated(server, result)).text, 'nya')
})

test('create prints the link and fails when nobody can say whether the note was stored', async (t) => {
  const server = await noteServer(t, { [COMMIT]: lost, [INFO]: lost })
  const result = await runCli(['create', 'text', 'nya', '--server', server.origin])
  assert.equal(result.code, 1)
  assert.equal((await openCreated(server, result)).text, 'nya')
  assert.match(result.stderr, /^could not reach the Nyanbin server .*\. The note may have been stored all the same$/m)
})

test('Ctrl-C or kill while the server stores the note still prints its link', async (t) => {
  for (const signal of ['SIGINT', 'SIGTERM']) {
    let child
    const server = await noteServer(t, { [COMMIT]: () => child.send(signal) })
    const result = await runCli(['create', 'text', 'nya', '--server', server.origin], { ...withSignals, onStart: (started) => { child = started } })
    assert.equal(result.code, 1)
    assert.equal((await openCreated(server, result)).text, 'nya')
    assert.match(result.stderr, /^the request was interrupted\. The note may have been stored all the same$/m)
  }
})

test('create prints the link on stderr when stdout cannot be written', async (t) => {
  const server = await noteServer(t)
  const path = join(await temporaryDirectory(t), 'read-only')
  await writeFile(path, '')
  const readOnly = await open(path, 'r')
  t.after(() => readOnly.close())
  const result = await runCli(['create', 'text', 'nya', '--server', server.origin], { stdio: ['pipe', readOnly.fd, 'pipe'] })
  assert.equal(result.code, 1)
  assert.match(result.stderr, new RegExp(`^Note: ${server.origin}/note/${id}#[\\w-]{43}$`, 'm'))
  assert.match(result.stderr, new RegExp(`^Delete token: ${deleteToken}$`, 'm'))
})

test('create tells people when the note expires and how often it can be revealed', async (t) => {
  for (const [option, sent, answered, told] of [
    [[], 1, 1, 'once'],
    [['--max-reads', '7'], 7, 7, '7 times'],
    [['--max-reads', '0'], 0, undefined, 'any number of times'],
    [['--max-reads', 'unlimited'], 0, undefined, 'any number of times'],
  ]) {
    const server = await noteServer(t, { [RESERVE]: { id, deleteToken, lifecycle: { expiresAt: lifecycle.expiresAt, maxReads: answered } } })
    const result = await runCli(['create', 'text', 'nya', '--server', server.origin, ...option], { nodeArgs: terminal('stderr') })
    assert.equal(result.code, 0, result.stderr)
    assert.equal(server.body(RESERVE).maxReads, sent)
    assert.match(result.stdout, TWO_LINES)
    assert.match(result.stderr, new RegExp(`^The note expires on .*${new Date(lifecycle.expiresAt).getFullYear()}.* and can be revealed ${told}\\.\n$`))
  }
})

test('a script gets the two lines of a new note and nothing on standard error', async (t) => {
  const directory = await temporaryDirectory(t)
  await writeFile(join(directory, '.env'), 'nya')
  for (const options of [[], ['--password', 'first\nsecond'], ['--file', '.env']]) {
    const server = await noteServer(t)
    const result = await runCli(['create', 'text', 'nya', '--server', server.origin, ...options], { cwd: directory })
    assert.equal(result.code, 0)
    assert.match(result.stdout, TWO_LINES)
    assert.equal(result.stderr, '')
  }
})

test('a duration is in seconds, or in the unit behind it', () => {
  assert.deepEqual(['90', '90s', '30m', '12h', '7d'].map((value) => parseDuration(value)), [90, 90, 1_800, 43_200, 604_800])
})

test('create text and create file make the note that their options describe', async (t) => {
  const directory = await temporaryDirectory(t)
  await writeFile(join(directory, 'report.txt'), 'quarterly nya')
  await writeFile(join(directory, 'empty.bin'), '')
  const files = [
    { name: 'report.txt', type: 'text/plain', size: 13, data: Buffer.from('quarterly nya').toString('base64url') },
    { name: 'empty.bin', type: 'application/octet-stream', size: 0, data: '' },
  ]
  for (const [args, note] of [
    [['text', 'nya'], { format: 'plain', text: 'nya', files: [] }],
    [['text', 'nya', '--format', 'source'], { format: 'source', text: 'nya', files: [] }],
    [['text', 'nya', '--format', 'markdown', '--file', 'report.txt', '--file', 'empty.bin'], { format: 'markdown', text: 'nya', files }],
    [['file', 'report.txt', 'empty.bin'], { format: 'plain', text: '', files }],
  ]) {
    const server = await noteServer(t)
    const options = ['--expires', '2h', '--max-reads', '7', '--password', 'neko', '--server', server.origin]
    const result = await runCli(['create', ...args, ...options], { cwd: directory })
    assert.equal(result.code, 0, result.stderr)
    assert.deepEqual(server.body(RESERVE), { expiresIn: 7_200, maxReads: 7 })
    // The password alone opens the note, so there is no secret in its link.
    assert.equal(server.body(COMMIT).passwordProtected, true)
    assert.equal(TWO_LINES.exec(result.stdout)[1], `${server.origin}/note/${id}`)
    assert.deepEqual(await openCreated(server, result, 'neko'), { kind: 'text', ...note })
  }
})

test('create text - takes the text from standard input exactly as it arrives', async (t) => {
  const server = await noteServer(t)
  const text = '\uFEFF{"user":"ann"}\r\n\n  密碼 \r\n'
  const result = await runCli(['create', 'text', '-', '--server', server.origin], { input: text })
  assert.equal(result.code, 0, result.stderr)
  assert.equal((await openCreated(server, result)).text, text)

  const twice = await runCli(['create', 'text', '-', '--password-stdin', '--server', server.origin], { input: text })
  assert.equal(twice.code, 1)
  assert.match(twice.stderr, /cannot both come from standard input/)
})

test('standard input that is not UTF-8 is refused before anything is sent', async (t) => {
  const server = await noteServer(t)
  for (const args of [['nya', '--password-stdin'], ['-']]) {
    const result = await runCli(['create', 'text', ...args, '--server', server.origin], { input: Buffer.from('été', 'latin1') })
    assert.equal(result.code, 1)
    assert.match(result.stderr, /not valid UTF-8/)
  }
  assert.deepEqual(server.seen, [])
})

test('delayed --password-stdin protects a created note with the exact intended factor', async (t) => {
  const server = await noteServer(t)
  const password = '  密碼\ninside\t '
  const bytes = Buffer.from(`${password}\r\n`)
  async function* slowly() {
    await sleep(75)
    yield bytes.subarray(0, 4)
    await sleep(10)
    yield bytes.subarray(4)
  }
  const result = await runCli(['create', 'text', 'secret', '--server', server.origin, '--password-stdin'], { input: Readable.from(slowly()) })
  assert.equal(result.code, 0, result.stderr)
  assert.doesNotMatch(result.stdout, /#/)
  assert.equal((await openCreated(server, result, password)).text, 'secret')
})

test('--password and --password-stdin are mutually exclusive', async () => {
  const result = await runCli(['create', 'text', 'secret', '--password', 'one', '--password-stdin'])
  assert.notEqual(result.code, 0)
  assert.match(result.stderr, /cannot be used with option/)
})

test('a password with a line break inside works, with a warning about the web app', async (t) => {
  const server = await noteServer(t)
  const result = await runCli(['create', 'text', 'nya', '--password-stdin', '--server', server.origin], { input: 'first\nsecond\n', nodeArgs: terminal('stderr') })
  assert.equal(result.code, 0, result.stderr)
  assert.match(result.stderr, /^Warning: .*line break.*web app/m)
  assert.equal((await openCreated(server, result, 'first\nsecond')).text, 'nya')
})

test('a file whose name is taken or not portable is attached under one that works', async (t) => {
  const server = await noteServer(t)
  const directory = await temporaryDirectory(t)
  for (const folder of ['one', 'two']) {
    await mkdir(join(directory, folder))
    await writeFile(join(directory, folder, 'report.txt'), folder)
  }
  await writeFile(join(directory, '.env'), 'three')
  const result = await runCli(['create', 'file', 'one/report.txt', 'two/report.txt', '.env', '--server', server.origin], { cwd: directory, nodeArgs: terminal('stderr') })
  assert.equal(result.code, 0, result.stderr)
  assert.match(result.stderr, /two.report\.txt is attached as report-2\.txt, because another file is named report\.txt\.$/m)
  assert.match(result.stderr, /\.env is attached as _env, because its own name is not portable\.$/m)
  const { files } = await openCreated(server, result)
  assert.deepEqual(
    files.map(({ name, data }) => [name, Buffer.from(data, 'base64url').toString()]),
    [['report.txt', 'one'], ['report-2.txt', 'two'], ['_env', 'three']]
  )
})

test('a note over the limit is refused before a file is read or an id reserved', async (t) => {
  const server = await noteServer(t, { 'GET /api/status': { ...status, limits: { ...status.limits, maxEnvelopeBytes: 1_000_000 } } })
  const directory = await temporaryDirectory(t)
  await writeFile(join(directory, 'small.bin'), Buffer.alloc(1_000))
  await writeFile(join(directory, 'big.bin'), Buffer.alloc(900_000))
  const result = await runCli(['create', 'text', 'nya', '--file', 'small.bin', '--file', 'big.bin', '--server', server.origin], { cwd: directory })
  assert.equal(result.code, 1)
  assert.match(result.stderr, /takes 1\.2 MB, which is 20\d kB over the server's limit of 1 MB\. The largest part is big\.bin/)
  assert.deepEqual(server.seen.map(({ route }) => route), ['GET /api/status'])
})

test('no error repeats what stands in the wrong place', async (t) => {
  const dash = /needs -- before it/
  const command = /comes first/
  const key = '-----BEGIN PRIVATE KEY-----\nhunter2\n'
  const link = 'https://nyan.example/note/0123456789abcdefghijklmnopqrstuv#hunter2'
  const { origin } = await noteServer(t)
  await Promise.all([
    ...[key, '- hunter2\n- hunter3', '-release hunter2', '-rhunter2', '-pin hunter2', "--it's hunter2'\nhunter3"].map((text) => [dash, 'create', 'text', text]),
    ...[[], ['create'], ['send'], ['create', 'file'], ['open']].map((before) => [dash, ...before, key]),
    [dash, 'create', 'file', '-hunter2.txt'],
    ...['--expires', '--max-reads', '--format'].flatMap((option) => ['hunter2', key].map((value) => [/argument is invalid\. [^]+$/, 'create', 'text', 'nya', `${option}=${value}`])),
    ...['hunter2', key, link, 'my hunter2'].flatMap((value) => [
      [/^could not find the file \(E[A-Z]+\)\n$/, 'create', 'file', '--server', origin, '--', value],
      [/^could not find file 2 of 2 \(E[A-Z]+\)\n$/, 'create', 'text', 'nya', '--server', origin, '--file', 'package.json', '--file', value],
    ]),
    [command, 'hunter2'],
    [command, 'create', 'hunter2 and more'],
    [command, link],
  ].map(async ([advice, ...args]) => {
    const result = await runCli(args)
    assert.equal(result.code, 1, args.join(' '))
    assert.match(result.stderr, advice, args.join(' '))
    assert.doesNotMatch(result.stderr, /hunter/, args.join(' '))
  }))
})

test('an ordinary mistake on the command line is named, without advice for another one', async () => {
  for (const [told, ...args] of [
    [/^error: option '-e, --expires <duration>' argument is invalid\. must be .*\n$/, 'create', 'text', 'nya', '--expires', '1y'],
    [/^error: option '-e, --expires <duration>' argument is invalid\. must be .*\n$/, 'create', 'text', 'nya', '-pneko', '-e', '-1'],
    [/^error: unknown option '--ttl'\n$/, 'create', 'text', 'nya', '--ttl', '1h'],
    [/^error: unknown option '-x'\n$/, 'create', 'text', 'nya', '-x'],
    [/^error: missing required argument 'text'\n$/, 'create', 'text', '-p', 'neko'],
    [/^error: unknown option '--expire'\n\(Did you mean --expires\?\)\n$/, 'create', 'text', '--expire', '1h', 'nya'],
    [/^error: unknown command 'opne'\n\(Did you mean open\?\)\n$/, 'opne', 'https://nyan.example/note/x#hunter2'],
  ]) {
    assert.match((await runCli(args)).stderr, told)
  }
})

test('no command drops extra arguments', async (t) => {
  const link = `http://127.0.0.1:9/note/${id}`
  for (const args of [
    ['create', 'text', 'meet', 'at', '10'],
    ['open', link, link],
    ['delete', link, link, '--delete-token', deleteToken],
    ['info', link],
  ]) {
    const result = await runCli(args)
    assert.equal(result.code, 1, args.join(' '))
    assert.match(result.stderr, /too many arguments/, args.join(' '))
  }
})
