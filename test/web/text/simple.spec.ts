import { expect, test } from '@playwright/test'
import { checkLinkForText, createNoteSuccessfully, reveal } from '../../utils'

test.describe('web text flow', () => {
  test('creates and explicitly reveals literal text', async ({ page }) => {
    const text = 'Blue cats keep this <script>window.__nyanbin_xss = true</script> literal.'
    const link = await createNoteSuccessfully(page, { text, format: 'plain' })
    await checkLinkForText(page, { link, text })
    expect(await page.evaluate(() => '__nyanbin_xss' in window)).toBe(false)
  })

  test('opens reveal separately and starts another note without revoking', async ({ page }) => {
    const text = 'Keep creator controls while the reveal page opens.'
    const link = await createNoteSuccessfully(page, { text })
    const revealPagePromise = page.waitForEvent('popup')
    await page.getByRole('link', { name: 'Open reveal page' }).click()
    const revealPage = await revealPagePromise

    await expect(page.getByTestId('revoke-button')).toBeVisible()
    await page.getByTestId('create-another').click()
    await expect(page.getByTestId('create-form')).toBeVisible()
    await expect(page.getByTestId('text-field')).toHaveValue('')

    await reveal(revealPage, link)
    await expect(revealPage.getByTestId('result')).toContainText(text)
  })

  test('round-trips source code', async ({ page }) => {
    const text = 'const nyan = "sealed"'
    const link = await createNoteSuccessfully(page, { text, format: 'source' })
    await checkLinkForText(page, { link, text })
  })
})
