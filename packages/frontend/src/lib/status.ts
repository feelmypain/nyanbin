import { API, type Status } from 'nyanbin/shared'
import { derived, get, writable } from 'svelte/store'

export type StatusState = { state: 'loading' } | { state: 'ready'; value: Status } | { state: 'error' }

/** What the instance says about itself: its limits, its features, and its name. */
export const status = writable<StatusState>({ state: 'loading' })

/** The instance name for the views: the built-in one until status supplies another. */
export const brandName = derived(
	status,
	($status) => ($status.state === 'ready' && $status.value.branding.name.trim()) || 'Nyanbin'
)

/** Asks the instance. What it said before stays in use until it has answered again. */
export async function loadStatus(): Promise<void> {
	const known = get(status).state === 'ready'
	if (!known) status.set({ state: 'loading' })
	try {
		status.set({ state: 'ready', value: await API.status() })
	} catch {
		if (!known) status.set({ state: 'error' })
	}
}
