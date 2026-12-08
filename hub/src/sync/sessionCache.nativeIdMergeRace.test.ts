import { describe, expect, it, spyOn } from 'bun:test'
import { Store } from '../store'
import type { EventPublisher } from './eventPublisher'
import { SessionCache } from './sessionCache'

function claudeMetadata(claudeSessionId: string) {
    return {
        path: '/tmp/project',
        host: 'localhost',
        flavor: 'claude' as const,
        machineId: 'm1',
        claudeSessionId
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

describe('raw native id merge attachment-I/O race', () => {
    it('keeps a later donor when the target rotates its native id during attachment I/O', async () => {
        const { store, cache } = setup()
        const target = cache.getOrCreateSession('claude-io-target', claudeMetadata('c1'), null, 'default')
        const first = cache.getOrCreateSession('claude-io-first', claudeMetadata('c1'), null, 'default')
        const later = cache.getOrCreateSession('claude-io-later', claudeMetadata('c1'), null, 'default')
        cache.markSessionActive(target.id, 100)
        // Pin the merge order: active target, then the first donor, then the
        // donor that must survive once the target's identity has changed.
        cache.getSession(first.id)!.updatedAt = 300
        cache.getSession(later.id)!.updatedAt = 100
        store.messages.addMessage(later.id, {
            role: 'user',
            content: { type: 'text', text: 'later transcript' }
        } as never)
        const created = store.scratchlist.create(first.id, 'note with attachment', {
            entryId: 'claude-note',
            attachments: [{
                id: 'att-claude',
                filename: 'clip.png',
                mimeType: 'image/png',
                size: 4,
                path: `hub://scratchlist/${first.id}/att-claude-clip.png`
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

        const dedup = cache.deduplicateByAgentSessionId(first.id)
        await waitForAttachmentMove(() => moveSpy.mock.calls.length)

        // The live target publishes a rotated Claude id while the first
        // donor's attachments are still moving: the write lands in the store,
        // then in the cached row.
        const stored = store.sessions.getSessionByNamespace(target.id, 'default')!
        const written = store.sessions.updateSessionMetadata(target.id, claudeMetadata('c2'), stored.metadataVersion, 'default')
        expect(written.result).toBe('success')
        if (written.result !== 'success') return
        expect(cache.applySessionPatch(target.id, {
            metadata: { version: written.version, value: written.value as never }
        })).toBe(true)

        releaseGate()
        await dedup
        moveSpy.mockRestore()
        cleanupSpy.mockRestore()

        expect(cache.getSession(later.id)).toBeDefined()
        expect(store.sessions.getSession(later.id)).not.toBeNull()
        expect(cache.getSession(later.id)?.metadata?.claudeSessionId).toBe('c1')
        expect(store.messages.getMessages(later.id, 10).some((message) =>
            JSON.stringify(message).includes('later transcript'))).toBe(true)
        expect(cache.getSession(target.id)?.metadata?.claudeSessionId).toBe('c2')
    })
})
