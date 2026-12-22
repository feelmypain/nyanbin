/** Standard input, or anything else that yields its bytes. */
export type Input = AsyncIterable<Uint8Array | string> & { isTTY?: boolean }

// Bytes that are not UTF-8 would turn into replacement characters, and the
// result would be something nobody typed. `advice` says what to do instead.
async function readText(input: Input, advice: string): Promise<string> {
  const chunks: Uint8Array[] = []
  for await (const chunk of input) chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks))
  } catch (cause) {
    throw new Error(`standard input is not valid UTF-8; ${advice}`, { cause })
  }
}

/** The password on standard input: every character but one byte order mark before it and one line ending after it. */
export async function getStdin(input: Input = process.stdin): Promise<string> {
  if (input.isTTY) throw new Error('--password-stdin requires piped standard input')
  const password = await readText(input, 'the password must be sent as UTF-8, and nothing was sent to the server')
  // Windows PowerShell 5.1 starts text it pipes to a program with a UTF-8 byte
  // order mark, which would otherwise become the first password character.
  return password.replace(/^\uFEFF/, '').replace(/(?:\r\n|\n|\r)$/, '')
}

/** The note text on standard input, exactly as it arrives. */
export async function getStdinText(input: Input = process.stdin): Promise<string> {
  if (input.isTTY) console.error('Type the text, then end it with Ctrl-D on a new line (on Windows: Ctrl-Z, then Enter).')
  return readText(input, 'to keep its bytes as they are, attach it as a file')
}
