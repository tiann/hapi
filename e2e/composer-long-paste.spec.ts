import { expect, test } from '@playwright/test'

for (const richMentions of ['0', '1']) {
    test(`offers moving a long paste into a .txt attachment (richMentions=${richMentions})`, async ({ context, page }) => {
        await context.grantPermissions(['clipboard-read', 'clipboard-write'])
        await page.goto(`/e2e-fixtures/mention-groups-fixture.html?richMentions=${richMentions}`)
        const input = page.getByRole('textbox')
        const read = () => input.evaluate((el) => el instanceof HTMLTextAreaElement ? el.value : el.textContent)
        const attach = page.getByRole('button', { name: 'Attach as .txt instead' })
        await input.click()
        await input.pressSequentially('hi ')

        await page.evaluate(() => navigator.clipboard.writeText('short'))
        await page.keyboard.press('ControlOrMeta+v')
        await expect.poll(read).toBe('hi short')
        await expect(attach).toBeHidden()

        await page.evaluate(() => navigator.clipboard.writeText('a'.repeat(4001)))
        await page.keyboard.press('ControlOrMeta+v')
        await expect.poll(read).toBe('hi short' + 'a'.repeat(4001))
        await attach.click()
        await expect(attach).toBeHidden()
        await expect.poll(read).toBe('hi short')
    })
}
