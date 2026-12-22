import { preferredLocale, setLocale } from '$lib/i18n'

// The language is there before the first page is drawn.
export const load = async () => {
	await setLocale(preferredLocale())
}
