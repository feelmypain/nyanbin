<script lang="ts">
	import { API, NyanbinError, SECRET_BYTES, decodeBase64Url, decryptPayload, validateId, type NoteInfo, type PrivatePayload } from 'nyanbin/shared'
	import { onDestroy, untrack } from 'svelte'
	import { page } from '$app/state'
	import { Failure, retryHint } from '$lib/failure.svelte'
	import { locale, t } from '$lib/i18n'
	import { leaving } from '$lib/leaving.svelte'
	import { brandName } from '$lib/status'
	import Button from '$lib/ui/Button.svelte'
	import Loader from '$lib/ui/Loader.svelte'
	import Outcome from '$lib/ui/Outcome.svelte'
	import ShowNote from '$lib/ui/ShowNote.svelte'
	import TextInput from '$lib/ui/TextInput.svelte'
	import { focus, formatExpiry, insecure } from '$lib/utils'

	type Link = { id: string; secret?: Uint8Array }
	type Note = NoteInfo & { id: string }
	type View =
		| { state: 'loading' }
		| { state: 'invalid' }
		| { state: 'missing' }
		| { state: 'insecure' }
		/** The server could not be asked about the note. Nothing was spent. */
		| { state: 'unknown'; failure: Failure }
		/** `failure`: the last try was turned away before it counted. */
		| { state: 'gate'; note: Note; failure?: Failure }
		| { state: 'opening'; note: Note; stage: 'revealing' | 'decrypting' }
		/** The envelope is here and may be the only copy, but what the visitor has does not open it. */
		| { state: 'locked'; note: Note; envelope: string }
		/** `last`: the server has deleted the note, so this is the only copy. */
		| { state: 'opened'; note: Note; payload: PrivatePayload; last: boolean }
		/** The reveal failed, and may have been spent all the same. */
		| { state: 'failed'; note: Note; failure: Failure }
	let view = $state.raw<View>({ state: 'loading' })
	let password = $state('')

	// The address can change under the page, when the complete link is pasted over a truncated one.
	let link = $derived.by((): Link | undefined => {
		const id = page.params.id ?? ''
		const secret = page.url.hash.slice(1)
		try {
			validateId(id)
			return { id, ...(secret && { secret: decodeBase64Url(secret, { length: SECRET_BYTES }) }) }
		} catch {
			// A mistyped or truncated address is an incomplete link, not a server failure.
		}
	})
	$effect(() => {
		const target = link
		untrack(() => {
			// What a reveal has brought exists nowhere else. It stays for as long as the address
			// names its note, whatever becomes of the rest of the link.
			const revealed = view.state === 'opening' || view.state === 'locked' || view.state === 'opened' ? view : undefined
			if (revealed?.note.id !== page.params.id) void load(target)
			else if (revealed?.state === 'locked') void decrypt(revealed.note, revealed.envelope, password)
		})
	})

	const isLimited = ({ lifecycle }: Note) => lifecycle.maxReads !== undefined
	const isMissing = (cause: unknown) => cause instanceof NyanbinError && cause.code === 'note_not_found'

	// A note that is open says itself what would be lost.
	$effect(() => {
		if (view.state !== 'opened') leaving.guard((view.state === 'opening' || view.state === 'locked') && isLimited(view.note) ? 'opening' : null)
	})
	onDestroy(() => leaving.guard(null))

	// Each step ends only in the view that it began with. An answer that comes after the visitor
	// moved on finds another view, and is dropped.
	async function load(target = link) {
		if (!target) return void (view = { state: 'invalid' })
		if (insecure) return void (view = { state: 'insecure' })
		const loading = (view = { state: 'loading' })
		let next: View
		try {
			const note = { id: target.id, ...(await API.info(target.id)) }
			// A bare link opens nothing but a note with a password.
			next = target.secret || note.passwordProtected ? { state: 'gate', note } : { state: 'invalid' }
		} catch (cause) {
			next = isMissing(cause) ? { state: 'missing' } : { state: 'unknown', failure: new Failure(cause) }
		}
		if (view === loading) view = next
	}

	async function open(event: SubmitEvent) {
		event.preventDefault()
		// As submitted: the field can change while the server answers.
		const entered = password
		if (view.state === 'locked') return decrypt(view.note, view.envelope, entered)
		if (view.state !== 'gate') return
		const { note } = view
		const revealing = (view = { state: 'opening', note, stage: 'revealing' })
		let envelope: string
		try {
			envelope = (await API.reveal(note.id)).envelope
		} catch (cause) {
			if (view !== revealing) return
			const failure = new Failure(cause)
			if (isMissing(cause)) view = { state: 'missing' }
			else view = { state: failure.status === 429 ? 'gate' : 'failed', note, failure }
			return
		}
		if (view === revealing) await decrypt(note, envelope, entered)
	}

	async function decrypt(note: Note, envelope: string, password: string) {
		const decrypting = (view = { state: 'opening', note, stage: 'decrypting' })
		const { expiresAt, maxReads, remainingReads } = note.lifecycle
		let next: View
		try {
			const payload = await decryptPayload(envelope, { id: note.id, secret: link?.secret, password, lifecycle: { expiresAt, maxReads } })
			next = { state: 'opened', note, payload, last: remainingReads === 1 }
		} catch {
			next = { state: 'locked', note, envelope }
		}
		if (view !== decrypting) return
		view = next
		if (next.state !== 'opened' || next.last || !isLimited(note)) return
		// Others can have used the reads that were left when this page was loaded.
		const gone = await API.info(note.id).then(() => false, isMissing)
		if (gone && view === next) view = { ...next, last: true }
	}
</script>
<svelte:head><title>{$t('show.page_title')} — {$brandName}</title></svelte:head>
{#if view.state === 'loading'}
	<div class="center" role="status"><Loader/> {$t('common.loading')}</div>
{:else if view.state === 'invalid'}
	<Outcome title={$t('show.invalid_title')} body={$t('show.invalid_body')}/>
{:else if view.state === 'missing'}
	<Outcome asleep title={$t('show.missing_title')} body={$t('show.missing_body')}/>
{:else if view.state === 'insecure'}
	<Outcome title={$t('show.error_title')}><p class="notice error" role="alert">{$t('common.insecure')}</p></Outcome>
{:else if view.state === 'unknown'}
	<Outcome title={$t('show.error_title')}>
		<p class="notice error" role="alert">{view.failure.status === 429 ? $t('show.errors.rate_limited', { retry: $retryHint(view.failure) }) : $t('show.errors.info')}</p>
		<Button type="button" onclick={() => load()}>{$t('common.retry')}</Button>
	</Outcome>
{:else if view.state === 'failed'}
	<Outcome title={$t('show.error_title')}>
		{#if isLimited(view.note)}
			<p class="notice error" role="alert">{view.failure.code === 'NETWORK_ERROR' ? $t('show.errors.network') : $t('show.errors.reveal_consumed')}</p>
			<p>{$t('show.retry_consumed_help')}</p>
			<Button type="button" onclick={() => load()}>{$t('show.retry_reveal')}</Button>
		{:else}
			<p class="notice error" role="alert">{$t('show.errors.unlimited')}</p>
			<Button type="button" onclick={() => load()}>{$t('common.retry')}</Button>
		{/if}
	</Outcome>
{:else if view.state === 'opened'}
	<ShowNote payload={view.payload} last={view.last}/>
{:else}
	{@const { state, note } = view}
	{@const limited = isLimited(note)}
	<section class="gate panel" data-testid="reveal-gate" aria-labelledby="gate-title">
		<header>
			<div><span class="eyebrow">{$t('show.eyebrow')}</span><h1 id="gate-title" {@attach focus}>{$t('show.gate_title')}</h1></div>
			<span class="cat" aria-hidden="true">/ᐠ - ˕ -マ</span>
		</header>
		{#if state === 'locked'}<p class="notice error" role="alert" {@attach focus}>{note.passwordProtected ? $t('show.locked_password') : $t('show.locked_link')}</p>
		{:else if limited}<p class="notice warning">{$t('show.consume_warning')}</p>{/if}
		<dl data-testid="note-lifecycle">
			<div><dt>{$t('common.expires')}</dt><dd>{formatExpiry(note.lifecycle.expiresAt, $locale)}</dd></div>
			{#if note.lifecycle.remainingReads !== undefined && state !== 'locked'}<div><dt>{$t('show.remaining')}</dt><dd>{note.lifecycle.remainingReads}</dd></div>{/if}
		</dl>
		{#if view.state === 'gate' && view.failure}<p class="notice error" role="alert" {@attach focus}>{$t(limited ? 'show.errors.rate_limited' : 'common.rate_limited', { retry: $retryHint(view.failure) })}</p>{/if}
		<form onsubmit={open}>
			<fieldset disabled={state === 'opening'}>
				<!-- Only some v1.4.0 links need a password beside their secret, so for other links that field stays folded away, where password managers do not fill it. -->
				{#if note.passwordProtected}
					<TextInput id="show-note-password" data-testid="show-note-password" type="password" autocomplete="current-password" required label={$t('common.password')} help={$t('show.password_required_help')} bind:value={password}/>
				{:else}
					<details class="legacy-password">
						<summary data-testid="show-note-password-toggle">{$t('show.password_optional')}</summary>
						<TextInput id="show-note-password" data-testid="show-note-password" type="password" autocomplete="off" label={$t('common.password')} help={$t('show.password_help')} bind:value={password}/>
					</details>
				{/if}
				<Button data-testid="show-note-button" variant="primary" type="submit">
					{#if view.state === 'opening'}<Loader/> {view.stage === 'decrypting' ? $t('show.decrypting') : limited ? $t('show.revealing') : $t('common.loading')}
					{:else}{limited && state === 'gate' ? $t('show.reveal') : $t('show.open')}{/if}
				</Button>
			</fieldset>
		</form>
		<p class="help">{note.passwordProtected && !link?.secret ? $t('show.password_shared_help') : $t('show.fragment_help')}</p>
	</section>
{/if}
<style>.center { display: flex; min-height: 18rem; align-items: center; justify-content: center; gap: var(--space-2); }.gate { max-width: 42rem; margin-inline: auto; padding: var(--space-5); }.gate header { display: flex; align-items: center; justify-content: space-between; gap: var(--space-4); margin-bottom: var(--space-4); }.cat { color: var(--accent-600); font: 700 var(--text-xl)/1 var(--font-mono); }dl { display: grid; grid-template-columns: 1fr 1fr; margin-block: var(--space-4); border-block: 1px solid var(--border); }dl div { padding: var(--space-3); }dt { color: var(--ink-muted); font-size: var(--text-sm); }dd { margin: 0; font-weight: 700; }fieldset { display: grid; gap: var(--space-4); }fieldset > :global(button) { width: 100%; }.legacy-password { padding: var(--space-2) var(--space-4); border: 1px solid var(--border); border-radius: var(--radius-md); }.legacy-password[open] { padding-bottom: var(--space-4); }.legacy-password summary { min-height: 2.75rem; cursor: pointer; color: var(--ink-soft); font-weight: 700; }.legacy-password[open] summary { margin-bottom: var(--space-3); }.gate > .help { margin-top: var(--space-4); }@media (max-width: 30rem) { .gate { padding: var(--space-4); } .cat { display: none; } dl { grid-template-columns: 1fr; } }</style>
