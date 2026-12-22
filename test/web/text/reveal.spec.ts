import { expect, test } from '@playwright/test'
import { readsLeft, seal, SERVER } from '../../utils'
import { about, hold, NOTE, refuse, REVEAL } from '../support'

test('the complete link can be pasted over an incomplete one', async ({ page }) => {
  const note = await seal({ text: 'Complete at last.' })
  await page.goto(note.url.slice(0, -5))
  await expect(page.getByRole('heading', { name: 'This secret link is incomplete.' })).toBeFocused()
  // Only the part after # changes, as when the link is pasted into the address bar.
  await page.goto(note.url)
  await page.getByTestId('show-note-button').click()
  await expect(page.getByTestId('result')).toContainText('Complete at last.')
})

test('a damaged link can be replaced after its only reveal', async ({ page }) => {
  const note = await seal({ text: 'Not lost.' })
  await page.goto(note.url.replace(/#./, (start) => (start === '#A' ? '#B' : '#A')))
  await page.getByTestId('show-note-button').click()
  await expect(page.getByRole('alert')).toContainText('probably damaged')
  expect(await readsLeft(note)).toBe('gone')
  // Another slip on the way to the right link costs nothing either.
  await page.goto(note.url.slice(0, -5))
  await expect(page.getByRole('alert')).toContainText('probably damaged')
  await page.goto(note.url)
  await expect(page.getByTestId('result')).toContainText('Not lost.')
})

test('an address that changes during a reveal does not lose the note', async ({ page }) => {
  const note = await seal({ text: 'Caught in between.' })
  const release = await hold(page, REVEAL)
  await page.goto(note.url)
  await page.getByTestId('show-note-button').click()
  await expect(page.getByTestId('show-note-button')).toBeDisabled()
  await page.goto(note.url.slice(0, -5))
  release()
  await expect(page.getByRole('alert')).toContainText('probably damaged')
  await page.goto(note.url)
  await expect(page.getByTestId('result')).toContainText('Caught in between.')
})

test('an open note stays although its address changes', async ({ page }) => {
  const note = await seal({ text: 'Open for good.' })
  await page.goto(note.url)
  await page.getByTestId('show-note-button').click()
  await expect(page.getByTestId('result')).toContainText('Open for good.')
  await page.goto(note.url.slice(0, -5))
  await page.goto(note.url)
  await expect(page).toHaveURL(note.url)
  await expect(page.getByTestId('result')).toContainText('Open for good.')
})

test('the only copy is called that, whoever used the other reveals', async ({ page }) => {
  const note = await seal({ maxReads: 2 })
  await page.goto(note.url)
  await expect(page.getByTestId('note-lifecycle')).toContainText('2')
  await fetch(`${SERVER}/api/notes/${note.id}/reveal`, { method: 'POST' })
  await page.getByTestId('show-note-button').click()
  await expect(page.getByTestId('result')).toContainText('this page holds the only copy')
})

test('a mistyped password can be corrected after the only reveal', async ({ page }) => {
  const note = await seal({ text: 'Not lost either.', password: 'blue cat' })
  await page.goto(note.url)
  await page.getByTestId('show-note-password').fill('blue cta')
  await page.getByTestId('show-note-button').click()
  await expect(page.getByRole('alert')).toContainText('does not open the note')
  await expect(page.getByRole('alert')).toBeFocused()
  expect(await readsLeft(note)).toBe('gone')
  await page.getByTestId('show-note-password').fill('blue cat')
  await page.getByTestId('show-note-button').click()
  await expect(page.getByTestId('result')).toContainText('Not lost either.')
  await expect(page.getByTestId('result')).toContainText('this page holds the only copy')
})

test('during a reveal the password is fixed and leaving asks first', async ({ page }) => {
  const note = await seal({ text: 'On its way.', password: 'blue cat' })
  const release = await hold(page, REVEAL)
  await page.goto(note.url)
  await page.getByTestId('show-note-password').fill('blue cat')
  await page.getByTestId('show-note-button').click()
  await expect(page.getByTestId('show-note-password')).toBeDisabled()
  await about(page).click()
  await expect(page.getByTestId('leave-dialog')).toContainText('Leave before the note is open?')
  await page.keyboard.press('Escape')
  release()
  await expect(page.getByTestId('result')).toContainText('On its way.')
})

test('only the server can say that a note is gone', async ({ page }) => {
  const note = await seal()
  // What a proxy answers while the app behind it is down.
  await page.route(NOTE, (route) => route.fulfill({ status: 404, contentType: 'text/html', body: '<h1>Not found</h1>' }))
  await page.goto(note.url)
  await expect(page.getByRole('alert')).toContainText('No reveal was consumed.')
  await page.unroute(NOTE)
  await page.getByRole('button', { name: 'Try again' }).click()
  await expect(page.getByRole('heading', { name: 'Ready when you are.' })).toBeFocused()
})

test('a refused reveal keeps the gate, and a failed one may have counted', async ({ page }) => {
  const note = await seal({ text: 'Third time lucky.' })
  await page.goto(note.url)
  await refuse(page, REVEAL, 429, 'rate_limited', { 'retry-after': '60' })
  await page.getByTestId('show-note-button').click()
  await expect(page.getByTestId('reveal-gate').getByRole('alert')).toContainText('No reveal was consumed. Try again in 1 minute.')
  await page.unroute(REVEAL)
  await refuse(page, REVEAL, 500, 'internal_error')
  await page.getByTestId('show-note-button').click()
  await expect(page.getByRole('alert')).toContainText('may already have consumed it')
  await page.unroute(REVEAL)
  await page.getByRole('button', { name: 'Check availability before retrying' }).click()
  await page.getByTestId('show-note-button').click()
  await expect(page.getByTestId('result')).toContainText('Third time lucky.')
})

test('a note without a reveal limit has nothing to lose', async ({ page }) => {
  const note = await seal({ text: 'Read me often.', maxReads: 0 })
  await page.goto(note.url)
  await expect(page.getByTestId('reveal-gate')).not.toContainText(/consume|remaining/i)
  await refuse(page, REVEAL, 500, 'internal_error')
  await page.getByTestId('show-note-button').click()
  await expect(page.getByRole('alert')).toContainText('Nothing was lost')
  await page.unroute(REVEAL)
  await page.getByRole('button', { name: 'Try again' }).click()
  await page.getByTestId('show-note-button').click()
  await expect(page.getByTestId('result')).toContainText('Read me often.')
  await expect(page.getByTestId('result')).not.toContainText('only copy')
})

test('the skip link leaves the secret in the address', async ({ page }) => {
  const note = await seal()
  await page.goto(note.url)
  await expect(page.getByTestId('reveal-gate')).toBeVisible()
  await page.getByRole('link', { name: 'Skip to content' }).focus()
  await page.keyboard.press('Enter')
  await expect(page.locator('main')).toBeFocused()
  expect(page.url()).toBe(note.url)
})
