import { fstatSync, readFileSync } from 'node:fs'
import { isatty } from 'node:tty'

import { errorMessage } from './utils.js'

/** What ends a command from outside: a closed terminal, Ctrl-C, and `kill` or `timeout`. */
const END_SIGNALS = ['SIGHUP', 'SIGINT', 'SIGTERM'] as const

/** The exit status of a program that Ctrl-C ended, in the words of Windows or of a Unix shell. */
const INTERRUPTED_STATUS = process.platform === 'win32' ? 0xc000013a | 0 : 130

/**
 * Where this process stands at the terminal it reads from:
 * - `front`: Ctrl-C there reaches it, and all that was started with it.
 * - `behind`: another command is in front, and the terminal stops this one if it wants single keys.
 * - `apart`: the terminal belongs to another session, or only passes for one.
 *
 * Only Linux tells. Elsewhere a command counts as in front.
 */
export function placeAtTerminal(): 'front' | 'behind' | 'apart' {
  if (!isatty(0)) return 'apart'
  try {
    // Behind the name in brackets: state, parent, group, session, terminal, and the group in front of that.
    const [, , group, , terminal, front] = readFileSync('/proc/self/stat', 'latin1').replace(/^[^]*\) /, '').split(' ')
    const { rdev } = fstatSync(0)
    // Device 5 is the terminal of whoever opens it, as /dev/tty.
    if (terminal === '0' || (rdev !== Number(terminal) && rdev >> 8 !== 5)) return 'apart'
    return group === front ? 'front' : 'behind'
  } catch {
    return 'front'
  }
}

/** Who has heard of Ctrl-C: `nobody`, because it was not pressed, only this `process`, or `everybody` in front of the terminal. */
let interrupted: 'nobody' | 'process' | 'everybody' = 'nobody'

/**
 * Finishes `work` before a signal can end this process. The signal aborts `left` at once. A program that
 * uses this library and does not listen to it ends of it when the work is done.
 *
 * `work` calls `pressed` for a Ctrl-C that came as a mere key, as it does while the question reads single
 * keys. Without passing that on, a script would go on with its next command. Whoever hears of it may end
 * this process or take its terminal away. So this process hears of it when the work is done, and the
 * others at the very end.
 */
export async function deferSignals<T>(work: (left: AbortController, pressed: () => void) => Promise<T>): Promise<T> {
  const left = new AbortController()
  const came = new Set<NodeJS.Signals>()
  let key = false
  const defer = (signal: NodeJS.Signals) => {
    came.add(signal)
    left.abort()
  }
  const unheard = END_SIGNALS.filter((signal) => process.listenerCount(signal) === 0)
  // Not once(): the question brings a listener of its own, which ends the process if it is the only one left.
  for (const signal of END_SIGNALS) process.on(signal, defer)
  const done = work(left, () => { key = true })
  await done.catch(() => {})
  for (const signal of END_SIGNALS) process.off(signal, defer)

  const end = async (signal: NodeJS.Signals, target = process.pid) => {
    // Nobody else would tell it any more.
    await done.catch((error: unknown) => console.error(errorMessage(error)))
    if (process.platform !== 'win32') process.kill(target, signal)
    // Windows cannot send any, and the first process of a container does not end of its own.
    process.exit(INTERRUPTED_STATUS)
  }
  if (key) {
    const known = interrupted === 'everybody'
    const apart = placeAtTerminal() === 'apart'
    if (!process.emit('SIGINT', 'SIGINT')) await end('SIGINT', apart ? process.pid : 0)
    if (!known && !apart) interrupted = 'process'
  }
  for (const signal of unheard) if (came.has(signal)) await end(signal)
  return done
}

/**
 * Lets the command finish once it holds what exists nowhere else: a revealed note, or the link of a new
 * one. From then on Ctrl-C and `kill` end only the request under way, by way of `interrupt`, however
 * often they come. A closed terminal, which sends its signal more than once, does so only if
 * `needsTerminal` says that the output is of no use without it.
 */
export function finishRegardless(interrupt: AbortController, needsTerminal = false): void {
  for (const signal of END_SIGNALS) {
    process.on(signal, () => {
      if (signal === 'SIGINT') interrupted = 'everybody'
      if (signal !== 'SIGHUP' || needsTerminal) interrupt.abort(signal)
    })
  }
  // Nothing can be told on a closed terminal, and an error that nobody listens to ends the process.
  process.stderr.on('error', () => {})
  // A shell ends a loop at Ctrl-C only if the command in it ended of that. Windows lets no program
  // interrupt others, and there the exit status ends a loop.
  process.once('exit', () => {
    if (interrupted === 'nobody') return
    process.exitCode = INTERRUPTED_STATUS
    if (process.platform === 'win32') return
    process.removeAllListeners('SIGINT')
    process.kill(interrupted === 'process' ? 0 : process.pid, 'SIGINT')
  })
}
