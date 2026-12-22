import { expect, test, type Page } from '@playwright/test'
import { reveal } from '../../utils'

const text = (name: string, mimeType = 'text/plain') => ({ name, mimeType, buffer: Buffer.from(`content of ${name}`) })

test('a file that can no longer be read is named, and removing it is enough', async ({ page }) => {
  // Browsers fail like this once a picked file was changed, moved, or deleted.
  await page.addInitScript(() => {
    const read = Blob.prototype.arrayBuffer
    Blob.prototype.arrayBuffer = function (this: File) {
      return this.name === 'moved.txt' ? Promise.reject(new DOMException('Gone', 'NotReadableError')) : read.call(this)
    }
  })
  await page.goto('/')
  await page.getByTestId('file-upload').setInputFiles([text('fine.txt'), text('moved.txt')])
  await page.getByTestId('create-button').click()
  await expect(page.getByRole('alert')).toHaveText('“moved.txt” could not be read. Remove it and add it again.')
  await page.getByTestId('remove-file-1').click()
  await expect(page.getByRole('alert')).toHaveCount(0)
  await page.getByTestId('create-button').click()
  await expect(page.getByTestId('create-result')).toBeVisible()
})

test('what cannot be read is left out at once, and named', async ({ page }) => {
  // A folder can be dropped like a file, and only fails once it is read.
  await page.addInitScript(() => {
    const { stream } = Blob.prototype
    Blob.prototype.stream = function (this: File) {
      if (!this.name.startsWith('folder')) return stream.call(this)
      return new ReadableStream({ start: (controller) => controller.error(new DOMException('Gone', 'NotFoundError')) })
    }
  })
  await page.goto('/')
  await page.getByTestId('file-upload').setInputFiles([text('folder one'), text('fine.txt'), text('folder two')])
  await expect(page.getByRole('alert')).toContainText('left out: folder one, folder two.')
  await expect(page.getByTestId('attachment-list').getByRole('listitem')).toHaveCount(1)
  await page.getByTestId('create-button').click()
  await expect(page.getByTestId('create-result')).toBeVisible()
})

test('a folder that is found out while the note is being created is left out as well', async ({ page }) => {
  await page.addInitScript(() => {
    // Fails only once the page is told to.
    const until = (event: string) =>
      new Promise<never>((_, reject) => addEventListener(event, () => reject(new DOMException('Gone', 'NotFoundError'))))
    Blob.prototype.stream = () => new ReadableStream({ start: () => until('looked') })
    Blob.prototype.arrayBuffer = () => until('read')
  })
  await page.goto('/')
  await page.getByTestId('text-field').fill('With a folder.')
  await page.getByTestId('file-upload').setInputFiles([text('folder')])
  await page.getByTestId('create-button').click()
  await page.evaluate(() => dispatchEvent(new Event('looked')))
  await expect(page.getByTestId('attachment-list')).toHaveCount(0)
  await page.evaluate(() => dispatchEvent(new Event('read')))
  await expect(page.getByRole('alert')).toContainText('left out: folder.')
})

test('a file gets a name that every system takes', async ({ page }) => {
  await page.goto('/')
  await page.getByTestId('file-upload').setInputFiles([text('.env'), text('aux.txt')])
  await page.getByTestId('create-button').click()
  await reveal(page, await page.getByTestId('share-link').inputValue())
  const files = page.getByTestId('revealed-files').getByRole('listitem')
  await expect(files.nth(0)).toContainText('_env')
  await expect(files.nth(1)).toContainText('_aux.txt')
})

test('a second attachment with a taken name gets a numbered one', async ({ page }) => {
  await page.goto('/')
  for (const name of ['notes.txt', 'notes.txt']) await page.getByTestId('file-upload').setInputFiles(text(name))
  await page.getByTestId('create-button').click()
  await reveal(page, await page.getByTestId('share-link').inputValue())
  const files = page.getByTestId('revealed-files').getByRole('listitem')
  await expect(files.nth(0)).toContainText('notes.txt')
  await expect(files.nth(1)).toContainText('notes-2.txt')
})

test('a file type that the envelope does not take does not stop the note', async ({ page }) => {
  await page.goto('/')
  await page.getByTestId('file-upload').setInputFiles([text('a.txt', 'text/plain; charset=utf-8'), text('b.bin', 'strange')])
  await page.getByTestId('create-button').click()
  await reveal(page, await page.getByTestId('share-link').inputValue())
  const files = page.getByTestId('revealed-files').getByRole('listitem')
  await expect(files.nth(0)).toContainText('text/plain')
  await expect(files.nth(1)).toContainText('application/octet-stream')
})

test('a file dropped anywhere on the page becomes an attachment', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByTestId('field-expiry')).toBeEnabled()
  await page.getByRole('heading', { level: 1 }).dispatchEvent('drop', {
    dataTransfer: await page.evaluateHandle(() => {
      const transfer = new DataTransfer()
      transfer.items.add(new File(['dropped'], 'dropped.txt', { type: 'text/plain' }))
      return transfer
    }),
  })
  await expect(page.getByTestId('attachment-list')).toContainText('dropped.txt')
})

test('a preview that the browser cannot draw says so', async ({ page }) => {
  await page.goto('/')
  await page.getByTestId('file-upload').setInputFiles([text('broken.png', 'image/png'), text('notes.txt')])
  await page.getByTestId('create-button').click()
  await reveal(page, await page.getByTestId('share-link').inputValue())
  const files = page.getByTestId('revealed-files')
  await files.getByRole('button', { name: 'Preview' }).first().click()
  await expect(files.getByRole('alert')).toHaveText('This file cannot be shown here. Download it instead.')
  await files.getByRole('button', { name: 'Preview', exact: true }).click()
  await expect(files.locator('pre')).toHaveText('content of notes.txt')
})

test.describe('pasting', () => {
  test.skip(({ browserName }) => browserName !== 'chromium', 'Constructing clipboard files is supported by Chromium')

  const paste = (page: Page, target: string, texts: Record<string, string>) =>
    page.locator(target).evaluate((element, texts) => {
      const transfer = new DataTransfer()
      for (const [type, value] of Object.entries(texts)) transfer.setData(type, value)
      transfer.items.add(new File(['pixels'], 'image.png', { type: 'image/png' }))
      element.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: transfer }))
    }, texts)

  test.beforeEach(async ({ page }) => {
    await page.goto('/')
    await expect(page.getByTestId('field-expiry')).toBeEnabled()
  })

  test('works without a field in focus, one picture after another', async ({ page }) => {
    await paste(page, 'body', {})
    await paste(page, 'body', {})
    const files = page.getByTestId('attachment-list').getByRole('listitem')
    await expect(files.nth(0)).toContainText('image.png')
    await expect(files.nth(1)).toContainText('image-2.png')
    await page.getByTestId('create-button').click()
    await expect(page.getByTestId('create-result')).toBeVisible()
  })

  test('takes the text that an office program copied, not its picture', async ({ page }) => {
    await paste(page, '#note-text', { 'text/plain': 'Budget', 'text/html': '<b>Budget</b>' })
    await expect(page.getByTestId('attachment-list')).toHaveCount(0)
  })
})
