import { expect, test, type Page } from '@playwright/test'

test.use({ viewport: { width: 800, height: 600 }, reducedMotion: 'no-preference' })

// Re-query by source on each mutation because joining parts can replace the node.
async function observePart(page: Page, seq: number) {
    return page.evaluateHandle(seq => {
        const selector = `[data-hapi-source-message-id="m-${seq}"]`
        const lengths: number[] = []
        const observer = new MutationObserver(() => {
            const part = document.querySelector(selector)
            if (part || lengths.length) lengths.push(part?.textContent?.length ?? 0)
        })
        observer.observe(document.body, { childList: true, subtree: true, characterData: true })
        return () => {
            observer.disconnect()
            return lengths
        }
    }, seq)
}

test('a streaming Codex reply stays anchored while an older page joins it', async ({ page }) => {
    await page.goto('/e2e-fixtures/history-load-fixture.html?coldInitial=1&codexStream=1')
    const viewport = page.locator('.chat-scroll-y')
    const card = page.locator('.happy-message').last()
    const status = page.getByTestId('status')
    const distance = () => viewport.evaluate(v => v.scrollHeight - v.clientHeight - v.scrollTop)
    await expect(card).toContainText('Codex output 1200')
    const badge = await status.innerText()
    await page.evaluate(() => window.__probe.appendChatMessage('FIRST BLOCK'))
    await expect(card).toContainText('FIRST BLOCK')
    await expect.poll(distance).toBeLessThanOrEqual(1)
    const original = await card.elementHandle()
    await page.evaluate(() => window.__probe.holdBefore())
    await viewport.hover()
    await page.mouse.wheel(0, -500)
    await expect.poll(() => page.evaluate(() => window.__probe.windowState().isLoadingMore)).toBe(true)
    const marker = page.locator('[data-hapi-source-message-id="m-1185"]').first()
    const top = () => marker.evaluate(el => el.getBoundingClientRect().top)
    const before = await top()
    const reply = 'long '.repeat(500) + 'END'
    await page.evaluate(text => window.__probe.appendChatMessage(text), reply)
    await expect(card).toContainText('END', { timeout: 15000 })
    const history = await observePart(page, 1202)
    await page.evaluate(() => window.__probe.releaseBefore())
    await expect(card).toContainText('Codex output 1176')
    const after = await top()
    const lengths = await history.evaluate(stop => stop())
    const retained = await original.evaluate(el => el.isConnected)
    const updated = await status.innerText()
    expect.soft(Math.abs(after - before)).toBeLessThanOrEqual(1)
    expect.soft(retained).toBe(true)
    expect.soft(Math.min(...lengths)).toBe(reply.length)
    expect.soft(updated).toBe(badge)
    const fresh = await observePart(page, 1203)
    await page.evaluate(() => window.__probe.appendChatMessage('fresh '.repeat(50) + 'DONE'))
    await expect(card).toContainText('DONE')
    expect(await fresh.evaluate(stop => stop()[0])).toBe(0)
})

for (const phase of ['initial', 'settled']) {
    test(`a 1px upward step releases the tail with output between steps (${phase})`, async ({ page }) => {
        await page.goto('/e2e-fixtures/history-load-fixture.html?coldInitial=1&codexStream=1')
        const viewport = page.locator('.chat-scroll-y')
        await expect(page.locator('.happy-message').last()).toContainText('Codex output 1200')
        // Exercise the regular scroll handler as well as the 1800ms initial settling window.
        if (phase === 'settled') await page.waitForTimeout(1900)
        await viewport.hover()
        const top = () => viewport.evaluate(v => v.scrollTop)
        const start = await top()
        for (let i = 0; i < 2; i++) {
            // Ignore pending scroll events from initial positioning or the previous step.
            const moved = await viewport.evaluateHandle(v => {
                const done = new Promise<void>(resolve => {
                    v.addEventListener('wheel', () => {
                        v.addEventListener('scroll', () => requestAnimationFrame(() => resolve()), { once: true })
                    }, { once: true, passive: true })
                })
                return () => done
            })
            await page.mouse.wheel(0, -1)
            await moved.evaluate(wait => wait())
            const reading = await top()
            expect(reading).toBe(start - i - 1)
            await page.evaluate(i => window.__probe.appendChatMessage('NEXT BLOCK ' + i), i)
            await expect(page.locator('.happy-message').last()).toContainText('NEXT BLOCK ' + i)
            expect(await top()).toBe(reading)
        }
        await page.mouse.wheel(0, 500)
        await expect.poll(() => viewport.evaluate(v => v.scrollHeight - v.clientHeight - v.scrollTop)).toBeLessThanOrEqual(1)
        await page.evaluate(() => window.__probe.appendChatMessage('TAIL AGAIN'))
        await expect(page.locator('.happy-message').last()).toContainText('TAIL AGAIN')
        await expect.poll(() => viewport.evaluate(v => v.scrollHeight - v.clientHeight - v.scrollTop)).toBeLessThanOrEqual(1)
    })
}

test('trimming the oldest Codex rows keeps the running card and its visible text', async ({ page }) => {
    await page.goto('/e2e-fixtures/history-load-fixture.html?coldInitial=1&codexStream=1')
    const card = page.locator('.happy-message')
    await expect(card).toContainText('Codex output 1200')
    const tail = 'visible '.repeat(50) + 'TAIL'
    await page.evaluate(text => {
        for (let i = 1; i < 380; i++) window.__probe.appendChatMessage('row ' + i)
        window.__probe.appendChatMessage(text)
    }, tail)
    await expect(card).toContainText('TAIL', { timeout: 15000 })
    const original = await card.elementHandle()
    const history = await observePart(page, 1580)
    for (const seq of [1581, 1582]) {
        await page.evaluate(seq => window.__probe.appendChatMessage('next ' + seq), seq)
        await expect(card).toContainText('next ' + seq)
        expect(await page.evaluate(() => window.__probe.windowState())).toMatchObject({
            messageCount: 400, oldestSeq: seq - 399, newestSeq: seq
        })
        expect.soft(await original.evaluate(el => el.isConnected)).toBe(true)
    }
    expect(Math.min(...await history.evaluate(stop => stop()))).toBe(tail.length)
})

test('a prepend anchors the second text part of a multipart message', async ({ page }) => {
    await page.goto('/e2e-fixtures/history-load-fixture.html?coldInitial=1&codexStream=1&multipart=1')
    const viewport = page.locator('.chat-scroll-y')
    const second = page.locator('[data-hapi-source-message-id="m-1183"]').nth(1)
    await expect(second).toContainText('second')
    await page.evaluate(() => window.__probe.holdBefore())
    await viewport.hover()
    await page.mouse.wheel(0, -600)
    await expect.poll(() => page.evaluate(() => window.__probe.windowState().isLoadingMore)).toBe(true)
    const before = await second.evaluate(async el => {
        el.scrollIntoView({ block: 'start' })
        await new Promise(requestAnimationFrame)
        return el.getBoundingClientRect().top
    })
    await page.evaluate(() => window.__probe.releaseBefore())
    await expect(page.locator('.happy-message').last()).toContainText('Codex output 1176')
    expect(Math.abs(await second.evaluate(el => el.getBoundingClientRect().top) - before)).toBeLessThanOrEqual(1)
})

test('a snapshot keeps its anchor when an earlier row becomes its primary source', async ({ page }) => {
    await page.goto('/e2e-fixtures/history-load-fixture.html?coldInitial=1&codexStream=1&splitStream=1')
    const part = page.locator('[data-hapi-source-part-message-ids~="m-1181"]')
    await expect(part).toHaveAttribute('data-hapi-source-message-id', 'm-1181')
    await page.evaluate(() => window.__probe.holdBefore())
    await page.locator('.chat-scroll-y').hover()
    await page.mouse.wheel(0, -1000)
    await expect.poll(() => page.evaluate(() => window.__probe.windowState().isLoadingMore)).toBe(true)
    const top = () => part.evaluate(el => el.getBoundingClientRect().top)
    const before = await top()
    await page.evaluate(() => window.__probe.appendChatMessage('tail '.repeat(120) + 'END'))
    await expect(page.locator('.happy-message').last()).toContainText('END')
    await page.evaluate(() => window.__probe.releaseBefore())
    await expect(part).toHaveAttribute('data-hapi-source-message-id', 'm-1179')
    expect(Math.abs(await top() - before)).toBeLessThanOrEqual(1)
})

for (const prepend of ['separate', 'adjacent']) {
    test(`reasoning expansion follows its fragment after prepending ${prepend} reasoning`, async ({ page }) => {
        await page.addInitScript(() => localStorage.setItem('hapi-reasoning-collapsed', 'true'))
        await page.goto(`/e2e-fixtures/history-load-fixture.html?coldInitial=1&codexStream=1&reasoningPrepend=${prepend}`)
        const group = (seq: number) => page.locator('.aui-reasoning-group').filter({ hasText: 'Thought ' + seq })
        await page.evaluate(() => window.__probe.holdBefore())
        await group(1181).getByRole('button').click()
        await expect(group(1181).locator('.aui-reasoning-scroll')).toHaveAttribute('tabindex', '0')
        await page.locator('.chat-scroll-y').hover()
        await page.mouse.wheel(0, -1000)
        await expect.poll(() => page.evaluate(() => window.__probe.windowState().isLoadingMore)).toBe(true)
        await page.evaluate(() => window.__probe.releaseBefore())
        if (prepend === 'adjacent') await expect(group(1181)).toContainText('Thought 1180')
        await expect(group(1176).locator('.aui-reasoning-scroll')).toHaveAttribute('tabindex', '-1')
        await expect(group(1181).locator('.aui-reasoning-scroll')).toHaveAttribute('tabindex', '0')
    })
}

test('a shifted stream animates only the new suffix', async ({ page }) => {
    await page.goto('/e2e-fixtures/history-load-fixture.html?coldInitial=1&codexStream=1')
    await expect(page.locator('.happy-message').last()).toContainText('Codex output 1200')
    await page.evaluate(() => window.__probe.appendChatMessage('Existing reply', 'same'))
    const part = page.locator('[data-hapi-source-message-id="m-1201"]')
    await expect(part).toHaveText('Existing reply')
    await page.locator('.chat-scroll-y').hover()
    await page.mouse.wheel(0, -650)
    await expect(page.locator('.happy-message').last()).toContainText('Codex output 1176')
    const history = await observePart(page, 1201)
    const text = 'Existing reply' + ' more'.repeat(100)
    await page.evaluate(text => window.__probe.appendChatMessage(text, 'same'), text)
    await expect(part).toHaveText(text)
    const lengths = await history.evaluate(stop => stop())
    expect(Math.min(...lengths)).toBeGreaterThanOrEqual('Existing reply'.length)
    expect(lengths.some(n => n > 'Existing reply'.length && n < text.length)).toBe(true)
})
