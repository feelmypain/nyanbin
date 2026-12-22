<script lang="ts">
	import { API, NyanbinError } from 'nyanbin/shared'
	import { goto } from '$app/navigation'
	import { page } from '$app/state'
	import { Failure, retryHint } from '$lib/failure.svelte'
	import { t } from '$lib/i18n'
	import { brandName } from '$lib/status'
	import Button from '$lib/ui/Button.svelte'
	import Loader from '$lib/ui/Loader.svelte'
	import Outcome from '$lib/ui/Outcome.svelte'

	type View = { state: 'resolving' } | { state: 'invalid' } | { state: 'missing' } | { state: 'failed'; failure: Failure }
	let view = $state.raw<View>({ state: 'resolving' })

	async function resolve(code = page.params.code ?? '') {
		const resolving = (view = { state: 'resolving' })
		let next: View
		try {
			const { id } = await API.resolveShort(code)
			// Short links are always bare; the note page prompts for the password. Any fragment is dropped deliberately.
			if (view === resolving) await goto(`/note/${id}`, { replaceState: true })
			return
		} catch (cause) {
			const reason = cause instanceof NyanbinError ? cause.code : ''
			if (reason === 'INVALID_LINK') next = { state: 'invalid' }
			else if (reason === 'note_not_found') next = { state: 'missing' }
			else next = { state: 'failed', failure: new Failure(cause) }
		}
		if (view === resolving) view = next
	}
	$effect(() => {
		void resolve(page.params.code)
		// An answer that comes after the visitor left must not lead them away from where they are.
		return () => (view = { state: 'resolving' })
	})
</script>
<svelte:head><title>{$t('common.short_link')} — {$brandName}</title></svelte:head>
{#if view.state === 'resolving'}
	<div role="status"><Loader/> {$t('short.resolving')}</div>
{:else if view.state === 'invalid'}
	<Outcome title={$t('short.invalid_title')} body={$t('short.invalid_body')}/>
{:else if view.state === 'missing'}
	<Outcome asleep title={$t('short.missing_title')} body={$t('short.missing_body')}/>
{:else}
	{@const { failure } = view}
	<Outcome title={$t('short.error_title')}>
		<p class="notice error" role="alert">{failure.status === 429 ? $t('common.rate_limited', { retry: $retryHint(failure) }) : failure.code === 'short_disabled' ? $t('short.paused') : $t('short.error_body')}</p>
		<Button type="button" onclick={() => resolve()}>{$t('common.retry')}</Button>
	</Outcome>
{/if}
<style>div { display: flex; min-height: 18rem; align-items: center; justify-content: center; gap: var(--space-2); }</style>
