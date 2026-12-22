<script lang="ts">
	import { encode } from 'uqr'
	import { t } from '$lib/i18n'
	interface Props { value: string }
	let { value }: Props = $props()
	// A quiet border around the code, which scanners need.
	let code = $derived(encode(value, { ecc: 'Q', border: 3 }))
	let ink = $derived(code.data.map((row, y) => row.map((dark, x) => (dark ? `M${x} ${y}h1v1h-1z` : '')).join('')).join(''))
</script>
<figure data-testid="share-qr"><svg viewBox={`0 0 ${code.size} ${code.size}`} role="img" aria-label={$t('result.qr_label')} shape-rendering="crispEdges"><path d={ink}/></svg><figcaption>{$t('result.qr_caption')}</figcaption></figure>
<style>figure { width: min(14rem, 100%); margin: 0; } svg { display: block; width: 100%; height: auto; padding: var(--space-2); border: 1px solid var(--border-strong); border-radius: var(--radius-sm); background: var(--qr-paper); } path { fill: var(--qr-ink); } figcaption { margin-top: var(--space-1); color: var(--ink-muted); font-size: var(--text-sm); }</style>
