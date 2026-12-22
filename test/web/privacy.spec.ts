import { expect, test, type BrowserContext } from '@playwright/test'
import { about, home } from './support'

/** Everything that the pages of a context send, and what their consoles complain about. */
function watch(context: BrowserContext) {
  const requests: { request: string; content: string }[] = []
  const complaints: string[] = []
  context.on('request', (request) =>
    requests.push({
      request: `${request.method()} ${new URL(request.url()).pathname}`,
      content: [request.url(), JSON.stringify(request.headers()), request.postData() ?? ''].join('\n'),
    }),
  )
  context.on('console', (message) => {
    if (message.type() === 'error') complaints.push(message.text())
  })
  context.on('weberror', (error) => complaints.push(error.error().message))
  return { requests, complaints }
}

/** The ways in which a value could be written into a request. */
const spellings = (value: string) => [
  value,
  encodeURIComponent(value),
  ...(['base64', 'base64url', 'hex'] as const).map((encoding) => Buffer.from(value).toString(encoding).replace(/=+$/, '')),
]

for (const password of [undefined, 'a password for the blue cat']) {
  test(`nothing readable leaves the browser, ${password ? 'with a password' : 'with a link secret'}`, async ({ page, context, baseURL }) => {
    const { requests, complaints } = watch(context)
    const text = 'plaintext that only two people read'
    const file = { name: 'private-file-name.txt', mimeType: 'text/plain', buffer: Buffer.from('content of the private file') }

    await page.goto('/')
    await about(page).click()
    await home(page).click()
    await page.getByTestId('text-field').fill(text)
    await page.getByTestId('file-upload').setInputFiles(file)
    if (password) {
      await page.getByTestId('password-toggle').check()
      await page.getByTestId('password').fill(password)
    }
    await page.getByTestId('create-button').click()
    if (password) {
      await page.getByTestId('create-short').click()
      await expect(page.getByTestId('short-link')).toBeVisible()
    }
    const link = await page.getByTestId('share-link').inputValue()

    const reader = await context.newPage()
    await reader.goto(link)
    if (password) await reader.getByTestId('show-note-password').fill(password)
    await reader.getByTestId('show-note-button').click()
    await expect(reader.getByTestId('result')).toContainText(text)
    await reader.getByRole('button', { name: 'Preview' }).click()
    await expect(reader.getByTestId('revealed-files')).toContainText('content of the private file')
    const revocation = page.waitForRequest((request) => request.method() === 'DELETE')
    await page.getByTestId('revoke-button').click()
    const { deleteToken } = (await revocation).postDataJSON()
    await expect(page.getByRole('heading', { name: 'This note is sleeping elsewhere.' })).toBeVisible()

    expect(requests.length).toBeGreaterThan(10)
    const secrets = [text, file.name, file.buffer.toString(), password ?? new URL(link).hash.slice(1)].flatMap(spellings)
    for (const { request, content } of requests) {
      for (const secret of secrets) expect(content.includes(secret), `${request} carries ${secret}`).toBe(false)
      expect(content.startsWith(`${baseURL}/`) || content.startsWith('blob:'), `${request} stays on this server`).toBe(true)
    }
    // The server must see the delete token to accept it, and only then.
    expect(deleteToken).toHaveLength(43)
    const withToken = requests.filter(({ content }) => content.includes(deleteToken)).map(({ request }) => request)
    const id = new URL(link).pathname.split('/').pop()
    expect(withToken).toEqual([...(password ? [`POST /api/notes/${id}/short`] : []), `DELETE /api/notes/${id}`])
    // The browser reports the last answer, a 404, by itself.
    expect(complaints.filter((complaint) => !complaint.includes('404'))).toEqual([])
  })
}
