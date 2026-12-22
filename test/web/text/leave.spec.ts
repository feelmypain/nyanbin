import { expect, test, type Page } from '@playwright/test'
import { reveal, seal } from '../../utils'
import { about } from '../support'

// Creates a note from the composer already on screen, without a page load, so that the
// history entries before it belong to the same document.
async function createInPlace(page: Page, text: string): Promise<void> {
  await expect(page.getByTestId('create-form')).toBeVisible()
  await page.getByTestId('text-field').fill(text)
  await page.getByTestId('create-button').click()
  await expect(page.getByTestId('create-result')).toBeVisible()
}

test.describe('leaving an unsaved secret link', () => {
  test('a navigation link asks first, then stays or leaves', async ({ page }) => {
    await page.goto('/')
    await createInPlace(page, 'This link is shown only once.')
    const dialog = page.getByTestId('leave-dialog')

    await about(page).click()
    await expect(dialog).toBeVisible()
    await dialog.getByRole('button', { name: 'Stay on this page' }).click()
    await expect(dialog).toBeHidden()
    await expect(page).toHaveURL(/\/$/)
    await expect(page.getByTestId('create-result')).toBeVisible()

    await about(page).click()
    await expect(dialog).toBeVisible()
    await page.getByTestId('leave-confirm').click()
    await expect(page).toHaveURL(/\/about$/)
  })

  test('the back button asks first, then goes back', async ({ page }) => {
    await page.goto('/about')
    await page.getByRole('banner').getByRole('link', { name: /home$/ }).click()
    await expect(page).toHaveURL(/\/$/)
    await createInPlace(page, 'History must not drop this link.')
    const dialog = page.getByTestId('leave-dialog')

    await page.evaluate(() => history.back())
    await expect(dialog).toBeVisible()
    await expect(page).toHaveURL(/\/$/)
    await expect(page.getByTestId('create-result')).toBeVisible()

    await page.getByTestId('leave-confirm').click()
    await expect(page).toHaveURL(/\/about$/)
  })
})

test.describe('leaving an open note', () => {
  // What the browser asks the page before it closes the tab or loads it again.
  const asksOnClosing = (page: Page) => page.evaluate(() => !dispatchEvent(new Event('beforeunload', { cancelable: true })))
  const file = (name: string) => ({ name, type: 'text/plain', size: 3, data: 'bnlh' })

  test('a link away from the only copy asks first', async ({ page }) => {
    await reveal(page, (await seal({ text: 'Nobody else has this.' })).url)
    const dialog = page.getByTestId('leave-dialog')
    await about(page).click()
    await expect(dialog).toContainText('Leave the only copy of this note?')
    await dialog.getByRole('button', { name: 'Stay on this page' }).click()
    await expect(page.getByTestId('result')).toContainText('Nobody else has this.')
    // Whoever closes the tab has read the text.
    expect(await asksOnClosing(page)).toBe(false)
    await about(page).click()
    await page.getByTestId('leave-confirm').click()
    await expect(page).toHaveURL(/\/about$/)
  })

  test('closing the tab asks while an attachment is untouched', async ({ page }) => {
    await reveal(page, (await seal({ files: [file('saved.txt'), file('shown.txt')] })).url)
    expect(await asksOnClosing(page)).toBe(true)
    await Promise.all([page.waitForEvent('download'), page.getByTestId('download-file-0').click()])
    expect(await asksOnClosing(page)).toBe(true)
    await page.getByRole('button', { name: 'Preview' }).last().click()
    await expect(page.getByTestId('revealed-files').locator('pre')).toHaveText('nya')
    expect(await asksOnClosing(page)).toBe(false)
  })

  test('a note that can be opened again needs no question', async ({ page }) => {
    await reveal(page, (await seal({ maxReads: 2, files: [file('again.txt')] })).url)
    expect(await asksOnClosing(page)).toBe(false)
    await about(page).click()
    await expect(page).toHaveURL(/\/about$/)
  })
})
