import { expect, test } from '@playwright/test'
import { mkdtemp, rm } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { tmpdir } from 'node:os'
import { Files, getFileChecksum } from '../../files'
import { CLI, CLIAt, checkDownload, createNoteSuccessfully, getLinkFromCLI, reveal } from '../../utils'

const files = [Files.Image, Files.PDF]

test.describe('browser and CLI file interoperability', () => {
  test('CLI creates, browser downloads', async ({ page }) => {
    const created = await CLI('create', 'file', ...files)
    await reveal(page, getLinkFromCLI(created.stdout))
    for (const [index, file] of files.entries()) await checkDownload(page, index, file)
  })

  test('browser creates, CLI downloads', async ({ page }) => {
    const link = await createNoteSuccessfully(page, { files })
    const output = await mkdtemp(join(tmpdir(), 'nyanbin-cross-'))
    try {
      await CLIAt(output, 'open', link, '--all')
      for (const file of files) {
        expect(await getFileChecksum(join(output, basename(file)))).toBe(await getFileChecksum(file))
      }
    } finally {
      await rm(output, { recursive: true, force: true })
    }
  })
})
