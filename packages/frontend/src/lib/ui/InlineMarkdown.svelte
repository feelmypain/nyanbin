<script lang="ts" module>
	type Inline = { kind: 'text' | 'strong' | 'em' | 'code' | 'link'; text: string; href?: string }
	// Each scan stops at the next delimiter of its kind, which keeps the work linear: link text
	// cannot contain brackets, and a link target ends at whitespace or an unmatched parenthesis
	// (one balanced pair, as in Wikipedia URLs, is allowed). Before, every unclosed `[` rescanned
	// the rest of the paragraph, and a long note could freeze the tab.
	const pattern = /`([^`\n]+)`|\*\*([^*\n]+)\*\*|\*([^*\n]+)\*|\[([^[\]\n]{1,500})\]\(((?:[^()\s]|\([^()\s]*\)){1,2048})\)/g
	function safeHref(target: string): string | undefined {
		try { const url = new URL(target); return url.protocol === 'http:' || url.protocol === 'https:' || url.protocol === 'mailto:' ? url.toString() : undefined } catch { return undefined }
	}
	function tokenize(value: string): Inline[] {
		const output: Inline[] = []; let cursor = 0
		for (const match of value.matchAll(pattern)) {
			const [token, code, strong, em, label, target] = match
			const index = match.index ?? 0
			if (index > cursor) output.push({ kind: 'text', text: value.slice(cursor, index) })
			if (code !== undefined) output.push({ kind: 'code', text: code })
			else if (strong !== undefined) output.push({ kind: 'strong', text: strong })
			else if (em !== undefined) output.push({ kind: 'em', text: em })
			else { const href = safeHref(target); output.push(href ? { kind: 'link', text: label, href } : { kind: 'text', text: token }) }
			cursor = index + token.length
		}
		if (cursor < value.length) output.push({ kind: 'text', text: value.slice(cursor) })
		return output
	}
</script>
<script lang="ts">interface Props { text: string }; let { text }: Props = $props(); let parts = $derived(tokenize(text))</script>
{#each parts as part}{#if part.kind === 'strong'}<strong>{part.text}</strong>{:else if part.kind === 'em'}<em>{part.text}</em>{:else if part.kind === 'code'}<code dir="ltr">{part.text}</code>{:else if part.kind === 'link'}<a href={part.href} target="_blank" rel="noopener noreferrer">{part.text}</a>{:else}{part.text}{/if}{/each}
