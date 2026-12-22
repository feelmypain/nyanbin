import { expect, test } from '@playwright/test'
import { decodeText, formatDuration, formatRetryAfter, safeFilename, safeUrl } from '../../packages/frontend/src/lib/utils'

test('durations are exact', () => {
  const words = [45, 60, 90, 3_600, 5_400, 86_400, 604_800].map((seconds) => formatDuration(seconds, 'en'))
  expect(words).toEqual(['45 seconds', '1 minute', '90 seconds', '1 hour', '90 minutes', '1 day', '7 days'])
})

test('waiting times are never too short', () => {
  const words = [0, 1, 59, 60, 61, 3_599, 3_601, 86_400].map((seconds) => formatRetryAfter(seconds, 'en'))
  expect(words).toEqual([
    'in 1 second', 'in 1 second', 'in 59 seconds', 'in 1 minute', 'in 2 minutes', 'in 60 minutes', 'in 2 hours', 'tomorrow',
  ])
})

test('a file name cannot leave its folder or hide what it is', () => {
  for (const [given, safe] of [
    ['report.pdf', 'report.pdf'],
    ['../../etc/passwd', '__.._etc_passwd'],
    ['C:\\boot.ini', 'C:_boot.ini'],
    ['gpj.\u202egpj.exe', 'gpj._gpj.exe'],
    ['.bashrc', '_bashrc'],
    ['', 'download.bin'],
  ]) {
    expect(safeFilename(given), given).toBe(safe)
  }
  expect(Array.from(safeFilename('🐱'.repeat(300)))).toHaveLength(255)
})

test('only web addresses are linked to', () => {
  expect(safeUrl('https://example.com')).toBe('https://example.com/')
  for (const address of ['javascript:alert(1)', 'data:text/html,x', '/relative', '', 'mailto:cat@example.com']) {
    expect(safeUrl(address), address).toBeUndefined()
  }
  expect(safeUrl('mailto:cat@example.com', ['mailto:'])).toBe('mailto:cat@example.com')
})

test('text is read in the encoding that it names', () => {
  expect(decodeText(new TextEncoder().encode('katze 🐱'))).toBe('katze 🐱')
  expect(decodeText(new Uint8Array([0xff, 0xfe, 0x4b, 0x00, 0x61, 0x00]))).toBe('Ka')
  expect(decodeText(new Uint8Array([0xfe, 0xff, 0x00, 0x4b, 0x00, 0x61]))).toBe('Ka')
})
