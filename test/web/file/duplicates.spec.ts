import { expect, test } from '@playwright/test'
import { readFile } from 'node:fs/promises'
import { Files } from '../../files'
import { reveal } from '../../utils'

test('a second attachment with a taken name gets a numbered one', async ({ page }) => {
  await page.goto('/')
  const upload = page.getByTestId('file-upload')
  await upload.setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('first') })
  await upload.setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('second') })
  const list = page.getByTestId('attachment-list')
  await expect(list).toContainText('notes.txt')
  await expect(list).toContainText('notes-2.txt')

  await page.getByTestId('create-button').click()
  await expect(page.getByTestId('create-result')).toBeVisible()
  await reveal(page, await page.getByTestId('share-link').inputValue())
  await expect(page.getByTestId('revealed-files')).toContainText('notes.txt')
  await expect(page.getByTestId('revealed-files')).toContainText('notes-2.txt')
})

test('screenshots pasted one after another keep separate names', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'Constructing clipboard files is supported by Chromium')
  const data = (await readFile(Files.Image)).toString('base64')
  await page.goto('/')
  await expect(page.getByTestId('create-form')).toBeVisible()
  for (let paste = 0; paste < 2; paste += 1) {
    await page.getByTestId('create-form').evaluate((form, base64) => {
      const bytes = Uint8Array.from(atob(base64), (character) => character.charCodeAt(0))
      const transfer = new DataTransfer()
      transfer.items.add(new File([bytes], 'image.png', { type: 'image/png' }))
      form.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, clipboardData: transfer }))
    }, data)
  }
  const list = page.getByTestId('attachment-list')
  await expect(list).toContainText('image.png')
  await expect(list).toContainText('image-2.png')
  await page.getByTestId('create-button').click()
  await expect(page.getByTestId('create-result')).toBeVisible()
})
