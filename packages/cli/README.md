# Nyanbin CLI

The Nyanbin CLI creates, reveals, and deletes Nyanbin v1 notes. Encryption and decryption happen locally. The browser-safe shared package uses Web Crypto and has no Node-only imports.

## Install

The CLI is published as a versioned GitHub release asset, not in the npm registry:

```sh
NYANBIN_VERSION=1.8.0
curl --fail --location --output "nyanbin-${NYANBIN_VERSION}.tgz" \
  "https://github.com/feelmypain/nyanbin/releases/download/v${NYANBIN_VERSION}/nyanbin-${NYANBIN_VERSION}.tgz"
npm install --global "./nyanbin-${NYANBIN_VERSION}.tgz"
nyanbin --help
```

Node.js 22 or newer is required. The default server is the official instance at `https://nyan.ist`; select a self-hosted server with `--server` or `NYANBIN_SERVER`.

## Create

```sh
nyanbin create text 'hello'
nyanbin create text '# hello' --format markdown --expires 1h --max-reads 3
nyanbin create text 'read me often' --max-reads unlimited
nyanbin create text - < notes.md
nyanbin create text -- '- a text that starts with a dash'
nyanbin create text 'attached' --file photo.png --file notes.txt
nyanbin create file report.pdf photo.png --expires 7d
printf '%s' 'correct horse' | nyanbin create text 'secret' --password-stdin
nyanbin create text 'secret' --password 'correct horse'
```

Durations are positive seconds, or use `s`, `m`, `h`, or `d`. A lifetime above the server's limit is refused, not shortened. The expiry time that the server returns is authenticated by the encrypted envelope. `--max-reads` takes a number, or `0` or `unlimited` for a note that ends only when it expires; without it, the server's default applies.

Quote a text that contains spaces: no command accepts more arguments than it needs. `create text -` reads the text from standard input, exactly as it arrives. A text that starts with a dash needs `--` before it.

`--password` and `--password-stdin` are mutually exclusive. Standard input is read only for `--password-stdin` and for `create text -`, which cannot be combined, and the command waits for EOF rather than guessing whether input will arrive. From a password, one final LF, CRLF, or CR line ending is removed, and so is one leading UTF-8 byte order mark, which Windows PowerShell 5.1 adds to text it pipes; every other character, including spaces, tabs, earlier line endings, and Unicode, is part of the password. The web app's password field cannot enter a line ending, so only the CLI can open a note whose password has one inside. An empty result is rejected. Do not type `--password-stdin` at an interactive terminal; pipe it from a secret source.

Standard input must be UTF-8; anything else is refused before anything is sent. On Windows, the shell decides how it encodes what it pipes. In cmd.exe, run `chcp 65001` first. [Windows PowerShell 5.1](#windows-powershell-51) needs a setting as well.

Attachments are opened without following symbolic links, then checked and read through that same file descriptor. Windows cannot open a file that way, so there the path is checked first: links and anything but a regular file are refused, and the file that was opened must have the same volume and file ID as the path that was checked. Not every name is accepted for an attachment: it may contain ordinary Unicode, but no slashes, colons, control or text direction characters, must not start or end with a dot or a space, must not be a Windows device name, and takes at most 255 bytes. A file whose own name breaks one of these rules is attached under a similar one, such as `_env` for `.env`, and a second file with the same name under a numbered one, such as `report-2.txt`. A note over the server's size limit is refused before any of its files is read, and the error names its largest part. An error about a file that does not exist gives its position instead of repeating what you typed, which may have been a secret in the wrong place.

Successful creation prints two stable lines on standard output:

```text
Note: https://self-hosted.example/note/0123456789abcdefghijklmnopqrstuv#base64url-secret
Delete token: base64url-creator-capability
```

The fragment contains the random 32-byte link secret and is never sent to the server. A password-protected note prints a bare URL with no fragment: the password alone derives its key. Store the delete token separately; it cannot be recovered and is not part of the shared note URL.

If standard error is a terminal, `create` also says there when the note expires and how often it can be revealed, which files got another name, and when a password has a line ending inside. A script finds only errors there.

The link exists nowhere else, so `create` prints both lines whenever the note may exist. If the server's confirmation gets lost, it asks the server whether the note is there, and sends the note once more if it is not; the server never stores a note twice. If that stays unknown, or if Ctrl-C or `SIGTERM` comes while the server stores the note, the error follows the two lines, and the exit status is 1, or after Ctrl-C [another one](#ctrl-c-and-closed-terminals). If standard output cannot be written, both lines go to standard error, and the exit status is 1 as well.

## Reveal and delete

```sh
nyanbin open 'https://self-hosted.example/note/ID#SECRET'
printf '%s' 'correct horse' | nyanbin open 'https://self-hosted.example/note/ID' --password-stdin --all
nyanbin open 'https://self-hosted.example/note/ID' --password 'correct horse' --all
nyanbin open 'https://self-hosted.example/note/ID#SECRET' --raw
nyanbin open 'https://self-hosted.example/s/123456' --password 'correct horse'
nyanbin delete 'https://self-hosted.example/note/ID#SECRET' --delete-token 'TOKEN'
```

`open` and `delete` take note links and the short links of the web app. A query string that a chat or mail program added to a link is ignored.

Reveal is an explicit consuming action. Before it, `open` asks the passive info endpoint, which consumes nothing, and refuses a password-protected note when no password was given, and any other note when its link has no secret. A wrong password or a damaged link is only found out after the server has consumed the read, because it consumes atomically before local decryption; the error then says so. If the answer to the reveal gets lost, or if Ctrl-C or `SIGTERM` ends the request, the error says that the read may have been used. A password passed for a note that only needs its link secret does no harm: the note still opens. The password is the only key of a password-protected note; links created by v1.4.0 needed both the link secret and the password, and still open with both. When the server is rate limiting, the error says how long to wait.

By default, decrypted note text is terminal-safe: terminal and bidirectional control characters are printed as visible escapes, except for tabs and line endings. `--raw` writes note text verbatim with no added final newline and should be used only when the destination is trusted (for example, a pipe to a file). Only note text goes to standard output. `Saved:` lines and every other status message go to standard error, so `nyanbin open URL --raw --all > note.txt` captures the text alone. If standard output cannot be written, or if the program that should read it is gone before the text begins, the text goes to standard error and the exit status is 1, or [another one](#ctrl-c-and-closed-terminals) after Ctrl-C.

In a terminal or a file, the text comes first and the attachments after it. Through a pipe, every attachment is saved before the text is written, so a reader that stops early, as in `nyanbin open URL | head`, does not cost them, and is no error. On Windows, a text of 4 to 64 kB can then still go to standard error if that is redirected, with the exit status 1. The `Saved:` lines still follow the text there, unless standard error is a terminal.

Without `--all`, `open` asks which attachments to save. The question needs a terminal as standard input and as standard error, where it is drawn, and a terminal or a file as standard output. Otherwise, as in a pipeline or a scheduled job, `open` saves every attachment just as `--all` does and says so. On Linux it also does so in the background, where the terminal would stop it, such as behind `timeout` in a script. The note is already revealed at that point, so leaving the question saves every attachment too, whether with Ctrl-C, with Ctrl-D, or by closing the terminal. Choosing none is no error. Attachment files are created with exclusive, no-follow semantics. Existing files and symbolic links are never overwritten; collisions receive a numbered name. On Windows any existing entry, a junction included, counts as taken, and a name with characters Windows refuses (`"`, `*`, `<`, `>`, `?`, `|`) is saved with `_` in their place. A file that cannot be saved in the current directory goes to a new directory under the system's temporary directory. The error says where it is, and the exit status is 1, because it is not where you wanted it. The other files are saved all the same. A file that was written only in part is removed.

A request fails when the server is silent for 120 seconds, not when a transfer takes long. `fetch` does not report the progress of an upload, so an upload is given its time in advance, counted at 64 kbit/s.

## Ctrl-C and closed terminals

A revealed note and the link of a new one exist nowhere but in the command that has them. From the moment they may exist, Ctrl-C and `SIGTERM` end only the request under way, and the command still hands over what it has. Closing the terminal ends nothing, except an upload whose link does not go to a file. Windows ends every command a few seconds after its window was closed, finished or not.

After Ctrl-C the command ends as any other does: of `SIGINT` on Linux and macOS, with the status `0xC000013A` on Windows. Once everything is saved, a loop or a script around it ends as well, together with what else that script has running, such as another `open` in the background. There are three exceptions. A program in between that keeps the signal to itself, as `sudo`, `su`, `timeout`, `docker run` and `ssh` do, lets a script go on. In a batch file, cmd.exe asks first. And at the question which attachments to save, Ctrl-C is a key that PowerShell and Git Bash on Windows do not see, so they go on with the next command. Ctrl-D leaves the question without ending a script.

Ctrl-C and a closed terminal also end most programs that read from a pipe. What was on its way to such a program is lost with it. A text that was not yet goes to standard error, and is lost as well if that was the terminal that closed.

## Windows PowerShell 5.1

The PowerShell that comes with Windows changes text on its way to a program and back, and Nyanbin cannot notice. These two lines keep every character of a text that goes through a pipe, although PowerShell still adds a line ending to it:

```powershell
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
```

They do not help with arguments. A double quote inside one is lost, so `nyanbin create text '{"a": 1}'` stores `{a: 1}`, and a password with a double quote becomes a different one. Pipe such a text or password instead, with `create text -` or `--password-stdin`.

With `$ErrorActionPreference = 'Stop'` and a redirected standard error, such as `2>$null` or a background job, PowerShell 5.1 ends the script at the first line that a program writes there, even if the program succeeds. In `$text = nyanbin open URL 2>$null`, `$text` then stays empty although the note was revealed. Leave standard error alone, or set `$ErrorActionPreference = 'Continue'` for this command, and check `$LASTEXITCODE`.

## Shared API

Browser and Node consumers can import `nyanbin/shared`, `nyanbin/shared/api`, or `nyanbin/shared/protocol`. The package contains ES modules only; `require()` can load them from Node.js 22.12 on. The exported `API` client calls the origin that served the page; anywhere else, including Node, build one with `createAPI({ server: 'https://self-hosted.example' })`, or its requests fail with `INVALID_LINK`. `createAPI` also takes `timeoutMs`, the longest silence of the server rather than the length of a request, and `signal`, which ends the client's requests. A request that had not been sent yet then fails with `INTERRUPTED`.

`sealNote(payload, { expiresIn, maxReads?, password? }, api)` creates a note in one call and returns `{ id, url, deleteToken, lifecycle, passwordProtected }`. It throws an `UnconfirmedNoteError` when nobody can say whether the server stored the note; the error carries the same details in `note`. Its `retry()` asks the server again, sends the note once more if it is not there, and ends like `sealNote`. After any other error, the note is not stored. The v1 flow behind it is:

1. `API.reserve({ expiresIn, maxReads? })` returns `{ id, deleteToken, lifecycle }`. `maxReads: 0` asks for a note without a read limit.
2. `encryptPayload` authenticates protocol, id, and the exact reserved lifecycle. It keys a note by its password alone if there is one, and then does not use `secret`.
3. Hash the delete token with `hashDeleteToken`, then `API.commit(id, request)`.
4. `API.info(id)` is passive; `API.reveal(id)` consumes atomically.
5. `decryptPayload` validates and authenticates the closed v1 envelope.
6. `API.deleteNote(id, deleteToken)` sends the capability in a JSON body, never a query string.

A failed request throws a `NyanbinError`. Its `uncertain` is true when the request may have taken effect all the same, because the answer got lost or could not be read.

`parseEnvelopeHeader` checks a whole envelope as `parseEnvelope` does, with the same errors, but decodes only its 73-byte header; `validateBase64Url` checks canonical base64url and returns the decoded length without decoding.

The encrypted private manifest contains text format, text, filenames, MIME hints, sizes, and attachment bytes. The server receives the encrypted envelope, the note's expiry and read limit, whether it has a password, and the SHA-256 hash of its delete token. It creates that token when it reserves the note, but does not keep it.

Cryptgeon foundation copyright and MIT attribution are preserved in the repository license notices.
