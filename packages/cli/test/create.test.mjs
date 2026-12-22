import assert from 'node:assert/strict'
import { mkdir, open, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'

import { decryptPayload, parseNoteReference } from '../dist/index.js'
import { deleteToken, id, info, lifecycle, lost, runCli, startServer, status, temporaryDirectory, withCtrlC } from './helpers.mjs'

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

test('Ctrl-C while the server stores the note still prints its link', async (t) => {
  let child
  const server = await noteServer(t, { [COMMIT]: () => child.send('Ctrl-C') })
  const result = await runCli(['create', 'text', 'nya', '--server', server.origin], { ...withCtrlC, onStart: (started) => { child = started } })
  assert.equal(result.code, 1)
  assert.equal((await openCreated(server, result)).text, 'nya')
  assert.match(result.stderr, /^the request was interrupted\. The note may have been stored all the same$/m)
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

test('create says when the note expires and how often it can be revealed', async (t) => {
  for (const [option, sent, answered, told] of [
    [[], 1, 1, 'once'],
    [['--max-reads', '7'], 7, 7, '7 times'],
    [['--max-reads', '0'], 0, undefined, 'any number of times'],
    [['--max-reads', 'unlimited'], 0, undefined, 'any number of times'],
  ]) {
    const server = await noteServer(t, { [RESERVE]: { id, deleteToken, lifecycle: { expiresAt: lifecycle.expiresAt, maxReads: answered } } })
    const result = await runCli(['create', 'text', 'nya', '--server', server.origin, ...option])
    assert.equal(result.code, 0, result.stderr)
    assert.equal(server.body(RESERVE).maxReads, sent)
    assert.match(result.stdout, TWO_LINES)
    assert.match(result.stderr, new RegExp(`^The note expires on .*${new Date(lifecycle.expiresAt).getFullYear()}.* and can be revealed ${told}\\.$`, 'm'))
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

test('a password with a line break inside works, with a warning about the web app', async (t) => {
  const server = await noteServer(t)
  const result = await runCli(['create', 'text', 'nya', '--password-stdin', '--server', server.origin], { input: 'first\nsecond\n' })
  assert.equal(result.code, 0, result.stderr)
  assert.match(result.stderr, /^Warning: .*line break.*web app/m)
  assert.equal((await openCreated(server, result, 'first\nsecond')).text, 'nya')
})

test('a file that cannot be attached is named with the rule it breaks', async (t) => {
  const server = await noteServer(t)
  const directory = await temporaryDirectory(t)
  await writeFile(join(directory, '.env'), 'nya')
  const result = await runCli(['create', 'file', '.env', '--server', server.origin], { cwd: directory })
  assert.equal(result.code, 1)
  assert.match(result.stderr, /^the file name "\.env" is not portable: it starts or ends with a dot or a space\. Rename the file to attach it\.$/m)
})

test('files with the same name are numbered', async (t) => {
  const server = await noteServer(t)
  const directory = await temporaryDirectory(t)
  for (const folder of ['one', 'two']) {
    await mkdir(join(directory, folder))
    await writeFile(join(directory, folder, 'report.txt'), folder)
  }
  const result = await runCli(['create', 'file', 'one/report.txt', 'two/report.txt', '--server', server.origin], { cwd: directory })
  assert.equal(result.code, 0, result.stderr)
  assert.match(result.stderr, /two.report\.txt is attached as report-2\.txt/)
  const { files } = await openCreated(server, result)
  assert.deepEqual(files.map(({ name, data }) => [name, Buffer.from(data, 'base64url').toString()]), [['report.txt', 'one'], ['report-2.txt', 'two']])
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

test('a text that starts with a dash gets advice, and is not repeated', async () => {
  for (const text of ['-----BEGIN PRIVATE KEY-----\nhunter2\n', '- hunter2\n- hunter3', '-release hunter2', '-pin hunter2', "--it's hunter2'\nhunter3"]) {
    const result = await runCli(['create', 'text', text])
    assert.equal(result.code, 1, text)
    assert.match(result.stderr, /needs -- before it/, text)
    assert.doesNotMatch(result.stderr, /hunter/, text)
  }
  // An ordinary mistake keeps its ordinary message.
  for (const expires of ['1y', '-1']) {
    assert.match((await runCli(['create', 'text', 'nya', '--expires', expires])).stderr, new RegExp(`^error: option .* argument '${expires}' is invalid\\..*\\n$`))
  }
  assert.match((await runCli(['create', 'text', '--expire', '1h', 'nya'])).stderr, /Did you mean --expires\?/)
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
