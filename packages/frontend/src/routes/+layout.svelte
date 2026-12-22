<script lang="ts">
	import type { Snippet } from 'svelte'
	import kanaFont from '@fontsource/m-plus-rounded-1c/700.css?url'
	import '../app.css'
	import { locale, t } from '$lib/i18n'
	import { brandName } from '$lib/status'
	import Footer from '$lib/views/Footer.svelte'
	import Header from '$lib/views/Header.svelte'
	interface Props { children: Snippet }
	let { children }: Props = $props()
	let main: HTMLElement
	$effect(() => {
		document.documentElement.lang = $locale
		document.documentElement.dir = $locale === 'ar' ? 'rtl' : 'ltr'
	})
	// A file dropped where no page takes it would replace the app with the file, and with it
	// anything not yet saved, like a link that is only shown once. Pages that accept files
	// handle the drop before it reaches the window.
	function refuseFileDrop(event: DragEvent) {
		if (event.defaultPrevented || !event.dataTransfer?.types.includes('Files')) return
		event.preventDefault()
		event.dataTransfer.dropEffect = 'none'
	}
	/** Without the link's own way of moving the focus, which would put `#main` where the address holds a note's secret. */
	function skipToContent(event: MouseEvent) {
		event.preventDefault()
		main.focus()
	}
</script>
<svelte:window ondragover={refuseFileDrop} ondrop={refuseFileDrop}/>
<svelte:head><title>{$brandName} — encrypted sharing</title><meta name="description" content="Share encrypted notes and files with a link secret that stays in your browser."/><meta name="referrer" content="no-referrer"/><link rel="icon" href="/favicon.svg"/>
	<!-- Kana and CJK headings need the display face's full set, about a hundred chunks that the
	     browser fetches only for the characters on screen. Other languages never load it. -->
	{#if /^(ja|zh)/.test($locale)}<link rel="stylesheet" href={kanaFont}/>{/if}</svelte:head>
<a class="skip-link" href="#main" onclick={skipToContent}>{$t('nav.skip')}</a>
<div class="shell"><Header/><main id="main" tabindex="-1" bind:this={main}>{@render children()}</main><Footer/></div>
<style>.shell { width: min(calc(100% - 2 * var(--space-5)), 70rem); margin-inline: auto; } main { min-height: 60vh; } @media (max-width: 30rem) { .shell { width: min(calc(100% - 2 * var(--space-4)), 70rem); } }</style>
