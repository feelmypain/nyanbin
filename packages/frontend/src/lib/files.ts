import { encodeBase64Url, freeFilename, validateMimeType, validatePortableFilename, type PrivateFile } from 'nyanbin/shared'

/** An attachment that cannot be sent. `key` is the message that says why. */
export class FileProblem extends Error {
	constructor(
		readonly file: File,
		readonly key: 'create.errors.file_name' | 'create.errors.file_unreadable'
	) {
		super(key)
	}
}

/** Adds files. A taken name gets a number: every pasted screenshot is called `image.png`. */
export function addFiles(existing: readonly File[], incoming: Iterable<File>): File[] {
	const files = [...existing]
	for (const file of incoming) {
		const name = freeFilename(file.name, new Set(files.map(({ name }) => name)))
		files.push(name === file.name ? file : new File([file], name, { type: file.type, lastModified: file.lastModified }))
	}
	return files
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

/** Reads an attachment. It can have been renamed, changed, or deleted since it was picked, or be a folder. */
export async function readFile(file: File): Promise<PrivateFile> {
	try {
		validatePortableFilename(file.name)
	} catch {
		throw new FileProblem(file, 'create.errors.file_name')
	}
	try {
		const bytes = new Uint8Array(await file.arrayBuffer())
		return { name: file.name, type: mimeType(file), size: bytes.length, data: encodeBase64Url(bytes) }
	} catch {
		throw new FileProblem(file, 'create.errors.file_unreadable')
	}
}
