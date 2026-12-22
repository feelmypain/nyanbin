<script lang="ts">
	import type { Attachment } from 'svelte/attachments'
	import { colorize } from '$lib/source'
	interface Props { text: string }
	let { text }: Props = $props()
	// Lines are drawn in blocks, and a block gets its colors when it comes near the screen. All
	// at once, the elements of a megabyte of code froze the page for seconds.
	const BLOCK_LINES = 200
	/** Longer lines come from machines. They stay plain, for the same reason. */
	const MAX_COLORED_LENGTH = 10_000
	let lines = $derived(text.split('\n'))
	let blocks = $derived(Array.from({ length: Math.ceil(lines.length / BLOCK_LINES) }, (_, index) => index * BLOCK_LINES))
	let near = $state<Record<number, boolean>>({ 0: true })
	const watch = (first: number): Attachment => (block) => {
		const observer = new IntersectionObserver(([entry]) => {
			if (entry.isIntersecting) near[first] = true
		}, { rootMargin: '100% 0px' })
		observer.observe(block)
		return () => observer.disconnect()
	}
</script>
<pre dir="ltr"><code style:--digits={String(lines.length).length}>{#each blocks as first (first)}{@const part = lines.slice(first, first + BLOCK_LINES)}<span class="block" {@attach watch(first)}><span class="numbers" aria-hidden="true">{part.map((_, index) => first + index + 1).join('\n')}</span><span>{#if near[first]}{#each part as line, index}{index ? '\n' : ''}{#if line.length > MAX_COLORED_LENGTH}{line}{:else}{#each colorize(line) as { kind, text }}{#if kind === 'plain'}{text}{:else}<span class={kind}>{text}</span>{/if}{/each}{/if}{/each}{:else}{part.join('\n')}{/if}</span></span>{/each}</code></pre>
<style>pre { margin: 0; padding: var(--space-4); overflow: auto; border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--surface-accent); font-size: var(--text-sm); line-height: 1.6; tab-size: 2; } .block { display: grid; grid-template-columns: max(3ch, var(--digits) * 1ch + 1ch) minmax(0, 1fr); } .numbers { color: var(--ink-muted); user-select: none; } .keyword { color: var(--accent-700); font-weight: 700; } .string { color: var(--success); } .comment { color: var(--ink-muted); font-style: italic; } .numeric { color: var(--danger); }</style>
