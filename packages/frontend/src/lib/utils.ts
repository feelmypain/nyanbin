import prettyBytes from 'pretty-bytes'
import type { Attachment } from 'svelte/attachments'

/** Browsers offer their encryption only to pages that arrived over HTTPS, or from this computer. */
export const insecure = !globalThis.crypto?.subtle

export async function copy(value: string): Promise<boolean> {
	try {
		await navigator.clipboard.writeText(value)
		return true
	} catch {
		return false
	}
}

export const formatBytes = (count: number, locale: string) => prettyBytes(count, { locale })

export const formatExpiry = (expiresAt: number, locale: string) =>
	new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(expiresAt)

const UNITS = [
	['day', 86_400],
	['hour', 3_600],
	['minute', 60],
	['second', 1],
] as const

/** "7 days", "90 minutes": in the largest unit that gives a whole number, so it is exact. */
export function formatDuration(seconds: number, locale: string): string {
	const [unit, size] = UNITS.find(([, size]) => seconds % size === 0) ?? UNITS[3]
	return new Intl.NumberFormat(locale, { style: 'unit', unit, unitDisplay: 'long' }).format(seconds / size)
}

/** "in 30 seconds", "in 2 minutes", "tomorrow": rounded up, so it is never too early. */
export function formatRetryAfter(seconds: number, locale: string): string {
	const [unit, size] = UNITS.find(([, size]) => seconds >= size) ?? UNITS[3]
	return new Intl.RelativeTimeFormat(locale, { numeric: 'auto' }).format(Math.max(1, Math.ceil(seconds / size)), unit)
}

export function safeFilename(name: string, fallback = 'download.bin'): string {
	const neutralized = name.replace(/[\\/\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '_').replace(/^[\s.]+|[\s.]+$/gu, '_')
	return Array.from(neutralized).slice(0, 255).join('') || fallback
}

/** `value` as an address that is safe to link to, or nothing: a link must not run a script. */
export function safeUrl(value: string, protocols = ['https:', 'http:']): string | undefined {
	try {
		const { protocol, href } = new URL(value)
		return protocols.includes(protocol) ? href : undefined
	} catch {
		return undefined
	}
}

/** Text in the encoding that its byte order mark names, else UTF-8. */
export function decodeText(bytes: Uint8Array): string {
	const mark = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8'
	return new TextDecoder(mark).decode(bytes)
}

/** Moves focus to an element once it appears, so that keyboards go on there and screen readers read it. */
export const focus: Attachment<HTMLElement> = (element) => {
	element.tabIndex = -1
	// After the router, which puts the focus of a new page on its body.
	const timer = setTimeout(() => {
		element.focus({ preventScroll: true })
		// At once: while a page still moves, a click can miss what it was meant for.
		element.scrollIntoView({ block: 'nearest', behavior: 'instant' })
	})
	return () => clearTimeout(timer)
}

/** Shows a file held in memory as a picture, and frees it again with the element. */
export const showBlob = (blob: Blob): Attachment<HTMLImageElement> => (image) => {
	image.src = URL.createObjectURL(blob)
	return () => URL.revokeObjectURL(image.src)
}
