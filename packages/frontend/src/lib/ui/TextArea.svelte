<script lang="ts">
	import type { HTMLTextareaAttributes } from 'svelte/elements'
	interface Props { id: string; label: string; value?: string; help: string }
	let { id, label, value = $bindable(''), help, ...rest }: HTMLTextareaAttributes & Props = $props()
</script>
<div>
	<label class="field-label" for={id}>{label}</label>
	<textarea {id} bind:value aria-describedby={`${id}-help`} {...rest}></textarea>
	<small id={`${id}-help`} class="help">{help}</small>
</div>
<style>
	textarea { min-height: 18rem; padding: var(--space-4); font-family: var(--font-mono); line-height: 1.55; }
	small { display: block; margin-top: var(--space-1); }
	@media (max-width: 48rem) { textarea { min-height: 13.75rem; } }
</style>
