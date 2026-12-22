import { browser } from '$app/environment'
import { preferredLocale, setLocale } from '$lib/i18n'
import { loadStatus } from '$lib/status'

// Asks for both at once. Only the language has to be there before the first page is drawn.
export const load = async () => {
	if (browser) loadStatus()
	await setLocale(preferredLocale())
}
