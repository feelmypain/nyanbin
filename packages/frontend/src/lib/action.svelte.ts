import { Failure } from './failure.svelte'

type State<Result> =
	| { state: 'idle' }
	| { state: 'working' }
	| { state: 'done'; result: Result }
	| { state: 'failed'; failure: Failure }

/** What a button does, and how far it is. Another click while it works does nothing. */
export class Action<Result> {
	now = $state.raw<State<Result>>({ state: 'idle' })

	constructor(private readonly work: () => Promise<Result>) {}

	run = async () => {
		if (this.now.state === 'working') return
		this.now = { state: 'working' }
		try {
			this.now = { state: 'done', result: await this.work() }
		} catch (cause) {
			this.now = { state: 'failed', failure: new Failure(cause) }
		}
	}
}
