<script lang="ts">
	import { decodeBase64Url, type PrivateFile, type PrivatePayload } from 'nyanbin/shared'
	import { SvelteSet } from 'svelte/reactivity'
	import { locale, t } from '$lib/i18n'
	import { leaving } from '$lib/leaving.svelte'
	import { focus, formatBytes, safeFilename } from '$lib/utils'
	import Button from './Button.svelte'
	import CopyButton from './CopyButton.svelte'
	import FilePreview, { canPreview } from './FilePreview.svelte'
	import MarkdownView from './MarkdownView.svelte'
	import SourceView from './SourceView.svelte'
	interface Props { payload: PrivatePayload; last: boolean }
	let { payload, last }: Props = $props()
	/** Which attachment is shown in the page. */
	let previewed = $state<number>()
	/** The attachments that have been saved or shown. */
	const seen = new SvelteSet<PrivateFile>()
	// A text is read by the time the tab is closed, and a question would be in the way of every
	// reader. An attachment that nobody has looked at yet is worth one.
	$effect(() => leaving.guard(last ? 'copy' : null, () => seen.size < payload.files.length))

	function download(file: PrivateFile) {
		seen.add(file)
		// Never a type that the browser would open instead of saving.
		const url = URL.createObjectURL(new Blob([decodeBase64Url(file.data)], { type: 'application/octet-stream' }))
		const link = document.createElement('a')
		link.href = url
		link.download = safeFilename(file.name)
		link.rel = 'noopener'
		link.click()
		setTimeout(() => URL.revokeObjectURL(url), 0)
	}
</script>
<section data-testid="result" aria-labelledby="note-title">
	<div class="heading">
		<div><span class="eyebrow">{$t('show.decrypted')}</span><h1 id="note-title" {@attach focus}>{$t('show.title')}</h1></div>
		<span aria-hidden="true" class="cat">=＾● ⋏ ●＾=</span>
	</div>
	{#if last}<p class="notice warning" role="status">{$t('show.last_copy')}</p>{/if}
	{#if payload.text}
		<div class="content">
			{#if payload.format === 'markdown'}<MarkdownView text={payload.text}/>
			{:else if payload.format === 'source'}<SourceView text={payload.text}/>
			{:else}<pre class="plain" dir="auto">{payload.text}</pre>{/if}
			<CopyButton text={payload.text} label={$t('show.copy_text')} failure={$t('show.copy_failed')}/>
		</div>
	{/if}
	{#if payload.files.length}
		<section class="files" aria-labelledby="files-title">
			<h2 id="files-title">{$t('show.attachments', { count: payload.files.length })}</h2>
			<ul data-testid="revealed-files">
				{#each payload.files as file, index}
					{@const open = previewed === index}
					<li>
						<span class="meta"><strong><bdi>{safeFilename(file.name, $t('files.unnamed'))}</bdi></strong><small><bdi>{formatBytes(file.size, $locale)}</bdi> · <bdi>{file.type || $t('files.unknown_type')}</bdi></small></span>
						<span class="actions">
							{#if canPreview(file)}<Button type="button" onclick={() => (previewed = open ? undefined : index)} aria-expanded={open} aria-controls={`attachment-preview-${index}`}>{open ? $t('show.close_preview') : $t('common.preview')}</Button>{/if}
							<Button data-testid={`download-file-${index}`} type="button" onclick={() => download(file)}>{$t('show.download')}</Button>
						</span>
						{#if open}<FilePreview id={`attachment-preview-${index}`} {file} onshown={() => seen.add(file)}/>{/if}
					</li>
				{/each}
			</ul>
		</section>
	{/if}
</section>
<style>.heading { display: flex; justify-content: space-between; gap: var(--space-4); align-items: center; margin-bottom: var(--space-5); } .heading h1 { margin-top: var(--space-3); } .heading :global(.eyebrow) { border-color: var(--success); background: var(--success-surface); color: var(--success); } .cat { color: var(--accent-600); font: 700 var(--text-lg)/1 var(--font-mono); } .notice.warning { margin-bottom: var(--space-5); } .content, .files { padding: var(--space-5); border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--surface); box-shadow: var(--shadow-panel); } .content > :global(pre) { margin-bottom: var(--space-4); } .plain { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; } .files { margin-top: var(--space-5); } .files h2 { margin-bottom: var(--space-3); } ul { display: grid; gap: var(--space-3); margin: 0; padding: 0; list-style: none; } li { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; gap: var(--space-2); } .meta { display: flex; align-items: center; gap: var(--space-2); min-width: 0; } .meta strong { display: block; overflow-wrap: anywhere; } .meta small { color: var(--ink-muted); } .actions { display: flex; gap: var(--space-2); } @media (max-width: 35rem) { li { grid-template-columns: 1fr; } .actions { flex-wrap: wrap; } .actions :global(button) { flex: 1; } }</style>
