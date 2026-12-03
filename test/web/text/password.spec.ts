import { expect, test } from '@playwright/test'
import { createNoteSuccessfully } from '../../utils'

test.describe('reveal gate password field', () => {
  test('a password note asks for its password up front', async ({ page }) => {
    const link = await createNoteSuccessfully(page, { text: 'Sealed by a password.', password: 'up-front' })
    await page.goto(link)
    await expect(page.getByTestId('show-note-password')).toBeVisible()
    await expect(page.getByTestId('show-note-password')).toHaveAttribute('required', '')
    await expect(page.getByTestId('show-note-password-toggle')).toHaveCount(0)
  })

  test('a link-secret note folds the password away, and a stray one does not stop it', async ({ page }) => {
    const text = 'The link secret alone opens this note.'
    const link = await createNoteSuccessfully(page, { text, maxReads: 1 })
    await page.goto(link)
    await expect(page.getByTestId('reveal-gate')).toBeVisible()
    await expect(page.getByTestId('show-note-password')).toBeHidden()

    // Typed by mistake or filled by a password manager: the one read must still open the note.
    await page.getByTestId('show-note-password-toggle').click()
    await page.getByTestId('show-note-password').fill('not-this-notes-password')
    await page.getByTestId('show-note-button').click()
    await expect(page.getByTestId('result')).toContainText(text)
  })
})
