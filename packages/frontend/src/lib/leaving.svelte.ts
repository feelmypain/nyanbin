import { untrack } from 'svelte'

/** What is lost by leaving: a link shown only once, one not made yet, or a reveal already spent. */
export type Loss = 'link' | 'sealing' | 'opening'

type State =
	| { state: 'free' }
	| { state: 'guarded'; loss: Loss }
	| { state: 'asking'; loss: Loss; proceed: () => void }

/** Whether the page may be left. The header asks, and shows the dialog while this is `asking`. */
class Leaving {
	now = $state.raw<State>({ state: 'free' })

	/** A page says what leaving it would lose. A question that no longer applies goes away. */
	guard(loss: Loss | null) {
		untrack(() => {
			if (loss === null) this.now = { state: 'free' }
			else if (this.now.state === 'asking') this.now = { ...this.now, loss }
			else this.now = { state: 'guarded', loss }
		})
	}

	/** Does `proceed`, after the visitor has agreed to the loss if there is one. */
	ask(proceed: () => void) {
		if (this.now.state === 'free') proceed()
		else this.now = { state: 'asking', loss: this.now.loss, proceed }
	}

	stay() {
		if (this.now.state === 'asking') this.now = { state: 'guarded', loss: this.now.loss }
	}

	leave() {
		if (this.now.state !== 'asking') return
		const { proceed } = this.now
		this.now = { state: 'free' }
		proceed()
	}
}

export const leaving = new Leaving()
