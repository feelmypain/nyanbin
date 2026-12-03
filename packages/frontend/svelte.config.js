import adapter from '@sveltejs/adapter-static'
import { vitePreprocess } from '@sveltejs/vite-plugin-svelte'

export default {
	preprocess: vitePreprocess(),
	kit: {
		csp: {
			mode: 'hash',
			directives: {
				'default-src': ['self'],
				'base-uri': ['none'],
				'connect-src': ['self'],
				'font-src': ['self'],
				'form-action': ['self'],
				'frame-src': ['none'],
				'img-src': ['self', 'data:', 'blob:'],
				'manifest-src': ['self'],
				'media-src': ['self', 'blob:'],
				'object-src': ['none'],
				'script-src': ['self'],
				'style-src': ['self'],
				'worker-src': ['none'],
			},
		},
		adapter: adapter({
			fallback: 'index.html',
			// Brotli and gzip copies next to each file, for servers that serve them as they are.
			precompress: true,
		}),
		paths: {
			// Root-relative asset URLs, as the SPA fallback already uses: a prerendered page then
			// still works when served under another path, such as with a trailing slash.
			relative: false,
		},
		prerender: {
			// The API only exists at runtime; prerendered pages may link to it.
			handleHttpError: ({ path, message }) => {
				if (path.startsWith('/api/')) return
				throw new Error(message)
			},
		},
	},
}
