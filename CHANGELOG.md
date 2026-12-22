# Changelog

All notable changes to Nyanbin are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.8.0] - 2026-12-22

### Upgrade notes

- **The CLI refuses arguments it has no use for.** `nyanbin create text meet at 10` used to send only `meet`, and `nyanbin delete URL1 URL2` deleted only the first note. Both now fail. Put quotes around a text that contains spaces.
- **`nyanbin create` can print its two lines and still exit with 1.** It does so when nobody can say whether the server stored the note. A script should check the exit status as well as the output.
- **The CLI package contains ES modules only.** The command is `dist/cli.js`; `dist/cli.cjs` and the other CommonJS files are gone. `require('nyanbin')` works from Node.js 22.12 on.
- **`timeoutMs` of `createAPI` limits the server's silence, not the length of a request.** An upload gets time for its size on top, counted at 64 kbit/s.
- **The nginx example takes request bodies of 2 MB instead of 11 MB.** That fits the default `NYANBIN_MAX_ENVELOPE_BYTES`. With a higher one, raise `client_max_body_size` to 4/3 of it plus 4 KiB.
- **Taking over the new Compose file of the nginx or the Traefik example deletes all notes once.** Their Valkey service changed, so Compose recreates it. The main `docker-compose.yaml` leaves Valkey as it is, unless you had set `VALKEY_TMPFS_SIZE`, which is gone: nothing was ever written there.
- **Restart the server after you replace a file in `NYANBIN_FRONTEND_PATH`.** It now reads the web app once, when it starts. The container image brings its own files, so there this concerns only what you mount into it, such as a logo.
- **A `*` inside an origin of `NYANBIN_CORS_ORIGINS` stops the start.** `https://*.example.com` used to be accepted and never matched. List every origin, or use `*` alone for all of them.

### Added

- CLI: `open` and `delete` take the short links of the web app (`/s/123456`), and ignore a query string that a chat or mail program added to a link.
- CLI: `create text -` reads the text from standard input, exactly as it arrives.
- CLI: `--max-reads 0` and `--max-reads unlimited` create a note that ends only when it expires.
- CLI: in a terminal, `create` says when the note expires and how often it can be revealed.
- Client library: `sealNote` creates a note in one call. If nobody can say whether the server stored it, it throws an `UnconfirmedNoteError` that carries the link and the delete token. Its `retry()` finds out.
- Client library: `createAPI` takes a `signal` that ends its requests. One that had not been sent yet fails with `INTERRUPTED`.
- Web: unknown addresses have a page of their own, in the visitor's language.
- Server: `nyanbin-admin stats` shows the storage budget and how much of it is used, whether the stored notes have been measured since the start, and the busiest clients of each operation. Requests refused by the limit for all clients together are counted apart, as `<operation>_limited_global`.
- Server: a warning at the start says when `NYANBIN_BUCKET_BYTES_PER_HOUR` or `NYANBIN_STORAGE_BUDGET_BYTES` cannot hold one envelope of the largest size, and how large it has to be.

### Fixed

- Web: a mistyped password or a damaged link no longer costs the note. The encrypted copy stays in the tab, and the password or the link can be entered again.
- Web: a complete link pasted into a tab that shows the same note without its secret is taken in. It used to be ignored, and revealing then burned the note.
- Web: a password edited while its reveal was running replaced the one that had been submitted.
- Web and CLI: when the server's answer to an upload got lost, the note was stored and its link was gone. The client now asks whether the note is there, and sends it once more if it is not. If that stays unknown, it shows the link together with the error. The web app then also keeps the draft, and "Check again" settles it in the same way.
- Web: a page without HTTPS cannot decrypt, and says so before the reveal instead of after it.
- Web: leaving asks first while a note is being created or revealed, and before "Create another note" drops a link that was never copied. When a note was opened with its last reveal, the page says that it holds the only copy, and every link away from it asks. Closing or reloading the tab, or going back to another site, asks only while one of its attachments has been neither saved nor looked at. A draft survives a look at another page.
- Web: the skip link moved the address from the note's secret to `#main`.
- Web: a note counts as gone only when the server says so. Any 404, such as one from a proxy, used to end the page for good.
- Web: a note without a reveal limit no longer claims that a reveal was used up.
- Web: an attachment that cannot be read, such as a folder, is left out and named when it is added. It used to fail when the note was created, without a name.
- Web: text pasted from an office program is taken as text, not as a picture of it, and a picture can be pasted with no field in focus.
- Web: a short-link lookup no longer takes over the page after the visitor has moved on. It says when to try again, and when short links are paused.
- Web: a failed revocation says so and can be repeated, and one whose answer got lost is settled by asking again. The result page notices when its note is gone.
- Web: a language file that failed to load once can be loaded again. Browsers in Hong Kong and Macau get traditional Chinese.
- Web: if the server's limits were lowered while the page was open, the form takes the new ones and says so. Expiry labels are exact, and the server's maximum is among the choices.
- Web: "not configured" on the imprint page needs the server to say so. Error messages go away with their cause and follow the language.
- Web: Markdown shows a code fence that is written on one line, which it used to hide. A closing fence with text behind it no longer ends the block, a fence of four backticks can hold one of three, and `- - -` and `* * *` are rules instead of list items.
- Web: every outcome is announced to screen readers and takes the focus. The text formats can be chosen with the arrow keys, and Firefox no longer shows SvelteKit's hidden page announcement.
- Web: the theme menu and the footer stay inside the window at every width.
- CLI: `create` lost the link of a stored note when Ctrl-C, `SIGTERM` or a closed terminal ended the upload. It now prints the link and the delete token whenever the note may exist, and closing the terminal stops an upload unless the link goes to a file.
- CLI: `create` reported success when standard output could not be written, and the link was gone. It now prints both lines on standard error and exits with 1.
- CLI: `open URL --all | head` crashed on a long note, and the attachments were lost. Through a pipe they are now saved before the text is written. If the program behind the pipe is gone before the text begins, as one with a mistyped name is, the text goes to standard error. It used to be lost, together with the attachments.
- CLI: Ctrl-C, `SIGTERM` or a closed terminal ended `open` even after the reveal, and what it had not handed over yet was lost. It now finishes first: nothing cuts off an attachment, and leaving the question which ones to save, in whatever way, saves them all. Only Windows still ends a command a few seconds after its window was closed.
- CLI: after Ctrl-C at that question, a script around `open` went on and revealed its next note. It now ends there. PowerShell and Git Bash on Windows still go on, because they do not see the key.
- CLI: Ctrl-Z at that question stopped only `open`. A script, `xargs` or `npm` around it went on waiting and kept the terminal, where no key did anything any more. All of them now stop, and `fg` continues them.
- CLI: on Linux, the terminal stopped an `open` in the background, such as one behind `timeout` in a script, when it wanted to ask which attachments to save. There it now saves all of them.
- CLI: on Linux and macOS, when a disk that was nearly full took only a part of the text or of a new link, `open` and `create` reported success. All of it now goes to standard error, and the exit status is 1.
- CLI: in Windows PowerShell 5.1, the `Saved:` lines could cost a script the end of a long text. With `$ErrorActionPreference = 'Stop'` and a redirected standard error, PowerShell ends the script at the first such line and drops what it has not read yet. The lines now wait a quarter of a second. The CLI documentation has a section about this PowerShell.
- CLI and web: a note that took longer than 120 seconds to arrive was cut off after its read had been used.
- CLI: `open` spent a read on a link without its secret if any password was passed with it.
- CLI: when the answer to a reveal gets lost, the error says that the read may have been used.
- CLI: a piped password that was not valid UTF-8 was silently turned into a different one. It is now refused before anything is sent.
- CLI: a file that was written only in part stayed under its real name. It is now removed.
- CLI and web: any 2xx answer counted as a deletion. Only `204` does now.
- CLI: an error repeated what stood in the wrong place, even if that was the text of a note, a private key, or a link with its secret. It now repeats only what looks like the name of an option or a command. For a text that starts with a dash, it says that `--` goes before it.
- CLI: notes with Windows line endings showed `\u{000d}` at the end of every line.
- CLI: on Linux and macOS, a named pipe passed as an attachment is refused before it is opened. Opening one waits for its writer.
- Client library: a server that offers a text format the client does not know no longer makes `status()` fail. A request without a server outside a browser says so instead of reporting a failed connection. Invalid arguments of `reserve` are reported as `INVALID_LIFECYCLE`.
- Server: when Valkey answered too late, a request that had already failed with `503` still took effect. A reveal destroyed a note that its reader never got, and a commit stored a note that its sender believed lost. A command that comes too late now changes nothing.
- Server: a `413`, `429` or `503` reaches a client that is still sending its note. The connection used to be closed at once, and browsers reported a network error instead, Firefox in up to 35 of 40 tries. The server now reads the rest first, up to 24 MiB, and answers then.
- Server: a Valkey that cannot run Lua scripts stops the start, with a message that says so. Some packages keep Lua apart, such as `valkey-lua` on Alpine Linux, and an ACL can forbid scripts. The server used to start, and `/api/ready` answered `200`, but every request about a note got `503` and the log said nothing.
- Server: a connection to Valkey that has gone silent is replaced after three commands without an answer. Every request used to get `503` until the server was restarted. The first request after a restart of Valkey no longer fails either.
- Server: while Valkey is at its `maxmemory`, notes can still be read and deleted, and `nyanbin-admin` can turn switches on and block clients. Valkey refused to count such a request or to store the switch. Version 9.2 also refused to take in a script that it did not know yet, which after an update was every one of them.
- Server: a slow upload no longer outlives its reservation, which now lasts longer by the time that the announced size takes at 64 kbit/s. Behind a proxy that passes on complete uploads only, as nginx does, `NYANBIN_RESERVATION_TTL_SECONDS` still has to cover the whole upload.
- Server: a client that stops reading its answer for a minute is cut off. It used to keep the connection and the answer in memory for as long as it liked. A request body that stops arriving gets `invalid_request` and a message that says so, instead of `invalid_json`.
- Server: one client could lock everyone out of short links until the end of the window. It only had to use up the tighter limits before the enumeration tripwire armed them. They now have counters of their own, and a switch key that holds anything but `1` no longer keeps the tripwire from arming.
- Server: a client that is refused again and again shows up in `nyanbin-admin stats` even after a crowd has filled that table, and so does one over its hourly quota.
- Server: waiting for as long as `Retry-After` says is enough; it used to be a little short at times. A shorter `NYANBIN_RATE_LIMIT_WINDOW_SECONDS` also applies to counters that are already running.
- Server: a JSON array in place of an object gets `invalid_json`. `[60, 1]` used to reserve a note. An ID or a short code that is not text, such as `%FF`, gets `invalid_id` or `invalid_short_code`, and `GET /api/` gets a JSON `404` instead of the web page.
- Server: a trusted proxy network in IPv4-mapped form, such as `::ffff:10.0.0.0/104`, matches, and `X-Forwarded-For` may name an IPv6 address in brackets without a port.
- Server: a `NYANBIN_MAX_EXPIRES_IN` below one day no longer stops the start. The default expiry follows it unless that is set as well. A number that is left blank counts as unset.
- Server: after a return to an older web app, browsers load its page again instead of keeping the newer one, whose script is gone. Files carry an `ETag`, and `Vary: accept-encoding`, so that a shared cache does not hand Brotli to a client that cannot read it.
- Server: `nyanbin-admin resync` also enters notes whose expiry entry was lost, and drops entries whose note is gone. A first measurement that fails is repeated after five seconds, not an hour later.
- Server: `nyanbin-admin revoke` ends a reservation as well, so that its note cannot be stored afterwards.

### Changed

- Notes with a link secret are sealed and opened about 350 times faster, in 0.2 ms instead of 67 ms for a short text. Their secret is random, so running 600,000 PBKDF2 iterations over an empty password beside it added time and no strength. Every such note now has the same salt, whose PBKDF2 output is built in. The key follows the same rule as before: older clients open new notes, and this one opens old notes. Notes with a password keep the full cost.
- Web: a first visit is usable about a quarter sooner. Measured with a 150 ms round trip, 1.6 Mbit/s and a processor slowed down to a quarter, the form took 1,134 ms instead of 1,556 ms, and a note 1,161 ms instead of 1,522 ms. In a language other than English, the form gained less: 1,318 ms instead of 1,563 ms. The app is one script and one style sheet instead of about thirty small files, nothing waits for the theme script, and the status and the language file are asked for at the same time. The scripts of all pages together are 46% smaller; a first visit loads about as much as it did, but in one file.
- Server: the web app is served from memory. On the machine used for measuring, a note page went out 169,000 times a second instead of 18,000, half of the time in less than 0.2 ms instead of 1.7 ms, and the start page six times as often as before. The server takes about 3 MB more memory for it. The API is as fast as it was. A file that you add to the web app is no longer compressed on the fly; put a `.br` or `.gz` copy beside it if that matters. Parts of a file (`Range`) and `If-Modified-Since` are no longer supported.
- Server: the binary is 2 MB smaller.
- Server: `/api/openapi.json` is no longer compressed, so it takes 46 kB instead of 7 kB. A proxy can still compress it. The document names the instance that it comes from as its server, and describes `maxReads: null` in a commit, which has always been accepted.
- Web: the build holds each font once, as WOFF2, and shrinks from 4.9 MB to 2.8 MB. No browser that can run the app needs the WOFF copies.
- Web: two builds of the same source are the same, byte for byte, whether they are made on Windows or on Linux. Only one byte of each `.gz` copy names the system. So you can compare the files that a server sends with a build of your own. The time of the build used to be in the script, which also made every build a new download.
- Web: a long note in the source view opens in a second or two. A 6 MB one took 7 seconds in Chromium, 13 in Firefox and 28 in WebKit, the engine of Safari.
- Web and CLI: an attachment whose name Nyanbin does not accept, such as `.env`, is sent under a similar one, `_env`, instead of refused.
- CLI: a second attachment with the same name is numbered, such as `report-2.txt`, instead of refused.
- CLI: a file that cannot be saved in the current directory goes to a new directory under the system's temporary directory. It used to be lost. The error says where it is, and the exit status is still 1.
- CLI: the question which attachments to save says that the note is already revealed. Leaving it with Ctrl-C or Ctrl-D saves all of them, and choosing none is no error. Through a pipe, as in `nyanbin open URL | less`, all attachments are saved without a question.
- CLI: a note over the server's size limit is refused before its files are read or anything is uploaded. The error names the size, the limit and the largest part.
- CLI: errors say more. A failed connection names its cause, such as `ECONNREFUSED` or `DEPTH_ZERO_SELF_SIGNED_CERT`. A refusal after a redirect names the address to use.
- CLI: in a terminal, `create` warns about a password with a line break inside, which the web app's password field cannot enter.
- Client library: `download` no longer fails when somebody leaves the question which attachments to save. It saves all of them. If that was Ctrl-C or another signal, a program that does not listen to it ends then.
- CLI: the package is 41 kB instead of 92 kB. Of inquirer, only the checkbox prompt is left.
- Docs: the README is rewritten for people who run an instance. It names the allowed range of every setting and corrects how to find the address of a trusted proxy. The edge guide no longer says that nginx refuses direct requests during the TLS handshake; it answers them with `400`. The runbook says what helps when the store is nearly full: a lower `NYANBIN_MAX_EXPIRES_IN` does nothing for notes that are already stored.
- Examples: nginx no longer logs the addresses of visitors beside the notes they created or opened, neither in its access log nor in its error log. HTTPS takes three small edits. The Traefik example requires `NYANBIN_TRUSTED_PROXY_CIDRS`, without which all visitors shared one set of rate limits.
- CI: the CLI is also tested on Windows and on Node.js 22. A release runs all checks before it publishes anything, compares the tag with both versions, and marks a tag with a hyphen as a pre-release.
- CI: the types of the end-to-end tests are checked.
- Development: `pnpm run dev` waits for Valkey before it starts the packages, `pnpm run test:local` also runs the specs that need no page, and `pnpm run openapi:lint` checks the API document. `version.mjs` works on Windows checkouts. The lockfile names 128 npm packages instead of 430.
- The license inventory lists Svelte and SvelteKit, whose code is part of the web app, and is the same on every system.

### Removed

- Client library: `parseNoteLink` and its type `NyanbinLink`. `parseNoteReference` reads the same links, and short links too.
- `VALKEY_TMPFS_SIZE`, `examples/scratch`, and the scripts `ci` and `openapi:generate`.
- `docs/api/openapi.yaml` and `scripts/openapi-json.mjs`. `packages/backend/openapi.json`, which every instance serves, is the only copy of the API document.

## [1.7.2] - 2026-12-04

### Changed

- Web: the other 11 languages follow the plainer English text from 1.7.1, and none has an em dash left. Where a language used two words for one thing, it now uses one: a reveal in Arabic; a note in Czech, Japanese, Polish, Russian and Chinese; spending a reveal in Chinese and Italian; the link secret and the sender in traditional Chinese. German addresses the reader as "du" everywhere.

## [1.7.1] - 2026-12-04

### Changed

- Web: the English interface text is plainer. It uses "reveal" throughout instead of mixing it with "read", says what the server receives (the encrypted envelope, its expiry and its reveal limit) instead of a "lifecycle", and drops jargon such as "bearer secret" and "delete capability". The overview of the API reference is reworded the same way. Other languages are unchanged.

## [1.7.0] - 2026-12-04

### Upgrade notes

- **Storage occupancy counts what notes cost Valkey.** The meter used to count decoded envelope bytes. Valkey, though, stores each envelope as base64url text, next to the note's other fields, its ledger entries and per-key overhead. On a production Valkey 8.1 the old meter read about two thirds of the memory the notes actually took. Each note now counts its base64url length, rounded up to the allocator's size class, plus 1 KiB. The first meter pass after startup re-measures every stored note, so on upgrade occupancy rises once, by about half. Keep `NYANBIN_STORAGE_BUDGET_BYTES` near 80% of Valkey `maxmemory`. The server now warns at startup when the budget is over 90% of it, or when Valkey has no `maxmemory`. Two limits still count decoded bytes: the 64 KiB line between small and large notes, and `NYANBIN_BUCKET_BYTES_PER_HOUR`.
- **Request bodies are limited to 16 KiB, except commit's.** Only `PUT /api/notes/{id}` accepts envelopes up to `NYANBIN_MAX_ENVELOPE_BYTES`. Every other request carries a small JSON object, and a larger body is refused with `413 payload_too_large`.
- **Info and reveal get a larger global ceiling by default.** Unless `NYANBIN_RATE_LIMIT_GLOBAL_INFO_REQUESTS` or `NYANBIN_RATE_LIMIT_GLOBAL_REVEAL_REQUESTS` is set, each is now 20 times `NYANBIN_RATE_LIMIT_GLOBAL_REQUESTS`, up to 10,000,000. They used to equal it, so a flood from many addresses could lock every recipient out of their notes. To keep the old ceilings, set both variables.
- **Slow and idle connections are closed.** A connection gets 30 seconds to send each request's headers, so an idle keep-alive connection closes after 30 seconds, and a request body may pause for at most 30 seconds. On shutdown, requests still running get 9 seconds, inside Docker's default 10-second stop timeout. A reverse proxy that keeps idle upstream connections open (nginx `keepalive` in an `upstream` block) should close them sooner; with nginx, set `keepalive_timeout` in that block below 30 seconds.
- **The container image's files are owned by root.** The service still runs as UID 10001, but it can no longer rewrite its own binary or web client. Nothing writes under `/app` at runtime.

### Fixed

- Behind a trusted proxy, a client could put something other than an address in `X-Forwarded-For`, or bytes that are not visible ASCII, and be counted in the proxy's rate-limit bucket instead of its own. The header is now read from the right, and nothing left of the first untrusted address is parsed. Entries with a port (`203.0.113.9:4444`, `[2001:db8::1]:443`) and empty elements are accepted. IPv4-mapped IPv6 addresses, from the connection or the header, match IPv4 networks in `NYANBIN_TRUSTED_PROXY_CIDRS`. A malformed entry among the trusted hops still falls back to the connecting address.
- `resolve_hardened` cuts the per-client short-resolve limit to a tenth as well as the global ceiling. It used to tighten only the global ceiling, which throttled everyone while the client enumerating codes kept its full allowance.
- The enumeration tripwire no longer turns an operator's `resolve_hardened` hold into a ten-minute one. A hold set with `nyanbin-admin switch resolve_hardened on` has no expiry and now stays until it is switched off.
- A commit now releases up to 10,000 expired notes before it measures occupancy. It used to release at most 1,000, so after a larger mass expiry the instance could answer `507 storage_pressure` while it had room.
- `nyanbin-admin resync` and the periodic resync correct a note's recorded size when it differs from the note's footprint, as well as adopting notes the ledger lost.
- `405 method_not_allowed` keeps its `Allow` header. The conversion to the JSON error shape dropped it.
- The web client's HTML shell and the pages served for clean URLs answer `If-Modified-Since` with `304` and can be served precompressed. The rewrite that serves them dropped the request headers.
- `NYANBIN_REDIS_PREFIX` also refuses `\`, which escapes in the Valkey key patterns the server scans with.
- CLI: on Node.js 22.0 to 22.11, which its `engines` field allows, every command failed, because the bundled CommonJS entry point required inquirer, an ES module, at startup. inquirer is now imported only when the attachment prompt is shown.
- CLI: `open` refuses a password-protected note before revealing it when no password was given, so no read is spent. When decryption fails after the reveal, the error says the read was consumed.
- CLI: a note keyed by its link secret opens even when a password is passed as well. Links created by v1.4.0, which need both, still open with both.
- CLI: attachments can be created on Windows. The path is checked first: links and anything but a regular file are refused, and the opened file must have the same volume and file ID as the checked path. Before, Windows refused every attachment because it has no `O_NOFOLLOW`.
- CLI: on Windows, `open` treats any existing entry, junctions included, as taken. Attachment names containing characters Windows refuses (`"`, `*`, `<`, `>`, `?`, `|`) are saved with `_` in their place.
- CLI: a file that cannot be saved no longer stops the others. Each failure is reported, and the command exits with a non-zero status after its output is flushed.
- CLI: `open` without `--all` asks which attachments to save only when standard input and standard error are both terminals. Otherwise, as in a script, it saves every attachment and says so.
- CLI: `--password-stdin` drops one leading UTF-8 byte order mark, which Windows PowerShell 5.1 adds to text it pipes.
- Web: on a link that carries its secret, the password field is folded away, because only some v1.4.0 links need a password as well. A password-protected note still asks for its password as a required field. A stray password does no harm.
- Web: while a page shows a new note's link, which is displayed only once, every navigation away asks first: in-app links, the logo, and the browser's back and forward buttons. Before, only the logo asked. Reloading or closing the tab gets the browser's own prompt.
- Web: errors on creating a note say what happened: rate limited (with when to try again), storage nearly full, paused by the operator, or temporarily unavailable. A throttled reveal says that no read was used, and the reveal form stays usable.
- Web: a malformed note address shows the incomplete-link page without a request to the server.
- Web: copying from the source view keeps its numbers. Number tokens shared the line-number gutter's unselectable class.
- Web: Markdown and source rendering take linear time. Before, a long note with unclosed brackets, quotes or comments could freeze the tab; a megabyte of unclosed block comments took about a minute. Link text can no longer contain brackets. A link target may contain one level of balanced parentheses, so Wikipedia-style addresses link whole.
- Web: primary buttons and the file picker keep at least 4.5:1 text contrast in every theme. Focus rings show in forced-colors mode, and the switch is drawn in system colors there.
- Web: the saved theme applies before the first paint on every page, including the fallback page that serves note links.
- Web: an attachment whose name is already taken gets a numbered name (`image-2.png`) instead of failing the note, since every pasted screenshot is called `image.png`. Files can be dropped anywhere on the composer page, and a file dropped elsewhere no longer replaces the app.
- Web: plural forms are complete in every language. Before, some counts rendered as an empty string: 2 to 99 in Arabic, 0 and 2 or more in Polish, 0 in French, and a million in Spanish, French and Italian. Note text, Markdown and the composer take their text direction from their content, and code and links are always left to right. The wording no longer calls the password a second factor.
- Web: the API reference no longer relies on inline styles, which the page's content security policy refused in the prerendered page. It is marked as English and left to right in every interface language.

### Changed

- CLI: `Saved:` lines and every other status message go to standard error, and the file prompt is drawn there too, so standard output carries only note text. When the server is rate limiting, the error says how long to wait.
- The server validates an envelope in one table-driven pass over its base64url text and decodes only the 45 header bytes it checks, instead of decoding the whole envelope. The shared JavaScript library gains `validateBase64Url` and `parseEnvelopeHeader` for the same purpose, and `decryptPayload` derives a key only when it tries that key.
- Web: the display font loads only the alphabets on screen. The main stylesheet shrinks from 159 KB to 19 KB (68 KB to 4.4 KB gzipped). Japanese and Chinese load the full character set in chunks, as characters appear.
- Web: the build ships Brotli and gzip copies of every file, and the server sends them as they are. Asset URLs are root-relative.
- Responses smaller than 1 KiB and WOFF fonts are no longer compressed.
- Connections set `TCP_NODELAY`.
- Release binaries are built with thin LTO and stripped of symbols.
- The Docker build runs the web stage once, on the build platform, for every target platform, and keeps the Cargo registry and build output in BuildKit cache mounts.
- CI and release workflows pin every third-party action to a full commit SHA.
- Development: the `pressure` service in `docker-compose.dev.yaml` uses a 250,000-byte budget, because a note just over 64 KiB now counts about 99 KB.
- Docs: the README says that note encryption uses no public-key cryptography, so Shor's algorithm has nothing to attack. `docs/deployment/edge-hardening.md` gains a *Post-quantum TLS* section on X25519MLKEM768 at the edge and the origin. The runbook explains how occupancy relates to Valkey `INFO memory` and how a `resolve_hardened` hold behaves.
- API reference: `defaults.expiresIn` is described as a suggestion, since reserve requires `expiresIn`. Readers are told to collect the password before revealing a note whose info reports `passwordProtected`. `STABILITY.md` explains that response schemas are closed for the server's own contract tests and must not drive client-side validation that rejects unknown fields.

## [1.6.1] - 2026-11-10

### Added

- The API client used by the CLI and the web client puts `retryAfter`, in seconds, on the `NyanbinError` it throws for a `429`, read from the `Retry-After` header.
- `createAPI` accepts `timeoutMs`, the limit for one whole request (default 120 seconds).

### Fixed

- Remove a note's short code when the note is deleted or read for the last time. Only operator revocation did so before; the code otherwise stayed taken until the note's original expiry.
- Enforce a kill switch only when its key holds `1`, which is what `nyanbin-admin stats` reports. A key set by hand to another value was enforced while showing as off.
- API requests from the CLI and the web client no longer wait indefinitely for a server that does not answer; after the timeout they fail as a network error.
- The "malformed short code" hint in the web client no longer names `nyan.ist`. It shows the host-neutral `/s/123456` in every language.
- `examples/nginx/docker-compose.yaml` requires `NYANBIN_TRUSTED_PROXY_CIDRS`. Without it the app ignored the proxy's forwarded address, so every visitor shared one rate-limit bucket.

### Changed

- `docs/deployment/edge-hardening.md`: the reference nginx answers its own throttles with a JSON error and `Retry-After`, as the API contract promises for every `429`, instead of nginx's HTML page.
- README mentions the published image `ghcr.io/feelmypain/nyanbin`.

## [1.6.0] - 2026-11-10

### Upgrade note

- **`NYANBIN_BUCKET_SECRET` is now required.** Set it to at least 32 random characters (for example `openssl rand -hex 32`) before starting this version; the server and `nyanbin-admin` refuse to start without it. Generate it once per instance and keep it. Existing rate-limit counters and operator blocks do not carry over, because buckets are derived differently (see Changed).

### Added

- The web client shows `NYANBIN_BRANDING_NAME` in the header and page titles, and `NYANBIN_BRANDING_LOGO_URL` as the header logo. The logo must be served from the instance's own origin, since the page's content security policy loads no other images; a logo that cannot be loaded gives way to the built-in one. An instance that sets neither looks as before.

### Fixed

- Release storage budget when notes expire. The occupancy meter only fell on delete, revoke, or a final read, so an instance that had filled up kept answering `507 storage_pressure` until the next resync, an hour later by default. Expired notes are now released on every commit; the periodic resync and `nyanbin-admin resync` remain as a reconcile, and bring notes stored by earlier versions into the new accounting.
- Pre-release tags no longer move the `latest` container image tag.
- `robots.txt` also keeps crawlers off `/s/` short-link pages.
- `test/assets/AES.pdf` and `test/assets/image.jpg` are small synthetic files instead of Git LFS pointer stubs, and the third-party credits for the files they replaced are gone.
- Apply `NYANBIN_REDIS_TIMEOUT_MS` to the Valkey connection itself. The connection manager's built-in 500 ms response timeout previously overrode any larger configured value.
- Shut the server down on `SIGTERM`/`SIGINT` after finishing in-flight requests. As PID 1 in the container it ignored both, so every stop waited for the grace period and ended in `SIGKILL`.
- Read every `X-Forwarded-For` header line behind a trusted proxy. A proxy that adds its own line instead of appending could leave a client-supplied line in charge of the rate-limit bucket.
- Serve the static web client with an explicit cache policy (`immutable` for content-hashed files, `no-cache` for everything else) and answer missing `/_app/` assets with `404` instead of the HTML shell.
- Reject non-portable attachment names (dotfiles, trailing dots or spaces, colons, Windows device names) in the web client before a reservation is spent, with the specific message instead of a generic failure.
- Forward the documented `NYANBIN_BRANDING_*` variables in `docker-compose.yaml`.
- Point the `mise` development environment at the development Valkey port (`6380`).
- Stop routing `test/assets` through Git LFS; the referenced objects were never uploaded.
- Correct API reference wording: short codes are six digits, and a lifecycle that disagrees with the reservation is `409 reservation_mismatch`, not `400 invalid_lifecycle`.

### Changed

- A client bucket is an HMAC-SHA-256 of the client address under `NYANBIN_BUCKET_SECRET` instead of an unkeyed SHA-256, so a bucket seen in Valkey or in `nyanbin-admin stats` cannot be turned back into an address by hashing candidates.
- `POST /api/notes/{id}/reveal` responses are no longer compressed. Other responses still are.
- The shared base64url codec is table-driven; encoding and decoding a 10 MiB envelope is roughly 25–30× faster, with byte-identical output and errors.
- Valkey scripts are prepared once per process, and a revealed envelope is no longer copied before it is serialized.
- CI end-to-end and release jobs build only the CLI bundle on the runner.
- `version.mjs` also updates the pinned version in both README install snippets.

### Removed

- Unused scripts, an unused parser alias, five unused locale keys, an unused component prop, and stale ignore rules.

## [1.5.5] - 2026-09-01

### Removed

- Remove the unconfigured public reporting CTA while retaining operator-side revocation controls; the reserved v1 status field remains empty for compatibility.

## [1.5.4] - 2026-09-01

### Fixed

- Download the GitHub release tarball before installing the CLI so the documented command works even when npm policy disables direct remote-package fetches.

## [1.5.3] - 2026-09-01

### Fixed

- Return `409 reservation_mismatch` when a client repeats an already successful commit, instead of misclassifying it as a missing reservation.
- Return `413 payload_too_large` for a canonical envelope one decoded byte above the configured limit while preserving `400 invalid_envelope` for malformed framing.
- Document the versioned GitHub release artifact as the supported CLI installation source while npm publication credentials are unavailable, and verify the public artifact anonymously during tagged releases.
- Exclude liveness, readiness, status, and OpenAPI metadata endpoints from reference edge and origin throttles so application traffic cannot create false health failures.
- Keep rejection-counter ordering accepted by the CI-pinned Rust 1.95 Clippy toolchain and allow seven minutes for Playwright's managed server startup so a cold multi-stage Docker build cannot exhaust the readiness deadline.

## [1.5.2] - 2026-09-01

### Fixed

- Make `pnpm run check` build the workspace CLI dependency first, so frontend type checks resolve `nyanbin/shared` on a clean checkout rather than relying on a stale local `dist/` directory.
- Make the GitHub release workflow portable on GitHub-hosted runners: publish containers to GHCR by default, gate optional npm publication behind `PUBLISH_NPM`, and create releases with a GitHub-native action instead of an unsupported Forgejo action URL.

## [1.5.1] - 2026-09-01

### Fixed

- Restore the tracked `nyanbin-admin` binary source required by the declared Cargo target and production Docker image, and narrow the overly broad `bin/` ignore rule that omitted it from the v1.5.0 release. The restored CLI validates note IDs and pseudonymous bucket identifiers, requires explicit confirmation for revocation, and provides the documented `stats`, `switch`, `revoke`, `block`, `unblock`, and `resync` operations.

## [1.5.0] - 2026-09-01

### Added

- **Frozen public API contract.** The v1 HTTP surface is now described by a hand-authored OpenAPI 3.1 document (`docs/api/openapi.yaml`), rendered to canonical JSON at build time, embedded in the binary, and served verbatim at `GET /api/openapi.json`. A prerendered human-readable reference lives at `/docs/api`, and `docs/api/STABILITY.md` states the additive-only compatibility policy: fields are never removed or retyped, paths are never renamed, and the error-code enum is append-only. CI fails if the served contract drifts from the YAML source.
- **Per-operation rate limiting with `Retry-After`.** Reveal, info, delete, reserve, commit, short-create, and short-resolve are each metered separately per pseudonymous client bucket (IPv6 normalized to the operator-configured prefix, `/64` by default) plus a per-operation global ceiling that holds under address rotation. Every `429 rate_limited` response now carries an integer `Retry-After` header.
- **Storage occupancy guard.** With Valkey running `noeviction`, the app meters decoded envelope bytes against `NYANBIN_STORAGE_BUDGET_BYTES` (default 128 MiB): at 90% occupancy, commits larger than 64 KiB are refused with the new `507 storage_pressure`; at 98%, all commits are refused. Reads, reveals, and deletes always keep working. The meter self-heals against expiry drift on a `NYANBIN_STORAGE_METER_RESYNC_SECONDS` cadence without overwriting concurrent mutations.
- **Hourly per-client byte quotas.** Each client bucket may store at most `NYANBIN_BUCKET_BYTES_PER_HOUR` (default 64 MiB) of envelope bytes per hour; overflow returns `429 rate_limited` with `Retry-After` pointing at the hour boundary.
- **Operator kill switches and `nyanbin-admin`.** Valkey-backed switches (`writes_off`, `writes_small_only`, `short_off`, `resolve_hardened`) flip behavior at runtime without redeploys, surfacing as `503 writes_disabled` / `503 short_disabled` / `507 storage_pressure`. A short-code enumeration tripwire arms `resolve_hardened` automatically on a miss surge. The new `nyanbin-admin` binary ships in the app container: `stats`, `switch`, `revoke`, `block`, `unblock`, and `resync` — all output is aggregate and pseudonymous.
- **Opt-in CORS.** `NYANBIN_CORS_ORIGINS` enables cross-origin API access for an exact-origin allowlist or `*`; credentials are never allowed.

### Changed

- API error responses are now uniform everywhere: every non-2xx `/api` response, including axum-generated 404/405/413s, carries the `{code, message}` JSON body with a machine-readable append-only `code`.
- The backend crate is now a library with two binaries (`nyanbin`, `nyanbin-admin`).

## [1.4.2] - 2026-08-17

### Fixed

- The password gate on the note view no longer renders the input behind the in-field "Show" toggle. A page-level `form :global(button) { width: 100% }` rule was stretching every button in the form — including the reveal toggle inside the password field — across the whole input. The rule now targets only the form's direct child (the submit button); the toggle keeps its compact size across all themes and viewport widths.

## [1.4.1] - 2026-08-17

### Changed

- **Bare short links.** Password-protected notes are now keyed by the password alone (domain-separated PBKDF2-HMAC-SHA-256, 600,000 iterations, 16-byte envelope salt). Their share URLs are a bare `/note/{id}` and short URLs a bare `/s/{code}` — no `#{secret}` fragment — so a short code printed on paper or read aloud is the complete link. The note page gates on a required password field when the public info reports `passwordProtected`, and decryption falls back to the legacy secret+password key so links minted by v1.4.0 still open.
- The public info endpoint (`GET /api/notes/{id}`) now reports `passwordProtected` so clients can request the password before consuming a reveal.
- CLI: `open` on a bare password link works with `--password`/`--password-stdin`; `create --password` prints a bare link.

## [1.4.0] - 2026-08-17

### Added

- Optional first-party short links: password-protected notes can mint a 6-digit `/s/{code}` alias from the result view (`POST /api/notes/{id}/short`, resolved by `GET /api/short/{code}`). Codes require the creator delete capability, are idempotent per note, expire with the note, and die with revocation or the final read. Notes without a second-factor password are refused (`409 short_link_requires_password`) because a 6-digit code is guessable; the password keeps a discovered note sealed. The share URL keeps the secret in the fragment: `/s/{code}#{secret}`.
- Dedicated short-code rate limits: `NYANBIN_RATE_LIMIT_SHORT_CREATE_REQUESTS` (default 10/min per client) and `NYANBIN_RATE_LIMIT_SHORT_RESOLVE_REQUESTS` (default 60/min per client).
- The commit API accepts an optional `passwordProtected` flag so the server can gate short-code minting without learning the password.

### Changed

- The API client's `delete` method is renamed `deleteNote`; `createShort` and `resolveShort` are new.

## [1.3.1] - 2026-08-15

### Changed

- Envelope sizes, server limits, and over-limit amounts now display in human-readable units (e.g. "10.5 MB" instead of "10,485,760 bytes"), localized to the active language across all 12 locales.

## [1.3.0] - 2026-08-14

### Changed

- The dark theme is now a true black theme: near-black neutral canvas and surfaces with the kawaii blue accents kept for identity; the system-dark fallback matches exactly.

## [1.2.1] - 2026-08-14

### Removed

- The bin.oh.rip mirror is retired; nyan.ist is the only hosted instance. Documentation now references nyan.ist exclusively.

## [1.2.0] - 2026-08-14

### Added

- Official hosted instance at [nyan.ist](https://nyan.ist), served behind Cloudflare with strict origin TLS, HSTS, and HTTP/3.

### Changed

- The CLI default server is now the official instance `https://nyan.ist`; `--server` and `NYANBIN_SERVER` still select self-hosted instances.

## [1.1.1] - 2026-08-14

### Fixed

- The /about eyebrow now interpolates the active theme's color word instead of hardcoding "blue" in every locale.
- The default instance description is now empty on the backend, so the /about "This instance" text falls back to the localized `about.instance_default` string; operator-set `NYANBIN_BRANDING_DESCRIPTION` values are still shown verbatim.

## [1.1.0] - 2026-08-14

### Added

- Leave-confirm dialog that warns before abandoning an unsaved note.
- Kawaii red, green, and pink accent themes alongside the original blue, with a theme-aware hero title.
- Short expiry presets: 1, 5, and 30 minutes.
- Instance version reported by `GET /api/status` and displayed as a footer badge beside the GitHub source link.

### Changed

- "How the sealed envelope works" is now a proper card with an end-aligned chevron and a divided body.
- Footer version badge and submit help text received breathing room; README points at the official nyan.ist instance.

### Fixed

- System-dark color scheme now uses the same shadows as the explicit dark theme.

## [1.0.0] - 2026-08-14

### Added

- Nyanbin v1 authenticated AES-256-GCM envelope shared by the browser and Node.js CLI.
- Absolute expiry, optional atomic read caps, explicit reveal, and independent creator deletion capabilities.
- Plain text, source, Markdown, password, and encrypted multi-file payload support.
- Dependency-aware readiness and hardened ephemeral Valkey deployment defaults.
- Original blue kawaii interface and geometric cat branding.

### Changed

- Forked Cryptgeon's MIT-licensed Rust, Svelte, and CLI foundation into Nyanbin with a clean protocol and product cutover.
- Production containers now run as an unprivileged user and support read-only filesystems.
- Release artifacts publish only under repository-controlled npm and Forgejo container-registry credentials and namespaces.

### Removed

- Cryptgeon wire compatibility, Occulto adapters, legacy views/expiration modes, remote branding, and third-party runtime integrations.
- Discussions, never-expiring notes, external URL shorteners, operator HTML, and legacy translated deployment guides.

## Cryptgeon history

The entries below are retained as upstream change history and attribution.
## [2.4.0] - 2023-11-01

### Changed

- Removed HTML sanitation, display the original message as string
- Links are now displayed under the note in a separate section

## [2.3.1] - 2023-06-23

### Added

- #92: Endpoint (`/api/live/`) for checking health status.

## [2.3.0] - 2023-05-30

### Added

- New CLI 🎉.
- Russian language.
- Option for reducing note id size (`ID_LENGTH`).

### Changed

- Moved to monorepo.

### Changed

- Default port is now 8000, not 5000.
- Moved to generic encryption library `occulto`.

### Fixed

- Bad chinese language code.

### Security

- Updated dependencies.

## [2.1.0] - 2023-01-04

### Added

- QR Code to more easily copy and share links.

## [2.0.7] - 2022-12-26

### Changed

- Svelte Kit now stable 🎉

## [2.0.6] - 2022-11-12

### Fixed

- #66 Set minimum a view.

### Security

- Updated dependencies.

## [2.0.5] - 2022-11-04

### Fixed

- Docker build pipeline.

## [2.0.4] - 2022-10-29

### Added

- `THEME_PAGE_TITLE`.
- `THEME_FAVICON`.

## [2.0.3] - 2022-10-07

### Added

- Flag for verbosity.

### Fixed

- #58 Fixed bug in the max views frontend form.

## [2.0.2] - 2022-07-20

### Added

- Toasts for events.
- E2E Tests.
- Make backend more configurable.

## [2.0.1] - 2022-07-18

### Added

- Max file size on the client now.
- Loading information.

### Changed

- Changed encoding from hex to base64.
- Chinese language code.
- Notable speed improvements for big files.

## [2.0.0] - 2022-07-16

### Added

- Theming for logo and description text.

### Changed

- Moved to redis.
- New html sanitizing library.

## [2.0.0-rc.0] - 2022-07-15

### Added

- Theming for logo and description text.

### Changed

- Moved to redis.
- New html sanitizing library.

## [1.5.3] - 2022-06-07

### Changed

- Use the value from the `MEMCACHE` env variable in startup script.

## [1.5.2] - 2022-06-07

### Added

- Wait for script for memecached.

### Security

- Updated dependencies.

## [1.5.1] - 2022-05-15

### Fixed

- Remove double note content.

## [1.5.0] - 2022-05-14

### Added

- Links in notes are not highlighted and can be directly clicked #30.

## [1.4.1] - 2022-03-05

### Fixed

- Router in prod build.

## [1.4.0] - 2022-03-02

### Added

- Support for multiple languages.
- Select multiple files without removing already selected ones.
- Tooltip for copy action.
- Configure maximum views, expiration and advanced options for the server.

### Changed

- Use native SVGs instead of images.
- Update robots.txt file to allow only root.
- Stronger frontend types.

## [1.3.3] - 2022-01-03

### Fixed

- Bug fix due to dependency update.

## [1.3.2] - 2022-01-02

### Changed

- Dependencies updates.
- Folder structure.

## [1.3.1] - 2021-12-30

### Added

- Short explanation in the home page.

### Changed

- Explanation in about & readme.
- Shorten server ids from 512 to 256bit.

## [1.3.0] - 2021-12-22

### Added

- Option to set a custom size limit.
- Options to share files.

### Changed

- Don't delete note if time is not expired yet
- Use pnpm instead of npm.

## [1.2.0] - 2021-11-11

### Changed

- Switch to pnpm.

### Security

- Dependencies updated.

## [1.1.1] - 2021-05-17

### Fixed

- Height on big displays.
- About page.

## [1.1.0] - 2021-05-16

### Security

- Using hash `#` instead of path.

## [1.0.11] - 2021-05-08

### Added

- loading text.
- description for created notes about availability.

### Changed

- iterations from 100 to 100k.

### Fixed

- time based view bug.

## [1.0.10] - 2021-05-08

### Fixed

- API endpoint was not reachable.

## [1.0.9] - 2021-05-07

## Changed

- Removed a dependency.

## [1.0.8] - 2021-05-05

### Added

- Manual theme override option.

### Fixed

- Removed Arm builds for now.
- iOS style bugs.

## [1.0.7] - 2021-05-04

### Added

- Arm images.

## [1.0.6] - 2021-05-04

### Added

- Always use encryption with random passwords included links.

## [1.0.5] - 2021-05-03

### Fixed

- Typos.

## [1.0.4] - 2021-05-02

### Added

- From scratch docker image.

## [1.0.3] - 2021-05-02

### Fixed

- Higher default text area.
- Mobile touchups.

## [1.0.2] - 2021-05-02

### Fixed

- SVG Icons.

## [1.0.1] - 2021-05-02

### Added

- Dark mode support.

### Fixed

- Don't reload data on wrong password.

## [1.0.0] - 2021-05-02

Initial release.
