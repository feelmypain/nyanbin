import { derived, writable } from 'svelte/store'
import english from '../../locales/en.json'
import { matchLocale, translate, type Locale, type MessageKey, type Messages, type Values } from './messages'

// English is part of the app, so there is always a language to show. The others are fetched as
// data: a module that failed to load once stays failed in some browsers, and data can be asked
// for again.
const files = import.meta.glob<string>(['../../locales/*.json', '!../../locales/en.json'], {
	query: '?url',
	import: 'default',
	eager: true,
})

const language = writable<{ locale: Locale; messages: Messages }>({ locale: 'en', messages: english })
export const locale = derived(language, ({ locale }) => locale)
/** `$t('create.title', { color })` */
export const t = derived(
	language,
	({ messages }) =>
		(key: MessageKey, values?: Values) =>
			translate(messages, key, values)
)

const STORAGE_KEY = 'nyanbin-locale'
let wanted: Locale = 'en'

/**
 * Changes language and texts together, once the texts are there. The language asked for last wins,
 * and one that cannot be loaded changes nothing.
 */
export async function setLocale(locale: Locale): Promise<void> {
	wanted = locale
	try {
		const messages = locale === 'en' ? english : await fetchMessages(files[`../../locales/${locale}.json`])
		if (locale === wanted) language.set({ locale, messages })
	} catch {
		// The page stays in the language it has, and the choice can be made again.
	}
}

async function fetchMessages(url: string): Promise<Messages> {
	const response = await fetch(url)
	if (!response.ok) throw new Error(`HTTP ${response.status}`)
	return response.json()
}

/** Sets a language and keeps it for the next visit. */
export function chooseLocale(locale: Locale): Promise<void> {
	try {
		localStorage.setItem(STORAGE_KEY, locale)
	} catch {
		// The choice still applies until the page is closed.
	}
	return setLocale(locale)
}

/** The language chosen before, else the first one the browser prefers that exists here. */
export function preferredLocale(): Locale {
	if (typeof window === 'undefined') return 'en'
	let chosen: string | null = null
	try {
		chosen = localStorage.getItem(STORAGE_KEY)
	} catch {
		// The browser's languages still apply.
	}
	return matchLocale([chosen ?? '', ...navigator.languages]) ?? 'en'
}
