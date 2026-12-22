<script lang="ts">
	import { t } from '$lib/i18n'
	import { theme, THEMES } from '$lib/theme'
</script>
<label class="theme">
	<span class="sr-only">{$t('theme.label')}</span>
	<select bind:value={$theme}>{#each THEMES as option}<option value={option}>{$t(`theme.${option}`)}</option>{/each}</select>
</label>
<style>.theme { flex-shrink: 0; } select { min-height: 2.75rem; padding-block: var(--space-2); }</style>
