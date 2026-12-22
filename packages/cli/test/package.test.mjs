import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test from 'node:test'

const entries = ['nyanbin', 'nyanbin/shared', 'nyanbin/shared/api', 'nyanbin/shared/protocol']

test('every entry point can be imported and, where Node.js allows it, required', async () => {
  const require = createRequire(import.meta.url)
  for (const entry of entries) {
    const module = await import(entry)
    assert.ok(Object.keys(module).length > 0, entry)
    if (process.features.require_module) assert.equal(require(entry), module, entry)
  }
})
