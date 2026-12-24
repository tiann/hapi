import { mkdir } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { hasOpenSsl, startFixtureServer } from './helpers/fixture-server'

async function capture(page: import('@playwright/test').Page, fileName: string) {
    const directory = process.env.HAPI_SCREENSHOT_DIR
    if (!directory) return
    await mkdir(directory, { recursive: true })
    await page.screenshot({ path: join(directory, fileName), fullPage: true })
}

test('renders and previews local and remote chat Markdown images', async ({ page }) => {
    await page.goto('/e2e-fixtures/chat-markdown-images.html')

    const localImage = page.locator('img[alt="Local chart"]')
    await expect(localImage).toHaveCount(1)
    await expect(localImage).toHaveAttribute('src', /^data:image\/svg\+xml;base64,/)
    const localTrigger = page.getByRole('button', { name: /Local chart/i })
    await expect(localTrigger).toBeEnabled()
    await expect(localTrigger.locator('xpath=ancestor::a')).toHaveCount(0)
    await capture(page, 'markdown-image-inline.png')

    await localTrigger.click()
    const localDialog = page.getByRole('dialog', { name: 'Local chart' })
    await expect(localDialog).toBeVisible()
    await expect(localDialog.getByRole('img', { name: 'Local chart' }))
        .toHaveAttribute('src', /^data:image\/svg\+xml;base64,/)
    await capture(page, 'markdown-image-fullscreen.png')
    await localDialog.getByTitle('Close', { exact: true }).click()
    await expect(localTrigger).toBeFocused()

    const remoteImage = page.locator('img[alt="Remote chart"]')
    await expect(remoteImage).toHaveCount(1)
    await expect(remoteImage).toHaveAttribute('src', /\/favicon\.ico$/)
    await expect(remoteImage).toHaveAttribute('loading', 'lazy')
    await expect(remoteImage).toHaveAttribute('referrerpolicy', 'no-referrer')
    const remoteTrigger = page.getByRole('button', { name: /Remote chart/i })
    await expect(remoteTrigger).toBeEnabled()
    await remoteTrigger.click()
    await expect(page.getByRole('dialog', { name: 'Remote chart' })
        .getByRole('img', { name: 'Remote chart' }))
        .toHaveAttribute('referrerpolicy', 'no-referrer')
    await page.keyboard.press('Escape')
    await expect(remoteTrigger).toBeFocused()

    const retryFailure = page.locator('[data-hapi-markdown-image-fallback="true"][aria-label="Retry chart"]')
    await expect(retryFailure).toHaveAttribute('data-hapi-markdown-image-failure', 'read-failed')
    await expect(retryFailure).toContainText('Could not load image')
    await capture(page, 'markdown-image-retry-failure.png')
    const retryButton = retryFailure.getByRole('button', { name: 'Retry Retry chart' })
    await retryButton.focus()
    await page.keyboard.press('Enter')
    const retryImage = page.locator('img[alt="Retry chart"]')
    await expect(retryImage).toHaveAttribute('src', /^data:image\/svg\+xml;base64,/)
    const retryTrigger = page.getByRole('button', { name: /Retry chart/i })
    await expect(retryTrigger).toBeEnabled()
    await capture(page, 'markdown-image-retry-success.png')
    const blockedImage = page.locator('[data-hapi-markdown-image-fallback="true"][aria-label="Blocked chart"]')
    await expect(blockedImage).toHaveCount(1)
    await expect(blockedImage).toHaveAttribute('data-hapi-markdown-image-failure', 'invalid-source')
    await expect(blockedImage).toContainText('Image path is not allowed')
    await expect(blockedImage.getByRole('button')).toHaveCount(0)
})

test('keeps failure and retry states inside paragraphs while preserving the card height', async ({ page }) => {
    // The fixture page clips to the viewport; give this test room for every card.
    await page.setViewportSize({ width: 1280, height: 1200 })
    const consoleErrors: string[] = []
    page.on('console', (message) => {
        if (message.type() === 'error') consoleErrors.push(message.text())
    })
    await page.goto('/e2e-fixtures/chat-markdown-images.html')

    const inlineFailure = page.locator('p [data-hapi-markdown-image-fallback="true"][aria-label="Inline broken"]')
    await expect(inlineFailure).toHaveCount(1)
    await expect(inlineFailure).toContainText('Image not found')
    await expect(inlineFailure).toHaveAttribute('data-hapi-markdown-image-failure-layout', 'compact')
    const paragraph = page.locator('p:has([aria-label="Inline broken"])')
    await expect(paragraph).toContainText('An image inside a sentence:')
    await expect(paragraph).toContainText('and the prose continues.')

    // An emphasized image has no sibling inside <em>; the surrounding sentence still decides.
    const emphasisFailure = page.locator('em [data-hapi-markdown-image-fallback="true"][aria-label="Emphasis broken"]')
    await expect(emphasisFailure).toHaveCount(1)
    await expect(emphasisFailure).toHaveAttribute('data-hapi-markdown-image-failure-layout', 'compact')
    const emphasisParagraph = page.locator('p:has([aria-label="Emphasis broken"])')
    await expect(emphasisParagraph).toContainText('Before')
    await expect(emphasisParagraph).toContainText('after.')
    await capture(page, 'markdown-image-inline-failure-in-sentence.png')

    const inlineRetry = inlineFailure.getByRole('button', { name: 'Retry Inline broken' })
    const inlineBox = await inlineFailure.boundingBox()
    expect(inlineBox).not.toBeNull()
    await inlineRetry.focus()
    await page.keyboard.press('Enter')
    const inlinePending = page.locator('[data-hapi-markdown-image-loading="true"][data-hapi-markdown-image-retrying="true"]')
    await expect(inlinePending).toBeVisible()
    const inlinePendingBox = await inlinePending.boundingBox()
    expect(inlinePendingBox).not.toBeNull()
    expect(Math.abs(inlinePendingBox!.height - inlineBox!.height)).toBeLessThanOrEqual(2)
    const inlineRetried = page.locator('[data-hapi-markdown-image-fallback="true"][aria-label="Inline broken"]')
    await expect(inlineRetried).toBeVisible()
    await expect(inlineRetried.getByRole('button', { name: 'Retry Inline broken' })).toBeFocused()

    const slowFailure = page.locator('[data-hapi-markdown-image-fallback="true"][aria-label="Slow chart"]')
    await expect(slowFailure).toBeVisible()
    const failedBox = await slowFailure.boundingBox()
    expect(failedBox).not.toBeNull()

    const slowRetry = slowFailure.getByRole('button', { name: 'Retry Slow chart' })
    await slowRetry.focus()
    await page.keyboard.press('Enter')
    const pending = page.locator('[data-hapi-markdown-image-loading="true"][data-hapi-markdown-image-retrying="true"]')
    await expect(pending).toBeVisible()
    const pendingBox = await pending.boundingBox()
    expect(pendingBox).not.toBeNull()
    expect(Math.abs(pendingBox!.height - failedBox!.height)).toBeLessThanOrEqual(2)
    await capture(page, 'markdown-image-retry-pending.png')

    await expect(page.locator('img[alt="Slow chart"]')).toHaveAttribute('src', /^data:image\/svg\+xml;base64,/)
    const slowTrigger = page.getByRole('button', { name: /Slow chart/i })
    await expect(slowTrigger).toBeEnabled()
    await expect(slowTrigger).toBeFocused()
    expect(consoleErrors.filter((text) => text.includes('cannot be a descendant of <p>'))).toEqual([])
})

test('revalidates a remote retry and keeps an embedded retry inline', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 1200 })
    const remoteRequests: string[] = []
    const servedByPath = new Map<string, number>()
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="120"><rect width="320" height="120" fill="#0f766e"/></svg>'
    await page.route('https://retry.example.test/**', async (route) => {
        const url = route.request().url()
        remoteRequests.push(url)
        const path = new URL(url).pathname
        const served = (servedByPath.get(path) ?? 0) + 1
        servedByPath.set(path, served)
        if (served === 1) {
            // A cacheable body the browser cannot decode.
            await route.fulfill({
                status: 200,
                contentType: 'image/png',
                headers: { 'cache-control': 'public, max-age=3600' },
                body: 'not-a-real-png',
            })
            return
        }
        await new Promise((resolve) => setTimeout(resolve, 600))
        await route.fulfill({
            status: 200,
            contentType: 'image/svg+xml',
            headers: { 'cache-control': 'no-store' },
            body: svg,
        })
    })
    await page.goto('/e2e-fixtures/chat-markdown-images.html?remote-retry=1')

    const paragraph = page.locator('p').filter({ hasText: 'Retry a remote inline image:' })
    const failure = page.locator('[data-hapi-markdown-image-fallback="true"][aria-label="Remote inline"]')
    await expect(failure).toBeVisible()
    await expect(failure).toHaveAttribute('data-hapi-markdown-image-failure', 'remote-load-failed')
    await expect(failure).toHaveAttribute('data-hapi-markdown-image-failure-layout', 'compact')

    await failure.getByRole('button', { name: 'Retry Remote inline' }).click()

    // The pending thumbnail stays inline so the sentence keeps flowing during the request.
    const trigger = paragraph.getByRole('button')
    await expect(trigger).toBeVisible()
    expect(await trigger.evaluate((element) => getComputedStyle(element).display)).toBe('inline-flex')
    // The pending caption sizes the inline row, so it stays inside the trigger instead of spilling
    // over the sentence while the thumbnail has no dimensions yet.
    const pendingCaption = trigger.locator('[data-hapi-markdown-image-retrying="true"]')
    await expect(pendingCaption).toBeVisible()
    const triggerBox = await trigger.boundingBox()
    const captionBox = await pendingCaption.boundingBox()
    expect(triggerBox).not.toBeNull()
    expect(captionBox).not.toBeNull()
    expect(captionBox!.x).toBeGreaterThanOrEqual(triggerBox!.x - 0.5)
    expect(captionBox!.y).toBeGreaterThanOrEqual(triggerBox!.y - 0.5)
    expect(captionBox!.x + captionBox!.width).toBeLessThanOrEqual(triggerBox!.x + triggerBox!.width + 0.5)
    expect(captionBox!.y + captionBox!.height).toBeLessThanOrEqual(triggerBox!.y + triggerBox!.height + 0.5)
    const pendingScreenshotDirectory = process.env.HAPI_SCREENSHOT_DIR
    if (pendingScreenshotDirectory) {
        await mkdir(pendingScreenshotDirectory, { recursive: true })
        await paragraph.screenshot({ path: join(pendingScreenshotDirectory, 'markdown-image-retry-inline-pending.png') })
    }
    await expect(paragraph).toContainText('and keep reading.')

    await expect(trigger).toBeEnabled()
    expect(remoteRequests.at(-1)).toMatch(/\/inline\.png\?hapi-retry=/)
    await expect(trigger.locator('img')).toHaveAttribute('src', /inline\.png\?hapi-retry=/)
    const screenshotDirectory = process.env.HAPI_SCREENSHOT_DIR
    if (screenshotDirectory) {
        await mkdir(screenshotDirectory, { recursive: true })
        await paragraph.screenshot({ path: join(screenshotDirectory, 'markdown-image-remote-retry-inline.png') })
    }

    // A parameterized (signed) source keeps its identity and is revalidated instead.
    const signedFailure = page.locator('[data-hapi-markdown-image-fallback="true"][aria-label="Signed remote"]')
    await expect(signedFailure).toBeVisible()
    await signedFailure.getByRole('button', { name: 'Retry Signed remote' }).click()
    const signedTrigger = page.getByRole('button', { name: /signed/i })
    await expect(signedTrigger).toBeEnabled()
    // The signed URL is requested byte-identically; this origin accepts credentialed CORS, so the
    // readable bytes are rendered directly and no cached variant of the URL can resurface.
    const signedImage = signedTrigger.locator('img')
    await expect(signedImage).toHaveAttribute('src', /^data:image\/svg\+xml;base64,/)
    expect(await signedImage.evaluate((element) => {
        const source = element.getAttribute('src') ?? ''
        return atob(source.slice(source.indexOf(',') + 1))
    })).toBe(svg)
    expect(remoteRequests.filter((url) => url.includes('signed.png')).length).toBeGreaterThanOrEqual(2)
})

test('portals Markdown image previews above tool detail dialogs', async ({ page }) => {
    await page.goto('/e2e-fixtures/chat-markdown-images.html')
    await page.getByRole('button', { name: 'Open tool detail' }).click()
    const toolDialog = page.getByRole('dialog', { name: 'Tool detail' })
    await expect(toolDialog).toBeVisible()

    const trigger = toolDialog.getByRole('button', { name: /Dialog chart/i })
    await expect(trigger).toBeEnabled()
    await trigger.click()

    const preview = page.getByRole('dialog', { name: 'Dialog chart' })
    await expect(preview).toBeVisible()
    await expect(preview.getByTitle('Close', { exact: true })).toBeFocused()
    const viewport = page.viewportSize()
    const box = await preview.boundingBox()
    expect(viewport).not.toBeNull()
    expect(box).not.toBeNull()
    expect(box!.x).toBeCloseTo(0, 0)
    expect(box!.y).toBeCloseTo(0, 0)
    expect(box!.width).toBeCloseTo(viewport!.width, 0)
    expect(box!.height).toBeCloseTo(viewport!.height, 0)

    await preview.getByTitle('Zoom in', { exact: true }).click()
    await expect(preview).toBeVisible()
    await capture(page, 'markdown-image-tool-dialog.png')
    await preview.getByTitle('Close', { exact: true }).click()
    await expect(toolDialog).toBeVisible()
    await expect(trigger).toBeFocused()
})

test.describe('mobile Markdown image previews', () => {
    test.use({ viewport: { width: 390, height: 844 }, hasTouch: true })

    test('opens Markdown image previews from a mobile viewport', async ({ page }) => {
        await page.goto('/e2e-fixtures/chat-markdown-images.html')
        const trigger = page.getByRole('button', { name: /Local chart/i })
        await expect(trigger).toBeEnabled()
        await trigger.tap()
        await expect(page.getByRole('dialog', { name: 'Local chart' })).toBeVisible()
        await capture(page, 'markdown-image-fullscreen-mobile.png')
    })

    test('shows retry states in the mobile light theme', async ({ page }) => {
        await page.goto('/e2e-fixtures/chat-markdown-images.html?theme=light')
        await expect(page.locator('html')).toHaveAttribute('data-theme', 'light')

        const failure = page.locator('[data-hapi-markdown-image-fallback="true"][aria-label="Retry chart"]')
        await expect(failure).toBeVisible()
        await expect(failure).toContainText('Could not load image')
        await capture(page, 'markdown-image-retry-failure-mobile-light.png')

        await failure.getByRole('button', { name: 'Retry Retry chart' }).tap()
        await expect(page.getByRole('button', { name: /Retry chart/i })).toBeEnabled()
        await capture(page, 'markdown-image-retry-success-mobile-light.png')
    })
})

test('refreshes the cached variant of a signed cross-origin image without CORS', async ({ page }) => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="80"><rect width="200" height="80" fill="#0f766e"/></svg>'
    // Emulate `Vary: Accept`: every Accept value gets one undecodable body and then a valid one.
    const servedByVariant = new Map<string, number>()
    const seenAccepts: string[] = []
    const server = createServer((request: { headers: Record<string, string | string[] | undefined> }, response: { writeHead: (status: number, headers: Record<string, string>) => void; end: (body?: string) => void }) => {
        const accept = String(request.headers.accept ?? '')
        seenAccepts.push(accept)
        const served = (servedByVariant.get(accept) ?? 0) + 1
        servedByVariant.set(accept, served)
        if (served === 1) {
            // The first body of every Accept variant is undecodable and marked immutable, so a
            // recovery has to come from a reload of that variant (or a fresh request) rather than
            // from a stale cached body.
            response.writeHead(200, {
                'content-type': 'image/png',
                'cache-control': 'public, max-age=3600, immutable',
                vary: 'accept',
            })
            response.end('not-a-real-png')
            return
        }
        response.writeHead(200, {
            'content-type': 'image/svg+xml',
            'cache-control': 'public, max-age=3600',
            vary: 'accept',
        })
        response.end(svg)
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('expected a TCP address')
    const imageUrl = `http://127.0.0.1:${address.port}/vary.png?sig=abc`

    try {
        await page.goto(`/e2e-fixtures/chat-markdown-images.html?remote-url=${encodeURIComponent(imageUrl)}`)
        const failure = page.locator('[data-hapi-markdown-image-fallback="true"][aria-label="Vary remote"]')
        await expect(failure).toHaveAttribute('data-hapi-markdown-image-failure', 'remote-load-failed')
        expect(seenAccepts).toHaveLength(1)

        await failure.getByRole('button', { name: 'Retry Vary remote' }).click()

        // The retried thumbnail keeps the exact signed URL and only recovers when the reload
        // refreshed the same `Vary: Accept` variant that the <img> request reads back.
        const trigger = page.getByRole('button', { name: /vary remote/i })
        await expect(trigger.locator('img')).toHaveAttribute('src', imageUrl)
        await expect(trigger).toBeEnabled()
        const imageAccept = seenAccepts[0]
        expect(seenAccepts.filter((value) => value === imageAccept).length,
            JSON.stringify(seenAccepts)).toBeGreaterThanOrEqual(2)
    } finally {
        await new Promise<void>((resolve, reject) => server.close((error: Error | null | undefined) => (error ? reject(error) : resolve())))
    }
})

test('remounts a signed thumbnail only after the refreshed body has landed', async ({ page }) => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="240" height="90"><rect width="240" height="90" fill="#0f766e"/></svg>'
    const streamedRequests: number[] = []
    let refreshBodyCompletedAt = 0
    // Same-origin image served by this test, so the native cache refresh can read its body.
    const server = await startFixtureServer({
        handle: (request, response, url) => {
            if (url.pathname !== '/stream.png') return false
            const accept = String(request.headers.accept ?? '')
            // The readable retry probe sends exactly this list; every engine's own image Accept also
            // contains `*/*;q=0.5`, so only an exact match identifies the probe.
            if (accept === 'image/png,image/webp,image/svg+xml,*/*;q=0.5') {
                // This origin refuses that negotiation, so the retry has to refresh the native cache
                // variant instead of rendering the fetched bytes.
                response.writeHead(406, { 'content-type': 'text/plain' })
                response.end('not acceptable')
                return true
            }
            streamedRequests.push(Date.now())
            if (streamedRequests.length === 1) {
                // Undecodable but cacheable, so only a cache refresh can recover the image.
                response.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'public, max-age=3600, immutable' })
                response.end('not-a-real-png')
                return true
            }
            if (streamedRequests.length === 2) {
                // Headers are flushed right away; the replacement body only lands after a delay.
                response.writeHead(200, { 'content-type': 'image/svg+xml', 'cache-control': 'public, max-age=3600' })
                response.flushHeaders()
                const timer = setTimeout(() => {
                    refreshBodyCompletedAt = Date.now()
                    response.end(svg)
                }, 1500)
                response.on('close', () => clearTimeout(timer))
                return true
            }
            response.writeHead(200, { 'content-type': 'image/svg+xml', 'cache-control': 'public, max-age=3600' })
            response.end(svg)
            return true
        },
    })
    try {
        const imageUrl = `//127.0.0.1:${new URL(server.origin).port}/stream.png?sig=abc`
        await page.goto(`${server.origin}/e2e-fixtures/chat-markdown-images.html?remote-url=${encodeURIComponent(imageUrl)}`)
        const failure = page.locator('[data-hapi-markdown-image-fallback="true"][aria-label="Vary remote"]')
        await expect(failure).toHaveAttribute('data-hapi-markdown-image-failure', 'remote-load-failed')
        expect(streamedRequests).toHaveLength(1)

        // Record when the retried thumbnail actually mounts, so the ordering is measured in the DOM
        // rather than inferred from network traffic (the recovered body is served from cache).
        await page.evaluate(() => {
            const root = document.getElementById('root')
            if (!root) throw new Error('missing #root')
            const observer = new MutationObserver(() => {
                if (!document.querySelector('img[alt="Vary remote"]')) return
                ;(window as unknown as { __thumbnailMountedAt?: number }).__thumbnailMountedAt = Date.now()
                observer.disconnect()
            })
            observer.observe(root, { childList: true, subtree: true })
        })

        await failure.getByRole('button', { name: 'Retry Vary remote' }).click()

        // Headers have arrived while the body is still transferring. The shared cache entry is only
        // replaced once the body lands, so remounting here would read the body being replaced.
        await page.waitForTimeout(700)
        expect(streamedRequests).toHaveLength(2)
        await expect(page.locator('img[alt="Vary remote"]')).toHaveCount(0)
        await expect(page.locator('[data-hapi-markdown-image-retrying="true"]')).toBeVisible()
        const streamingDirectory = process.env.HAPI_SCREENSHOT_DIR
        if (streamingDirectory) {
            await mkdir(streamingDirectory, { recursive: true })
            await page.locator('[data-hapi-markdown-image-loading="true"]')
                .screenshot({ path: join(streamingDirectory, 'markdown-image-signed-retry-streaming.png') })
        }

        const thumbnail = page.locator('img[alt="Vary remote"]')
        await expect(thumbnail).toHaveCount(1)
        await expect(thumbnail).toBeVisible()
        await expect(thumbnail).toHaveAttribute('src', imageUrl)
        // The recovered body is on screen: the retry settled instead of falling back to a failure.
        await expect(page.locator('[data-hapi-markdown-image-retrying="true"]')).toHaveCount(0)
        const mountedAt = await page.evaluate(() => (window as unknown as { __thumbnailMountedAt?: number }).__thumbnailMountedAt)
        expect(mountedAt).toBeGreaterThanOrEqual(refreshBodyCompletedAt)
    } finally {
        await server.close()
    }
})

test.describe('mixed content', () => {
    test.use({ ignoreHTTPSErrors: true })

    test('offers no Retry for a plain HTTP IP literal on an HTTPS page', async ({ page }) => {
        test.skip(!hasOpenSsl(), 'serving the fixture over HTTPS needs openssl')
        // Warm the dev server's module graph so the mirrored HTTPS origin loads on the first try.
        await page.goto('/e2e-fixtures/chat-markdown-images.html')
        const requested: string[] = []
        page.on('request', (request) => requested.push(request.url()))

        const server = await startFixtureServer({ tls: true })
        try {
            const blocked = 'http://192.0.2.77/chart.png'
            await page.goto(`${server.origin}/e2e-fixtures/chat-markdown-images.html?remote-url=${encodeURIComponent(blocked)}`)
            await expect(page).toHaveURL(/^https:\/\//)

            const failure = page.locator('[data-hapi-markdown-image-fallback="true"][aria-label="Vary remote"]')
            await expect(failure).toBeVisible()
            // A non-loopback IP literal is blocked as mixed content instead of being upgraded, so the
            // browser never requested (or cached) anything a retry could refresh.
            await expect(failure).toHaveAttribute('data-hapi-markdown-image-failure', 'invalid-source')
            await expect(failure.getByRole('button')).toHaveCount(0)
            expect(requested.filter((url) => url.startsWith('http://192.0.2.77'))).toEqual([])
            const mixedDirectory = process.env.HAPI_SCREENSHOT_DIR
            if (mixedDirectory) {
                await mkdir(mixedDirectory, { recursive: true })
                await failure.screenshot({ path: join(mixedDirectory, 'markdown-image-mixed-content-ip-literal.png') })
            }
        } finally {
            await server.close()
        }
    })
})
