import assert from 'node:assert/strict'
import { open, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import test from 'node:test'

import { buildNoteUrl, buildShortUrl, encodeBase64Url, encryptPayload, saveFiles } from '../dist/index.js'
import { deleteToken, id, info, lifecycle, lost, moveTemporary, runCli, startServer, temporaryDirectory, withCtrlC } from './helpers.mjs'

const INFO = `GET /api/notes/${id}`
const REVEAL = `POST /api/notes/${id}/reveal`
const secret = new Uint8Array(32).fill(9)
const file = (name, text) => ({ name, type: 'text/plain', size: text.length, data: encodeBase64Url(Buffer.from(text)) })
const note = (text, files = []) => ({ kind: 'text', format: 'plain', text, files })
const reveals = ({ seen }) => seen.filter(({ route }) => route === REVEAL).length

async function noteServer(t, payload, { password, ...routes } = {}) {
  const envelope = await encryptPayload(payload, { id, lifecycle, ...(password ? { password } : { secret }) })
  const server = await startServer(t, { [INFO]: { ...info, passwordProtected: Boolean(password) }, [REVEAL]: { protocol: 1, envelope }, ...routes })
  return { ...server, link: buildNoteUrl(server.origin, id, password ? undefined : secret) }
}

// Lets the first attempts to write a file fail halfway, as on a full disk.
async function fillDisk(t, failures) {
  const probe = await open(process.execPath)
  await probe.close()
  const { writeFile: write } = Object.getPrototypeOf(probe)
  t.mock.method(Object.getPrototypeOf(probe), 'writeFile', async function (data) {
    if (failures-- <= 0) return write.call(this, data)
    await write.call(this, data.subarray(0, 2))
    throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' })
  })
}

test('a link without its secret is refused before a read is spent, whatever password comes with it', async (t) => {
  const server = await noteServer(t, note('nya'))
  const result = await runCli(['open', buildNoteUrl(server.origin, id), '--password', 'neko'])
  assert.equal(result.code, 1)
  assert.match(result.stderr, /this link is incomplete.*No read was used\./)
  assert.equal(reveals(server), 0)
})

test('open and delete follow a short link, with or without a query string', async (t) => {
  const server = await noteServer(t, note('nya'), { password: 'neko', 'GET /api/short/123456': { id }, [`DELETE /api/notes/${id}`]: (response) => response.writeHead(204).end() })
  const link = `${buildShortUrl(server.origin, '123456')}?utm_source=mail`
  const opened = await runCli(['open', link, '--password', 'neko'])
  assert.equal(opened.code, 0, opened.stderr)
  assert.equal(opened.stdout, 'nya\n')
  const deleted = await runCli(['delete', link, '--delete-token', deleteToken])
  assert.equal(deleted.code, 0, deleted.stderr)
  assert.deepEqual(server.body(`DELETE /api/notes/${id}`), { deleteToken })
})

test('a lost or damaged answer to the reveal says that the read may have been used', async (t) => {
  for (const answer of [lost, { protocol: 1, envelope: 'damaged' }, (response) => response.writeHead(504).end('<html>')]) {
    const server = await noteServer(t, note('nya'), { [REVEAL]: answer })
    const result = await runCli(['open', server.link])
    assert.equal(result.code, 1)
    assert.match(result.stderr, /\. The read may have been used\.$/m)
  }
  const refused = await noteServer(t, note('nya'), { [REVEAL]: undefined })
  assert.equal((await runCli(['open', refused.link])).stderr, 'Note not found\n')
})

test('Ctrl-C during the reveal says that the read may have been used', async (t) => {
  let child
  const server = await noteServer(t, note('nya'), { [REVEAL]: () => child.send('Ctrl-C') })
  const result = await runCli(['open', server.link], { ...withCtrlC, onStart: (started) => { child = started } })
  assert.deepEqual([result.code, result.stderr], [1, 'the request was interrupted. The read may have been used.\n'])
})

test('a reader that stops early, or ends the command, does not stop the files from being saved', async (t) => {
  for (const [stop, code] of [[({ stdout }) => stdout.destroy(), 0], [(child) => child.kill('SIGKILL'), null]]) {
    for (const text of ['nya', 'nya\n'.repeat(500_000)]) {
      const server = await noteServer(t, note(text, [file('cat.txt', 'meow')]))
      const directory = await temporaryDirectory(t)
      const result = await runCli(['open', server.link], { cwd: directory, onStart: (child) => child.stdout.once('data', () => stop(child)) })
      assert.equal(result.code, code)
      assert.match(result.stderr, /^Saved: cat\.txt$/m)
      assert.equal(await readFile(join(directory, 'cat.txt'), 'utf8'), 'meow')
    }
  }
})

test('in a terminal the text comes before the files, and anywhere else after them', async (t) => {
  for (const [nodeArgs, told] of [
    [['--import', 'data:text/javascript,process.stdout.isTTY = true'], 'nya\nSaved: cat.txt\n'],
    [[], 'Saved: cat.txt\nnya\n'],
  ]) {
    const server = await noteServer(t, note('nya', [file('cat.txt', 'meow')]))
    const directory = await temporaryDirectory(t)
    // One file for both streams shows their order.
    const screen = await open(join(directory, 'screen'), 'a')
    const result = await runCli(['open', server.link, '--all'], { cwd: directory, nodeArgs, stdio: ['pipe', screen.fd, screen.fd] })
    await screen.close()
    assert.equal(result.code, 0)
    assert.equal(await readFile(join(directory, 'screen'), 'utf8'), told)
  }
})

test('text that stdout cannot take goes to stderr, and the files are still saved', async (t) => {
  const server = await noteServer(t, note('nya\u001b[2J', [file('cat.txt', 'meow')]))
  const directory = await temporaryDirectory(t)
  await writeFile(join(directory, 'read-only'), '')
  const readOnly = await open(join(directory, 'read-only'), 'r')
  t.after(() => readOnly.close())
  const result = await runCli(['open', server.link, '--all'], { cwd: directory, stdio: ['pipe', readOnly.fd, 'pipe'] })
  assert.equal(result.code, 1)
  assert.match(result.stderr, /^nya\\u\{001b\}\[2J$/m)
  assert.match(result.stderr, /^could not write the note text to standard output/m)
  assert.equal(await readFile(join(directory, 'cat.txt'), 'utf8'), 'meow')
})

test('a file that cannot be finished is removed and saved in a temporary directory instead', async (t) => {
  const directory = await temporaryDirectory(t)
  const reports = t.mock.method(console, 'error', () => {})
  await fillDisk(t, 1)
  const [path] = await saveFiles(note('', [file('cat.txt', 'meow')]), true, directory)
  t.after(() => rm(dirname(path), { recursive: true }))
  assert.deepEqual(await readdir(directory), [])
  assert.equal(await readFile(path, 'utf8'), 'meow')
  assert.equal(dirname(dirname(path)), tmpdir())
  assert.match(reports.mock.calls[0].arguments[0], new RegExp(`^Saved: cat\\.txt as .*${basename(dirname(path))}.cat\\.txt, because .*ENOSPC`))
})

test('files are saved even when the current directory is gone', async (t) => {
  t.mock.method(process, 'cwd', () => { throw new Error('ENOENT: no such file or directory, uv_cwd') })
  t.mock.method(console, 'error', () => {})
  const [path] = await saveFiles(note('', [file('cat.txt', 'meow')]), true)
  t.after(() => rm(dirname(path), { recursive: true }))
  assert.equal(await readFile(path, 'utf8'), 'meow')
})

test('a file that fits nowhere fails, and leaves nothing unfinished behind', async (t) => {
  const directory = await temporaryDirectory(t)
  const temporary = await temporaryDirectory(t)
  moveTemporary(t, temporary)
  await fillDisk(t, 2)
  await assert.rejects(saveFiles(note('', [file('cat.txt', 'meow')]), true, directory), /could not save cat\.txt \(ENOSPC.*; in the temporary directory: ENOSPC/)
  assert.deepEqual(await readdir(directory), [])
  assert.deepEqual(await readdir(join(temporary, (await readdir(temporary))[0])), [])
})
