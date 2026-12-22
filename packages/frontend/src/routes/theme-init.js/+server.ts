import { THEMES, THEME_STORAGE_KEY } from '$lib/theme'

// A script of its own, because the page CSP allows no inline ones. `system` needs no attribute.
const script = `try{const theme=localStorage.getItem('${THEME_STORAGE_KEY}');if(${JSON.stringify(THEMES.slice(1))}.includes(theme))document.documentElement.setAttribute('theme',theme)}catch{}`

export const prerender = true

export function GET() {
	return new Response(script, {
		headers: {
			'content-type': 'text/javascript; charset=utf-8',
			'cache-control': 'no-cache',
		},
	})
}
