import { derived, writable } from 'svelte/store'

export const THEMES = ['system', 'light', 'dark', 'red', 'green', 'pink'] as const
export type Theme = (typeof THEMES)[number]
export const THEME_STORAGE_KEY = 'nyanbin-theme'

function saved(): Theme {
	try {
		return THEMES.find((theme) => theme === localStorage.getItem(THEME_STORAGE_KEY)) ?? 'system'
	} catch {
		// No storage: prerendering, or a browser that blocks it.
		return 'system'
	}
}

export const theme = writable<Theme>(saved())
theme.subscribe((theme) => {
	if (typeof document === 'undefined') return
	try {
		localStorage.setItem(THEME_STORAGE_KEY, theme)
	} catch {
		// The choice still applies until the page is closed.
	}
	if (theme === 'system') document.documentElement.removeAttribute('theme')
	else document.documentElement.setAttribute('theme', theme)
})

/** The color that the page is in, for texts that name it. */
export const accent = derived(theme, (theme): Exclude<Theme, 'system' | 'light' | 'dark'> | 'blue' =>
	theme === 'system' || theme === 'light' || theme === 'dark' ? 'blue' : theme
)
