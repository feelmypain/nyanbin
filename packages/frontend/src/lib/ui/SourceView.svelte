<script lang="ts" module>
	type Part = { text: string; kind: 'plain' | 'keyword' | 'string' | 'numeric' | 'comment' }
	const keywords = new Set(['async','await','break','case','catch','class','const','continue','def','default','delete','do','else','export','extends','false','finally','for','from','function','if','import','in','interface','let','new','null','of','return','static','switch','throw','true','try','type','undefined','var','while','yield'])
	// Tried left to right as one alternation. A string or block comment still matches when it
	// does not close by the end of the line, so no scan reads ahead and then fails; its opener is
	// then plain text and its kind is switched off for the rest of the line, because no later one
	// could close either. Rescanning from every later opener made long lines quadratic. The loops
	// are unrolled so a long string does not grow the regex backtracking stack.
	const rules = [
		/\/\/.*|#.*/,
		/\/\*[^*]*(?:\*(?!\/)[^*]*)*(\*\/)?/,
		/'[^'\\]*(?:\\[\s\S][^'\\]*)*(')?/,
		/"[^"\\]*(?:\\[\s\S][^"\\]*)*(")?/,
		/`[^`\\]*(?:\\[\s\S][^`\\]*)*(`)?/,
		/\b\d+(?:\.\d+)?\b|\b[A-Za-z_$][\w$]*\b/,
	].map((rule) => rule.source)
	const openers: Record<string, number> = { "'": 2, '"': 3, '`': 4 }
	const matchers = new Map<number, RegExp>()
	// Bit n of `off` switches rules[n] off. `(?!)()` never matches but keeps capture group n as
	// the closing delimiter of rules[n].
	function matcher(off: number): RegExp {
		let regex = matchers.get(off)
		if (!regex) { regex = new RegExp(rules.map((rule, index) => (off & (1 << index) ? '(?!)()' : rule)).join('|'), 'g'); matchers.set(off, regex) }
		return regex
	}
	function colorize(line: string): Part[] {
		const out: Part[] = []
		let cursor = 0
		let off = 0
		let regex = matcher(off)
		regex.lastIndex = 0
		for (let match = regex.exec(line); match; match = regex.exec(line)) {
			const text = match[0]
			const rule = text.startsWith('/*') ? 1 : (openers[text[0]] ?? 0)
			if (rule && match[rule] === undefined) {
				off |= 1 << rule
				regex = matcher(off)
				regex.lastIndex = match.index + 1
				continue
			}
			if (match.index > cursor) out.push({ text: line.slice(cursor, match.index), kind: 'plain' })
			let kind: Part['kind'] = 'plain'
			if (text.startsWith('//') || text.startsWith('#') || text.startsWith('/*')) kind = 'comment'
			else if (rule) kind = 'string'
			else if (/^\d/.test(text)) kind = 'numeric'
			else if (keywords.has(text)) kind = 'keyword'
			out.push({ text, kind }); cursor = match.index + text.length
		}
		if (cursor < line.length) out.push({ text: line.slice(cursor), kind: 'plain' })
		return out
	}
</script>
<script lang="ts">interface Props { text: string }; let { text }: Props = $props(); let lines = $derived(text.split('\n'))</script>
<pre dir="ltr"><code>{#each lines as line, index}<span class="line"><span class="number" aria-hidden="true">{index + 1}</span><span>{#each colorize(line) as part}<span class={part.kind}>{part.text}</span>{/each}</span></span>{/each}</code></pre>
<style>pre { margin: 0; padding: var(--space-4); overflow: auto; border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--surface-accent); font-size: var(--text-sm); line-height: 1.6; tab-size: 2; } .line { display: grid; grid-template-columns: 3ch minmax(0, 1fr); min-height: 1.6em; } .number { color: var(--ink-muted); user-select: none; } .keyword { color: var(--accent-700); font-weight: 700; } .string { color: var(--success); } .comment { color: var(--ink-muted); font-style: italic; } .numeric { color: var(--danger); }</style>
