import { expect, test } from '@playwright/test'
import { setTimeout as sleep } from 'node:timers/promises'
import {
  CLI,
  expectError,
  getDeleteTokenFromCLI,
  getLinkFromCLI,
  parseNoteLink,
  readsLeft,
  request,
  SERVER,
} from '../../utils'

test.describe('Nyanbin CLI text flow', () => {
  test('reports v1 server limits and defaults', async () => {
    const info = await CLI('info')
    expect(info.stdout).toContain('protocol')
    expect(info.stdout).toContain('max_envelope')
    expect(info.stdout).toContain('default_expiry_seconds')
  })

  test('deletes with the independent creator capability', async () => {
    const created = await CLI('create', 'text', 'Revoke me')
    const link = getLinkFromCLI(created.stdout)
    const note = parseNoteLink(link)
    const denied = await request(SERVER, 'DELETE', `notes/${note.id}`, { deleteToken: 'A'.repeat(43) })
    await expectError(denied, 403, 'invalid_delete_token')
    await CLI('delete', link, '--delete-token', getDeleteTokenFromCLI(created.stdout))
    expect(await readsLeft(note)).toBe('gone')
  })

  test('absolute expiry removes an unread note', async () => {
    const created = await CLI('create', 'text', 'Short lived, but never scanner-consumed.', '--expires', '1s', '--max-reads', '10')
    const note = parseNoteLink(getLinkFromCLI(created.stdout))
    expect(await readsLeft(note)).toBe(10)
    await sleep(1_500)
    expect(await readsLeft(note)).toBe('gone')
  })
})
