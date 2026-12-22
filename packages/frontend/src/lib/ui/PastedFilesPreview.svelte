<script lang="ts">
	import { locale, t } from '$lib/i18n'
	import { formatBytes, safeFilename, showBlob } from '$lib/utils'
	interface Props { files: readonly File[]; onremove: (file: File) => void }
	let { files, onremove }: Props = $props()
	const PICTURES = new Set(['image/gif', 'image/jpeg', 'image/png', 'image/webp'])
</script>
{#if files.length}
	<section aria-labelledby="attachments-title">
		<div class="heading"><h3 id="attachments-title">{$t('files.selected')}</h3><span>{files.length}</span></div>
		<ul data-testid="attachment-list">
			{#each files as file, index (file)}
				{@const name = safeFilename(file.name, $t('files.unnamed'))}
				<li>
					{#if PICTURES.has(file.type)}<img alt="" {@attach showBlob(file)}/>{:else}<span class="file-art" aria-hidden="true">▤</span>{/if}
					<span class="meta"><strong><bdi>{name}</bdi></strong><small><bdi>{formatBytes(file.size, $locale)}</bdi> · <bdi>{file.type || $t('files.unknown_type')}</bdi></small></span>
					<button type="button" data-testid={`remove-file-${index}`} onclick={() => onremove(file)} aria-label={$t('files.remove_named', { name })}>×</button>
				</li>
			{/each}
		</ul>
	</section>
{/if}
<style>section { margin-top: var(--space-4); } .heading { display: flex; align-items: center; gap: var(--space-2); margin-bottom: var(--space-2); } .heading span { min-width: 1.5rem; padding-inline: var(--space-1); border-radius: 99rem; background: var(--surface-strong); text-align: center; } ul { display: grid; gap: var(--space-2); margin: 0; padding: 0; list-style: none; } li { display: grid; grid-template-columns: 3rem minmax(0, 1fr) auto; align-items: center; gap: var(--space-3); padding: var(--space-2); border: 1px solid var(--border); border-radius: var(--radius-sm); } img, .file-art { width: 3rem; height: 3rem; object-fit: cover; border-radius: var(--radius-sm); background: var(--surface-accent); } .file-art { display: grid; place-items: center; color: var(--accent-700); font-size: var(--text-xl); } .meta { min-width: 0; } .meta strong, .meta small { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; } .meta small { color: var(--ink-muted); } button { width: 2.75rem; padding: 0; font-size: var(--text-xl); }</style>
