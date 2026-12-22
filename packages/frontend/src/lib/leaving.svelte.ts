/** What is lost by leaving: a link shown only once, one not made yet, a reveal already spent, or the only copy of a note. */
export type Loss = 'link' | 'sealing' | 'opening' | 'copy'

/** `closing`: whether the browser asks as well when the tab is closed or loaded again. */
type State =
	| { state: 'free' }
	| { state: 'guarded'; loss: Loss; closing: () => boolean }
	| { state: 'asking'; loss: Loss; closing: () => boolean; proceed: () => void }

/** Whether the page may be left. The header asks, and shows the dialog while this is `asking`. */
class Leaving {
	now = $state.raw<State>({ state: 'free' })

	/** A page says what leaving it would lose from now on. An open question was about something else, so it goes away. */
	guard(loss: Loss | null, closing = () => true) {
		this.now = loss === null ? { state: 'free' } : { state: 'guarded', loss, closing }
	}

	/** Does `proceed`, after the visitor has agreed to the loss if there is one. */
	ask(proceed: () => void) {
		if (this.now.state === 'free') proceed()
		else this.now = { ...this.now, state: 'asking', proceed }
	}

	stay() {
		if (this.now.state === 'asking') this.now = { state: 'guarded', loss: this.now.loss, closing: this.now.closing }
	}

	leave() {
		if (this.now.state !== 'asking') return
		const { proceed } = this.now
		this.now = { state: 'free' }
		proceed()
	}
}

export const leaving = new Leaving()
