import { expect, test } from '@playwright/test'
import { OPS_SERVER, SERVER, waitReady } from '../utils'

const LISTED = 'https://allowed.example'

/** What the answers to a preflight and to a request from `origin` say about other origins. */
async function ask(server: string, origin: string) {
  const preflight = { 'access-control-request-method': 'GET', 'access-control-request-headers': 'content-type' }
  const answers = await Promise.all([
    fetch(`${server}/api/status`, { method: 'OPTIONS', headers: { origin, ...preflight } }),
    fetch(`${server}/api/status`, { headers: { origin } }),
  ])
  // A proxy in between may let an answer vary with other things than the origin.
  const about = /^(access-control|cross-origin-resource)-|^vary: origin$/
  return answers.map(({ status, headers }) => ({
    status,
    ...Object.fromEntries([...headers].filter((header) => about.test(header.join(': ')))),
  }))
}

test('no other origin has access by default', async () => {
  const closed = { 'cross-origin-resource-policy': 'same-origin' }
  expect(await ask(SERVER, LISTED)).toEqual([{ status: 405, ...closed }, { status: 200, ...closed }])
})

test('an instance with a list of origins lets in those, without credentials, and no others', async () => {
  await waitReady(OPS_SERVER)
  const open = { 'cross-origin-resource-policy': 'cross-origin', vary: 'origin' }
  expect(await ask(OPS_SERVER, 'https://evil.example')).toEqual([{ status: 204, ...open }, { status: 200, ...open }])
  expect(await ask(OPS_SERVER, LISTED)).toEqual([
    {
      status: 204,
      ...open,
      'access-control-allow-origin': LISTED,
      'access-control-allow-methods': 'GET, POST, PUT, DELETE, OPTIONS',
      'access-control-allow-headers': 'content-type',
      'access-control-max-age': '600',
    },
    { status: 200, ...open, 'access-control-allow-origin': LISTED, 'access-control-expose-headers': 'retry-after' },
  ])
})
