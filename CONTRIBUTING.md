# Contributing to Nyanbin

Small, focused changes are the easiest to review. Say what changes for users and for security, and add tests for new behavior. By contributing, you agree that your contribution is provided under the [MIT License](./LICENSE) of this repository.

## Setup

You need:

- [mise](https://mise.jdx.dev), activated in your shell. It installs the versions of Node.js, pnpm, Rust, and watchexec that [`mise.toml`](./mise.toml) names, and sets the variables for development.
- Docker with the Compose plugin, for Valkey and the end-to-end tests.

```sh
mise install
pnpm install --frozen-lockfile
```

## Development

```sh
pnpm run dev
```

This starts Valkey in Docker and waits until it is ready. Then it runs the server, the web app, and the command-line tool, and rebuilds each of them when its files change. Open `http://127.0.0.1:3000`; from there, `/api` leads to the server on port 8000.

Ctrl-C stops everything but Valkey. `pnpm run docker:down` stops that as well.

## Checks

These are all the checks that CI runs:

```sh
# Types and style
pnpm run check
cargo fmt --manifest-path packages/backend/Cargo.toml --check
cargo clippy --manifest-path packages/backend/Cargo.toml --all-targets -- -D warnings

# Unit tests of the client and of the server
pnpm --filter nyanbin test
cargo test --manifest-path packages/backend/Cargo.toml --locked

# Production builds
pnpm run build

# API document and license inventory
pnpm run openapi:lint
pnpm run licenses:generate

# End-to-end tests
pnpm run test:prepare
pnpm test
```

- `licenses:generate` rewrites `DEPENDENCY_LICENSES.csv`. Commit the file if it changed.
- `test:prepare` builds the image and the command-line tool and installs the browsers. If a browser does not start on Linux, `pnpm exec playwright install --with-deps` adds the system packages it needs.
- `pnpm test` uses Chromium, Firefox, and WebKit. `pnpm run test:local` uses only Chromium and is faster.
- The end-to-end tests start the services of `docker-compose.dev.yaml` on the ports 3000 to 3003 and 6380. If something already answers on port 3000, they use that instead, so stop `pnpm run dev` first.
- CI also runs the unit tests of the client on Windows, and with Node.js 22 on Linux.

Some variables change where things run. All of them are optional:

| Variable | Default | Meaning |
| --- | --- | --- |
| `NYANBIN_VALKEY_PORT` | `6380` | Port of Valkey in development. `NYANBIN_REDIS_URL` has to name the same port |
| `NYANBIN_E2E_URL` | `http://127.0.0.1:3000` | The app that the end-to-end tests use. If you set it, they start nothing in Docker, and they skip what needs Valkey or the next three services, unless you also set `NYANBIN_E2E_OPS_URL` |
| `NYANBIN_E2E_OPS_URL` | `http://127.0.0.1:3001` | The same with low rate limits and CORS |
| `NYANBIN_E2E_PRESSURE_URL` | `http://127.0.0.1:3002` | The same with a small storage budget |
| `NYANBIN_E2E_FULL_URL` | `http://127.0.0.1:3003` | The same with a Valkey that runs out of memory |
| `PLAYWRIGHT_REUSE_SERVER` | not set | `1` lets the tests use services that already run, even if `CI` is set |
| `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` | not set | Another Chromium than the one from Playwright |

## Rules

- There is one wire format, version 1. If you change the encryption or the life of a note, explain whether that takes a new version, and add test vectors with fixed values that both the browser and the command line pass.
- A change to the envelope or the API updates the shared client, `packages/backend/openapi.json`, the contract tests of the server, and the tests between browser and command line together. The [stability policy](./docs/api/STABILITY.md) says what may change.
- Reserving, storing, revealing, and deleting stay atomic, and the server checks its input strictly.
- Secrets and plaintext never reach a log. Tests and examples use invented secrets.
- The web app stays accessible and loads nothing from other servers. No analytics, and no new services of third parties, in tests either.
- Passing tests do not replace a security review of a change to the protocol.

## Releases

1. Run `node version.mjs 1.8.0` with the new version. It updates the command-line tool, the server, and the install commands in both READMEs.
2. Describe the changes in `CHANGELOG.md`, and commit.
3. Push a signed tag with a `v` in front, such as `v1.8.0`.

The release workflow then compares the tag with both versions, runs all checks, and publishes the archive of the command-line tool on the releases page and the image in the container registry. A tag with a hyphen, such as `v1.8.0-rc.1`, becomes a pre-release and does not move the image tags `latest`, `1.8`, and `1`. If you start the workflow by hand, it builds everything and publishes nothing.

The image goes to `ghcr.io` under the name of the repository. For another registry, set the repository variables `CONTAINER_REGISTRY` and `CONTAINER_USERNAME` and the secret `REGISTRY_TOKEN`. On a server other than GitHub, the workflow publishes only the image.
