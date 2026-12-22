import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { open, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'

import { buildNoteUrl, buildShortUrl, saveFiles, writeNoteText } from '../dist/index.js'
import { INTERRUPTED, REVEAL, deleteToken, failingTerminal, file, id, lost, moveTemporary, note, noteServer, recording, run, runCli, sendSignal, signalWhileLoading, signalWhileSaving, slowDisk, temporaryDirectory, terminal, withSignals } from './helpers.mjs'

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
  assert.equal(server.reveals(), 0)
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

test('Ctrl-C or kill during the reveal says that the read may have been used, and a closed terminal does not stop it', async (t) => {
  const uncertain = 'the request was interrupted. The read may have been used.\n'
  for (const [signal, code, text, told] of [['SIGHUP', 0, 'nya\n', ''], ['SIGINT', INTERRUPTED, '', uncertain], ['SIGTERM', 1, '', uncertain]]) {
    let child
    const answer = await noteServer(t, note('nya'))
    const { envelope } = await fetch(`${answer.origin}/api/notes/${id}/reveal`, { method: 'POST' }).then((response) => response.json())
    // An answer that comes at the same time as the signal would count.
    const reveal = (response) => sendSignal(child, signal).then(() => told || response.end(JSON.stringify({ protocol: 1, envelope })))
    const server = await noteServer(t, note('nya'), { [REVEAL]: reveal })
    const result = await runCli(['open', server.link], { ...withSignals, onStart: (started) => { child = started } })
    assert.deepEqual([result.stdout, result.stderr], [text, told], signal)
    assert.ok([code, signal].includes(result.code), `${signal}: ${result.code}`)
  }
})

test('nothing ends open between the reveal and the last file, and Ctrl-C counts even after kill', async (t) => {
  for (const [first, second, code] of [['SIGHUP', 'SIGHUP', 0], ['SIGINT', 'SIGINT', INTERRUPTED], ['SIGTERM', 'SIGTERM', 0], ['SIGTERM', 'SIGINT', INTERRUPTED]]) {
    for (const stdout of ['pipe', 'file']) {
      const server = await noteServer(t, note('nya', [file('cat.txt', 'meow')]))
      const directory = await temporaryDirectory(t)
      const output = await open(join(directory, 'output'), 'w')
      const result = await runCli(['open', server.link, '--all'], { cwd: directory, nodeArgs: signalWhileSaving(first, second), stdio: ['pipe', stdout === 'file' ? output.fd : 'pipe', 'pipe'] })
      await output.close()
      assert.deepEqual([result.code, result.stderr], [code, 'Saved: cat.txt\n'], `${first}, ${second}, ${stdout}`)
      assert.equal(stdout === 'file' ? await readFile(join(directory, 'output'), 'utf8') : result.stdout, 'nya\n')
      assert.equal(await readFile(join(directory, 'cat.txt'), 'utf8'), 'meow')
    }
  }
})

const needsTerminal = { skip: (process.platform !== 'linux' || spawnSync('script', ['--version']).error) && 'needs a real terminal', timeout: 60_000 }

// Runs a script with `open` in it at a terminal of its own, does `leave` at the question, and waits for the file.
async function openAtTerminal(t, script, leave, nodeArgs = []) {
  const server = await noteServer(t, note('nya', [file('cat.txt', 'meow')]))
  const directory = await temporaryDirectory(t)
  // `script` opens the terminal, and takes it along when it is killed. It runs the line in the shell of the user.
  const screen = spawn('script', ['-qc', script(`'${process.execPath}' '${resolve('dist/cli.js')}' open '${server.link}' > note.txt`), '/dev/null'], { cwd: directory, stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, SHELL: '/bin/sh', NODE_OPTIONS: nodeArgs.join(' ') } })
  const closed = once(screen, 'close')
  let shown = ''
  screen.stdout.on('data', (chunk) => {
    const asked = shown.includes('Which files should be saved?')
    shown += chunk
    if (!asked && shown.includes('Which files should be saved?')) leave(screen)
  })
  await closed
  const contents = (name) => readFile(join(directory, name), 'utf8').catch(() => undefined)
  for (let tries = 0; tries < 200 && (await contents('cat.txt')) !== 'meow'; tries += 1) await sleep(50)
  assert.equal(await contents('cat.txt'), 'meow', shown)
  assert.equal(await contents('note.txt'), 'nya\n')
  return { contents, shown }
}
const pressCtrlC = (screen) => screen.stdin.write('\u0003')

test('Ctrl-C at the question and closing the terminal save every file and end the script', needsTerminal, async (t) => {
  for (const leave of [pressCtrlC, (screen) => screen.kill('SIGKILL')]) {
    const { contents } = await openAtTerminal(t, (open) => `${open}; echo > next`, leave)
    assert.equal(await contents('next'), undefined)
  }
})

// A program that does not wait for the command could end it, or take the terminal away from it.
test('others hear of Ctrl-C at the question only when every file is saved', needsTerminal, async (t) => {
  const program = `
    process.on("SIGINT", () => require("node:fs").copyFileSync("cat.txt", "heard"))
    require("node:child_process").spawn(process.argv[1], { shell: true, stdio: "inherit" })
  `
  const { contents } = await openAtTerminal(t, (open) => `'${process.execPath}' -e '${program}' "${open}"`, pressCtrlC, slowDisk)
  assert.equal(await contents('heard'), 'meow')
})

// If only the command stopped, the script that waits for it would keep the terminal, and no key would do anything.
test('Ctrl-Z at the question stops the script as well, and both go on', needsTerminal, async (t) => {
  const { contents } = await openAtTerminal(t, (open) => `set -m; sh -c "${open}; echo > next"; echo > back; fg`, (screen) => screen.stdin.write('\u001a\r'))
  assert.equal(await contents('back'), '\n')
  assert.equal(await contents('next'), '\n')
})

// The terminal stops whoever wants to read single keys from the background, as behind `timeout` in a script.
test('open in the background saves every file without a question', needsTerminal, async (t) => {
  const { shown } = await openAtTerminal(t, (open) => `set -m; ${open} & wait`, () => {})
  assert.match(shown, /^Nobody was asked/m)
})

test('no way out of the question costs a file, and after Ctrl-C the status says so', { timeout: 60_000 }, async (t) => {
  const asked = terminal('stdin', 'stdout', 'stderr')
  for (const [name, code, options] of [
    ['Ctrl-C', INTERRUPTED, { nodeArgs: asked, input: '\u0003' }],
    ['Ctrl-D', 0, { nodeArgs: asked, input: '\u0004' }],
    ['a terminal that fails', 0, { input: null, nodeArgs: [...asked, ...failingTerminal] }],
    ['a terminal that is gone by then', 0, { nodeArgs: asked, onStart: ({ stderr }) => stderr.destroy() }],
    // Asked after a signal has come, the question would never let go of the terminal.
    ['kill just before it', 0, { input: null, nodeArgs: [...asked, ...signalWhileLoading('@inquirer/checkbox', 'SIGTERM')], onStart: (child) => setTimeout(() => child.kill('SIGKILL'), 10_000).unref() }],
  ]) {
    const server = await noteServer(t, note('nya', [file('cat.txt', 'meow')]))
    const directory = await temporaryDirectory(t)
    const result = await runCli(['open', server.link], { cwd: directory, ...options })
    assert.deepEqual([result.code, result.stdout], [code, 'nya\n'], `${name}: ${result.stderr}`)
    assert.equal(await readFile(join(directory, 'cat.txt'), 'utf8'), 'meow', name)
  }
})

// Some programs read only once. Of a text that the pipe does not take at once, a little goes ahead, to
// tell a reader that has seen enough from one that was gone.
test('a text goes out in one piece if a pipe takes it at once', async (t) => {
  const gone = Object.assign(new Error('EPIPE: broken pipe, write'), { code: 'EPIPE' })
  // Takes as many pieces as it is told, and is gone then.
  const reader = (pieces, taken = []) => ({ taken, on() {}, off() {}, write: (piece, done) => done(taken.length < pieces ? void taken.push(piece) : gone) })
  const told = t.mock.method(console, 'error', () => {})
  const before = Object.getOwnPropertyDescriptor(process.stderr, 'isTTY')
  t.after(() => before ? Object.defineProperty(process.stderr, 'isTTY', before) : delete process.stderr.isTTY)
  for (const [isTTY, size, pieces] of [
    [false, 3, [3]],
    [true, 4_096, [4_096]],
    [false, 65_536, [65_536]],
    // A pipe of cmd.exe takes 4 kB, and whoever leaves `more` there does not want the whole text on the screen.
    [true, 65_536, process.platform === 'win32' ? [1_024, 64_512] : [65_536]],
    [false, 65_537, [1_024, 64_513]],
  ]) {
    Object.defineProperty(process.stderr, 'isTTY', { configurable: true, value: isTTY })
    const all = reader(2)
    await writeNoteText('n'.repeat(size), true, all)
    assert.deepEqual(all.taken.map((piece) => piece.length), pieces, `${size}, ${isTTY}`)
    if (pieces.length === 2) await writeNoteText('n'.repeat(size), true, reader(1))
    assert.equal(told.mock.callCount(), 0)
    await assert.rejects(writeNoteText('n'.repeat(size), true, reader(0)), /could not write the note text/)
    assert.equal(told.mock.callCount(), 1)
    told.mock.resetCalls()
  }
  const cats = `n${'\u{1f431}'.repeat(20_000)}`
  const all = reader(2)
  await writeNoteText(cats, true, all)
  assert.deepEqual(all.taken.map((piece) => piece.length), [1_023, 38_978])
  assert.equal(all.taken.join(''), cats)
})

test('a text whose reader was gone before it goes to stderr', async (t) => {
  const server = await noteServer(t, note('nya', [file('cat.txt', 'meow')]))
  const directory = await temporaryDirectory(t)
  const result = await runCli(['open', server.link], { cwd: directory, onStart: ({ stdout }) => stdout.destroy() })
  assert.equal(result.code, 1)
  assert.match(result.stderr, /^nya$/m)
  assert.match(result.stderr, /^could not write the note text to standard output/m)
  assert.equal(await readFile(join(directory, 'cat.txt'), 'utf8'), 'meow')
})

test('a reader that stops early, or ends the command, does not stop the files from being saved', async (t) => {
  for (const [stop, code] of [[({ stdout }) => stdout.destroy(), 0], [(child) => child.kill('SIGKILL'), 'SIGKILL']]) {
    for (const text of ['nya', 'nya\n'.repeat(500_000)]) {
      const server = await noteServer(t, note(text, [file('cat.txt', 'meow')]))
      const directory = await temporaryDirectory(t)
      const result = await runCli(['open', server.link], { cwd: directory, onStart: (child) => child.stdout.once('data', () => stop(child)) })
      assert.equal(result.code, code)
      assert.equal(await readFile(join(directory, 'cat.txt'), 'utf8'), 'meow')
    }
  }
})

// At each of these lines something can end the command: a question that nobody answers, and in Windows
// PowerShell any line on a redirected standard error. So the text has to be out before, or come next.
test('the text is safe before anything is asked, and before anything is told that can end the command', async (t) => {
  const told = (line) => ['stderr', line, true]
  const unasked = told('Nobody was asked which files to save, so all of them are saved, as with --all.\n')
  const unanswered = told('The question was not answered, so all files are saved.\n')
  const saved = told('Saved: cat.txt\n')
  for (const [name, stdout, terminals, expected] of [
    ['a terminal', 'pipe', ['stdin', 'stdout', 'stderr'], [['stdout', 'nya\n', false], 'question', unanswered, saved]],
    ['a file, from a terminal', 'file', ['stdin', 'stderr'], [['stdout', 'nya\n', false], 'question', unanswered, saved]],
    ['a pager in a terminal', 'pipe', ['stdin', 'stderr'], [unasked, saved, ['stdout', 'nya\n', true]]],
    ['a script that keeps the text', 'file', [], [['stdout', 'nya\n', false], unasked, saved]],
    ['a script that reads the text', 'pipe', [], [['stdout', 'nya\n', true], unasked, saved]],
  ]) {
    const server = await noteServer(t, note('nya', [file('cat.txt', 'meow')]))
    const directory = await temporaryDirectory(t)
    const output = await open(join(directory, 'output'), 'w')
    const result = await runCli(['open', server.link], {
      cwd: directory,
      nodeArgs: [...(terminals.length > 0 ? terminal(...terminals) : []), ...recording],
      stdio: ['pipe', stdout === 'file' ? output.fd : 'pipe', 'pipe'],
    })
    await output.close()
    assert.equal(result.code, 0, result.stderr)
    assert.equal(stdout === 'file' ? await readFile(join(directory, 'output'), 'utf8') : result.stdout, 'nya\n', name)
    const order = (await readFile(join(directory, 'order'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line))
    assert.ok(expected.includes('question') === order.some(([, line]) => line.includes('Which files should be saved?')), name)
    // The files appear between the lines about them, and the question redraws itself.
    const steps = order.filter(([stream, line]) => stream === 'stdout' || /^(Nobody|The question|Saved)/.test(line)).map(([stream, line, exists]) => [stream, line, stream === 'stderr' || exists])
    assert.deepEqual(steps, expected.filter((step) => step !== 'question'), name)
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

test('a text that the disk takes only in part goes to stderr as a whole', { skip: process.platform === 'win32' && 'Windows refuses such a write altogether' }, async (t) => {
  const text = 'nya\n'.repeat(5_000)
  const server = await noteServer(t, note(text, [file('cat.txt', 'meow')]))
  const directory = await temporaryDirectory(t)
  // Files may not grow beyond eight blocks here, which has the effect of a disk that is nearly full.
  const result = await run('sh', ['-c', 'ulimit -f 8 && exec "$@" > note.txt', 'sh', process.execPath, resolve('dist/cli.js'), 'open', server.link], { cwd: directory })
  assert.equal(result.code, 1)
  assert.ok(result.stderr.startsWith(text))
  assert.match(result.stderr, /^could not write the note text to standard output/m)
  assert.ok(text.startsWith(await readFile(join(directory, 'note.txt'), 'utf8')))
  assert.equal(await readFile(join(directory, 'cat.txt'), 'utf8'), 'meow')
})

// Saves a file that `directory` cannot take, and returns where the error says that it is.
async function savedElsewhere(t, reason, directory) {
  const error = await saveFiles(note('', [file('cat.txt', 'meow')]), true, directory).then(() => assert.fail('it was saved'), (cause) => cause)
  const [, path] = new RegExp(`^could not save cat\\.txt \\(${reason}.*; it is now (.*)\\)$`).exec(error.message)
  t.after(() => rm(dirname(path), { recursive: true }))
  assert.equal(dirname(dirname(path)), tmpdir())
  assert.equal(await readFile(path, 'utf8'), 'meow')
}

test('a file that cannot be finished is removed, and kept in a temporary directory instead', async (t) => {
  const directory = await temporaryDirectory(t)
  await fillDisk(t, 1)
  await savedElsewhere(t, 'ENOSPC', directory)
  assert.deepEqual(await readdir(directory), [])
})

test('files are kept even when the current directory is gone', async (t) => {
  t.mock.method(process, 'cwd', () => { throw new Error('ENOENT: no such file or directory, uv_cwd') })
  await savedElsewhere(t, 'ENOENT')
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
