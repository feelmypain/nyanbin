<script lang="ts" module>
	import type { PrivateFile } from 'nyanbin/shared'
	export const PICTURES = new Set(['image/gif', 'image/jpeg', 'image/png', 'image/webp'])
	const TEXTS = new Set(['text/plain', 'text/csv', 'application/json'])
	const MAX_TEXT_BYTES = 1_000_000
	/** Only what cannot run anything is shown in the page. */
	export const canPreview = ({ type, size }: PrivateFile) => PICTURES.has(type) || (TEXTS.has(type) && size <= MAX_TEXT_BYTES)
</script>
<script lang="ts">
	import { decodeBase64Url } from 'nyanbin/shared'
	import { t } from '$lib/i18n'
	import { decodeText, focus, safeFilename, showBlob } from '$lib/utils'
	interface Props { id: string; file: PrivateFile; onshown: () => void }
	let { id, file, onshown }: Props = $props()
	let bytes = $derived(decodeBase64Url(file.data))
	let broken = $state(false)
</script>
<div {id}>
	{#if broken}<p class="notice error" role="alert" {@attach focus}>{$t('show.preview_failed')}</p>
	{:else if PICTURES.has(file.type)}<img alt={safeFilename(file.name, $t('files.unnamed'))} onload={onshown} onerror={() => (broken = true)} {@attach showBlob(new Blob([bytes], { type: file.type }))}/>
	{:else}<pre dir="auto" {@attach () => onshown()}>{decodeText(bytes)}</pre>{/if}
</div>
<style>div { grid-column: 1 / -1; } img { max-width: 100%; border-radius: var(--radius-sm); } pre { margin: 0; padding: var(--space-3); overflow: auto; max-height: 24rem; border-radius: var(--radius-sm); background: var(--surface-accent); white-space: pre-wrap; overflow-wrap: anywhere; }</style>
