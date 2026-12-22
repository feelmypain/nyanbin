import { sveltekit } from '@sveltejs/kit/vite'
import { defineConfig } from 'vite'

const port = 3000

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
	plugins: [sveltekit()],
})
