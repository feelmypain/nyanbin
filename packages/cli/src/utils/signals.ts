import { fstatSync, readFileSync } from 'node:fs'
import { isatty } from 'node:tty'

/** What ends a command from outside: a closed terminal, Ctrl-C, and `kill` or `timeout`. */
export const END_SIGNALS = ['SIGHUP', 'SIGINT', 'SIGTERM'] as const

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
 * Passes on a Ctrl-C that came as a mere key, as it does while the question reads single keys. Without
 * this, a script would go on with its next command. Whoever hears of it may end this process or take
 * its terminal away. So this is for when the files are safe, and the others hear of it at the very end.
 */
export function passOnInterrupt(): void {
  const known = interrupted === 'everybody'
  process.emit('SIGINT', 'SIGINT')
  if (!known && placeAtTerminal() !== 'apart') interrupted = 'process'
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
