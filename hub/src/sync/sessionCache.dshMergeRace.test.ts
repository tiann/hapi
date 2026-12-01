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
    })
})
