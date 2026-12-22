import { expect, test } from '@playwright/test'
import { SERVER } from '../utils'

const SECURITY_HEADERS = {
  'content-security-policy': "base-uri 'none'; form-action 'self'; frame-ancestors 'none'; object-src 'none'",
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
  'permissions-policy': 'camera=(), geolocation=(), microphone=(), payment=(), usb=()',
  'referrer-policy': 'no-referrer',
  'strict-transport-security': 'max-age=31536000; includeSubDomains',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
}

test('pages, files, answers and errors all carry the security headers', async () => {
  for (const [path, status] of [
    ['/', 200],
    ['/favicon.svg', 200],
    ['/_app/none.js', 404],
    ['/api/status', 200],
    ['/api/none', 404],
  ] as const) {
    const response = await fetch(`${SERVER}${path}`)
    expect(response.status, path).toBe(status)
    expect(Object.fromEntries(response.headers), path).toMatchObject(SECURITY_HEADERS)
  }
})

test('the web app is sent compressed, and only its versioned files are kept', async () => {
  const get = (path: string) => fetch(`${SERVER}${path}`, { headers: { 'accept-encoding': 'br' } })
  const page = await get('/')
  const [script] = /\/_app\/immutable\/[\w./-]+\.js/.exec(await page.text()) ?? ['']
  const file = await get(script)
  for (const [response, type, caching] of [
    [page, 'text/html', 'no-cache'],
    [file, 'text/javascript', 'public, max-age=31536000, immutable'],
  ] as const) {
    expect(response.headers.get('content-type')).toContain(type)
    expect(response.headers.get('content-encoding')).toBe('br')
    expect(response.headers.get('cache-control')).toBe(caching)
  }
})
