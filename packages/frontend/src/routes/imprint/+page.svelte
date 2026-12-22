<script lang="ts">
	import { t } from '$lib/i18n'
	import { brandName, status } from '$lib/status'
	import StatusNotice from '$lib/ui/StatusNotice.svelte'
	import { safeUrl } from '$lib/utils'
	let imprintUrl = $derived($status.state === 'ready' && safeUrl($status.value.branding.imprintUrl))
</script>
<svelte:head><title>{$t('imprint.title')} — {$brandName}</title></svelte:head>
<section class="panel">
	<h1>{$t('imprint.title')}</h1>
	{#if imprintUrl}<p>{$t('imprint.external')}</p><a href={imprintUrl} rel="noreferrer">{$t('imprint.open')}</a>
	{:else if $status.state === 'ready'}<p>{$t('imprint.unavailable')}</p>
	{:else}<StatusNotice/>{/if}
</section>
<style>section { max-width: 42rem; margin-inline: auto; padding: var(--space-5); } h1 { margin-bottom: var(--space-3); }</style>
