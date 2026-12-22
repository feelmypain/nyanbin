<script lang="ts">
	import { parseInline } from '$lib/markdown'
	interface Props { text: string }
	let { text }: Props = $props()
	let parts = $derived(parseInline(text))
</script>
{#each parts as part}{#if part.kind === 'strong'}<strong>{part.text}</strong>{:else if part.kind === 'em'}<em>{part.text}</em>{:else if part.kind === 'code'}<code dir="ltr">{part.text}</code>{:else if part.kind === 'link'}<a href={part.href} target="_blank" rel="noopener noreferrer">{part.text}</a>{:else}{part.text}{/if}{/each}
