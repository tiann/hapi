import { expect, test, type Page } from '@playwright/test'

const text = 'x'.repeat(4001)
const uploadUrl = '**/api/sessions/current/upload'

async function paste(page: Page, value: string) {
    await page.evaluate((clipboardText) => navigator.clipboard.writeText(clipboardText), value)
    await page.keyboard.press('ControlOrMeta+v')
}

for (const richMentions of ['0', '1']) {
    test.describe(`long paste (richMentions=${richMentions})`, () => {
        const fixture = `/e2e-fixtures/mention-groups-fixture.html?richMentions=${richMentions}`
        const input = (page: Page) => page.getByRole('textbox')
        const read = (page: Page) => input(page).evaluate((el) => el instanceof HTMLTextAreaElement ? el.value : el.textContent)
        const offer = (page: Page) => page.getByRole('button', { name: 'Attach as .txt instead' })

        test.use({ permissions: ['clipboard-read', 'clipboard-write'], serviceWorkers: 'block' })
        for (const outcome of ['success', 'rejected', 'edited', 'removed', 'storage-abort']) {
            test(`keeps the draft until the upload settles (${outcome})`, async ({ page }) => {
                if (outcome === 'storage-abort') await page.addInitScript(() => {
                    const put = IDBObjectStore.prototype.put
                    IDBObjectStore.prototype.put = function (...args: Parameters<typeof put>) {
                        const request = put.apply(this, args)
                        const transaction = this.transaction
                        if (transaction.db.name === 'hapi-composer-drafts' && this.name === 'attachments') {
                            transaction.addEventListener('abort', () => sessionStorage.setItem('draft-write-aborted', '1'))
                            request.addEventListener('success', () => transaction.abort())
                        }
                        return request
                    }
                })
                let finishUpload!: () => void
                const pendingUpload = new Promise<void>((resolve) => { finishUpload = resolve })
                await page.route(uploadUrl, async (route) => {
                    await pendingUpload
                    await route.fulfill({ json: outcome === 'rejected'
                        ? { success: false, code: 'upload_too_large' }
                        : { success: true, path: '/tmp/pasted-text.txt' } })
                })
                await page.route('**/api/sessions/current/upload/delete', (route) => route.fulfill({ json: { success: true } }))

                await page.goto(fixture)
                await input(page).click()
                const original = `Earlier: ${text} Later: `
                await paste(page, original)
                await expect.poll(() => read(page)).toBe(original)
                await paste(page, text)
                await expect.poll(() => read(page)).toBe(original + text)

                const attachment = page.getByText('pasted-text.txt', { exact: true })
                try {
                    const [upload] = await Promise.all([page.waitForRequest(uploadUrl), offer(page).click()])
                    const { filename, mimeType, content } = upload.postDataJSON()
                    expect({ filename, mimeType }).toEqual({ filename: 'pasted-text.txt', mimeType: 'text/plain' })
                    expect(Buffer.from(content, 'base64').toString('utf8')).toBe(text)
                    await expect(attachment).toBeVisible()
                    await expect.poll(() => read(page)).toBe(original + text)
                    if (outcome === 'edited') {
                        await input(page).press('ControlOrMeta+End')
                        await input(page).pressSequentially(' edited')
                        await expect.poll(() => read(page)).toBe(original + text + ' edited')
                    }
                    if (outcome === 'removed') {
                        await page.getByRole('button', { name: 'Remove attachment' }).click()
                        await expect(attachment).toHaveCount(0)
                        await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeEnabled()
                    }
                } finally {
                    finishUpload()
                }

                if (outcome === 'success') {
                    await expect.poll(() => read(page)).toBe(original)
                    await expect(attachment).toBeVisible()
                    await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeEnabled()
                } else {
                    await expect(attachment).toHaveCount(0)
                    await expect.poll(() => read(page)).toBe(original + text + (outcome === 'edited' ? ' edited' : ''))
                    if (outcome === 'storage-abort') {
                        await expect.poll(() => page.evaluate(() => sessionStorage.getItem('draft-write-aborted'))).toBe('1')
                        await page.reload()
                        await expect.poll(() => read(page)).toBe(original + text)
                    }
                }
            })
        }

        test('keeps a long paste inline in an inactive session', async ({ page }) => {
            await page.goto(`${fixture}&inactive`)
            await input(page).click()
            await paste(page, text)
            await expect.poll(() => read(page)).toBe(text)
            await expect(offer(page)).toBeHidden()
        })
    })
}
