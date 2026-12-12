import { describe, expect, it, spyOn } from 'bun:test'
import { resolveNativeIdDedupIdentity } from '@hapi/protocol'
import type { SyncEvent } from '@hapi/protocol/types'
import { Store } from '../store'
import { RpcRegistry } from '../socket/rpcRegistry'
import type { EventPublisher } from './eventPublisher'
import { SessionCache } from './sessionCache'
import { SyncEngine } from './syncEngine'

function claudeMetadata(claudeSessionId: string, name?: string) {
    return {
        path: '/tmp/project',
        host: 'localhost',
        flavor: 'claude' as const,
        machineId: 'm1',
        claudeSessionId,
        ...(name ? { name } : {})
    }
}

function setup(events?: SyncEvent[]) {
    const store = new Store(':memory:')
    const cache = new SessionCache(store, {
        emit(event: SyncEvent) {
            events?.push(event)
        }
    } as unknown as EventPublisher)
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

    it('keeps a donor that becomes active during attachment I/O', async () => {
        const { store, cache } = setup()
        const target = cache.getOrCreateSession('claude-active-target', claudeMetadata('c1'), null, 'default')
        const donor = cache.getOrCreateSession('claude-active-donor', claudeMetadata('c1'), null, 'default')
        cache.markSessionActive(target.id, 100)
        store.messages.addMessage(donor.id, {
            role: 'user',
            content: { type: 'text', text: 'transcript moved before attachment I/O' }
        } as never)

        const created = store.scratchlist.create(donor.id, 'note with attachment', {
            entryId: 'claude-active-note',
            attachments: [{
                id: 'att-active',
                filename: 'clip.png',
                mimeType: 'image/png',
                size: 4,
                path: `hub://scratchlist/${donor.id}/att-active-clip.png`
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

        const dedup = cache.deduplicateByAgentSessionId(donor.id)
        await waitForAttachmentMove(() => moveSpy.mock.calls.length)

        cache.markSessionActive(donor.id, Date.now())
        store.messages.addMessage(donor.id, {
            role: 'user',
            content: { type: 'text', text: 'message written after activation' }
        } as never)

        releaseGate()
        await dedup
        moveSpy.mockRestore()
        cleanupSpy.mockRestore()

        expect(store.sessions.getSessionByNamespace(donor.id, 'default')).not.toBeNull()
        expect(cache.getSession(donor.id)).toBeDefined()
        expect(cache.getSession(donor.id)?.active).toBe(true)
        expect(store.messages.getMessages(donor.id, 10).some((message) =>
            JSON.stringify(message).includes('message written after activation'))).toBe(true)
        // The aborted merge leaves the donor's transcript where it was.
        expect(store.messages.getMessages(donor.id, 10).some((message) =>
            JSON.stringify(message).includes('transcript moved before attachment I/O'))).toBe(true)
        expect(store.messages.getMessages(target.id, 10).some((message) =>
            JSON.stringify(message).includes('transcript moved before attachment I/O'))).toBe(false)
    })

    it('leaves the donor transcript, scratchlist and job ownership in place when the guard aborts', async () => {
        const { store, cache } = setup()
        const target = cache.getOrCreateSession('claude-abort-target', claudeMetadata('c1'), null, 'default')
        const donor = cache.getOrCreateSession('claude-abort-donor', claudeMetadata('c1'), null, 'default')
        cache.markSessionActive(target.id, 100)
        store.messages.addMessage(donor.id, {
            role: 'user',
            content: { type: 'text', text: 'donor transcript' }
        } as never)

        const created = store.scratchlist.create(donor.id, 'note with attachment', {
            entryId: 'claude-abort-note',
            attachments: [{
                id: 'att-abort',
                filename: 'clip.png',
                mimeType: 'image/png',
                size: 4,
                path: `hub://scratchlist/${donor.id}/att-abort-clip.png`
            }]
        })
        expect(created.outcome).toBe('created')
        const job = store.sessionJobs.upsert(donor.id, 'drain', {
            label: 'rsync drain',
            status: 'running',
            remaining: 3
        })
        expect(job.outcome).toBe('upserted')

        let releaseGate!: () => void
        const gate = new Promise<void>((resolve) => { releaseGate = resolve })
        const storage = await import('../scratchlistAttachments/storage')
        const moveSpy = spyOn(storage, 'moveScratchlistAttachmentFilesForSession')
            .mockImplementation(async (_home, _ns, _from, _to, attachments) => {
                await gate
                return attachments
            })
        const cleanupSpy = spyOn(storage, 'deleteScratchlistSessionAttachmentDir').mockResolvedValue(undefined)

        const dedup = cache.deduplicateByAgentSessionId(donor.id)
        await waitForAttachmentMove(() => moveSpy.mock.calls.length)

        // The live target publishes a rotated native id while the donor's
        // attachments are still moving: the merge must abort.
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

        // The donor row survives the aborted merge with its own data.
        expect(store.sessions.getSessionByNamespace(donor.id, 'default')).not.toBeNull()
        expect(cache.getSession(donor.id)).toBeDefined()
        expect(store.messages.getMessages(donor.id, 10).some((message) =>
            JSON.stringify(message).includes('donor transcript'))).toBe(true)
        expect(store.messages.getMessages(target.id, 10).some((message) =>
            JSON.stringify(message).includes('donor transcript'))).toBe(false)
        expect(store.scratchlist.list(donor.id).map((entry) => entry.entryId)).toEqual(['claude-abort-note'])
        expect(store.scratchlist.list(target.id).map((entry) => entry.entryId)).toEqual([])
        // Job ownership stays with the donor: no redirect, no moved job row.
        expect(store.sessionJobs.getPrimaryRunning(donor.id)?.key).toBe('drain')
        expect(store.sessionJobs.getPrimaryRunning(target.id)).toBeNull()
        expect(cache.resolveAttachedJobSessionId(donor.id, 'default')).toBe(donor.id)
    })

    it('keeps a donor reopened under a new native id during attachment I/O', async () => {
        const { store, cache } = setup()
        const target = cache.getOrCreateSession('claude-reopen-target', claudeMetadata('c1'), null, 'default')
        const donor = cache.getOrCreateSession('claude-reopen-donor', claudeMetadata('c1', 'donor-only'), null, 'default')
        const member = cache.getOrCreateSession('claude-reopen-member', {
            ...claudeMetadata('member-thread'),
            groupLeaderId: donor.id
        }, null, 'default')
        cache.markSessionActive(target.id, 100)
        store.messages.addMessage(donor.id, {
            role: 'user',
            content: { type: 'text', text: 'transcript moved before attachment I/O' }
        } as never)

        const created = store.scratchlist.create(donor.id, 'note with attachment', {
            entryId: 'claude-reopen-note',
            attachments: [{
                id: 'att-reopen',
                filename: 'clip.png',
                mimeType: 'image/png',
                size: 4,
                path: `hub://scratchlist/${donor.id}/att-reopen-clip.png`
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

        const dedup = cache.deduplicateByAgentSessionId(donor.id)
        await waitForAttachmentMove(() => moveSpy.mock.calls.length)

        const stored = store.sessions.getSessionByNamespace(donor.id, 'default')!
        const written = store.sessions.updateSessionMetadata(
            donor.id,
            claudeMetadata('c2'),
            stored.metadataVersion,
            'default'
        )
        if (written.result === 'success') {
            expect(cache.applySessionPatch(donor.id, {
                metadata: { version: written.version, value: written.value as never }
            })).toBe(true)
        }
        store.messages.addMessage(donor.id, {
            role: 'user',
            content: { type: 'text', text: 'message written after the reopen' }
        } as never)

        releaseGate()
        await dedup
        moveSpy.mockRestore()
        cleanupSpy.mockRestore()

        expect(written.result).toBe('success')
        expect(store.sessions.getSessionByNamespace(donor.id, 'default')).not.toBeNull()
        expect(cache.getSession(donor.id)).toBeDefined()
        expect(cache.getSession(donor.id)?.metadata?.claudeSessionId).toBe('c2')
        expect(store.messages.getMessages(donor.id, 10).some((message) =>
            JSON.stringify(message).includes('message written after the reopen'))).toBe(true)
        // The aborted merge leaves the donor's transcript where it was.
        expect(store.messages.getMessages(donor.id, 10).some((message) =>
            JSON.stringify(message).includes('transcript moved before attachment I/O'))).toBe(true)
        expect(store.messages.getMessages(target.id, 10).some((message) =>
            JSON.stringify(message).includes('transcript moved before attachment I/O'))).toBe(false)
        expect((store.sessions.getSessionByNamespace(target.id, 'default')?.metadata as { name?: string }).name)
            .toBeUndefined()
        expect((store.sessions.getSessionByNamespace(member.id, 'default')?.metadata as { groupLeaderId?: string }).groupLeaderId)
            .toBe(donor.id)
    })

    it('does not touch a donor reopened while post-commit attachment cleanup is pending', async () => {
        const { store, cache } = setup()
        const target = cache.getOrCreateSession('claude-cleanup-target', claudeMetadata('c1'), null, 'default')
        const donor = cache.getOrCreateSession('claude-cleanup-donor', claudeMetadata('c1'), null, 'default')
        cache.markSessionActive(target.id, 100)
        store.messages.addMessage(donor.id, {
            role: 'user',
            content: { type: 'text', text: 'transcript committed before cleanup' }
        } as never)
        const created = store.scratchlist.create(donor.id, 'text-only note', {
            entryId: 'claude-cleanup-note'
        })
        expect(created.outcome).toBe('created')

        let releaseGate!: () => void
        const gate = new Promise<void>((resolve) => { releaseGate = resolve })
        const storage = await import('../scratchlistAttachments/storage')
        const cleanupSpy = spyOn(storage, 'deleteScratchlistSessionAttachmentDir')
            .mockImplementation(async () => { await gate })
        const plannedIdentity = resolveNativeIdDedupIdentity(donor.metadata)!
        const merge = cache.mergeSessions(donor.id, target.id, 'default', {
            plannedIdentity,
            sourceWasActive: false
        })
        await waitForAttachmentMove(() => cleanupSpy.mock.calls.length)

        const stored = store.sessions.getSessionByNamespace(donor.id, 'default')
        if (stored) {
            const written = store.sessions.updateSessionMetadata(
                donor.id,
                claudeMetadata('c2'),
                stored.metadataVersion,
                'default'
            )
            expect(written.result).toBe('success')
            if (written.result === 'success') {
                expect(cache.applySessionPatch(donor.id, {
                    metadata: { version: written.version, value: written.value as never }
                })).toBe(true)
            }
        } else {
            cache.getOrCreateSession(
                'claude-cleanup-reopened',
                claudeMetadata('c2'),
                null,
                'default',
                undefined,
                undefined,
                undefined,
                donor.id
            )
        }
        store.messages.addMessage(donor.id, {
            role: 'user',
            content: { type: 'text', text: 'message written after the reopen' }
        } as never)
        const redirectBeforeCleanupRelease = store.sessionRedirects.resolve(donor.id, 'default')

        releaseGate()
        try {
            await merge
        } finally {
            cleanupSpy.mockRestore()
        }

        expect(store.sessions.getSessionByNamespace(donor.id, 'default')).not.toBeNull()
        expect(cache.getSession(donor.id)?.metadata?.claudeSessionId).toBe('c2')
        expect(store.messages.getMessages(donor.id, 10).some((message) =>
            JSON.stringify(message).includes('message written after the reopen'))).toBe(true)
        expect(store.messages.getMessages(target.id, 10).some((message) =>
            JSON.stringify(message).includes('message written after the reopen'))).toBe(false)
        expect(store.sessionRedirects.resolve(donor.id, 'default')).toBe(redirectBeforeCleanupRelease)
    })

    it('rolls back every ownership transfer when guarded metadata preservation fails', async () => {
        const { mkdtempSync, rmSync } = await import('node:fs')
        const { join } = await import('node:path')
        const { tmpdir } = await import('node:os')
        const hapiHome = mkdtempSync(join(tmpdir(), 'hapi-native-merge-rollback-'))
        const prevHome = process.env.HAPI_HOME
        process.env.HAPI_HOME = hapiHome
        const events: SyncEvent[] = []
        const { store, cache } = setup(events)
        const target = cache.getOrCreateSession('claude-rollback-target', claudeMetadata('c1'), null, 'default')
        const donor = cache.getOrCreateSession('claude-rollback-donor', claudeMetadata('c1', 'donor-only'), null, 'default')
        cache.markSessionActive(target.id, 100)
        store.messages.addMessage(target.id, {
            role: 'user',
            content: { type: 'text', text: 'target transcript' }
        } as never)
        store.messages.addMessage(donor.id, {
            role: 'user',
            content: { type: 'text', text: 'donor transcript' }
        } as never)

        const storage = await import('../scratchlistAttachments/storage')
        const attachment = await storage.writeScratchlistAttachmentFile(
            hapiHome,
            'default',
            donor.id,
            'clip.png',
            'image/png',
            Buffer.from('img')
        )
        const created = store.scratchlist.create(donor.id, 'note with attachment', {
            entryId: 'claude-rollback-note',
            attachments: [attachment]
        })
        expect(created.outcome).toBe('created')
        const job = store.sessionJobs.upsert(donor.id, 'drain', {
            label: 'rsync drain',
            status: 'running',
            remaining: 3
        })
        expect(job.outcome).toBe('upserted')
        const donorMetadataBefore = store.sessions.getSessionByNamespace(donor.id, 'default')!.metadata
        const targetMetadataBefore = store.sessions.getSessionByNamespace(target.id, 'default')!.metadata
        events.length = 0

        const originalUpdate = store.sessions.updateSessionMetadata.bind(store.sessions)
        const updateSpy = spyOn(store.sessions, 'updateSessionMetadata').mockImplementation(
            (id, metadata, expectedVersion, namespace, options) => {
                if (options?.inheritTitleLockFrom === donor.id) return { result: 'error' }
                return originalUpdate(id, metadata, expectedVersion, namespace, options)
            }
        )
        try {
            const plannedIdentity = resolveNativeIdDedupIdentity(donor.metadata)!
            await expect(cache.mergeSessions(donor.id, target.id, 'default', {
                plannedIdentity,
                sourceWasActive: false
            })).rejects.toThrow('Failed to preserve session metadata during merge')

            expect(store.sessions.getSessionByNamespace(donor.id, 'default')).not.toBeNull()
            expect(store.sessions.getSessionByNamespace(donor.id, 'default')?.metadata).toEqual(donorMetadataBefore)
            expect(store.sessions.getSessionByNamespace(target.id, 'default')?.metadata).toEqual(targetMetadataBefore)
            expect(store.messages.getMessages(donor.id, 10).some((message) =>
                JSON.stringify(message).includes('donor transcript'))).toBe(true)
            expect(store.messages.getMessages(target.id, 10).some((message) =>
                JSON.stringify(message).includes('donor transcript'))).toBe(false)
            expect(store.messages.getMessages(target.id, 10).some((message) =>
                JSON.stringify(message).includes('target transcript'))).toBe(true)
            const donorEntries = store.scratchlist.list(donor.id)
            expect(donorEntries.map((entry) => entry.entryId)).toEqual(['claude-rollback-note'])
            expect(donorEntries[0]?.attachments).toEqual([attachment])
            expect(store.scratchlist.list(target.id)).toEqual([])
            expect(store.sessionJobs.getPrimaryRunning(donor.id)?.key).toBe('drain')
            expect(store.sessionJobs.getPrimaryRunning(target.id)).toBeNull()
            expect(cache.resolveAttachedJobSessionId(donor.id, 'default')).toBe(donor.id)
            expect(store.sessionRedirects.resolve(donor.id, 'default')).toBeNull()
            const restoredAttachment = await storage.readScratchlistAttachmentFile(hapiHome, attachment.path)
            expect(restoredAttachment?.buffer.toString()).toBe('img')
            expect(await storage.sumScratchlistAttachmentBytesOnDisk(hapiHome, 'default', donor.id)).toBe(3)
            expect(await storage.sumScratchlistAttachmentBytesOnDisk(hapiHome, 'default', target.id)).toBe(0)
            expect(events).toEqual([])
        } finally {
            updateSpy.mockRestore()
            if (prevHome === undefined) delete process.env.HAPI_HOME
            else process.env.HAPI_HOME = prevHome
            rmSync(hapiHome, { recursive: true, force: true })
        }
    })

    it('preserves the transaction error and restores remaining attachments when one restore fails', async () => {
        const { mkdtempSync, rmSync } = await import('node:fs')
        const { join } = await import('node:path')
        const { tmpdir } = await import('node:os')
        const hapiHome = mkdtempSync(join(tmpdir(), 'hapi-native-merge-restore-'))
        const prevHome = process.env.HAPI_HOME
        process.env.HAPI_HOME = hapiHome
        try {
            const { store, cache } = setup()
            const target = cache.getOrCreateSession('claude-restore-target', claudeMetadata('c1'), null, 'default')
            const donor = cache.getOrCreateSession('claude-restore-donor', claudeMetadata('c1'), null, 'default')
            cache.markSessionActive(target.id, 100)
            const storage = await import('../scratchlistAttachments/storage')
            const firstAttachment = await storage.writeScratchlistAttachmentFile(
                hapiHome,
                'default',
                donor.id,
                'first.png',
                'image/png',
                Buffer.from('first')
            )
            const secondAttachment = await storage.writeScratchlistAttachmentFile(
                hapiHome,
                'default',
                donor.id,
                'second.png',
                'image/png',
                Buffer.from('second')
            )
            store.scratchlist.create(donor.id, 'first note', {
                entryId: 'claude-restore-first',
                createdAt: 200,
                attachments: [firstAttachment]
            })
            store.scratchlist.create(donor.id, 'second note', {
                entryId: 'claude-restore-second',
                createdAt: 100,
                attachments: [secondAttachment]
            })
            const donorEntriesBefore = store.scratchlist.list(donor.id)

            const originalMove = storage.moveScratchlistAttachmentFilesForSession
            const restoreFailure = new Error('forced restore failure')
            const moveSpy = spyOn(storage, 'moveScratchlistAttachmentFilesForSession')
                .mockImplementation(async (...args) => {
                    const [, , fromSessionId, toSessionId, attachments] = args
                    if (fromSessionId === target.id
                        && toSessionId === donor.id
                        && attachments.some((attachment) => attachment.id === firstAttachment.id)) {
                        throw restoreFailure
                    }
                    return originalMove(...args)
                })
            const ownershipFailure = new Error('forced ownership failure')
            const mergeSpy = spyOn(store.messages, 'mergeSessionMessages').mockImplementation(() => {
                throw ownershipFailure
            })
            const warnSpy = spyOn(console, 'warn').mockImplementation(() => {})
            try {
                const plannedIdentity = resolveNativeIdDedupIdentity(donor.metadata)!
                await expect(cache.mergeSessions(donor.id, target.id, 'default', {
                    plannedIdentity,
                    sourceWasActive: false
                })).rejects.toBe(ownershipFailure)

                const restoredSecond = await storage.readScratchlistAttachmentFile(hapiHome, secondAttachment.path)
                expect(restoredSecond?.buffer.toString()).toBe('second')
                expect(store.scratchlist.list(donor.id)).toEqual(donorEntriesBefore)
                expect(store.scratchlist.list(target.id)).toEqual([])
                expect(warnSpy).toHaveBeenCalled()
            } finally {
                warnSpy.mockRestore()
                mergeSpy.mockRestore()
                moveSpy.mockRestore()
            }
        } finally {
            if (prevHome === undefined) delete process.env.HAPI_HOME
            else process.env.HAPI_HOME = prevHome
            rmSync(hapiHome, { recursive: true, force: true })
        }
    })

    it('preserves the staging error and restores remaining attachments when one restore fails', async () => {
        const { mkdtempSync, rmSync } = await import('node:fs')
        const { join } = await import('node:path')
        const { tmpdir } = await import('node:os')
        const hapiHome = mkdtempSync(join(tmpdir(), 'hapi-native-merge-staging-'))
        const prevHome = process.env.HAPI_HOME
        process.env.HAPI_HOME = hapiHome
        try {
            const { store, cache } = setup()
            const target = cache.getOrCreateSession('claude-staging-target', claudeMetadata('c1'), null, 'default')
            const donor = cache.getOrCreateSession('claude-staging-donor', claudeMetadata('c1'), null, 'default')
            cache.markSessionActive(target.id, 100)
            const storage = await import('../scratchlistAttachments/storage')
            const firstAttachment = await storage.writeScratchlistAttachmentFile(
                hapiHome,
                'default',
                donor.id,
                'first.png',
                'image/png',
                Buffer.from('first')
            )
            const secondAttachment = await storage.writeScratchlistAttachmentFile(
                hapiHome,
                'default',
                donor.id,
                'second.png',
                'image/png',
                Buffer.from('second')
            )
            const thirdAttachment = await storage.writeScratchlistAttachmentFile(
                hapiHome,
                'default',
                donor.id,
                'third.png',
                'image/png',
                Buffer.from('third')
            )
            store.scratchlist.create(donor.id, 'first note', {
                entryId: 'claude-staging-first',
                createdAt: 300,
                attachments: [firstAttachment]
            })
            store.scratchlist.create(donor.id, 'second note', {
                entryId: 'claude-staging-second',
                createdAt: 200,
                attachments: [secondAttachment]
            })
            store.scratchlist.create(donor.id, 'third note', {
                entryId: 'claude-staging-third',
                createdAt: 100,
                attachments: [thirdAttachment]
            })
            const donorEntriesBefore = store.scratchlist.list(donor.id)

            const originalMove = storage.moveScratchlistAttachmentFilesForSession
            const stagingFailure = new Error('forced staging failure')
            const restoreFailure = new Error('forced restore failure')
            let stagingMoves = 0
            const moveSpy = spyOn(storage, 'moveScratchlistAttachmentFilesForSession')
                .mockImplementation(async (...args) => {
                    const [, , fromSessionId, toSessionId, attachments] = args
                    if (fromSessionId === donor.id && toSessionId === target.id) {
                        stagingMoves += 1
                        if (stagingMoves === 3) throw stagingFailure
                    }
                    if (fromSessionId === target.id
                        && toSessionId === donor.id
                        && attachments.some((attachment) => attachment.id === firstAttachment.id)) {
                        throw restoreFailure
                    }
                    return originalMove(...args)
                })
            const warnSpy = spyOn(console, 'warn').mockImplementation(() => {})
            try {
                const plannedIdentity = resolveNativeIdDedupIdentity(donor.metadata)!
                await expect(cache.mergeSessions(donor.id, target.id, 'default', {
                    plannedIdentity,
                    sourceWasActive: false
                })).rejects.toBe(stagingFailure)

                const restoredSecond = await storage.readScratchlistAttachmentFile(hapiHome, secondAttachment.path)
                expect(restoredSecond?.buffer.toString()).toBe('second')
                const untouchedThird = await storage.readScratchlistAttachmentFile(hapiHome, thirdAttachment.path)
                expect(untouchedThird?.buffer.toString()).toBe('third')
                expect(store.scratchlist.list(donor.id)).toEqual(donorEntriesBefore)
                expect(store.scratchlist.list(target.id)).toEqual([])
                expect(warnSpy).toHaveBeenCalled()
            } finally {
                warnSpy.mockRestore()
                moveSpy.mockRestore()
            }
        } finally {
            if (prevHome === undefined) delete process.env.HAPI_HOME
            else process.env.HAPI_HOME = prevHome
            rmSync(hapiHome, { recursive: true, force: true })
        }
    })

    it('aborts when a donor attachment is replaced during staging and retries with the replacement', async () => {
        const { mkdtempSync, rmSync } = await import('node:fs')
        const { join } = await import('node:path')
        const { tmpdir } = await import('node:os')
        const hapiHome = mkdtempSync(join(tmpdir(), 'hapi-native-merge-donor-edit-'))
        const prevHome = process.env.HAPI_HOME
        process.env.HAPI_HOME = hapiHome
        const { store, cache } = setup()
        const engine = new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
        const storage = await import('../scratchlistAttachments/storage')
        const target = cache.getOrCreateSession('claude-donor-edit-target', claudeMetadata('c1'), null, 'default')
        const donor = cache.getOrCreateSession('claude-donor-edit-donor', claudeMetadata('c1'), null, 'default')
        let releaseGate!: () => void
        const gate = new Promise<void>((resolve) => { releaseGate = resolve })
        const originalMove = storage.moveScratchlistAttachmentFilesForSession
        let pauseStaging = true
        const moveSpy = spyOn(storage, 'moveScratchlistAttachmentFilesForSession')
            .mockImplementation(async (...args) => {
                const [, , fromSessionId, toSessionId] = args
                if (pauseStaging && fromSessionId === donor.id && toSessionId === target.id) {
                    pauseStaging = false
                    await gate
                }
                return originalMove(...args)
            })
        try {
            cache.markSessionActive(target.id, 100)
            const first = await storage.writeScratchlistAttachmentFile(
                hapiHome,
                'default',
                donor.id,
                'first.png',
                'image/png',
                Buffer.from('first')
            )
            const created = store.scratchlist.create(donor.id, 'note with attachment', {
                entryId: 'claude-donor-edit-note',
                attachments: [first]
            })
            expect(created.outcome).toBe('created')

            const firstPass = cache.deduplicateByAgentSessionId(donor.id)
            await waitForAttachmentMove(() => moveSpy.mock.calls.length)

            const uploaded = await engine.uploadScratchlistAttachment(
                donor.id,
                'default',
                'replacement.png',
                Buffer.from('replacement').toString('base64'),
                'image/png'
            )
            if (!uploaded.success) throw new Error(uploaded.error)
            const resolved = await engine.resolveScratchlistAttachmentsForSession(
                donor.id,
                'default',
                [uploaded.attachment]
            )
            if (!resolved.ok) throw new Error(resolved.error)
            const updated = engine.updateScratchlistEntry(donor.id, 'claude-donor-edit-note', {
                attachments: resolved.attachments
            })
            expect(updated?.attachments.map((attachment) => attachment.id)).toEqual([uploaded.attachment.id])

            releaseGate()
            await firstPass

            expect(store.sessions.getSessionByNamespace(donor.id, 'default')).not.toBeNull()
            expect(store.sessions.getSessionByNamespace(target.id, 'default')).not.toBeNull()
            expect(store.scratchlist.list(target.id)).toEqual([])
            const donorEntry = store.scratchlist.get(donor.id, 'claude-donor-edit-note')
            expect(donorEntry?.attachments.map((attachment) => attachment.id)).toEqual([uploaded.attachment.id])
            expect((await storage.readScratchlistAttachmentFile(hapiHome, uploaded.attachment.path))?.buffer.toString())
                .toBe('replacement')
            expect((await storage.readScratchlistAttachmentFile(hapiHome, first.path))?.buffer.toString())
                .toBe('first')

            await cache.deduplicateByAgentSessionId(donor.id)

            expect(store.sessions.getSessionByNamespace(donor.id, 'default')).toBeNull()
            const mergedEntry = store.scratchlist.get(target.id, 'claude-donor-edit-note')
            expect(mergedEntry?.attachments.map((attachment) => attachment.id)).toEqual([uploaded.attachment.id])
            expect(mergedEntry?.attachments[0]?.path).toContain(`/${target.id}/`)
            expect((await storage.readScratchlistAttachmentFile(hapiHome, mergedEntry!.attachments[0]!.path))?.buffer.toString())
                .toBe('replacement')
        } finally {
            releaseGate()
            moveSpy.mockRestore()
            engine.stop()
            store.close()
            if (prevHome === undefined) delete process.env.HAPI_HOME
            else process.env.HAPI_HOME = prevHome
            rmSync(hapiHome, { recursive: true, force: true })
        }
    })

    it('does not abort for an unrelated target entry added during staging', async () => {
        const { mkdtempSync, rmSync } = await import('node:fs')
        const { join } = await import('node:path')
        const { tmpdir } = await import('node:os')
        const hapiHome = mkdtempSync(join(tmpdir(), 'hapi-native-merge-target-edit-'))
        const prevHome = process.env.HAPI_HOME
        process.env.HAPI_HOME = hapiHome
        const { store, cache } = setup()
        const storage = await import('../scratchlistAttachments/storage')
        let releaseGate!: () => void
        const gate = new Promise<void>((resolve) => { releaseGate = resolve })
        const originalMove = storage.moveScratchlistAttachmentFilesForSession
        let pauseStaging = true
        const target = cache.getOrCreateSession('claude-target-edit-target', claudeMetadata('c1'), null, 'default')
        const donor = cache.getOrCreateSession('claude-target-edit-donor', claudeMetadata('c1'), null, 'default')
        const moveSpy = spyOn(storage, 'moveScratchlistAttachmentFilesForSession')
            .mockImplementation(async (...args) => {
                const [, , fromSessionId, toSessionId] = args
                if (pauseStaging && fromSessionId === donor.id && toSessionId === target.id) {
                    pauseStaging = false
                    await gate
                }
                return originalMove(...args)
            })
        try {
            cache.markSessionActive(target.id, 100)
            const attachment = await storage.writeScratchlistAttachmentFile(
                hapiHome,
                'default',
                donor.id,
                'clip.png',
                'image/png',
                Buffer.from('img')
            )
            store.scratchlist.create(donor.id, 'note with attachment', {
                entryId: 'claude-target-edit-note',
                attachments: [attachment]
            })

            const dedup = cache.deduplicateByAgentSessionId(donor.id)
            await waitForAttachmentMove(() => moveSpy.mock.calls.length)
            const unrelated = store.scratchlist.create(target.id, 'unrelated target note', {
                entryId: 'claude-target-edit-unrelated'
            })
            expect(unrelated.outcome).toBe('created')
            releaseGate()
            await dedup

            expect(store.sessions.getSessionByNamespace(donor.id, 'default')).toBeNull()
            expect(store.scratchlist.list(target.id).map((entry) => entry.entryId).sort()).toEqual([
                'claude-target-edit-note',
                'claude-target-edit-unrelated'
            ])
            const merged = store.scratchlist.get(target.id, 'claude-target-edit-note')
            expect((await storage.readScratchlistAttachmentFile(hapiHome, merged!.attachments[0]!.path))?.buffer.toString())
                .toBe('img')
        } finally {
            releaseGate()
            moveSpy.mockRestore()
            store.close()
            if (prevHome === undefined) delete process.env.HAPI_HOME
            else process.env.HAPI_HOME = prevHome
            rmSync(hapiHome, { recursive: true, force: true })
        }
    })

    it('moves the donor transcript, scratchlist and jobs when the guard holds', async () => {
        const { mkdtempSync, rmSync } = await import('node:fs')
        const { join } = await import('node:path')
        const { tmpdir } = await import('node:os')
        const hapiHome = mkdtempSync(join(tmpdir(), 'hapi-native-merge-att-'))
        const prevHome = process.env.HAPI_HOME
        process.env.HAPI_HOME = hapiHome
        try {
            const events: SyncEvent[] = []
            const { store, cache } = setup(events)
            const target = cache.getOrCreateSession('claude-commit-target', claudeMetadata('c1'), null, 'default')
            const donor = cache.getOrCreateSession('claude-commit-donor', claudeMetadata('c1', 'donor-only'), null, 'default')
            const member = cache.getOrCreateSession('claude-commit-member', {
                ...claudeMetadata('member-thread'),
                groupLeaderId: donor.id
            }, null, 'default')
            cache.markSessionActive(target.id, 100)
            store.messages.addMessage(donor.id, {
                role: 'user',
                content: { type: 'text', text: 'donor transcript' }
            } as never)

            const { writeScratchlistAttachmentFile } = await import('../scratchlistAttachments/storage')
            const attachment = await writeScratchlistAttachmentFile(
                hapiHome,
                'default',
                donor.id,
                'clip.png',
                'image/png',
                Buffer.from('img')
            )
            const created = store.scratchlist.create(donor.id, 'note with attachment', {
                entryId: 'claude-commit-note',
                attachments: [attachment]
            })
            expect(created.outcome).toBe('created')
            const job = store.sessionJobs.upsert(donor.id, 'drain', {
                label: 'rsync drain',
                status: 'running',
                remaining: 3
            })
            expect(job.outcome).toBe('upserted')
            events.length = 0

            await cache.deduplicateByAgentSessionId(donor.id)
            const observedEvents = events.map((event) => ({
                type: event.type,
                sessionId: 'sessionId' in event ? event.sessionId : null
            }))

            // The merge committed: the donor row is gone and its data moved.
            expect(store.sessions.getSessionByNamespace(donor.id, 'default')).toBeNull()
            expect(store.messages.getMessages(target.id, 10).some((message) =>
                JSON.stringify(message).includes('donor transcript'))).toBe(true)
            const entries = store.scratchlist.list(target.id)
            expect(entries.map((entry) => entry.entryId)).toEqual(['claude-commit-note'])
            expect(entries[0]!.attachments[0]!.path).toContain(`/${target.id}/`)
            expect(store.sessionJobs.getPrimaryRunning(target.id)?.key).toBe('drain')
            expect(cache.resolveAttachedJobSessionId(donor.id, 'default')).toBe(target.id)
            expect(cache.getSession(donor.id)).toBeUndefined()
            expect(store.sessionRedirects.resolve(donor.id, 'default')).toBe(target.id)
            expect((store.sessions.getSessionByNamespace(target.id, 'default')?.metadata as { name?: string }).name)
                .toBe('donor-only')
            expect((store.sessions.getSessionByNamespace(member.id, 'default')?.metadata as { groupLeaderId?: string }).groupLeaderId)
                .toBe(target.id)
            const { readScratchlistAttachmentFile } = await import('../scratchlistAttachments/storage')
            const movedAttachment = await readScratchlistAttachmentFile(hapiHome, entries[0]!.attachments[0]!.path)
            expect(movedAttachment?.buffer.toString()).toBe('img')
            expect(new Set(observedEvents.map((event) => `${event.type}:${event.sessionId}`))).toEqual(new Set([
                `messages-invalidated:${target.id}`,
                `session-updated:${target.id}`,
                `session-updated:${member.id}`,
                `session-removed:${donor.id}`
            ]))
        } finally {
            if (prevHome === undefined) delete process.env.HAPI_HOME
            else process.env.HAPI_HOME = prevHome
            rmSync(hapiHome, { recursive: true, force: true })
        }
    })
})
