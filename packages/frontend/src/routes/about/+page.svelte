<script lang="ts">
	import { t } from '$lib/i18n'
	import { brandName, status } from '$lib/status'
	import { accent } from '$lib/theme'
</script>
<svelte:head><title>{$t('about.title')} — {$brandName}</title></svelte:head>
<article class="panel">
	<span class="eyebrow">{$t('about.eyebrow', { color: $t(`about.color.${$accent}`) })}</span>
	<h1>{$t('about.title')}</h1>
	<p class="lead">{$t('about.lead')}</p>
	<section><h2>{$t('about.how_title')}</h2><p>{$t('about.how_body')}</p></section>
	<section><h2>{$t('about.limits_title')}</h2><p>{$t('about.limits_body')}</p></section>
	<section><h2>{$t('about.origin_title')}</h2><p>{$t('about.origin_body')}</p></section>
	{#if $status.state === 'ready'}<section><h2>{$t('about.instance_title')}</h2><p>{$status.value.branding.description || $t('about.instance_default')}</p></section>{/if}
</article>
<style>article { max-width: 48rem; margin-inline: auto; padding: var(--space-6); } h1 { margin-block: var(--space-2) var(--space-3); font-size: var(--text-2xl); } .lead { color: var(--ink-soft); font-size: var(--text-lg); } section { margin-top: var(--space-6); padding-top: var(--space-5); border-top: 1px solid var(--border); } section h2 { margin-bottom: var(--space-2); font-size: var(--text-xl); } @media (max-width: 35rem) { article { padding: var(--space-4); } }</style>
