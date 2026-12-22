<script lang="ts">
	import { API, NyanbinError, buildShortUrl, type SealedNote } from 'nyanbin/shared'
	import { Action } from '$lib/action.svelte'
	import { retryHint, type Failure } from '$lib/failure.svelte'
	import { locale, t } from '$lib/i18n'
	import { leaving } from '$lib/leaving.svelte'
	import type { MessageKey } from '$lib/messages'
	import { copy, focus, formatExpiry } from '$lib/utils'
	import Button from './Button.svelte'
	import QR from './QR.svelte'
	interface Props { note: SealedNote; ongone: (revoked: boolean) => void; oncreateanother: () => void }
	let { note, ongone, oncreateanother }: Props = $props()

	/** The last attempt to copy a link. Only one of them can be on the clipboard. */
	let copied = $state.raw<{ link: 'link' | 'short'; ok: boolean }>()
	let opened = $state(false)
	const short = new Action(async () => buildShortUrl(location.origin, (await ask(API.createShort(note.id, note.deleteToken))).code))
	const revoke = new Action(async () => {
		await ask(API.deleteNote(note.id, note.deleteToken))
		ongone(true)
	})

	/** Waits for an answer about the note, which may have ended without this page noticing. */
	async function ask<Result>(answer: Promise<Result>): Promise<Result> {
		try {
			return await answer
		} catch (cause) {
			if (cause instanceof NyanbinError && cause.code === 'note_not_found') ongone(false)
			throw cause
		}
	}

	function createAnother() {
		if (copied?.ok || opened) oncreateanother()
		else leaving.ask(oncreateanother)
	}

	function explain(failure: Failure, otherwise: MessageKey): string {
		if (failure.status === 429) return $t('common.rate_limited', { retry: $retryHint(failure) })
		return $t(failure.code === 'short_disabled' ? 'short.paused' : otherwise)
	}
</script>
{#snippet copyButton(link: 'link' | 'short', url: string)}
	<Button variant="primary" data-testid={`copy-${link}`} type="button" onclick={async () => { copied = { link, ok: await copy(url) } }}>{copied?.link === link && copied.ok ? $t('result.copied') : $t('result.copy')}</Button>
{/snippet}
{#snippet copyFailure(link: 'link' | 'short')}
	{#if copied?.link === link && !copied.ok}<p class="notice error" role="alert">{$t('result.copy_failed')}</p>{/if}
{/snippet}
<section class="panel result" data-testid="create-result" aria-labelledby="result-title">
	<header>
		<div><span class="eyebrow">{$t('result.step')}</span><h2 id="result-title" {@attach focus}>{$t('result.title')}</h2></div>
		<span class="cat" aria-hidden="true">ฅ^•ﻌ•^ฅ</span>
	</header>
	<p class="notice warning">{$t('result.bearer_warning')}</p>
	<label><span>{$t('result.share_link')}</span><textarea data-testid="share-link" dir="ltr" readonly rows="3" value={note.url}></textarea></label>
	<div class="actions">
		{@render copyButton('link', note.url)}
		<a class="button-link" href={note.url} target="_blank" rel="noopener noreferrer" onclick={() => (opened = true)}>{$t('result.open')}</a>
		<Button type="button" data-testid="create-another" disabled={revoke.now.state === 'working'} onclick={createAnother}>{$t('result.create_another')}</Button>
	</div>
	{@render copyFailure('link')}
	<span class="sr-only" aria-live="polite">{#key copied}{copied?.ok ? $t('result.copied') : ''}{/key}</span>
	<div class="details">
		<QR value={note.url}/>
		<dl>
			<div><dt>{$t('common.expires')}</dt><dd>{formatExpiry(note.lifecycle.expiresAt, $locale)}</dd></div>
			<div><dt>{$t('result.reads')}</dt><dd>{note.lifecycle.maxReads ?? $t('result.unlimited_reads')}</dd></div>
		</dl>
	</div>
	{#if note.passwordProtected}
		<section aria-labelledby="short-title">
			<h3 id="short-title">{$t('common.short_link')}</h3>
			<p>{$t('result.short_help')}</p>
			{#if short.now.state === 'done'}
				<label><span>{$t('result.short_link')}</span><textarea data-testid="short-link" dir="ltr" readonly rows="2" value={short.now.result}></textarea></label>
				<div class="actions">{@render copyButton('short', short.now.result)}</div>
				{@render copyFailure('short')}
			{:else}
				<Button data-testid="create-short" disabled={short.now.state === 'working'} type="button" onclick={short.run}>{short.now.state === 'working' ? $t('common.working') : $t('result.short_create')}</Button>
				{#if short.now.state === 'failed'}<p class="notice error" role="alert" {@attach focus}>{explain(short.now.failure, 'result.short_failed')}</p>{/if}
			{/if}
		</section>
	{/if}
	<section aria-labelledby="creator-title">
		<h3 id="creator-title">{$t('result.revoke_summary')}</h3>
		<p>{$t('result.revoke_help')}</p>
		<Button variant="danger" data-testid="revoke-button" disabled={revoke.now.state === 'working'} type="button" onclick={revoke.run}>{revoke.now.state === 'working' ? $t('common.working') : $t('result.revoke')}</Button>
		{#if revoke.now.state === 'failed'}<div class="notice error revoke-error" role="alert" {@attach focus}><span aria-hidden="true">(=ｘﻌｘ=)</span><p>{explain(revoke.now.failure, 'result.revoke_failed')}</p></div>{/if}
	</section>
</section>
<style>
	.result { padding: var(--space-5); } header { display: flex; justify-content: space-between; gap: var(--space-4); align-items: center; margin-bottom: var(--space-4); } header h2 { margin-top: var(--space-3); } .cat { color: var(--accent-600); font: 700 var(--text-xl)/1 var(--font-mono); } label { display: block; margin-top: var(--space-4); } textarea { overflow-wrap: anywhere; font-family: var(--font-mono); } .actions { display: flex; flex-wrap: wrap; gap: var(--space-2); margin-top: var(--space-3); } .notice.error { margin-top: var(--space-3); } .details { display: grid; grid-template-columns: minmax(10rem, 14rem) 1fr; gap: var(--space-5); align-items: start; margin-top: var(--space-5); } dl { margin: 0; } dl div { padding: var(--space-3); border-bottom: 1px solid var(--border); } dt { color: var(--ink-muted); font-size: var(--text-sm); } dd { margin: 0; font-weight: 700; }
	.button-link { display: inline-flex; min-height: 2.75rem; align-items: center; padding: var(--space-2) var(--space-4); border: 1px solid var(--border-strong); border-radius: var(--radius-sm); background: var(--surface); font-weight: 700; text-decoration: none; box-shadow: var(--shadow-keyline); transition: border-color var(--duration-ui) var(--ease-out), background var(--duration-ui) var(--ease-out), transform var(--duration-fast) var(--ease-out); } .button-link:hover { border-color: var(--accent-600); background: var(--surface-accent); transform: translateY(-1px); }
	section > section { margin-top: var(--space-5); padding-top: var(--space-4); border-top: 1px solid var(--border); } h3 { margin-bottom: var(--space-2); font-size: var(--text-md); } h3 + p { margin-bottom: var(--space-3); color: var(--ink-muted); }
	.revoke-error { display: flex; align-items: center; gap: var(--space-3); animation: revoke-pop var(--duration-ui) var(--ease-out); } .revoke-error span { flex: 0 0 auto; font: 700 var(--text-md)/1 var(--font-mono); } @keyframes revoke-pop { from { opacity: 0; transform: translateY(-.35rem); } }
	@media (max-width: 35rem) { .result { padding: var(--space-4); } .details { grid-template-columns: 1fr; } .actions > :global(*) { width: 100%; justify-content: center; } }
</style>
