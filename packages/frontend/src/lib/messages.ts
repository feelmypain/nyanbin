import type english from '../../locales/en.json'

/** The languages of the interface, by their own names. Each has a file in `locales`. */
export const LANGUAGES = {
	ar: 'العربية',
	cs: 'Čeština',
	de: 'Deutsch',
	en: 'English',
	es: 'Español',
	fr: 'Français',
	it: 'Italiano',
	ja: '日本語',
	pl: 'Polski',
	ru: 'Русский',
	zh: '简体中文',
	'zh-TW': '繁體中文',
} as const
export type Locale = keyof typeof LANGUAGES
const locales = Object.keys(LANGUAGES) as Locale[]

export type Messages = { [key: string]: string | Messages }
type Keys<Tree> = {
	[Key in keyof Tree & string]: Tree[Key] extends string ? Key : `${Key}.${Keys<Tree[Key]>}`
}[keyof Tree & string]
/** Every message, by its path in the locale files. A misspelt one does not compile. */
export type MessageKey = Keys<typeof english>
export type Values = Record<string, string | number>

/** The message with its `{placeholders}` filled in, or the key itself where the language lacks it. */
export function translate(messages: Messages, key: string, values: Values = {}): string {
	const message = key
		.split('.')
		.reduce<string | Messages | undefined>((tree, part) => (typeof tree === 'object' ? tree[part] : undefined), messages)
	if (typeof message !== 'string') return key
	return message.replace(/\{(\w+)\}/g, (_, name: string) => String(values[name] ?? ''))
}

// The script as well as the language: Hong Kong reads Traditional Chinese, Singapore Simplified.
const written = (tag: string) => {
	const { language, script } = new Intl.Locale(tag).maximize()
	return `${language}-${script}`
}

/** The first of the preferred languages that the interface speaks. */
export function matchLocale(preferred: readonly string[]): Locale | undefined {
	for (const tag of preferred) {
		try {
			const wanted = written(tag)
			const match = locales.find((locale) => written(locale) === wanted)
			if (match) return match
		} catch {
			// Not a language tag. The next one may be.
		}
	}
}
