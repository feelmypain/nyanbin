import { safeUrl } from './utils'

export type Block =
	| { kind: 'h1' | 'h2' | 'h3' | 'quote'; text: string }
	| { kind: 'paragraph' | 'list' | 'code'; lines: string[] }
	| { kind: 'rule' }

export type Inline = { kind: 'text' | 'strong' | 'em' | 'code'; text: string } | { kind: 'link'; text: string; href: string }

/** Headings, lists, quotes, rules, fenced code, and paragraphs. */
export function parseBlocks(text: string): Block[] {
	const blocks: Block[] = []
	// The backticks that began the code block. As many end it, so that fewer of them can stand in it.
	let fence = ''
	// The block that the next line may continue.
	let open = null as Extract<Block, { lines: string[] }> | null
	const add = (block: Block) => {
		blocks.push(block)
		open = 'lines' in block ? block : null
	}
	const extend = (kind: 'paragraph' | 'list', line: string) => {
		if (open?.kind === kind) open.lines.push(line)
		else add({ kind, lines: [line] })
	}
	for (const line of text.split(/\r\n?|\n/)) {
		const ticks = /^`{3,}/.exec(line)?.[0] ?? ''
		if (open?.kind === 'code') {
			if (ticks.length >= fence.length && line.trimEnd() === ticks) open = null
			else open.lines.push(line)
			continue
		}
		const heading = /^(#{1,3})\s+(.+)$/.exec(line)
		const item = /^\s*[-*+]\s+(.+)$/.exec(line)
		const quote = /^>\s?(.+)$/.exec(line)
		// A backtick later in the line makes it inline code, as in ```like this```.
		if (ticks && !line.includes('`', ticks.length)) {
			fence = ticks
			add({ kind: 'code', lines: [] })
		} else if (!line.trim()) open = null
		else if (/^\s*([-*_])(?:\s*\1){2,}\s*$/.test(line)) add({ kind: 'rule' })
		else if (heading) add({ kind: `h${heading[1].length}` as 'h1' | 'h2' | 'h3', text: heading[2] })
		else if (item) extend('list', item[1])
		else if (quote) add({ kind: 'quote', text: quote[1] })
		else extend('paragraph', line.trim())
	}
	return blocks
}

// Each scan stops at the next delimiter of its kind, which keeps the work linear: link text
// cannot contain brackets, and a link target ends at whitespace or an unmatched parenthesis
// (one balanced pair, as in Wikipedia URLs, is allowed). Before, every unclosed `[` rescanned
// the rest of the paragraph, and a long note could freeze the tab.
const INLINE = /(`{1,3})([^`\n]+)\1|\*\*([^*\n]+)\*\*|\*([^*\n]+)\*|\[([^[\]\n]{1,500})\]\(((?:[^()\s]|\([^()\s]*\)){1,2048})\)/g

/** Bold, italic, code, and links within a line. A link to anything but the web or mail stays text. */
export function parseInline(text: string): Inline[] {
	const parts: Inline[] = []
	let cursor = 0
	for (const match of text.matchAll(INLINE)) {
		const [token, , code, strong, em, label, target] = match
		if (match.index > cursor) parts.push({ kind: 'text', text: text.slice(cursor, match.index) })
		cursor = match.index + token.length
		const href = target && safeUrl(target, ['https:', 'http:', 'mailto:'])
		if (code) parts.push({ kind: 'code', text: code })
		else if (strong) parts.push({ kind: 'strong', text: strong })
		else if (em) parts.push({ kind: 'em', text: em })
		else if (href) parts.push({ kind: 'link', text: label, href })
		else parts.push({ kind: 'text', text: token })
	}
	if (cursor < text.length) parts.push({ kind: 'text', text: text.slice(cursor) })
	return parts
}
