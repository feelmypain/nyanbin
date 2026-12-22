import { expect, test, type Page } from '@playwright/test'
import { reveal, seal } from '../../utils'
import { about, home } from '../support'

test('the back button asks before an unsaved link is lost, then goes back', async ({ page }) => {
  // The page is loaded only once, so that the history entries belong to the same document.
  await page.goto('/about')
  await home(page).click()
  await page.getByTestId('text-field').fill('History must not drop this link.')
  await page.getByTestId('create-button').click()
  await expect(page.getByTestId('create-result')).toBeVisible()
  const dialog = page.getByTestId('leave-dialog')

  await page.evaluate(() => history.back())
  await expect(dialog).toBeVisible()
  await expect(page).toHaveURL(/\/$/)
  await expect(page.getByTestId('create-result')).toBeVisible()

  await page.getByTestId('leave-confirm').click()
  await expect(page).toHaveURL(/\/about$/)
})

test.describe('leaving an open note', () => {
  // What the browser asks the page before it closes the tab or loads it again.
  const asksOnClosing = (page: Page) => page.evaluate(() => !dispatchEvent(new Event('beforeunload', { cancelable: true })))
  const file = (name: string, type = 'text/plain') => ({ name, type, size: 3, data: 'bnlh' })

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

  test('closing the tab asks until every attachment was saved or shown', async ({ page }) => {
    const picture = { name: 'dot.gif', type: 'image/gif', size: 42, data: 'R0lGODlhAQABAIAAAAAAAP___yH5BAEAAAAALAAAAAABAAEAAAIBRAA7' }
    await reveal(page, (await seal({ files: [file('saved.txt'), file('shown.txt'), picture, file('broken.png', 'image/png')] })).url)
    const files = page.getByTestId('revealed-files')
    const preview = (index: number) => files.getByRole('listitem').nth(index).getByRole('button').first().click()
    expect(await asksOnClosing(page)).toBe(true)
    await Promise.all([page.waitForEvent('download'), page.getByTestId('download-file-0').click()])
    await preview(1)
    await expect(files.locator('pre')).toHaveText('nya')
    await preview(2)
    await expect(files.getByRole('img')).toHaveJSProperty('complete', true)
    // What the browser cannot show has not been seen.
    await preview(3)
    await expect(files.getByRole('alert')).toBeVisible()
    expect(await asksOnClosing(page)).toBe(true)
    await Promise.all([page.waitForEvent('download'), page.getByTestId('download-file-3').click()])
    expect(await asksOnClosing(page)).toBe(false)
  })

  test('a note that can be opened again needs no question', async ({ page }) => {
    await reveal(page, (await seal({ maxReads: 2, files: [file('again.txt')] })).url)
    expect(await asksOnClosing(page)).toBe(false)
    await about(page).click()
    await expect(page).toHaveURL(/\/about$/)
  })
})
