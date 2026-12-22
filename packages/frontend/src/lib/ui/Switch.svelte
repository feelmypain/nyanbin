<script lang="ts">
	import type { HTMLInputAttributes } from 'svelte/elements'
	interface Props { id: string; label: string; value?: boolean; help: string }
	let { id, label, value = $bindable(false), help, ...rest }: HTMLInputAttributes & Props = $props()
</script>
<label for={id}>
	<input {id} type="checkbox" bind:checked={value} aria-labelledby={`${id}-label`} aria-describedby={`${id}-help`} {...rest}/>
	<span class="track" aria-hidden="true"><span></span></span>
	<span class="copy"><strong id={`${id}-label`}>{label}</strong><small id={`${id}-help`}>{help}</small></span>
</label>
<style>
	label { display: grid; grid-template-columns: auto auto 1fr; align-items: start; gap: var(--space-2); cursor: pointer; }
	input { position: absolute; width: 1px; height: 1px; opacity: 0; }
	.track { position: relative; display: block; flex: 0 0 auto; width: 3.25rem; height: 1.75rem; border: 1px solid var(--border-strong); border-radius: 99rem; background: var(--surface-accent); transition: background var(--duration-ui) var(--ease-out), border-color var(--duration-ui) var(--ease-out); }
	.track span { position: absolute; inset-block-start: 50%; inset-inline-start: .18rem; width: 1.25rem; height: 1.25rem; border-radius: 50%; background: var(--ink-muted); transform: translateY(-50%); transition: transform var(--duration-ui) var(--ease-out), background var(--duration-ui) var(--ease-out); }
	label:hover .track { border-color: var(--accent-600); }
	input:checked + .track { border-color: var(--accent-700); background: var(--accent-600); }
	input:checked + .track span { background: var(--on-primary); transform: translateY(-50%) translateX(1.5rem); }
	:global([dir='rtl']) input:checked + .track span { transform: translateY(-50%) translateX(-1.5rem); }
	input:focus-visible + .track { outline: 2px solid transparent; outline-offset: 2px; box-shadow: var(--focus-ring); }
	/* Forced colors would paint the track and knob in the same Canvas color: draw them in system colors. */
	@media (forced-colors: active) { .track { forced-color-adjust: none; border-color: CanvasText; background: Canvas; } .track span { background: CanvasText; } label:hover .track { border-color: Highlight; } input:checked + .track { border-color: Highlight; background: Highlight; } input:checked + .track span { background: HighlightText; } input:focus-visible + .track { outline-color: Highlight; box-shadow: none; } }
	.copy { display: block; }
	.copy strong, .copy small { display: block; }
	.copy small { color: var(--ink-muted); }
</style>
