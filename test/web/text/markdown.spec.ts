import { expect, test } from '@playwright/test'
import { seal } from '../../utils'

test('markdown from a stranger runs nothing and links only to the web or mail', async ({ page }) => {
  const note = await seal({
    format: 'markdown',
    text: [
      '# <img src=x onerror="window.stranger = 1">',
      '<script>window.stranger = 1</script>',
      '[script](javascript:window.stranger=1) [data](data:text/html,hi) [local](/about)',
      '[web](https://example.com/a_(b)) [mail](mailto:cat@example.com)',
      '**bold** `code` ```the password is hunter2```',
    ].join('\n\n'),
  })
  await page.goto(note.url)
  await page.getByTestId('show-note-button').click()
  const shown = page.getByTestId('result').locator('.markdown')
  await expect(shown).toContainText('<script>window.stranger = 1</script>')
  await expect(shown).toContainText('the password is hunter2')
  await expect(shown.locator('strong')).toHaveText('bold')
  await expect(shown.locator('img, script, iframe')).toHaveCount(0)
  expect(await shown.getByRole('link').evaluateAll((links) => links.map((link) => link.getAttribute('href')))).toEqual([
    'https://example.com/a_(b)',
    'mailto:cat@example.com',
  ])
  expect(await page.evaluate(() => 'stranger' in window)).toBe(false)
})
