import { expect, test } from '@playwright/test'
import { colorize } from '../../packages/frontend/src/lib/source'

test('code is split into colored parts', () => {
  expect(colorize('const a = "b\\"c" + 1.5 // done')).toEqual([
    { kind: 'keyword', text: 'const' },
    { kind: 'plain', text: ' a = ' },
    { kind: 'string', text: '"b\\"c"' },
    { kind: 'plain', text: ' + ' },
    { kind: 'numeric', text: '1.5' },
    { kind: 'plain', text: ' ' },
    { kind: 'comment', text: '// done' },
  ])
})

test('an opener that never closes is plain, and what follows still gets its colors', () => {
  expect(colorize("don't return 1")).toEqual([
    { kind: 'plain', text: "don't " },
    { kind: 'keyword', text: 'return' },
    { kind: 'plain', text: ' ' },
    { kind: 'numeric', text: '1' },
  ])
})

test('no character is lost, and long lines take linear time', () => {
  const started = performance.now()
  for (const part of ["'", '"', '`', '/*', "a'b", '"a" ', 'if ', '\\"', '\ud83d\ude3a']) {
    const line = part.repeat(50_000)
    expect(colorize(line).map(({ text }) => text).join('')).toBe(line)
  }
  expect(performance.now() - started).toBeLessThan(5_000)
})
