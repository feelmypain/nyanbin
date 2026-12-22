import { expect, test, type Page } from '@playwright/test'
import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { promisify } from 'node:util'
import { getFileChecksum } from './files'
import {
  createAPI,
  encryptPayload,
  generateSecret,
  hashDeleteToken,
  PROTOCOL_VERSION,
  sealNote,
  type PrivatePayload,
  type SealedNote,
} from '../packages/cli/src/shared/shared'

const exec = promisify(execFile)
export const SERVER = process.env.NYANBIN_E2E_URL ?? 'http://127.0.0.1:3000'
export const OPS_SERVER = process.env.NYANBIN_E2E_OPS_URL ?? 'http://127.0.0.1:3001'
export const PRESSURE_SERVER = process.env.NYANBIN_E2E_PRESSURE_URL ?? 'http://127.0.0.1:3002'
export const FULL_SERVER = process.env.NYANBIN_E2E_FULL_URL ?? 'http://127.0.0.1:3003'
const ERROR_CODES: string[] =
  JSON.parse(readFileSync('packages/backend/openapi.json', 'utf8')).components.schemas.Error.properties.code.enum

/** The path of a note that nobody has stored. */
export const UNKNOWN_NOTE = `notes/${'0'.repeat(32)}`

/** Skips a spec on another deployment, which has no side servers and keeps its store to itself. */
const needsTestStack = () =>
  test.skip(
    Boolean(process.env.NYANBIN_E2E_URL) && !process.env.NYANBIN_E2E_OPS_URL,
    'Needs the services of docker-compose.dev.yaml',
  )

// The Playwright webServer only waits for the primary app on :3000; specs targeting the
// auxiliary compose services poll readiness themselves before exercising the API.
export async function waitReady(server: string): Promise<void> {
  needsTestStack()
  await expect
    .poll(
      async () => {
        try {
          const response = await fetch(`${server}/api/ready`)
          return response.status
        } catch {
          return 0
        }
      },
      { timeout: 60_000, message: `waiting for ${server}/api/ready` },
    )
    .toBe(200)
}

/** Sends a request to the API, with a body as JSON. `client` is the address that a proxy names as its sender. */
export async function request(
  server: string,
  method: string,
  path: string,
  body?: unknown,
  client?: string,
): Promise<Response> {
  const response = await fetch(`${server}/api/${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(client ? { 'x-forwarded-for': client } : {}) },
    body: JSON.stringify(body),
  })
  // No cache may keep what the API answers: a reveal is only good once.
  expect(response.headers.get('cache-control')).toBe('no-store')
  return response
}

/** An error is a status, a code from the list in the API document, and a message, with nothing beside them. */
export async function expectError(response: Response, status: number, code: string): Promise<unknown> {
  const body = await response.json().catch(() => undefined)
  expect({ status: response.status, body }).toEqual({ status, body: { code, message: expect.any(String) } })
  expect(ERROR_CODES).toContain(code)
  return body
}

export type ApiReservation = {
  id: string
  deleteToken: string
  lifecycle: { expiresAt: number; maxReads?: number }
}

type NoteOptions = { expiresIn?: number; maxReads?: number; textBytes?: number; password?: string; client?: string }

export async function reserveNote(
  server: string,
  { expiresIn = 3600, maxReads = 5, client }: NoteOptions = {},
): Promise<ApiReservation> {
  const response = await request(server, 'POST', 'notes/reserve', { expiresIn, maxReads }, client)
  expect(response.status).toBe(201)
  return response.json()
}

/** What a client commits for a reservation. The envelope is a few hundred bytes larger than the text. */
export async function commitBody(
  { id, deleteToken, lifecycle }: ApiReservation,
  { textBytes = 64, password }: NoteOptions = {},
) {
  const payload: PrivatePayload = { kind: 'text', format: 'plain', text: 'n'.repeat(textBytes), files: [] }
  return {
    protocol: PROTOCOL_VERSION,
    envelope: await encryptPayload(payload, { id, lifecycle, secret: generateSecret(), password }),
    lifecycle,
    deleteTokenHash: await hashDeleteToken(deleteToken),
    ...(password ? { passwordProtected: true } : {}),
  }
}

export async function commitNote(
  server: string,
  reservation: ApiReservation,
  options: NoteOptions = {},
): Promise<Response> {
  return request(server, 'PUT', `notes/${reservation.id}`, await commitBody(reservation, options), options.client)
}

/** Reserves and commits a note. */
export async function storeNote(
  server: string,
  options: NoteOptions = {},
): Promise<ApiReservation & { envelope: string }> {
  const reservation = await reserveNote(server, options)
  const commit = await commitBody(reservation, options)
  const response = await request(server, 'PUT', `notes/${reservation.id}`, commit, options.client)
  expect(response.status).toBe(201)
  return { ...reservation, envelope: commit.envelope }
}

/** Asks for the short code of a note. */
export async function shorten(server: string, { id, deleteToken }: ApiReservation): Promise<Response> {
  return request(server, 'POST', `notes/${id}/short`, { deleteToken })
}

/** Seals a note without a browser, for specs that are about opening it. */
export async function seal(
  options: Partial<PrivatePayload> & { expiresIn?: number; maxReads?: number; password?: string } = {},
): Promise<SealedNote> {
  const { expiresIn = 3600, maxReads = 1, password, ...content } = options
  const payload: PrivatePayload = { kind: 'text', format: 'plain', text: 'Sealed for a spec.', files: [], ...content }
  return sealNote(payload, { expiresIn, maxReads, password }, createAPI({ server: SERVER }))
}

/** The reveals that the server has left for a note: a number, or `gone` once the note has ended. */
export async function readsLeft({ id }: { id: string }): Promise<number | 'gone'> {
  const response = await fetch(`${SERVER}/api/notes/${id}`)
  if (response.status === 404) return 'gone'
  return (await response.json()).lifecycle.remainingReads
}

/** Runs a program in the container of a service, and returns what it prints. */
export async function inContainer(service: string, ...command: string[]): Promise<string> {
  needsTestStack()
  const compose = ['compose', '-f', 'docker-compose.dev.yaml', 'exec', '-T', service]
  const { stdout } = await exec('docker', [...compose, ...command])
  return stdout.trim()
}

export const valkeyCli = (...args: string[]) => inContainer('valkey', 'valkey-cli', '--raw', ...args)
/** Deletes every key that matches a pattern. */
export const forget = (pattern: string) =>
  valkeyCli('EVAL', "for _, key in ipairs(redis.call('KEYS', ARGV[1])) do redis.call('DEL', key) end", '0', pattern)
export const admin = (service: string, ...args: string[]) => inContainer(service, 'nyanbin-admin', ...args)

export type CreateOptions = {
  text?: string
  files?: string[]
  format?: 'plain' | 'source' | 'markdown'
  expiresIn?: 3600 | 21600 | 86400 | 604800
  maxReads?: number
  password?: string
}

export async function createNoteSuccessfully(page: Page, options: CreateOptions): Promise<string> {
  await page.goto('/')
  await expect(page.getByTestId('create-form')).toBeVisible()

  if (options.format) await page.getByTestId(`format-${options.format}`).click()
  if (options.text !== undefined) await page.getByTestId('text-field').fill(options.text)
  if (options.files?.length) await page.getByTestId('file-upload').setInputFiles(options.files)
  if (options.expiresIn) await page.getByTestId('field-expiry').selectOption(String(options.expiresIn))
  if (options.maxReads !== undefined) {
    const toggle = page.getByTestId('read-cap-toggle')
    if (!(await toggle.isChecked())) await toggle.check()
    await page.getByTestId('field-reads').fill(String(options.maxReads))
  }
  if (options.password) {
    await page.getByTestId('password-toggle').check()
    await page.getByTestId('password').fill(options.password)
  }

  await page.getByTestId('create-button').click()
  await expect(page.getByTestId('create-result')).toBeVisible()
  const link = await page.getByTestId('share-link').inputValue()
  if (options.password) {
    // Password notes are keyed by the password alone; their links stay bare.
    expect(link).toMatch(/^https?:\/\/[^\s]+\/note\/[A-Za-z0-9]{32}$/)
  } else {
    expect(link).toMatch(/^https?:\/\/[^\s]+\/note\/[A-Za-z0-9]{32}#[A-Za-z0-9_-]{43}$/)
  }
  return link
}

export async function reveal(page: Page, link: string, password?: string): Promise<void> {
  await page.goto('about:blank')
  await page.goto(link)
  await expect(page.getByTestId('reveal-gate')).toBeVisible()
  if (password) {
    // A link that carries a secret folds the password of older links away.
    const field = page.getByTestId('show-note-password')
    if (!(await field.isVisible())) await page.getByTestId('show-note-password-toggle').click()
    await field.fill(password)
  }
  await page.getByTestId('show-note-button').click()
  await expect(page.getByTestId('result')).toBeVisible()
}

export async function checkLinkForText(
  page: Page,
  options: { link: string; text: string; password?: string },
): Promise<void> {
  await reveal(page, options.link, options.password)
  await expect(page.getByTestId('result')).toContainText(options.text)
}

export async function checkLinkForDownload(
  page: Page,
  options: { link: string; index?: number; checksum: string; password?: string },
): Promise<void> {
  await reveal(page, options.link, options.password)
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByTestId(`download-file-${options.index ?? 0}`).click(),
  ])
  const path = await download.path()
  if (!path) throw new Error('Download failed')
  expect(await getFileChecksum(path)).toBe(options.checksum)
}

export function parseNoteLink(link: string): { server: string; id: string; secret?: string } {
  const url = new URL(link)
  const match = /^\/note\/([A-Za-z0-9]{32})$/.exec(url.pathname)
  if (!match) throw new Error(`Invalid Nyanbin note link: ${link}`)
  return { server: url.origin, id: match[1], ...(url.hash ? { secret: url.hash.slice(1) } : {}) }
}

export async function expectNoteMissing(link: string): Promise<void> {
  const { server, id } = parseNoteLink(link)
  const response = await fetch(`${server}/api/notes/${id}`)
  expect(response.status).toBe(404)
}

// Started through Node, because only a POSIX system can start a script by its path.
const CLI_SCRIPT = resolve('packages/cli/dist/cli.js')

export async function CLI(...args: string[]) {
  return CLIAt(process.cwd(), ...args)
}

export function getLinkFromCLI(output: string): string {
  const match = /^Note:\s+(https?:\/\/\S+)$/m.exec(output)
  if (!match) throw new Error(`No labelled note link found in CLI output: ${output}`)
  return match[1]
}

export function getDeleteTokenFromCLI(output: string): string {
  const match = /^Delete token:\s+([A-Za-z0-9_-]{43})$/m.exec(output)
  if (!match) throw new Error(`No labelled delete token found in CLI output: ${output}`)
  return match[1]
}

export async function CLIAt(cwd: string, ...args: string[]) {
  return exec(process.execPath, [CLI_SCRIPT, ...args], {
    cwd,
    env: { ...process.env, NYANBIN_SERVER: SERVER },
  })
}
