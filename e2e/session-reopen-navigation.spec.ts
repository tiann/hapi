import { expect, test } from '@playwright/test'

test.use({ serviceWorkers: 'block', viewport: { width: 1440, height: 900 } })

for (const scenario of ['removal before response', 'response without removal', 'status check without removal', 'same ID then deletion', 'unconfirmed reopen then deletion'] as const) {
    test(`keeps the selected transcript only for a merge (${scenario})`, async ({ page }) => {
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
        let deleted = false
        let reopenRequested = false
        const isMerge = scenario === 'removal before response' || scenario === 'response without removal' || scenario === 'status check without removal'
        let finishReopen!: () => void
        const reopenResponse = new Promise<void>(resolve => { finishReopen = resolve })
        const payload = Buffer.from(JSON.stringify({ exp: Math.floor(now / 1000) + 3600 })).toString('base64url')
        await page.addInitScript(() => {
            localStorage.setItem(`hapi_access_token::${location.origin}`, 'fixture-credential')
            localStorage.setItem('hapi-lang', 'en')
            const streams = new Set<FixtureEvents>()
            class FixtureEvents {
                static readonly CONNECTING = 0
                static readonly OPEN = 1
                static readonly CLOSED = 2
                readyState = FixtureEvents.OPEN
                onopen: (() => void) | null = null
                onmessage: ((event: MessageEvent<string>) => void) | null = null
                constructor() {
                    streams.add(this)
                    queueMicrotask(() => this.onopen?.())
                }
                close() { streams.delete(this) }
            }
            window.EventSource = FixtureEvents as unknown as typeof EventSource
            window.addEventListener('test:session-removed', event => {
                for (const stream of streams) stream.onmessage?.(new MessageEvent('message', { data: (event as CustomEvent<string>).detail }))
            })
        })
        await page.route(url => url.pathname.startsWith('/api/'), async route => {
            const path = new URL(route.request().url()).pathname
            if (path === '/api/auth') return route.fulfill({ json: { token: `fixture.${payload}.signature`, user: { id: 'fixture' } } })
            if (path === '/api/events') return route.fulfill({ contentType: 'text/event-stream', body: ': heartbeat\n\n' })
            if (path === '/api/sessions') return route.fulfill({ json: { sessions: deleted ? [] : [merged ? replacement : source] } })
            if (path === `/api/sessions/${sourceId}/archive`) {
                source.active = false
                source.metadata.lifecycleState = 'archived'
                source.metadataVersion += 1
                return route.fulfill({ json: { ok: true } })
            }
            if (path === `/api/sessions/${sourceId}/reopen`) {
                reopenRequested = true
                merged = isMerge
                await reopenResponse
                if (scenario === 'unconfirmed reopen then deletion' || scenario === 'status check without removal') return route.abort('failed')
                return route.fulfill({ json: { ok: true, resumed: true, sessionId: isMerge ? targetId : sourceId } })
            }
            if (path === `/api/sessions/${sourceId}`) {
                if (deleted) return route.fulfill({ status: 404, json: { error: 'Session not found' } })
                return route.fulfill({ json: { session: merged ? replacement : source } })
            }
            if (path === `/api/sessions/${targetId}`) return route.fulfill({ json: { session: replacement } })
            if (path.endsWith('/messages')) {
                const id = path.split('/')[3]
                return route.fulfill({ json: {
                    messages: Array.from({ length: 24 }, (_, index) => ({ id: `${id}-message-${index}`, seq: index + 1,
                        localId: null, createdAt: now + index, invokedAt: now + index,
                        content: { role: 'user', content: { type: 'text', text: `Transcript for ${id}, message ${index + 1}` } } })),
                    page: { direction: 'latest', limit: 24, epoch: 1, reset: false, hasMore: false,
                        nextBeforeSeq: null, nextBeforeAt: null, nextAfterSeq: null, nextAfterAt: null,
                        snapshotHeadSeq: 24, snapshotHeadAt: now + 23, readThroughRevision: 1 },
                } })
            }
            if (path === '/api/features') return route.fulfill({ json: { githubPrAwareness: { enabled: false, source: 'default' } } })
            return route.fulfill({ json: { machines: [], entries: [] } })
        })

        await page.goto(`/sessions/${sourceId}`)
        await expect(page.getByText(`Transcript for ${sourceId}, message 24`, { exact: true })).toBeVisible()
        await page.getByRole('button', { name: 'More actions', exact: true }).last().click()
        await page.getByRole('menuitem', { name: 'Archive', exact: true }).click()
        await page.getByRole('dialog').getByRole('button', { name: 'Archive', exact: true }).click()
        const toasts = page.locator('.hapi-toast-stack')
        await toasts.getByRole('button', { name: 'Reopen', exact: true }).click()
        await expect.poll(() => reopenRequested).toBe(true)
        const checkStatus = page.getByRole('button', { name: 'Check status', exact: true })
        if (scenario === 'status check without removal') {
            finishReopen()
            await expect(checkStatus).toBeVisible()
        }
        const transcript = page.locator('.chat-scroll-y')
        await transcript.hover()
        const beforeScroll = await transcript.evaluate(element => element.scrollTop)
        await page.mouse.wheel(0, -600)
        await expect.poll(() => transcript.evaluate(element => element.scrollTop)).toBeLessThan(beforeScroll)
        const scrollTop = await transcript.evaluate(element => element.scrollTop)
        expect(scrollTop).toBeGreaterThan(0)
        const removeSource = () => page.evaluate(sessionId => window.dispatchEvent(new CustomEvent('test:session-removed', {
            detail: JSON.stringify({ type: 'session-removed', sessionId, namespace: 'default' }),
        })), sourceId)
        if (scenario === 'removal before response') await removeSource()
        else if (scenario === 'status check without removal') await checkStatus.press('Enter')
        else finishReopen()
        if (!isMerge) {
            await expect(page.getByText(scenario === 'same ID then deletion' ? 'Session reopened' : 'Reopen status unknown', { exact: true })).toBeVisible()
            await expect(page.locator('[data-retained-transcript]')).toHaveCount(0)
            deleted = true
            await removeSource()
            await expect(page).toHaveURL(/\/sessions$/)
            await expect(page.locator('[data-retained-transcript]')).toHaveCount(0)
            return
        }
        const retained = page.locator('[data-retained-transcript]')
        await expect(retained.getByText(`Transcript for ${sourceId}, message 10`, { exact: true })).toBeVisible()
        await expect(retained.getByRole('button', { name: 'Send', exact: true })).toHaveCount(0)
        await expect(retained.getByRole('button', { name: 'More actions', exact: true })).toHaveCount(0)
        await expect.poll(() => transcript.evaluate(element => element.scrollTop)).toBe(scrollTop)
        if (scenario === 'removal before response') finishReopen()
        await expect(toasts.getByRole('link', { name: 'Enter session', exact: true })).toBeVisible()
        await expect(retained.getByText(`Transcript for ${sourceId}, message 10`, { exact: true })).toBeVisible()
        await expect(page).toHaveURL(new RegExp(`/sessions/${sourceId}$`))
        const enter = retained.getByRole('link', { name: 'Enter session', exact: true })
        await enter.click()
        await expect(page).toHaveURL(new RegExp(`/sessions/${targetId}$`))
        await expect(page.getByText(`Transcript for ${targetId}, message 24`, { exact: true })).toBeVisible()
        await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeVisible()
    })
}
