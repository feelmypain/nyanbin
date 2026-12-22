<script lang="ts">
	import { API, UnconfirmedNoteError, escapeTerminalLine, sealNote, sealedBytes, sealedFileBytes, sealedTextBytes, type PrivatePayload, type SealStage, type SealedNote, type Status } from 'nyanbin/shared'
	import { onDestroy, tick } from 'svelte'
	import { afterNavigate } from '$app/navigation'
	import { Action } from '$lib/action.svelte'
	import { clearDraft, draft } from '$lib/draft.svelte'
	import { Failure, retryHint } from '$lib/failure.svelte'
	import { FileProblem, addFiles, isReadable, mimeType, readFile } from '$lib/files'
	import { locale, t } from '$lib/i18n'
	import { leaving, type Loss } from '$lib/leaving.svelte'
	import type { MessageKey } from '$lib/messages'
	import { loadStatus, status } from '$lib/status'
	import { accent } from '$lib/theme'
	import Button from '$lib/ui/Button.svelte'
	import CopyButton from '$lib/ui/CopyButton.svelte'
	import FileUpload from '$lib/ui/FileUpload.svelte'
	import Loader from '$lib/ui/Loader.svelte'
	import MarkdownView from '$lib/ui/MarkdownView.svelte'
	import NoteResult from '$lib/ui/NoteResult.svelte'
	import PastedFilesPreview from '$lib/ui/PastedFilesPreview.svelte'
	import SourceView from '$lib/ui/SourceView.svelte'
	import StatusNotice from '$lib/ui/StatusNotice.svelte'
	import Switch from '$lib/ui/Switch.svelte'
	import TextArea from '$lib/ui/TextArea.svelte'
	import TextInput from '$lib/ui/TextInput.svelte'
	import { focus, formatBytes, formatDuration, insecure } from '$lib/utils'

	/** Why the last attempt failed: something to correct in the draft, or a request that failed. */
	type Problem = { key: MessageKey } | FileProblem | Failure
	type Composer =
		| { state: 'editing'; problem?: Problem }
		| { state: 'sealing'; stage: SealStage }
		/** The upload got no answer, so the note may be stored or not. The draft is kept until that is clear. */
		| { state: 'unconfirmed'; note: SealedNote; failure: Failure }
		| { state: 'sealed'; note: SealedNote }
		/** The note has ended while its link was on screen, because it was revoked here or for another reason. */
		| { state: 'gone'; revoked: boolean }
	let composer = $state.raw<Composer>({ state: 'editing' })
	let preview = $state(false)

	// Until the instance has said what it allows.
	const UNKNOWN: Pick<Status, 'limits' | 'defaults' | 'capabilities'> = {
		limits: { maxEnvelopeBytes: Infinity, maxExpiresIn: 86_400, maxReads: 1 },
		defaults: { expiresIn: 86_400, maxReads: 1 },
		capabilities: { files: false, passwords: false, formats: ['plain'] },
	}
	let ready = $derived($status.state === 'ready')
	let { limits, defaults, capabilities } = $derived($status.state === 'ready' ? $status.value : UNKNOWN)

	// What the note will be: the draft, as far as the instance allows it, and the instance's defaults for the rest.
	let format = $derived(capabilities.formats.find((option) => option === draft.format) ?? capabilities.formats[0] ?? 'plain')
	let files = $derived(capabilities.files ? draft.files : [])
	let protect = $derived(capabilities.passwords && draft.protect)
	let expiresIn = $derived(draft.expiresIn && draft.expiresIn <= limits.maxExpiresIn ? draft.expiresIn : defaults.expiresIn)
	let limited = $derived(draft.limited ?? defaults.maxReads !== undefined)
	let maxReads = $derived(draft.maxReads === undefined ? (defaults.maxReads ?? 1) : draft.maxReads)
	let expiryChoices = $derived(
		[...new Set([60, 300, 1_800, 3_600, 21_600, 86_400, 604_800, limits.maxExpiresIn, expiresIn])]
			.filter((seconds) => seconds <= limits.maxExpiresIn)
			.sort((a, b) => a - b)
	)

	let textBytes = $derived(sealedTextBytes(draft.text))
	let fileBytes = $derived(files.map((file) => sealedFileBytes({ name: file.name, type: mimeType(file), size: file.size })))
	let envelopeBytes = $derived(sealedBytes(format, textBytes, fileBytes))
	let overage = $derived(envelopeBytes - limits.maxEnvelopeBytes)
	let largestPart = $derived.by(() => {
		const largest = fileBytes.indexOf(Math.max(...fileBytes))
		return fileBytes[largest] >= textBytes ? files[largest].name : $t('create.note_content')
	})

	let editing = $derived(composer.state === 'editing' && !insecure)
	let empty = $derived(draft.text === '' && files.length === 0)
	let passwordMissing = $derived(protect && draft.password === '')
	let problem = $derived(composer.state === 'editing' ? composer.problem : undefined)

	/** What would be lost by leaving. */
	const LOSSES: Record<Composer['state'], Loss | null> = { editing: null, sealing: 'sealing', unconfirmed: 'link', sealed: 'link', gone: null }
	$effect(() => leaving.guard(LOSSES[composer.state]))
	onDestroy(() => leaving.guard(null))
	// Only once the link is on screen. A visitor who left before that finds the draft again.
	$effect(() => {
		if (composer.state === 'sealed') clearDraft()
	})
	// The logo leads to a new note, from this page as well.
	afterNavigate(() => {
		if (composer.state !== 'sealing') composer = { state: 'editing' }
	})

	const forgetProblem = () => {
		if (problem) composer = { state: 'editing' }
	}
	const detach = (file: File) => (draft.files = draft.files.filter((other) => other !== file))

	/** Takes files in at once. Those that turn out to be unreadable, such as folders, are taken out again and named. */
	async function attach(incoming: Iterable<File>) {
		const given = [...incoming]
		forgetProblem()
		const before = draft.files.length
		draft.files = addFiles(draft.files, given)
		const taken = draft.files.slice(before)
		const refused: File[] = []
		for (const [index, file] of given.entries()) {
			if (await isReadable(file)) continue
			detach(taken[index])
			refused.push(file)
		}
		if (refused.length > 0 && composer.state === 'editing') composer = { state: 'editing', problem: new FileProblem(refused, 'create.errors.file_refused') }
	}

	function paste(event: ClipboardEvent) {
		const data = event.clipboardData
		if (!editing || !capabilities.files || !data?.files.length) return
		// Office programs add a picture of the copied text. The text is what was meant.
		if (data.types.includes('text/plain') && data.types.includes('text/html')) return
		event.preventDefault()
		attach(data.files)
	}

	// A file dropped anywhere on the page becomes an attachment. What is not taken here, the layout refuses.
	function drag(event: DragEvent) {
		if (!editing || !capabilities.files || !event.dataTransfer?.types.includes('Files')) return
		event.preventDefault()
		if (event.type === 'drop') attach(event.dataTransfer.files)
		else event.dataTransfer.dropEffect = 'copy'
	}

	async function createAnother() {
		composer = { state: 'editing' }
		preview = false
		await tick()
		document.getElementById('note-text')?.focus()
	}

	const readsAllowed = (reads: number | null) => reads !== null && Number.isInteger(reads) && reads >= 1 && reads <= limits.maxReads

	async function submit(event: SubmitEvent) {
		event.preventDefault()
		if (limited && !readsAllowed(maxReads)) {
			composer = { state: 'editing', problem: { key: 'create.errors.reads' } }
			return
		}
		const request = { expiresIn, maxReads: limited ? (maxReads ?? 0) : 0, ...(protect ? { password: draft.password } : {}) }
		composer = { state: 'sealing', stage: 'reserving' }
		try {
			const payload: PrivatePayload = { kind: 'text', format, text: draft.text, files: await Promise.all(files.map(readFile)) }
			const note = await sealNote(payload, { ...request, onStage: (stage) => (composer = { state: 'sealing', stage }) }, API)
			composer = { state: 'sealed', note }
		} catch (cause) {
			if (cause instanceof UnconfirmedNoteError) composer = { state: 'unconfirmed', note: cause.note, failure: new Failure(cause) }
			else composer = { state: 'editing', problem: cause instanceof FileProblem ? cause : await diagnose(new Failure(cause), request) }
		}
	}

	/** Asks what became of a note whose upload got no answer. */
	const check = new Action(async () => {
		if (composer.state !== 'unconfirmed') return
		const unconfirmed = composer
		const { note } = unconfirmed
		let next: Composer
		try {
			await API.info(note.id)
			next = { state: 'sealed', note }
		} catch (cause) {
			const failure = new Failure(cause)
			next = failure.code === 'note_not_found' ? { state: 'editing', problem: failure } : { state: 'unconfirmed', note, failure }
		}
		if (composer === unconfirmed) composer = next
	})

	/** An instance that was restarted can allow less than this page knows. Then the visitor has to choose again. */
	async function diagnose(failure: Failure, request: { expiresIn: number; maxReads: number }): Promise<Problem> {
		if (failure.code !== 'invalid_lifecycle' && failure.status !== 413) return failure
		await loadStatus()
		if (request.expiresIn > limits.maxExpiresIn) return { key: 'create.errors.expiry' }
		if (request.maxReads > limits.maxReads) return { key: 'create.errors.reads' }
		return failure
	}

	const EXPLANATIONS: Record<string, MessageKey> = {
		NETWORK_ERROR: 'create.errors.network',
		reservation_not_found: 'create.errors.too_slow',
		writes_disabled: 'create.errors.writes_disabled',
		413: 'create.errors.too_large',
		429: 'create.errors.rate_limited',
		502: 'create.errors.unavailable',
		503: 'create.errors.unavailable',
		504: 'create.errors.unavailable',
		507: 'create.errors.storage_pressure',
	}
	function explain(problem: Problem): string {
		if (problem instanceof Failure) {
			const { code = '', status = 0 } = problem
			return $t(EXPLANATIONS[code] ?? EXPLANATIONS[status] ?? 'create.errors.failed', { retry: $retryHint(problem) })
		}
		return $t(problem.key, problem instanceof FileProblem ? { name: problem.files.map(({ name }) => escapeTerminalLine(name)).join(', ') } : {})
	}
</script>
<svelte:document onpaste={paste} ondragover={drag} ondrop={drag}/>
{#if composer.state === 'sealed'}
	<NoteResult note={composer.note} ongone={(revoked) => (composer = { state: 'gone', revoked })} oncreateanother={createAnother}/>
{:else if composer.state === 'unconfirmed'}
	<section class="panel outcome" data-testid="create-unconfirmed">
		{#key composer.failure}
			<p class="notice error" role="alert" {@attach focus}>{composer.failure.status === 429 ? $t('common.rate_limited', { retry: $retryHint(composer.failure) }) : $t('create.unconfirmed')}</p>
		{/key}
		<label><span>{$t('result.share_link')}</span><textarea data-testid="share-link" dir="ltr" readonly rows="3" value={composer.note.url}></textarea></label>
		<div class="actions">
			<Button variant="primary" type="button" disabled={check.now.state === 'working'} onclick={check.run}>{check.now.state === 'working' ? $t('common.working') : $t('create.check')}</Button>
			<CopyButton data-testid="copy-link" text={composer.note.url} label={$t('result.copy')} failure={$t('result.copy_failed')}/>
			<Button type="button" onclick={() => leaving.ask(createAnother)}>{$t('create.back')}</Button>
		</div>
	</section>
{:else if composer.state === 'gone'}
	<section class="panel outcome" data-testid="create-result">
		<div class="notice" class:success={composer.revoked} role="status">
			<h2 {@attach focus}>{composer.revoked ? $t('result.revoked_title') : $t('show.missing_title')}</h2>
			<p>{composer.revoked ? $t('result.revoked_body') : $t('show.missing_body')}</p>
		</div>
		<Button type="button" onclick={createAnother}>{$t('result.create_another')}</Button>
	</section>
{:else}
	<section class="intro">
		<div><span class="eyebrow">{$t('create.eyebrow')}</span><h1>{$t('create.title', { color: $t(`create.box_color.${$accent}`) })}</h1><p>{$t('create.intro')}</p></div>
		<div class="cat-art" aria-hidden="true"><span class="tail"></span><span class="cat-head">⌁<b>•ᴗ•</b>⌁</span></div>
	</section>
	<div class="notices">
		{#if insecure}<p class="notice error" role="alert">{$t('common.insecure')}</p>{/if}
		<StatusNotice>{$t('create.draft_kept')}</StatusNotice>
	</div>
	<form class="panel composer" data-testid="create-form" onsubmit={submit} oninput={forgetProblem}>
		<fieldset class="editor" disabled={!editing}>
			<div class="format-row">
				<fieldset class="formats">
					<legend>{$t('create.format')}</legend>
					{#each capabilities.formats as option}
						<label><input data-testid={`format-${option}`} type="radio" name="format" value={option} checked={option === format} onchange={() => (draft.format = option)}/> {$t(`formats.${option}`)}</label>
					{/each}
				</fieldset>
				<button class="preview-toggle" type="button" onclick={() => (preview = !preview)}>{preview ? $t('create.edit') : $t('common.preview')}</button>
			</div>
			{#if preview}
				<div class="preview" role="region" data-testid="content-preview" aria-label={$t('common.preview')}>
					{#if !draft.text}<p class="empty-preview">{$t('create.preview_empty')}</p>
					{:else if format === 'markdown'}<MarkdownView text={draft.text}/>
					{:else if format === 'source'}<SourceView text={draft.text}/>
					{:else}<pre dir="auto">{draft.text}</pre>{/if}
				</div>
			{:else}
				<TextArea id="note-text" data-testid="text-field" dir="auto" label={$t('create.text_label')} help={$t('create.text_help')} bind:value={draft.text} placeholder={$t('create.placeholder')}/>
			{/if}
			{#if capabilities.files}
				<div class="attach">
					<FileUpload disabled={!editing} onadd={attach}/>
					<PastedFilesPreview {files} onremove={(file) => { detach(file); forgetProblem() }}/>
				</div>
			{/if}
			<p class="local-note">🔒 <strong>{$t('create.local_title')}</strong> {$t('create.local_body')}</p>
		</fieldset>
		<fieldset class="options" disabled={!editing || !ready}>
			<div>
				<label class="field-label" for="field-expiry">{$t('create.expiry')}</label>
				<select id="field-expiry" data-testid="field-expiry" aria-describedby="field-expiry-help" bind:value={() => expiresIn, (seconds) => (draft.expiresIn = seconds)}>
					{#each expiryChoices as seconds (seconds)}<option value={seconds}>{formatDuration(seconds, $locale)}</option>{/each}
				</select>
				<p class="help" id="field-expiry-help">{$t('create.expiry_help')}</p>
			</div>
			<Switch id="read-cap" data-testid="read-cap-toggle" label={$t('create.read_cap')} help={$t('create.read_cap_help')} bind:value={() => limited, (on) => (draft.limited = on)}/>
			{#if limited}<TextInput id="field-reads" data-testid="field-reads" type="number" min="1" max={limits.maxReads} label={$t('create.max_reads')} bind:value={() => maxReads, (reads) => (draft.maxReads = reads)}/>{/if}
			{#if capabilities.passwords}<Switch id="password-toggle" data-testid="password-toggle" label={$t('create.password_toggle')} help={$t('create.password_help')} bind:value={draft.protect}/>{/if}
			{#if protect}<TextInput id="password" data-testid="password" type="password" autocomplete="new-password" label={$t('common.password')} bind:value={draft.password}/>{/if}
			<details><summary>{$t('create.how_title')}</summary><p>{$t('create.how_body')}</p></details>
			<div class="summary">
				<span>{$t('show.attachments', { count: files.length })}</span>
				<span>{$t('create.envelope_size', { bytes: formatBytes(envelopeBytes, $locale) })}</span>
				{#if ready}<span>{$t('create.limit', { bytes: formatBytes(limits.maxEnvelopeBytes, $locale) })}</span>{/if}
				{#if overage > 0}<strong role="alert">{$t('create.over_limit', { overage: formatBytes(overage, $locale), name: largestPart })}</strong>{/if}
			</div>
			<div class="create">
				<Button variant="primary" data-testid="create-button" type="submit" disabled={empty || passwordMissing || overage > 0}>
					{#if composer.state === 'sealing'}<Loader/> {$t(`create.phase.${composer.stage}`)}{:else}{$t('create.submit')}{/if}
				</Button>
				{#if empty}<p class="help">{$t('create.add_something')}</p>{:else if passwordMissing}<p class="help">{$t('create.password_required')}</p>{/if}
			</div>
		</fieldset>
		<div class="live" aria-live="polite" aria-atomic="true">{#if composer.state === 'sealing'}{$t(`create.phase.${composer.stage}`)}{/if}</div>
		{#if problem}<p class="notice error form-error" role="alert" {@attach focus}>{explain(problem)}</p>{/if}
	</form>
{/if}
<style>
	.intro { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: end; gap: var(--space-5); margin-bottom: var(--space-5); } .intro h1 { max-width: 18ch; margin-top: var(--space-3); font-size: var(--text-2xl); background: linear-gradient(92deg, var(--accent-700) 20%, var(--accent-500)); -webkit-background-clip: text; background-clip: text; color: transparent; } .intro p { max-width: 60ch; margin-top: var(--space-2); color: var(--ink-soft); font-size: var(--text-lg); } .cat-art { position: relative; width: 9rem; height: 4.5rem; color: var(--accent-600); } .cat-head { position: absolute; inset-block-end: 0; inset-inline-end: 0; padding: var(--space-3); border: 2px solid var(--accent-600); border-radius: 45% 45% 35% 35%; background: var(--surface-accent); font: var(--text-sm)/1 var(--font-mono); animation: bob 8s ease-in-out infinite; } .cat-head::before, .cat-head::after { content: ''; position: absolute; inset-block-start: -.58rem; width: 0; height: 0; border-inline: .42rem solid transparent; border-block-end: .68rem solid var(--accent-600); } .cat-head::before { inset-inline-start: .7rem; transform: rotate(-14deg); } .cat-head::after { inset-inline-end: .7rem; transform: rotate(14deg); } .cat-head b { margin-inline: var(--space-1); } .tail { position: absolute; width: 5rem; height: 3rem; inset-block-end: .25rem; inset-inline-start: .5rem; border-block-end: .4rem solid var(--accent-600); border-inline-start: .4rem solid var(--accent-600); border-radius: 0 0 0 100%; transform-origin: 100% 100%; animation: tail 6.5s ease-in-out infinite; } @keyframes bob { 50% { transform: translateY(-.2rem); } } @keyframes tail { 50% { transform: rotate(3deg); } }
	.notices > :global(*) { margin-bottom: var(--space-4); } .outcome { display: grid; gap: var(--space-4); padding: var(--space-5); } .outcome > :global(button) { justify-self: start; } .outcome textarea { margin-top: var(--space-2); overflow-wrap: anywhere; font-family: var(--font-mono); } .actions { display: flex; flex-wrap: wrap; gap: var(--space-2); } .composer { display: grid; grid-template-columns: minmax(0, 2fr) 18rem; } .editor { padding: var(--space-5); } .attach { margin-top: var(--space-5); } .options { display: flex; flex-direction: column; gap: var(--space-4); padding: var(--space-5); border-inline-start: 1px solid var(--border); background: var(--surface-accent); border-radius: 0 var(--radius-lg) var(--radius-lg) 0; } .format-row { display: flex; align-items: end; justify-content: space-between; gap: var(--space-3); margin-bottom: var(--space-3); } .formats { display: flex; flex-wrap: wrap; gap: var(--space-2); } .formats legend { width: 100%; margin-bottom: var(--space-1); } .formats label { display: inline-flex; align-items: center; gap: var(--space-2); min-height: 2.25rem; padding: var(--space-1) var(--space-3); border: 1px solid var(--border-strong); border-radius: 99rem; background: var(--surface); cursor: pointer; font-weight: 700; transition: border-color var(--duration-ui) var(--ease-out), background var(--duration-ui) var(--ease-out); } .formats label:hover { border-color: var(--accent-600); } .formats label:has(input:checked) { border-color: var(--accent-600); background: var(--surface-strong); } .formats input { width: 1.05rem; min-height: 1.05rem; margin: 0; accent-color: var(--accent-600); } .preview-toggle { flex-shrink: 0; min-width: 6rem; } .preview { min-height: 18rem; margin-bottom: var(--space-4); padding: var(--space-4); border: 1px solid var(--border-strong); border-radius: var(--radius-sm); overflow: auto; } .preview pre { white-space: pre-wrap; overflow-wrap: anywhere; } .empty-preview { color: var(--ink-muted); } .local-note { margin-block: var(--space-4) 0; color: var(--ink-soft); } details { padding: var(--space-2) var(--space-4); border: 1px solid var(--border-strong); border-radius: var(--radius-md); background: var(--surface); transition: border-color var(--duration-ui) var(--ease-out); } details:hover, details[open] { border-color: var(--accent-600); } details summary { min-height: 2.75rem; cursor: pointer; font-weight: 700; } details p { margin-block: var(--space-3) var(--space-2); padding-top: var(--space-3); border-top: 1px dashed var(--border); color: var(--ink-muted); font-size: var(--text-sm); line-height: 1.6; } .summary { display: grid; gap: var(--space-1); padding-block: var(--space-3); border-block: 1px solid var(--border); color: var(--ink-muted); font-size: var(--text-sm); } .create { width: 100%; } .live, .form-error { grid-column: 1 / -1; } .live { min-height: 1px; } .form-error { margin: var(--space-4); }
	.create > :global(button) { width: 100%; } .create .help { margin-top: var(--space-3); text-align: center; }
	:global([dir='rtl']) .options { border-radius: var(--radius-lg) 0 0 var(--radius-lg); }
	:global([dir='rtl']) .tail { border-radius: 0 0 100% 0; transform-origin: 0 100%; animation-name: tail-rtl; }
	@keyframes tail-rtl { 50% { transform: rotate(-3deg); } }
	@media (max-width: 64rem) { .composer { grid-template-columns: 1fr; } .options { display: grid; grid-template-columns: 1fr 1fr; border-inline-start: 0; border-block-start: 1px solid var(--border); border-radius: 0 0 var(--radius-lg) var(--radius-lg); } :global([dir='rtl']) .options { border-radius: 0 0 var(--radius-lg) var(--radius-lg); } .options .create, .options details, .options .summary { grid-column: 1 / -1; } }
	@media (max-width: 48rem) { .cat-art { width: 5rem; transform: scale(.8); transform-origin: bottom right; } :global([dir='rtl']) .cat-art { transform-origin: bottom left; } .editor, .options { padding: var(--space-4); } .preview { min-height: 13.75rem; } }
	@media (max-width: 36rem) { .intro { grid-template-columns: 1fr; } .cat-art { display: none; } .format-row { align-items: stretch; flex-direction: column; } .formats { gap: var(--space-2); } .formats label { width: 100%; min-height: 2.75rem; } .preview-toggle { width: 100%; } .options { grid-template-columns: 1fr; } }
</style>
