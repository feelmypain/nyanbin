import { expect, test } from '@playwright/test'
import { checkLinkForText, createNoteSuccessfully } from '../../utils'
import { about, hold, refuse } from '../support'

const SHORT = '**/api/short/*'

test.describe('web short links', () => {
  test('notes without a password cannot mint a short link', async ({ page }) => {
    await createNoteSuccessfully(page, { text: 'No second factor, no guessable code.' })
    await expect(page.getByTestId('create-result')).toBeVisible()
    await expect(page.getByTestId('create-short')).toHaveCount(0)
    await expect(page.getByTestId('short-link')).toHaveCount(0)
  })

  test('password-protected notes mint a short link that resolves and decrypts', async ({ page }) => {
    const text = 'Short codes stay sealed behind the password.'
    const password = 'nyan-second-factor'
    await createNoteSuccessfully(page, { text, password })
    await page.getByTestId('create-short').click()
    const shortUrl = await page.getByTestId('short-link').inputValue()
    // Bare short URL: the 6-digit code alone reveals nothing; only the password decrypts.
    expect(shortUrl).toMatch(/^https?:\/\/[^\s]+\/s\/[0-9]{6}$/)
    expect(shortUrl).not.toContain('#')

    await page.goto('about:blank')
    await page.goto(shortUrl)
    await expect(page.getByTestId('reveal-gate')).toBeVisible()
    // The redirect target carries no fragment either.
    expect(page.url()).toMatch(/\/note\/[A-Za-z0-9]{32}$/)
    await page.getByTestId('show-note-password').fill(password)
    await page.getByTestId('show-note-button').click()
    await expect(page.getByTestId('result')).toContainText(text)
  })

  test('a revoked note kills its short code', async ({ page }) => {
    await createNoteSuccessfully(page, { text: 'Dead notes take their codes along.', password: 'nyan-pw' })
    await page.getByTestId('create-short').click()
    const shortUrl = await page.getByTestId('short-link').inputValue()
    await page.getByTestId('revoke-button').click()
    await expect(page.getByTestId('create-result')).toContainText(/revoked/i)

    await page.goto('about:blank')
    await page.goto(shortUrl)
    await expect(page.getByRole('heading', { name: /points nowhere/i })).toBeVisible()
  })

  test('a consumed note kills its short code', async ({ page }) => {
    const text = 'One reveal, then the code dies too.'
    const password = 'nyan-pw'
    const link = await createNoteSuccessfully(page, { text, password, maxReads: 1 })
    await page.getByTestId('create-short').click()
    const shortUrl = await page.getByTestId('short-link').inputValue()

    await checkLinkForText(page, { link, text, password })

    await page.goto('about:blank')
    await page.goto(shortUrl)
    await expect(page.getByRole('heading', { name: /points nowhere/i })).toBeVisible()
  })

  test('malformed short codes are rejected locally', async ({ page }) => {
    await page.goto('/s/12ab56')
    await expect(page.getByRole('heading', { name: /malformed/i })).toBeVisible()
  })

  test('a lookup says when to try again, and when short links are paused', async ({ page }) => {
    await refuse(page, SHORT, 429, 'rate_limited', { 'retry-after': '60' })
    await page.goto('/s/123456')
    await expect(page.getByRole('alert')).toContainText('Try again in 1 minute.')
    await page.unroute(SHORT)
    await refuse(page, SHORT, 503, 'short_disabled')
    await page.getByRole('button', { name: 'Try again' }).click()
    await expect(page.getByRole('alert')).toContainText('paused short links')
  })

  test('a late lookup does not lead the visitor away from where they are', async ({ page }) => {
    const release = await hold(page, SHORT, (route) => route.fulfill({ json: { id: 'A'.repeat(32) } }))
    await page.goto('/s/123456')
    await about(page).click()
    await expect(page).toHaveURL(/\/about$/)
    const answered = page.waitForResponse(SHORT)
    release()
    await answered
    // Long enough for the page to follow the answer, if it still did.
    await page.waitForTimeout(300)
    await expect(page).toHaveURL(/\/about$/)
  })
})
