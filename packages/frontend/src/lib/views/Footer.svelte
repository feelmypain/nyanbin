<script lang="ts">
	import { t } from '$lib/i18n'
	import { status } from '$lib/status'
	import { theme, THEMES } from '$lib/theme'
</script>
<footer>
	<p>{$t('footer.local_only')}</p>
	<nav aria-label={$t('footer.label')}>
		<a href="/about">{$t('nav.about')}</a>
		<a href="/docs/api">{$t('footer.api')}</a>
		{#if $status.state === 'ready' && $status.value.branding.imprintUrl}<a href="/imprint">{$t('imprint.title')}</a>{/if}
		<span class="source"><a href="https://github.com/feelmypain/nyanbin" target="_blank" rel="noopener noreferrer">{$t('footer.source')}</a>{#if $status.state === 'ready'}<span class="version" dir="ltr" data-testid="instance-version"><span class="v" aria-hidden="true">v</span>{$status.value.version}</span>{/if}</span>
		<label><span class="sr-only">{$t('theme.label')}</span><select bind:value={$theme}>{#each THEMES as option}<option value={option}>{$t(`theme.${option}`)}</option>{/each}</select></label>
	</nav>
</footer>
<style>
	footer { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-4); margin-top: var(--space-7); padding-block: var(--space-5); border-top: 1px solid var(--border); color: var(--ink-muted); }
	/* The links go below the sentence as soon as they would leave it less than this. */
	p { flex: 1 1 16rem; }
	nav { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2) var(--space-4); }
	.source { display: inline-flex; align-items: center; gap: var(--space-3); }
	.version { display: inline-flex; align-items: baseline; gap: .2rem; padding: var(--space-1) var(--space-3); border: 1px solid var(--border-strong); border-radius: 99rem; background: var(--surface-accent); color: var(--ink-soft); font: 700 var(--text-sm)/1 var(--font-mono); letter-spacing: .04em; }
	.version .v { color: var(--accent-600); }
	label { flex-shrink: 0; }
	select { min-height: 2.75rem; padding-block: var(--space-2); }
	@media (max-width: 36rem) { nav { width: 100%; justify-content: space-between; } }
</style>
