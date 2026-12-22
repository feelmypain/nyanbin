<p align="center">
  <img src="./design/nyanbin-banner.svg" alt="Nyanbin — secrets, sealed with a purr" width="720">
</p>

# Nyanbin

Nyanbin is a pastebin for encrypted notes and files that you can run on your own server. The browser or the `nyanbin` command encrypts a note before sending it, so the server never sees what is in it. Every note expires, and it can end earlier, after a set number of reveals.

The official instance is [nyan.ist](https://nyan.ist). To run your own, follow the [quick start](#quick-start), then read [Before you go public](#before-you-go-public). Nyanbin has not been audited independently; the [security model](#security-model) says what it protects and what it does not.

## Features

- **Content:** text (plain, source code, or Markdown), files, or both in one note. The names, types, and sizes of files are encrypted too.
- **Two kinds of keys:** without a password, a random 256-bit secret is part of the link, after the `#`, and browsers do not send that part to the server. With a password, the password is the only key, and the link contains no secret.
- **Expiry and reveal limit:** every note expires. With a limit of one reveal, it burns after reading.
- **No accidental reveals:** opening a link shows when the note expires and how many reveals are left, but not the note. A reveal is used when the reader asks for it, so link previews and crawlers do no harm.
- **Delete token:** whoever creates a note can delete it at any time.
- **Sharing:** the browser makes QR codes itself. A note with a password can also get a short link with six digits, such as `/s/123456`.
- **Safe display:** Markdown is sanitized and loads nothing from other servers. Files are previewed where that is safe, and otherwise only downloaded.
- **Web app and command line:** each opens the notes of the other. The web app comes in 12 languages, has light, dark, and colored themes, and works with a keyboard and with reduced motion.
- **No tracking:** no accounts, no cookies, no analytics, and no requests to other servers.

## Quick start

You need Docker 23 or newer with the Compose plugin, and a checkout of this repository. In its root, run:

```sh
docker build --tag nyanbin:latest .
echo "NYANBIN_BUCKET_SECRET=$(openssl rand -hex 32)" >> .env
docker compose up -d
```

Then open <http://localhost:8000>. If nothing answers there, `docker compose logs app` shows the reason.

- Port 8000 is bound to `127.0.0.1`, for this machine only. A [reverse proxy](#https-and-the-reverse-proxy) makes the instance public. `NYANBIN_PORT` in `.env` selects another port.
- Notes are kept in memory only. `docker compose down` and every restart of Valkey delete all of them, see [Valkey](#valkey).
- `NYANBIN_BUCKET_SECRET` is the only setting without a default. It turns the addresses of clients into pseudonyms for the rate limits. Keep the value: a new one resets the limits and lifts all blocks.

### Update

```sh
git pull
docker build --tag nyanbin:latest .
docker compose up -d --no-deps app
```

`--no-deps` leaves Valkey running, so the notes survive.

### Use a published image

Releases are also published as an image for `linux/amd64` and `linux/arm64`. To run it instead of building your own, add this line to `.env`:

```sh
NYANBIN_IMAGE=ghcr.io/feelmypain/nyanbin:latest
```

`latest` is the newest stable release. Each release also has tags for its version, such as `1.2.3`, `1.2`, and `1`. An image can be older than your checkout; the [releases page](https://github.com/feelmypain/nyanbin/releases) shows what has been published. To update, run `docker compose pull app` instead of `docker build`.

## Before you go public

### HTTPS and the reverse proxy

The app speaks plain HTTP, and browsers let a page encrypt only over HTTPS or on `localhost`. So put a reverse proxy with a certificate in front of it. There are examples for:

- [nginx](./examples/nginx/docker-compose.yaml) in the same Compose project
- [Traefik](./examples/traefik/README.md) that already runs on your server
- [a CDN, then nginx, then the app](./docs/deployment/edge-hardening.md), for a busy public instance

With any proxy:

- Give Nyanbin a host name of its own. It does not work under a path such as `/paste/`.
- Redirect HTTP to HTTPS.
- Allow request bodies of 4/3 of `NYANBIN_MAX_ENVELOPE_BYTES` plus 4 KiB, because notes travel as base64. For the default, 2 MB is enough.
- Do not cache, repeat, or combine requests under `/api/`. Every reveal counts.
- Keep the security headers of the app, and add no scripts, fonts, or other content to its pages.
- Set `NYANBIN_TRUSTED_PROXY_CIDRS` as described in the next section.

The app sends `Strict-Transport-Security: max-age=31536000; includeSubDomains` with every answer. Once a browser has opened the instance over HTTPS, it accepts nothing else for that host name and all its subdomains, until a year after the last visit. On a host name such as `paste.example.com`, that has no side effects. On a bare domain such as `example.com`, every subdomain needs HTTPS too. If one has none, move the instance to a subdomain, or remove the header in the proxy; in nginx, that is `proxy_hide_header Strict-Transport-Security;`.

### Trusted proxies

Rate limits count per client address. Behind a proxy, the app sees the address of the proxy for every visitor, and all of them would share one set of limits. `NYANBIN_TRUSTED_PROXY_CIDRS` names the proxies whose `X-Forwarded-For` header the app believes instead.

List the exact address from which your proxy connects, such as `172.18.0.4/32`, and separate several with commas. Anyone who connects from a listed address can pose as any client, so list nothing but proxies you trust.

| Where the proxy runs | Address to list |
| --- | --- |
| In the same Compose project | The address of its container: `docker compose exec proxy hostname -i` |
| On the server itself, with the app in Compose | The gateway of the Compose network: `docker compose exec app ip route` shows it after `default via` |
| On the server itself, with the app outside Docker | `127.0.0.1/32` |

Docker can assign other addresses when it creates a container or network again, so check the value after that. With a CDN in front of your proxy, add the address ranges that the CDN publishes, or let the proxy restore the visitor's address as the [edge guide](./docs/deployment/edge-hardening.md) does.

The app reads the header from the right, skips the listed addresses, and takes the next one as the client. Everything further left was sent by the client and is ignored. An entry may have a port (`203.0.113.7:51234`, `[2001:db8::7]:443`), and an IPv4 address in IPv6 form counts as IPv4. If the header is missing or unreadable, the address of the connection counts. The app reads no other header, such as `X-Real-IP`.

### Logs

The app writes no request log, only startup messages and warnings. Proxies and CDNs usually do write one, and it holds the addresses of visitors beside the note IDs and short codes in `/api/notes/…`, `/api/short/…`, `/note/…`, and `/s/…`. Turn it off, or shorten these paths and delete the log soon. nginx's error log holds both too: at the level `error` for every failure, and at `notice`, which the official image uses, also for every upload over about 10 KB; `error_log … crit;` prevents that, as in the examples. Never log request or response bodies: they contain encrypted notes and delete tokens. Tell your visitors what you log and for how long.

### Check the result

1. `curl --fail https://paste.example/api/ready` prints `{"status":"ok"}`.
2. Create a note with a limit of one reveal, reveal it, and open its link again. The note must be gone.
3. Watch the network tab of the browser's developer tools while you do that. No request may go to another server, and none may contain the part of the link after the `#`, a password, or the text. The browser sends the delete token only in `POST /api/notes/{id}/short` and `DELETE /api/notes/{id}`.
4. Exceed a rate limit:

   ```sh
   seq 130 | xargs -P 10 -I{} curl -s -o /dev/null -w '%{http_code}\n' \
     https://paste.example/api/notes/00000000000000000000000000000000 | sort | uniq -c
   ```

   The first 120 requests get `404`, the others `429` with a `Retry-After` header. Right after that, open the same address on a phone that uses mobile data. It must show `note_not_found`. If it shows `rate_limited`, `NYANBIN_TRUSTED_PROXY_CIDRS` is wrong.
5. After `docker compose exec app nyanbin-admin switch writes_off on`, new notes fail with `503 writes_disabled`. Switch it `off` again.

## Configuration

Every setting is an environment variable. The Compose file takes them from `.env` in the same folder, and `docker compose up -d --no-deps app` applies a change. A number that is left blank counts as not set. Images up to 1.7.2 do not start with a blank `NYANBIN_DEFAULT_EXPIRES_IN`, so leave that line out. With a value that is not allowed, the app does not start. Times are in seconds and sizes in bytes, unless the table says otherwise.

### Server

| Variable | Default | Allowed | Meaning |
| --- | --- | --- | --- |
| `NYANBIN_BUCKET_SECRET` | none, required | 32 characters or more | Key for the pseudonyms of clients |
| `NYANBIN_TRUSTED_PROXY_CIDRS` | empty | addresses with a prefix length, such as `/32` | [Proxies](#trusted-proxies) that may name the client, separated by commas |
| `NYANBIN_CORS_ORIGINS` | empty | origins such as `https://app.example`, or `*` | Other websites whose scripts may use the API, separated by commas. Cookies and other credentials are never allowed |
| `NYANBIN_LISTEN_ADDR` | `0.0.0.0:8000` | | Address and port of the app |
| `NYANBIN_FRONTEND_PATH` | `../frontend/build` | | Folder with the built web app. The app reads all of it into memory once, at startup, so a changed file needs a restart. It does not compress files itself, but uses a `.br` or `.gz` copy that lies beside one |
| `NYANBIN_REDIS_URL` | `redis://127.0.0.1/` | `redis://` or `rediss://` | Address of Valkey |
| `NYANBIN_REDIS_PREFIX` | `nyanbin:` | 1–128 bytes, without spaces and `*?[]\` | Start of every key in Valkey |
| `NYANBIN_REDIS_TIMEOUT_MS` | `2000` | 100–30,000 | Timeout for Valkey, in milliseconds |

The image and the Compose file set `NYANBIN_LISTEN_ADDR`, `NYANBIN_FRONTEND_PATH`, and `NYANBIN_REDIS_URL` themselves, so these three have no effect in `.env`.

### Notes

| Variable | Default | Allowed | Meaning |
| --- | --- | --- | --- |
| `NYANBIN_MAX_ENVELOPE_BYTES` | `1048576` | 89–16,777,216 | Largest encrypted note. Files may take up three quarters of it: 767 KiB by default, 12 MiB at most |
| `NYANBIN_MAX_EXPIRES_IN` | `604800` | 1–31,536,000 | Longest lifetime |
| `NYANBIN_DEFAULT_EXPIRES_IN` | `86400`, or the longest lifetime if that is shorter | 1 to the longest lifetime | Lifetime if the user chooses none |
| `NYANBIN_MAX_READS` | `100` | 1–1,000,000 | Highest reveal limit |
| `NYANBIN_DEFAULT_MAX_READS` | `1` | 0 to the highest reveal limit | Reveal limit if the user chooses none; `0` means no limit |
| `NYANBIN_RESERVATION_TTL_SECONDS` | `120` | 10–600 | Time between reserving a note and the arrival of its upload at the app. nginx passes an upload on only once it is complete, so by default the largest note needs a line of about 100 kbit/s. If you allow larger notes, raise this as well |

### Rate limits

Every operation on notes has two limits: one for each client, and one for all clients together, which holds even if an attacker keeps changing addresses. `/api/live`, `/api/ready`, `/api/status`, and `/api/openapi.json` have none. Failed attempts count too. A refused request gets `429 rate_limited` and a `Retry-After` header. The counters are in Valkey, so the limits hold across several app containers, and they are filed under a pseudonym (an HMAC of the address with `NYANBIN_BUCKET_SECRET`), never under the address. The limits slow abuse down, but they cannot stop a flood that fills your network connection.

| Variable | Default | Allowed | Meaning |
| --- | --- | --- | --- |
| `NYANBIN_RATE_LIMIT_WINDOW_SECONDS` | `60` | 1–86,400 | Length of the window that all these limits count in |
| `NYANBIN_RATE_LIMIT_IPV6_PREFIX_BITS` | `64` | 0–128 | IPv6 addresses with the same first bits count as one client, because a client usually has a whole network |
| `NYANBIN_RATE_LIMIT_REQUESTS` | `30` | 1–100,000 | Reservations per client, and as many uploads |
| `NYANBIN_RATE_LIMIT_REVEAL_REQUESTS` | `60` | 1–100,000 | Reveals per client |
| `NYANBIN_RATE_LIMIT_INFO_REQUESTS` | `120` | 1–100,000 | Requests for the details of a note, per client |
| `NYANBIN_RATE_LIMIT_DELETE_REQUESTS` | `30` | 1–100,000 | Deletions per client |
| `NYANBIN_RATE_LIMIT_SHORT_CREATE_REQUESTS` | `10` | 1–100,000 | New short links per client |
| `NYANBIN_RATE_LIMIT_SHORT_RESOLVE_REQUESTS` | `60` | 1–100,000 | Attempts to open a short link, per client |
| `NYANBIN_RATE_LIMIT_GLOBAL_REQUESTS` | `600` | 1–10,000,000 | Each operation, for all clients together. Reveals and details get 20 times as much, so that a flood does not lock recipients out so quickly |
| `NYANBIN_RATE_LIMIT_GLOBAL_<OP>_REQUESTS` | not set | 1–10,000,000 | The same for one operation: `RESERVE`, `COMMIT` (upload), `REVEAL`, `INFO`, `DELETE`, `SHORT_CREATE`, or `SHORT_RESOLVE` |

### Storage

| Variable | Default | Allowed | Meaning |
| --- | --- | --- | --- |
| `NYANBIN_STORAGE_BUDGET_BYTES` | `134217728` | 65,536 or more; `0` turns it off | Memory that notes may take up in Valkey, see [When storage runs full](#when-storage-runs-full) |
| `NYANBIN_BUCKET_BYTES_PER_HOUR` | `67108864` | any; `0` turns it off | Encrypted bytes that one client may store per clock hour. After that, it gets `429` until the hour ends |
| `NYANBIN_STORAGE_METER_RESYNC_SECONDS` | `3600` | 60–86,400 | How often the app adds up the stored notes again, in case its count is off |

### Branding

`/api/status` shows these values to everyone. They are plain text, not HTML.

| Variable | Default | Allowed | Meaning |
| --- | --- | --- | --- |
| `NYANBIN_BRANDING_NAME` | `Nyanbin` | up to 80 bytes | Name in the header and in page titles |
| `NYANBIN_BRANDING_DESCRIPTION` | empty | up to 240 bytes | Description on the About page. If it is empty, the web app shows its own in the visitor's language |
| `NYANBIN_BRANDING_LOGO_URL` | empty | complete URL, up to 2,048 bytes | Logo in the header. Browsers load it only from the instance itself, so mount the file into the app, for example as `/app/frontend/logo.png` |
| `NYANBIN_BRANDING_IMPRINT_URL` | empty | complete URL, up to 2,048 bytes | Your imprint, linked in the footer. The instance can serve it as well: a folder with an `index.html`, mounted as `/app/frontend/legal`, opens at `/legal/` |

Write URLs in full, such as `https://paste.example/logo.png`, and without a user name or password. With just `/logo.png`, the app does not start. If a logo cannot be loaded, the built-in one appears. A mounted logo has to be readable for user 10001; if it is not, a warning at startup names it. Restart the app after you replace it.

### Compose file only

| Variable | Default | Meaning |
| --- | --- | --- |
| `NYANBIN_IMAGE` | `nyanbin:latest` | Image to run |
| `NYANBIN_PORT` | `8000` | Port on `127.0.0.1` |
| `VALKEY_MAXMEMORY` | `256mb` | Memory limit of Valkey. A change recreates Valkey and deletes all notes |

## Operation

The [runbook](./docs/operations/runbook.md) goes through common incidents and suggests alerts.

### Valkey

Valkey holds the notes, their expiry and reveal limits, and all counters. The Compose file runs it in memory only, without snapshots or a log on disk. When its memory is full, it refuses new data and never drops notes to make room (`noeviction`).

You can turn on persistence, replication, or backups in Valkey. The files then keep encrypted notes even after those have expired or been deleted, so encrypt the files and delete old ones.

Never make Valkey reachable from the internet. If it runs on another machine, use a password and TLS: `rediss://user:password@valkey.example:6379/`. Several app containers with the same settings can share one Valkey; limits, counters, and switches then apply to all of them together.

### When storage runs full

| Share of `NYANBIN_STORAGE_BUDGET_BYTES` in use | What happens |
| --- | --- |
| Below 90% | Notes of every size are accepted |
| From 90% | Notes over 65,536 bytes are refused |
| From 98% | All new notes are refused |
| At any level | A note that does not fit into the rest of the budget is refused |

A refused note gets `507 storage_pressure`. Revealing and deleting always work.

A note counts with the memory it takes in Valkey: about 4/3 of its encrypted size, rounded up to the next size that Valkey allocates, plus 1 KiB. It stops counting when it is deleted, revealed for the last time, or expired. Expired notes are released whenever a new one is stored.

The default budget is half of the default `VALKEY_MAXMEMORY`. Set it to 80% of that limit at most, because counters and reservations need room as well. For `1gb`, that is `858993459`. The app warns at startup if the budget is over 90% of the limit or if Valkey has none.

### `nyanbin-admin`

This tool is part of the image and acts on the running instance at once, without a restart:

```sh
docker compose exec app nyanbin-admin stats
```

| Command | Effect |
| --- | --- |
| `stats` | Shows how much of the storage budget is in use, the switches, the counters of the last five minutes, and the pseudonyms ("buckets") of the busiest clients and of those that were refused most often |
| `switch <name> on\|off` | Turns one of the switches below on or off |
| `revoke <note-id> --yes` | Deletes a note without its delete token |
| `block <bucket> [--ttl <seconds>]` | Refuses all requests of a client for notes: for an hour, or for the given time up to a year |
| `unblock <bucket>` | Ends a block early |
| `resync` | Measures all stored notes again, as the app does when it starts |

| Switch | Effect while it is on |
| --- | --- |
| `writes_off` | No new notes (`503 writes_disabled`) |
| `writes_small_only` | No notes over 65,536 bytes (`507 storage_pressure`) |
| `short_off` | Short links can be neither created nor opened (`503 short_disabled`) |
| `resolve_hardened` | Short links can be opened only a tenth as often, per client and in total |

`resolve_hardened` turns itself on for ten minutes when someone seems to be guessing short links: after 30 misses within a minute, if there are more than four misses for each hit. One client is enough to cause that, and the lower limits then apply to everyone. If you turn the switch on yourself, it stays on until you turn it off.

### Health and failures

- `/api/live` answers as long as the process runs. `/api/ready` answers `200` only if Valkey works too, and `503` otherwise.
- Without Valkey, or with one that cannot run Lua scripts, the app does not start, and a running app refuses everything that concerns notes. It recovers by itself once Valkey is back.
- The app closes a connection that is idle for 30 seconds, takes longer than 30 seconds to send its headers, stalls for 30 seconds in the middle of a request, or stops reading an answer for a minute. It refuses JSON larger than 16 KiB, except in the upload of a note.
- The container runs as user 10001 with a read-only file system, no capabilities, `no-new-privileges`, and a small `/tmp`. Keep these settings if you write your own Compose file, and pin the image to a version.

## Command line

The package and the command are both called `nyanbin` and need Node.js 22 or newer. Releases are attached to the [releases page](https://github.com/feelmypain/nyanbin/releases); they are not in the npm registry.

```sh
NYANBIN_VERSION=1.7.2
curl --fail --location --output "nyanbin-${NYANBIN_VERSION}.tgz" \
  "https://github.com/feelmypain/nyanbin/releases/download/v${NYANBIN_VERSION}/nyanbin-${NYANBIN_VERSION}.tgz"
npm install --global "./nyanbin-${NYANBIN_VERSION}.tgz"
```

If the download fails with a 404, this version has not been published. Take one from the releases page, or build the command from a checkout. That needs the [Node.js and pnpm versions of the project](./CONTRIBUTING.md#setup).

```sh
pnpm install --frozen-lockfile
pnpm --filter nyanbin build
pnpm --filter nyanbin pack --out nyanbin.tgz
npm install --global ./nyanbin.tgz
```

The command uses `https://nyan.ist` unless you name another server with `--server` or `NYANBIN_SERVER`:

```sh
export NYANBIN_SERVER=https://paste.example

nyanbin info
nyanbin create text 'meet at 10' --expires 2h --max-reads 3
nyanbin create text '# private' --format markdown --file diagram.png
nyanbin create text - < notes.txt
nyanbin create file report.pdf photo.jpg --expires 30m --max-reads unlimited
printf '%s' 'correct horse' | nyanbin create text 'secret' --password-stdin
nyanbin open 'https://paste.example/note/<id>#<secret>'
nyanbin delete 'https://paste.example/note/<id>' --delete-token '<token>'
```

- `create` prints the link and the delete token. Save the token if you may want to delete the note: it is not part of the link and cannot be recovered.
- `--expires` takes seconds, or a number with `s`, `m`, `h`, or `d`. `--max-reads` takes a number, or `0` or `unlimited` for no limit.
- `open` and `delete` find the server in the link, and take short links too.
- Passwords and delete tokens on the command line can end up in the shell history and in the list of processes. For a password, `--password-stdin` avoids that.
- `open` prints control characters as visible text, so that a note cannot manipulate your terminal. `--raw` prints the note unchanged.

The [CLI documentation](./packages/cli/README.md) covers all options and the use of the package as a library.

## API

The API speaks JSON. Every instance documents it at `/docs/api` for people and at `/api/openapi.json` for tools, and the [stability policy](./docs/api/STABILITY.md) says what will not change.

| Request | Purpose | Answer |
| --- | --- | --- |
| `GET /api/live` | Is the process running? | `200` |
| `GET /api/ready` | Does Valkey work too? | `200` or `503` |
| `GET /api/status` | Version, limits, defaults, and branding | `200` |
| `GET /api/openapi.json` | Description of the API | `200` |
| `POST /api/notes/reserve` | Reserve a note with `{ expiresIn, maxReads? }` | `201 { id, deleteToken, lifecycle }` |
| `PUT /api/notes/{id}` | Upload it with `{ protocol, envelope, lifecycle, deleteTokenHash, passwordProtected? }` | `201 { id }` |
| `GET /api/notes/{id}` | Details of a note; uses no reveal | `200 { protocol, lifecycle, passwordProtected }` |
| `POST /api/notes/{id}/reveal` | Use one reveal | `200 { protocol, envelope }` |
| `DELETE /api/notes/{id}` | Delete the note with `{ deleteToken }` | `204` |
| `POST /api/notes/{id}/short` | Get a short code with `{ deleteToken }` | `201 { code }`, or `200` if there was one already |
| `GET /api/short/{code}` | Find the note of a short code | `200 { id }` |

- An error is `{ "code": "...", "message": "..." }`. Requests with unknown fields are refused.
- `expiresIn` is in seconds, `expiresAt` in the lifecycle is a Unix time in milliseconds. Without `maxReads`, the default of the instance applies; `0` asks for no limit. The lifecycle of a note without a limit has no `maxReads`.
- Only notes uploaded with `passwordProtected: true` can have a short code (`409 short_link_requires_password`), because six digits can be guessed and the password then still protects the note.
- If the answer to a reservation gets lost, reserve again. If the answer to an upload gets lost, `GET /api/notes/{id}` tells whether the note was stored; sending it again never stores it twice (`409 reservation_mismatch` while the note exists). If the answer to a reveal gets lost, the reveal may have been used.
- Use the client in [`packages/cli/src/shared`](./packages/cli/src/shared) rather than writing the encryption again. The format has strict rules that this overview leaves out.

## Security model

### What the server learns

The server knows the ID, expiry, reveal limit, and length of each note, whether it has a password, its short code, and a hash of its delete token. It creates that token and sees it again when it is used, but does not store it. As with any website, it and every proxy on the way also see which address sends how much, and when. The text, its format, the names and contents of files, the link secret, and the password never reach the server.

### What Nyanbin protects

With an unmodified client and server:

- Neither the server nor Valkey can read a note.
- A note with a changed content, ID, expiry, or reveal limit does not decrypt.
- A note ends at its expiry and after its last reveal, even if many people open it at the same moment.
- Opening a page never uses a reveal.

### What it does not protect

- **The server delivers the web app.** Whoever controls the server, the proxy, the image, or a dependency can deliver a changed app that steals secrets. Running your own instance means that you trust yourself with that; it does not remove the risk. The command-line tool loads no code from the server.
- **Expiry and reveal limits on a dishonest server.** The server enforces them. A dishonest one, or a backup of its Valkey, can keep an encrypted note for longer.
- **Anonymity.** See above for what the server and the network learn.
- **Links and tokens in the wrong hands.** Anyone with the complete link can reveal a note without a password, and anyone with the delete token can delete it. Links leak through chat previews, synced browser history, screenshots, and extensions.
- **Weak passwords.** The password is the only key. Whoever has revealed a note can try passwords on their own computer without limit. Send the password over another channel than the link.
- **Devices and recipients.** Malware, the clipboard, or the shell history can give a note away, and a recipient can copy it.
- **Loss.** The operator can delete notes, a restart of Valkey loses them, and an attack can make the instance unreachable.

A reveal counts before the note is decrypted, so a wrong password or a damaged link uses it up. The web app then keeps the encrypted note in the open tab and lets you try again. The command-line tool cannot do that.

## Architecture

```mermaid
flowchart LR
    A[Browser or command line] -->|reservation, encrypted note| B[Rust server]
    B -->|atomic scripts| C[(Valkey)]
    C --> B
    B -->|web app, note details, encrypted note| A
    A -->|decrypts| D[Text and files on your device]
```

- `packages/backend`: the server, written in Rust with axum. It answers the API and serves the web app from memory.
- `packages/frontend`: the web app, a static site built with Svelte.
- `packages/cli`: the command-line tool. `src/shared` holds the encryption and the API client, which the web app uses as well.
- Valkey: the only storage. Storing, revealing, and deleting a note are single atomic steps there, also with several servers.

A note goes through these steps:

1. The client asks for the limits of the instance (`/api/status`) and reserves a note with a lifetime and a reveal limit.
2. The server returns a random ID of 32 characters, the exact expiry time, and a delete token.
3. The client encrypts the note. ID, expiry, and reveal limit are authenticated with it, which is why the reservation comes first.
4. The client uploads the result and a hash of the delete token. The server accepts them only if expiry, reveal limit, and hash match the reservation.
5. The link is `/note/{id}#{secret}`, or just `/note/{id}` for a note with a password.
6. Whoever opens the link gets the details of the note. A reveal then returns the encrypted note, and the client decrypts it.
7. The note is gone after its last reveal, at its expiry, or once someone sends the delete token.

## Cryptography and wire format

This is version 1 of the protocol. It is not compatible with Cryptgeon or PrivateBin. All parameters are fixed, and changing one takes a new version.

- **Encryption:** AES-256-GCM with 12 random bytes as nonce and a 128-bit tag. Protocol version, note ID, exact expiry, and reveal limit are authenticated data.
- **Encrypted content:** the text, its format, and the name, type, size, and bytes of each file. The length of a note stays visible.
- **Notes without a password:** the link carries 32 random bytes as base64url. The AES key is the SHA-256 hash of a label, these bytes, and the PBKDF2 output of an empty password. Stretching an empty password protects nothing, so the clients use one fixed, public salt for it and have the output built in. The format is unchanged. Clients up to 1.7.2 chose random salts; their notes still open, and they can open the new ones.
- **Notes with a password:** PBKDF2-HMAC-SHA-256 with 600,000 iterations and 16 random bytes of salt stretches the password. The AES key is the SHA-256 hash of another label and the result.
- **Envelope:** a header of 73 bytes (version, note ID, expiry, reveal limit, salt, and nonce), then the ciphertext with its tag. The API carries it as base64url without padding.
- **Delete token:** 32 random bytes from the server, which keeps only their SHA-256 hash.

No public-key cryptography is involved, so a quantum computer would gain little: the best known attack leaves 128 bits of strength. It could break TLS connections recorded today, and with them reveal a link or password that was sent there. [Post-quantum TLS](./docs/deployment/edge-hardening.md#post-quantum-tls) closes that gap on your server. For sending links, use a messenger that has post-quantum encryption.

## Scope

Left out on purpose: comments, notes that never expire, storage other than Valkey, external link shorteners, analytics, HTML from the operator, content from other servers, and compatibility with Cryptgeon or PrivateBin. The plan for version 1 is to improve validation, accessibility, and monitoring, and to have the code audited independently. Comments would need a protocol of their own.

## Contributing

[CONTRIBUTING.md](./CONTRIBUTING.md) explains the development setup, all checks, and releases. Please report security problems as described in [SECURITY.md](./SECURITY.md), not in a public issue.

## License and origin

Nyanbin is available under the [MIT License](./LICENSE). It is a substantial fork of [Cryptgeon](https://github.com/cupcakearmy/cryptgeon) and takes ideas, but no code or artwork, from PrivateBin and WidgetStar. [`THIRD_PARTY_NOTICES`](./THIRD_PARTY_NOTICES) has the details, and [`DEPENDENCY_LICENSES.csv`](./DEPENDENCY_LICENSES.csv) lists the licenses of all dependencies and bundled files.
