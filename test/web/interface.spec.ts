import { expect, test } from '@playwright/test'
import { createRequire } from 'node:module'
import german from '../../packages/frontend/locales/de.json'
import { LANGUAGES } from '../../packages/frontend/src/lib/messages'
import { createNoteSuccessfully, parseNoteLink, seal, SERVER } from '../utils'
import { changeStatus, watchClipboard } from './support'

const { encode } = createRequire(`${process.cwd()}/packages/frontend/package.json`)('uqr') as typeof import('../../packages/frontend/node_modules/uqr')

test.describe('languages', () => {
  test('each one loads, sets the reading direction, fits the window, and is kept', async ({ page }) => {
    await page.goto('/')
    const title = page.getByRole('heading', { level: 1 })
    const titles = new Set([await title.textContent()])
    for (const locale of Object.keys(LANGUAGES).filter((locale) => locale !== 'en')) {
      await page.getByRole('banner').getByRole('combobox').selectOption(locale)
      await expect(page.locator('html')).toHaveAttribute('lang', locale)
      await expect(page.locator('html')).toHaveAttribute('dir', locale === 'ar' ? 'rtl' : 'ltr')
      titles.add(await title.textContent())
      const themes = page.getByRole('contentinfo').getByRole('combobox')
      const themesWidth = await themes.evaluate((menu: HTMLElement) => menu.offsetWidth)
      for (const width of [320, 600, 700, 900]) {
        await page.setViewportSize({ width, height: 800 })
        expect(await page.evaluate(() => document.documentElement.scrollWidth), `${locale} at ${width} px`).toBeLessThanOrEqual(width)
        expect(await themes.evaluate((menu: HTMLElement) => menu.offsetWidth), `the theme menu in ${locale} at ${width} px`).toBe(themesWidth)
      }
    }
    expect(titles.size).toBe(Object.keys(LANGUAGES).length)
    await page.goto('/')
    await expect(page.locator('html')).toHaveAttribute('lang', 'zh-TW')
  })

  for (const [browser, page] of [['de-AT', 'de'], ['zh-HK', 'zh-TW'], ['zh-SG', 'zh'], ['ko-KR', 'en']]) {
    test.describe(`a browser in ${browser}`, () => {
      test.use({ locale: browser })
      test(`gets the page in ${page}`, async ({ page: tab }) => {
        await tab.goto('/about')
        await expect(tab.locator('html')).toHaveAttribute('lang', page)
      })
    })
  }

  test('Japanese and Chinese get the display font for their characters', async ({ page }) => {
    await page.goto('/')
    for (const locale of ['ja', 'zh']) {
      await page.getByRole('banner').getByRole('combobox').selectOption(locale)
      await expect(page.locator('html')).toHaveAttribute('lang', locale)
      const characters = (await page.getByRole('heading', { level: 1 }).textContent())?.trim() ?? ''
      // The browser itself says which faces cover a text. Without any, it would answer with none.
      const faces = () => page.evaluate((text) => document.fonts.load('700 1rem "M PLUS Rounded 1c"', text).then((loaded) => loaded.length), characters)
      await expect.poll(faces, { message: locale }).toBeGreaterThan(1)
    }
  })

  test('one that cannot be loaded changes nothing, and can be chosen again', async ({ page }) => {
    await page.goto('/')
    const german = /\/de\.[\w-]+\.json$/
    await page.route(german, (route) => route.abort())
    const menu = page.getByRole('banner').getByRole('combobox')
    await menu.selectOption('de')
    await expect(menu).toHaveValue('en')
    await page.unroute(german)
    await menu.selectOption('de')
    await expect(page.locator('html')).toHaveAttribute('lang', 'de')
  })
})

test('a color theme applies at once and is kept', async ({ page }) => {
  await page.goto('/')
  await page.getByRole('contentinfo').getByRole('combobox').selectOption('red')
  await expect(page.getByRole('heading', { level: 1 })).toContainText('red')
  await page.goto('/')
  await expect(page.locator('html')).toHaveAttribute('theme', 'red')
  await expect(page.getByRole('contentinfo').getByRole('combobox')).toHaveValue('red')
})

test('the result carries the exact link, on the clipboard and as a QR code', async ({ page }) => {
  const clipboard = await watchClipboard(page)
  const link = await createNoteSuccessfully(page, { text: 'Two ways to share.', password: 'pw' })
  const { size, data } = encode(link, { ecc: 'Q', border: 3 })
  await expect(page.getByTestId('share-qr').locator('svg')).toHaveAttribute('viewBox', `0 0 ${size} ${size}`)
  const drawn = await page.getByTestId('share-qr').locator('path').getAttribute('d')
  const dark = data.flatMap((row, y) => row.flatMap((on, x) => (on ? [`M${x} ${y}`] : [])))
  expect(drawn?.match(/M\d+ \d+/g)).toEqual(dark)

  await page.getByTestId('copy-link').click()
  await expect(page.getByTestId('copy-link')).toHaveText('Copied')
  expect(await clipboard()).toBe(link)
  await page.getByTestId('create-short').click()
  await page.getByTestId('copy-short').click()
  await expect(page.getByTestId('copy-short')).toHaveText('Copied')
  expect(await clipboard()).toBe(await page.getByTestId('short-link').inputValue())
  // Only one link can be on the clipboard.
  await expect(page.getByTestId('copy-link')).toHaveText('Copy link')
})

test('expiry and read limit are kept as chosen, and the expiry shown is that of the server', async ({ page }) => {
  const link = await createNoteSuccessfully(page, { text: 'Six hours.', expiresIn: 21_600, maxReads: 7 })
  const { lifecycle } = await (await fetch(`${SERVER}/api/notes/${parseNoteLink(link).id}`)).json()
  expect(lifecycle.remainingReads).toBe(7)
  expect(Math.abs(lifecycle.expiresAt - Date.now() - 21_600_000)).toBeLessThan(60_000)
  const expiry = await page.evaluate(
    (time) => new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short' }).format(time),
    lifecycle.expiresAt,
  )
  await expect(page.getByTestId('create-result')).toContainText(expiry)
  await page.goto(link)
  await expect(page.getByTestId('note-lifecycle')).toContainText(expiry)
})

test('expiry choices are exact and go up to what the instance allows', async ({ page }) => {
  await changeStatus(page, ({ limits, defaults }) => {
    limits.maxExpiresIn = 2_592_000
    defaults.expiresIn = 90
  })
  await page.goto('/')
  await expect(page.getByTestId('field-expiry')).toHaveValue('90')
  await expect(page.getByTestId('field-expiry').locator('option')).toHaveText([
    '1 minute', '90 seconds', '5 minutes', '30 minutes', '1 hour', '6 hours', '1 day', '7 days', '30 days',
  ])
})

test('the arrow keys change the text format', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByTestId('format-source')).toBeEnabled()
  await page.getByTestId('format-plain').focus()
  await page.keyboard.press('ArrowRight')
  await expect(page.getByTestId('format-source')).toBeChecked()
})

test.describe('an instance with a name and an imprint', () => {
  test('shows both, and its own logo only if it can be loaded', async ({ page }) => {
    await changeStatus(page, ({ branding }) => {
      Object.assign(branding, { name: 'Cat Paste', description: 'For cats only.', logoUrl: `${SERVER}/no-logo.png`, imprintUrl: 'https://example.com/imprint' })
    })
    await page.goto('/about')
    await expect(page).toHaveTitle(/Cat Paste/)
    await expect(page.getByRole('main')).toContainText('For cats only.')
    await expect(page.getByRole('banner').locator('svg')).toBeVisible()
    await page.getByRole('link', { name: 'Imprint' }).click()
    await expect(page.getByRole('main').getByRole('link')).toHaveAttribute('href', 'https://example.com/imprint')
  })

  test('does not deny its imprint while it cannot be asked', async ({ page }) => {
    await page.route('**/api/status', (route) => route.abort())
    await page.goto('/imprint')
    await expect(page.getByRole('alert')).toContainText('This Nyanbin instance is unavailable.')
    await page.unroute('**/api/status')
    await page.getByRole('button', { name: 'Try again' }).click()
    await expect(page.getByRole('main')).toContainText('No imprint address is configured')
  })
})

test.describe('ends of the road', () => {
  test.use({ locale: 'de-DE' })
  test('are explained in the visitor’s language, in focus, with a way back', async ({ page }) => {
    const note = await seal({ maxReads: 1 })
    await fetch(`${SERVER}/api/notes/${note.id}/reveal`, { method: 'POST' })
    for (const [address, title] of [
      ['/no/such/page', german.error.not_found_title],
      [note.url, german.show.missing_title],
      ['/note/short', german.show.invalid_title],
      ['/s/12ab56', german.short.invalid_title],
      ['/s/000000', german.short.missing_title],
    ]) {
      await page.goto('about:blank')
      await page.goto(address)
      const heading = page.getByRole('main').getByRole('heading', { level: 1 })
      await expect(heading).toHaveText(title)
      await expect(heading).toBeFocused()
      await expect(page.getByRole('main').getByRole('link')).toHaveAttribute('href', '/')
    }
    await page.getByRole('main').getByRole('link').click()
    await expect(page.getByTestId('create-form')).toBeVisible()
  })
})
