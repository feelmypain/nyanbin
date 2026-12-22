/** What ends a command from outside: a closed terminal, Ctrl-C, and `kill` or `timeout`. */
export const END_SIGNALS = ['SIGHUP', 'SIGINT', 'SIGTERM'] as const

/**
 * Lets the command finish once it holds what exists nowhere else: a revealed note, or the link of a new
 * one. From then on Ctrl-C and `kill` end only the request under way, by way of `interrupt`, however
 * often they come. A closed terminal, which sends its signal more than once, ends nothing: the output
 * can still be a file.
 */
export function finishRegardless(interrupt: AbortController): void {
  for (const signal of END_SIGNALS) process.on(signal, () => { if (signal !== 'SIGHUP') interrupt.abort(signal) })
  // Nothing can be told on a closed terminal, and an error that nobody listens to ends the process.
  process.stderr.on('error', () => {})
  // A shell ends a loop at Ctrl-C only if the command in it ended of that signal. Windows knows no such end.
  process.once('exit', () => {
    if (interrupt.signal.reason !== 'SIGINT' || process.platform === 'win32') return
    process.removeAllListeners('SIGINT')
    process.kill(process.pid, 'SIGINT')
  })
}
