import { describe, expect, it, spyOn } from 'bun:test'
import { Store } from '../store'
import type { EventPublisher } from './eventPublisher'
import { SessionCache } from './sessionCache'

function confirmedMetadata(machineId: string, sessionId: string) {
    return {
        path: '/tmp/project',
        host: 'localhost',
        flavor: 'dsh' as const,
        machineId,
        dshSessionId: sessionId,
        dshConfirmedNativeId: { machineId, sessionId }
    }
}

function setup() {
    const store = new Store(':memory:')
    const cache = new SessionCache(store, { emit() {} } as unknown as EventPublisher)
    return { store, cache }
}

async function waitForAttachmentMove(callCount: () => number): Promise<void> {
    for (let i = 0; i < 50 && callCount() === 0; i += 1) await Bun.sleep(10)
    expect(callCount()).toBeGreaterThan(0)
}

describe('DSH merge attachment-I/O race', () => {
    it('keeps the source row when it is reopened in place during attachment I/O', async () => {
        const { store, cache } = setup()
        const target = cache.getOrCreateSession('dsh-io-target', confirmedMetadata('m1', 'd1'), null, 'default')
        const source = cache.getOrCreateSession('dsh-io-source', confirmedMetadata('m1', 'd1'), null, 'default')
        cache.markSessionActive(target.id, 100)
        store.messages.addMessage(source.id, {
            role: 'user',
            content: { type: 'text', text: 'source transcript' }
        } as never)

        const created = store.scratchlist.create(source.id, 'note with attachment', {
            entryId: 'att-note',
            attachments: [{
                id: 'att-1',
                filename: 'clip.png',
                mimeType: 'image/png',
                size: 4,
                path: `hub://scratchlist/${source.id}/att-1-clip.png`
            }]
        })
        expect(created.outcome).toBe('created')

        let releaseGate!: () => void
        const gate = new Promise<void>((resolve) => { releaseGate = resolve })
        const storage = await import('../scratchlistAttachments/storage')
        const moveSpy = spyOn(storage, 'moveScratchlistAttachmentFilesForSession')
            .mockImplementation(async (_home, _ns, _from, _to, attachments) => {
                await gate
                return attachments
            })
        const cleanupSpy = spyOn(storage, 'deleteScratchlistSessionAttachmentDir').mockResolvedValue(undefined)

        const dedup = cache.deduplicateByAgentSessionId(source.id)
        await waitForAttachmentMove(() => moveSpy.mock.calls.length)

        // A reopen on the retained socket clears the confirmation while the
        // merge is suspended on disk I/O.
        const current = cache.getSession(source.id)!
        expect(cache.applySessionPatch(source.id, {
            metadata: {
                version: current.metadataVersion + 1,
                value: {
                    path: '/tmp/project',
                    host: 'localhost',
                    flavor: 'dsh',
                    machineId: 'm1',
                    dshSessionId: 'd1'
                } as never
            }
        })).toBe(true)

        releaseGate()
        await dedup
        moveSpy.mockRestore()
        cleanupSpy.mockRestore()

        expect(store.sessions.getSession(source.id)).not.toBeNull()
        expect(cache.getSession(source.id)).toBeDefined()
        expect(cache.getSession(source.id)?.metadata?.dshConfirmedNativeId).toBeUndefined()
        expect(cache.getSession(target.id)).toBeDefined()
        // The aborted merge leaves the source's transcript and scratchlist where they were.
        expect(store.messages.getMessages(source.id, 10).some((message) =>
            JSON.stringify(message).includes('source transcript'))).toBe(true)
        expect(store.messages.getMessages(target.id, 10).some((message) =>
            JSON.stringify(message).includes('source transcript'))).toBe(false)
        expect(store.scratchlist.list(source.id).map((entry) => entry.entryId)).toEqual(['att-note'])
        expect(store.scratchlist.list(target.id)).toEqual([])
    })
})

describe('DSH dedup active-candidate race', () => {
    it('skips a later candidate that heartbeats while an earlier merge is paused', async () => {
        const { store, cache } = setup()
        const target = cache.getOrCreateSession('dsh-active-target', confirmedMetadata('m1', 'd1'), null, 'default')
        const first = cache.getOrCreateSession('dsh-active-first', confirmedMetadata('m1', 'd1'), null, 'default')
        const later = cache.getOrCreateSession('dsh-active-later', confirmedMetadata('m1', 'd1'), null, 'default')
        cache.markSessionActive(target.id, 100)
        cache.getSession(first.id)!.updatedAt = 300
        cache.getSession(later.id)!.updatedAt = 100
        store.messages.addMessage(later.id, {
            role: 'user',
            content: { type: 'text', text: 'later transcript' }
        } as never)
        const created = store.scratchlist.create(first.id, 'note with attachment', {
            entryId: 'active-note',
            attachments: [{
                id: 'att-2',
                filename: 'clip.png',
                mimeType: 'image/png',
                size: 4,
                path: `hub://scratchlist/${first.id}/att-2-clip.png`
            }]
        })
        expect(created.outcome).toBe('created')

        let releaseGate!: () => void
        const gate = new Promise<void>((resolve) => { releaseGate = resolve })
        const storage = await import('../scratchlistAttachments/storage')
        const moveSpy = spyOn(storage, 'moveScratchlistAttachmentFilesForSession')
            .mockImplementation(async (_home, _ns, _from, _to, attachments) => {
                await gate
                return attachments
            })
        const cleanupSpy = spyOn(storage, 'deleteScratchlistSessionAttachmentDir').mockResolvedValue(undefined)
        const historySpy = spyOn(cache, 'mergeSessionHistory')

        const dedup = cache.deduplicateByAgentSessionId(first.id)
        await waitForAttachmentMove(() => moveSpy.mock.calls.length)

        cache.handleSessionAlive({ sid: later.id, time: Date.now() })
        expect(cache.getSession(later.id)?.active).toBe(true)

        releaseGate()
        await dedup

        expect(historySpy).not.toHaveBeenCalled()
        expect(store.messages.getMessages(later.id, 10).some((message) =>
            JSON.stringify(message).includes('later transcript'))).toBe(true)
        expect(cache.getSession(later.id)).toBeDefined()
        expect(cache.getSession(target.id)).toBeDefined()

        historySpy.mockRestore()
        moveSpy.mockRestore()
        cleanupSpy.mockRestore()
    })
})
