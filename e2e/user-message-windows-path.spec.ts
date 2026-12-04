import { expect, test } from '@playwright/test'

const paths = [
    String.raw`Please check D:\Projects\demo\.front`,
    String.raw`--path=D:\_work\.config`,
    String.raw`路径：D:\项目\.配置`,
    String.raw`D:\_work\.env.local`,
    String.raw`C:\PROGRA~1\.config`,
]
const file = String.raw`D:\repo\README.md`

for (const viewport of [{ width: 1280, height: 720 }, { width: 390, height: 844 }]) {
    test(`recovers simple Windows paths without disturbing links and Markdown at ${viewport.width}px`, async ({ page }) => {
        const pageErrors: string[] = []
        page.on('pageerror', (error) => pageErrors.push(error.message))
        await page.setViewportSize(viewport)
        await page.goto('/e2e-fixtures/user-message-windows-path-fixture.html')

        const bubble = page.getByTestId('user-message')
        await expect(bubble).toHaveText(paths.join('\n'), { useInnerText: true })
        await expect(bubble.locator('br')).toHaveCount(paths.length - 1)
        await expect(bubble.getByRole('link')).toHaveCount(0)
        const selection = await bubble.evaluate((element) => {
            const range = document.createRange()
            range.selectNodeContents(element)
            const selection = window.getSelection()!
            selection.removeAllRanges()
            selection.addRange(range)
            return selection.toString()
        })
        for (const path of paths) expect(selection).toContain(path)

        const withLink = page.getByTestId('user-message-with-link')
        await expect(withLink).toHaveText(String.raw`D:\repo.front–${file}`)
        const link = withLink.getByRole('link', { name: file, exact: true })
        await expect(link).toBeVisible()
        const envBubble = page.getByTestId('user-message-with-env')
        await expect(envBubble).toHaveText(String.raw`Did you check D:\C++\..cache\.env\..? See ${file}`)
        await expect(envBubble.getByRole('link')).toHaveCount(1)
        const sameLineLink = envBubble.getByRole('link', { name: file, exact: true })
        await expect(sameLineLink).toBeVisible()
        const envSelection = await envBubble.evaluate((element) => {
            const range = document.createRange()
            range.selectNodeContents(element)
            const selection = window.getSelection()!
            selection.removeAllRanges()
            selection.addRange(range)
            return selection.toString()
        })
        expect(envSelection).toContain(String.raw`D:\C++\..cache\.env\..`)
        const withMath = page.getByTestId('user-message-with-math')
        await expect(withMath.locator('.katex')).toHaveCount(1)
        await expect(withMath).toContainText(String.raw`D:\repo.front`)
        await expect(page.getByTestId('user-message-with-prose')).toHaveText(String.raw`Open (config D:\repo.front).`)
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)

        const screenshotDirectory = process.env.HAPI_WINDOWS_PATH_SCREENSHOTS
        if (screenshotDirectory) {
            await page.locator('main').screenshot({ path: `${screenshotDirectory}/user-bubble-${viewport.width}.png` })
        }
        await sameLineLink.click()
        await expect(page.getByTestId('file-target')).toHaveText(file)
        expect(pageErrors).toEqual([])
    })
}
