import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'

// Synthetic fixtures made for this repository: a one-page PDF and a 96x96 JPEG.
// Neither contains third-party material. Their byte lengths leave one and two
// bytes past a multiple of three, so file round trips cover both base64 tails.
export const Files = {
  PDF: 'test/assets/AES.pdf',
  Image: 'test/assets/image.jpg',
}

export async function getFileChecksum(file: string) {
  const buffer = await readFile(file)
  const hash = createHash('sha3-256').update(buffer).digest('hex')
  return hash
}

