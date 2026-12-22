<script lang="ts">
	import type { Snippet } from 'svelte'
	import { t } from '$lib/i18n'
	import { loadStatus, status } from '$lib/status'
	import Button from './Button.svelte'
	import Loader from './Loader.svelte'
	interface Props { children?: Snippet }
	let { children }: Props = $props()
</script>
<!-- What a page shows while it does not know the instance: that it asks, or that it got no answer. -->
{#if $status.state === 'loading'}
	<p class="notice" role="status"><Loader/> {$t('create.loading_instance')}</p>
{:else if $status.state === 'error'}
	<div class="notice error" role="alert"><p>{$t('common.instance_unavailable')} {@render children?.()}</p><Button type="button" onclick={loadStatus}>{$t('common.retry')}</Button></div>
{/if}
<style>.error { display: flex; align-items: center; justify-content: space-between; gap: var(--space-4); } @media (max-width: 36rem) { .error { align-items: stretch; flex-direction: column; } }</style>
