import { expect, test } from '@playwright/test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { LANGUAGES, matchLocale, translate, type Messages } from '../../packages/frontend/src/lib/messages'

const folder = join(process.cwd(), 'packages/frontend/locales')
const read = (locale: string): Messages => JSON.parse(readFileSync(join(folder, `${locale}.json`), 'utf8'))

/** Each message by its path, in the order of the file. */
const flatten = (messages: Messages, path = ''): [string, string][] =>
  Object.entries(messages).flatMap(([key, value]) =>
    typeof value === 'string' ? [[path + key, value] as [string, string]] : flatten(value, `${path}${key}.`),
  )

test('every language of the menu has its file, and every file is in the menu', () => {
  expect(readdirSync(folder).sort()).toEqual(Object.keys(LANGUAGES).map((locale) => `${locale}.json`).sort())
})

for (const locale of Object.keys(LANGUAGES)) {
  test(`${locale} has every message, with the same placeholders`, () => {
    // Which message, and what it needs filled in.
    const outline = (messages: Messages) =>
      flatten(messages).map(([key, value]) => `${key} ${(value.match(/\{\w+\}/g) ?? []).sort().join('')}`)
    expect(outline(read(locale))).toEqual(outline(read('en')))
    expect(flatten(read(locale)).filter(([, value]) => !value.trim())).toEqual([])
  })
}

test('a message is filled in, and a missing one shows its key', () => {
  const messages = { greeting: { cat: 'Hello {name}, you have {count} notes. {name}!' } }
  expect(translate(messages, 'greeting.cat', { name: '{count}', count: 2 })).toBe('Hello {count}, you have 2 notes. {count}!')
  expect(translate(messages, 'greeting.dog')).toBe('greeting.dog')
  expect(translate(messages, 'greeting')).toBe('greeting')
})

test('the first language that the browser prefers and the interface speaks is chosen', () => {
  for (const [preferred, locale] of [
    [['de-AT'], 'de'],
    [['zh-HK'], 'zh-TW'],
    [['zh-MO'], 'zh-TW'],
    [['zh-Hant-TW'], 'zh-TW'],
    [['zh-SG'], 'zh'],
    [['zh'], 'zh'],
    [['', 'not a tag', 'ko-KR', 'fr-CA', 'en'], 'fr'],
    [['ko-KR'], undefined],
  ] as const) {
    expect(matchLocale(preferred), String(preferred)).toBe(locale)
  }
})
