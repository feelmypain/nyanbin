import { writable } from 'svelte/store'

/**
 * Set while a page holds an unsaved bearer link. The header then asks before any navigation,
 * and invokes the callback to leave that page once the visitor confirms.
 */
export const leaveGuard = writable<(() => void) | null>(null)
