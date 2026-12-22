import { NyanbinError } from 'nyanbin/shared'
import { derived } from 'svelte/store'
import { locale, t } from './i18n'
import { formatRetryAfter } from './utils'

/** The longest delay a timer takes. A longer one would run out at once. */
const MAX_DELAY_MS = 2 ** 31 - 1

/** Why a request failed. It is put into words only where it is shown, so it follows the language. */
export class Failure {
	readonly code?: string
	readonly status?: number
	readonly retryAfter?: number
	/** The waiting time that the server asked for is over. */
	waited = $state(false)

	constructor(cause: unknown) {
		if (!(cause instanceof NyanbinError)) return
		this.code = cause.code
		this.status = cause.status
		this.retryAfter = cause.retryAfter
		if (cause.retryAfter === undefined) return
		setTimeout(() => (this.waited = true), Math.min(cause.retryAfter * 1000, MAX_DELAY_MS))
	}
}

/** When to try again after a rate limit: `$retryHint(failure)`. */
export const retryHint = derived([t, locale], ([$t, $locale]) => ({ waited, retryAfter }: Failure) => {
	if (waited) return $t('common.retry_now')
	if (retryAfter === undefined) return $t('common.retry_later')
	return $t('common.retry_when', { when: formatRetryAfter(retryAfter, $locale) })
})
