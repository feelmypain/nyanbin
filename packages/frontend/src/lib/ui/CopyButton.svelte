<script lang="ts" module>
	/** The button that copied last, and whether that worked. There is one for the whole page, as there is one clipboard. */
	let last = $state.raw<{ by: symbol; ok: boolean }>()
</script>
<script lang="ts">
	import type { HTMLButtonAttributes } from 'svelte/elements'
	import { t } from '$lib/i18n'
	/** `failure`: what to do instead when the browser does not allow it. */
	interface Props { text: string; label: string; failure: string; oncopied?: () => void }
	let { text, label, failure, oncopied, ...rest }: HTMLButtonAttributes & Props = $props()
	const self = Symbol()
	let copied = $derived(last?.by === self ? last.ok : undefined)

	async function run() {
		try {
			await navigator.clipboard.writeText(text)
			last = { by: self, ok: true }
			oncopied?.()
		} catch {
			last = { by: self, ok: false }
		}
	}
</script>
<button {...rest} type="button" onclick={run}>{copied ? $t('result.copied') : label}</button>
<span class="sr-only" aria-live="polite">{#key last}{copied ? $t('result.copied') : ''}{/key}</span>
{#if copied === false}<p class="notice error" role="alert">{failure}</p>{/if}
<style>
	/* In a row of buttons, it comes below all of them. */
	p { flex: 1 0 100%; order: 1; margin-top: var(--space-2); }
</style>
