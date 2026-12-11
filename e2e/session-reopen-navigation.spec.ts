import { expect, test } from '@playwright/test'

test.use({ serviceWorkers: 'block', viewport: { width: 1440, height: 900 } })

for (const scenario of ['other chat', 'source chat', 'source chat after a lost response'] as const) {
    test(`sidebar reopen keeps the ${scenario} and scroll position`, async ({ page }) => {
        const selected = scenario !== 'other chat'
        const lostResponse = scenario === 'source chat after a lost response'
        const now = Date.now()
        const source = {
            id: 'source', namespace: 'default', seq: 1, createdAt: now, updatedAt: now, active: false,
            activeAt: now, metadataVersion: 1, agentStateVersion: 1, agentState: null, thinking: false,
            thinkingAt: 0, hasConversationContent: true, lastUserMessageAt: now - 24,
            metadata: { name: 'Archived chat', path: '/fixture', host: 'fixture', flavor: 'claude', lifecycleState: 'archived' },
            pendingRequests: [], pendingRequestKinds: [], pendingRequestsCount: 0,
        }
        const target = { ...source, id: 'target', active: true,
            metadata: { ...source.metadata, name: 'Reopened chat', lifecycleState: 'running' } }
        const other = { ...target, id: 'other', metadata: { ...target.metadata, name: 'Other chat' } }
        const rows = Array.from({ length: 45 }, (_, i) => ({ ...source, id: `row-${i}`,
            lastUserMessageAt: now - i - 1, metadata: { ...source.metadata, name: `Neighbor ${i}` } }))
        const current = selected ? source : other
        let merged = false
        let posts = 0
        let finish!: () => void
        const response = new Promise<void>(resolve => { finish = resolve })
        const payload = Buffer.from(JSON.stringify({ ns: 'default', exp: Math.floor(now / 1000) + 3600 })).toString('base64url')
        await page.addInitScript(target => {
            localStorage.setItem(`hapi_access_token::${location.origin}`, 'fixture-credential')
            localStorage.setItem('hapi-lang', 'en')
            localStorage.setItem('hapi-session-preview-limit', '50')
            class FixtureEvents {
                static readonly OPEN = 1
                readyState = FixtureEvents.OPEN
                onopen: (() => void) | null = null
                onmessage: ((event: MessageEvent<string>) => void) | null = null
                private receive = () => {
                    for (const data of [
                        { type: 'session-removed', sessionId: 'source', namespace: 'default' },
                        { type: 'session-added', sessionId: target.id, namespace: 'default', data: target },
                    ]) this.onmessage?.(new MessageEvent('message', { data: JSON.stringify(data) }))
                }
                constructor() {
                    window.addEventListener('test:remove-source', this.receive)
                    queueMicrotask(() => this.onopen?.())
                }
                close() { window.removeEventListener('test:remove-source', this.receive) }
            }
            window.EventSource = FixtureEvents as unknown as typeof EventSource
        }, target)
        await page.route(url => url.pathname.startsWith('/api/'), async route => {
            const { pathname: path } = new URL(route.request().url())
            if (path === '/api/auth') return route.fulfill({ json: { token: `fixture.${payload}.signature`, user: { id: 'fixture' } } })
            if (path === '/api/sessions') return route.fulfill({ json: { sessions: [merged ? target : source, other, ...rows] } })
            if (path === '/api/sessions/source/reopen') {
                posts += 1
                await response
                if (lostResponse) return route.fulfill({ status: 502, json: { error: 'Bad Gateway' } })
                return route.fulfill({ json: { ok: true, resumed: true, sessionId: target.id } })
            }
            const id = path.split('/')[3]
            if (path.endsWith('/messages')) {
                const messages = Array.from({ length: 24 }, (_, i) => ({ id: `${id}-${i}`, seq: i + 1,
                    localId: null, createdAt: now + i, invokedAt: now + i,
                    content: { role: 'user', content: { type: 'text', text: `Transcript ${id} ${i + 1}` } } }))
                return route.fulfill({ json: { messages, page: { direction: 'latest', epoch: 1, hasMore: false, snapshotHeadSeq: 24 } } })
            }
            if (path === `/api/sessions/${id}`) {
                const session = id === source.id ? (merged ? target : source) : id === target.id ? target : other
                return route.fulfill({ json: { session } })
            }
            if (path === '/api/features') return route.fulfill({ json: { githubPrAwareness: { enabled: false, source: 'default' } } })
            return route.fulfill({ json: { machines: [], entries: [] } })
        })

        await page.goto(`/sessions/${current.id}`)
        const transcript = page.getByText(`Transcript ${current.id} 24`, { exact: true })
        await expect(transcript).toBeVisible()
        const composer = page.getByTestId('rich-composer-input')
        if (selected) await composer.fill('Draft before reopen')
        const row = page.getByRole('button', { name: /Archived chat/ })
        await row.evaluate(element => element.scrollIntoView({ block: 'center' }))
        const sidebar = page.locator('.session-list-scrollbar-left')
        const anchor = page.getByRole('button', { name: /Neighbor 17\b/ })
        const before = (await anchor.boundingBox())!.y
        expect(await sidebar.evaluate(element => element.scrollTop)).toBeGreaterThan(0)
        await row.click({ button: 'right' })
        await page.getByRole('menuitem', { name: 'Reopen', exact: true }).click()
        await expect.poll(() => posts).toBe(1)
        try {
            await expect(page.getByText('Reopening…', { exact: true })).toBeVisible()
            if (lostResponse) {
                finish()
                await expect(page.getByText('Reopen status unknown', { exact: true })).toBeVisible()
            }
            merged = true
            await page.evaluate(() => window.dispatchEvent(new Event('test:remove-source')))
            await expect(row).toHaveCount(0)
            await expect(transcript).toBeVisible()
        } finally {
            finish()
        }
        if (!lostResponse) await expect(page.getByText('Session reopened', { exact: true })).toBeVisible()
        await expect(page).toHaveURL(new RegExp(`/sessions/${current.id}$`))
        await expect(transcript).toBeVisible()
        if (selected) await expect(composer).toHaveCount(0)
        await expect.poll(async () => Math.abs((await anchor.boundingBox())!.y - before)).toBeLessThan(3)
        if (lostResponse) {
            await expect(page.getByRole('link', { name: 'Enter session', exact: true })).toHaveCount(0)
            await page.getByRole('button', { name: /Reopened chat/ }).click()
            await expect(page).toHaveURL(/\/sessions\/target$/)
            return
        }
        await page.getByRole('link', { name: 'Enter session', exact: true }).click()
        await expect(page).toHaveURL(/\/sessions\/target$/)
        await expect(page.getByText('Transcript target 24', { exact: true })).toBeVisible()
        if (selected) await expect(composer).toHaveText('Draft before reopen')
    })
}
