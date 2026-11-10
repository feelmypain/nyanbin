import { API, type Status } from 'nyanbin/shared'
import { derived, writable } from 'svelte/store'

export type StatusState =
	| { state: 'loading' }
	| { state: 'ready'; value: Status }
	| { state: 'error'; message: string }

export const status = writable<StatusState>({ state: 'loading' })

/** The instance name for the views: the built-in one until status supplies another. */
export const brandName = derived(
	status,
	($status) => ($status.state === 'ready' && $status.value.branding.name.trim()) || 'Nyanbin',
)

export async function init() {
	status.set({ state: 'loading' })
	try {
		status.set({ state: 'ready', value: await API.status() })
	} catch {
		status.set({ state: 'error', message: 'status_unavailable' })
	}
}
