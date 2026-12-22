<script lang="ts">
	import type { HTMLInputAttributes } from 'svelte/elements'
	import { t } from '$lib/i18n'
	interface Props { id: string; label: string; value?: string | number | null; help?: string }
	let { id, label, value = $bindable(), help, type, ...rest }: HTMLInputAttributes & Props = $props()
	let visible = $state(false)
</script>
<div>
	<label class="field-label" for={id}>{label}</label>
	<div class="control">
		<input {id} bind:value type={visible ? 'text' : type} aria-describedby={help ? `${id}-help` : undefined} {...rest}/>
		{#if type === 'password'}
			<button type="button" onclick={() => (visible = !visible)} aria-label={visible ? $t('common.hide_password') : $t('common.show_password')}>{visible ? $t('common.hide') : $t('common.show')}</button>
		{/if}
	</div>
	{#if help}<small id={`${id}-help`} class="help">{help}</small>{/if}
</div>
<style>
	.control { position: relative; }
	.control input { padding-inline-end: 5.5rem; }
	button { position: absolute; inset-block: .25rem; inset-inline-end: .25rem; min-height: 2.5rem; padding-inline: .75rem; box-shadow: none; }
	small { display: block; margin-top: var(--space-1); }
</style>
