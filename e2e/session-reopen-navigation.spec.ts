import { expect, test } from '@playwright/test'

test.use({ serviceWorkers: 'block', viewport: { width: 1440, height: 900 } })

test('keeps the selected transcript after reopening from the archive notification', async ({ page }) => {
    const sourceId = 'original-chat'
    const targetId = 'replacement-chat'
    const now = Date.now()
    const source = {
        id: sourceId, namespace: 'default', seq: 1, createdAt: now, updatedAt: now, active: true,
        activeAt: now, metadataVersion: 1, agentStateVersion: 1, agentState: null,
        thinking: false, thinkingAt: 0, hasConversationContent: true, lastUserMessageAt: now,
        metadata: { name: 'Original chat', path: '/fixture', host: 'fixture', flavor: 'claude', lifecycleState: 'running' },
        pendingRequests: [], pendingRequestKinds: [], pendingRequestsCount: 0,
    }
    const replacement = { ...source, id: targetId, metadata: { ...source.metadata, name: 'Replacement chat' } }
    let merged = false
    let readsAfterMerge = 0
    const payload = Buffer.from(JSON.stringify({ exp: Math.floor(now / 1000) + 3600 })).toString('base64url')
    await page.addInitScript(() => {
        localStorage.setItem(`hapi_access_token::${location.origin}`, 'fixture-credential')
        localStorage.setItem('hapi-lang', 'en')
    })
    await page.route(url => url.pathname.startsWith('/api/'), route => {
        const path = new URL(route.request().url()).pathname
        if (path === '/api/auth') return route.fulfill({ json: { token: `fixture.${payload}.signature`, user: { id: 'fixture' } } })
        if (path === '/api/events') return route.fulfill({ contentType: 'text/event-stream', body: ': heartbeat\n\n' })
        if (path === '/api/sessions') return route.fulfill({ json: { sessions: [merged ? replacement : source] } })
        if (path === `/api/sessions/${sourceId}/archive`) {
            source.active = false
            source.metadata.lifecycleState = 'archived'
            source.metadataVersion += 1
            return route.fulfill({ json: { ok: true } })
        }
        if (path === `/api/sessions/${sourceId}/reopen`) {
            merged = true
            return route.fulfill({ json: { ok: true, resumed: true, sessionId: targetId } })
        }
        if (path === `/api/sessions/${sourceId}`) {
            if (merged) readsAfterMerge += 1
            return route.fulfill({ json: { session: merged ? replacement : source } })
        }
        if (path === `/api/sessions/${targetId}`) return route.fulfill({ json: { session: replacement } })
        if (path.endsWith('/messages')) {
            const id = path.split('/')[3]
            return route.fulfill({ json: {
                messages: [{ id: `${id}-message`, seq: 1, localId: null, createdAt: now, invokedAt: now,
                    content: { role: 'user', content: { type: 'text', text: `Transcript for ${id}` } } }],
                page: { direction: 'latest', limit: 20, epoch: 1, reset: false, hasMore: false,
                    nextBeforeSeq: null, nextBeforeAt: null, nextAfterSeq: null, nextAfterAt: null,
                    snapshotHeadSeq: 1, snapshotHeadAt: now, readThroughRevision: 1 },
            } })
        }
        if (path === '/api/features') return route.fulfill({ json: { githubPrAwareness: { enabled: false, source: 'default' } } })
        return route.fulfill({ json: { machines: [], entries: [] } })
    })

    await page.goto(`/sessions/${sourceId}`)
    await expect(page.getByText(`Transcript for ${sourceId}`, { exact: true })).toBeVisible()
    await page.getByRole('button', { name: 'More actions', exact: true }).last().click()
    await page.getByRole('menuitem', { name: 'Archive', exact: true }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Archive', exact: true }).click()
    const toasts = page.locator('.hapi-toast-stack')
    await toasts.getByRole('button', { name: 'Reopen', exact: true }).click()
    const enter = toasts.getByRole('link', { name: 'Enter session', exact: true })
    await expect(enter).toBeVisible()
    // Invalidate the selected detail as a server update without an inline patch does.
    await page.evaluate(async id => {
        const { queryClient } = await import('/src/lib/query-client.ts')
        await queryClient.invalidateQueries({ queryKey: ['session', id] })
    }, sourceId)
    await expect.poll(() => readsAfterMerge).toBeGreaterThan(0)
    await expect(page.getByText(`Transcript for ${sourceId}`, { exact: true })).toBeVisible()
    await expect(page).toHaveURL(new RegExp(`/sessions/${sourceId}$`))
    await enter.click()
    await expect(page).toHaveURL(new RegExp(`/sessions/${targetId}$`))
    await expect(page.getByText(`Transcript for ${targetId}`, { exact: true })).toBeVisible()
})
