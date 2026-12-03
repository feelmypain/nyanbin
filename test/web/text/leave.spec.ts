import { expect, test, type Page } from '@playwright/test'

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
    const about = page.getByRole('navigation', { name: 'Main navigation' }).getByRole('link', { name: 'About' })
    const dialog = page.getByTestId('leave-dialog')

    await about.click()
    await expect(dialog).toBeVisible()
    await dialog.getByRole('button', { name: 'Stay on this page' }).click()
    await expect(dialog).toBeHidden()
    await expect(page).toHaveURL(/\/$/)
    await expect(page.getByTestId('create-result')).toBeVisible()

    await about.click()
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
