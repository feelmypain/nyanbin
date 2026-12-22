import { expect, test } from '@playwright/test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { tmpdir } from 'node:os'
import { Files } from '../../files'
import { CLI, CLIAt, createNoteSuccessfully, getLinkFromCLI, reveal } from '../../utils'

const files = [Files.Image, Files.PDF]
const expectSame = async (copy: string, original: string) =>
  expect((await readFile(copy)).equals(await readFile(original)), original).toBe(true)

test.describe('browser and CLI file interoperability', () => {
  test('CLI creates, browser downloads', async ({ page }) => {
    const created = await CLI('create', 'file', ...files)
    await reveal(page, getLinkFromCLI(created.stdout))
    for (const [index, file] of files.entries()) {
      const [download] = await Promise.all([page.waitForEvent('download'), page.getByTestId(`download-file-${index}`).click()])
      await expectSame(await download.path(), file)
    }
  })

  test('browser creates, CLI downloads', async ({ page }) => {
    const link = await createNoteSuccessfully(page, { files })
    const output = await mkdtemp(join(tmpdir(), 'nyanbin-cross-'))
    try {
      await CLIAt(output, 'open', link, '--all')
      for (const file of files) await expectSame(join(output, basename(file)), file)
    } finally {
      await rm(output, { recursive: true, force: true })
    }
  })
})
