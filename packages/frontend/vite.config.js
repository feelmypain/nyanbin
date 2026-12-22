import { sveltekit } from '@sveltejs/kit/vite'
import { defineConfig } from 'vite'

const port = 3000

// fontsource lists each font twice, as WOFF2 and as WOFF. Every browser that runs this app takes
// the first, so the second stays out of the build.
const woff2Only = {
	postcssPlugin: 'woff2-only',
	Once: (css) =>
		css.walkDecls('src', (font) => {
			font.value = font.value.replace(/,\s*url\([^)]+\.woff\)\s*format\((["'])woff\1\)/g, '')
		}),
}

export default defineConfig({
	clearScreen: false,
	// By address: `localhost` can mean ::1 alone, and the backend listens on IPv4.
	server: {
		host: '127.0.0.1',
		port,
		proxy: {
			'/api': 'http://127.0.0.1:8000',
		},
	},
	preview: { port },
	// The page CSP takes fonts, and the language files, only as files of their own.
	build: { assetsInlineLimit: 0 },
	css: { postcss: { plugins: [woff2Only] } },
	plugins: [sveltekit()],
})
