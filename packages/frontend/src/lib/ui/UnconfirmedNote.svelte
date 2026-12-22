<script lang="ts">
	import { UnconfirmedNoteError } from 'nyanbin/shared'
	import { Action } from '$lib/action.svelte'
	import { retryHint, type Failure } from '$lib/failure.svelte'
	import { t } from '$lib/i18n'
	import { focus } from '$lib/utils'
	import Button from './Button.svelte'
	import CopyButton from './CopyButton.svelte'
	/** `onsettled`: the note is stored, or it is not there and will not come. `kept`: its link was copied. */
	interface Props { error: UnconfirmedNoteError; onsettled: (error: UnconfirmedNoteError, stored: boolean, kept: boolean) => void; onback: () => void }
	let { error, onsettled, onback }: Props = $props()

	let kept = false
	const check = new Action(async () => {
		const unconfirmed = error
		const stored = await unconfirmed.retry().then(
			() => true,
			(cause: unknown) => {
				if (cause instanceof UnconfirmedNoteError) throw cause
				return false
			}
		)
		onsettled(unconfirmed, stored, kept)
	})

	function explain(failure: Failure): string {
		if (failure.status === 429) return $t('common.rate_limited', { retry: $retryHint(failure) })
		return $t(failure.status ? 'create.errors.unavailable' : 'create.errors.network')
	}
</script>
<section class="panel" data-testid="create-unconfirmed">
	<p class="notice error" role="alert" {@attach focus}>{$t('create.unconfirmed')}</p>
	<label><span>{$t('result.share_link')}</span><textarea data-testid="share-link" dir="ltr" readonly rows="3" value={error.note.url}></textarea></label>
	<div class="actions">
		<Button variant="primary" type="button" disabled={check.now.state === 'working'} onclick={check.run}>{check.now.state === 'working' ? $t('common.working') : $t('create.check')}</Button>
		<CopyButton data-testid="copy-link" text={error.note.url} label={$t('result.copy')} failure={$t('result.copy_failed')} oncopied={() => (kept = true)}/>
		<Button type="button" onclick={onback}>{$t('create.back')}</Button>
	</div>
	{#if check.now.state === 'failed'}<p class="notice error" role="alert" {@attach focus}>{explain(check.now.failure)}</p>{/if}
</section>
<style>section { display: grid; gap: var(--space-4); padding: var(--space-5); } textarea { margin-top: var(--space-2); overflow-wrap: anywhere; font-family: var(--font-mono); } .actions { display: flex; flex-wrap: wrap; gap: var(--space-2); }</style>
