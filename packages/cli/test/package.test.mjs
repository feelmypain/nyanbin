import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import test from 'node:test'
import ts from 'typescript'

const entries = ['nyanbin', 'nyanbin/shared', 'nyanbin/shared/api', 'nyanbin/shared/protocol']

test('every entry point can be imported and, where Node.js allows it, required', async () => {
  const require = createRequire(import.meta.url)
  for (const entry of entries) {
    const module = await import(entry)
    assert.ok(Object.keys(module).length > 0, entry)
    if (process.features.require_module) assert.equal(require(entry), module, entry)
  }
})

test('uploadPayload is the older name of sealNote', async () => {
  const { sealNote, uploadPayload } = await import('nyanbin')
  assert.equal(uploadPayload, sealNote)
})

test('the types need no Node.js types', () => {
  const program = ts.createProgram(['dist/index.d.ts', 'dist/shared/shared.d.ts'].map((path) => resolve(path)), {
    types: [], noEmit: true, strict: true, module: ts.ModuleKind.NodeNext, target: ts.ScriptTarget.ES2022, skipLibCheck: false,
  })
  const problems = ts.getPreEmitDiagnostics(program).map(({ messageText }) => ts.flattenDiagnosticMessageText(messageText, ' '))
  assert.deepEqual(problems, [])
  assert.ok(!program.getSourceFiles().some(({ fileName }) => fileName.includes('@types/node')))
})
