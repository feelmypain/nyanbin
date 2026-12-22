import type { PrivatePayload } from 'nyanbin/shared'

/** What has been entered. An option left out follows the instance's default. */
type Draft = {
	text: string
	files: File[]
	format?: PrivatePayload['format']
	expiresIn?: number
	limited?: boolean
	/** `null` while the field is empty. */
	maxReads?: number | null
	protect: boolean
	password: string
}

const blank = (): Draft => ({
	text: '',
	files: [],
	format: undefined,
	expiresIn: undefined,
	limited: undefined,
	maxReads: undefined,
	protect: false,
	password: '',
})

/** The note being written. It outlives the composer, so a look at another page does not lose it. */
export const draft = $state(blank())
export const clearDraft = () => Object.assign(draft, blank())
