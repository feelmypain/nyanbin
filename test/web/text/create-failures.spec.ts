import { expect, test, type Page } from '@playwright/test'
import { createNoteSuccessfully, parseNoteLink, readsLeft, seal, SERVER } from '../../utils'
import { about, changeStatus, hold, home, NOTE, refusal, refuse, RESERVE, watchClipboard } from '../support'

/** Creates a note whose upload arrives or not, and which the server then never confirms. */
async function createUnconfirmed(page: Page, text: string, { arrives }: { arrives: boolean }) {
  await page.route(NOTE, async (route) => {
    if (arrives && route.request().method() === 'PUT') await route.fetch()
    await route.abort()
  })
  await page.goto('/')
  await page.getByTestId('text-field').fill(text)
  await page.getByTestId('create-button').click()
  const view = page.getByTestId('create-unconfirmed')
  await expect(view.getByRole('alert')).toContainText('may have been stored all the same')
  await expect(view.getByRole('alert')).toBeFocused()
  return {
    view,
    link: await view.getByTestId('share-link').inputValue(),
    check: view.getByRole('button', { name: 'Check again' }),
    back: view.getByRole('button', { name: 'Back to the draft' }),
  }
}

test('the link appears although the answer to the upload was lost', async ({ page }) => {
  await page.route(NOTE, async (route) => {
    if (route.request().method() !== 'PUT') return route.fallback()
    await route.fetch()
    await route.abort()
  })
  const link = await createNoteSuccessfully(page, { text: 'Stored, but never confirmed.' })
  expect(await readsLeft(parseNoteLink(link))).toBe(1)
})

test('an upload that was cut off is sent once more', async ({ page }) => {
  let cutOff = false
  await page.route(NOTE, async (route) => {
    if (cutOff) return route.continue()
    cutOff = true
    await route.abort()
  })
  const link = await createNoteSuccessfully(page, { text: 'Arrived at the second try.' })
  expect(await readsLeft(parseNoteLink(link))).toBe(1)
})

test('a note that the server never confirms keeps its link', async ({ page }) => {
  const readClipboard = await watchClipboard(page)
  const { view, link, check } = await createUnconfirmed(page, 'Stored, as far as anyone knows.', { arrives: true })
  await view.getByTestId('copy-link').click()
  await expect.poll(readClipboard).toBe(link)
  await about(page).click()
  await page.getByTestId('leave-dialog').getByRole('button', { name: 'Stay on this page' }).click()

  await check.click()
  await expect(view.getByRole('alert').last()).toHaveText(/^The server could not be reached\./)
  await refuse(page, NOTE, 429, 'rate_limited', { 'retry-after': '30' })
  await check.click()
  await expect(view.getByRole('alert').last()).toContainText('Try again in 30 seconds.')
  await expect(view.getByRole('alert').last()).toBeFocused()
  await page.unroute(NOTE)
  await check.click()
  await expect(page.getByTestId('create-result').getByTestId('share-link')).toHaveValue(link)
  expect(await readsLeft(parseNoteLink(link))).toBe(1)
  // The link was copied before it was confirmed, so nothing is lost with it.
  await page.getByTestId('create-another').click()
  await expect(page.getByTestId('text-field')).toHaveValue('')
})

test('a note that never arrived is sent again by checking', async ({ page }) => {
  const { view, link, check } = await createUnconfirmed(page, 'Arrived in the end.', { arrives: false })
  for (const [message, ...error] of [
    [/larger than this instance allows/, 413, 'payload_too_large'],
    [/^This Nyanbin instance is unavailable\.$/, 403, ''],
  ] as [RegExp, ...Parameters<typeof refusal>][]) {
    await page.unroute(NOTE)
    await page.route(NOTE, (route) => (route.request().method() === 'PUT' ? route.fulfill(refusal(...error)) : route.fallback()))
    await check.click()
    await expect(view.getByRole('alert').last()).toHaveText(message)
  }
  await page.unroute(NOTE)
  await check.click()
  await expect(page.getByTestId('create-result').getByTestId('share-link')).toHaveValue(link)
  expect(await readsLeft(parseNoteLink(link))).toBe(1)
})

test('a note that is gone by the time it is asked for leads back to its draft', async ({ page }) => {
  const { link, check } = await createUnconfirmed(page, 'Read before anyone knew.', { arrives: true })
  await fetch(`${SERVER}/api/notes/${parseNoteLink(link).id}/reveal`, { method: 'POST' })
  await page.unroute(NOTE)
  await check.click()
  await expect(page.getByRole('heading', { name: 'This note is sleeping elsewhere.' })).toBeFocused()
  await page.getByRole('button', { name: 'Back to the draft' }).click()
  await expect(page.getByTestId('text-field')).toHaveValue('Read before anyone knew.')
  await page.getByTestId('create-button').click()
  await expect(page.getByTestId('create-result')).toBeVisible()
})

test('a question about leaving goes away once the link is confirmed', async ({ page }) => {
  const dialog = page.getByTestId('leave-dialog')
  const { link, check, back } = await createUnconfirmed(page, 'Confirmed at the last moment.', { arrives: true })
  for (const leave of [back, about(page)]) {
    await page.unroute(NOTE)
    const release = await hold(page, NOTE, (route) => (leave === back ? route.abort() : route.continue()))
    await check.click()
    await leave.click()
    await expect(dialog).toBeVisible()
    release()
    if (leave === back) await dialog.getByRole('button', { name: 'Stay on this page' }).click()
  }
  await expect(dialog).toBeHidden()
  await expect(page.getByRole('heading', { name: 'Your link is ready.' })).toBeFocused()
  await expect(page.getByTestId('share-link')).toHaveValue(link)
})

test('a check that hangs does not hold up the next note', async ({ page }) => {
  const text = page.getByTestId('text-field')
  const first = await createUnconfirmed(page, 'Asked for in vain.', { arrives: true })
  await page.unroute(NOTE)
  const release = await hold(page, new RegExp(parseNoteLink(first.link).id))
  await first.check.click()
  await first.back.click()
  await page.getByTestId('leave-confirm').click()
  await expect(text).toBeFocused()
  await expect(text).toHaveValue('Asked for in vain.')

  await page.route(NOTE, (route) => (route.request().url().includes(parseNoteLink(first.link).id) ? route.fallback() : route.abort()))
  await page.getByTestId('create-button').click()
  await expect(first.view.getByTestId('share-link')).not.toHaveValue(first.link)
  const second = await first.view.getByTestId('share-link').inputValue()
  await first.check.click()
  await expect(first.view.getByRole('alert')).toHaveCount(2)
  // What becomes of the first note no longer matters here.
  release()
  await expect(first.check).toBeEnabled()
  await expect(first.view.getByTestId('share-link')).toHaveValue(second)
})

test('a refused note keeps its draft and says why', async ({ page }) => {
  const text = 'Still here after every failure.'
  await page.goto('/')
  await page.getByTestId('text-field').fill(text)
  for (const [message, ...error] of [
    [/paused new notes/, 503, 'writes_disabled'],
    [/nearly out of storage/, 507, 'storage_pressure'],
    [/limit for new notes\..*Try again in 2 minutes\./, 429, 'rate_limited', { 'retry-after': '90' }],
    [/took longer than the server allows/, 404, 'reservation_not_found'],
    [/temporarily unavailable/, 502, ''],
    [/could not be created/, 400, 'invalid_request'],
  ] as [RegExp, ...Parameters<typeof refusal>][]) {
    await refuse(page, RESERVE, ...error)
    await page.getByTestId('create-button').click()
    await expect(page.getByRole('alert')).toHaveText(message)
    await expect(page.getByRole('alert')).toBeFocused()
    await expect(page.getByTestId('text-field')).toHaveValue(text)
    await page.unroute(RESERVE)
  }
  await page.getByTestId('create-button').click()
  await expect(page.getByTestId('create-result')).toBeVisible()
})

test('an instance restarted with smaller limits asks for another expiry', async ({ page }) => {
  let longest = 604_800
  await changeStatus(page, ({ limits, defaults }) => {
    limits.maxExpiresIn = longest
    defaults.expiresIn = 3_600
  })
  await page.goto('/')
  await page.getByTestId('text-field').fill('Meant for a week.')
  await page.getByTestId('field-expiry').selectOption('604800')
  longest = 3_600
  await refuse(page, RESERVE, 400, 'invalid_lifecycle')
  await page.getByTestId('create-button').click()
  await expect(page.getByRole('alert')).toHaveText("Choose an expiry within this instance's limit.")
  await expect(page.getByTestId('field-expiry')).toHaveValue('3600')
  await page.unroute(RESERVE)
  await page.getByTestId('create-button').click()
  await expect(page.getByTestId('create-result')).toBeVisible()
})

test('leaving asks first while the note is being created', async ({ page }) => {
  const release = await hold(page, RESERVE)
  await page.goto('/')
  await page.getByTestId('text-field').fill('Almost sealed.')
  await page.getByTestId('create-button').click()
  await about(page).click()
  const dialog = page.getByTestId('leave-dialog')
  await expect(dialog).toContainText('Leave before the link is ready?')
  await dialog.getByRole('button', { name: 'Stay on this page' }).click()
  // The logo leads to this page, where the note goes on. So there still is something to lose.
  await home(page).click()
  await page.getByTestId('leave-confirm').click()
  await expect(dialog).toBeHidden()
  await about(page).click()
  await expect(dialog).toBeVisible()
  // Now the link is there to be seen, and leaving would lose something else.
  release()
  await expect(dialog).toBeHidden()
  await expect(page.getByRole('heading', { name: 'Your link is ready.' })).toBeFocused()
})

test('a draft survives a look at another page', async ({ page }) => {
  await page.goto('/')
  await page.getByTestId('text-field').fill('Half a thought')
  await page.getByTestId('format-markdown').check()
  await page.getByTestId('file-upload').setInputFiles({ name: 'half.txt', mimeType: 'text/plain', buffer: Buffer.from('half') })
  await about(page).click()
  await expect(page.getByRole('heading', { name: 'About Nyanbin' })).toBeVisible()
  await page.goBack()
  await expect(page.getByTestId('text-field')).toHaveValue('Half a thought')
  await expect(page.getByTestId('format-markdown')).toBeChecked()
  await expect(page.getByTestId('attachment-list')).toContainText('half.txt')
})

test('another note is started only once the link was copied or given up', async ({ page }) => {
  await watchClipboard(page)
  await createNoteSuccessfully(page, { text: 'Shown only once.' })
  const another = page.getByTestId('create-another')
  await another.click()
  await page.getByTestId('leave-dialog').getByRole('button', { name: 'Stay on this page' }).click()
  await expect(page.getByTestId('share-link')).toBeVisible()
  await page.getByTestId('copy-link').click()
  await another.click()
  await expect(page.getByTestId('text-field')).toBeFocused()
})

test('a note that ended elsewhere is noticed', async ({ page }) => {
  const link = await createNoteSuccessfully(page, { text: 'Read by someone quick.', password: 'quick' })
  await fetch(`${SERVER}/api/notes/${parseNoteLink(link).id}/reveal`, { method: 'POST' })
  await page.getByTestId('create-short').click()
  await expect(page.getByRole('heading', { name: 'This note is sleeping elsewhere.' })).toBeFocused()
  await page.getByRole('button', { name: 'Create another note' }).click()
  await expect(page.getByTestId('create-form')).toBeVisible()
})

test('a revocation that failed says so and can be repeated', async ({ page }) => {
  const link = await createNoteSuccessfully(page, { text: 'Revoked at the second try.' })
  const release = await hold(page, NOTE, (route) => route.fulfill(refusal(429, 'rate_limited', { 'retry-after': '30' })))
  await page.getByTestId('revoke-button').click()
  // Leaving now would hide what became of it.
  await expect(page.getByTestId('create-another')).toBeDisabled()
  release()
  await expect(page.getByRole('alert')).toContainText('Try again in 30 seconds.')
  await page.unroute(NOTE)
  await page.getByTestId('revoke-button').click()
  await expect(page.getByRole('heading', { name: 'Note revoked.' })).toBeFocused()
  expect(await readsLeft(parseNoteLink(link))).toBe('gone')
  // The address stays the same, and the logo still leads to a new note.
  await home(page).click()
  await expect(page.getByTestId('create-form')).toBeVisible()
})

test('a browser without encryption names HTTPS before anything is spent', async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(Crypto.prototype, 'subtle', { value: undefined }))
  await page.goto('/')
  await expect(page.getByRole('alert')).toContainText('https://')
  await expect(page.getByTestId('text-field')).toBeDisabled()
  const note = await seal()
  await page.goto(note.url)
  await expect(page.getByRole('alert')).toContainText('https://')
  expect(await readsLeft(note)).toBe(1)
})
