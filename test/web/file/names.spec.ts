import { expect, test } from '@playwright/test'

test('rejects a non-portable attachment name before reserving a note', async ({ page }) => {
  let reserveRequests = 0
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/notes/reserve') reserveRequests += 1
  })
  await page.goto('/')
  // Dotfiles pass a naive path check but are refused by the protocol's portable-name rule.
  await page.getByTestId('file-upload').setInputFiles({
    name: '.env',
    mimeType: 'text/plain',
    buffer: Buffer.from('nya'),
  })
  await page.getByTestId('create-button').click()
  await expect(page.getByRole('alert')).toContainText(/attachment name/i)
  await expect(page.getByTestId('create-result')).toHaveCount(0)
  expect(reserveRequests).toBe(0)
})
