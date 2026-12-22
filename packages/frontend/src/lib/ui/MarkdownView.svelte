<script lang="ts">
	import { parseBlocks, parseInline } from '$lib/markdown'
	interface Props { text: string }
	let { text }: Props = $props()
	let blocks = $derived(parseBlocks(text))
	const TAGS = { h1: 'h2', h2: 'h3', h3: 'h4', quote: 'blockquote' } as const
</script>
{#snippet inline(text: string)}
	{#each parseInline(text) as part}{#if part.kind === 'strong'}<strong>{part.text}</strong>{:else if part.kind === 'em'}<em>{part.text}</em>{:else if part.kind === 'code'}<code dir="ltr">{part.text}</code>{:else if part.kind === 'link'}<a href={part.href} target="_blank" rel="noopener noreferrer">{part.text}</a>{:else}{part.text}{/if}{/each}
{/snippet}
<div class="markdown">
	{#each blocks as block}
		{#if block.kind === 'rule'}<hr/>
		{:else if 'text' in block}<svelte:element this={TAGS[block.kind]} dir="auto">{@render inline(block.text)}</svelte:element>
		{:else if block.kind === 'code'}<pre dir="ltr"><code>{block.lines.join('\n')}</code></pre>
		{:else if block.kind === 'list'}<ul dir="auto">{#each block.lines as line}<li dir="auto">{@render inline(line)}</li>{/each}</ul>
		{:else}<p dir="auto">{@render inline(block.lines.join(' '))}</p>{/if}
	{/each}
</div>
<style>.markdown { overflow-wrap: anywhere; } .markdown :global(*) { max-width: 100%; } h2, h3, h4, p, blockquote, ul, pre { margin: 0 0 var(--space-4); } h2 { font-size: var(--text-xl); } h3 { font-size: var(--text-lg); } h4 { font-size: var(--text-md); } blockquote { padding-inline-start: var(--space-4); border-inline-start: .25rem solid var(--border-strong); color: var(--ink-soft); } ul { padding-inline-start: var(--space-5); } pre { padding: var(--space-4); overflow: auto; border-radius: var(--radius-sm); background: var(--surface-accent); white-space: pre-wrap; } hr { border: 0; border-top: 1px solid var(--border); }</style>
