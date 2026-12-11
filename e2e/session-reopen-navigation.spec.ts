import { expect, test } from '@playwright/test'

test.use({ serviceWorkers: 'block', viewport: { width: 1440, height: 900 } })

test('merges a replacement draft saved in another tab after the destination was cached', async ({ page, context }) => {
    await page.goto('/e2e-fixtures/scratchlist-fixture.html')
    const otherTab = await context.newPage()
    await otherTab.goto('/e2e-fixtures/scratchlist-fixture.html')
    const attachmentModule = '/src/lib/composer-attachment-drafts.ts'
    const transferModule = '/src/lib/composer-draft-transfer.ts'
    await otherTab.evaluate(async attachmentModule => {
        const { moveDraftAttachments } = await import(attachmentModule) as typeof import('../web/src/lib/composer-attachment-drafts')
        await moveDraftAttachments('source', 'source', () => [{ id: 'source', file: new File(['source'], 'source.txt') }])
        await moveDraftAttachments('replacement', 'replacement', () =>
            ['deleted-in-other-tab', 'deleted-locally'].map(id => ({ id, file: new File([id], `${id}.txt`) })))
    }, attachmentModule)
    const cached = await page.evaluate(async attachmentModule => {
        const { getDraftAttachments, getRestoredUploadMetadata, saveDraftAttachments } = await import(attachmentModule) as typeof import('../web/src/lib/composer-attachment-drafts')
        const files = (await getDraftAttachments('replacement')).map(file => ({ ...getRestoredUploadMetadata(file)!, file }))
        // The composer still holds these restored files when this tab later saves.
        window.addEventListener('save-fixture-draft', () => {
            saveDraftAttachments('replacement', files.slice(0, 1), { observedIds: new Set(files.map(file => file.id)) })
        }, { once: true })
        return files.map(({ file }) => file.name)
    }, attachmentModule)
    expect(cached).toEqual(['deleted-in-other-tab.txt', 'deleted-locally.txt'])
    await otherTab.evaluate(async attachmentModule => {
        const { moveDraftAttachments } = await import(attachmentModule) as typeof import('../web/src/lib/composer-attachment-drafts')
        await moveDraftAttachments('replacement', 'replacement', () =>
            ['deleted-locally', 'newer'].map(id => ({ id, file: new File([id], `${id}.txt`) })))
    }, attachmentModule)

    await page.evaluate(async ({ attachmentModule, transferModule }) => {
        const { moveDraftAttachments } = await import(attachmentModule) as typeof import('../web/src/lib/composer-attachment-drafts')
        const { transferComposerDraft } = await import(transferModule) as typeof import('../web/src/lib/composer-draft-transfer')
        await transferComposerDraft('source', 'replacement', [], {
            preserveTargetAttachments: true,
            canCommit: () => true,
            readTargetAttachmentEdit: () => ({
                attachments: [{ id: 'local-pick', file: new File(['local'], 'local-pick.txt') }],
                removedIds: new Set(['deleted-locally']),
            }),
        })
        window.dispatchEvent(new Event('save-fixture-draft'))
        // Let the queued save settle before reloading the second tab.
        await moveDraftAttachments('replacement', 'probe', () => [], () => false).then(
            () => { throw new Error('Expected the probe move to be cancelled') },
            error => { if (error.message !== 'Draft replacement is no longer available') throw error },
        )
    }, { attachmentModule, transferModule })

    await otherTab.reload()
    const stored = await otherTab.evaluate(async attachmentModule => {
        const { getDraftAttachments } = await import(attachmentModule) as typeof import('../web/src/lib/composer-attachment-drafts')
        return {
            source: (await getDraftAttachments('source')).map(file => file.name),
            destination: (await getDraftAttachments('replacement')).map(file => file.name).sort(),
        }
    }, attachmentModule)
    expect(stored).toEqual({ source: [], destination: ['local-pick.txt', 'newer.txt', 'source.txt'] })
})

for (const outcome of ['commit', 'rollback', 'queued removal', 'two queued edits', 'clear after handoff starts'] as const) {
    test(`keeps newer source attachments across tabs during reopen (${outcome})`, async ({ page, context }) => {
        const fixture = '/e2e-fixtures/scratchlist-fixture.html'
        await page.goto(fixture)
        const otherTab = await context.newPage()
        await otherTab.goto(fixture)
        const attachmentModule = '/src/lib/composer-attachment-drafts.ts'
        const transferModule = '/src/lib/composer-draft-transfer.ts'
        const saveSource = (ids: string[]) => otherTab.evaluate(async ({ attachmentModule, ids }) => {
            const { moveDraftAttachments } = await import(attachmentModule) as typeof import('../web/src/lib/composer-attachment-drafts')
            await moveDraftAttachments('source', 'source', () => ids.map(id => ({
                id, file: new File([id], `${id}.txt`), path: `/uploads/${id}`, uploadSessionId: 'source',
            })))
        }, { attachmentModule, ids })
        await saveSource(['retained', 'removed-elsewhere', 'removed-here'])
        const cached = await page.evaluate(async ({ attachmentModule, transferModule, outcome }) => {
            const { getDraftAttachments, getRestoredUploadMetadata } = await import(attachmentModule) as typeof import('../web/src/lib/composer-attachment-drafts')
            const files = await getDraftAttachments('source')
            if (outcome !== 'commit' && outcome !== 'rollback') {
                const { persistInactiveComposerAttachments } = await import(transferModule) as typeof import('../web/src/lib/composer-draft-transfer')
                const file = files.find(file => file.name === 'removed-here.txt')!
                await persistInactiveComposerAttachments('source', '', [{ ...getRestoredUploadMetadata(file)!, file }])
            }
            return files.map(file => file.name)
        }, { attachmentModule, transferModule, outcome })
        expect(cached).toEqual(['retained.txt', 'removed-elsewhere.txt', 'removed-here.txt'])
        await saveSource(['retained', 'removed-here', 'newer'])

        const movedText = await page.evaluate(async ({ transferModule, outcome }) => {
            const { persistInactiveComposerAttachments, transferComposerDraft } = await import(transferModule) as typeof import('../web/src/lib/composer-draft-transfer')
            const draftsModule = '/src/lib/composer-drafts.ts'
            const { getDraft } = await import(draftsModule) as typeof import('../web/src/lib/composer-drafts')
            let checks = 0
            const localPick = { id: 'local', file: new File(['local'], 'local.txt') }
            const queued = outcome !== 'commit' && outcome !== 'rollback'
            const saves = []
            if (outcome === 'two queued edits' || outcome === 'clear after handoff starts') {
                saves.push(persistInactiveComposerAttachments('source', 'First edit', [
                    { id: 'removed-here', file: new File(['earlier'], 'removed-here.txt') },
                ]))
            }
            if (queued) saves.push(persistInactiveComposerAttachments('source', 'Second edit', [localPick]))
            const move = transferComposerDraft('source', 'replacement', [], {
                preserveTargetAttachments: true,
                canCommit: () => outcome !== 'rollback' || ++checks < 5,
                readSourceAttachmentEdit: queued ? undefined : () => ({
                    attachments: [localPick],
                    removedIds: new Set(['removed-here']),
                }),
            })
            if (outcome === 'clear after handoff starts') {
                saves.push(persistInactiveComposerAttachments('source', 'Final edit', []))
            }
            await move.then(
                () => { if (outcome === 'rollback') throw new Error('Expected the draft move to roll back') },
                error => { if (outcome !== 'rollback' || error.message !== 'Draft replacement is no longer available') throw error },
            )
            await Promise.all(saves)
            return getDraft('replacement')
        }, { transferModule, outcome })
        if (outcome === 'two queued edits') expect(movedText).toBe('Second edit')
        if (outcome === 'clear after handoff starts') expect(movedText).toBe('Final edit')

        await otherTab.reload()
        const stored = await otherTab.evaluate(async attachmentModule => {
            const { getDraftAttachments, getRestoredUploadMetadata } = await import(attachmentModule) as typeof import('../web/src/lib/composer-attachment-drafts')
            const read = async (id: string) => (await getDraftAttachments(id)).map(file => ({
                name: file.name, uploadSessionId: getRestoredUploadMetadata(file)?.uploadSessionId ?? null,
            })).sort((a, b) => a.name.localeCompare(b.name))
            return { source: await read('source'), replacement: await read('replacement') }
        }, attachmentModule)
        const retainedUploadSession = outcome === 'rollback' ? 'source' : null
        expect(stored[outcome === 'rollback' ? 'source' : 'replacement']).toEqual([
            ...(outcome === 'clear after handoff starts' ? [] : [{ name: 'local.txt', uploadSessionId: null }]),
            { name: 'newer.txt', uploadSessionId: retainedUploadSession },
            { name: 'retained.txt', uploadSessionId: retainedUploadSession },
        ])
        expect(stored[outcome === 'rollback' ? 'replacement' : 'source']).toEqual([])
    })
}

for (const outcome of [
    'commit', 'abort', 'remove after commit', 'unsaved replacement file', 'saved replacement draft',
    'replacement edited during handoff', 'replacement saved before commit', 'inactive replacement saved before commit',
    'target pick without a stored source (rollback)', 'target pick without a stored source (commit)',
] as const) {
    test(`keeps all existing attachment drafts at the retention cap (${outcome})`, async ({ page }) => {
        await page.goto('/e2e-fixtures/scratchlist-fixture.html')
        const result = await page.evaluate(async outcome => {
            const transferModule = '/src/lib/composer-draft-transfer.ts'
            const draftsModule = '/src/lib/composer-drafts.ts'
            const attachmentModule = '/src/lib/composer-attachment-drafts.ts'
            const { transferComposerDraft, persistInactiveComposerAttachments, setComposerDraftSnapshot, clearComposerDraftSnapshot } = await import(transferModule) as typeof import('../web/src/lib/composer-draft-transfer')
            const { saveDraft, getDraft } = await import(draftsModule) as typeof import('../web/src/lib/composer-drafts')
            const { getDraftAttachments, moveDraftAttachments, saveDraftAttachments } = await import(attachmentModule) as typeof import('../web/src/lib/composer-attachment-drafts')
            const db = await new Promise<IDBDatabase>((resolve, reject) => {
                const request = indexedDB.open('hapi-composer-drafts', 1)
                request.onupgradeneeded = () => request.result.createObjectStore('attachments', { keyPath: 'sessionId' })
                request.onsuccess = () => resolve(request.result)
                request.onerror = () => reject(request.error)
            })
            const sourceId = 'source'
            const targetId = 'replacement'
            const inactiveSave = outcome === 'inactive replacement saved before commit'
            const saveBeforeCommit = outcome === 'replacement saved before commit' || inactiveSave
            const editTarget = outcome === 'replacement edited during handoff' || saveBeforeCommit
            const hasSavedTarget = outcome === 'saved replacement draft' || editTarget
            const hasStoredSource = !outcome.startsWith('target pick without a stored source')
            const hasLiveTarget = outcome === 'saved replacement draft' || outcome === 'unsaved replacement file' || !hasStoredSource
            const kept = Array.from({ length: 50 - Number(hasSavedTarget) - Number(hasStoredSource) }, (_, index) => `keep-${index}`)
            await new Promise<void>((resolve, reject) => {
                const transaction = db.transaction('attachments', 'readwrite')
                const store = transaction.objectStore('attachments')
                for (const [index, sessionId] of [...kept, ...(hasStoredSource ? [sourceId] : []), ...(hasSavedTarget ? [targetId] : [])].entries()) {
                    store.put({ sessionId, updatedAt: sessionId === sourceId && outcome !== 'commit' ? 0 : index + 1,
                        files: [{ id: `${sessionId}-file`, name: `${sessionId}.txt`, type: 'text/plain', lastModified: 0, blob: new Blob([sessionId]) }] })
                }
                transaction.oncomplete = () => resolve()
                transaction.onerror = () => reject(transaction.error)
            })
            saveDraft(sourceId, 'Unsent draft')
            if (hasLiveTarget) {
                setComposerDraftSnapshot(targetId, 'Replacement draft', [{ id: 'live', file: new File(['live'], 'live.txt') }])
            }
            let aborted = false
            let checks = 0
            // Wait for the composer's own write before reading the durable result.
            let saved: Promise<void> | undefined
            const put = IDBObjectStore.prototype.put
            if (editTarget) {
                saved = new Promise(resolve => {
                    IDBObjectStore.prototype.put = function (value, key) {
                        if (value.sessionId === targetId && value.files.some((file: { id: string }) => file.id === 'new-pick')) {
                            this.transaction.addEventListener('complete', () => resolve(), { once: true })
                        }
                        return put.call(this, value, key)
                    }
                })
            }
            try {
                await transferComposerDraft(sourceId, targetId, [], {
                    preserveTargetAttachments: hasLiveTarget || editTarget,
                    // Reject the transaction's final check, or the first check after it commits.
                    canCommit: () => {
                        if (outcome === 'commit' || outcome === 'target pick without a stored source (commit)') return true
                        checks += 1
                        if (editTarget && checks === (inactiveSave ? 3 : 4)) {
                            const pick = { id: 'new-pick', file: new File(['edit'], 'new-pick.txt') }
                            if (inactiveSave) void persistInactiveComposerAttachments(targetId, '', [pick])
                            else saveDraftAttachments(targetId, [pick], { observedIds: new Set([`${targetId}-file`]) })
                        }
                        return saveBeforeCommit || checks < (outcome === 'abort' ? 4 : 5)
                    },
                })
            } catch (error) {
                if (!(error instanceof Error) || error.message !== 'Draft replacement is no longer available') throw error
                aborted = true
            }
            await saved
            IDBObjectStore.prototype.put = put
            if (!aborted) {
                // The reopen can finish before retention cleanup. Wait on the
                // target's write queue before checking the durable row count.
                await moveDraftAttachments(targetId, sourceId, () => [], () => false).then(
                    () => { throw new Error('Expected the probe move to be cancelled') },
                    error => { if (error.message !== 'Draft replacement is no longer available') throw error },
                )
            }
            const rows = await new Promise<Array<{ sessionId: string; files: Array<{ name: string }> }>>((resolve, reject) => {
                const transaction = db.transaction('attachments')
                const request = transaction.objectStore('attachments').getAll()
                transaction.oncomplete = () => resolve(request.result)
                transaction.onerror = () => reject(transaction.error)
            })
            db.close()
            const draftId = aborted ? sourceId : targetId
            const targetFiles = rows.find(row => row.sessionId === targetId)?.files.map(file => file.name)
            const cachedTargetFiles = (await getDraftAttachments(targetId)).map(file => file.name)
            const text = getDraft(draftId)
            let liveTargetFiles: string[] | undefined
            if (hasLiveTarget) {
                const probeId = 'live-target-probe'
                await transferComposerDraft(targetId, probeId)
                liveTargetFiles = (await getDraftAttachments(probeId)).map(file => file.name)
            }
            clearComposerDraftSnapshot(targetId)
            return { aborted, ids: rows.map(row => row.sessionId), names: rows.find(row => row.sessionId === draftId)?.files.map(file => file.name), text, targetFiles, cachedTargetFiles, liveTargetFiles }
        }, outcome)
        const saveBeforeCommit = outcome === 'replacement saved before commit' || outcome === 'inactive replacement saved before commit'
        const hasStoredSource = !outcome.startsWith('target pick without a stored source')
        const committed = outcome === 'commit' || outcome === 'target pick without a stored source (commit)' || saveBeforeCommit
        const expectedDraft = committed ? 'replacement' : 'source'
        const hasSavedTarget = outcome === 'saved replacement draft' || outcome === 'replacement edited during handoff' || saveBeforeCommit
        expect(result.aborted).toBe(!committed)
        const kept = Array.from({ length: 50 - Number(hasSavedTarget) - Number(hasStoredSource) }, (_, index) => `keep-${index}`)
        expect(result.ids.sort()).toEqual([
            ...kept.slice(committed && !hasStoredSource ? 1 : 0),
            ...(committed || hasStoredSource ? [expectedDraft] : []), ...(hasSavedTarget && !committed ? ['replacement'] : []),
        ].sort())
        const transferred = outcome === 'inactive replacement saved before commit' ? ['new-pick.txt', 'replacement.txt', 'source.txt']
            : saveBeforeCommit ? ['new-pick.txt', 'source.txt'] : hasStoredSource ? ['source.txt'] : committed ? ['live.txt'] : []
        expect(result.names?.sort() ?? []).toEqual(transferred)
        if (committed) expect(result.cachedTargetFiles.sort()).toEqual(transferred)
        expect(result.text).toBe('Unsent draft')
        if (outcome === 'saved replacement draft') expect(result.targetFiles).toEqual(['replacement.txt'])
        if (outcome === 'replacement edited during handoff') expect(result.targetFiles).toEqual(['new-pick.txt'])
        if (outcome === 'saved replacement draft' || outcome === 'unsaved replacement file') expect(result.liveTargetFiles).toEqual(['live.txt'])
    })
}

for (const scenario of [
    'removal before response', 'response without removal', 'status check without removal', 'same ID then deletion',
    'unconfirmed reopen then deletion', 'removal before lost response', 'retained search',
    'dismissed sidebar recovery', 'retained archive guidance', 'full-pane Files reopen', 'full-pane Files recovery',
    'unselected sidebar recovery', 'background reopen in full-pane Files', 'background reopen in split Files',
    'select source during sidebar reopen', 'background reopen in file preview', 'background reopen in terminal',
    'chat header reopen', 'chat header recovery',
    'replacement changes during background reopen in Files',
    'remote merge after definitive reopen failure',
] as const) {
    test(`keeps the selected view during reopen (${scenario})`, async ({ page }) => {
        const sourceId = 'original-chat'
        const targetId = 'replacement-chat'
        const finalId = 'confirmed-replacement-chat'
        const now = Date.now()
        const source = {
            id: sourceId, namespace: 'default', seq: 1, createdAt: now, updatedAt: now, active: true,
            activeAt: now, metadataVersion: 1, agentStateVersion: 1, agentState: null,
            thinking: false, thinkingAt: 0, hasConversationContent: true, lastUserMessageAt: now,
            metadata: { name: 'Original chat', path: '/fixture', host: 'fixture', flavor: 'claude', lifecycleState: 'running' },
            pendingRequests: [], pendingRequestKinds: [], pendingRequestsCount: 0,
        }
        const replacement = { ...source, id: targetId, metadata: { ...source.metadata, name: 'Replacement chat' } }
        const finalReplacement = { ...replacement, id: finalId, metadata: { ...replacement.metadata, name: 'Confirmed replacement' } }
        const other = { ...source, id: 'other-chat', metadata: { ...source.metadata, name: 'Other chat' } }
        let merged = false
        let deleted = false
        let reopenRequests = 0
        let freshReads = 0
        let contextReads = 0
        let aliasReads = 0
        const unselectedRecovery = scenario === 'unselected sidebar recovery'
        const selectDuringReopen = scenario === 'select source during sidebar reopen'
        const sidebarRecovery = scenario === 'dismissed sidebar recovery' || unselectedRecovery || selectDuringReopen
        const lostResponse = scenario === 'removal before lost response' || (sidebarRecovery && !selectDuringReopen)
        const retainedSearch = scenario === 'retained search'
        const filesRecovery = scenario === 'full-pane Files recovery'
        const filesReopen = scenario === 'full-pane Files reopen' || filesRecovery
        const filePreview = scenario === 'background reopen in file preview'
        const terminalReopen = scenario === 'background reopen in terminal'
        const chatHeaderRecovery = scenario === 'chat header recovery'
        const chatHeaderReopen = scenario === 'chat header reopen' || chatHeaderRecovery
        const replacementChanges = scenario === 'replacement changes during background reopen in Files'
        const remoteMergeAfterFailure = scenario === 'remote merge after definitive reopen failure'
        const backgroundFiles = scenario === 'background reopen in full-pane Files' || scenario === 'background reopen in split Files' || filePreview || replacementChanges
        const removeBeforeResponse = scenario === 'removal before response' || lostResponse || filesReopen || selectDuringReopen || chatHeaderReopen
        const isMerge = removeBeforeResponse || retainedSearch || backgroundFiles || terminalReopen || scenario === 'retained archive guidance'
            || scenario === 'response without removal' || scenario === 'status check without removal'
        if (filesReopen) {
            await page.setViewportSize({ width: 390, height: 844 })
            source.active = false
            source.metadata.lifecycleState = 'archived'
        } else if (scenario === 'background reopen in full-pane Files') {
            await page.setViewportSize({ width: 390, height: 844 })
        }
        const firstMatch = `${sourceId}-message-15`
        const secondMatch = `${sourceId}-message-9`
        const makeMessages = (id: string) => Array.from({ length: 24 }, (_, index) => ({ id: `${id}-message-${index}`, seq: index + 1,
            localId: null, createdAt: now + index, invokedAt: now + index,
            content: { role: 'user', content: { type: 'text', text: `Transcript for ${id}, message ${index + 1}` } } }))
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
            const { pathname: path, searchParams } = new URL(route.request().url())
            if (path === '/api/auth') return route.fulfill({ json: { token: `fixture.${payload}.signature`, user: { id: 'fixture' } } })
            if (path === '/api/events') return route.fulfill({ contentType: 'text/event-stream', body: ': heartbeat\n\n' })
            if (path === '/api/sessions') return route.fulfill({ json: {
                sessions: deleted ? [] : [merged && !selectDuringReopen ? replacement : source,
                    ...(unselectedRecovery || selectDuringReopen ? [other] : [])],
            } })
            if (path === `/api/sessions/${sourceId}/archive`) {
                source.active = false
                source.metadata.lifecycleState = 'archived'
                source.metadataVersion += 1
                return route.fulfill({ json: { ok: true } })
            }
            if (path === `/api/sessions/${sourceId}/reopen`) {
                reopenRequests += 1
                merged = isMerge && !selectDuringReopen
                await reopenResponse
                if (remoteMergeAfterFailure) return route.fulfill({ status: 503, json: { code: 'no_machine_online' } })
                if (lostResponse || filesRecovery || chatHeaderRecovery || scenario === 'unconfirmed reopen then deletion' || scenario === 'status check without removal') return route.abort('failed')
                return route.fulfill({ json: { ok: true, resumed: true, sessionId: isMerge ? targetId : sourceId } })
            }
            if (path === `/api/sessions/${sourceId}`) {
                if (searchParams.has('reopenStatus')) {
                    freshReads += 1
                    if (replacementChanges) return route.fulfill({ json: { session: finalReplacement } })
                }
                if (deleted) return route.fulfill({ status: 404, json: { error: 'Session not found' } })
                if (merged) aliasReads += 1
                return route.fulfill({ json: { session: merged ? replacement : source } })
            }
            if (path === `/api/sessions/${targetId}`) return route.fulfill({ json: { session: replacementChanges ? finalReplacement : replacement } })
            if (path === `/api/sessions/${finalId}`) return route.fulfill({ json: { session: finalReplacement } })
            if (path === `/api/sessions/${other.id}`) return route.fulfill({ json: { session: other } })
            if (filePreview && path.endsWith('/git-status')) return route.fulfill({ json: {
                success: true, stdout: '# branch.head main\n1 M. N... 100644 100644 100644 abc def example.txt\n',
            } })
            if (filePreview && path.endsWith('/git-diff-numstat')) return route.fulfill({ json: {
                success: true, stdout: searchParams.get('staged') === 'true' ? '1\t1\texample.txt\n' : '',
            } })
            if (filePreview && path.endsWith('/git-diff-file')) return route.fulfill({ json: {
                success: true, stdout: 'diff --git a/example.txt b/example.txt\n--- a/example.txt\n+++ b/example.txt\n@@ -1 +1 @@\n-old\n+preview text\n', stderr: '',
            } })
            if (filePreview && path.endsWith('/file')) return route.fulfill({ json: { success: true, content: 'preview text' } })
            if (path === `/api/sessions/${sourceId}/content-search`) return route.fulfill({ json: {
                matches: [firstMatch, 'older-message-outside-window', secondMatch].map((messageId, index) => ({
                    messageId, seq: index + 1, role: 'user', createdAt: now, snippet: 'Transcript', truncated: false,
                })), total: 3, hasPotentiallyIncompleteResults: false,
            } })
            if (path.endsWith('/context')) {
                contextReads += 1
                return route.fulfill({ json: {
                    messages: makeMessages(sourceId), targetMessageId: path.split('/')[5],
                    page: { epoch: 1, hasMore: true, nextBeforeSeq: 1, nextBeforeAt: now, snapshotHeadSeq: 24, snapshotHeadAt: now + 23 },
                } })
            }
            if (path.endsWith('/messages')) {
                const id = path.split('/')[3]
                return route.fulfill({ json: {
                    messages: makeMessages(id),
                    page: { direction: 'latest', limit: 24, epoch: 1, reset: false, hasMore: false,
                        nextBeforeSeq: null, nextBeforeAt: null, nextAfterSeq: null, nextAfterAt: null,
                        snapshotHeadSeq: 24, snapshotHeadAt: now + 23, readThroughRevision: 1 },
                } })
            }
            if (path === '/api/features') return route.fulfill({ json: { githubPrAwareness: { enabled: false, source: 'default' } } })
            return route.fulfill({ json: { machines: [], entries: [] } })
        })

        const removeSession = (id: string) => page.evaluate(sessionId => window.dispatchEvent(new CustomEvent('test:session-removed', {
            detail: JSON.stringify({ type: 'session-removed', sessionId, namespace: 'default' }),
        })), id)
        const removeSource = () => removeSession(sourceId)
        if (terminalReopen) {
            await page.route('**/socket.io/**', route => route.abort())
            source.active = false
            source.metadata.lifecycleState = 'archived'
            await page.goto(`/sessions/${sourceId}/terminal`)
            const inactive = page.getByText('Session is inactive. Terminal is unavailable.', { exact: true })
            await expect(inactive).toBeVisible()
            const xterm = page.locator('.xterm')
            await expect(xterm).toBeVisible()
            await xterm.evaluate(element => { element.setAttribute('data-test-original-terminal', 'true') })
            const sourceRow = page.locator(`[data-session-row-id="${sourceId}"]`).getByRole('button', { name: /Original chat/ })
            await expect(async () => {
                await sourceRow.click({ button: 'right', timeout: 1000 })
                await page.getByRole('menuitem', { name: 'Reopen', exact: true }).press('Enter', { timeout: 1000 })
            }).toPass({ timeout: 5000 })
            await expect.poll(() => reopenRequests).toBe(1)
            await removeSource()
            await expect.poll(() => aliasReads).toBeGreaterThan(0)
            finishReopen()
            const enter = page.locator('.hapi-toast-stack').getByRole('link', { name: 'Enter session', exact: true })
            await expect(enter).toBeVisible()
            await expect(page).toHaveURL(new RegExp(`/sessions/${sourceId}/terminal$`))
            await expect(xterm).toHaveAttribute('data-test-original-terminal', 'true')
            await expect(inactive).toBeVisible()
            await enter.click()
            await expect(page).toHaveURL(new RegExp(`/sessions/${targetId}/terminal$`))
            return
        }
        if (filesReopen) {
            await page.goto(`/sessions/${sourceId}/files`)
            await expect(page.getByPlaceholder('Search files')).toBeVisible()
            await page.getByRole('button', { name: 'More actions', exact: true }).click()
            await page.getByRole('menuitem', { name: 'Reopen', exact: true }).click()
            await expect.poll(() => reopenRequests).toBe(1)
            await removeSource()
            await expect.poll(() => aliasReads).toBeGreaterThan(0)
            await expect(page.getByRole('button', { name: 'More actions', exact: true })).toHaveCount(0)
            await expect(page).toHaveURL(new RegExp(`/sessions/${sourceId}/files$`))
            await expect(page.getByPlaceholder('Search files')).toBeVisible()
            finishReopen()
            if (filesRecovery) {
                await page.getByRole('button', { name: 'Check status', exact: true }).click()
                await expect.poll(() => freshReads).toBe(1)
                expect(reopenRequests).toBe(1)
            }
            await expect(page).toHaveURL(new RegExp(`/sessions/${targetId}/files$`))
            await expect(page.getByPlaceholder('Search files')).toBeVisible()
            return
        }

        await page.goto(`/sessions/${sourceId}${retainedSearch ? `?messageId=${firstMatch}&messageQuery=Transcript` : ''}`)
        await expect(page.getByText(`Transcript for ${sourceId}, message 24`, { exact: true })).toBeVisible()
        const searchNavigation = page.getByTestId('search-match-navigation')
        const highlight = page.locator('[data-hapi-source-search-match="true"]')
        if (retainedSearch) {
            await expect(highlight).toHaveAttribute('data-hapi-source-message-id', firstMatch)
            await expect(searchNavigation).toContainText('1/3')
        }
        const draft = 'Unsent draft from the original chat'
        const composer = page.getByTestId('rich-composer-input')
        if (lostResponse || chatHeaderReopen || replacementChanges) await composer.fill(draft)
        await page.getByRole('button', { name: 'More actions', exact: true }).last().click()
        await page.getByRole('menuitem', { name: 'Archive', exact: true }).click()
        await page.getByRole('dialog').getByRole('button', { name: 'Archive', exact: true }).click()
        const toasts = page.locator('.hapi-toast-stack')
        await expect(toasts.getByRole('button', { name: 'Reopen', exact: true })).toBeVisible()
        if (remoteMergeAfterFailure) {
            await toasts.getByRole('button', { name: 'Reopen', exact: true }).click()
            await expect.poll(() => reopenRequests).toBe(1)
            finishReopen()
            await expect(page.getByText('Bring the HAPI runner online, then try again.', { exact: true })).toBeVisible()
            merged = true
            await removeSource()
            await expect(page).toHaveURL(new RegExp(`/sessions/${targetId}$`))
            await expect(page.getByText(`Transcript for ${targetId}, message 24`, { exact: true })).toBeVisible()
            return
        }
        if (chatHeaderReopen) {
            const originalUrl = new RegExp(`/sessions/${sourceId}$`)
            await page.getByRole('button', { name: 'More actions', exact: true }).last().click()
            await page.getByRole('menuitem', { name: 'Reopen', exact: true }).click()
            await expect.poll(() => reopenRequests).toBe(1)
            await removeSource()
            await expect.poll(() => aliasReads).toBeGreaterThan(0)
            const retained = page.locator('[data-retained-transcript]')
            await expect(retained.getByText(`Transcript for ${sourceId}, message 24`, { exact: true })).toBeVisible()
            await expect(page).toHaveURL(originalUrl)
            await expect(composer).toHaveCount(0)
            await expect(retained.getByRole('link', { name: 'Enter session', exact: true })).toHaveCount(0)
            finishReopen()

            if (chatHeaderRecovery) {
                const check = retained.getByRole('button', { name: 'Check status', exact: true })
                await expect(check).toBeVisible()
                await expect(page).toHaveURL(originalUrl)
                await check.click()
                await expect.poll(() => freshReads).toBe(1)
                expect(reopenRequests).toBe(1)
            }
            await expect(page).toHaveURL(new RegExp(`/sessions/${targetId}$`))
            await expect(composer).toHaveText(draft)
            return
        }
        if (backgroundFiles) {
            await page.getByRole('button', { name: 'Files', exact: true }).click()
            await expect(page).toHaveURL(new RegExp(`/sessions/${sourceId}/files$`))
            const filesSearch = page.getByPlaceholder('Search files')
            await expect(filesSearch).toBeVisible()
            if (filePreview) {
                await expect(page.getByText('example.txt', { exact: true })).toBeVisible()
                await page.getByText('example.txt', { exact: true }).click()
                await expect(page).toHaveURL(new RegExp(`/sessions/${sourceId}/file\\?`))
                const search = new URL(page.url()).searchParams
                const diff = page.getByText(/\+preview text/)
                await expect(diff).toBeVisible()
                await toasts.getByRole('button', { name: 'Reopen', exact: true }).click()
                await expect.poll(() => reopenRequests).toBe(1)
                finishReopen()
                const enter = toasts.getByRole('link', { name: 'Enter session', exact: true })
                await expect(enter).toBeVisible()
                await expect(diff).toBeVisible()
                await expect(page).toHaveURL(new RegExp(`/sessions/${sourceId}/file\\?`))
                await enter.click()
                await expect(page).toHaveURL(new RegExp(`/sessions/${targetId}/file\\?`))
                expect(new URL(page.url()).searchParams.get('path')).toBe(search.get('path'))
                expect(new URL(page.url()).searchParams.get('staged')).toBe('true')
                await expect(diff).toBeVisible()
                return
            }
            await toasts.getByRole('button', { name: 'Reopen', exact: true }).click()
            await expect.poll(() => reopenRequests).toBe(1)
            if (replacementChanges) {
                await removeSource()
                await expect.poll(() => aliasReads).toBeGreaterThan(0)
                await expect(page.locator('[data-retained-transcript]')).toBeVisible()
                await removeSession(targetId)
            }
            finishReopen()
            const expectedId = replacementChanges ? finalId : targetId
            const result = toasts.getByRole('link', { name: 'Enter session', exact: true })
            await expect(result).toBeVisible()
            await expect(result).toHaveAttribute('href', `/sessions/${expectedId}/files`)
            await expect(page).toHaveURL(new RegExp(`/sessions/${sourceId}/files$`))
            await expect(filesSearch).toBeVisible()
            const enter = page.getByRole('link', { name: 'Enter session', exact: true }).and(page.locator('a:not(.hapi-toast-stack a)'))
            await expect(enter).toHaveAttribute('href', `/sessions/${expectedId}/files`)
            await enter.click()
            await expect(page).toHaveURL(new RegExp(`/sessions/${expectedId}/files$`))
            await expect(filesSearch).toBeVisible()
            if (replacementChanges) await expect(composer).toHaveText(draft)
            return
        }
        if (scenario === 'retained archive guidance') {
            await expect(page.getByText('This session is archived. Send a message to reopen it.', { exact: true })).toBeVisible()
        }
        const sourceRow = page.locator(`[data-session-row-id="${sourceId}"]`)
        if (sidebarRecovery) {
            if (unselectedRecovery || selectDuringReopen) await page.getByRole('button', { name: /Other chat/ }).click()
            await sourceRow.getByRole('button', { name: /Original chat/ }).click({ button: 'right' })
            await page.getByRole('menuitem', { name: 'Reopen', exact: true }).click()
        } else {
            await toasts.getByRole('button', { name: 'Reopen', exact: true }).click()
        }
        await expect.poll(() => reopenRequests).toBe(1)
        if (selectDuringReopen) {
            await sourceRow.getByRole('button', { name: /Original chat/ }).click()
            await expect(page.getByText(`Transcript for ${sourceId}, message 24`, { exact: true })).toBeVisible()
            merged = true
        }
        if (unselectedRecovery) {
            await removeSource()
            finishReopen()
            const notice = toasts.getByRole('status').filter({ hasText: 'Reopen status unknown' })
            await notice.getByRole('button', { name: 'Dismiss', exact: true }).click()
            await expect(notice).toHaveCount(0)
            await expect(sourceRow).toHaveCount(0)
            await expect(page.locator('[data-retained-transcript]')).toHaveCount(0)
            const compact = page.getByRole('button', { name: 'Show reopen status' })
            await expect(compact).toBeFocused()
            await compact.press('Enter')
            const check = notice.getByRole('button', { name: 'Check status', exact: true })
            await expect(check).toBeFocused()
            await check.press('Enter')
            await expect.poll(() => freshReads).toBe(1)
            expect(reopenRequests).toBe(1)
            await expect(page).toHaveURL(new RegExp(`/sessions/${other.id}$`))
            await toasts.getByRole('link', { name: 'Enter session', exact: true }).click()
            await expect(page).toHaveURL(new RegExp(`/sessions/${targetId}$`))
            await expect(composer).toHaveText(draft)
            return
        }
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
        if (removeBeforeResponse) await removeSource()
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
        if (removeBeforeResponse) finishReopen()
        if (scenario === 'retained archive guidance') {
            await expect(toasts.getByRole('link', { name: 'Enter session', exact: true })).toBeVisible()
            await expect(retained.getByText('This session is archived. Send a message to reopen it.', { exact: true })).toHaveCount(0)
        }
        if (lostResponse) {
            if (sidebarRecovery) {
                const notice = toasts.getByRole('status').filter({ hasText: 'Reopen status unknown' })
                await expect(notice.getByRole('button', { name: 'Check status', exact: true })).toBeVisible()
                await notice.getByRole('button', { name: 'Dismiss', exact: true }).click()
                await expect(notice).toHaveCount(0)
            }
            const retainedCheck = retained.getByRole('button', { name: 'Check status', exact: true })
            await expect(retainedCheck).toBeVisible()
            await expect(retained.getByRole('link', { name: 'Enter session', exact: true })).toHaveCount(0)
            await expect(sourceRow).toHaveCount(0)
            await retainedCheck.press('Enter')
            await expect.poll(() => freshReads).toBe(1)
            expect(reopenRequests).toBe(1)
            await expect(retained.getByRole('button', { name: 'Checking status…', exact: true })).toHaveCount(0)
            await expect(retained.getByRole('link', { name: 'Enter session', exact: true })).toBeFocused()
        }
        await expect(toasts.getByRole('link', { name: 'Enter session', exact: true })).toBeVisible()
        await expect(retained.getByText(`Transcript for ${sourceId}, message 10`, { exact: true })).toBeVisible()
        await expect(page).toHaveURL(new RegExp(`/sessions/${sourceId}$`))
        if (retainedSearch) {
            const priorContextReads = contextReads
            await expect(searchNavigation).toContainText('1/2')
            await searchNavigation.getByRole('button', { name: 'Next match' }).click()
            await expect(highlight).toHaveAttribute('data-hapi-source-message-id', secondMatch)
            await expect(searchNavigation).toContainText('2/2')
            await searchNavigation.getByRole('button', { name: 'Previous match' }).click()
            await expect(highlight).toHaveAttribute('data-hapi-source-message-id', firstMatch)
            expect(contextReads).toBe(priorContextReads)
        }
        const enter = retained.getByRole('link', { name: 'Enter session', exact: true })
        await enter.click()
        await expect(page).toHaveURL(new RegExp(`/sessions/${targetId}$`))
        await expect(page.getByText(`Transcript for ${targetId}, message 24`, { exact: true })).toBeVisible()
        await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeVisible()
        if (lostResponse) await expect(composer).toHaveText(draft)
    })
}
