import type { Page, Route } from '@playwright/test'

/** A note under `/api/notes`: its information, its upload, and its deletion. */
export const NOTE = /\/api\/notes\/\w{32}$/
export const RESERVE = '**/api/notes/reserve'
export const REVEAL = '**/api/notes/*/reveal'

export const about = (page: Page) =>
  page.getByRole('navigation', { name: 'Main navigation' }).getByRole('link', { name: 'About' })
export const home = (page: Page) => page.getByRole('banner').getByRole('link').first()

/** An error as the server words it. */
export const refusal = (status: number, code: string, headers: Record<string, string> = {}) => ({
  status,
  headers,
  json: { code, message: 'Refused by a spec' },
})

/** Answers requests with an error, until `page.unroute(url)`. */
export const refuse = (page: Page, url: string | RegExp, ...error: Parameters<typeof refusal>) =>
  page.route(url, (route) => route.fulfill(refusal(...error)))

/** Holds requests back until the returned function is called, then lets them through or answers them. */
export async function hold(
  page: Page,
  url: string | RegExp,
  answer: (route: Route) => Promise<void> = (route) => route.continue(),
): Promise<() => void> {
  const { promise, resolve } = Promise.withResolvers<void>()
  await page.route(url, async (route) => {
    await promise
    await answer(route)
  })
  return resolve
}

type InstanceStatus = {
  limits: { maxExpiresIn: number; maxReads: number }
  defaults: { expiresIn: number; maxReads?: number }
  branding: { name: string; description: string; logoUrl: string; imprintUrl: string }
}

/** Changes what the instance says about itself, each time it is asked. */
export const changeStatus = (page: Page, change: (status: InstanceStatus) => void) =>
  page.route('**/api/status', async (route) => {
    const response = await route.fetch()
    const status = await response.json()
    change(status)
    await route.fulfill({ response, json: status })
  })

/** Keeps what the page copies, instead of using this computer's clipboard. */
export async function watchClipboard(page: Page): Promise<() => Promise<string>> {
  await page.addInitScript(() => {
    navigator.clipboard.writeText = async (text) => void ((window as { copied?: string }).copied = text)
  })
  return () => page.evaluate(() => (window as { copied?: string }).copied ?? '')
}
