import { expect, test } from '@playwright/test'

test.use({ serviceWorkers: 'block', viewport: { width: 1440, height: 900 } })

for (const scenario of [
    'other chat', 'same ID', 'merged chat', 'merged chat with new edits', 'merged chat without SSE',
    'header merge', 'header merge with new edits', 'header merge before a lost response',
    'merged chat after a lost response', 'merged chat after a lost response without SSE',
    'sidebar attachments', 'header attachments',
    'other chat after a lost response', 'other chat after a lost response without SSE',
    'other chat delayed merge after a lost response without SSE', 'other chat reordered projects',
    'header delayed merge after a lost response without SSE', 'other chat reconnect after a lost response without SSE',
    'header superseded merge before a lost response', 'header stale cache after a lost response without SSE',
    'other chat late redirect after a lost response without SSE',
    'other chat late redirect with failed verification after a lost response without SSE',
    'other chat late removal with failed verification after a lost response',
    'header slow attachments', 'other chat delayed merge after a lost response',
] as const) {
    test(`reopen preserves scroll and follows normal navigation for ${scenario}`, async ({ page }) => {
        const selected = !scenario.startsWith('other chat')
        const lateRemoval = scenario.includes('late removal')
        const withFiles = scenario.endsWith('attachments') || scenario.includes('late redirect') || lateRemoval
        const slowUpload = scenario === 'header slow attachments'
        const grouped = scenario === 'other chat reordered projects'
        const reconnect = scenario.includes('reconnect')
        const lateRedirect = scenario.includes('late redirect')
        const failedVerification = scenario.includes('failed verification')
        const lateMerge = scenario.includes('delayed merge') || reconnect || lateRedirect || lateRemoval
        const slowMerge = lateRemoval || (lateMerge && !selected && scenario.endsWith('without SSE'))
        const lostResponse = scenario.includes('lost response')
        const withoutSse = scenario.endsWith('without SSE')
        const editTarget = scenario.endsWith('with new edits')
        const fromHeader = scenario.startsWith('header')
        const redirectFirst = scenario.includes('before a lost response')
        const superseded = scenario.includes('superseded')
        const staleCache = scenario.includes('stale cache')
        const sameId = scenario === 'same ID'
        const now = Date.now()
        const source = {
            id: 'source', namespace: 'default', seq: 1, createdAt: now, updatedAt: now, active: false,
            activeAt: now, metadataVersion: 1, agentStateVersion: 1, agentState: null, thinking: false,
            thinkingAt: 0, hasConversationContent: true, lastUserMessageAt: now - 24,
            metadata: { name: 'Archived chat', path: '/fixture', host: 'fixture', flavor: 'claude', lifecycleState: 'archived' },
            pendingRequests: [], pendingRequestKinds: [], pendingRequestsCount: 0,
        }
        const target = { ...source, id: sameId ? source.id : 'target', active: true,
            metadata: { ...source.metadata, name: 'Reopened chat', lifecycleState: 'running' } }
        const other = { ...target, id: 'other', metadata: { ...target.metadata, name: 'Other chat' } }
        const rows = Array.from({ length: 45 }, (_, i) => ({ ...source, id: `row-${i}`,
            lastUserMessageAt: now - i - 1, metadata: { ...source.metadata, name: `Neighbor ${i}` } }))
        if (grouped) {
            other.metadata.path = '/other'
            for (const [i, row] of rows.entries()) {
                if (i < 20) row.metadata.path = '/before'
                if (i >= 24) row.metadata.path = '/after'
            }
        }
        const current = selected ? source : other
        const intermediate = { ...target, id: 'intermediate', metadata: { ...target.metadata, name: 'Intermediate' } }
        let firstMerge = superseded
        let reopened = false
        let posts = 0
        let finish!: () => void
        const response = new Promise<void>(resolve => { finish = resolve })
        let releaseUpload!: () => void
        const upload = new Promise<void>(resolve => { releaseUpload = resolve })
        let recoveryReads = 0
        const payload = Buffer.from(JSON.stringify({ ns: 'default', exp: Math.floor(now / 1000) + 3600 })).toString('base64url')
        if (staleCache) await page.addInitScript(() => {
            const fetch = window.fetch.bind(window)
            window.fetch = (input, init) => {
                if (init?.cache !== 'no-store') return fetch(input, init)
                const headers = new Headers(init.headers)
                headers.set('x-fixture-fresh', '1')
                return fetch(input, { ...init, headers })
            }
        })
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
                    for (const data of target.id === 'source' ? [
                        { type: 'session-updated', sessionId: target.id, namespace: 'default', data: target },
                    ] : [
                        { type: 'session-removed', sessionId: 'source', namespace: 'default' },
                        { type: 'session-added', sessionId: target.id, namespace: 'default', data: target },
                    ]) this.onmessage?.(new MessageEvent('message', { data: JSON.stringify(data) }))
                }
                private resync = () => this.onmessage?.(new MessageEvent('message', {
                    data: JSON.stringify({ type: 'connection-changed', data: { resume: 'reset' } }),
                }))
                constructor() {
                    window.addEventListener('test:resync', this.resync)
                    window.addEventListener('test:reopen', this.receive)
                    queueMicrotask(() => this.onopen?.())
                }
                close() {
                    window.removeEventListener('test:reopen', this.receive)
                    window.removeEventListener('test:resync', this.resync)
                }
            }
            window.EventSource = FixtureEvents as unknown as typeof EventSource
        }, target)
        await page.route(url => url.pathname.startsWith('/api/'), async route => {
            const { pathname: path } = new URL(route.request().url())
            if (path === '/api/auth') return route.fulfill({ json: { token: `fixture.${payload}.signature`, user: { id: 'fixture' } } })
            if (path === '/api/sessions') {
                const visible = reconnect && posts && !reopened ? [] : [reopened ? target : source]
                return route.fulfill({ json: { sessions: [...visible, other, ...rows] } })
            }
            if (path === '/api/sessions/source/reopen') {
                posts += 1
                await response
                if (lostResponse) return route.fulfill({ status: 502, json: { error: 'Bad Gateway' } })
                return route.fulfill({ json: { ok: true, resumed: true, sessionId: target.id } })
            }
            const id = path.split('/')[3]
            if (path.endsWith('/upload')) {
                if (slowUpload && route.request().postDataJSON().filename === 'target.txt') await upload
                return route.fulfill({ json: { success: true, path: `/uploads/${route.request().postDataJSON().filename}` } })
            }
            if (path.endsWith('/messages')) {
                const messages = Array.from({ length: 24 }, (_, i) => ({ id: `${id}-${i}`, seq: i + 1,
                    localId: null, createdAt: now + i, invokedAt: now + i,
                    content: { role: 'user', content: { type: 'text', text: `Transcript ${id} ${i + 1}` } } }))
                return route.fulfill({ json: { messages, page: { direction: 'latest', epoch: 1, hasMore: false, snapshotHeadSeq: 24 } } })
            }
            if (path === `/api/sessions/${id}`) {
                if (id === source.id && posts > 0) recoveryReads++
                if (failedVerification && id === source.id && recoveryReads === (lateRemoval ? 9 : 10)) {
                    return route.fulfill({ status: 502, json: { error: 'Bad Gateway' } })
                }
                if (staleCache && id === source.id && !route.request().headers()['x-fixture-fresh']) {
                    return route.fulfill({ json: { session: source } })
                }
                if (superseded && reopened && (id === source.id || id === intermediate.id)) {
                    return route.fulfill({ json: { session: firstMerge ? intermediate : target } })
                }
                const session = id === source.id ? (reopened ? target : source) : id === target.id ? target : other
                return route.fulfill({ json: { session } })
            }
            if (path === '/api/features') return route.fulfill({ json: { githubPrAwareness: { enabled: false, source: 'default' } } })
            return route.fulfill({ json: { machines: [], entries: [] } })
        })

        if (withFiles) {
            await page.goto('/sessions/other')
            await page.evaluate(sessionIds => new Promise<void>((resolve, reject) => {
                const request = indexedDB.open('hapi-composer-drafts', 1)
                request.onupgradeneeded = () => request.result.createObjectStore('attachments', { keyPath: 'sessionId' })
                request.onerror = () => reject(request.error)
                request.onsuccess = () => {
                    const db = request.result
                    const tx = db.transaction('attachments', 'readwrite')
                    for (const sessionId of sessionIds) {
                        const file = new File([sessionId], `${sessionId}.txt`, { type: 'text/plain' })
                        tx.objectStore('attachments').put({ sessionId, updatedAt: Date.now(), files: [
                            { id: sessionId, name: file.name, type: file.type, lastModified: file.lastModified, blob: file },
                        ] })
                    }
                    tx.oncomplete = () => { db.close(); resolve() }
                    tx.onabort = () => reject(tx.error)
                }
            }), fromHeader ? ['source', 'target'] : ['source'])
        }
        await page.goto(`/sessions/${source.id}`)
        const composer = page.getByTestId('rich-composer-input')
        await expect(page.getByText('Transcript source 24', { exact: true })).toBeVisible()
        await composer.fill('Draft before reopen')
        if (!selected) await page.getByRole('button', { name: /Other chat/ }).click()
        const transcript = page.getByText(`Transcript ${current.id} 24`, { exact: true })
        await expect(transcript).toBeVisible()
        const row = page.locator('.session-list-item[data-session-id="source"]')
        if (grouped) {
            await page.addStyleTag({ content: '.collapsible-panel { transition: none !important }' })
            for (const name of [/^before New session/, /^after New session/]) {
                const project = page.getByRole('button', { name })
                if (await project.getAttribute('aria-expanded') !== 'true') await project.click()
            }
            await page.getByRole('button', { name: /Neighbor 20\b/ }).evaluate(element => element.scrollIntoView())
        } else {
            await row.evaluate(element => element.scrollIntoView({ block: 'center' }))
        }
        const sidebar = page.locator('.session-list-scrollbar-left')
        const anchor = page.getByRole('button', { name: grouped ? /Neighbor 25\b/ : /Neighbor 17\b/ })
        const before = (await anchor.boundingBox())!.y
        expect(await sidebar.evaluate(element => element.scrollTop)).toBeGreaterThan(0)
        if (slowMerge) {
            await page.clock.install()
            await page.evaluate(() => sessionStorage.setItem('hapi.share.pendingTransferId',
                JSON.stringify({ sessionId: 'source', transferId: 'fixture' })))
        }
        if (fromHeader) await page.getByTitle('More actions', { exact: true }).last().click()
        else await row.click({ button: 'right' })
        await page.getByRole('menuitem', { name: 'Reopen', exact: true }).click()
        await expect.poll(() => posts).toBe(1)
        try {
            await expect(page.getByText('Reopening…', { exact: true })).toBeVisible()
            if (lostResponse && !redirectFirst) {
                reopened = !lateMerge && (withoutSse || !selected)
                finish()
                if (!reopened) await expect(page.getByText('Reopen status unknown', { exact: true })).toBeVisible()
                if (lateMerge) await expect.poll(() => recoveryReads).toBeGreaterThanOrEqual(1)
                if (slowMerge) {
                    if (reconnect) await expect(row).toHaveCount(0)
                    const delays = [1000, 4000, 15000]
                    if (reconnect || lateRedirect || lateRemoval) delays.push(20000, 25000, 45000, 70000)
                    for (const [index, delay] of delays.entries()) {
                        await page.clock.fastForward(delay + 100)
                        await expect.poll(() => recoveryReads).toBe(index + 2)
                    }
                }
            }
            if (reconnect) await page.clock.fastForward(310_000)
            if (slowMerge && !reconnect && !lateRedirect && !lateRemoval) {
                await page.clock.fastForward(20_100)
                await expect.poll(() => recoveryReads).toBe(5)
            }
            reopened = true
            if (reconnect) await page.evaluate(() => window.dispatchEvent(new Event('test:resync')))
            else if (lateRedirect) {
                await row.click()
                if (failedVerification) {
                    await expect.poll(() => recoveryReads).toBe(10)
                    await expect(page).toHaveURL(/\/sessions\/target$/)
                    await page.clock.fastForward(1100)
                }
            }
            else if (slowMerge && !lateRemoval) await page.clock.fastForward(25_100)
            if (!withoutSse) {
                await page.evaluate(() => window.dispatchEvent(new Event('test:reopen')))
                if (!sameId) await expect(row).toHaveCount(0)
                if (lateRemoval) {
                    await expect.poll(() => recoveryReads).toBe(9)
                    await page.clock.fastForward(1100)
                }
                if (selected && !sameId && (!lostResponse || redirectFirst)) {
                    await expect(page).toHaveURL(superseded ? /\/sessions\/intermediate$/ : /\/sessions\/target$/)
                    firstMerge = false
                    await expect(composer).toBeVisible()
                    if (withFiles && fromHeader) {
                        await expect(page.getByText('target.txt', { exact: true })).toBeVisible()
                        await composer.evaluate(input => {
                            const clipboardData = new DataTransfer()
                            clipboardData.items.add(new File(['new'], 'new.txt', { type: 'text/plain' }))
                            input.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }))
                        })
                        await expect(page.getByText('new.txt', { exact: true })).toBeVisible()
                    }
                    if (editTarget) await composer.fill('New edit')
                }
            }
        } finally {
            finish()
        }
        await expect(page.getByText('Session reopened', { exact: true })).toBeVisible()
        await expect(page.getByText('Reopen status unknown', { exact: true })).toHaveCount(0)
        if (!selected) await expect(page.getByRole('link', { name: 'Enter session', exact: true })).toBeVisible()
        if (lateRedirect) {
            await expect(page).toHaveURL(/\/sessions\/target$/)
            await expect(composer).toHaveText('Draft before reopen')
            await expect(page.getByText('source.txt', { exact: true })).toBeVisible()
            expect(posts).toBe(1)
            expect(recoveryReads).toBe(failedVerification ? 11 : 10)
            return
        }
        if (slowMerge) {
            const pending = await page.evaluate(() => sessionStorage.getItem('hapi.share.pendingTransferId'))
            expect(JSON.parse(pending!)).toEqual({ sessionId: 'target', transferId: 'fixture' })
        }
        const expectedId = selected ? target.id : other.id
        await expect(page).toHaveURL(new RegExp(`/sessions/${expectedId}$`))
        await expect(page.getByText(`Transcript ${expectedId} 24`, { exact: true })).toBeVisible()
        await expect(composer).toBeVisible()
        if (selected) {
            await expect(composer).toHaveText(editTarget ? 'New edit Draft before reopen' : 'Draft before reopen', { useInnerText: true })
        }
        await expect(row).toHaveCount(sameId ? 1 : 0)
        await expect(page.getByRole('button', { name: /Reopened chat/ })).toBeVisible()
        expect(posts).toBe(1)
        await expect.poll(async () => Math.abs((await anchor.boundingBox())!.y - before)).toBeLessThan(3)
        if (editTarget || fromHeader || lostResponse || withFiles) {
            if (selected) await page.getByRole('button', { name: /Other chat/ }).click()
            await expect(page).toHaveURL(/\/sessions\/other$/)
            releaseUpload()
            await page.getByRole('button', { name: /Reopened chat/ }).click()
            await expect(page).toHaveURL(/\/sessions\/target$/)
            if (withFiles) {
                await page.reload()
                await expect(page.getByText('source.txt', { exact: true })).toBeVisible()
                if (fromHeader) {
                    await expect(page.getByText('target.txt', { exact: true })).toBeVisible()
                    await expect(page.getByText('new.txt', { exact: true })).toBeVisible()
                }
            }
            await expect(composer).toHaveText(editTarget ? 'New edit Draft before reopen' : 'Draft before reopen', { useInnerText: true })
            if (lateRemoval) expect(recoveryReads).toBe(10)
            else if (slowMerge) expect(recoveryReads).toBe(reconnect ? 9 : 6)
            else if (lateMerge && !selected) expect(recoveryReads).toBe(2)
        }
        if (!selected && !lostResponse) {
            await page.getByRole('link', { name: 'Enter session', exact: true }).click()
            await expect(page).toHaveURL(/\/sessions\/target$/)
            await expect(page.getByText('Transcript target 24', { exact: true })).toBeVisible()
        }
    })
}
