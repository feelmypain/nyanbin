export type Part = { text: string; kind: 'plain' | 'keyword' | 'string' | 'numeric' | 'comment' }

const KEYWORDS = new Set(
	'async await break case catch class const continue def default delete do else export extends false finally for from function if import in interface let new null of return static switch throw true try type undefined var while yield'.split(' ')
)
// Tried left to right as one alternation. A string or block comment still matches when it
// does not close by the end of the line, so no scan reads ahead and then fails; its opener is
// then plain text and its kind is switched off for the rest of the line, because no later one
// could close either. Rescanning from every later opener made long lines quadratic. The loops
// are unrolled so a long string does not grow the regex backtracking stack.
const RULES = [
	/\/\/.*|#.*/,
	/\/\*[^*]*(?:\*(?!\/)[^*]*)*(\*\/)?/,
	/'[^'\\]*(?:\\[\s\S][^'\\]*)*(')?/,
	/"[^"\\]*(?:\\[\s\S][^"\\]*)*(")?/,
	/`[^`\\]*(?:\\[\s\S][^`\\]*)*(`)?/,
	/\b\d+(?:\.\d+)?\b|\b[A-Za-z_$][\w$]*\b/,
].map((rule) => rule.source)
const OPENERS: Record<string, number> = { "'": 2, '"': 3, '`': 4 }
const matchers = new Map<number, RegExp>()

// Bit n of `off` switches RULES[n] off. `(?!)()` never matches but keeps capture group n as
// the closing delimiter of RULES[n].
function matcher(off: number): RegExp {
	let regex = matchers.get(off)
	if (!regex) {
		regex = new RegExp(RULES.map((rule, index) => (off & (1 << index) ? '(?!)()' : rule)).join('|'), 'g')
		matchers.set(off, regex)
	}
	return regex
}

/** Splits a line of code into parts by color. */
export function colorize(line: string): Part[] {
	const parts: Part[] = []
	let cursor = 0
	let off = 0
	let regex = matcher(off)
	regex.lastIndex = 0
	for (let match = regex.exec(line); match; match = regex.exec(line)) {
		const text = match[0]
		const rule = text.startsWith('/*') ? 1 : (OPENERS[text[0]] ?? 0)
		if (rule && match[rule] === undefined) {
			off |= 1 << rule
			regex = matcher(off)
			regex.lastIndex = match.index + 1
			continue
		}
		let kind: Part['kind'] = 'plain'
		if (text.startsWith('//') || text.startsWith('#') || text.startsWith('/*')) kind = 'comment'
		else if (rule) kind = 'string'
		else if (/^\d/.test(text)) kind = 'numeric'
		else if (KEYWORDS.has(text)) kind = 'keyword'
		// Runs on with the text around it.
		if (kind === 'plain') continue
		if (match.index > cursor) parts.push({ text: line.slice(cursor, match.index), kind: 'plain' })
		parts.push({ text, kind })
		cursor = match.index + text.length
	}
	if (cursor < line.length) parts.push({ text: line.slice(cursor), kind: 'plain' })
	return parts
}
