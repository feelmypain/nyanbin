import { encodeBase64Url, freeFilename, portableFilename, validateMimeType, type PrivateFile } from 'nyanbin/shared'

/** Attachments that cannot be read. `key` is the message about them: not taken in at all, or no longer readable. */
export class FileProblem extends Error {
	constructor(
		readonly files: readonly File[],
		readonly key: 'create.errors.file_refused' | 'create.errors.file_unreadable'
	) {
		super(key)
	}
}

/**
 * Adds files, each under a name that the envelope takes: `.env` becomes `_env`. A taken name gets
 * a number: every pasted screenshot is called `image.png`.
 */
export function addFiles(existing: readonly File[], incoming: Iterable<File>): File[] {
	const files = [...existing]
	for (const file of incoming) {
		const name = freeFilename(portableFilename(file.name), new Set(files.map(({ name }) => name)))
		files.push(name === file.name ? file : new File([file], name, { type: file.type, lastModified: file.lastModified }))
	}
	return files
}

/** Whether there is anything to read. A folder can be dropped like a file, but only trying shows what it is. */
export async function isReadable(file: File): Promise<boolean> {
	try {
		const reader = file.stream().getReader()
		// The first piece is enough, however large the file is.
		await reader.read()
		await reader.cancel()
		return true
	} catch {
		return false
	}
}

/** The file's type as the protocol takes it: without parameters, and never empty. */
export function mimeType(file: File): string {
	const [type] = file.type.split(';')
	try {
		validateMimeType(type)
		return type
	} catch {
		return 'application/octet-stream'
	}
}

/** Reads an attachment. It can have been changed, moved or deleted since it was picked. */
export async function readFile(file: File): Promise<PrivateFile> {
	try {
		const bytes = new Uint8Array(await file.arrayBuffer())
		return { name: file.name, type: mimeType(file), size: bytes.length, data: encodeBase64Url(bytes) }
	} catch {
		throw new FileProblem([file], 'create.errors.file_unreadable')
	}
}
