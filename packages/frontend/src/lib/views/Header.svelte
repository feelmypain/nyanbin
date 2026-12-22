<script lang="ts">
	import { beforeNavigate, goto } from '$app/navigation'
	import { chooseLocale, locale, t } from '$lib/i18n'
	import { leaving } from '$lib/leaving.svelte'
	import { LANGUAGES, type Locale } from '$lib/messages'
	import { brandName, status } from '$lib/status'
	import { safeUrl } from '$lib/utils'
	// The page CSP only loads images from this origin. A logo that fails to
	// load, for that or any other reason, gives way to the built-in one.
	let logoFailed = $state(false)
	let logoUrl = $derived($status.state === 'ready' && !logoFailed && safeUrl($status.value.branding.logoUrl))

	// Every way out of a page that would lose something asks first: links, history buttons,
	// programmatic navigation. A reload or a closing tab gets the browser's own prompt, the
	// only one a page may show then. Cancelling a history step makes SvelteKit undo it.
	beforeNavigate((navigation) => {
		if (leaving.now.state === 'free' || (navigation.type === 'leave' && !leaving.now.closing())) return
		navigation.cancel()
		if (navigation.type === 'leave') return
		const { delta, to } = navigation
		leaving.ask(() => {
			if (delta) history.go(delta)
			else if (to?.url.origin === location.origin) void goto(to.url, { replaceState: to.url.href === location.href })
			else if (to) location.assign(to.url)
		})
	})
	let dialog: HTMLDialogElement
	let loss = $derived(leaving.now.state === 'asking' ? leaving.now.loss : null)
	$effect(() => {
		if (!loss) dialog.close()
		else if (!dialog.open) dialog.showModal()
	})

	async function changeLocale({ currentTarget }: Event & { currentTarget: HTMLSelectElement }) {
		await chooseLocale(currentTarget.value as Locale)
		// Back to the language that is shown, if the other one could not be loaded.
		currentTarget.value = $locale
	}
</script>
<header>
	<a class="brand" href="/" aria-label={$t('nav.home', { brand: $brandName })}>
		{#if logoUrl}<img src={logoUrl} alt="" onerror={() => (logoFailed = true)}/>{:else}<svg viewBox="0 0 64 56" aria-hidden="true"><path class="head" d="M10 24 15 5l15 12h4L49 5l5 19v19c0 7-7 11-22 11S10 50 10 43Z"/><path class="face" d="M22 34h1m18 0h1M25 43c4 3 10 3 14 0M14 38 3 35m11 8L2 45m48-7 11-3m-11 8 12 2"/></svg>{/if}
		<span>{$brandName}</span>
	</a>
	<nav aria-label={$t('nav.label')}>
		<a href="/about">{$t('nav.about')}</a>
		<label><span class="sr-only">{$t('locale.label')}</span><select value={$locale} onchange={changeLocale}>{#each Object.entries(LANGUAGES) as [option, name]}<option value={option}>{name}</option>{/each}</select></label>
	</nav>
</header>
<dialog bind:this={dialog} aria-labelledby="leave-title" data-testid="leave-dialog" onclose={() => leaving.stay()}>
	{#if loss}
		<span class="dialog-cat" aria-hidden="true">/ᐠ｡ꞈ｡ᐟ\</span>
		<h2 id="leave-title">{$t(`leave.${loss}.title`)}</h2>
		<p>{$t(`leave.${loss}.body`)}</p>
		<div class="dialog-actions">
			<button class="primary" type="button" onclick={() => leaving.stay()}>{$t('leave.stay')}</button>
			<button type="button" data-testid="leave-confirm" onclick={() => leaving.leave()}>{$t('leave.confirm')}</button>
		</div>
	{/if}
</dialog>
<style>
	header { display: flex; align-items: center; justify-content: space-between; gap: var(--space-4); padding-block: var(--space-5); }
	.brand { display: inline-flex; align-items: center; gap: var(--space-2); color: var(--ink); text-decoration: none; font: 700 var(--text-xl)/1 var(--font-display); }
	.brand:hover :is(svg, img) { transform: rotate(-4deg) translateY(-.1rem); }
	svg, img { width: 3.25rem; height: 2.9rem; transition: transform var(--duration-ui) var(--ease-out); }
	svg { overflow: visible; }
	img { object-fit: contain; }
	.head { fill: var(--surface-strong); stroke: var(--accent-700); stroke-width: 3; stroke-linejoin: round; }
	.face { fill: none; stroke: var(--accent-700); stroke-width: 3; stroke-linecap: round; }
	nav { display: flex; align-items: center; gap: var(--space-4); }
	nav a { display: inline-flex; align-items: center; min-height: 2.75rem; padding-inline: var(--space-3); border-radius: 99rem; color: var(--accent-700); font-weight: 700; text-decoration: none; transition: background var(--duration-ui) var(--ease-out); }
	nav a:hover { background: var(--surface-accent); text-decoration: underline; }
	nav select { min-height: 2.75rem; width: auto; padding: var(--space-2) var(--space-3); padding-inline-end: 2.4rem; }
	dialog { width: min(26rem, calc(100vw - 2 * var(--space-4))); padding: var(--space-5); border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--surface); color: var(--ink); box-shadow: var(--shadow-panel); }
	dialog::backdrop { background: color-mix(in srgb, var(--ink) 42%, transparent); backdrop-filter: blur(2px); }
	.dialog-cat { display: block; margin-bottom: var(--space-2); color: var(--accent-600); font: 700 var(--text-xl)/1 var(--font-mono); }
	dialog h2 { margin-bottom: var(--space-3); font-size: var(--text-xl); }
	dialog p { margin-bottom: var(--space-4); color: var(--ink-soft); }
	.dialog-actions { display: flex; flex-wrap: wrap; gap: var(--space-2); } .dialog-actions button { flex: 1; }
	@media (max-width: 30rem) { header { align-items: flex-start; } .brand span { font-size: var(--text-lg); } nav { gap: var(--space-2); } nav a { display: none; } }
</style>
