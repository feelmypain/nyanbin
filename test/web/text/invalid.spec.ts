import { expect, test } from '@playwright/test'

test('a malformed note address is an incomplete link, without asking the server', async ({ page }) => {
  const noteRequests: string[] = []
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname
    if (path.startsWith('/api/notes/')) noteRequests.push(path)
  })
  await page.goto(`/note/truncated-id#${'A'.repeat(43)}`)
  await expect(page.getByRole('heading', { name: 'This secret link is incomplete.' })).toBeVisible()
  expect(noteRequests).toEqual([])
})
