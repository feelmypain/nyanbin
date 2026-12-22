import { expect, test } from '@playwright/test'
import { parseBlocks, parseInline } from '../../packages/frontend/src/lib/markdown'

test('blocks', () => {
  expect(parseBlocks(['# One', '### Three', '> said', 'a', 'b', '', '- x', '* y', '', '* * *', '---'].join('\r\n'))).toEqual([
    { kind: 'h1', text: 'One' },
    { kind: 'h3', text: 'Three' },
    { kind: 'quote', text: 'said' },
    { kind: 'paragraph', lines: ['a', 'b'] },
    { kind: 'list', lines: ['x', 'y'] },
    { kind: 'rule' },
    { kind: 'rule' },
  ])
})

test('code fences lose no text', () => {
  expect(parseBlocks('```js\n# code\n\n- code\n```\nafter')).toEqual([
    { kind: 'code', lines: ['# code', '', '- code'] },
    { kind: 'paragraph', lines: ['after'] },
  ])
  expect(parseBlocks('```\nnever closed')).toEqual([{ kind: 'code', lines: ['never closed'] }])
  // On one line it is inline code, and what follows is ordinary text.
  expect(parseBlocks('```hunter2```\nafter')).toEqual([{ kind: 'paragraph', lines: ['```hunter2```', 'after'] }])
  expect(parseBlocks('```\ncode\n``` trailing\nmore\n```')).toEqual([{ kind: 'code', lines: ['code', '``` trailing', 'more'] }])
})

test('a longer fence holds a shorter one', () => {
  expect(parseBlocks('````md\n```js\nx\n```\n`````\nafter')).toEqual([
    { kind: 'code', lines: ['```js', 'x', '```'] },
    { kind: 'paragraph', lines: ['after'] },
  ])
  expect(parseBlocks('```\na\n````  \nb')).toEqual([
    { kind: 'code', lines: ['a'] },
    { kind: 'paragraph', lines: ['b'] },
  ])
  expect(parseBlocks('````like this````')).toEqual([{ kind: 'paragraph', lines: ['````like this````'] }])
  expect(parseBlocks('``\ntwo')).toEqual([{ kind: 'paragraph', lines: ['``', 'two'] }])
})

test('inline marks and links', () => {
  expect(parseInline('a **b** *c* `d` [e](https://example.com/f_(g)) h')).toEqual([
    { kind: 'text', text: 'a ' },
    { kind: 'strong', text: 'b' },
    { kind: 'text', text: ' ' },
    { kind: 'em', text: 'c' },
    { kind: 'text', text: ' ' },
    { kind: 'code', text: 'd' },
    { kind: 'text', text: ' ' },
    { kind: 'link', text: 'e', href: 'https://example.com/f_(g)' },
    { kind: 'text', text: ' h' },
  ])
})

test('inline code stands between one, two or three backticks', () => {
  expect(parseInline('```hunter2``` ``x`` `y')).toEqual([
    { kind: 'code', text: 'hunter2' },
    { kind: 'text', text: ' ' },
    { kind: 'code', text: 'x' },
    { kind: 'text', text: ' `y' },
  ])
})

test('a link that could run something stays text', () => {
  for (const target of ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'data:text/html,x', 'vbscript:x', 'file:///etc/passwd', '//example.com', '/about']) {
    const text = `[click](${target})`
    expect(parseInline(text), target).toEqual([{ kind: 'text', text }])
  }
})

test('hostile text is parsed in linear time', () => {
  const started = performance.now()
  for (const text of ['[', '[a](', '*', '**a', '`', '```a``', '[a](('].map((part) => part.repeat(100_000))) {
    expect(parseInline(text).map((part) => part.text).join('').length).toBeLessThanOrEqual(text.length)
  }
  expect(performance.now() - started).toBeLessThan(5_000)
})
