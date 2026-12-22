import { expect, test } from '@playwright/test'
import { readFileSync } from 'node:fs'
import Ajv from 'ajv'
import { commitBody, expectError, request, reserveNote, SERVER, UNKNOWN_NOTE } from '../utils'

const document = JSON.parse(readFileSync('packages/backend/openapi.json', 'utf8'))
const ajv = new Ajv({ strict: false, validateFormats: false }).addSchema(document, 'openapi')

function expectValid(name: string, body: unknown): void {
  const validate = ajv.getSchema(`openapi#/components/schemas/${name}`)
  if (!validate) throw new Error(`Schema ${name} is missing from the OpenAPI document`)
  validate(body)
  expect(validate.errors ?? [], `${name} must accept ${JSON.stringify(body)}`).toEqual([])
}

test('the server hands out the OpenAPI document as it is committed', async () => {
  const response = await request(SERVER, 'GET', 'openapi.json')
  expect(response.status).toBe(200)
  expect(response.headers.get('content-type')).toContain('application/json')
  expect(await response.json()).toEqual(document)
})

test('every response across a full note lifecycle validates against its schema', async () => {
  const answer = async (status: number, schema: string, method: string, path: string, body?: unknown) => {
    const response = await request(SERVER, method, path, body)
    expect(response.status).toBe(status)
    const answered = await response.json()
    expectValid(schema, answered)
    return answered
  }
  expect(await answer(200, 'Status', 'GET', 'status')).toMatchObject({ branding: { abuseContact: '' } })
  await answer(200, 'Health', 'GET', 'live')
  await answer(200, 'Health', 'GET', 'ready')

  const reservation = await answer(201, 'ReserveResponse', 'POST', 'notes/reserve', { expiresIn: 3600, maxReads: 5 })
  const { id, deleteToken, lifecycle } = reservation
  const commit = await commitBody(reservation, { password: 'nyan' })
  expectValid('CommitRequest', commit)
  expect(await answer(201, 'CreateResponse', 'PUT', `notes/${id}`, commit)).toEqual({ id })

  const { code } = await answer(201, 'ShortResponse', 'POST', `notes/${id}/short`, { deleteToken })
  expect(await answer(200, 'ShortResolveResponse', 'GET', `short/${code}`)).toEqual({ id })
  const { envelope } = await answer(200, 'RevealResponse', 'POST', `notes/${id}/reveal`)
  expect(envelope).toBe(commit.envelope)
  expect(await answer(200, 'InfoResponse', 'GET', `notes/${id}`)).toEqual({
    protocol: 1,
    lifecycle: { ...lifecycle, remainingReads: 4 },
    passwordProtected: true,
  })

  const deleted = await request(SERVER, 'DELETE', `notes/${id}`, { deleteToken })
  expect(deleted.status).toBe(204)
  expect(await deleted.text()).toBe('')
})

test('a commit may spell a missing read limit as null', async () => {
  const reservation = await reserveNote(SERVER, { maxReads: 0 })
  const commit = await commitBody(reservation)
  const spelledOut = { ...commit, lifecycle: { ...commit.lifecycle, maxReads: null } }
  expectValid('CommitRequest', spelledOut)
  expect((await request(SERVER, 'PUT', `notes/${reservation.id}`, spelledOut)).status).toBe(201)
})

test('error responses carry exactly {code, message} with enumerated codes', async () => {
  for (const [method, path, status, code] of [
    ['GET', 'notes/!!!', 400, 'invalid_id'],
    ['GET', 'short/!!!', 400, 'invalid_short_code'],
    // A percent-encoded byte that is not text.
    ['GET', 'notes/%FF', 400, 'invalid_id'],
    ['GET', 'short/%FF', 400, 'invalid_short_code'],
    ['PUT', UNKNOWN_NOTE, 400, 'invalid_json'],
    ['GET', UNKNOWN_NOTE, 404, 'note_not_found'],
    ['GET', 'short/000000', 404, 'note_not_found'],
    ['GET', 'nope', 404, 'route_not_found'],
    ['GET', '', 404, 'route_not_found'],
    ['PATCH', 'notes/reserve', 405, 'method_not_allowed'],
  ] as const) {
    expectValid('Error', await expectError(await request(SERVER, method, path), status, code))
  }
})

test('the human-readable API reference documents every path in the contract', async () => {
  const response = await fetch(`${SERVER}/docs/api`)
  expect(response.status).toBe(200)
  expect(response.headers.get('content-type')).toContain('text/html')
  // The prerendered page may escape braces in path templates; normalize before matching.
  const html = (await response.text()).replaceAll('&#123;', '{').replaceAll('&#125;', '}')
  const paths = Object.keys(document.paths)
  expect(paths.length).toBeGreaterThanOrEqual(9)
  expect(html).not.toContain('abuseContact')
  for (const path of paths) expect(html, `reference page must mention ${path}`).toContain(path)
})
