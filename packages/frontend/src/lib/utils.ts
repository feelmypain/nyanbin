import { AES_GCM_TAG_BYTES, ENVELOPE_HEADER_BYTES, type PrivatePayload } from 'nyanbin/shared'
import { locale, t } from 'svelte-intl-precompile'
import { get } from 'svelte/store'

const encoder = new TextEncoder()
// validatePortableFilename's limit.
const FILENAME_BYTES = 255

export async function copy(value: string): Promise<boolean> {
	try {
		await navigator.clipboard.writeText(value)
		return true
	} catch {
		return false
	}
}

export function formatExpiry(expiresAt: number, locale?: string): string {
	return new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(expiresAt))
}

/** "in 30 seconds", "in 2 minutes", "tomorrow": rounded up, so it is never too early. */
export function formatRetryAfter(seconds: number, locale?: string): string {
	const format = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' })
	if (seconds < 60) return format.format(Math.max(1, Math.ceil(seconds)), 'second')
	if (seconds < 3_600) return format.format(Math.ceil(seconds / 60), 'minute')
	if (seconds < 86_400) return format.format(Math.ceil(seconds / 3_600), 'hour')
	return format.format(Math.ceil(seconds / 86_400), 'day')
}

/** The sentence that tells a rate-limited user when to try again, from a 429's `Retry-After`. */
export function retryHint(retryAfter: number | undefined): string {
	const translate = get(t)
	if (retryAfter === undefined) return translate('common.retry_later')
	const when = formatRetryAfter(retryAfter, get(locale) || undefined)
	return translate('common.retry_when', { values: { when } })
}

export type EnvelopeFile = Pick<File, 'name' | 'type' | 'size'>

function base64UrlLength(byteLength: number): number {
	return Math.ceil(byteLength / 3) * 4 - (byteLength % 3 === 0 ? 0 : 3 - (byteLength % 3))
}
export function serializedTextBytes(text: string): number {
	return encoder.encode(JSON.stringify(text)).byteLength - 2
}

export function envelopeFileBytes(file: EnvelopeFile): number {
	const metadata = JSON.stringify({
		name: file.name,
		type: file.type || 'application/octet-stream',
		size: file.size,
		data: '',
	})
	return encoder.encode(metadata).byteLength + base64UrlLength(file.size)
}

export function encryptedEnvelopeBytes(text: string, format: PrivatePayload['format'], files: EnvelopeFile[]): number {
	const serializedWithoutFileData = JSON.stringify({
		kind: 'text',
		format,
		text,
		files: files.map((file) => ({
			name: file.name,
			type: file.type || 'application/octet-stream',
			size: file.size,
			data: '',
		})),
	})
	const fileDataBytes = files.reduce((total, file) => total + base64UrlLength(file.size), 0)
	return ENVELOPE_HEADER_BYTES + AES_GCM_TAG_BYTES + encoder.encode(serializedWithoutFileData).byteLength + fileDataBytes
}

function numberedName(name: string, number: number): string {
	// The number goes before the extension: `image.png` becomes `image-2.png`. A leading dot
	// starts the stem, not an extension. The stem gives up characters if the protocol's byte
	// limit would be exceeded; the start and end of a valid name never change.
	const dot = name.lastIndexOf('.')
	const extension = dot > 0 ? name.slice(dot) : ''
	const stem = Array.from(dot > 0 ? name.slice(0, dot) : name)
	const suffix = `-${number}${extension}`
	const fits = () => encoder.encode(stem.join('') + suffix).byteLength <= FILENAME_BYTES
	while (stem.length > 1 && !fits()) stem.pop()
	return stem.join('') + suffix
}

/**
 * Appends `incoming` to `existing`, renaming each incoming file whose name is already taken:
 * every pasted screenshot is called `image.png`, and the protocol refuses duplicate names.
 */
export function appendFiles(existing: readonly File[], incoming: readonly File[]): File[] {
	const taken = new Set(existing.map((file) => file.name))
	const renamed = incoming.map((file) => {
		let name = file.name
		for (let number = 2; taken.has(name); number += 1) name = numberedName(file.name, number)
		taken.add(name)
		if (name === file.name) return file
		return new File([file], name, { type: file.type, lastModified: file.lastModified })
	})
	return [...existing, ...renamed]
}

export function safeFilename(name: string, fallback = 'download.bin'): string {
	const neutralized = name
		.replace(/[\\/\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '_')
		.replace(/^[\s.]+|[\s.]+$/gu, '_')
	const bounded = Array.from(neutralized).slice(0, 255).join('')
	return bounded || fallback
}
