import assert from 'node:assert/strict'
import { lstat, mkdir, readFile, rename, symlink, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import { execFileSync } from 'node:child_process'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'

import {
  decodeBase64Url,
  encodeBase64Url,
  escapeTerminal,
  getStdin,
  localFileName,
  readPrivateFiles,
  saveFiles,
  validatePayload,
  writeNoteText,
} from '../dist/index.js'
import { moveTemporary, temporaryDirectory } from './helpers.mjs'

function privateFile(name, contents = 'nya', type = 'text/plain') {
  const bytes = Buffer.from(contents)
  return { name, type, size: bytes.length, data: encodeBase64Url(bytes) }
}
function payload(files, text = '') { return { kind: 'text', format: 'plain', text, files } }
// Windows lets only privileged or developer-mode accounts create symbolic
// links. Skips the test (and returns false) where that is refused.
async function symlinkOrSkip(t, target, path) {
  try {
    await symlink(target, path)
    return true
  } catch (error) {
    if (error.code !== 'EPERM') throw error
    t.skip('this account may not create symbolic links')
    return false
  }
}
// A link to a directory that any account can create: a junction on Windows.
function directoryLink(target, path) {
  return symlink(target, path, process.platform === 'win32' ? 'junction' : 'dir')
}

// What getStdin makes of parts that arrive one after the other. Without a pause it would read them as one.
async function readParts(...parts) {
  const input = new PassThrough()
  const reading = getStdin(input)
  for (const part of parts) {
    await sleep(5)
    input.write(part)
  }
  input.end()
  return reading
}

test('password stdin waits for EOF and preserves chunks except one final line ending', async () => {
  const bytes = Buffer.from('  密碼\ninside\t \r\n')
  assert.equal(await readParts(bytes.subarray(0, 3), bytes.subarray(3, 5), bytes.subarray(5)), '  密碼\ninside\t ')
})

test('password stdin fails closed on stream errors', async () => {
  const input = new PassThrough()
  const reading = getStdin(input)
  input.write('partial')
  input.destroy(new Error('input failed'))
  await assert.rejects(reading, /input failed/)
})

test('password stdin drops one leading byte order mark, as Windows PowerShell 5.1 pipes it', async () => {
  const bom = Buffer.from([0xef, 0xbb, 0xbf])
  assert.equal(await readParts(bom, Buffer.from('pw\r\n')), 'pw')
  // Split across chunks, the mark still decodes as one character.
  assert.equal(await readParts(bom.subarray(0, 1), bom.subarray(1), Buffer.from('  pw ')), '  pw ')
  // Only the first: a second mark, or one later on, is part of the password.
  assert.equal(await readParts(bom, bom, Buffer.from('pw')), `${String.fromCharCode(0xfeff)}pw`)
  assert.equal(await readParts(Buffer.from('p'), bom, Buffer.from('w')), `p${String.fromCharCode(0xfeff)}w`)
  assert.equal(await readParts(bom, Buffer.from('\n')), '')
})

test('protocol accepts ordinary Unicode names and rejects terminal or non-portable metadata', () => {
  assert.doesNotThrow(() => validatePayload(payload([privateFile('猫-élève.txt')])))
  for (const name of ['', '.', '..', '.hidden', 'trailing.', ' leading', 'trailing ', 'dir/file', 'dir\\file', 'a:b', 'CON', 'nul.txt', 'COM1.log', 'LPT²', 'escape\u001b[2J.txt', 'c1\u0085.txt', 'line\u2028break.txt', 'spoof\u202Etxt.exe']) {
    assert.throws(() => validatePayload(payload([privateFile(name)])), (error) => error.code === 'INVALID_PAYLOAD', name)
  }
  assert.throws(() => validatePayload(payload([privateFile('safe.txt', 'nya', 'text/plain\u001b[2J')])), (error) => error.code === 'INVALID_PAYLOAD')
})

test('a FIFO is refused, not waited for', { skip: process.platform === 'win32' && 'Windows has no FIFO files' }, async (t) => {
  const path = join(await temporaryDirectory(t), 'pipe.txt')
  execFileSync('mkfifo', [path])
  await assert.rejects(readPrivateFiles([path]), /is not a regular file/)
})

test('upload reads and validates through one no-follow descriptor', async (t) => {
  const directory = await temporaryDirectory(t)
  const source = join(directory, 'source.txt'), moved = join(directory, 'moved.txt'), secret = join(directory, 'secret.txt')
  await writeFile(source, Buffer.alloc(2_000_000, 0x41))
  await writeFile(secret, 'must not upload')
  if (!(await symlinkOrSkip(t, secret, join(directory, 'probe.txt')))) return
  const reading = readPrivateFiles([source])
  await rename(source, moved)
  await symlink(secret, source)
  let files
  // Without O_NOFOLLOW (Windows), a swap between the check and the open shows up as a different file.
  try { files = await reading } catch (error) { assert.ok(['ELOOP', 'ENOENT'].includes(error.code) || /changed while it was being opened/.test(error.message), error) }
  if (files) {
    const contents = decodeBase64Url(files[0].data)
    assert.equal(Buffer.from(contents).includes(Buffer.from('must not upload')), false)
    assert.equal(contents.every((byte) => byte === 0x41), true)
  }
  await assert.rejects(readPrivateFiles([source]), (error) => error.code === 'ELOOP')
})

test('downloads never overwrite existing files or follow output symlinks', async (t) => {
  const directory = await temporaryDirectory(t)
  await writeFile(join(directory, 'report.txt'), 'existing')
  const [collision] = await saveFiles(payload([privateFile('report.txt', 'new')]), true, directory)
  assert.equal(await readFile(join(directory, 'report.txt'), 'utf8'), 'existing')
  assert.equal(await readFile(collision, 'utf8'), 'new')
  assert.equal(collision, join(directory, 'report (1).txt'))
  await t.test('output symlinks are not followed', async (t) => {
    const target = join(directory, 'target.txt')
    await writeFile(target, 'target')
    if (!(await symlinkOrSkip(t, target, join(directory, 'link.txt')))) return
    const [besideLink] = await saveFiles(payload([privateFile('link.txt', 'safe')]), true, directory)
    assert.equal(await readFile(target, 'utf8'), 'target')
    assert.equal(await readFile(besideLink, 'utf8'), 'safe')
    assert.equal(besideLink, join(directory, 'link (1).txt'))
  })
})

// On Windows an exclusive create follows a junction whose target is missing
// and creates that target, so an existing name must be refused before the create.
test('downloads never follow a link whose target is missing', async (t) => {
  const directory = await temporaryDirectory(t)
  const missing = join(directory, 'missing')
  await directoryLink(missing, join(directory, 'link.txt'))
  const [saved] = await saveFiles(payload([privateFile('link.txt', 'safe')]), true, directory)
  assert.equal(saved, join(directory, 'link (1).txt'))
  assert.equal(await readFile(saved, 'utf8'), 'safe')
  await assert.rejects(lstat(missing), (error) => error.code === 'ENOENT')
})

test('uploads read regular files and refuse links and directories', async (t) => {
  const directory = await temporaryDirectory(t)
  const plain = join(directory, 'plain.txt')
  await writeFile(plain, 'nya')
  assert.deepEqual(await readPrivateFiles([plain]), [{ name: 'plain.txt', type: 'text/plain', size: 3, data: encodeBase64Url(Buffer.from('nya')) }])
  const folder = join(directory, 'folder')
  await mkdir(folder)
  await directoryLink(folder, join(directory, 'link.txt'))
  await assert.rejects(readPrivateFiles([join(directory, 'link.txt')]), (error) => error.code === 'ELOOP')
  await assert.rejects(readPrivateFiles([folder]), /is not a regular file/)
})

test('names Windows refuses are saved there under a mapped name, elsewhere unchanged', async (t) => {
  assert.equal(localFileName('a?b*c"d<e>f|g.txt', 'win32'), 'a_b_c_d_e_f_g.txt')
  assert.equal(localFileName('a?b*c"d<e>f|g.txt', 'linux'), 'a?b*c"d<e>f|g.txt')
  assert.equal(localFileName('ordinary name (2).tar.gz', 'win32'), 'ordinary name (2).tar.gz')
  const directory = await temporaryDirectory(t)
  // Both map to one name on Windows: the second gets the usual collision number.
  const note = payload([privateFile('what?.txt', 'one'), privateFile('what*.txt', 'two')])
  const saved = await saveFiles(note, true, directory)
  const expected = process.platform === 'win32' ? ['what_.txt', 'what_ (1).txt'] : ['what?.txt', 'what*.txt']
  assert.deepEqual(new Set(saved.map((path) => basename(path))), new Set(expected))
  assert.deepEqual(new Set(await Promise.all(saved.map((path) => readFile(path, 'utf8')))), new Set(['one', 'two']))
})

test('saving reports every file that could not be written', async (t) => {
  const directory = await temporaryDirectory(t)
  const note = payload([privateFile('one.txt'), privateFile('two.txt')])
  // The files of a directory that is missing go to a temporary one, so that has to be missing as well.
  moveTemporary(t, join(directory, 'missing'))
  await assert.rejects(saveFiles(note, true, join(directory, 'missing')), (error) =>
    error instanceof AggregateError && error.errors.length === 2 && /one\.txt/.test(error.message) && /two\.txt/.test(error.message))
})

test('concurrent download name collisions use distinct exclusive files', async (t) => {
  const directory = await temporaryDirectory(t)
  const note = payload([privateFile('same.txt', 'contents')])
  const [[first], [second]] = await Promise.all([saveFiles(note, true, directory), saveFiles(note, true, directory)])
  assert.notEqual(first, second)
  assert.deepEqual(new Set([first, second]), new Set([join(directory, 'same.txt'), join(directory, 'same (1).txt')]))
})

test('terminal output is escaped by default and verbatim only in raw mode', () => {
  assert.equal(escapeTerminal('safe\u001b[2J\u202Ename'), 'safe\\u{001b}[2J\\u{202e}name')
  const chunks = []
  const output = new Writable({ write(chunk, _encoding, done) { chunks.push(Buffer.from(chunk)); done() } })
  writeNoteText('hello\u001b[2J', false, output)
  writeNoteText('raw\u001b[2J', true, output)
  assert.equal(Buffer.concat(chunks).toString(), 'hello\\u{001b}[2J\nraw\u001b[2J')
})
