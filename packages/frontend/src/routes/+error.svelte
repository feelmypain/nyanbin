<script lang="ts">
	import { page } from '$app/state'
	import { t } from '$lib/i18n'
	import { brandName } from '$lib/status'
	import Outcome from '$lib/ui/Outcome.svelte'
	let title = $derived(page.status === 404 ? $t('error.not_found_title') : $t('error.title'))
</script>
<svelte:head><title>{title} — {$brandName}</title></svelte:head>
<Outcome asleep {title} body={page.status === 404 ? $t('error.not_found_body') : $t('error.body')}/>
