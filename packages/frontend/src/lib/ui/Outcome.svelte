<script lang="ts">
	import type { Snippet } from 'svelte'
	import { t } from '$lib/i18n'
	import { focus } from '$lib/utils'
	interface Props { title: string; body?: string; asleep?: boolean; children?: Snippet }
	let { title, body, asleep = false, children }: Props = $props()
</script>
<!-- Where a page ends without a note: what happened, what can still be done, and the way back to the start. -->
<section class="panel">
	{#if asleep}<span class="cat" aria-hidden="true">ᓚᘏᗢ ᶻ 𝗓 𐰁</span>{/if}
	<h1 {@attach focus}>{title}</h1>
	{#if body}<p>{body}</p>{/if}
	{@render children?.()}
	<a href="/">{$t('show.create_new')}</a>
</section>
<style>section { display: grid; gap: var(--space-4); max-width: 42rem; margin-inline: auto; padding: var(--space-5); text-align: center; } .cat { color: var(--accent-600); font: 700 var(--text-xl)/1 var(--font-mono); } a, section > :global(button) { justify-self: center; } @media (max-width: 30rem) { section { padding: var(--space-4); } }</style>
