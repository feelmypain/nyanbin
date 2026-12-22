import { isatty } from 'node:tty'

/** What ends a command from outside: a closed terminal, Ctrl-C, and `kill` or `timeout`. */
export const END_SIGNALS = ['SIGHUP', 'SIGINT', 'SIGTERM'] as const

/** The exit status of a program that Ctrl-C ended, in the words of Windows or of a Unix shell. */
const INTERRUPTED_STATUS = process.platform === 'win32' ? 0xc000013a | 0 : 130

/**
 * Does what a terminal does at Ctrl-C, which is a mere key while a program reads single keys:
 * interrupts all that runs in the foreground, or a script would go on with its next command.
 * Windows lets no program do that, and there the exit status ends a script. An input that only
 * passes for a terminal interrupts nobody else.
 */
export function interruptForeground(): void {
  if (process.platform !== 'win32' && isatty(0)) process.kill(0, 'SIGINT')
  else process.emit('SIGINT', 'SIGINT')
}

/**
 * Lets the command finish once it holds what exists nowhere else: a revealed note, or the link of a new
 * one. From then on Ctrl-C and `kill` end only the request under way, by way of `interrupt`, however
 * often they come. A closed terminal, which sends its signal more than once, does so only if
 * `needsTerminal` says that the output is of no use without it.
 */
export function finishRegardless(interrupt: AbortController, needsTerminal = false): void {
  for (const signal of END_SIGNALS) process.on(signal, () => { if (signal !== 'SIGHUP' || needsTerminal) interrupt.abort(signal) })
  // Nothing can be told on a closed terminal, and an error that nobody listens to ends the process.
  process.stderr.on('error', () => {})
  // A shell ends a loop at Ctrl-C only if the command in it ended of that.
  process.once('exit', () => {
    if (interrupt.signal.reason !== 'SIGINT') return
    process.exitCode = INTERRUPTED_STATUS
    if (process.platform === 'win32') return
    process.removeAllListeners('SIGINT')
    process.kill(process.pid, 'SIGINT')
  })
}
