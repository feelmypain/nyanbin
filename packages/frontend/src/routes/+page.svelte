<script lang="ts">
	import { t } from '$lib/i18n'
	import { brandName } from '$lib/status'
	import Create from '$lib/views/Create.svelte'
</script>
<svelte:head><title>{$t('create.page_title')} — {$brandName}</title><meta name="description" content={$t('create.meta_description')}/></svelte:head>
<Create/>
