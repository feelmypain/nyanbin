<script lang="ts">
	import { t } from '$lib/i18n'
	interface Props { disabled: boolean; onadd: (files: Iterable<File>) => void }
	let { disabled, onadd }: Props = $props()
	let dragging = $state(false)
	function pick({ currentTarget }: Event & { currentTarget: HTMLInputElement }) {
		onadd(currentTarget.files ?? [])
		// Lets the same file be picked again after it was removed.
		currentTarget.value = ''
	}
</script>
<!-- Only the highlight is done here: a file dropped anywhere on the page is taken by the composer. -->
<div role="group" aria-label={$t('files.add')} aria-disabled={disabled} class:dragging class="drop" ondragover={() => (dragging = !disabled)} ondragleave={() => (dragging = false)} ondrop={() => (dragging = false)}>
	<label><span>{$t('files.add')}</span><input data-testid="file-upload" type="file" multiple {disabled} onchange={pick}/><small>{$t('files.drop_help')}</small></label>
</div>
<style>.drop { display: grid; min-height: 7rem; place-items: center; padding: var(--space-4); border: 2px dashed var(--border-strong); border-radius: var(--radius-md); background: var(--surface-accent); text-align: center; transition: background var(--duration-ui) var(--ease-out), border-color var(--duration-ui) var(--ease-out); } .drop:hover:not([aria-disabled='true']), .drop.dragging { border-color: var(--accent-600); background: var(--surface-strong); } label { width: 100%; cursor: pointer; } input { margin-block: var(--space-2); padding: var(--space-2); background: var(--surface); } small { display: block; color: var(--ink-muted); }</style>
