import { expect, test } from '@playwright/test'
import { addFiles, FileProblem, mimeType, readFile } from '../../packages/frontend/src/lib/files'

const file = (name: string, type = '', content = 'content') => new File([content], name, { type })

test('a taken name gets a number', () => {
  const files = addFiles([file('image.png')], [file('image.png'), file('image.png', 'image/png', 'third'), file('other')])
  expect(files.map(({ name }) => name)).toEqual(['image.png', 'image-2.png', 'image-3.png', 'other'])
  expect(files[2].type).toBe('image/png')
  expect(files[2].size).toBe(5)
})

test('a type is sent as the envelope takes it', () => {
  for (const [given, sent] of [
    ['text/plain', 'text/plain'],
    ['text/plain;charset=utf-8', 'text/plain'],
    ['', 'application/octet-stream'],
    ['strange', 'application/octet-stream'],
  ]) {
    expect(mimeType(file('a', given)), given).toBe(sent)
  }
})

test('a file is read whole, and one that cannot be is named', async () => {
  expect(await readFile(file('a.txt', 'text/plain', 'cat'))).toEqual({ name: 'a.txt', type: 'text/plain', size: 3, data: 'Y2F0' })
  const hidden = file('.env')
  await expect(readFile(hidden)).rejects.toMatchObject({ file: hidden, key: 'create.errors.file_name' })
  const gone = Object.assign(file('gone.txt'), { arrayBuffer: () => Promise.reject(new DOMException('Gone', 'NotReadableError')) })
  await expect(readFile(gone)).rejects.toBeInstanceOf(FileProblem)
  await expect(readFile(gone)).rejects.toMatchObject({ file: gone, key: 'create.errors.file_unreadable' })
})
