import { sveltekit } from '@sveltejs/kit/vite'
import { defineConfig } from 'vite'

const port = 3000

export default defineConfig({
	clearScreen: false,
	server: {
		port,
		proxy: {
			'/api': 'http://localhost:8000',
		},
	},
	preview: { port },
	// The page CSP takes fonts, and the language files, only as files of their own.
	build: { assetsInlineLimit: 0 },
	plugins: [sveltekit()],
})
