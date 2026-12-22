/**
 * Turns the OpenAPI document into what the page shows. This is done once, while building, so
 * neither the document nor this code is part of the app.
 */
import document from '../../../../../backend/openapi.json'

export const prerender = true

const METHODS = ['get', 'post', 'put', 'delete'] as const

// The document, as far as the page shows it.
type Ref = { $ref?: string; description?: string }
type Schema = Ref & {
	type?: string | string[]
	format?: string
	properties?: Record<string, Schema>
	required?: string[]
	items?: Schema
	enum?: string[]
	const?: string | number
	pattern?: string
	minLength?: number
	maxLength?: number
	default?: unknown
	'x-docs-hidden'?: boolean
}
type Body = { content?: { 'application/json'?: { schema: Schema } } }
type Parameter = Ref & { name: string; schema: Schema }
type Answer = Ref & Body & { headers?: Record<string, Ref> }
type Operation = { summary: string; description?: string; requestBody?: Body; responses: Record<string, Answer> }
type PathItem = { parameters?: Ref[] } & Partial<Record<(typeof METHODS)[number], Operation>>

/** What a reference leads to. Anything else is itself. */
function resolve<Value extends Ref>(value: Value): Value {
	if (!value.$ref) return value
	return value.$ref
		.slice('#/'.length)
		.split('/')
		.reduce((tree: any, name) => tree[name], document)
}

const singleLine = (text = '') => text.replace(/\s+/g, ' ').trim()

function typeLabel(schema: Schema): string {
	if (schema.$ref) return schema.$ref.slice(schema.$ref.lastIndexOf('/') + 1)
	if (schema.const !== undefined) return JSON.stringify(schema.const)
	if (schema.items) return `array<${typeLabel(schema.items)}>`
	const type = [schema.type].flat().join(' | ')
	return schema.format ? `${type} (${schema.format})` : type
}

/** The description, and the rules that the schema adds to it. */
const describe = (description: string | undefined, schema: Schema) =>
	[
		singleLine(description),
		schema.enum && `One of: ${schema.enum.map((value) => `\`${value}\``).join(', ')}.`,
		schema.pattern && `Pattern \`${schema.pattern}\`.`,
		schema.minLength !== undefined && schema.minLength === schema.maxLength && `Exactly ${schema.minLength} characters.`,
		schema.default !== undefined && `Default ${JSON.stringify(schema.default)}.`,
	]
		.filter(Boolean)
		.join(' ')

type SchemaRow = { name: string; depth: number; type: string; required: boolean; description: string }

function schemaRows(schema: Schema, depth = 0): SchemaRow[] {
	const { properties = {}, required = [] } = resolve(schema)
	return Object.entries(properties).flatMap(([name, property]) => {
		if (property['x-docs-hidden']) return []
		const target = resolve(property)
		const description = describe(property.description ?? target.description, target)
		return [{ name, depth, type: typeLabel(property), required: required.includes(name), description }, ...schemaRows(target, depth + 1)]
	})
}

function bodyDoc(body: Body | undefined) {
	const schema = body?.content?.['application/json']?.schema
	return schema && { label: typeLabel(schema), description: singleLine(resolve(schema).description), rows: schemaRows(schema) }
}
export type SchemaDoc = NonNullable<ReturnType<typeof bodyDoc>>

const paths: Record<string, PathItem> = document.paths

const operations = Object.entries(paths).flatMap(([path, item]) =>
	METHODS.flatMap((method) => {
		const operation = item[method]
		if (!operation) return []
		return {
			method: method.toUpperCase(),
			path,
			anchor: `${method}-${path.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '')}`,
			summary: singleLine(operation.summary),
			description: singleLine(operation.description),
			params: (item.parameters ?? []).map((parameter) => {
				const { name, description, schema } = resolve(parameter as Parameter)
				return { name, type: typeLabel(schema), description: describe(description, schema) }
			}),
			request: bodyDoc(operation.requestBody),
			responses: Object.entries(operation.responses).map(([status, response]) => {
				const answer = resolve(response)
				return {
					status,
					description: singleLine(answer.description),
					schema: bodyDoc(answer),
					retryAfter: 'Retry-After' in (answer.headers ?? {}),
				}
			}),
		}
	})
)

const ERRORS: Record<string, [status: number, meaning: string]> = {
	invalid_request: [400, 'The request violates the API schema.'],
	invalid_json: [400, 'The body is not valid JSON matching the API schema.'],
	payload_too_large: [413, 'The body exceeds the instance size limit.'],
	invalid_id: [400, 'The note ID is not 32 base62 characters.'],
	invalid_lifecycle: [400, 'The requested expiry or read limit is outside the instance limits.'],
	invalid_envelope: [400, 'The envelope is not canonical protocol v1 data.'],
	invalid_delete_token: [403, 'The delete capability is missing or wrong.'],
	invalid_short_code: [400, 'The short code is not 6 digits.'],
	reservation_not_found: [404, 'The reservation expired or never existed; reserve again.'],
	reservation_mismatch: [409, 'The commit does not match the reservation, or the note already exists.'],
	note_not_found: [404, 'The note expired, was consumed, or never existed.'],
	route_not_found: [404, 'No such API route.'],
	method_not_allowed: [405, 'The route exists but not for this HTTP method.'],
	rate_limited: [429, 'Too many requests or hourly upload bytes; honor the Retry-After header.'],
	short_link_requires_password: [409, 'Short links exist only for password-protected notes.'],
	short_code_space_exhausted: [503, 'No short code could be allocated; retry later.'],
	id_space_exhausted: [503, 'No note ID could be reserved; retry later.'],
	storage_unavailable: [503, 'The backing store is temporarily unreachable.'],
	storage_pressure: [507, 'The instance is near its storage budget; retry later or with a smaller note.'],
	writes_disabled: [503, 'The operator has temporarily paused note creation.'],
	short_disabled: [503, 'The operator has temporarily disabled short links.'],
	internal_error: [500, 'Unexpected server-side failure.'],
}

const errorCodes = document.components.schemas.Error.properties.code.enum.map((code) => {
	if (!ERRORS[code]) throw new Error(`the API document has an error code that is not explained here: ${code}`)
	const [status, meaning] = ERRORS[code]
	return { code, status, meaning }
})

const apiInfo = {
	title: document.info.title,
	version: document.info.version,
	summary: singleLine(document.info.summary),
}

export const load = () => ({ apiInfo, errorCodes, operations })
