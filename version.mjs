#!/usr/bin/env node

import { execSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'

process.chdir(import.meta.dirname)

const version = process.argv[2]
// https://semver.org/#is-there-a-suggested-regular-expression-regex-to-check-a-semver-string
const semver =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/
if (!semver.test(version)) {
  console.error('Usage: node version.mjs <version>, for example: node version.mjs 1.8.0')
  process.exit(1)
}

// The CLI and the server share one version, and the install snippets name it.
const pins = [
  ['packages/cli/package.json', /"version": ".*"/, `"version": "${version}"`],
  ['packages/backend/Cargo.toml', /^version = ".*"/m, `version = "${version}"`],
  ['README.md', /^NYANBIN_VERSION=.*$/m, `NYANBIN_VERSION=${version}`],
  ['packages/cli/README.md', /^NYANBIN_VERSION=.*$/m, `NYANBIN_VERSION=${version}`],
]
const updated = pins.map(([file, pin, replacement]) => {
  const text = readFileSync(file, 'utf8')
  if (!pin.test(text)) {
    console.error(`No version found in ${file} (looked for ${pin}). No file was changed.`)
    process.exit(1)
  }
  return [file, text.replace(pin, replacement)]
})
for (const [file, text] of updated) writeFileSync(file, text)

// Copies the new version of the server into Cargo.lock.
execSync('cargo update --workspace', { cwd: 'packages/backend', stdio: 'inherit' })
