import adapter from '@sveltejs/adapter-static'
import { vitePreprocess } from '@sveltejs/vite-plugin-svelte'

export default {
	preprocess: vitePreprocess(),
	kit: {
		// One script and one style sheet. Split up, a page came in thirty small files, and the last
		// ones were asked for only after the first ones had run: one more round trip.
		output: { bundleStrategy: 'single' },
		// Otherwise the time of the build, which goes into the script. Every build would be a new
		// download then, and nobody could compare what a server sends with a build of their own.
		version: { name: 'nyanbin' },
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
				// The one inline style: SvelteKit hides with it what it announces to screen readers.
				'style-src-attr': ['unsafe-hashes', 'sha256-S8qMpvofolR8Mpjy4kQvEm7m1q8clzU4dfDH0AmvZjo='],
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
