import { expect, test } from '@playwright/test'

const path = String.raw`D:\Projects\demo\.front`
const option = String.raw`--path=D:\_work\.front`
const localized = String.raw`路径：D:\_work\_cache\.front`
const labeled = String.raw`Path:D:\_work\.front`
const plain = String.raw`D:\_work\.env.local`
const fragmentLike = String.raw`D:\_work\.env#backup.md`
const quotedWithSpaces = String.raw`Open 「D:_work.env files\README.md」`
const restoredEnv = String.raw`D:\_work\.env`
const unquotedWithSpaces = String.raw`Open D:\_work\.env files\README.md`
const ordinaryPath = 'D:/_work/README.md'
const relativePath = 'docs/README.md'
const precedingPath = 'D:/_work/OPTIONS.md'
const uncNeighbor = 'D:/_work/SETTINGS.md'
const uncDisplay = String.raw`\server\share.cache\notes.md`

for (const viewport of [{ width: 1280, height: 720 }, { width: 390, height: 844 }]) {
    test(`renders a literal Windows path in the user bubble at ${viewport.width}px`, async ({ page }) => {
        const pageErrors: string[] = []
        page.on('pageerror', (error) => pageErrors.push(error.message))
        await page.setViewportSize(viewport)
        await page.goto('/e2e-fixtures/user-message-windows-path-fixture.html')

        const bubble = page.getByTestId('user-message')
        await expect(bubble).toBeVisible()
        const screenshotDirectory = process.env.HAPI_WINDOWS_PATH_SCREENSHOTS
        if (screenshotDirectory) {
            // The fixture contains several independent messages. Capture all
            // of them without changing the viewport used for assertions.
            await page.setViewportSize({ ...viewport, height: 1560 })
            await page.locator('main').screenshot({ path: `${screenshotDirectory}/user-bubble-${viewport.width}.png` })
            await page.setViewportSize(viewport)
        }

        await expect(bubble).toHaveText(`Please check ${path}\n${option}\n${localized}\n${labeled}\n${plain}\n${fragmentLike}\n${quotedWithSpaces}\nOpen ${restoredEnv}: settings\n${unquotedWithSpaces}\nsrc=D:\\_work\\.front;dest=${ordinaryPath}\n${precedingPath}(D:\\_work\\.front)\n${uncNeighbor};${uncDisplay}\nSee [D:/_work/LINES.md:12:3.]\nD:\\_work\\.front(${relativePath})\nExplicit guide\nUse * as a literal asterisk.`, { useInnerText: true })
        await expect(bubble.locator('br')).toHaveCount(15)
        const selection = await bubble.evaluate((element) => {
            const range = document.createRange()
            range.selectNodeContents(element)
            const selection = window.getSelection()!
            selection.removeAllRanges()
            selection.addRange(range)
            return selection.toString()
        })
        expect(selection).toContain(path)
        expect(selection).toContain(option)
        expect(selection).toContain(localized)
        expect(selection).toContain(unquotedWithSpaces)
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
        const mathBubble = page.getByTestId('user-message-with-math')
        await expect(mathBubble).toContainText(String.raw`D:\_work\.front,`)
        await expect(mathBubble.locator('.katex')).toHaveCount(1)
        await expect(mathBubble).toContainText(String.raw`E:\repo\.after`)
        await expect(mathBubble).not.toContainText(/[\uE000-\uF8FF]/u)
        const displayMath = page.getByTestId('user-message-with-display-math')
        await expect(displayMath).toContainText(String.raw`See 《D:\_work\.front》.`)
        await expect(displayMath.locator('.katex-display')).toHaveCount(1)
        await expect(displayMath).not.toContainText(/[\uE000-\uF8FF]/u)
        await expect(page.getByTestId('user-message-adjacent-paths')).toHaveText([
            String.raw`(D:\repo\.front),(E:\repo\.cache)`,
            String.raw`(D:\repo\.front,E:\repo\.cache).`,
            String.raw`Compare "D:\repo\.front and E:\repo\.cache".`,
            String.raw`请检查，D:\repo\.front`,
            String.raw`config,D:\repo\.front`,
            String.raw`Open <D:\repo\.front>`,
            String.raw`PATH=%PATH%;D:\repo\.tools`,
            String.raw`D:\repo\.front|E:\repo\.cache`,
            String.raw`D:\repo\.front(/sessions/abc-def)`,
            'D:\\repo\\`cache\\.front',
            String.raw`See (D:\repo\)draft\.front)`,
            String.raw`See (D:\repo\draft)backup+old\.front)`,
            String.raw`Open ‘D:\repo\O’Brien\.front’`,
            String.raw`D:\_work\.front：D:/_work/AFTER-COLON.md`,
            String.raw`Use the config (D:\repo\.front, or pick "Default").`,
        ].join('\n'), { useInnerText: true })
        await expect(page.getByRole('link', { name: '/sessions/abc-def', exact: true })).toHaveAttribute('href', '/sessions/abc-def')
        await expect(page.getByRole('link', { name: 'D:/_work/AFTER-COLON.md', exact: true })).toBeVisible()
        const target = viewport.width === 390 ? relativePath : ordinaryPath
        const link = bubble.getByRole('link', { name: target, exact: true })
        await expect(bubble.getByRole('link', { name: ordinaryPath, exact: true })).toBeVisible()
        await expect(bubble.getByRole('link', { name: relativePath, exact: true })).toBeVisible()
        await expect(bubble.getByRole('link')).toHaveCount(6)
        await expect(bubble.getByRole('link', { name: precedingPath, exact: true })).toBeVisible()
        await expect(bubble.getByRole('link', { name: uncNeighbor, exact: true })).toBeVisible()
        await expect(bubble.getByRole('link', { name: 'D:/_work/LINES.md:12:3', exact: true })).toBeVisible()
        await expect(bubble.getByRole('link', { name: 'Explicit guide' })).toBeVisible()
        await expect(bubble.getByRole('link', { name: restoredEnv, exact: true })).toHaveCount(0)
        await link.click()
        await expect(page.getByTestId('file-target')).toHaveText(target)
        expect(pageErrors).toEqual([])
    })
}
