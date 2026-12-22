import { expect, test } from '@playwright/test'
import { basename } from 'node:path'
import { Files } from '../../files'
import { checkDownload, createNoteSuccessfully, reveal } from '../../utils'

test.describe('web file flow', () => {
  test('one reveal exposes multiple independently downloadable files', async ({ page }) => {
    const files = [Files.PDF, Files.Image]
    await reveal(page, await createNoteSuccessfully(page, { text: 'Two attachments', files }))
    for (const [index, file] of files.entries()) {
      await expect(page.getByTestId('revealed-files')).toContainText(basename(file))
      await checkDownload(page, index, file)
    }
  })

  test('shows only safe local previews after reveal', async ({ page }) => {
    const link = await createNoteSuccessfully(page, { files: [Files.Image], password: 'blue-cat' })
    await reveal(page, link, 'blue-cat')
    await expect(page.getByTestId('revealed-files')).toContainText('image.jpg')
    const toggle = page.getByTestId('revealed-files').getByRole('button', { name: /preview/i })
    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
    await toggle.click()
    await expect(toggle).toHaveAttribute('aria-expanded', 'true')
    const preview = page.getByTestId('revealed-files').locator('img')
    await expect(preview).toBeVisible()
    expect(await preview.getAttribute('src')).toMatch(/^blob:/)
    await toggle.click()
    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
    await expect(preview).toHaveCount(0)
  })
})
