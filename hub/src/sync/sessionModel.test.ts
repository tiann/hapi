import { describe, expect, it, spyOn } from 'bun:test'
import { toSessionSummary } from '@hapi/protocol'
import type { SyncEvent } from '@hapi/protocol/types'
import { Store } from '../store'
import { RpcRegistry } from '../socket/rpcRegistry'
import { registerSessionHandlers } from '../socket/handlers/cli/sessionHandlers'
import type { EventPublisher } from './eventPublisher'
import { SessionCache } from './sessionCache'
import { SyncEngine } from './syncEngine'

function createPublisher(events: SyncEvent[]): EventPublisher {
    return {
        emit: (event: SyncEvent) => {
            events.push(event)
        }
    } as unknown as EventPublisher
}

async function flushAsyncWork(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 0))
    await new Promise((resolve) => setTimeout(resolve, 0))
}

function productionCodexMessage(event: Record<string, unknown>): Record<string, unknown> {
    return {
        role: 'agent',
        content: {
            type: 'codex',
            data: event
        }
    }
}

function productionCodexContextResetMessage(): Record<string, unknown> {
    return {
        role: 'agent',
        content: {
            id: 'context-reset-event',
            type: 'event',
            data: {
                type: 'message',
                message: 'Context was reset'
            }
        }
    }
}

function productionCodexScope(
    role: 'parent' | 'child',
    threadId: string,
    parentThreadId?: string
): Record<string, unknown> {
    const parent = parentThreadId
        ? { parent_thread_id: parentThreadId, parentThreadId }
        : {}
    return {
        thread_id: threadId,
        threadId,
        ...parent,
        scope_role: role,
        scopeRole: role,
        scope: { role, thread_id: threadId, threadId, ...parent }
    }
}

async function runCodexResumeScenario(
    messages: Record<string, unknown>[],
    codexSessionId?: string,
    options?: {
        archived?: boolean
        concurrentMetadata?: Record<string, unknown>
    }
) {
    const store = new Store(':memory:')
    const engine = new SyncEngine(
        store,
        {} as never,
        new RpcRegistry(),
        { broadcast() {} } as never
    )
    const session = engine.getOrCreateSession(
        'session-codex-resume-from-messages',
        {
            path: '/tmp/project',
            host: 'localhost',
            machineId: 'machine-1',
            flavor: 'codex',
            ...(codexSessionId ? { codexSessionId } : {}),
            ...(options?.archived
                ? {
                    lifecycleState: 'archived',
                    archivedBy: 'cli',
                    archiveReason: 'Context reset before exit'
                }
                : {})
        },
        null,
        'default',
        'gpt-5'
    )
    engine.getOrCreateMachine(
        'machine-1',
        { host: 'localhost', platform: 'linux', happyCliVersion: '0.1.0' },
        null,
        'default'
    )
    engine.handleMachineAlive({ machineId: 'machine-1', time: Date.now() })

    for (const message of messages) {
        store.messages.addMessage(session.id, message)
    }
    if (options?.concurrentMetadata) {
        const current = store.sessions.getSessionByNamespace(session.id, 'default')!
        const result = store.sessions.updateSessionMetadata(
            session.id,
            { ...current.metadata!, ...options.concurrentMetadata },
            current.metadataVersion,
            'default',
            { touchUpdatedAt: false }
        )
        if (result.result !== 'success') throw new Error('Failed to prepare stale metadata fixture')
    }
    const before = store.sessions.getSession(session.id)!
    const capturedResumeSessionIds: Array<string | undefined> = []
    ;(engine as any).rpcGateway.spawnSession = async (...args: Parameters<SyncEngine['spawnSession']>) => {
        capturedResumeSessionIds.push(args[8])
        return { type: 'success', sessionId: session.id }
    }
    ;(engine as any).waitForSessionActive = async () => true

    try {
        const result = options?.archived
            ? await engine.reopenSession(session.id, 'default')
            : await engine.resumeSession(session.id, 'default')
        const after = store.sessions.getSession(session.id)!
        return {
            result,
            capturedResumeSessionIds,
            before,
            after,
            persistedCodexSessionId: (after.metadata as { codexSessionId?: string } | null)?.codexSessionId,
            cachedCodexSessionId: engine.getSession(session.id)?.metadata?.codexSessionId
        }
    } finally {
        engine.stop()
    }
}

describe('session model', () => {
    it('includes explicit model in session summaries', () => {
        const store = new Store(':memory:')
        const events: SyncEvent[] = []
        const cache = new SessionCache(store, createPublisher(events))

        const session = cache.getOrCreateSession(
            'session-model-summary',
            { path: '/tmp/project', host: 'localhost', flavor: 'codex' },
            null,
            'default',
            'gpt-5.4'
        )

        expect(session.model).toBe('gpt-5.4')
        expect(toSessionSummary(session).model).toBe('gpt-5.4')
        expect(toSessionSummary(session).effort).toBeNull()
    })

    it('includes explicit effort in session summaries', () => {
        const store = new Store(':memory:')
        const events: SyncEvent[] = []
        const cache = new SessionCache(store, createPublisher(events))

        const session = cache.getOrCreateSession(
            'session-effort-summary',
            { path: '/tmp/project', host: 'localhost', flavor: 'claude' },
            null,
            'default',
            'sonnet',
            'high'
        )

        expect(session.effort).toBe('high')
        expect(toSessionSummary(session).effort).toBe('high')
    })

    it('persists explicit model reasoning effort on Codex sessions', () => {
        const store = new Store(':memory:')
        const events: SyncEvent[] = []
        const cache = new SessionCache(store, createPublisher(events))

        const session = cache.getOrCreateSession(
            'session-model-reasoning-effort',
            { path: '/tmp/project', host: 'localhost', flavor: 'codex' },
            null,
            'default',
            'gpt-5.4',
            undefined,
            'xhigh'
        )

        expect(session.modelReasoningEffort).toBe('xhigh')
        expect(store.sessions.getSession(session.id)?.modelReasoningEffort).toBe('xhigh')
    })

    it('preserves model from old session when merging into resumed session', async () => {
        const store = new Store(':memory:')
        const events: SyncEvent[] = []
        const cache = new SessionCache(store, createPublisher(events))

        const oldSession = cache.getOrCreateSession(
            'session-model-old',
            { path: '/tmp/project', host: 'localhost', flavor: 'codex' },
            null,
            'default',
            'gpt-5.4'
        )
        const newSession = cache.getOrCreateSession(
            'session-model-new',
            { path: '/tmp/project', host: 'localhost', flavor: 'codex' },
            null,
            'default'
        )

        await cache.mergeSessions(oldSession.id, newSession.id, 'default')

        const merged = cache.getSession(newSession.id)
        expect(merged?.model).toBe('gpt-5.4')
    })

    it('notifies onSessionMergedAway when dedup collapses a duplicate row', async () => {
        const store = new Store(':memory:')
        const events: SyncEvent[] = []
        const mergedAway: Array<[string, string]> = []
        const cache = new SessionCache(store, createPublisher(events), {
            onSessionMergedAway: (oldSessionId, newSessionId) => mergedAway.push([oldSessionId, newSessionId])
        })

        const oldSession = cache.getOrCreateSession(
            'agy-merge-hook-old',
            { path: '/tmp/project', host: 'localhost', machineId: 'machine-1', flavor: 'agy', agySessionId: 'brain-uuid-hook' },
            null,
            'default'
        )
        const newSession = cache.getOrCreateSession(
            'agy-merge-hook-new',
            { path: '/tmp/project', host: 'localhost', machineId: 'machine-1', flavor: 'agy', agySessionId: 'brain-uuid-hook' },
            null,
            'default'
        )

        await cache.deduplicateByAgentSessionId(newSession.id)

        // The hub's enumeration cache keys entries per session id, so a dedup
        // that silently removes a row would leak its cached catalogs — the
        // hook must name the removed id and its merge target.
        expect(mergedAway).toHaveLength(1)
        expect(mergedAway[0][1]).toBe(newSession.id)
        expect(mergedAway[0][0]).toBe(oldSession.id)
        expect(cache.getSession(oldSession.id)).toBeUndefined()
    })

    it('does not notify onSessionMergedAway for mergeSessionHistory — the source row survives', async () => {
        const store = new Store(':memory:')
        const events: SyncEvent[] = []
        const mergedAway: Array<[string, string]> = []
        const cache = new SessionCache(store, createPublisher(events), {
            onSessionMergedAway: (oldSessionId, newSessionId) => mergedAway.push([oldSessionId, newSessionId])
        })

        const oldSession = cache.getOrCreateSession(
            'merge-hook-hist-old',
            { path: '/tmp/project', host: 'localhost', flavor: 'codex' },
            null,
            'default'
        )
        const newSession = cache.getOrCreateSession(
            'merge-hook-hist-new',
            { path: '/tmp/project', host: 'localhost', flavor: 'codex' },
            null,
            'default'
        )

        await cache.mergeSessionHistory(oldSession.id, newSession.id, 'default')

        expect(mergedAway).toHaveLength(0)
        expect(cache.getSession(oldSession.id)).toBeDefined()
    })

    it('preserves service tier from old session when merging into resumed session', async () => {
        const store = new Store(':memory:')
        const events: SyncEvent[] = []
        const cache = new SessionCache(store, createPublisher(events))

        const oldSession = cache.getOrCreateSession(
            'session-tier-old',
            { path: '/tmp/project', host: 'localhost', flavor: 'codex' },
            null,
            'default'
        )
        // Fast was selected on the original session before it was resumed.
        store.sessions.setSessionServiceTier(oldSession.id, 'fast', 'default')
        const newSession = cache.getOrCreateSession(
            'session-tier-new',
            { path: '/tmp/project', host: 'localhost', flavor: 'codex' },
            null,
            'default'
        )

        await cache.mergeSessions(oldSession.id, newSession.id, 'default')

        expect(store.sessions.getSession(newSession.id)?.serviceTier).toBe('fast')
    })

    it('preserves pin from old session when merging into resumed session', async () => {
        const store = new Store(':memory:')
        const events: SyncEvent[] = []
        const cache = new SessionCache(store, createPublisher(events))

        const oldSession = cache.getOrCreateSession(
            'session-pin-old',
            { path: '/tmp/project', host: 'localhost', flavor: 'codex' },
            null,
            'default'
        )
        store.sessions.setSessionPinMode(oldSession.id, 'project', 'default')
        const newSession = cache.getOrCreateSession(
            'session-pin-new',
            { path: '/tmp/project', host: 'localhost', flavor: 'codex' },
            null,
            'default'
        )

        await cache.mergeSessions(oldSession.id, newSession.id, 'default')

        expect(store.sessions.getSession(oldSession.id)).toBeNull()
        expect(store.sessions.getSession(newSession.id)?.pinned).toBe(true)
        expect(store.sessions.getSession(newSession.id)?.globalPinned).toBe(false)
        expect(cache.getSession(newSession.id)?.pinned).toBe(true)
    })

    it('preserves target externalRefs updated during merge metadata retry', async () => {
        const store = new Store(':memory:')
        const events: SyncEvent[] = []
        const cache = new SessionCache(store, createPublisher(events))

        const oldRefs = [{
            kind: 'github_pr' as const,
            repo: 'tiann/hapi',
            number: 1,
            url: 'https://github.com/tiann/hapi/pull/1',
            role: 'primary' as const,
            source: 'user' as const,
            linkedAt: 1
        }]
        const healthRefs = [{
            kind: 'github_pr' as const,
            repo: 'tiann/hapi',
            number: 1,
            url: 'https://github.com/tiann/hapi/pull/1',
            role: 'primary' as const,
            source: 'agent' as const,
            linkedAt: 1,
            openState: 'open' as const,
            checks: 'success' as const,
            merge: 'clean' as const,
            estateCode: 'babysit.green'
        }]

        const oldSession = cache.getOrCreateSession(
            'session-merge-refs-old',
            { path: '/tmp/project', host: 'localhost', flavor: 'codex', externalRefs: oldRefs },
            null,
            'default'
        )
        const newSession = cache.getOrCreateSession(
            'session-merge-refs-new',
            { path: '/tmp/project', host: 'localhost', flavor: 'codex' },
            null,
            'default'
        )

        const originalUpdate = store.sessions.updateSessionMetadata.bind(store.sessions)
        let metadataAttempts = 0
        store.sessions.updateSessionMetadata = (...args) => {
            metadataAttempts += 1
            if (metadataAttempts === 1 && args[0] === newSession.id) {
                const row = store.sessions.getSessionByNamespace(newSession.id, 'default')
                if (row) {
                    originalUpdate(
                        newSession.id,
                        { path: '/tmp/project', host: 'localhost', flavor: 'codex', externalRefs: healthRefs },
                        row.metadataVersion,
                        'default',
                        { touchUpdatedAt: false }
                    )
                }
                return {
                    result: 'version-mismatch',
                    version: row?.metadataVersion ?? 1,
                    value: healthRefs
                }
            }
            return originalUpdate(...args)
        }

        await cache.mergeSessions(oldSession.id, newSession.id, 'default')

        const merged = store.sessions.getSessionByNamespace(newSession.id, 'default')
        const refs = (merged?.metadata as { externalRefs?: unknown })?.externalRefs
        expect(refs).toEqual(healthRefs)
    })

    it('retains source session when metadata merge exhausts version retries', async () => {
        const store = new Store(':memory:')
        const events: SyncEvent[] = []
        const cache = new SessionCache(store, createPublisher(events))

        const oldRefs = [{
            kind: 'github_pr' as const,
            repo: 'tiann/hapi',
            number: 2,
            url: 'https://github.com/tiann/hapi/pull/2',
            role: 'primary' as const,
            source: 'user' as const,
            linkedAt: 1
        }]

        const oldSession = cache.getOrCreateSession(
            'session-merge-retry-old',
            { path: '/tmp/project', host: 'localhost', flavor: 'codex', externalRefs: oldRefs },
            null,
            'default'
        )
        const newSession = cache.getOrCreateSession(
            'session-merge-retry-new',
            { path: '/tmp/project', host: 'localhost', flavor: 'codex' },
            null,
            'default'
        )

        store.scratchlist.create(oldSession.id, 'keep on source', { entryId: 'merge-note', createdAt: 100 })
        store.messages.addMessage(oldSession.id, { role: 'user', content: { type: 'text', text: 'keep me' } })

        const originalUpdate = store.sessions.updateSessionMetadata.bind(store.sessions)
        store.sessions.updateSessionMetadata = (...args) => {
            if (args[0] === newSession.id) {
                return { result: 'version-mismatch', version: 1, value: args[1] }
            }
            return originalUpdate(...args)
        }

        await expect(
            cache.mergeSessions(oldSession.id, newSession.id, 'default')
        ).rejects.toThrow('Failed to preserve session metadata during merge')

        expect(store.sessions.getSessionByNamespace(oldSession.id, 'default')).not.toBeNull()
        expect(store.messages.getMessages(oldSession.id).length).toBe(1)
        expect(store.messages.getMessages(newSession.id).length).toBe(0)
        expect(store.scratchlist.list(oldSession.id).length).toBe(1)
        expect(store.scratchlist.list(newSession.id).length).toBe(0)
    })

    it('retains source data when metadata merge hits a store error', async () => {
        const store = new Store(':memory:')
        const cache = new SessionCache(store, createPublisher([]))

        const oldSession = cache.getOrCreateSession(
            'session-merge-store-err-old',
            {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'codex',
                externalRefs: [{
                    kind: 'github_pr' as const,
                    repo: 'tiann/hapi',
                    number: 3,
                    url: 'https://github.com/tiann/hapi/pull/3',
                    role: 'primary' as const,
                    source: 'user' as const,
                    linkedAt: 1
                }]
            },
            null,
            'default'
        )
        const newSession = cache.getOrCreateSession(
            'session-merge-store-err-new',
            { path: '/tmp/project', host: 'localhost', flavor: 'codex' },
            null,
            'default'
        )
        store.messages.addMessage(oldSession.id, { role: 'user', content: { type: 'text', text: 'still here' } })

        const originalUpdate = store.sessions.updateSessionMetadata.bind(store.sessions)
        store.sessions.updateSessionMetadata = (...args) => {
            if (args[0] === newSession.id) {
                return { result: 'error' }
            }
            return originalUpdate(...args)
        }

        await expect(
            cache.mergeSessions(oldSession.id, newSession.id, 'default')
        ).rejects.toThrow('Failed to preserve session metadata during merge')

        expect(store.sessions.getSessionByNamespace(oldSession.id, 'default')).not.toBeNull()
        expect(store.messages.getMessages(oldSession.id).length).toBe(1)
        expect(store.messages.getMessages(newSession.id).length).toBe(0)
    })

    it('preserves unparsed stored metadata fields when linking a PR', async () => {
        const store = new Store(':memory:')
        const cache = new SessionCache(store, createPublisher([]))

        const session = cache.getOrCreateSession(
            'session-unparsed-meta',
            {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'codex',
                name: 'Keep Me'
            },
            null,
            'default'
        )
        const row = store.sessions.getSessionByNamespace(session.id, 'default')
        if (!row) throw new Error('expected session row')

        // Poison path's runtime type so MetadataSchema fails while other fields remain.
        const poisoned = store.sessions.updateSessionMetadata(
            session.id,
            {
                path: 123 as unknown as string,
                host: 'localhost',
                name: 'Keep Me',
                summary: { text: 'saved', updatedAt: 1 }
            },
            row.metadataVersion,
            'default',
            { touchUpdatedAt: false }
        )
        expect(poisoned.result).toBe('success')
        expect(cache.refreshSession(session.id)?.metadata).toBeNull()

        const refs = await cache.mutateSessionExternalRefs(session.id, () => [{
            kind: 'github_pr' as const,
            repo: 'tiann/hapi',
            number: 1163,
            url: 'https://github.com/tiann/hapi/pull/1163',
            role: 'primary' as const,
            source: 'user' as const,
            linkedAt: 1
        }])
        expect(refs).toHaveLength(1)

        const after = store.sessions.getSessionByNamespace(session.id, 'default')
        const meta = after?.metadata as Record<string, unknown>
        expect(meta.name).toBe('Keep Me')
        expect(meta.summary).toEqual({ text: 'saved', updatedAt: 1 })
        expect(meta.externalRefs).toEqual(refs)
    })

    it('keeps machine-spawn stub adoptable after attaching a PR', async () => {
        const store = new Store(':memory:')
        const cache = new SessionCache(store, createPublisher([]))
        const allocatedId = crypto.randomUUID()

        const stub = store.sessions.getOrCreateSession(
            `machine-spawn:${allocatedId}`,
            {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'claude',
                machineId: 'machine-1',
                startedBy: 'runner',
                startedFromRunner: true,
            },
            null,
            'default',
            undefined,
            undefined,
            undefined,
            allocatedId
        )
        expect(stub.tag).toBe(`machine-spawn:${allocatedId}`)
        cache.refreshSession(allocatedId)

        await cache.setSessionExternalRefs(allocatedId, [{
            kind: 'github_pr',
            repo: 'tiann/hapi',
            number: 1163,
            url: 'https://github.com/tiann/hapi/pull/1163',
            role: 'primary',
            source: 'user',
            linkedAt: 1,
        }])

        const afterLink = store.sessions.getSessionByNamespace(allocatedId, 'default')
        expect(afterLink?.tag).toBe(`machine-spawn:${allocatedId}`)

        const cliTag = crypto.randomUUID()
        const adopted = store.sessions.adoptPreallocatedSession(
            allocatedId,
            cliTag,
            {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'claude',
                machineId: 'machine-1',
                startedBy: 'runner',
                startedFromRunner: true,
                hostPid: 4242,
            },
            { controlledByUser: false },
            'default'
        )
        expect(adopted.tag).toBe(cliTag)
        const meta = adopted.metadata as { externalRefs?: unknown[]; hostPid?: number }
        expect(meta.hostPid).toBe(4242)
        expect(Array.isArray(meta.externalRefs)).toBe(true)
        expect(meta.externalRefs).toHaveLength(1)
    })

    it('preserves global pin from old session when merging into resumed session', async () => {
        const store = new Store(':memory:')
        const events: SyncEvent[] = []
        const cache = new SessionCache(store, createPublisher(events))

        const oldSession = cache.getOrCreateSession(
            'session-global-pin-old',
            { path: '/tmp/project', host: 'localhost', flavor: 'codex' },
            null,
            'default'
        )
        store.sessions.setSessionPinMode(oldSession.id, 'global', 'default')
        const newSession = cache.getOrCreateSession(
            'session-global-pin-new',
            { path: '/tmp/project', host: 'localhost', flavor: 'codex' },
            null,
            'default'
        )

        await cache.mergeSessions(oldSession.id, newSession.id, 'default')

        expect(store.sessions.getSession(oldSession.id)).toBeNull()
        expect(store.sessions.getSession(newSession.id)?.pinned).toBe(false)
        expect(store.sessions.getSession(newSession.id)?.globalPinned).toBe(true)
        expect(cache.getSession(newSession.id)?.globalPinned).toBe(true)
    })

    it('keeps a global-pinned merge target when the source is only project-pinned', async () => {
        const store = new Store(':memory:')
        const events: SyncEvent[] = []
        const cache = new SessionCache(store, createPublisher(events))

        const oldSession = cache.getOrCreateSession(
            'session-pin-downgrade-old',
            { path: '/tmp/project', host: 'localhost', flavor: 'codex' },
            null,
            'default'
        )
        store.sessions.setSessionPinMode(oldSession.id, 'project', 'default')
        const newSession = cache.getOrCreateSession(
            'session-pin-downgrade-new',
            { path: '/tmp/project', host: 'localhost', flavor: 'codex' },
            null,
            'default'
        )
        store.sessions.setSessionPinMode(newSession.id, 'global', 'default')

        await cache.mergeSessions(oldSession.id, newSession.id, 'default')

        expect(store.sessions.getSession(oldSession.id)).toBeNull()
        expect(store.sessions.getSession(newSession.id)?.pinned).toBe(false)
        expect(store.sessions.getSession(newSession.id)?.globalPinned).toBe(true)
        expect(cache.getSession(newSession.id)?.globalPinned).toBe(true)
    })

    it('accepts a merge target pinned concurrently during pin preservation', async () => {
        const store = new Store(':memory:')
        const events: SyncEvent[] = []
        const cache = new SessionCache(store, createPublisher(events))

        const oldSession = cache.getOrCreateSession(
            'session-pin-race-old',
            { path: '/tmp/project', host: 'localhost', flavor: 'codex' },
            null,
            'default'
        )
        const newSession = cache.getOrCreateSession(
            'session-pin-race-new',
            { path: '/tmp/project', host: 'localhost', flavor: 'codex' },
            null,
            'default'
        )
        store.sessions.setSessionPinMode(oldSession.id, 'project', 'default')

        const setSessionPinMode = store.sessions.setSessionPinMode.bind(store.sessions)
        store.sessions.setSessionPinMode = ((sessionId, mode, namespace) => {
            setSessionPinMode(sessionId, mode, namespace)
            return false
        }) as typeof store.sessions.setSessionPinMode

        await cache.mergeSessions(oldSession.id, newSession.id, 'default')

        expect(store.sessions.getSession(oldSession.id)).toBeNull()
        expect(store.sessions.getSession(newSession.id)?.pinned).toBe(true)
        expect(cache.getSession(newSession.id)?.pinned).toBe(true)
    })

    it('keeps a concurrent global pin on the merge target when the source is project-pinned', async () => {
        const store = new Store(':memory:')
        const events: SyncEvent[] = []
        const cache = new SessionCache(store, createPublisher(events))

        const oldSession = cache.getOrCreateSession(
            'session-pin-global-race-old',
            { path: '/tmp/project', host: 'localhost', flavor: 'codex' },
            null,
            'default'
        )
        const newSession = cache.getOrCreateSession(
            'session-pin-global-race-new',
            { path: '/tmp/project', host: 'localhost', flavor: 'codex' },
            null,
            'default'
        )
        store.sessions.setSessionPinMode(oldSession.id, 'project', 'default')

        const getSessionByNamespace = store.sessions.getSessionByNamespace.bind(store.sessions)
        let targetReads = 0
        store.sessions.getSessionByNamespace = ((sessionId, namespace) => {
            if (sessionId === newSession.id && ++targetReads === 1) {
                store.sessions.setSessionPinMode(newSession.id, 'global', 'default')
            }
            return getSessionByNamespace(sessionId, namespace)
        }) as typeof store.sessions.getSessionByNamespace

        await cache.mergeSessions(oldSession.id, newSession.id, 'default')

        expect(store.sessions.getSession(oldSession.id)).toBeNull()
        expect(store.sessions.getSession(newSession.id)?.pinned).toBe(false)
        expect(store.sessions.getSession(newSession.id)?.globalPinned).toBe(true)
        expect(cache.getSession(newSession.id)?.globalPinned).toBe(true)
    })

    it('preserves the latest source pin when it changes during a merge', async () => {
        const store = new Store(':memory:')
        const events: SyncEvent[] = []
        const cache = new SessionCache(store, createPublisher(events))

        const oldSession = cache.getOrCreateSession(
            'session-source-pin-race-old',
            { path: '/tmp/project', host: 'localhost', flavor: 'codex' },
            null,
            'default'
        )
        const newSession = cache.getOrCreateSession(
            'session-source-pin-race-new',
            { path: '/tmp/project', host: 'localhost', flavor: 'codex' },
            null,
            'default'
        )

        const getSessionByNamespace = store.sessions.getSessionByNamespace.bind(store.sessions)
        let sourceReads = 0
        store.sessions.getSessionByNamespace = ((sessionId, namespace) => {
            if (sessionId === oldSession.id && ++sourceReads === 2) {
                store.sessions.setSessionPinMode(oldSession.id, 'project', 'default')
            }
            return getSessionByNamespace(sessionId, namespace)
        }) as typeof store.sessions.getSessionByNamespace

        await cache.mergeSessions(oldSession.id, newSession.id, 'default')

        expect(store.sessions.getSession(oldSession.id)).toBeNull()
        expect(store.sessions.getSession(newSession.id)?.pinned).toBe(true)
        expect(cache.getSession(newSession.id)?.pinned).toBe(true)
    })

    it('persists applied session model updates, including clear-to-auto', () => {
        const store = new Store(':memory:')
        const events: SyncEvent[] = []
        const cache = new SessionCache(store, createPublisher(events))

        const session = cache.getOrCreateSession(
            'session-model-config',
            { path: '/tmp/project', host: 'localhost', flavor: 'claude' },
            null,
            'default',
            'sonnet'
        )

        cache.applySessionConfig(session.id, { model: 'opus[1m]' })
        expect(cache.getSession(session.id)?.model).toBe('opus[1m]')
        expect(store.sessions.getSession(session.id)?.model).toBe('opus[1m]')

        cache.applySessionConfig(session.id, { model: null })
        expect(cache.getSession(session.id)?.model).toBeNull()
        expect(store.sessions.getSession(session.id)?.model).toBeNull()
    })

    it('ignores stale keepalive model values after an applied config update', () => {
        const originalDateNow = Date.now
        let now = 1_780_000_000_000
        Date.now = () => now
        try {
            const store = new Store(':memory:')
            const events: SyncEvent[] = []
            const cache = new SessionCache(store, createPublisher(events))

            const session = cache.getOrCreateSession(
                'session-model-stale-heartbeat',
                { path: '/tmp/project', host: 'localhost', flavor: 'cursor' },
                null,
                'default',
                'composer-2.5[fast=true]'
            )

            const staleKeepAliveTime = now
            now += 1_000
            cache.applySessionConfig(session.id, { model: 'gpt-5.5[reasoning=medium]' })

            cache.handleSessionAlive({
                sid: session.id,
                time: staleKeepAliveTime,
                thinking: false,
                model: 'composer-2.5[fast=true]'
            })

            expect(cache.getSession(session.id)?.model).toBe('gpt-5.5[reasoning=medium]')
            expect(store.sessions.getSession(session.id)?.model).toBe('gpt-5.5[reasoning=medium]')

            now += 1_000
            cache.handleSessionAlive({
                sid: session.id,
                time: now,
                thinking: false,
                model: 'claude-opus-4-8[effort=high]'
            })

            expect(cache.getSession(session.id)?.model).toBe('claude-opus-4-8[effort=high]')
        } finally {
            Date.now = originalDateNow
        }
    })

    it('syncs cursor spawn model to resolved ACP wire id via keepalive', () => {
        const store = new Store(':memory:')
        const events: SyncEvent[] = []
        const cache = new SessionCache(store, createPublisher(events))

        const session = cache.getOrCreateSession(
            'session-cursor-spawn-model',
            { path: '/tmp/project', host: 'localhost', flavor: 'cursor' },
            null,
            'default',
            'composer-2.5'
        )

        expect(session.model).toBe('composer-2.5')

        cache.handleSessionAlive({
            sid: session.id,
            time: Date.now(),
            thinking: false,
            model: 'composer-2.5[fast=true]'
        })

        expect(cache.getSession(session.id)?.model).toBe('composer-2.5[fast=true]')
        expect(store.sessions.getSession(session.id)?.model).toBe('composer-2.5[fast=true]')
    })

    it('passes cursor spawn model to runner when spawning a remote session', async () => {
        const store = new Store(':memory:')
        const engine = new SyncEngine(
            store,
            {} as never,
            new RpcRegistry(),
            { broadcast() {} } as never
        )

        try {
            engine.getOrCreateMachine(
                'machine-cursor',
                { host: 'localhost', platform: 'linux', happyCliVersion: '0.1.0' },
                null,
                'default'
            )
            engine.handleMachineAlive({ machineId: 'machine-cursor', time: Date.now() })

            let capturedModel: string | undefined
            ;(engine as any).rpcGateway.spawnSession = async (
                _machineId: string,
                _directory: string,
                agent: string,
                model?: string,
                _modelReasoningEffort?: string,
                _yolo?: boolean,
                _sessionType?: string,
                _worktreeName?: string,
                _resumeSessionId?: string,
                _effort?: string,
                _permissionMode?: string,
                _serviceTier?: string,
                existingSessionId?: string,
                _collaborationMode?: string,
                _copilotAgentMode?: string,
                _startingMode?: string,
                _forkSession?: boolean,
                reservedSessionId?: string
            ) => {
                capturedModel = model
                return {
                    type: 'success',
                    sessionId: reservedSessionId ?? existingSessionId ?? 'spawned-cursor-session',
                }
            }

            const result = await engine.spawnSession(
                'machine-cursor',
                '/tmp/project',
                'cursor',
                'composer-2.5[fast=false]',
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                'default'
            )

            expect(result.type).toBe('success')
            expect(capturedModel).toBe('composer-2.5[fast=false]')
            if (result.type === 'success') {
                expect(typeof result.sessionId).toBe('string')
                expect(result.sessionId.length).toBeGreaterThan(0)
                const meta = store.sessions.getSession(result.sessionId)?.metadata as { flavor?: string } | null
                expect(meta?.flavor).toBe('cursor')
            }
        } finally {
            engine.stop()
        }
    })

    it('persists keepalive model changes, including clearing the model', () => {
        const store = new Store(':memory:')
        const events: SyncEvent[] = []
        const cache = new SessionCache(store, createPublisher(events))

        const session = cache.getOrCreateSession(
            'session-model-heartbeat',
            { path: '/tmp/project', host: 'localhost', flavor: 'claude' },
            null,
            'default',
            'sonnet'
        )

        cache.handleSessionAlive({
            sid: session.id,
            time: Date.now(),
            thinking: false,
            model: null
        })

        expect(cache.getSession(session.id)?.model).toBeNull()
        expect(store.sessions.getSession(session.id)?.model).toBeNull()
    })

    it('persists applied session effort updates, including clear-to-auto', () => {
        const store = new Store(':memory:')
        const events: SyncEvent[] = []
        const cache = new SessionCache(store, createPublisher(events))

        const session = cache.getOrCreateSession(
            'session-effort-config',
            { path: '/tmp/project', host: 'localhost', flavor: 'claude' },
            null,
            'default',
            'sonnet',
            'medium'
        )

        cache.applySessionConfig(session.id, { effort: 'max' })
        expect(cache.getSession(session.id)?.effort).toBe('max')
        expect(store.sessions.getSession(session.id)?.effort).toBe('max')

        cache.applySessionConfig(session.id, { effort: null })
        expect(cache.getSession(session.id)?.effort).toBeNull()
        expect(store.sessions.getSession(session.id)?.effort).toBeNull()
    })

    it('persists applied session model reasoning effort updates, including clear-to-default', () => {
        const store = new Store(':memory:')
        const events: SyncEvent[] = []
        const cache = new SessionCache(store, createPublisher(events))

        const session = cache.getOrCreateSession(
            'session-model-reasoning-config',
            { path: '/tmp/project', host: 'localhost', flavor: 'codex' },
            null,
            'default',
            'gpt-5.4',
            undefined,
            'high'
        )

        cache.applySessionConfig(session.id, { modelReasoningEffort: 'xhigh' })
        expect(cache.getSession(session.id)?.modelReasoningEffort).toBe('xhigh')
        expect(store.sessions.getSession(session.id)?.modelReasoningEffort).toBe('xhigh')

        cache.applySessionConfig(session.id, { modelReasoningEffort: null })
        expect(cache.getSession(session.id)?.modelReasoningEffort).toBeNull()
        expect(store.sessions.getSession(session.id)?.modelReasoningEffort).toBeNull()
    })

    it('persists keepalive effort changes, including clearing the effort', () => {
        const store = new Store(':memory:')
        const events: SyncEvent[] = []
        const cache = new SessionCache(store, createPublisher(events))

        const session = cache.getOrCreateSession(
            'session-effort-heartbeat',
            { path: '/tmp/project', host: 'localhost', flavor: 'claude' },
            null,
            'default',
            'sonnet',
            'high'
        )

        cache.handleSessionAlive({
            sid: session.id,
            time: Date.now(),
            thinking: false,
            effort: null
        })

        expect(cache.getSession(session.id)?.effort).toBeNull()
        expect(store.sessions.getSession(session.id)?.effort).toBeNull()
    })

    it('persists keepalive model reasoning effort changes, including clearing the value', () => {
        const store = new Store(':memory:')
        const events: SyncEvent[] = []
        const cache = new SessionCache(store, createPublisher(events))

        const session = cache.getOrCreateSession(
            'session-model-reasoning-heartbeat',
            { path: '/tmp/project', host: 'localhost', flavor: 'codex' },
            null,
            'default',
            'gpt-5.4',
            undefined,
            'high'
        )

        cache.handleSessionAlive({
            sid: session.id,
            time: Date.now(),
            thinking: false,
            modelReasoningEffort: null
        })

        expect(cache.getSession(session.id)?.modelReasoningEffort).toBeNull()
        expect(store.sessions.getSession(session.id)?.modelReasoningEffort).toBeNull()
    })

    it('tracks collaboration mode updates in memory from config and keepalive', () => {
        const store = new Store(':memory:')
        const events: SyncEvent[] = []
        const cache = new SessionCache(store, createPublisher(events))

        const session = cache.getOrCreateSession(
            'session-collaboration-mode',
            { path: '/tmp/project', host: 'localhost', flavor: 'codex' },
            null,
            'default',
            'gpt-5.4'
        )

        cache.applySessionConfig(session.id, { collaborationMode: 'plan' })
        expect(cache.getSession(session.id)?.collaborationMode).toBe('plan')

        cache.handleSessionAlive({
            sid: session.id,
            time: Date.now(),
            thinking: false,
            collaborationMode: 'default'
        })
        expect(cache.getSession(session.id)?.collaborationMode).toBe('default')
    })

    it('touches session updatedAt when new message activity is recorded', () => {
        const store = new Store(':memory:')
        const events: SyncEvent[] = []
        const cache = new SessionCache(store, createPublisher(events))

        const session = cache.getOrCreateSession(
            'session-message-activity',
            { path: '/tmp/project', host: 'localhost', flavor: 'codex' },
            null,
            'default'
        )
        const activityAt = session.updatedAt + 60_000

        cache.recordSessionActivity(session.id, activityAt)

        expect(store.sessions.getSession(session.id)?.updatedAt).toBe(activityAt)
        expect(cache.getSession(session.id)?.updatedAt).toBe(activityAt)
        expect(events).toContainEqual({
            type: 'session-updated',
            sessionId: session.id,
            namespace: 'default',
            data: { updatedAt: activityAt }
        })
    })

    it('rejects active session config updates when CLI ignores requested keys', async () => {
        const store = new Store(':memory:')
        const engine = new SyncEngine(
            store,
            { of: () => ({ to: () => ({ emit() {} }) }) } as never,
            new RpcRegistry(),
            { broadcast() {} } as never
        )

        try {
            const session = engine.getOrCreateSession(
                'session-config-ignored',
                { path: '/tmp/project', host: 'localhost', flavor: 'opencode' },
                null,
                'default'
            )
            engine.handleSessionAlive({ sid: session.id, time: Date.now() })
            ;(engine as any).rpcGateway.requestSessionConfig = async () => ({ applied: {} })

            await expect(
                engine.applySessionConfig(session.id, { modelReasoningEffort: 'high' })
            ).rejects.toThrow('Session did not apply modelReasoningEffort')
            expect(engine.getSession(session.id)?.modelReasoningEffort).toBeNull()
        } finally {
            engine.stop()
        }
    })

    it('touches session updatedAt when web sends a message through sync engine', async () => {
        const store = new Store(':memory:')
        const engine = new SyncEngine(
            store,
            { of: () => ({ to: () => ({ emit() {} }) }) } as never,
            new RpcRegistry(),
            { broadcast() {} } as never
        )

        try {
            const session = engine.getOrCreateSession(
                'session-web-message-activity',
                { path: '/tmp/project', host: 'localhost', flavor: 'codex' },
                null,
                'default'
            )
            const before = store.sessions.getSession(session.id)?.updatedAt ?? 0

            await new Promise((resolve) => setTimeout(resolve, 2))
            await engine.sendMessage(session.id, { text: 'hello' })

            const after = store.sessions.getSession(session.id)?.updatedAt ?? 0
            expect(after).toBeGreaterThan(before)
            expect(engine.getSession(session.id)?.updatedAt).toBe(after)
        } finally {
            engine.stop()
        }
    })

    it('records CLI user text activity but stores and broadcasts ready without recording activity', () => {
        const store = new Store(':memory:')
        const events: SyncEvent[] = []
        const cache = new SessionCache(store, createPublisher(events))
        const session = cache.getOrCreateSession(
            'session-cli-message-activity',
            { path: '/tmp/project', host: 'localhost', flavor: 'codex' },
            null,
            'default'
        )
        const handlers = new Map<string, (payload: unknown) => void>()
        const activity: Array<{ sessionId: string; updatedAt: number }> = []
        const roomEvents: unknown[] = []

        registerSessionHandlers({
            on: (event: string, handler: (payload: unknown) => void) => {
                handlers.set(event, handler)
            },
            to: () => ({ emit: (_event: string, update: unknown) => roomEvents.push(update) })
        } as never, {
            store,
            resolveSessionAccess: (sessionId) => {
                const stored = store.sessions.getSessionByNamespace(sessionId, 'default')
                return stored ? { ok: true, value: stored } : { ok: false, reason: 'not-found' }
            },
            emitAccessError: () => {},
            onSessionActivity: (sessionId, updatedAt) => {
                activity.push({ sessionId, updatedAt })
            }
        })

        handlers.get('message')?.({
            sid: session.id,
            message: JSON.stringify({ role: 'user', content: { type: 'text', text: 'hello' } })
        })
        handlers.get('message')?.({
            sid: session.id,
            message: JSON.stringify({
                role: 'agent',
                content: {
                    type: 'event',
                    data: { type: 'ready' }
                }
            })
        })

        const messages = store.messages.getMessages(session.id)
        expect(messages).toHaveLength(2)
        expect(roomEvents).toHaveLength(2)
        expect(activity).toHaveLength(1)
        expect(activity[0].sessionId).toBe(session.id)
        expect(activity[0].updatedAt).toBe(messages[0]?.createdAt)
    })

    it('sets background tasks from Claude background_tasks_changed snapshots', () => {
        const store = new Store(':memory:')
        const events: SyncEvent[] = []
        const cache = new SessionCache(store, createPublisher(events))
        const session = cache.getOrCreateSession(
            'session-cli-background-tasks',
            { path: '/tmp/project', host: 'localhost', flavor: 'claude' },
            null,
            'default'
        )
        const handlers = new Map<string, (payload: unknown) => void>()

        registerSessionHandlers({
            on: (event: string, handler: (payload: unknown) => void) => {
                handlers.set(event, handler)
            },
            to: () => ({ emit: () => {} })
        } as never, {
            store,
            resolveSessionAccess: (sessionId) => {
                const stored = store.sessions.getSessionByNamespace(sessionId, 'default')
                return stored ? { ok: true, value: stored } : { ok: false, reason: 'not-found' }
            },
            emitAccessError: () => {},
            onBackgroundTasks: (sessionId, tasks) => cache.setBackgroundTasks(sessionId, tasks)
        })
        const send = (data: unknown) => handlers.get('message')?.({
            sid: session.id,
            message: JSON.stringify({ role: 'agent', content: { type: 'output', data } })
        })
        const snapshot = (taskIds: string[]) => send({
            type: 'system',
            subtype: 'background_tasks_changed',
            uuid: `snapshot-${taskIds.length}`,
            tasks: taskIds.map((task_id) => ({
                task_id,
                task_type: 'local_bash',
                description: `run ${task_id}`,
                ...(task_id === 'b1' ? { callId: 'call-1' } : {})
            }))
        })

        snapshot(['b1', 'b2'])
        expect(cache.getSession(session.id)?.backgroundTaskCount).toBe(2)
        expect(cache.getSession(session.id)?.backgroundTasks).toEqual([
            { id: 'b1', type: 'local_bash', description: 'run b1', callId: 'call-1' },
            { id: 'b2', type: 'local_bash', description: 'run b2' }
        ])

        // The Bash tool result that announces a background task is not a count signal.
        send({
            type: 'user',
            uuid: 'tool-result',
            message: {
                role: 'user',
                content: [{ type: 'tool_result', tool_use_id: 't1', content: 'Command running in background with ID: b3.' }]
            }
        })
        expect(cache.getSession(session.id)?.backgroundTaskCount).toBe(2)

        snapshot([])
        expect(cache.getSession(session.id)?.backgroundTaskCount).toBe(0)
        // Snapshots are session state, not chat rows; only the tool result is stored.
        expect(store.messages.getMessages(session.id)).toHaveLength(1)
        expect(events
            .filter((event) => event.type === 'session-updated' && event.sessionId === session.id)
            .map((event) => (event as { data?: { backgroundTaskCount?: number } }).data?.backgroundTaskCount)
            .filter((count) => count !== undefined)
        ).toEqual([2, 0])
        expect(events
            .filter((event) => event.type === 'session-updated' && event.sessionId === session.id)
            .flatMap((event) => (event as { data?: { backgroundTasks?: unknown[] } }).data?.backgroundTasks ?? [])
        ).toContainEqual({ id: 'b1', type: 'local_bash', description: 'run b1', callId: 'call-1' })
    })

    it('records activity only for the first messages-consumed transition while retaining duplicate acknowledgements', () => {
        const originalDateNow = Date.now
        let now = 1_000
        Date.now = () => now
        try {
            const store = new Store(':memory:')
            const events: SyncEvent[] = []
            const cache = new SessionCache(store, createPublisher(events))
            const session = cache.getOrCreateSession(
                'session-cli-consumed-activity',
                { path: '/tmp/project', host: 'localhost', flavor: 'codex' },
                null,
                'default'
            )
            const queued = store.messages.addMessage(
                session.id,
                { role: 'user', content: { type: 'text', text: 'hello' } },
                'local-activity'
            )
            const handlers = new Map<string, (payload: unknown) => void>()
            const activity: Array<{ sessionId: string; updatedAt: number }> = []
            const webEvents: SyncEvent[] = []

            registerSessionHandlers({
                on: (event: string, handler: (payload: unknown) => void) => {
                    handlers.set(event, handler)
                },
                to: () => ({ emit() {} })
            } as never, {
                store,
                resolveSessionAccess: (sessionId) => {
                    const stored = store.sessions.getSessionByNamespace(sessionId, 'default')
                    return stored ? { ok: true, value: stored } : { ok: false, reason: 'not-found' }
                },
                emitAccessError: () => {},
                onSessionActivity: (sessionId, updatedAt) => {
                    activity.push({ sessionId, updatedAt })
                    cache.recordSessionActivity(sessionId, updatedAt)
                },
                onWebappEvent: (event) => webEvents.push(event)
            })

            now = 2_000
            handlers.get('messages-consumed')?.({ sid: session.id, localIds: ['local-activity'] })
            now = 3_000
            handlers.get('messages-consumed')?.({ sid: session.id, localIds: ['local-activity'] })
            now = 4_000
            handlers.get('message')?.({
                sid: session.id,
                message: JSON.stringify({
                    role: 'agent',
                    content: { type: 'event', data: { type: 'ready' } }
                })
            })

            const invoked = store.messages.getMessages(session.id).find((message) => message.id === queued.id)
            expect(invoked?.invokedAt).toBe(2_000)
            expect(activity).toEqual([
                { sessionId: session.id, updatedAt: 2_000 },
                { sessionId: session.id, updatedAt: 2_000 }
            ])
            expect(store.sessions.getSession(session.id)?.updatedAt).toBe(2_000)
            expect(events.filter((event) => event.type === 'session-updated')).toHaveLength(1)
            expect(webEvents.filter((event) => event.type === 'messages-consumed')).toHaveLength(2)
        } finally {
            Date.now = originalDateNow
        }
    })

    it('replays the persisted invocation timestamp after the first activity callback fails', () => {
        const originalDateNow = Date.now
        const originalConsoleError = console.error
        let now = 1_000
        Date.now = () => now
        console.error = () => {}
        try {
            const store = new Store(':memory:')
            const session = store.sessions.getOrCreateSession(
                'session-cli-consumed-replay',
                { path: '/tmp/project', host: 'localhost', flavor: 'codex' },
                null,
                'default'
            )
            store.messages.addMessage(
                session.id,
                { role: 'user', content: { type: 'text', text: 'hello' } },
                'local-replay'
            )
            const handlers = new Map<string, (payload: unknown) => void>()
            const activity: Array<{ sessionId: string; updatedAt: number }> = []
            const webEvents: SyncEvent[] = []
            let failActivity = true

            registerSessionHandlers({
                on: (event: string, handler: (payload: unknown) => void) => {
                    handlers.set(event, handler)
                },
                to: () => ({ emit() {} })
            } as never, {
                store,
                resolveSessionAccess: (sessionId) => {
                    const stored = store.sessions.getSessionByNamespace(sessionId, 'default')
                    return stored ? { ok: true, value: stored } : { ok: false, reason: 'not-found' }
                },
                emitAccessError: () => {},
                onSessionActivity: (sessionId, updatedAt) => {
                    if (failActivity) throw new Error('activity callback failed')
                    activity.push({ sessionId, updatedAt })
                },
                onWebappEvent: (event) => webEvents.push(event)
            })

            now = 2_000
            handlers.get('messages-consumed')?.({ sid: session.id, localIds: ['local-replay'] })
            failActivity = false
            now = 3_000
            handlers.get('messages-consumed')?.({ sid: session.id, localIds: ['local-replay'] })

            expect(store.messages.getLocalMessageStates(session.id, ['local-replay']))
                .toEqual([{ localId: 'local-replay', invokedAt: 2_000 }])
            expect(store.sessions.getSession(session.id)?.updatedAt).toBe(2_000)
            expect(activity).toEqual([{ sessionId: session.id, updatedAt: 2_000 }])
            expect(webEvents.filter((event) => event.type === 'messages-consumed').map((event) => event.invokedAt))
                .toEqual([2_000, 3_000])
        } finally {
            Date.now = originalDateNow
            console.error = originalConsoleError
        }
    })

    it('uses the newest persisted invocation timestamp for a partial messages-consumed batch', () => {
        const originalDateNow = Date.now
        let now = 1_000
        Date.now = () => now
        try {
            const store = new Store(':memory:')
            const session = store.sessions.getOrCreateSession(
                'session-cli-consumed-partial',
                { path: '/tmp/project', host: 'localhost', flavor: 'codex' },
                null,
                'default'
            )
            store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'old' } }, 'local-old')
            store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'fresh' } }, 'local-fresh')
            store.messages.markMessagesInvoked(session.id, ['local-old'], 1_500)
            const handlers = new Map<string, (payload: unknown) => void>()
            const activity: Array<{ sessionId: string; updatedAt: number }> = []
            const webEvents: SyncEvent[] = []

            registerSessionHandlers({
                on: (event: string, handler: (payload: unknown) => void) => {
                    handlers.set(event, handler)
                },
                to: () => ({ emit() {} })
            } as never, {
                store,
                resolveSessionAccess: (sessionId) => {
                    const stored = store.sessions.getSessionByNamespace(sessionId, 'default')
                    return stored ? { ok: true, value: stored } : { ok: false, reason: 'not-found' }
                },
                emitAccessError: () => {},
                onSessionActivity: (sessionId, updatedAt) => activity.push({ sessionId, updatedAt }),
                onWebappEvent: (event) => webEvents.push(event)
            })

            now = 2_000
            handlers.get('messages-consumed')?.({ sid: session.id, localIds: ['local-old', 'local-fresh'] })

            expect(store.messages.getLocalMessageStates(session.id, ['local-old', 'local-fresh']))
                .toEqual([
                    { localId: 'local-old', invokedAt: 1_500 },
                    { localId: 'local-fresh', invokedAt: 2_000 }
                ])
            expect(activity).toEqual([{ sessionId: session.id, updatedAt: 2_000 }])
            expect(webEvents.filter((event) => event.type === 'messages-consumed').map((event) => event.invokedAt))
                .toEqual([2_000])
        } finally {
            Date.now = originalDateNow
        }
    })

    it('keeps the batch ACK timestamp for heterogeneous sibling-preinvoked and unknown IDs', () => {
        const originalDateNow = Date.now
        let now = 1_000
        Date.now = () => now
        try {
            const store = new Store(':memory:')
            const events: SyncEvent[] = []
            const cache = new SessionCache(store, createPublisher(events))
            const session = cache.getOrCreateSession(
                'session-cli-consumed-sibling-preinvoked',
                { path: '/tmp/project', host: 'localhost', flavor: 'codex' },
                null,
                'default'
            )
            store.messages.addMessage(
                session.id,
                { role: 'user', content: { type: 'text', text: 'already sent by sibling' } },
                'local-sibling-preinvoked'
            )
            store.messages.addMessage(
                session.id,
                { role: 'user', content: { type: 'text', text: 'second sibling send' } },
                'local-sibling-preinvoked-newer'
            )
            store.messages.markMessagesInvoked(session.id, ['local-sibling-preinvoked'], 1_500)
            store.messages.markMessagesInvoked(session.id, ['local-sibling-preinvoked-newer'], 1_800)
            const handlers = new Map<string, (payload: unknown) => void>()
            const activity: Array<{ sessionId: string; updatedAt: number }> = []
            const webEvents: SyncEvent[] = []

            registerSessionHandlers({
                on: (event: string, handler: (payload: unknown) => void) => {
                    handlers.set(event, handler)
                },
                to: () => ({ emit() {} })
            } as never, {
                store,
                resolveSessionAccess: (sessionId) => {
                    const stored = store.sessions.getSessionByNamespace(sessionId, 'default')
                    return stored ? { ok: true, value: stored } : { ok: false, reason: 'not-found' }
                },
                emitAccessError: () => {},
                onSessionActivity: (sessionId, updatedAt) => {
                    activity.push({ sessionId, updatedAt })
                    cache.recordSessionActivity(sessionId, updatedAt)
                },
                onWebappEvent: (event) => webEvents.push(event)
            })

            now = 2_000
            handlers.get('messages-consumed')?.({
                sid: session.id,
                localIds: ['local-sibling-preinvoked', 'local-sibling-preinvoked-newer', 'local-unknown']
            })

            expect(store.messages.getLocalMessageStates(session.id, [
                'local-sibling-preinvoked',
                'local-sibling-preinvoked-newer'
            ])).toEqual([
                { localId: 'local-sibling-preinvoked', invokedAt: 1_500 },
                { localId: 'local-sibling-preinvoked-newer', invokedAt: 1_800 }
            ])
            expect(activity).toEqual([{ sessionId: session.id, updatedAt: 1_000 }])
            expect(store.sessions.getSession(session.id)?.updatedAt).toBe(1_000)
            expect(events.filter((event) => event.type === 'session-updated')).toHaveLength(0)
            expect(webEvents.filter((event) => event.type === 'messages-consumed').map((event) => event.invokedAt))
                .toEqual([2_000])
        } finally {
            Date.now = originalDateNow
        }
    })

    it('keeps the ACK timestamp for messages-consumed SSE when local IDs are unknown', () => {
        const originalDateNow = Date.now
        let now = 1_000
        Date.now = () => now
        try {
            const store = new Store(':memory:')
            const session = store.sessions.getOrCreateSession(
                'session-cli-consumed-unknown-id',
                { path: '/tmp/project', host: 'localhost', flavor: 'codex' },
                null,
                'default'
            )
            const handlers = new Map<string, (payload: unknown) => void>()
            const webEvents: SyncEvent[] = []

            registerSessionHandlers({
                on: (event: string, handler: (payload: unknown) => void) => {
                    handlers.set(event, handler)
                },
                to: () => ({ emit() {} })
            } as never, {
                store,
                resolveSessionAccess: (sessionId) => {
                    const stored = store.sessions.getSessionByNamespace(sessionId, 'default')
                    return stored ? { ok: true, value: stored } : { ok: false, reason: 'not-found' }
                },
                emitAccessError: () => {},
                onWebappEvent: (event) => webEvents.push(event)
            })

            now = 2_000
            handlers.get('messages-consumed')?.({ sid: session.id, localIds: ['local-unknown'] })

            expect(webEvents.filter((event) => event.type === 'messages-consumed').map((event) => event.invokedAt))
                .toEqual([2_000])
        } finally {
            Date.now = originalDateNow
        }
    })

    it('does not report session activity for CLI tool messages', () => {
        const store = new Store(':memory:')
        const events: SyncEvent[] = []
        const cache = new SessionCache(store, createPublisher(events))
        const session = cache.getOrCreateSession(
            'session-cli-tool-activity',
            { path: '/tmp/project', host: 'localhost', flavor: 'codex' },
            null,
            'default'
        )
        const handlers = new Map<string, (payload: unknown) => void>()
        const activity: Array<{ sessionId: string; updatedAt: number }> = []

        registerSessionHandlers({
            on: (event: string, handler: (payload: unknown) => void) => {
                handlers.set(event, handler)
            },
            to: () => ({ emit() {} })
        } as never, {
            store,
            resolveSessionAccess: (sessionId) => {
                const stored = store.sessions.getSessionByNamespace(sessionId, 'default')
                return stored ? { ok: true, value: stored } : { ok: false, reason: 'not-found' }
            },
            emitAccessError: () => {},
            onSessionActivity: (sessionId, updatedAt) => {
                activity.push({ sessionId, updatedAt })
            }
        })

        handlers.get('message')?.({
            sid: session.id,
            message: JSON.stringify({
                role: 'agent',
                content: {
                    type: 'codex',
                    data: {
                        type: 'tool-call',
                        name: 'CodexBash',
                        callId: 'call-1',
                        input: { cmd: 'date' }
                    }
                }
            })
        })
        handlers.get('message')?.({
            sid: session.id,
            message: JSON.stringify({
                role: 'agent',
                content: {
                    type: 'codex',
                    data: {
                        type: 'tool-call-result',
                        callId: 'call-1',
                        output: { stdout: 'Sat Apr 25' }
                    }
                }
            })
        })

        expect(activity).toHaveLength(0)
    })

    it('passes the stored model when respawning a resumed session', async () => {
        const store = new Store(':memory:')
        const engine = new SyncEngine(
            store,
            {} as never,
            new RpcRegistry(),
            { broadcast() {} } as never
        )

        try {
            const session = engine.getOrCreateSession(
                'session-model-resume',
                {
                    path: '/tmp/project',
                    host: 'localhost',
                    machineId: 'machine-1',
                    flavor: 'codex',
                    codexSessionId: 'codex-thread-1'
                },
                null,
                'default',
                'gpt-5.4'
            )
            engine.getOrCreateMachine(
                'machine-1',
                { host: 'localhost', platform: 'linux', happyCliVersion: '0.1.0' },
                null,
                'default'
            )
            engine.handleMachineAlive({ machineId: 'machine-1', time: Date.now() })

            let capturedModel: string | undefined
            let capturedModelReasoningEffort: string | undefined
            let capturedEffort: string | undefined
            ;(engine as any).rpcGateway.spawnSession = async (
                _machineId: string,
                _directory: string,
                _agent: string,
                model?: string,
                modelReasoningEffort?: string,
                _yolo?: boolean,
                _sessionType?: string,
                _worktreeName?: string,
                _resumeSessionId?: string,
                effort?: string
            ) => {
                capturedModel = model
                capturedModelReasoningEffort = modelReasoningEffort
                capturedEffort = effort
                return { type: 'success', sessionId: session.id }
            }
            ;(engine as any).waitForSessionActive = async () => true

            const result = await engine.resumeSession(session.id, 'default')

            expect(result).toEqual({ type: 'success', sessionId: session.id })
            expect(capturedModel).toBe('gpt-5.4')
            expect(capturedModelReasoningEffort).toBeUndefined()
            expect(capturedEffort).toBeUndefined()
        } finally {
            engine.stop()
        }
    })

    it('passes the stored model reasoning effort when respawning a resumed Codex session', async () => {
        const store = new Store(':memory:')
        const engine = new SyncEngine(
            store,
            {} as never,
            new RpcRegistry(),
            { broadcast() {} } as never
        )

        try {
            const session = engine.getOrCreateSession(
                'session-model-reasoning-resume',
                {
                    path: '/tmp/project',
                    host: 'localhost',
                    machineId: 'machine-1',
                    flavor: 'codex',
                    codexSessionId: 'codex-thread-1'
                },
                null,
                'default',
                'gpt-5.4',
                undefined,
                'xhigh'
            )
            engine.getOrCreateMachine(
                'machine-1',
                { host: 'localhost', platform: 'linux', happyCliVersion: '0.1.0' },
                null,
                'default'
            )
            engine.handleMachineAlive({ machineId: 'machine-1', time: Date.now() })

            let capturedModelReasoningEffort: string | undefined
            ;(engine as any).rpcGateway.spawnSession = async (
                _machineId: string,
                _directory: string,
                _agent: string,
                _model?: string,
                modelReasoningEffort?: string
            ) => {
                capturedModelReasoningEffort = modelReasoningEffort
                return { type: 'success', sessionId: session.id }
            }
            ;(engine as any).waitForSessionActive = async () => true

            const result = await engine.resumeSession(session.id, 'default')

            expect(result).toEqual({ type: 'success', sessionId: session.id })
            expect(capturedModelReasoningEffort).toBe('xhigh')
        } finally {
            engine.stop()
        }
    })

    it('marks a resumed session active in hub cache before returning success without persisting runtime active state', async () => {
        const store = new Store(':memory:')
        const events: unknown[] = []
        const engine = new SyncEngine(
            store,
            {} as never,
            new RpcRegistry(),
            { broadcast(event: unknown) { events.push(event) } } as never
        )

        try {
            const session = engine.getOrCreateSession(
                'session-resume-active-state',
                {
                    path: '/tmp/project',
                    host: 'localhost',
                    machineId: 'machine-1',
                    flavor: 'codex',
                    codexSessionId: 'codex-thread-1'
                },
                null,
                'default',
                'gpt-5.4'
            )
            engine.getOrCreateMachine(
                'machine-1',
                { host: 'localhost', platform: 'linux', happyCliVersion: '0.1.0' },
                null,
                'default'
            )
            engine.handleMachineAlive({ machineId: 'machine-1', time: Date.now() })

            ;(engine as any).rpcGateway.spawnSession = async () => ({ type: 'success', sessionId: session.id })
            ;(engine as any).waitForSessionActive = async () => true

            const result = await engine.resumeSession(session.id, 'default')

            expect(result).toEqual({ type: 'success', sessionId: session.id })
            expect(engine.getSession(session.id)?.active).toBe(true)
            // 中文注释：active=true 是运行时状态，不能跨 Hub 重启持久化；否则旧会话会在重启后假在线。
            expect(store.sessions.getSession(session.id)?.active).toBe(false)
            expect(events.some((event) => {
                const record = event as { type?: string; sessionId?: string; data?: { active?: boolean } }
                return record.type === 'session-updated'
                    && record.sessionId === session.id
                    && record.data?.active === true
            })).toBe(true)
        } finally {
            engine.stop()
        }
    })

    it('passes resume session ID to rpc gateway when resuming claude session', async () => {
        const store = new Store(':memory:')
        const engine = new SyncEngine(
            store,
            {} as never,
            new RpcRegistry(),
            { broadcast() {} } as never
        )

        try {
            const session = engine.getOrCreateSession(
                'session-claude-resume',
                {
                    path: '/tmp/project',
                    host: 'localhost',
                    machineId: 'machine-1',
                    flavor: 'claude',
                    claudeSessionId: 'claude-session-1'
                },
                null,
                'default',
                'sonnet'
            )
            engine.getOrCreateMachine(
                'machine-1',
                { host: 'localhost', platform: 'linux', happyCliVersion: '0.1.0' },
                null,
                'default'
            )
            engine.handleMachineAlive({ machineId: 'machine-1', time: Date.now() })

            let capturedResumeSessionId: string | undefined
            ;(engine as any).rpcGateway.spawnSession = async (
                _machineId: string,
                _directory: string,
                _agent: string,
                _model?: string,
                _modelReasoningEffort?: string,
                _yolo?: boolean,
                _sessionType?: 'simple' | 'worktree',
                _worktreeName?: string,
                resumeSessionId?: string
            ) => {
                capturedResumeSessionId = resumeSessionId
                return { type: 'success', sessionId: session.id }
            }
            ;(engine as any).waitForSessionActive = async () => true

            const result = await engine.resumeSession(session.id, 'default')

            expect(result).toEqual({ type: 'success', sessionId: session.id })
            expect(capturedResumeSessionId).toBe('claude-session-1')
        } finally {
            engine.stop()
        }
    })

    it('recovers claude resume session ID from stored messages when metadata is missing it', async () => {
        const store = new Store(':memory:')
        const engine = new SyncEngine(
            store,
            {} as never,
            new RpcRegistry(),
            { broadcast() {} } as never
        )

        try {
            const session = engine.getOrCreateSession(
                'session-claude-resume-from-message',
                {
                    path: '/tmp/project',
                    host: 'localhost',
                    machineId: 'machine-1',
                    flavor: 'claude'
                },
                null,
                'default',
                'sonnet'
            )
            store.messages.addMessage(session.id, {
                role: 'agent',
                content: {
                    type: 'output',
                    data: {
                        type: 'assistant',
                        sessionId: '7f5cd4ee-3a76-4601-a7b4-f9eb976bf515'
                    }
                }
            })
            engine.getOrCreateMachine(
                'machine-1',
                { host: 'localhost', platform: 'linux', happyCliVersion: '0.1.0' },
                null,
                'default'
            )
            engine.handleMachineAlive({ machineId: 'machine-1', time: Date.now() })

            let capturedResumeSessionId: string | undefined
            ;(engine as any).rpcGateway.spawnSession = async (
                _machineId: string,
                _directory: string,
                _agent: string,
                _model?: string,
                _modelReasoningEffort?: string,
                _yolo?: boolean,
                _sessionType?: 'simple' | 'worktree',
                _worktreeName?: string,
                resumeSessionId?: string
            ) => {
                capturedResumeSessionId = resumeSessionId
                return { type: 'success', sessionId: session.id }
            }
            ;(engine as any).waitForSessionActive = async () => true

            const result = await engine.resumeSession(session.id, 'default')

            expect(result).toEqual({ type: 'success', sessionId: session.id })
            expect(capturedResumeSessionId).toBe('7f5cd4ee-3a76-4601-a7b4-f9eb976bf515')
            expect(store.sessions.getSession(session.id)?.metadata).toMatchObject({
                claudeSessionId: '7f5cd4ee-3a76-4601-a7b4-f9eb976bf515'
            })
        } finally {
            engine.stop()
        }
    })


    it('recovers the newest claude session ID when stored messages contain multiple IDs', async () => {
        const store = new Store(':memory:')
        const engine = new SyncEngine(
            store,
            {} as never,
            new RpcRegistry(),
            { broadcast() {} } as never
        )

        try {
            const session = engine.getOrCreateSession(
                'session-claude-resume-newest-message',
                {
                    path: '/tmp/project',
                    host: 'localhost',
                    machineId: 'machine-1',
                    flavor: 'claude'
                },
                null,
                'default',
                'sonnet'
            )
            store.messages.addMessage(session.id, {
                role: 'agent',
                content: {
                    type: 'output',
                    data: {
                        type: 'assistant',
                        sessionId: '11111111-1111-4111-8111-111111111111'
                    }
                }
            })
            store.messages.addMessage(session.id, {
                role: 'agent',
                content: {
                    type: 'output',
                    data: {
                        type: 'assistant',
                        sessionId: '22222222-2222-4222-8222-222222222222'
                    }
                }
            })
            engine.getOrCreateMachine(
                'machine-1',
                { host: 'localhost', platform: 'linux', happyCliVersion: '0.1.0' },
                null,
                'default'
            )
            engine.handleMachineAlive({ machineId: 'machine-1', time: Date.now() })

            let capturedResumeSessionId: string | undefined
            ;(engine as any).rpcGateway.spawnSession = async (
                _machineId: string,
                _directory: string,
                _agent: string,
                _model?: string,
                _modelReasoningEffort?: string,
                _yolo?: boolean,
                _sessionType?: 'simple' | 'worktree',
                _worktreeName?: string,
                resumeSessionId?: string
            ) => {
                capturedResumeSessionId = resumeSessionId
                return { type: 'success', sessionId: session.id }
            }
            ;(engine as any).waitForSessionActive = async () => true

            const result = await engine.resumeSession(session.id, 'default')

            expect(result).toEqual({ type: 'success', sessionId: session.id })
            expect(capturedResumeSessionId).toBe('22222222-2222-4222-8222-222222222222')
            expect(store.sessions.getSession(session.id)?.metadata).toMatchObject({
                claudeSessionId: '22222222-2222-4222-8222-222222222222'
            })
        } finally {
            engine.stop()
        }
    })

    it('does not recover a non-UUID sessionId from stored messages', async () => {
        const store = new Store(':memory:')
        const engine = new SyncEngine(
            store,
            {} as never,
            new RpcRegistry(),
            { broadcast() {} } as never
        )

        try {
            const session = engine.getOrCreateSession(
                'session-claude-resume-no-token',
                {
                    path: '/tmp/project',
                    host: 'localhost',
                    machineId: 'machine-1',
                    flavor: 'claude'
                },
                null,
                'default',
                'sonnet'
            )
            store.messages.addMessage(session.id, {
                role: 'agent',
                content: {
                    type: 'output',
                    data: {
                        sessionId: 'hapi-session-id-not-claude-uuid'
                    }
                }
            })

            const result = await engine.resumeSession(session.id, 'default')

            expect(result).toEqual({
                type: 'error',
                message: 'Resume session ID unavailable. Start a new session in this directory, or retry after the agent has initialized.',
                code: 'resume_unavailable'
            })
        } finally {
            engine.stop()
        }
    })

    it('recovers the explicit Codex parent thread when a newer child event exists', async () => {
        const rootThreadId = '33333333-3333-4333-8333-333333333333'
        const childThreadId = '44444444-4444-4444-8444-444444444444'
        const outcome = await runCodexResumeScenario([
            productionCodexMessage({
                type: 'token_count',
                ...productionCodexScope('parent', rootThreadId)
            }),
            productionCodexMessage({
                type: 'agent-run-trace',
                ...productionCodexScope('child', childThreadId, rootThreadId)
            })
        ])

        expect(outcome.result).toEqual({ type: 'success', sessionId: outcome.after.id })
        expect(outcome.capturedResumeSessionIds).toEqual([rootThreadId])
        expect(outcome.after.metadata).toMatchObject({ codexResumePending: { nativeSessionId: rootThreadId } })
        expect([
            outcome.persistedCodexSessionId,
            outcome.cachedCodexSessionId,
            outcome.after.metadataVersion,
            outcome.after.updatedAt
        ]).toEqual([
            rootThreadId,
            rootThreadId,
            outcome.before.metadataVersion + 2, // recovered identity + durable startup fence
            outcome.before.updatedAt
        ])
    })

    it('prefers the Codex resume ID already stored in metadata', async () => {
        const metadataThreadId = 'metadata-codex-thread'
        const messageThreadId = '55555555-5555-4555-8555-555555555555'
        const outcome = await runCodexResumeScenario(
            [productionCodexMessage(productionCodexScope('parent', messageThreadId))],
            metadataThreadId
        )

        expect(outcome.result).toEqual({ type: 'success', sessionId: outcome.after.id })
        expect(outcome.capturedResumeSessionIds).toEqual([metadataThreadId])
        expect(outcome.after).toMatchObject({
            metadata: { codexSessionId: metadataThreadId, codexResumePending: { nativeSessionId: metadataThreadId } },
            metadataVersion: outcome.before.metadataVersion + 1,
            updatedAt: outcome.before.updatedAt
        })
    })

    it('does not recover a Codex thread from before an explicit context reset', async () => {
        const oldThreadId = '88888888-8888-4888-8888-888888888888'
        const outcome = await runCodexResumeScenario([
            productionCodexMessage(productionCodexScope('parent', oldThreadId)),
            productionCodexContextResetMessage()
        ], undefined, { archived: true })

        expect(outcome.result).toMatchObject({ type: 'error', code: 'resume_unavailable' })
        expect(outcome.capturedResumeSessionIds).toEqual([])
        expect(outcome.persistedCodexSessionId).toBeUndefined()
        expect(outcome.after.metadata).toMatchObject({
            lifecycleState: 'archived',
            archivedBy: 'cli',
            archiveReason: 'Context reset before exit'
        })
    })

    it('recovers a new Codex parent thread created after a context reset', async () => {
        const oldThreadId = '88888888-8888-4888-8888-888888888888'
        const newThreadId = '99999999-9999-4999-8999-999999999999'
        const outcome = await runCodexResumeScenario([
            productionCodexMessage(productionCodexScope('parent', oldThreadId)),
            productionCodexContextResetMessage(),
            productionCodexMessage(productionCodexScope('parent', newThreadId))
        ])

        expect(outcome.result).toEqual({ type: 'success', sessionId: outcome.after.id })
        expect(outcome.capturedResumeSessionIds).toEqual([newThreadId])
        expect(outcome.persistedCodexSessionId).toBe(newThreadId)
    })

    it('does not treat raw user /clear text as a Codex context reset boundary', async () => {
        const threadId = '88888888-8888-4888-8888-888888888888'
        const outcome = await runCodexResumeScenario([
            productionCodexMessage(productionCodexScope('parent', threadId)),
            { role: 'user', content: { type: 'text', text: '/clear' } }
        ])

        expect(outcome.result).toEqual({ type: 'success', sessionId: outcome.after.id })
        expect(outcome.capturedResumeSessionIds).toEqual([threadId])
        expect(outcome.persistedCodexSessionId).toBe(threadId)
    })

    it('prefers a Codex resume ID written concurrently during recovery persistence', async () => {
        const messageThreadId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
        const concurrentThreadId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
        const outcome = await runCodexResumeScenario(
            [productionCodexMessage(productionCodexScope('parent', messageThreadId))],
            undefined,
            {
                concurrentMetadata: { codexSessionId: concurrentThreadId }
            }
        )

        expect(outcome.result).toEqual({ type: 'success', sessionId: outcome.after.id })
        expect(outcome.capturedResumeSessionIds).toEqual([concurrentThreadId])
        expect([
            outcome.persistedCodexSessionId,
            outcome.cachedCodexSessionId,
            outcome.after.metadataVersion,
            outcome.after.updatedAt
        ]).toEqual([
            concurrentThreadId,
            concurrentThreadId,
            outcome.before.metadataVersion + 1,
            outcome.before.updatedAt
        ])
    })

    it('retries Codex recovery persistence after an unrelated concurrent metadata write', async () => {
        const messageThreadId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
        const outcome = await runCodexResumeScenario(
            [productionCodexMessage(productionCodexScope('parent', messageThreadId))],
            undefined,
            {
                concurrentMetadata: { name: 'Concurrent rename' }
            }
        )

        expect(outcome.result).toEqual({ type: 'success', sessionId: outcome.after.id })
        expect(outcome.capturedResumeSessionIds).toEqual([messageThreadId])
        expect(outcome.after.metadata).toMatchObject({
            codexSessionId: messageThreadId,
            name: 'Concurrent rename'
        })
        expect([
            outcome.cachedCodexSessionId,
            outcome.after.metadataVersion,
            outcome.after.updatedAt
        ]).toEqual([
            messageThreadId,
            outcome.before.metadataVersion + 2,
            outcome.before.updatedAt
        ])
    })

    const safeParentThreadId = '66666666-6666-4666-8666-666666666666'
    const otherThreadId = '77777777-7777-4777-8777-777777777777'
    const explicitParentEvent = productionCodexScope('parent', safeParentThreadId)
    const rejectedCodexRecoveryCases: Array<[string, Record<string, unknown>[]]> = [
        ['child-only event, including parent_thread_id', [
            productionCodexMessage(productionCodexScope('child', otherThreadId, safeParentThreadId))
        ]],
        ['roleless event', [productionCodexMessage({
            thread_id: safeParentThreadId,
            scope: { threadId: safeParentThreadId }
        })]],
        ['malformed UUID', [productionCodexMessage(productionCodexScope('parent', 'not-a-uuid'))]],
        ['conflicting role aliases', [productionCodexMessage({
            ...explicitParentEvent,
            scopeRole: 'child'
        })]],
        ['conflicting thread IDs', [productionCodexMessage({
            ...explicitParentEvent,
            scope: { role: 'parent', thread_id: otherThreadId, threadId: otherThreadId }
        })]],
        ['valid and malformed thread aliases', [productionCodexMessage({
            ...explicitParentEvent,
            threadId: 'not-a-uuid'
        })]],
        ['unrelated nested payload', [productionCodexMessage({ payload: explicitParentEvent })]],
        ['non-production outer envelopes', [
            { role: 'user', content: { type: 'codex', data: explicitParentEvent } },
            { role: 'agent', content: { type: 'output', data: explicitParentEvent } }
        ]]
    ]

    it.each(rejectedCodexRecoveryCases)('does not recover a Codex resume ID from %s', async (name, messages) => {
        const outcome = await runCodexResumeScenario(messages)

        expect(outcome.result).toMatchObject({ type: 'error', code: 'resume_unavailable' })
        expect([
            outcome.capturedResumeSessionIds,
            outcome.persistedCodexSessionId,
            outcome.after.metadataVersion,
            outcome.after.updatedAt
        ]).toEqual([[], undefined, outcome.before.metadataVersion, outcome.before.updatedAt])
    })

    it('does not let stale default resume option override persisted Codex yolo', async () => {
        const store = new Store(':memory:')
        const engine = new SyncEngine(
            store,
            {} as never,
            new RpcRegistry(),
            { broadcast() {} } as never
        )

        try {
            const session = engine.getOrCreateSession(
                'session-codex-yolo-resume',
                {
                    path: '/tmp/project',
                    host: 'localhost',
                    machineId: 'machine-1',
                    flavor: 'codex',
                    codexSessionId: 'codex-thread-1',
                    preferredPermissionMode: 'yolo'
                },
                null,
                'default',
                'gpt-5'
            )
            engine.getOrCreateMachine(
                'machine-1',
                { host: 'localhost', platform: 'linux', happyCliVersion: '0.1.0' },
                null,
                'default'
            )
            engine.handleMachineAlive({ machineId: 'machine-1', time: Date.now() })

            let capturedPermissionMode: string | undefined
            ;(engine as any).rpcGateway.spawnSession = async (
                _machineId: string,
                _directory: string,
                _agent: string,
                _model?: string,
                _modelReasoningEffort?: string,
                _yolo?: boolean,
                _sessionType?: string,
                _worktreeName?: string,
                _resumeSessionId?: string,
                _effort?: string,
                permissionMode?: string
            ) => {
                capturedPermissionMode = permissionMode
                return { type: 'success', sessionId: session.id }
            }
            ;(engine as any).waitForSessionActive = async () => true

            const result = await engine.resumeSession(session.id, 'default', { permissionMode: 'default' })

            expect(result).toEqual({ type: 'success', sessionId: session.id })
            expect(capturedPermissionMode).toBe('yolo')
        } finally {
            engine.stop()
        }
    })

    it('passes stored Copilot agent mode when respawning a resumed Copilot session', async () => {
        const store = new Store(':memory:')
        const engine = new SyncEngine(
            store,
            {} as never,
            new RpcRegistry(),
            { broadcast() {} } as never
        )

        try {
            const session = engine.getOrCreateSession(
                'session-copilot-agent-mode-resume',
                {
                    path: '/tmp/project',
                    host: 'localhost',
                    machineId: 'machine-1',
                    flavor: 'copilot',
                    copilotSessionId: 'copilot-thread-1'
                },
                null,
                'default',
                'gpt-5'
            )
            await engine.applySessionConfig(session.id, { copilotAgentMode: 'plan' })
            engine.getOrCreateMachine(
                'machine-1',
                { host: 'localhost', platform: 'linux', happyCliVersion: '0.1.0' },
                null,
                'default'
            )
            engine.handleMachineAlive({ machineId: 'machine-1', time: Date.now() })

            let capturedCopilotAgentMode: string | undefined
            ;(engine as any).rpcGateway.spawnSession = async (
                _machineId: string,
                _directory: string,
                _agent: string,
                _model?: string,
                _modelReasoningEffort?: string,
                _yolo?: boolean,
                _sessionType?: string,
                _worktreeName?: string,
                _resumeSessionId?: string,
                _effort?: string,
                _permissionMode?: string,
                _serviceTier?: string,
                _existingSessionId?: string,
                _collaborationMode?: string,
                copilotAgentMode?: string
            ) => {
                capturedCopilotAgentMode = copilotAgentMode
                return { type: 'success', sessionId: session.id }
            }
            ;(engine as any).waitForSessionActive = async () => true

            const result = await engine.resumeSession(session.id, 'default')

            expect(result).toEqual({ type: 'success', sessionId: session.id })
            expect(capturedCopilotAgentMode).toBe('plan')
        } finally {
            engine.stop()
        }
    })

    it('restores the Copilot agent mode from metadata after a hub restart', async () => {
        const store = new Store(':memory:')
        const firstEngine = new SyncEngine(
            store,
            {} as never,
            new RpcRegistry(),
            { broadcast() {} } as never
        )
        const session = firstEngine.getOrCreateSession(
            'session-copilot-agent-mode-restart',
            {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'copilot',
                copilotSessionId: 'copilot-thread-1'
            },
            null,
            'default'
        )
        await firstEngine.applySessionConfig(session.id, { copilotAgentMode: 'autopilot' })
        firstEngine.stop()

        const restartedEngine = new SyncEngine(
            store,
            {} as never,
            new RpcRegistry(),
            { broadcast() {} } as never
        )
        try {
            expect(restartedEngine.getSession(session.id)?.copilotAgentMode).toBe('autopilot')
            expect(store.sessions.getSession(session.id)?.metadata).toEqual(expect.objectContaining({
                preferredCopilotAgentMode: 'autopilot'
            }))
        } finally {
            restartedEngine.stop()
        }
    })

    it('passes the cached permissionMode when respawning a resumed session', async () => {
        const store = new Store(':memory:')
        const engine = new SyncEngine(
            store,
            {} as never,
            new RpcRegistry(),
            { broadcast() {} } as never
        )

        try {
            const session = engine.getOrCreateSession(
                'session-permission-resume',
                {
                    path: '/tmp/project',
                    host: 'localhost',
                    machineId: 'machine-1',
                    flavor: 'claude',
                    claudeSessionId: 'claude-session-perm'
                },
                null,
                'default',
                'sonnet'
            )
            engine.getOrCreateMachine(
                'machine-1',
                { host: 'localhost', platform: 'linux', happyCliVersion: '0.1.0' },
                null,
                'default'
            )
            engine.handleMachineAlive({ machineId: 'machine-1', time: Date.now() })

            engine.handleSessionAlive({
                sid: session.id,
                permissionMode: 'bypassPermissions',
                time: Date.now()
            })
            engine.handleSessionEnd({ sid: session.id, time: Date.now() })

            let capturedPermissionMode: string | undefined
            ;(engine as any).rpcGateway.spawnSession = async (
                _machineId: string,
                _directory: string,
                _agent: string,
                _model?: string,
                _modelReasoningEffort?: string,
                _yolo?: boolean,
                _sessionType?: string,
                _worktreeName?: string,
                _resumeSessionId?: string,
                _effort?: string,
                permissionMode?: string
            ) => {
                capturedPermissionMode = permissionMode
                return { type: 'success', sessionId: session.id }
            }
            ;(engine as any).waitForSessionActive = async () => true

            const result = await engine.resumeSession(session.id, 'default')

            expect(result).toEqual({ type: 'success', sessionId: session.id })
            expect(capturedPermissionMode).toBe('bypassPermissions')
        } finally {
            engine.stop()
        }
    })

    it('resume succeeds when session-alive races ahead of set-session-config and merges spawned session', async () => {
        const store = new Store(':memory:')
        const engine = new SyncEngine(
            store,
            {} as never,
            new RpcRegistry(),
            { broadcast() {} } as never
        )

        try {
            const oldSession = engine.getOrCreateSession(
                'session-resume-config-race',
                {
                    path: '/tmp/project',
                    host: 'localhost',
                    machineId: 'machine-1',
                    flavor: 'codex',
                    codexSessionId: 'codex-thread-race'
                },
                null,
                'default',
                'gpt-5.4'
            )
            engine.getOrCreateMachine(
                'machine-1',
                { host: 'localhost', platform: 'linux', happyCliVersion: '0.1.0' },
                null,
                'default'
            )
            engine.handleMachineAlive({ machineId: 'machine-1', time: Date.now() })
            engine.handleSessionAlive({
                sid: oldSession.id,
                permissionMode: 'yolo',
                time: Date.now()
            })
            engine.handleSessionEnd({ sid: oldSession.id, time: Date.now() })

            const spawnedSession = engine.getOrCreateSession(
                'session-resume-config-race-spawned',
                {
                    path: '/tmp/project',
                    host: 'localhost',
                    machineId: 'machine-1',
                    flavor: 'codex',
                    codexSessionId: 'codex-thread-race'
                },
                null,
                'default',
                'gpt-5.4'
            )
            const spawnedSessionId = spawnedSession.id
            let configRpcCalls = 0
            let mergeCalls = 0
            const sessionCache = (engine as any).sessionCache
            const mergeSessions = sessionCache.mergeSessions.bind(sessionCache)
            sessionCache.mergeSessions = async (oldSessionId: string, newSessionId: string, namespace: string) => {
                mergeCalls += 1
                return mergeSessions(oldSessionId, newSessionId, namespace)
            }
            ;(engine as any).rpcGateway.spawnSession = async (
                _machineId: string,
                _directory: string,
                _agent: string,
                _model?: string,
                _modelReasoningEffort?: string,
                _yolo?: boolean,
                _sessionType?: string,
                _worktreeName?: string,
                _resumeSessionId?: string,
                _effort?: string,
                permissionMode?: string
            ) => {
                engine.handleSessionAlive({
                    sid: spawnedSessionId,
                    time: Date.now(),
                    permissionMode: permissionMode as never
                })
                return { type: 'success', sessionId: spawnedSessionId }
            }
            ;(engine as any).rpcGateway.requestSessionConfig = async () => {
                configRpcCalls += 1
                throw new Error('RPC handler not registered')
            }
            ;(engine as any).waitForSessionActive = async () => true

            const result = await engine.resumeSession(oldSession.id, 'default')

            expect(result).toEqual({ type: 'success', sessionId: spawnedSessionId })
            expect(configRpcCalls).toBe(0)
            expect(mergeCalls).toBe(1)
            expect(engine.getSession(spawnedSessionId)?.permissionMode).toBe('yolo')
            expect(store.sessions.getSession(oldSession.id)).toBeNull()
        } finally {
            engine.stop()
        }
    })

    it('cursor ACP resume passes existingSessionId and reuses row without session-ready wait (#991)', async () => {
        const store = new Store(':memory:')
        const engine = new SyncEngine(
            store,
            {} as never,
            new RpcRegistry(),
            { broadcast() {} } as never
        )

        try {
            const oldSession = engine.getOrCreateSession(
                'cursor-reopen-old',
                {
                    path: '/tmp/project',
                    host: 'localhost',
                    machineId: 'machine-1',
                    flavor: 'cursor',
                    cursorSessionId: 'cursor-csid-load-fail',
                    cursorSessionProtocol: 'acp'
                },
                null,
                'default'
            )
            engine.getOrCreateMachine(
                'machine-1',
                { host: 'localhost', platform: 'linux', happyCliVersion: '0.1.0' },
                null,
                'default'
            )
            engine.handleMachineAlive({ machineId: 'machine-1', time: Date.now() })
            engine.handleSessionEnd({ sid: oldSession.id, time: Date.now() })

            let capturedExistingSessionId: string | undefined
            let waitForSessionReadyCalls = 0
            let mergeCalls = 0
            const sessionCache = (engine as any).sessionCache
            const mergeSessions = sessionCache.mergeSessions.bind(sessionCache)
            sessionCache.mergeSessions = async (oldSessionId: string, newSessionId: string, namespace: string) => {
                mergeCalls += 1
                return mergeSessions(oldSessionId, newSessionId, namespace)
            }

            ;(engine as any).rpcGateway.spawnSession = async (
                _machineId: string,
                _directory: string,
                _agent: string,
                _model?: string,
                _modelReasoningEffort?: string,
                _yolo?: boolean,
                _sessionType?: string,
                _worktreeName?: string,
                _resumeSessionId?: string,
                _effort?: string,
                _permissionMode?: string,
                _serviceTier?: string,
                existingSessionId?: string
            ) => {
                capturedExistingSessionId = existingSessionId
                engine.handleSessionAlive({ sid: oldSession.id, time: Date.now() })
                return { type: 'success', sessionId: oldSession.id }
            }
            ;(engine as any).rpcGateway.getCursorChatStoreStatus = async () => ({ onDisk: true, store: 'acp' })
            ;(engine as any).waitForSessionActive = async () => true
            ;(engine as any).waitForSessionReady = async () => {
                waitForSessionReadyCalls += 1
                return 'timeout'
            }

            const result = await engine.resumeSession(oldSession.id, 'default')

            expect(result).toEqual({ type: 'success', sessionId: oldSession.id })
            expect(capturedExistingSessionId).toBe(oldSession.id)
            expect(waitForSessionReadyCalls).toBe(0)
            expect(mergeCalls).toBe(0)
            expect(store.sessions.getSession(oldSession.id)).not.toBeNull()
        } finally {
            engine.stop()
        }
    })

    it('cursor ACP resume succeeds on same row without merge (#991)', async () => {
        const store = new Store(':memory:')
        const engine = new SyncEngine(
            store,
            {} as never,
            new RpcRegistry(),
            { broadcast() {} } as never
        )

        try {
            const oldSession = engine.getOrCreateSession(
                'cursor-reopen-old-ready',
                {
                    path: '/tmp/project',
                    host: 'localhost',
                    machineId: 'machine-1',
                    flavor: 'cursor',
                    cursorSessionId: 'cursor-csid-load-ok',
                    cursorSessionProtocol: 'acp'
                },
                null,
                'default'
            )
            engine.getOrCreateMachine(
                'machine-1',
                { host: 'localhost', platform: 'linux', happyCliVersion: '0.1.0' },
                null,
                'default'
            )
            engine.handleMachineAlive({ machineId: 'machine-1', time: Date.now() })
            engine.handleSessionEnd({ sid: oldSession.id, time: Date.now() })

            let mergeCalls = 0
            const sessionCache = (engine as any).sessionCache
            const mergeSessions = sessionCache.mergeSessions.bind(sessionCache)
            sessionCache.mergeSessions = async (oldSessionId: string, newSessionId: string, namespace: string) => {
                mergeCalls += 1
                return mergeSessions(oldSessionId, newSessionId, namespace)
            }

            ;(engine as any).rpcGateway.spawnSession = async (
                _machineId: string,
                _directory: string,
                _agent: string,
                _model?: string,
                _modelReasoningEffort?: string,
                _yolo?: boolean,
                _sessionType?: string,
                _worktreeName?: string,
                _resumeSessionId?: string,
                _effort?: string,
                _permissionMode?: string,
                _serviceTier?: string,
                existingSessionId?: string
            ) => {
                expect(existingSessionId).toBe(oldSession.id)
                engine.handleSessionAlive({ sid: oldSession.id, time: Date.now() })
                return { type: 'success', sessionId: oldSession.id }
            }
            ;(engine as any).rpcGateway.getCursorChatStoreStatus = async () => ({ onDisk: true, store: 'acp' })
            ;(engine as any).waitForSessionActive = async () => true

            const result = await engine.resumeSession(oldSession.id, 'default')

            expect(result).toEqual({ type: 'success', sessionId: oldSession.id })
            expect(mergeCalls).toBe(0)
            expect(store.sessions.getSession(oldSession.id)).not.toBeNull()
        } finally {
            engine.stop()
        }
    })

    it('reopens Pi in place only after native-ready, preserving its id and history', async () => {
        const store = new Store(':memory:')
        const engine = new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
        try {
            const session = engine.getOrCreateSession('pi-in-place', {
                path: '/tmp/project', host: 'localhost', machineId: 'machine-1', flavor: 'pi', piSessionId: 'pi-native-1',
                lifecycleState: 'archived', archivedBy: 'cli', archiveReason: 'Pi exited',
            }, null, 'default')
            store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'keep history' } })
            engine.getOrCreateMachine('machine-1', { host: 'localhost', platform: 'linux', happyCliVersion: '0.1.0' }, { status: 'running', capabilities: { piExistingSessionResume: true } }, 'default')
            engine.handleMachineAlive({ machineId: 'machine-1', time: Date.now() })
            engine.handleSessionEnd({ sid: session.id, time: Date.now() })
            let existing: string | undefined
            let merges = 0
            ;(engine as any).sessionCache.mergeSessions = async () => { merges += 1 }
            ;(engine as any).rpcGateway.spawnSession = async (...args: Parameters<SyncEngine['spawnSession']>) => {
                existing = args[12]
                engine.handleSessionAlive({ sid: session.id, time: Date.now() })
                engine.handleSessionReady({ sid: session.id, time: Date.now() })
                return { type: 'success', sessionId: session.id }
            }
            const result = await engine.reopenSession(session.id, 'default')
            expect(result).toEqual({ type: 'success', sessionId: session.id, resumed: true })
            expect(existing).toBe(session.id)
            expect(merges).toBe(0)
            expect(store.messages.getFirstMessages(session.id, 10)).toHaveLength(1)
        } finally { engine.stop() }
    })

    it('kills and deletes an unexpected legacy Pi temp without touching the original row', async () => {
        const store = new Store(':memory:')
        const engine = new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
        try {
            const original = engine.getOrCreateSession('pi-original', {
                path: '/tmp/project', host: 'localhost', machineId: 'machine-1', flavor: 'pi', piSessionId: 'pi-native-old',
                lifecycleState: 'archived', archivedBy: 'cli', archiveReason: 'Pi exited',
            }, null, 'default')
            const unexpected = engine.getOrCreateSession('pi-unexpected', { path: '/tmp/project', host: 'localhost', machineId: 'machine-1', flavor: 'pi' }, null, 'default')
            engine.getOrCreateMachine('machine-1', { host: 'localhost', platform: 'linux', happyCliVersion: '0.1.0' }, { status: 'running', capabilities: { piExistingSessionResume: true } }, 'default')
            engine.handleMachineAlive({ machineId: 'machine-1', time: Date.now() })
            engine.handleSessionEnd({ sid: original.id, time: Date.now() })
            ;(engine as any).rpcGateway.spawnSession = async () => ({ type: 'success', sessionId: unexpected.id })
            ;(engine as any).rpcGateway.stopRunnerSession = async (_machineId: string, sid: string) => {
                engine.handleSessionEnd({ sid, time: Date.now(), reason: 'error' })
                return 'stopped'
            }
            const result = await engine.reopenSession(original.id, 'default')
            expect(result).toMatchObject({ type: 'error', code: 'resume_failed', message: expect.stringContaining('upgrade') })
            expect(store.sessions.getSession(unexpected.id)).toBeNull()
            expect(store.sessions.getSession(original.id)).not.toBeNull()
            expect(engine.getSessionByNamespace(original.id, 'default')?.metadata?.lifecycleState).toBe('archived')
        } finally { engine.stop() }
    })

    it('does not restore archive metadata over a live Pi child after kill failure', async () => {
        const store = new Store(':memory:')
        const engine = new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
        try {
            const session = engine.getOrCreateSession('pi-live-failure', {
                path: '/tmp/project', host: 'localhost', machineId: 'machine-1', flavor: 'pi', piSessionId: 'pi-native-live',
                lifecycleState: 'archived', archivedBy: 'cli', archiveReason: 'Pi exited',
            }, null, 'default')
            engine.getOrCreateMachine('machine-1', { host: 'localhost', platform: 'linux', happyCliVersion: '0.1.0' }, { status: 'running', capabilities: { piExistingSessionResume: true } }, 'default')
            engine.handleMachineAlive({ machineId: 'machine-1', time: Date.now() })
            engine.handleSessionEnd({ sid: session.id, time: Date.now() })
            ;(engine as any).rpcGateway.spawnSession = async () => {
                engine.handleSessionAlive({ sid: session.id, time: Date.now() })
                return { type: 'success', sessionId: session.id }
            }
            ;(engine as any).waitForSessionReady = async () => 'timeout'
            ;(engine as any).rpcGateway.stopRunnerSession = async () => 'still_alive'
            const result = await engine.reopenSession(session.id, 'default')
            expect(result).toMatchObject({ type: 'error', message: expect.stringContaining('still active') })
            expect(engine.getSessionByNamespace(session.id, 'default')?.active).toBe(true)
            // #1911 M1: reopen clears archive before spawn; a live Pi child that
            // failed stop stays active and must not be re-archived from memory.
            expect(engine.getSessionByNamespace(session.id, 'default')?.metadata?.lifecycleState).not.toBe('archived')
            expect(engine.getSessionByNamespace(session.id, 'default')?.metadata?.piResumeAttempt?.state).toBe('quarantined')
            expect(await engine.reopenSession(session.id, 'default')).toMatchObject({ type: 'error', message: 'Pi resume is already in progress' })

            engine.handleSessionEnd({ sid: session.id, time: Date.now(), reason: 'error' })
            await flushAsyncWork()
            expect(engine.getSessionByNamespace(session.id, 'default')?.metadata?.piResumeAttempt).toBeUndefined()
        } finally { engine.stop() }
    })

    it('rejects Pi resume before spawn when the runner lacks in-place capability', async () => {
        const store = new Store(':memory:')
        const engine = new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
        try {
            const session = engine.getOrCreateSession('pi-old-runner', {
                path: '/tmp/project', host: 'localhost', machineId: 'machine-1', flavor: 'pi', piSessionId: 'pi-native-old-runner',
                lifecycleState: 'archived', archivedBy: 'cli', archiveReason: 'Pi exited',
            }, null, 'default')
            engine.getOrCreateMachine('machine-1', { host: 'localhost', platform: 'linux', happyCliVersion: '0.1.0' }, { status: 'running' }, 'default')
            engine.handleMachineAlive({ machineId: 'machine-1', time: Date.now() })
            engine.handleSessionEnd({ sid: session.id, time: Date.now() })
            let spawnCalls = 0
            ;(engine as any).rpcGateway.spawnSession = async () => { spawnCalls += 1; return { type: 'error', message: 'unexpected' } }

            const result = await engine.reopenSession(session.id, 'default')
            expect(result).toMatchObject({ type: 'error', message: 'Pi resume requires an upgraded runner' })
            expect(spawnCalls).toBe(0)
            expect(engine.getSessionByNamespace(session.id, 'default')?.metadata?.lifecycleState).toBe('archived')
            expect(engine.getSessionByNamespace(session.id, 'default')?.metadata?.piResumeAttempt).toBeUndefined()
        } finally { engine.stop() }
    })

    it('quarantines a Pi attempt when runner spawn fails before process termination is confirmed', async () => {
        const store = new Store(':memory:')
        const engine = new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
        try {
            const session = engine.getOrCreateSession('pi-spawn-error-live-child', {
                path: '/tmp/project', host: 'localhost', machineId: 'machine-1', flavor: 'pi', piSessionId: 'pi-native-spawn-error',
                lifecycleState: 'archived', archivedBy: 'cli', archiveReason: 'Pi exited',
            }, null, 'default')
            engine.getOrCreateMachine('machine-1', { host: 'localhost', platform: 'linux', happyCliVersion: '0.1.0' }, {
                status: 'running', capabilities: { piExistingSessionResume: true }
            }, 'default')
            engine.handleMachineAlive({ machineId: 'machine-1', time: Date.now() })
            engine.handleSessionEnd({ sid: session.id, time: Date.now() })
            ;(engine as any).rpcGateway.spawnSession = async () => ({ type: 'error', message: 'webhook timeout' })
            ;(engine as any).rpcGateway.stopRunnerSession = async () => 'still_alive'

            expect(await engine.reopenSession(session.id, 'default')).toMatchObject({
                type: 'error', message: 'webhook timeout'
            })
            expect(engine.getSessionByNamespace(session.id, 'default')?.metadata?.piResumeAttempt?.state).toBe('quarantined')
            // #1911 M1: archive cleared before spawn; quarantine refuses reopen
            // rollback (rollbackSafe:false). Snapshot lives on the attempt.
            expect(engine.getSessionByNamespace(session.id, 'default')?.metadata?.lifecycleState).not.toBe('archived')
            expect(engine.getSessionByNamespace(session.id, 'default')?.metadata?.piResumeAttempt?.archiveSnapshot)
                .toMatchObject({ lifecycleState: 'archived', archivedBy: 'cli' })
            expect(await engine.reopenSession(session.id, 'default')).toMatchObject({
                type: 'error', message: 'Pi resume is already in progress'
            })
        } finally { engine.stop() }
    })

    it('keeps persisted Pi quarantine across SyncEngine restart and clears it on end', async () => {
        const store = new Store(':memory:')
        const first = new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
        const persisted = first.getOrCreateSession('pi-persisted-attempt', {
            path: '/tmp/project', host: 'localhost', machineId: 'machine-1', flavor: 'pi', piSessionId: 'pi-native-persisted',
            lifecycleState: 'archived', archivedBy: 'cli', archiveReason: 'Pi exited',
            piResumeAttempt: { state: 'quarantined', machineId: 'machine-1', startedAt: 1 },
        }, null, 'default')
        first.stop()

        const restarted = new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
        try {
            expect(await restarted.reopenSession(persisted.id, 'default')).toMatchObject({
                type: 'error', message: 'Pi resume is already in progress'
            })
            restarted.handleSessionEnd({ sid: persisted.id, time: Date.now(), reason: 'error' })
            await flushAsyncWork()
            expect(restarted.getSessionByNamespace(persisted.id, 'default')?.metadata?.piResumeAttempt).toBeUndefined()
        } finally { restarted.stop() }
    })

    it('clears a persisted Pi attempt when native-ready arrives after Hub restart', async () => {
        const store = new Store(':memory:')
        const engine = new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
        try {
            const session = engine.getOrCreateSession('pi-ready-after-restart', {
                path: '/tmp/project', host: 'localhost', machineId: 'machine-1', flavor: 'pi', piSessionId: 'pi-native-ready',
                piResumeAttempt: { state: 'resuming', machineId: 'machine-1', startedAt: 1 },
            }, null, 'default')
            engine.handleSessionReady({ sid: session.id, time: Date.now() })
            await flushAsyncWork()
            expect(engine.getSessionByNamespace(session.id, 'default')?.metadata?.piResumeAttempt).toBeUndefined()
        } finally { engine.stop() }
    })

    it('clears same-process Pi quarantine when a late validated ready arrives', async () => {
        const store = new Store(':memory:')
        const engine = new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
        try {
            const session = engine.getOrCreateSession('pi-late-ready', {
                path: '/tmp/project', host: 'localhost', machineId: 'machine-1', flavor: 'pi', piSessionId: 'pi-native-late-ready',
                piResumeAttempt: { state: 'quarantined', machineId: 'machine-1', startedAt: 1 },
            }, null, 'default')
            ;(engine as any).piResumeQuarantinedIds.add(session.id)
            engine.handleSessionReady({ sid: session.id, time: Date.now() })
            await flushAsyncWork()
            expect(engine.getSessionByNamespace(session.id, 'default')?.metadata?.piResumeAttempt).toBeUndefined()
            expect((engine as any).piResumeQuarantinedIds.has(session.id)).toBe(false)
        } finally { engine.stop() }
    })

    it('does not report active Pi attempts as reopened before validated ready', async () => {
        for (const state of ['resuming', 'terminating'] as const) {
            const store = new Store(':memory:')
            const engine = new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
            try {
                const session = engine.getOrCreateSession(`pi-active-${state}`, {
                    path: '/tmp/project', host: 'localhost', machineId: 'machine-1', flavor: 'pi', piSessionId: `pi-native-${state}`,
                    piResumeAttempt: { state, machineId: 'machine-1', startedAt: 1 },
                }, null, 'default')
                engine.handleSessionAlive({ sid: session.id, time: Date.now() })
                expect(await engine.reopenSession(session.id, 'default')).toMatchObject({
                    type: 'error', message: 'Pi resume is already in progress'
                })
            } finally { engine.stop() }
        }
    })

    it('reconciles persisted quarantined Pi state when the runner reports the child already gone', async () => {
        const store = new Store(':memory:')
        const engine = new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
        try {
            const session = engine.getOrCreateSession('pi-stale-quarantine', {
                path: '/tmp/project', host: 'localhost', machineId: 'machine-1', flavor: 'pi', piSessionId: 'pi-native-stale-quarantine',
                lifecycleState: 'archived', archivedBy: 'cli', archiveReason: 'Pi exited',
                piResumeAttempt: { state: 'quarantined', machineId: 'machine-1', startedAt: 1 },
            }, null, 'default')
            ;(engine as any).rpcGateway.stopRunnerSession = async () => 'already_gone'
            expect(await engine.reopenSession(session.id, 'default')).toMatchObject({
                type: 'error', message: 'Previous Pi resume attempt was cleaned up; retry'
            })
            expect(engine.getSessionByNamespace(session.id, 'default')?.metadata?.piResumeAttempt).toBeUndefined()
        } finally { engine.stop() }
    })

    it('reconciles a persisted Pi attempt with an already-gone runner child without clearing archive state', async () => {
        const store = new Store(':memory:')
        const engine = new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
        try {
            const session = engine.getOrCreateSession('pi-stale-resume-attempt', {
                path: '/tmp/project', host: 'localhost', machineId: 'machine-1', flavor: 'pi', piSessionId: 'pi-native-stale',
                // Mirrors bootstrapExistingSession before native get_state: the
                // live metadata says running, while the attempt carries the
                // exact archived snapshot needed if the child is already gone.
                lifecycleState: 'running', lifecycleStateSince: 200,
                piResumeAttempt: {
                    state: 'resuming', machineId: 'machine-1', startedAt: 1,
                    archiveSnapshot: {
                        lifecycleState: 'archived', lifecycleStateSince: 100,
                        archivedBy: 'cli', archiveReason: 'Pi exited',
                    },
                },
            }, null, 'default')
            ;(engine as any).rpcGateway.stopRunnerSession = async () => 'already_gone'

            expect(await engine.reopenSession(session.id, 'default')).toMatchObject({
                type: 'error', message: 'Previous Pi resume attempt was cleaned up; retry'
            })
            expect(engine.getSessionByNamespace(session.id, 'default')?.metadata?.piResumeAttempt).toBeUndefined()
            expect(engine.getSessionByNamespace(session.id, 'default')?.metadata?.lifecycleState).toBe('archived')
            expect(engine.getSessionByNamespace(session.id, 'default')?.metadata?.lifecycleStateSince).toBe(100)
            expect(engine.getSessionByNamespace(session.id, 'default')?.metadata?.archivedBy).toBe('cli')
            expect(engine.getSessionByNamespace(session.id, 'default')?.metadata?.archiveReason).toBe('Pi exited')
        } finally { engine.stop() }
    })

    it('does not quarantine an in-place Pi row when session-end wins the stop response race', async () => {
        const store = new Store(':memory:')
        const engine = new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
        try {
            const session = engine.getOrCreateSession('pi-stop-end-race', {
                path: '/tmp/project', host: 'localhost', machineId: 'machine-1', flavor: 'pi', piSessionId: 'pi-native-race',
                piResumeAttempt: { state: 'resuming', machineId: 'machine-1', startedAt: 1 },
            }, null, 'default')
            engine.handleSessionAlive({ sid: session.id, time: Date.now() })
            ;(engine as any).rpcGateway.stopRunnerSession = async () => {
                engine.handleSessionEnd({ sid: session.id, time: Date.now(), reason: 'error' })
                return 'still_alive'
            }

            expect(await (engine as any).terminateInPlacePiResume('machine-1', session.id, 'default', true)).toBe(true)
            await flushAsyncWork()
            expect(engine.getSessionByNamespace(session.id, 'default')?.active).toBe(false)
            expect(engine.getSessionByNamespace(session.id, 'default')?.metadata?.piResumeAttempt).toBeUndefined()
        } finally { engine.stop() }
    })

    it('does not persist an unexpected-child quarantine when child end wins the stop response race', async () => {
        const store = new Store(':memory:')
        const engine = new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
        try {
            const original = engine.getOrCreateSession('pi-original-stop-race', {
                path: '/tmp/project', host: 'localhost', machineId: 'machine-1', flavor: 'pi', piSessionId: 'pi-native-race',
                lifecycleState: 'archived', archivedBy: 'cli', archiveReason: 'Pi exited',
                piResumeAttempt: { state: 'resuming', machineId: 'machine-1', startedAt: 1 },
            }, null, 'default')
            const temp = engine.getOrCreateSession('pi-temp-stop-race', {
                path: '/tmp/project', host: 'localhost', machineId: 'machine-1', flavor: 'pi',
            }, null, 'default')
            engine.handleSessionAlive({ sid: temp.id, time: Date.now() })
            ;(engine as any).rpcGateway.stopRunnerSession = async () => {
                engine.handleSessionEnd({ sid: temp.id, time: Date.now(), reason: 'error' })
                return 'still_alive'
            }

            expect(await (engine as any).terminateUnexpectedPiTemp('machine-1', temp.id, original.id, 'default')).toBe(true)
            await flushAsyncWork()
            expect(store.sessions.getSession(temp.id)).toBeNull()
            expect(engine.getSessionByNamespace(original.id, 'default')?.metadata?.piResumeAttempt).toBeUndefined()
        } finally { engine.stop() }
    })

    it('keeps still-alive Pi children quarantined even when Hub cache is inactive', async () => {
        const store = new Store(':memory:')
        const engine = new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
        try {
            const original = engine.getOrCreateSession('pi-still-alive-inactive', {
                path: '/tmp/project', host: 'localhost', machineId: 'machine-1', flavor: 'pi', piSessionId: 'pi-native-still-alive',
                piResumeAttempt: { state: 'resuming', machineId: 'machine-1', startedAt: 1 },
            }, null, 'default')
            ;(engine as any).rpcGateway.stopRunnerSession = async () => 'still_alive'
            expect(await (engine as any).terminateInPlacePiResume('machine-1', original.id, 'default')).toBe(false)

            const temp = engine.getOrCreateSession('pi-temp-still-alive-inactive', {
                path: '/tmp/project', host: 'localhost', machineId: 'machine-1', flavor: 'pi',
            }, null, 'default')
            expect(await (engine as any).terminateUnexpectedPiTemp('machine-1', temp.id, original.id, 'default')).toBe(false)
            expect(store.sessions.getSession(temp.id)).not.toBeNull()
            expect(engine.getSessionByNamespace(original.id, 'default')?.metadata?.piResumeAttempt).toMatchObject({
                state: 'quarantined', childSessionId: temp.id
            })
        } finally { engine.stop() }
    })

    it('blocks dedup for a persisted unexpected Pi child and clears the original attempt on child end', async () => {
        const store = new Store(':memory:')
        const engine = new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
        try {
            const temp = engine.getOrCreateSession('pi-temp-mapped', {
                path: '/tmp/project', host: 'localhost', machineId: 'machine-1', flavor: 'pi', piSessionId: 'pi-native-mapped',
            }, null, 'default')
            const original = engine.getOrCreateSession('pi-original-mapped', {
                path: '/tmp/project', host: 'localhost', machineId: 'machine-1', flavor: 'pi', piSessionId: 'pi-native-mapped',
                lifecycleState: 'archived', archivedBy: 'cli', archiveReason: 'Pi exited',
                piResumeAttempt: { state: 'quarantined', machineId: 'machine-1', startedAt: 1, childSessionId: temp.id },
            }, null, 'default')
            let dedupCalls = 0
            ;(engine as any).sessionCache.deduplicateByAgentSessionId = async () => { dedupCalls += 1 }
            ;(engine as any).triggerDedupIfNeeded(temp.id)
            await flushAsyncWork()
            expect(dedupCalls).toBe(0)
            expect(store.sessions.getSession(original.id)).not.toBeNull()

            engine.handleSessionEnd({ sid: temp.id, time: Date.now(), reason: 'error' })
            await flushAsyncWork()
            expect(engine.getSessionByNamespace(original.id, 'default')?.metadata?.piResumeAttempt).toBeUndefined()
            expect(store.sessions.getSession(original.id)).not.toBeNull()
            expect(dedupCalls).toBe(0)
        } finally { engine.stop() }
    })

    it('blocks Pi dedup before an unexpected child ID is attached to the persisted attempt', async () => {
        const store = new Store(':memory:')
        const engine = new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
        try {
            const original = engine.getOrCreateSession('pi-original-pre-mapping', {
                path: '/tmp/project', host: 'localhost', machineId: 'machine-1', flavor: 'pi', piSessionId: 'pi-native-pre-mapping',
                lifecycleState: 'archived', archivedBy: 'cli', archiveReason: 'Pi exited',
                piResumeAttempt: { state: 'resuming', machineId: 'machine-1', startedAt: 1 },
            }, null, 'default')
            const temp = engine.getOrCreateSession('pi-temp-pre-mapping', {
                path: '/tmp/project', host: 'localhost', machineId: 'machine-1', flavor: 'pi', piSessionId: 'pi-native-pre-mapping',
            }, null, 'default')
            engine.handleSessionAlive({ sid: temp.id, time: Date.now() })
            let dedupCalls = 0
            ;(engine as any).sessionCache.deduplicateByAgentSessionId = async () => { dedupCalls += 1 }

            ;(engine as any).triggerDedupIfNeeded(temp.id)
            await flushAsyncWork()
            expect(dedupCalls).toBe(0)
            expect(store.sessions.getSession(original.id)).not.toBeNull()
        } finally { engine.stop() }
    })

    it('defers mergeSessions for cursor reopen until session-ready (load failure leaves old row)', async () => {
        const store = new Store(':memory:')
        const engine = new SyncEngine(
            store,
            {} as never,
            new RpcRegistry(),
            { broadcast() {} } as never
        )

        try {
            const oldSession = engine.getOrCreateSession(
                'cursor-reopen-old',
                {
                    path: '/tmp/project',
                    host: 'localhost',
                    machineId: 'machine-1',
                    flavor: 'cursor',
                    cursorSessionId: 'cursor-csid-load-fail',
                    cursorSessionProtocol: 'acp'
                },
                null,
                'default'
            )
            engine.getOrCreateMachine(
                'machine-1',
                { host: 'localhost', platform: 'linux', happyCliVersion: '0.1.0' },
                null,
                'default'
            )
            engine.handleMachineAlive({ machineId: 'machine-1', time: Date.now() })
            engine.handleSessionEnd({ sid: oldSession.id, time: Date.now() })

            const spawnedSession = engine.getOrCreateSession(
                'cursor-reopen-spawned',
                {
                    path: '/tmp/project',
                    host: 'localhost',
                    machineId: 'machine-1',
                    flavor: 'cursor',
                    cursorSessionId: 'cursor-csid-load-fail',
                    cursorSessionProtocol: 'acp'
                },
                null,
                'default'
            )
            const spawnedSessionId = spawnedSession.id

            let mergeCalls = 0
            const sessionCache = (engine as any).sessionCache
            const mergeSessions = sessionCache.mergeSessions.bind(sessionCache)
            sessionCache.mergeSessions = async (oldSessionId: string, newSessionId: string, namespace: string) => {
                mergeCalls += 1
                return mergeSessions(oldSessionId, newSessionId, namespace)
            }

            ;(engine as any).rpcGateway.spawnSession = async () => {
                engine.handleSessionAlive({ sid: spawnedSessionId, time: Date.now() })
                return { type: 'success', sessionId: spawnedSessionId }
            }
            ;(engine as any).rpcGateway.getCursorChatStoreStatus = async () => ({ onDisk: true, store: 'acp' })
            ;(engine as any).waitForSessionActive = async () => true
            ;(engine as any).waitForSessionReady = async () => 'ended'

            const result = await engine.resumeSession(oldSession.id, 'default')

            expect(result).toEqual({
                type: 'error',
                message: 'Session ended before Cursor ACP load completed',
                code: 'resume_failed'
            })
            expect(mergeCalls).toBe(0)
            expect(store.sessions.getSession(oldSession.id)).not.toBeNull()
        } finally {
            engine.stop()
        }
    })

    it('does not dedup-merge when ACP spawn ends without session-ready', async () => {
        const store = new Store(':memory:')
        const engine = new SyncEngine(
            store,
            {} as never,
            new RpcRegistry(),
            { broadcast() {} } as never
        )

        try {
            const oldSession = engine.getOrCreateSession(
                'cursor-acp-dedup-old',
                {
                    path: '/tmp/project',
                    host: 'localhost',
                    machineId: 'machine-1',
                    flavor: 'cursor',
                    cursorSessionId: 'cursor-csid-dedup-fail',
                    cursorSessionProtocol: 'acp'
                },
                null,
                'default'
            )
            const spawnedSession = engine.getOrCreateSession(
                'cursor-acp-dedup-spawned',
                {
                    path: '/tmp/project',
                    host: 'localhost',
                    machineId: 'machine-1',
                    flavor: 'cursor',
                    cursorSessionId: 'cursor-csid-dedup-fail',
                    cursorSessionProtocol: 'acp'
                },
                null,
                'default'
            )

            let mergeCalls = 0
            const sessionCache = (engine as any).sessionCache
            const mergeSessions = sessionCache.mergeSessions.bind(sessionCache)
            sessionCache.mergeSessions = async (oldSessionId: string, newSessionId: string, namespace: string) => {
                mergeCalls += 1
                return mergeSessions(oldSessionId, newSessionId, namespace)
            }

            engine.handleSessionAlive({ sid: spawnedSession.id, time: Date.now() })
            engine.handleSessionEnd({ sid: spawnedSession.id, time: Date.now(), reason: 'error' })

            expect(mergeCalls).toBe(0)
            expect(store.sessions.getSession(oldSession.id)).not.toBeNull()
        } finally {
            engine.stop()
        }
    })

    it('mergeSessions runs for cursor reopen after session-ready', async () => {
        const store = new Store(':memory:')
        const engine = new SyncEngine(
            store,
            {} as never,
            new RpcRegistry(),
            { broadcast() {} } as never
        )

        try {
            const oldSession = engine.getOrCreateSession(
                'cursor-reopen-old-ready',
                {
                    path: '/tmp/project',
                    host: 'localhost',
                    machineId: 'machine-1',
                    flavor: 'cursor',
                    cursorSessionId: 'cursor-csid-load-ok',
                    cursorSessionProtocol: 'acp'
                },
                null,
                'default'
            )
            engine.getOrCreateMachine(
                'machine-1',
                { host: 'localhost', platform: 'linux', happyCliVersion: '0.1.0' },
                null,
                'default'
            )
            engine.handleMachineAlive({ machineId: 'machine-1', time: Date.now() })
            engine.handleSessionEnd({ sid: oldSession.id, time: Date.now() })

            const spawnedSession = engine.getOrCreateSession(
                'cursor-reopen-spawned-ready',
                {
                    path: '/tmp/project',
                    host: 'localhost',
                    machineId: 'machine-1',
                    flavor: 'cursor',
                    cursorSessionId: 'cursor-csid-load-ok',
                    cursorSessionProtocol: 'acp'
                },
                null,
                'default'
            )
            const spawnedSessionId = spawnedSession.id

            let mergeCalls = 0
            const sessionCache = (engine as any).sessionCache
            const mergeSessions = sessionCache.mergeSessions.bind(sessionCache)
            sessionCache.mergeSessions = async (oldSessionId: string, newSessionId: string, namespace: string) => {
                mergeCalls += 1
                return mergeSessions(oldSessionId, newSessionId, namespace)
            }

            ;(engine as any).rpcGateway.spawnSession = async () => {
                engine.handleSessionAlive({ sid: spawnedSessionId, time: Date.now() })
                engine.handleSessionReady({ sid: spawnedSessionId, time: Date.now() })
                return { type: 'success', sessionId: spawnedSessionId }
            }
            ;(engine as any).rpcGateway.getCursorChatStoreStatus = async () => ({ onDisk: true, store: 'acp' })
            ;(engine as any).waitForSessionActive = async () => true

            const result = await engine.resumeSession(oldSession.id, 'default')

            expect(result).toEqual({ type: 'success', sessionId: spawnedSessionId })
            expect(mergeCalls).toBe(1)
            expect(store.sessions.getSession(oldSession.id)).toBeNull()
        } finally {
            engine.stop()
        }
    })

    it('does not wait for session-ready on cursor stream-json reopen', async () => {
        const store = new Store(':memory:')
        const engine = new SyncEngine(
            store,
            {} as never,
            new RpcRegistry(),
            { broadcast() {} } as never
        )

        try {
            const oldSession = engine.getOrCreateSession(
                'cursor-legacy-reopen-old',
                {
                    path: '/tmp/project',
                    host: 'localhost',
                    machineId: 'machine-1',
                    flavor: 'cursor',
                    cursorSessionId: 'legacy-csid',
                    cursorSessionProtocol: 'stream-json'
                },
                null,
                'default'
            )
            engine.getOrCreateMachine(
                'machine-1',
                { host: 'localhost', platform: 'linux', happyCliVersion: '0.1.0' },
                null,
                'default'
            )
            engine.handleMachineAlive({ machineId: 'machine-1', time: Date.now() })
            engine.handleSessionEnd({ sid: oldSession.id, time: Date.now() })

            const spawnedSession = engine.getOrCreateSession(
                'cursor-legacy-reopen-spawned',
                {
                    path: '/tmp/project',
                    host: 'localhost',
                    machineId: 'machine-1',
                    flavor: 'cursor',
                    cursorSessionId: 'legacy-csid',
                    cursorSessionProtocol: 'stream-json'
                },
                null,
                'default'
            )
            const spawnedSessionId = spawnedSession.id

            let waitForSessionReadyCalls = 0
            ;(engine as any).waitForSessionReady = async () => {
                waitForSessionReadyCalls += 1
                return 'timeout'
            }
            ;(engine as any).rpcGateway.spawnSession = async () => {
                engine.handleSessionAlive({ sid: spawnedSessionId, time: Date.now() })
                return { type: 'success', sessionId: spawnedSessionId }
            }
            ;(engine as any).rpcGateway.getCursorChatStoreStatus = async () => ({ onDisk: true, store: 'legacy' })
            ;(engine as any).waitForSessionActive = async () => true

            const result = await engine.resumeSession(oldSession.id, 'default')

            expect(result).toEqual({ type: 'success', sessionId: spawnedSessionId })
            expect(waitForSessionReadyCalls).toBe(0)
        } finally {
            engine.stop()
        }
    })

    it('resolves a local resume target for a Codex session', () => {
        const store = new Store(':memory:')
        const engine = new SyncEngine(
            store,
            {} as never,
            new RpcRegistry(),
            { broadcast() {} } as never
        )

        try {
            const session = engine.getOrCreateSession(
                'local-resume-codex',
                {
                    path: '/tmp/project',
                    host: 'localhost',
                    machineId: 'machine-1',
                    flavor: 'codex',
                    codexSessionId: 'codex-thread-1'
                },
                { controlledByUser: false },
                'default',
                'gpt-5.4',
                undefined,
                'xhigh'
            )

            const result = engine.resolveLocalResumeTarget(session.id, 'default')

            expect(result).toEqual({
                type: 'success',
                target: {
                    sessionId: session.id,
                    flavor: 'codex',
                    directory: '/tmp/project',
                    machineId: 'machine-1',
                    host: 'localhost',
                    active: session.active,
                    thinking: session.thinking,
                    controlledByUser: false,
                    agentSessionId: 'codex-thread-1',
                    model: 'gpt-5.4',
                    effort: null,
                    modelReasoningEffort: 'xhigh',
                    permissionMode: undefined,
                    collaborationMode: undefined
                }
            })
        } finally {
            engine.stop()
        }
    })

    it('resolves a local resume target for a Grok session', () => {
        const store = new Store(':memory:')
        const engine = new SyncEngine(
            store,
            {} as never,
            new RpcRegistry(),
            { broadcast() {} } as never
        )

        try {
            const session = engine.getOrCreateSession(
                'local-resume-grok',
                {
                    path: '/tmp/project',
                    host: 'localhost',
                    machineId: 'machine-1',
                    flavor: 'grok',
                    grokSessionId: 'grok-session-1'
                },
                { controlledByUser: false },
                'default',
                'grok-4.5',
                'low'
            )

            const result = engine.resolveLocalResumeTarget(session.id, 'default')

            expect(result.type).toBe('success')
            if (result.type === 'success') {
                expect(result.target).toMatchObject({
                    flavor: 'grok',
                    agentSessionId: 'grok-session-1',
                    model: 'grok-4.5',
                    effort: 'low'
                })
            }
        } finally {
            engine.stop()
        }
    })

    it('recovers a Claude local resume target from stored messages', () => {
        const store = new Store(':memory:')
        const engine = new SyncEngine(
            store,
            {} as never,
            new RpcRegistry(),
            { broadcast() {} } as never
        )

        try {
            const session = engine.getOrCreateSession(
                'local-resume-claude-from-message',
                {
                    path: '/tmp/project',
                    host: 'localhost',
                    machineId: 'machine-1',
                    flavor: 'claude'
                },
                null,
                'default'
            )
            store.messages.addMessage(session.id, {
                role: 'agent',
                content: {
                    type: 'output',
                    data: {
                        sessionId: '22222222-2222-4222-8222-222222222222'
                    }
                }
            })

            const result = engine.resolveLocalResumeTarget(session.id, 'default')

            expect(result.type).toBe('success')
            if (result.type === 'success') {
                expect(result.target.flavor).toBe('claude')
                expect(result.target.agentSessionId).toBe('22222222-2222-4222-8222-222222222222')
            }
        } finally {
            engine.stop()
        }
    })

    it('returns resume_unavailable when the local resume target lacks an agent session id', () => {
        const store = new Store(':memory:')
        const engine = new SyncEngine(
            store,
            {} as never,
            new RpcRegistry(),
            { broadcast() {} } as never
        )

        try {
            const session = engine.getOrCreateSession(
                'local-resume-no-agent-id',
                {
                    path: '/tmp/project',
                    host: 'localhost',
                    machineId: 'machine-1',
                    flavor: 'codex'
                },
                null,
                'default'
            )

            expect(engine.resolveLocalResumeTarget(session.id, 'default')).toEqual({
                type: 'error',
                message: 'Resume session ID unavailable. Start a new session in this directory, or retry after the agent has initialized.',
                code: 'resume_unavailable'
            })
        } finally {
            engine.stop()
        }
    })

    it('uses the DSH native resume target instead of stale Claude metadata', () => {
        const store = new Store(':memory:')
        const engine = new SyncEngine(
            store,
            {} as never,
            new RpcRegistry(),
            { broadcast() {} } as never
        )

        try {
            const session = engine.getOrCreateSession(
                'local-resume-dsh-fresh-only',
                {
                    path: '/tmp/project',
                    host: 'localhost',
                    machineId: 'machine-1',
                    flavor: 'dsh',
                    claudeSessionId: 'stale-claude-id',
                    dshSessionId: 'dsh-session-1'
                },
                null,
                'default'
            )

            expect(engine.resolveLocalResumeTarget(session.id, 'default')).toMatchObject({
                type: 'success',
                target: {
                    flavor: 'dsh',
                    agentSessionId: 'dsh-session-1'
                }
            })
        } finally {
            engine.stop()
        }
    })

    it('passes the DSH native session id to the runner on resume', async () => {
        const store = new Store(':memory:')
        const engine = new SyncEngine(
            store,
            {} as never,
            new RpcRegistry(),
            { broadcast() {} } as never
        )

        try {
            const session = engine.getOrCreateSession(
                'session-dsh-resume',
                {
                    path: '/tmp/project',
                    host: 'localhost',
                    machineId: 'machine-1',
                    flavor: 'dsh',
                    dshSessionId: 'dsh-session-1'
                },
                null,
                'default'
            )
            engine.getOrCreateMachine(
                'machine-1',
                { host: 'localhost', platform: 'linux', happyCliVersion: '0.1.0' },
                null,
                'default'
            )
            engine.handleMachineAlive({ machineId: 'machine-1', time: Date.now() })

            let capturedResumeSessionId: string | undefined
            ;(engine as any).rpcGateway.spawnSession = async (...args: Parameters<SyncEngine['spawnSession']>) => {
                capturedResumeSessionId = args[8]
                return { type: 'success', sessionId: session.id }
            }
            ;(engine as any).waitForSessionActive = async () => true

            const result = await engine.resumeSession(session.id, 'default')

            expect(result).toEqual({ type: 'success', sessionId: session.id })
            expect(capturedResumeSessionId).toBe('dsh-session-1')
        } finally {
            engine.stop()
        }
    })

    it('returns resume_unavailable when a cursor session lacks cursorSessionId', () => {
        const store = new Store(':memory:')
        const engine = new SyncEngine(
            store,
            {} as never,
            new RpcRegistry(),
            { broadcast() {} } as never
        )

        try {
            const session = engine.getOrCreateSession(
                'local-resume-cursor-no-id',
                {
                    path: '/tmp/project',
                    host: 'localhost',
                    machineId: 'machine-1',
                    flavor: 'cursor'
                },
                null,
                'default'
            )

            expect(engine.resolveLocalResumeTarget(session.id, 'default')).toEqual({
                type: 'error',
                message: 'Resume session ID unavailable. Start a new session in this directory, or retry after the agent has initialized.',
                code: 'resume_unavailable'
            })
        } finally {
            engine.stop()
        }
    })

    it('fresh-spawns Cursor when the recorded thread never persisted a store', async () => {
        const store = new Store(':memory:')
        const engine = new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
        try {
            const session = engine.getOrCreateSession(
                'cursor-empty-store',
                {
                    path: '/tmp/project',
                    host: 'cursor-host',
                    machineId: 'cursor-machine',
                    flavor: 'cursor',
                    cursorSessionId: 'cursor-thread-empty',
                    cursorSessionProtocol: 'acp'
                },
                null,
                'default'
            )
            engine.getOrCreateMachine(
                'cursor-machine',
                { host: 'cursor-host', platform: 'linux', happyCliVersion: '0.1.0' },
                null,
                'default'
            )
            engine.handleMachineAlive({ machineId: 'cursor-machine', time: Date.now() })

            let resumeArg: unknown = 'unset'
            ;(engine as any).rpcGateway.getCursorChatStoreStatus = async () => ({ onDisk: true, store: 'empty' })
            ;(engine as any).rpcGateway.spawnSession = async (...args: Parameters<SyncEngine['spawnSession']>) => {
                resumeArg = args[8]
                return { type: 'success', sessionId: session.id }
            }
            ;(engine as any).waitForSessionActive = async () => true

            const result = await engine.resumeSession(session.id, 'default')

            expect(result).toEqual({ type: 'success', sessionId: session.id })
            expect(resumeArg).toBeUndefined()
        } finally {
            engine.stop()
        }
    })

    it('refuses Cursor resume before spawning when the recorded chat store is missing', async () => {
        const store = new Store(':memory:')
        const engine = new SyncEngine(
            store,
            {} as never,
            new RpcRegistry(),
            { broadcast() {} } as never
        )

        try {
            const session = engine.getOrCreateSession(
                'cursor-missing-store',
                {
                    path: '/tmp/project',
                    host: 'cursor-host',
                    machineId: 'cursor-machine',
                    homeDir: '/home/cursor-owner',
                    flavor: 'cursor',
                    cursorSessionId: 'cursor-thread-missing',
                    cursorSessionProtocol: 'acp'
                },
                null,
                'default'
            )
            engine.getOrCreateMachine(
                'cursor-machine',
                { host: 'cursor-host', platform: 'linux', happyCliVersion: '0.1.0' },
                null,
                'default'
            )
            engine.handleMachineAlive({ machineId: 'cursor-machine', time: Date.now() })

            let spawnCalled = false
            let probeArgs: unknown[] | null = null
            ;(engine as any).rpcGateway.getCursorChatStoreStatus = async (...args: unknown[]) => {
                probeArgs = args
                return { onDisk: false, store: null }
            }
            ;(engine as any).rpcGateway.spawnSession = async () => {
                spawnCalled = true
                return { type: 'success', sessionId: session.id }
            }

            const result = await engine.resumeSession(session.id, 'default')

            expect(result).toEqual({
                type: 'error',
                message: 'Cursor chat data is no longer available on the recorded machine',
                code: 'resume_unavailable'
            })
            expect(probeArgs as unknown).toEqual([
                'cursor-machine',
                '/tmp/project',
                'cursor-thread-missing',
                '/home/cursor-owner'
            ])
            expect(spawnCalled).toBe(false)
        } finally {
            engine.stop()
        }
    })

    it('soft-fails Cursor reopen when chat-store probe throws (missing handler / skew)', async () => {
        const store = new Store(':memory:')
        const engine = new SyncEngine(
            store,
            {} as never,
            new RpcRegistry(),
            { broadcast() {} } as never
        )

        try {
            const session = engine.getOrCreateSession(
                'cursor-probe-skew-reopen',
                {
                    path: '/tmp/project',
                    host: 'cursor-host',
                    machineId: 'cursor-machine',
                    homeDir: '/home/cursor-owner',
                    flavor: 'cursor',
                    cursorSessionId: 'cursor-thread-skew',
                    cursorSessionProtocol: 'acp'
                },
                null,
                'default'
            )
            engine.getOrCreateMachine(
                'cursor-machine',
                { host: 'cursor-host', platform: 'linux', happyCliVersion: '0.1.0' },
                null,
                'default'
            )
            engine.handleMachineAlive({ machineId: 'cursor-machine', time: Date.now() })

            let spawnCalled = false
            ;(engine as any).rpcGateway.getCursorChatStoreStatus = async () => {
                throw new Error('RPC handler not registered: cursor-machine:cursor-chat-store-status')
            }
            ;(engine as any).rpcGateway.spawnSession = async () => {
                spawnCalled = true
                engine.handleSessionAlive({ sid: session.id, time: Date.now() })
                return { type: 'success', sessionId: session.id }
            }
            ;(engine as any).waitForSessionActive = async () => true
            ;(engine as any).waitForSessionReady = async () => 'ready'

            const result = await engine.resumeSession(session.id, 'default')

            expect(result).toEqual({ type: 'success', sessionId: session.id })
            expect(spawnCalled).toBe(true)
        } finally {
            engine.stop()
        }
    })

    it('probes Cursor chat data on the session recorded machine', async () => {
        const store = new Store(':memory:')
        const engine = new SyncEngine(
            store,
            {} as never,
            new RpcRegistry(),
            { broadcast() {} } as never
        )

        try {
            const session = engine.getOrCreateSession(
                'cursor-machine-scoped-store',
                {
                    path: '/remote/project',
                    host: 'shared-host-label',
                    machineId: 'recorded-machine',
                    homeDir: '/home/recorded-owner',
                    flavor: 'cursor',
                    cursorSessionId: 'cursor-thread-remote',
                    cursorSessionProtocol: 'acp'
                },
                null,
                'default'
            )
            for (const machineId of ['other-machine', 'recorded-machine']) {
                engine.getOrCreateMachine(
                    machineId,
                    { host: 'shared-host-label', platform: 'linux', happyCliVersion: '0.1.0' },
                    null,
                    'default'
                )
                engine.handleMachineAlive({ machineId, time: Date.now() })
            }

            let captured: unknown[] | null = null
            ;(engine as any).rpcGateway.getCursorChatStoreStatus = async (...args: unknown[]) => {
                captured = args
                return { onDisk: true, store: 'acp' }
            }

            const result = await engine.getCursorChatStoreStatus(session.id, 'default')

            expect(result).toEqual({
                type: 'success',
                status: { onDisk: true, store: 'acp' }
            })
            expect(captured as unknown).toEqual([
                'recorded-machine',
                '/remote/project',
                'cursor-thread-remote',
                '/home/recorded-owner'
            ])
        } finally {
            engine.stop()
        }
    })

    it('does not probe a same-host machine when the recorded Cursor machine is offline', async () => {
        const store = new Store(':memory:')
        const engine = new SyncEngine(
            store,
            {} as never,
            new RpcRegistry(),
            { broadcast() {} } as never
        )

        try {
            const session = engine.getOrCreateSession(
                'cursor-offline-recorded-machine-status',
                {
                    path: '/remote/project',
                    host: 'shared-host-label',
                    machineId: 'recorded-machine-offline',
                    flavor: 'cursor',
                    cursorSessionId: 'cursor-thread-offline',
                    cursorSessionProtocol: 'acp'
                },
                null,
                'default'
            )
            engine.getOrCreateMachine(
                'recorded-machine-offline',
                { host: 'shared-host-label', platform: 'linux', happyCliVersion: '0.1.0' },
                null,
                'default'
            )
            engine.getOrCreateMachine(
                'wrong-same-host-machine',
                { host: 'shared-host-label', platform: 'linux', happyCliVersion: '0.1.0' },
                null,
                'default'
            )
            engine.handleMachineAlive({ machineId: 'wrong-same-host-machine', time: Date.now() })

            let probeCalled = false
            ;(engine as any).rpcGateway.getCursorChatStoreStatus = async () => {
                probeCalled = true
                return { onDisk: true, store: 'acp' }
            }

            expect(await engine.getCursorChatStoreStatus(session.id, 'default')).toEqual({
                type: 'error',
                message: 'No machine online',
                code: 'no_machine_online'
            })
            expect(probeCalled).toBe(false)
        } finally {
            engine.stop()
        }
    })

    it('does not probe or spawn on a same-host machine when the recorded Cursor machine is offline', async () => {
        const store = new Store(':memory:')
        const engine = new SyncEngine(
            store,
            {} as never,
            new RpcRegistry(),
            { broadcast() {} } as never
        )

        try {
            const session = engine.getOrCreateSession(
                'cursor-offline-recorded-machine-resume',
                {
                    path: '/remote/project',
                    host: 'shared-host-label',
                    machineId: 'recorded-machine-offline',
                    flavor: 'cursor',
                    cursorSessionId: 'cursor-thread-offline',
                    cursorSessionProtocol: 'acp'
                },
                null,
                'default'
            )
            engine.getOrCreateMachine(
                'recorded-machine-offline',
                { host: 'shared-host-label', platform: 'linux', happyCliVersion: '0.1.0' },
                null,
                'default'
            )
            engine.getOrCreateMachine(
                'wrong-same-host-machine',
                { host: 'shared-host-label', platform: 'linux', happyCliVersion: '0.1.0' },
                null,
                'default'
            )
            engine.handleMachineAlive({ machineId: 'wrong-same-host-machine', time: Date.now() })

            let probeCalled = false
            let spawnCalled = false
            ;(engine as any).rpcGateway.getCursorChatStoreStatus = async () => {
                probeCalled = true
                return { onDisk: true, store: 'acp' }
            }
            ;(engine as any).rpcGateway.spawnSession = async () => {
                spawnCalled = true
                return { type: 'success', sessionId: session.id }
            }
            ;(engine as any).waitForSessionActive = async () => true

            expect(await engine.resumeSession(session.id, 'default')).toEqual({
                type: 'error',
                message: 'No machine online',
                code: 'no_machine_online'
            })
            expect(probeCalled).toBe(false)
            expect(spawnCalled).toBe(false)
        } finally {
            engine.stop()
        }
    })

    it.each(['pi', 'agy'] as const)('does not resume a native %s session on a same-host machine when its recorded machine is offline', async (flavor) => {
        const store = new Store(':memory:')
        const engine = new SyncEngine(
            store,
            {} as never,
            new RpcRegistry(),
            { broadcast() {} } as never
        )

        try {
            const session = engine.getOrCreateSession(
                `${flavor}-offline-recorded-machine-resume`,
                {
                    path: '/remote/project',
                    host: 'shared-host-label',
                    machineId: 'recorded-machine-offline',
                    flavor,
                    ...(flavor === 'agy' ? { agySessionId: 'agy-native-offline' } : { piSessionId: 'pi-native-offline' }),
                    lifecycleState: 'archived'
                },
                null,
                'default'
            )
            engine.getOrCreateMachine(
                'recorded-machine-offline',
                { host: 'shared-host-label', platform: 'linux', happyCliVersion: '0.1.0' },
                null,
                'default'
            )
            engine.getOrCreateMachine(
                'wrong-same-host-machine',
                { host: 'shared-host-label', platform: 'linux', happyCliVersion: '0.1.0' },
                { status: 'running', capabilities: { piExistingSessionResume: true } },
                'default'
            )
            engine.handleMachineAlive({ machineId: 'wrong-same-host-machine', time: Date.now() })

            let spawnCalled = false
            ;(engine as any).rpcGateway.spawnSession = async () => {
                spawnCalled = true
                return { type: 'success', sessionId: session.id }
            }

            expect(await engine.reopenSession(session.id, 'default')).toEqual({
                type: 'error',
                message: 'No machine online',
                code: 'no_machine_online'
            })
            expect(spawnCalled).toBe(false)
            expect(engine.getSession(session.id)?.metadata?.lifecycleState).toBe('archived')
        } finally {
            engine.stop()
        }
    })

    it('does not resume a native OpenCode session on a same-host machine when its recorded machine is offline', async () => {
        const store = new Store(':memory:')
        const engine = new SyncEngine(
            store,
            {} as never,
            new RpcRegistry(),
            { broadcast() {} } as never
        )

        try {
            const session = engine.getOrCreateSession(
                'opencode-offline-recorded-machine-resume',
                {
                    path: '/remote/project',
                    host: 'shared-host-label',
                    machineId: 'recorded-machine-offline',
                    flavor: 'opencode',
                    opencodeSessionId: 'opencode-native-offline',
                    lifecycleState: 'archived'
                },
                null,
                'default'
            )
            engine.getOrCreateMachine(
                'recorded-machine-offline',
                { host: 'shared-host-label', platform: 'linux', happyCliVersion: '0.1.0' },
                null,
                'default'
            )
            engine.getOrCreateMachine(
                'wrong-same-host-machine',
                { host: 'shared-host-label', platform: 'linux', happyCliVersion: '0.1.0' },
                { status: 'running' },
                'default'
            )
            engine.handleMachineAlive({ machineId: 'wrong-same-host-machine', time: Date.now() })

            let spawnCalled = false
            ;(engine as any).rpcGateway.spawnSession = async () => {
                spawnCalled = true
                return { type: 'success', sessionId: session.id }
            }

            expect(await engine.reopenSession(session.id, 'default')).toEqual({
                type: 'error',
                message: 'No machine online',
                code: 'no_machine_online'
            })
            expect(spawnCalled).toBe(false)
            expect(engine.getSession(session.id)?.metadata?.lifecycleState).toBe('archived')
        } finally {
            engine.stop()
        }
    })

    it('does not resume a native DSH session on a same-host machine when its recorded machine is offline', async () => {
        const store = new Store(':memory:')
        const engine = new SyncEngine(
            store,
            {} as never,
            new RpcRegistry(),
            { broadcast() {} } as never
        )

        try {
            const session = engine.getOrCreateSession(
                'dsh-offline-recorded-machine-resume',
                {
                    path: '/remote/project',
                    host: 'shared-host-label',
                    machineId: 'recorded-machine-offline',
                    flavor: 'dsh',
                    dshSessionId: 'dsh-native-offline',
                    lifecycleState: 'archived'
                },
                null,
                'default'
            )
            engine.getOrCreateMachine(
                'recorded-machine-offline',
                { host: 'shared-host-label', platform: 'linux', happyCliVersion: '0.1.0' },
                null,
                'default'
            )
            engine.getOrCreateMachine(
                'wrong-same-host-machine',
                { host: 'shared-host-label', platform: 'linux', happyCliVersion: '0.1.0' },
                { status: 'running' },
                'default'
            )
            engine.handleMachineAlive({ machineId: 'wrong-same-host-machine', time: Date.now() })

            let spawnCalled = false
            ;(engine as any).rpcGateway.spawnSession = async () => {
                spawnCalled = true
                return { type: 'success', sessionId: session.id }
            }

            expect(await engine.reopenSession(session.id, 'default')).toEqual({
                type: 'error',
                message: 'No machine online',
                code: 'no_machine_online'
            })
            expect(spawnCalled).toBe(false)
            expect(engine.getSession(session.id)?.metadata?.lifecycleState).toBe('archived')
        } finally {
            engine.stop()
        }
    })

    it('resumeSession fresh-spawns when inactive cursor session has no agent id and no user messages', async () => {
        const store = new Store(':memory:')
        const engine = new SyncEngine(
            store,
            {} as never,
            new RpcRegistry(),
            { broadcast() {} } as never
        )

        try {
            const session = engine.getOrCreateSession(
                'never-started-cursor',
                {
                    path: '/tmp/project',
                    host: 'localhost',
                    machineId: 'machine-1',
                    flavor: 'cursor'
                },
                null,
                'default'
            )
            engine.getOrCreateMachine(
                'machine-1',
                { host: 'localhost', platform: 'linux', happyCliVersion: '0.1.0' },
                null,
                'default'
            )
            engine.handleMachineAlive({ machineId: 'machine-1', time: Date.now() })

            let capturedResumeSessionId: string | undefined = 'unset'
            ;(engine as any).rpcGateway.spawnSession = async (
                _machineId: string,
                _directory: string,
                _agent: string,
                _model?: string,
                _modelReasoningEffort?: string,
                _yolo?: boolean,
                _sessionType?: string,
                _worktreeName?: string,
                resumeSessionId?: string
            ) => {
                capturedResumeSessionId = resumeSessionId
                return { type: 'success', sessionId: session.id }
            }
            ;(engine as any).waitForSessionActive = async () => true

            const result = await engine.resumeSession(session.id, 'default')

            expect(result).toEqual({ type: 'success', sessionId: session.id })
            expect(capturedResumeSessionId).toBeUndefined()
        } finally {
            engine.stop()
        }
    })

    it('includes title metadata and the first user message in local resumable sessions', () => {
        const store = new Store(':memory:')
        const engine = new SyncEngine(
            store,
            {} as never,
            new RpcRegistry(),
            { broadcast() {} } as never
        )

        try {
            const session = engine.getOrCreateSession(
                'local-resume-first-message',
                {
                    path: '/tmp/project',
                    host: 'localhost',
                    machineId: 'machine-1',
                    flavor: 'codex',
                    codexSessionId: 'codex-thread-1',
                    name: 'Generated title',
                    promptTitle: 'Build the picker'
                },
                null,
                'default'
            )
            store.messages.addMessage(session.id, {
                role: 'agent',
                content: { type: 'text', text: 'agent warmup' }
            })
            store.messages.addMessage(session.id, {
                role: 'user',
                content: { type: 'text', text: '  Build the picker\nwith search  ' }
            })

            const sessions = engine.listLocalResumableSessions('default', { machineId: 'machine-1' })

            expect(sessions.find((item) => item.sessionId === session.id)).toMatchObject({
                name: 'Generated title',
                promptTitle: 'Build the picker',
                firstUserMessage: 'Build the picker with search'
            })
        } finally {
            engine.stop()
        }
    })

    it('recovers first user message from stored Claude user output events', () => {
        const store = new Store(':memory:')
        const engine = new SyncEngine(
            store,
            {} as never,
            new RpcRegistry(),
            { broadcast() {} } as never
        )

        try {
            const session = engine.getOrCreateSession(
                'local-resume-first-claude-output',
                {
                    path: '/tmp/project',
                    host: 'localhost',
                    machineId: 'machine-1',
                    flavor: 'claude',
                    claudeSessionId: '11111111-1111-4111-8111-111111111111',
                    name: 'Generated title'
                },
                null,
                'default'
            )
            store.messages.addMessage(session.id, {
                role: 'agent',
                content: {
                    type: 'output',
                    data: {
                        type: 'user',
                        message: {
                            role: 'user',
                            content: [{ type: 'text', text: 'First Claude prompt' }]
                        }
                    }
                }
            })

            const sessions = engine.listLocalResumableSessions('default', { machineId: 'machine-1' })

            expect(sessions.find((item) => item.sessionId === session.id)).toMatchObject({
                name: 'Generated title',
                firstUserMessage: 'First Claude prompt'
            })
        } finally {
            engine.stop()
        }
    })

    it('local handoff succeeds immediately for inactive sessions', async () => {
        const store = new Store(':memory:')
        const engine = new SyncEngine(
            store,
            {} as never,
            new RpcRegistry(),
            { broadcast() {} } as never
        )

        try {
            const session = engine.getOrCreateSession(
                'local-handoff-inactive',
                {
                    path: '/tmp/project',
                    host: 'localhost',
                    machineId: 'machine-1',
                    flavor: 'codex',
                    codexSessionId: 'codex-thread-1'
                },
                { controlledByUser: false },
                'default'
            )
            engine.handleSessionEnd({ sid: session.id, time: Date.now() })

            await expect(engine.handoffSessionToLocal(session.id, 'default')).resolves.toEqual({
                type: 'success'
            })
        } finally {
            engine.stop()
        }
    })

    it('local handoff rejects sessions already controlled by a local terminal', async () => {
        const store = new Store(':memory:')
        const engine = new SyncEngine(
            store,
            {} as never,
            new RpcRegistry(),
            { broadcast() {} } as never
        )

        try {
            const session = engine.getOrCreateSession(
                'local-handoff-already-local',
                {
                    path: '/tmp/project',
                    host: 'localhost',
                    machineId: 'machine-1',
                    flavor: 'codex',
                    codexSessionId: 'codex-thread-1'
                },
                { controlledByUser: true },
                'default'
            )
            engine.handleSessionAlive({ sid: session.id, time: Date.now(), mode: 'local' })

            await expect(engine.handoffSessionToLocal(session.id, 'default')).resolves.toEqual({
                type: 'error',
                message: 'Session is already controlled by a local terminal',
                code: 'already_local'
            })
        } finally {
            engine.stop()
        }
    })

    describe('session dedup by agent session ID', () => {
        it('merges duplicate when codexSessionId collides', async () => {
            const store = new Store(':memory:')
            const events: SyncEvent[] = []
            const cache = new SessionCache(store, createPublisher(events))

            const s1 = cache.getOrCreateSession(
                'tag-1',
                { path: '/tmp/project', host: 'localhost', machineId: 'machine-1', flavor: 'codex', codexSessionId: 'thread-X' },
                null,
                'default'
            )

            // Add a message to s1
            store.messages.addMessage(s1.id, { type: 'text', text: 'hello from s1' }, 'local-1')

            const s2 = cache.getOrCreateSession(
                'tag-2',
                { path: '/tmp/project', host: 'localhost', machineId: 'machine-1', flavor: 'codex', codexSessionId: 'thread-X' },
                null,
                'default'
            )

            expect(s1.id).not.toBe(s2.id)

            await cache.deduplicateByAgentSessionId(s2.id)

            expect(cache.getSession(s1.id)).toBeUndefined()
            expect(cache.getSession(s2.id)).toBeDefined()

            const messages = store.messages.getMessages(s2.id, 100)
            expect(messages.length).toBeGreaterThanOrEqual(1)
        })

        it('preserves sessions with different agent session IDs', async () => {
            const store = new Store(':memory:')
            const events: SyncEvent[] = []
            const cache = new SessionCache(store, createPublisher(events))

            const s1 = cache.getOrCreateSession(
                'tag-1',
                { path: '/tmp/project', host: 'localhost', machineId: 'machine-1', flavor: 'codex', codexSessionId: 'thread-X' },
                null,
                'default'
            )
            const s2 = cache.getOrCreateSession(
                'tag-2',
                { path: '/tmp/project', host: 'localhost', machineId: 'machine-1', flavor: 'codex', codexSessionId: 'thread-Y' },
                null,
                'default'
            )

            await cache.deduplicateByAgentSessionId(s2.id)

            expect(cache.getSession(s1.id)).toBeDefined()
            expect(cache.getSession(s2.id)).toBeDefined()
        })

        for (const [flavor, field] of [['codex', 'codexSessionId']] as const) {
            it(`does not merge the same ${flavor} session id across different machines`, async () => {
                const store = new Store(':memory:')
                const events: SyncEvent[] = []
                const cache = new SessionCache(store, createPublisher(events))
                const s1 = cache.getOrCreateSession(
                    `${flavor}-tag-1`,
                    { path: '/tmp/project', host: 'one', machineId: 'machine-1', flavor, [field]: 'native-id' },
                    null,
                    'default'
                )
                const s2 = cache.getOrCreateSession(
                    `${flavor}-tag-2`,
                    { path: '/tmp/project', host: 'two', machineId: 'machine-2', flavor, [field]: 'native-id' },
                    null,
                    'default'
                )

                await cache.deduplicateByAgentSessionId(s2.id)

                expect(cache.getSession(s1.id)).toBeDefined()
                expect(cache.getSession(s2.id)).toBeDefined()
                store.close()
            })

            it(`does not merge the same ${flavor} session id when one side has no machine`, async () => {
                const store = new Store(':memory:')
                const events: SyncEvent[] = []
                const cache = new SessionCache(store, createPublisher(events))
                const s1 = cache.getOrCreateSession(
                    `${flavor}-tag-1`,
                    { path: '/tmp/project', host: 'one', flavor, [field]: 'native-id' },
                    null,
                    'default'
                )
                const s2 = cache.getOrCreateSession(
                    `${flavor}-tag-2`,
                    { path: '/tmp/project', host: 'two', machineId: 'machine-2', flavor, [field]: 'native-id' },
                    null,
                    'default'
                )

                await cache.deduplicateByAgentSessionId(s2.id)

                expect(cache.getSession(s1.id)).toBeDefined()
                expect(cache.getSession(s2.id)).toBeDefined()
                store.close()
            })

            it(`runs a ${flavor} dedup triggered on another machine while one pass is in flight`, async () => {
                const store = new Store(':memory:')
                const events: SyncEvent[] = []
                const cache = new SessionCache(store, createPublisher(events))
                const create = (tag: string, machineId: string) => cache.getOrCreateSession(
                    tag,
                    { path: '/tmp/project', host: machineId, machineId, flavor, [field]: 'native-id' },
                    null,
                    'default'
                )
                const a1 = create(`${flavor}-a1`, 'machine-a')
                const a2 = create(`${flavor}-a2`, 'machine-a')
                const b1 = create(`${flavor}-b1`, 'machine-b')
                const b2 = create(`${flavor}-b2`, 'machine-b')

                // Machine A's pass is still merging when machine B's trigger
                // arrives; the follow-up pass must cover machine B's pair.
                const first = cache.deduplicateByAgentSessionId(a2.id)
                const second = cache.deduplicateByAgentSessionId(b2.id)
                await Promise.all([first, second])

                expect([cache.getSession(a1.id), cache.getSession(a2.id)].filter(Boolean)).toHaveLength(1)
                expect([cache.getSession(b1.id), cache.getSession(b2.id)].filter(Boolean)).toHaveLength(1)
                store.close()
            })
        }

        it('runs a dedup pass whose machine and native id would join into an in-flight key', async () => {
            const store = new Store(':memory:')
            const cache = new SessionCache(store, createPublisher([]))
            const create = (tag: string, machineId: string, nativeId: string) => cache.getOrCreateSession(
                tag,
                { path: '/tmp/project', host: 'localhost', machineId, flavor: 'cursor', cursorSessionId: nativeId },
                null,
                'default'
            )
            const west1 = create('west-1', 'runner:west', 'thread')
            const west2 = create('west-2', 'runner:west', 'thread')
            const runner1 = create('runner-1', 'runner', 'west:thread')
            const runner2 = create('runner-2', 'runner', 'west:thread')

            // The first pass is still merging when the second trigger arrives;
            // the second pair must get a pass of its own.
            const first = cache.deduplicateByAgentSessionId(west2.id)
            const second = cache.deduplicateByAgentSessionId(runner2.id)
            await Promise.all([first, second])

            expect([west1, west2].filter((row) => cache.getSession(row.id))).toHaveLength(1)
            expect([runner1, runner2].filter((row) => cache.getSession(row.id))).toHaveLength(1)
            store.close()
        })

        it('uses a known flavor\'s declared id field even when the row carries a stale id from another flavor', async () => {
            const store = new Store(':memory:')
            const cache = new SessionCache(store, createPublisher([]))
            const row = (tag: string, metadata: Record<string, string>) => cache.getOrCreateSession(
                tag,
                { path: '/tmp/project', host: 'localhost', machineId: 'machine-1', ...metadata },
                null,
                'default'
            )

            const claude = row('claude', { flavor: 'claude', claudeSessionId: 'claude-1', codexSessionId: 'codex-1' })
            const codex = row('codex', { flavor: 'codex', codexSessionId: 'codex-1' })
            await cache.deduplicateByAgentSessionId(claude.id)
            expect(cache.getSession(claude.id)).toBeDefined()
            expect(cache.getSession(codex.id)).toBeDefined()

            const claudeAgain = row('claude-again', { flavor: 'claude', claudeSessionId: 'claude-1', codexSessionId: 'codex-2' })
            const codexWithStaleClaude = row('codex-stale-claude', { flavor: 'codex', codexSessionId: 'codex-2', claudeSessionId: 'claude-1' })
            await cache.deduplicateByAgentSessionId(claudeAgain.id)
            expect([cache.getSession(claude.id), cache.getSession(claudeAgain.id)].filter(Boolean)).toHaveLength(1)
            expect(cache.getSession(codexWithStaleClaude.id)).toBeDefined()
            store.close()
        })

        it('does not merge machine-scoped duplicates when neither row has a machine id', async () => {
            const store = new Store(':memory:')
            const events: SyncEvent[] = []
            const cache = new SessionCache(store, createPublisher(events))
            const s1 = cache.getOrCreateSession(
                'unscoped-1',
                { path: '/tmp/project', host: 'localhost', flavor: 'codex', codexSessionId: 'thread-unscoped' },
                null,
                'default'
            )
            const s2 = cache.getOrCreateSession(
                'unscoped-2',
                { path: '/tmp/project', host: 'localhost', flavor: 'codex', codexSessionId: 'thread-unscoped' },
                null,
                'default'
            )
            store.messages.addMessage(s1.id, { text: 'history from s1' }, 'local-s1')

            await cache.deduplicateByAgentSessionId(s2.id)

            expect(cache.getSession(s1.id)).toBeDefined()
            expect(cache.getSession(s2.id)).toBeDefined()
            expect(store.messages.getMessages(s2.id, 100)).toHaveLength(0)
            store.close()
        })

        it('does not merge across namespaces', async () => {
            const store = new Store(':memory:')
            const events: SyncEvent[] = []
            const cache = new SessionCache(store, createPublisher(events))

            const s1 = cache.getOrCreateSession(
                'tag-1',
                { path: '/tmp/project', host: 'localhost', machineId: 'machine-1', flavor: 'codex', codexSessionId: 'thread-X' },
                null,
                'ns1'
            )
            const s2 = cache.getOrCreateSession(
                'tag-2',
                { path: '/tmp/project', host: 'localhost', machineId: 'machine-1', flavor: 'codex', codexSessionId: 'thread-X' },
                null,
                'ns2'
            )

            const mergeSpy = spyOn(cache, 'mergeSessions')
            await cache.deduplicateByAgentSessionId(s2.id)

            expect(mergeSpy).not.toHaveBeenCalled()
            mergeSpy.mockRestore()
            expect(cache.getSession(s1.id)).toBeDefined()
            expect(cache.getSession(s2.id)).toBeDefined()
        })

        it('no-op when session has no agent session ID', async () => {
            const store = new Store(':memory:')
            const events: SyncEvent[] = []
            const cache = new SessionCache(store, createPublisher(events))

            const s1 = cache.getOrCreateSession(
                'tag-1',
                { path: '/tmp/project', host: 'localhost', flavor: 'codex' },
                null,
                'default'
            )

            await cache.deduplicateByAgentSessionId(s1.id)

            expect(cache.getSession(s1.id)).toBeDefined()
        })

        it('does not move history while duplicate sessions are both active', async () => {
            const store = new Store(':memory:')
            const events: SyncEvent[] = []
            const cache = new SessionCache(store, createPublisher(events))

            const s1 = cache.getOrCreateSession(
                'tag-1',
                { path: '/tmp/project', host: 'localhost', machineId: 'machine-1', flavor: 'codex', codexSessionId: 'thread-X' },
                {
                    requests: { 'req-from-active-duplicate': { tool: 'Bash', arguments: {} } },
                    completedRequests: {}
                },
                'default'
            )

            store.messages.addMessage(s1.id, { type: 'text', text: 'history from s1' }, 'local-s1')
            cache.handleSessionAlive({ sid: s1.id, time: Date.now(), thinking: false })

            const s2 = cache.getOrCreateSession(
                'tag-2',
                { path: '/tmp/project', host: 'localhost', machineId: 'machine-1', flavor: 'codex', codexSessionId: 'thread-X' },
                {
                    requests: { 'req-from-target': { tool: 'Read', arguments: {} } },
                    completedRequests: {}
                },
                'default'
            )
            store.messages.addMessage(s2.id, { type: 'text', text: 'history from s2' }, 'local-s2')
            cache.handleSessionAlive({ sid: s2.id, time: Date.now() + 1000, thinking: false })

            await cache.deduplicateByAgentSessionId(s2.id)

            // Both live session records keep their own histories until one of the
            // duplicates becomes inactive. The web may still be showing either
            // active session id, so the hub must not pick a canonical target yet.
            expect(cache.getSession(s1.id)).toBeDefined()
            expect(cache.getSession(s2.id)).toBeDefined()
            expect(store.messages.getMessages(s1.id, 100).map((message) => (message.content as { text?: string }).text)).toEqual([
                'history from s1'
            ])
            expect(store.messages.getMessages(s2.id, 100).map((message) => (message.content as { text?: string }).text)).toEqual([
                'history from s2'
            ])
            expect(events.some((event) => event.type === 'messages-invalidated')).toBe(false)

            const sourceRequests = cache.getSession(s1.id)?.agentState?.requests ?? {}
            const targetRequests = cache.getSession(s2.id)?.agentState?.requests ?? {}
            expect(sourceRequests['req-from-active-duplicate']).toBeDefined()
            expect(targetRequests['req-from-active-duplicate']).toBeUndefined()
            expect(targetRequests['req-from-target']).toBeDefined()
        })

        it('invalidates both sessions for history-only merges', async () => {
            const store = new Store(':memory:')
            const events: SyncEvent[] = []
            const cache = new SessionCache(store, createPublisher(events))

            const s1 = cache.getOrCreateSession(
                'tag-1',
                { path: '/tmp/project', host: 'localhost', flavor: 'codex' },
                {
                    requests: { 'req-from-source': { tool: 'Bash', arguments: {} } },
                    completedRequests: {}
                },
                'default'
            )
            const s2 = cache.getOrCreateSession(
                'tag-2',
                { path: '/tmp/project', host: 'localhost', flavor: 'codex' },
                {
                    requests: { 'req-from-target': { tool: 'Read', arguments: {} } },
                    completedRequests: {}
                },
                'default'
            )

            store.messages.addMessage(s1.id, { type: 'text', text: 'history from s1' }, 'local-s1')
            store.messages.addMessage(s2.id, { type: 'text', text: 'history from s2' }, 'local-s2')

            await cache.mergeSessionHistory(s1.id, s2.id, 'default', { mergeAgentState: false })

            expect(store.messages.getMessages(s1.id, 100)).toHaveLength(0)
            expect(store.messages.getMessages(s2.id, 100).map((message) => (message.content as { text?: string }).text)).toEqual([
                'history from s1',
                'history from s2'
            ])
            expect(events).toContainEqual({ type: 'messages-invalidated', sessionId: s1.id, namespace: 'default' })
            expect(events).toContainEqual({ type: 'messages-invalidated', sessionId: s2.id, namespace: 'default' })

            const sourceRequests = cache.getSession(s1.id)?.agentState?.requests ?? {}
            const targetRequests = cache.getSession(s2.id)?.agentState?.requests ?? {}
            expect(sourceRequests['req-from-source']).toBeDefined()
            expect(targetRequests['req-from-source']).toBeUndefined()
            expect(targetRequests['req-from-target']).toBeDefined()
        })

        it('merges duplicate after it becomes inactive via session-end', async () => {
            const store = new Store(':memory:')
            const engine = new SyncEngine(
                store,
                {} as never,
                new RpcRegistry(),
                { broadcast() {} } as never
            )

            try {
                const s1 = engine.getOrCreateSession(
                    'tag-1',
                    { path: '/tmp/project', host: 'localhost', machineId: 'machine-1', flavor: 'codex', codexSessionId: 'thread-X' },
                    null,
                    'default'
                )
                const s2 = engine.getOrCreateSession(
                    'tag-2',
                    { path: '/tmp/project', host: 'localhost', machineId: 'machine-1', flavor: 'codex', codexSessionId: 'thread-X' },
                    null,
                    'default'
                )

                // Mark s1 as active
                engine.handleSessionAlive({ sid: s1.id, time: Date.now() })

                // s1 is active, so dedup keeps its live record around
                const events: SyncEvent[] = []
                const cache = (engine as any).sessionCache as SessionCache
                await cache.deduplicateByAgentSessionId(s2.id)
                expect(cache.getSession(s1.id)).toBeDefined()

                // Now s1 ends — handleSessionEnd should trigger dedup retry
                engine.handleSessionEnd({ sid: s1.id, time: Date.now() })

                // Give the fire-and-forget dedup a tick to complete
                await new Promise((r) => setTimeout(r, 50))

                // One of them should be merged away
                const s1Exists = cache.getSession(s1.id)
                const s2Exists = cache.getSession(s2.id)
                expect(!s1Exists || !s2Exists).toBe(true)
            } finally {
                engine.stop()
            }
        })

        it('merges duplicate after inactivity timeout expires it', async () => {
            const store = new Store(':memory:')
            const events: SyncEvent[] = []
            const cache = new SessionCache(store, createPublisher(events))

            const s1 = cache.getOrCreateSession(
                'tag-1',
                { path: '/tmp/project', host: 'localhost', machineId: 'machine-1', flavor: 'codex', codexSessionId: 'thread-X' },
                null,
                'default'
            )
            const s2 = cache.getOrCreateSession(
                'tag-2',
                { path: '/tmp/project', host: 'localhost', machineId: 'machine-1', flavor: 'codex', codexSessionId: 'thread-X' },
                null,
                'default'
            )

            // Mark both duplicates active. The older live record should keep
            // existing while active, because its socket may still send keepalives.
            const now = Date.now()
            cache.handleSessionAlive({ sid: s1.id, time: now })
            cache.handleSessionAlive({ sid: s2.id, time: now })

            // s1 is active — dedup only moves history and keeps the record.
            await cache.deduplicateByAgentSessionId(s2.id)
            expect(cache.getSession(s1.id)).toBeDefined()
            expect(cache.getSession(s2.id)).toBeDefined()

            // Simulate only s1 passing beyond the 30s timeout.
            cache.getSession(s1.id)!.activeAt = now - 31_000
            const expired = cache.expireInactive(now)
            expect(expired).toContain(s1.id)
            expect(expired).not.toContain(s2.id)

            // Now s1 is inactive — dedup should merge it
            await cache.deduplicateByAgentSessionId(s2.id)
            // Exactly one session should survive after dedup; which one is the
            // target depends on activeAt/updatedAt ordering, which can vary by
            // millisecond timing in CI.
            const remaining = [cache.getSession(s1.id), cache.getSession(s2.id)].filter(Boolean)
            expect(remaining).toHaveLength(1)
        })

        it('deep-merges agentState and filters completed requests', async () => {
            const store = new Store(':memory:')
            const events: SyncEvent[] = []
            const cache = new SessionCache(store, createPublisher(events))

            const s1 = cache.getOrCreateSession(
                'tag-1',
                { path: '/tmp/project', host: 'localhost', machineId: 'machine-1', flavor: 'codex', codexSessionId: 'thread-X' },
                {
                    requests: {
                        'req-1': { tool: 'Bash', arguments: {} },
                        'req-2': { tool: 'Bash', arguments: {} }
                    },
                    completedRequests: {}
                },
                'default'
            )
            const s2 = cache.getOrCreateSession(
                'tag-2',
                { path: '/tmp/project', host: 'localhost', machineId: 'machine-1', flavor: 'codex', codexSessionId: 'thread-X' },
                {
                    requests: {
                        'req-3': { tool: 'Bash', arguments: {} }
                    },
                    completedRequests: {
                        'req-1': { tool: 'Bash', arguments: {}, status: 'approved' }
                    }
                },
                'default'
            )

            await cache.deduplicateByAgentSessionId(s2.id)

            const session = cache.getSession(s2.id)
            expect(session).toBeDefined()
            const state = session!.agentState!

            // req-1 was completed in s2 — should NOT appear in requests
            expect(state.requests?.['req-1']).toBeUndefined()
            // req-2 and req-3 are still pending
            expect(state.requests?.['req-2']).toBeDefined()
            expect(state.requests?.['req-3']).toBeDefined()
            // completedRequests has req-1
            expect(state.completedRequests?.['req-1']).toBeDefined()
        })

        it('merges gemini id duplicates across machines', async () => {
            const store = new Store(':memory:')
            const cache = new SessionCache(store, createPublisher([]))
            const row = (tag: string, machineId: string) => cache.getOrCreateSession(
                tag,
                { path: '/tmp/project', host: 'localhost', machineId, flavor: 'gemini', geminiSessionId: 'native-shared' },
                null,
                'default'
            )
            const local = row('gemini-local', 'machine-1')
            const remote = row('gemini-remote', 'machine-2')

            await cache.deduplicateByAgentSessionId(remote.id)

            expect([cache.getSession(local.id), cache.getSession(remote.id)].filter(Boolean)).toHaveLength(1)
            store.close()
        })

        it('keeps Kimi rows and legacy Kimi ids out of native-id dedup', async () => {
            const store = new Store(':memory:')
            const cache = new SessionCache(store, createPublisher([]))
            const metadata = { path: '/tmp/project', host: 'localhost', machineId: 'm1', kimiSessionId: 'kimi-1' }
            const kimi = cache.getOrCreateSession('kimi-first', { ...metadata, flavor: 'kimi' }, null, 'default')
            const otherKimi = cache.getOrCreateSession('kimi-second', { ...metadata, flavor: 'kimi' }, null, 'default')
            const legacy = cache.getOrCreateSession('kimi-legacy', metadata, null, 'default')
            const otherLegacy = cache.getOrCreateSession('kimi-other-legacy', metadata, null, 'default')

            await cache.deduplicateByAgentSessionId(otherKimi.id)
            await cache.deduplicateByAgentSessionId(otherLegacy.id)

            expect([kimi, otherKimi, legacy, otherLegacy].filter((row) => cache.getSession(row.id))).toHaveLength(4)

            const legacyCopilot = { ...metadata, copilotSessionId: 'copilot-1' }
            const firstCopilot = cache.getOrCreateSession('legacy-copilot-first', legacyCopilot, null, 'default')
            const secondCopilot = cache.getOrCreateSession('legacy-copilot-second', legacyCopilot, null, 'default')
            await cache.deduplicateByAgentSessionId(secondCopilot.id)
            expect([firstCopilot, secondCopilot].filter((row) => cache.getSession(row.id))).toHaveLength(1)
            store.close()
        })

        it('dedups a row without a flavor by its Cursor id before a stale Antigravity id', async () => {
            const store = new Store(':memory:')
            const cache = new SessionCache(store, createPublisher([]))
            const agy = cache.getOrCreateSession(
                'agy-inactive',
                { path: '/tmp/project', host: 'localhost', machineId: 'm1', flavor: 'agy', agySessionId: 'agy-1' },
                null,
                'default'
            )
            const legacy = cache.getOrCreateSession(
                'legacy-cursor',
                { path: '/tmp/project', host: 'localhost', machineId: 'm1', cursorSessionId: 'cursor-1', agySessionId: 'agy-1' },
                null,
                'default'
            )

            await cache.deduplicateByAgentSessionId(legacy.id)

            expect(cache.getSession(agy.id)).toBeDefined()
            expect(cache.getSession(legacy.id)).toBeDefined()
            store.close()
        })

        it('dedups rows without a flavor by a Pi id on the same machine', async () => {
            const store = new Store(':memory:')
            const cache = new SessionCache(store, createPublisher([]))
            const metadata = { path: '/tmp/project', host: 'localhost', machineId: 'm1', piSessionId: 'pi-1' }
            const first = cache.getOrCreateSession('legacy-pi-first', metadata, null, 'default')
            const second = cache.getOrCreateSession('legacy-pi-second', metadata, null, 'default')
            const elsewhere = cache.getOrCreateSession('legacy-pi-elsewhere', { ...metadata, machineId: 'm2' }, null, 'default')

            await cache.deduplicateByAgentSessionId(second.id)

            expect([first, second].filter((row) => cache.getSession(row.id))).toHaveLength(1)
            expect(cache.getSession(elsewhere.id)).toBeDefined()
            store.close()
        })
    })

    describe('clearSessionArchiveMetadata', () => {
        it('clears lifecycleState/archivedBy/archiveReason from an archived session', async () => {
            const store = new Store(':memory:')
            const events: SyncEvent[] = []
            const cache = new SessionCache(store, createPublisher(events))

            const session = cache.getOrCreateSession(
                'session-archived',
                {
                    path: '/tmp/project',
                    host: 'localhost',
                    flavor: 'codex',
                    codexSessionId: 'thread-X',
                    lifecycleState: 'archived',
                    archivedBy: 'cli',
                    archiveReason: 'User terminated'
                },
                null,
                'default'
            )

            const result = await cache.clearSessionArchiveMetadata(session.id)

            expect(result.cursorSessionProtocol).toBeUndefined()
            const updated = cache.getSession(session.id)
            const meta = updated?.metadata as Record<string, unknown> | null | undefined
            expect(meta?.lifecycleState).toBeUndefined()
            expect(meta?.archivedBy).toBeUndefined()
            expect(meta?.archiveReason).toBeUndefined()
            expect(typeof meta?.lifecycleStateSince).toBe('number')
        })

        it('defaults cursorSessionProtocol to stream-json for pre-#799 cursor sessions', async () => {
            const store = new Store(':memory:')
            const events: SyncEvent[] = []
            const cache = new SessionCache(store, createPublisher(events))

            const session = cache.getOrCreateSession(
                'session-cursor-legacy',
                {
                    path: '/tmp/project',
                    host: 'localhost',
                    flavor: 'cursor',
                    cursorSessionId: 'legacy-cursor-id',
                    lifecycleState: 'archived'
                },
                null,
                'default'
            )

            const result = await cache.clearSessionArchiveMetadata(session.id)

            expect(result.cursorSessionProtocol).toBe('stream-json')
            const meta = cache.getSession(session.id)?.metadata as Record<string, unknown> | null | undefined
            expect(meta?.cursorSessionProtocol).toBe('stream-json')
        })

        it('keeps an existing acp protocol intact when clearing archive metadata', async () => {
            const store = new Store(':memory:')
            const events: SyncEvent[] = []
            const cache = new SessionCache(store, createPublisher(events))

            const session = cache.getOrCreateSession(
                'session-cursor-acp',
                {
                    path: '/tmp/project',
                    host: 'localhost',
                    flavor: 'cursor',
                    cursorSessionId: 'acp-cursor-id',
                    cursorSessionProtocol: 'acp',
                    lifecycleState: 'archived'
                },
                null,
                'default'
            )

            const result = await cache.clearSessionArchiveMetadata(session.id)

            expect(result.cursorSessionProtocol).toBe('acp')
            const meta = cache.getSession(session.id)?.metadata as Record<string, unknown> | null | undefined
            expect(meta?.cursorSessionProtocol).toBe('acp')
            expect(meta?.lifecycleState).toBeUndefined()
        })

        it('does not stamp cursorSessionProtocol when no cursorSessionId is present', async () => {
            const store = new Store(':memory:')
            const events: SyncEvent[] = []
            const cache = new SessionCache(store, createPublisher(events))

            const session = cache.getOrCreateSession(
                'session-cursor-fresh',
                {
                    path: '/tmp/project',
                    host: 'localhost',
                    flavor: 'cursor',
                    lifecycleState: 'archived'
                },
                null,
                'default'
            )

            const result = await cache.clearSessionArchiveMetadata(session.id)

            expect(result.cursorSessionProtocol).toBeUndefined()
            const meta = cache.getSession(session.id)?.metadata as Record<string, unknown> | null | undefined
            expect(meta?.cursorSessionProtocol).toBeUndefined()
        })

        it('throws when the session id is unknown', async () => {
            const store = new Store(':memory:')
            const events: SyncEvent[] = []
            const cache = new SessionCache(store, createPublisher(events))

            await expect(cache.clearSessionArchiveMetadata('missing-session')).rejects.toThrow('Session not found')
        })
    })

    describe('reopenSession rollback', () => {
        it('restores archive metadata when resumeSession fails after the clear', async () => {
            const store = new Store(':memory:')
            const engine = new SyncEngine(
                store,
                {} as never,
                new RpcRegistry(),
                { broadcast() {} } as never
            )

            try {
                const session = engine.getOrCreateSession(
                    'session-reopen-rollback',
                    {
                        path: '/tmp/project',
                        host: 'localhost',
                        machineId: 'machine-1',
                        flavor: 'codex',
                        codexSessionId: 'codex-thread-1',
                        lifecycleState: 'archived',
                        archivedBy: 'cli',
                        archiveReason: 'Session crashed',
                        lifecycleStateSince: 1000
                    },
                    null,
                    'default'
                )
                // No machine registered -> resumeSession returns no_machine_online.

                const result = await engine.reopenSession(session.id, 'default')

                expect(result.type).toBe('error')
                if (result.type === 'error') {
                    expect(result.code).toBe('no_machine_online')
                }

                const restored = engine.getSessionByNamespace(session.id, 'default')?.metadata as Record<string, unknown> | null | undefined
                expect(restored?.lifecycleState).toBe('archived')
                expect(restored?.archivedBy).toBe('cli')
                expect(restored?.archiveReason).toBe('Session crashed')
            } finally {
                engine.stop()
            }
        })

        it('does not roll back when resumeSession succeeds', async () => {
            const store = new Store(':memory:')
            const engine = new SyncEngine(
                store,
                {} as never,
                new RpcRegistry(),
                { broadcast() {} } as never
            )

            try {
                const session = engine.getOrCreateSession(
                    'session-reopen-success',
                    {
                        path: '/tmp/project',
                        host: 'localhost',
                        machineId: 'machine-1',
                        flavor: 'codex',
                        codexSessionId: 'codex-thread-2',
                        lifecycleState: 'archived',
                        archivedBy: 'cli',
                        archiveReason: 'User terminated'
                    },
                    null,
                    'default'
                )
                engine.getOrCreateMachine(
                    'machine-1',
                    { host: 'localhost', platform: 'linux', happyCliVersion: '0.1.0' },
                    null,
                    'default'
                )
                engine.handleMachineAlive({ machineId: 'machine-1', time: Date.now() })

                ;(engine as any).rpcGateway.spawnSession = async () => ({ type: 'success', sessionId: session.id })
                ;(engine as any).waitForSessionActive = async () => true

                const result = await engine.reopenSession(session.id, 'default')

                expect(result.type).toBe('success')
                if (result.type === 'success') {
                    expect(result.resumed).toBe(true)
                }

                const after = engine.getSessionByNamespace(session.id, 'default')?.metadata as Record<string, unknown> | null | undefined
                expect(after?.lifecycleState).toBeUndefined()
                expect(after?.archivedBy).toBeUndefined()
                expect(after?.archiveReason).toBeUndefined()
            } finally {
                engine.stop()
            }
        })
    })

    describe('restoreSessionArchiveMetadata', () => {
        it('puts back lifecycleState/archivedBy/archiveReason from a snapshot', async () => {
            const store = new Store(':memory:')
            const events: SyncEvent[] = []
            const cache = new SessionCache(store, createPublisher(events))

            const session = cache.getOrCreateSession(
                'session-restore',
                {
                    path: '/tmp/project',
                    host: 'localhost',
                    flavor: 'codex',
                    codexSessionId: 'thread-Y',
                    lifecycleState: 'archived',
                    archivedBy: 'cli',
                    archiveReason: 'User terminated',
                    lifecycleStateSince: 1234567890
                },
                null,
                'default'
            )

            await cache.clearSessionArchiveMetadata(session.id)
            const cleared = cache.getSession(session.id)?.metadata as Record<string, unknown> | null | undefined
            expect(cleared?.lifecycleState).toBeUndefined()

            await cache.restoreSessionArchiveMetadata(session.id, {
                lifecycleState: 'archived',
                archivedBy: 'cli',
                archiveReason: 'User terminated',
                lifecycleStateSince: 1234567890
            })

            const restored = cache.getSession(session.id)?.metadata as Record<string, unknown> | null | undefined
            expect(restored?.lifecycleState).toBe('archived')
            expect(restored?.archivedBy).toBe('cli')
            expect(restored?.archiveReason).toBe('User terminated')
            expect(restored?.lifecycleStateSince).toBe(1234567890)
        })

        it('deletes archive fields that were absent in the snapshot for an exact restore', async () => {
            // Covers the legacy case: an archived session that predates `lifecycleStateSince`.
            // `clearSessionArchiveMetadata` stamps a fresh `lifecycleStateSince`; if reopen
            // then fails, the restore must drop that stamp so the row's lifecycle age does
            // not appear to be "just now" to UI / import code.
            const store = new Store(':memory:')
            const events: SyncEvent[] = []
            const cache = new SessionCache(store, createPublisher(events))

            const session = cache.getOrCreateSession(
                'session-restore-partial',
                {
                    path: '/tmp/project',
                    host: 'localhost',
                    flavor: 'codex',
                    codexSessionId: 'thread-Z',
                    lifecycleState: 'archived',
                    archiveReason: 'Session crashed'
                    // no archivedBy, no lifecycleStateSince
                },
                null,
                'default'
            )

            await cache.clearSessionArchiveMetadata(session.id)
            // lifecycleStateSince was just stamped fresh by the clear; verify it's set so
            // the next assertion proves the restore actively deleted it.
            const cleared = cache.getSession(session.id)?.metadata as Record<string, unknown> | null | undefined
            expect(typeof cleared?.lifecycleStateSince).toBe('number')

            await cache.restoreSessionArchiveMetadata(session.id, {
                lifecycleState: 'archived',
                archiveReason: 'Session crashed'
                // archivedBy + lifecycleStateSince intentionally absent from snapshot
            })

            const meta = cache.getSession(session.id)?.metadata as Record<string, unknown> | null | undefined
            expect(meta?.lifecycleState).toBe('archived')
            expect(meta?.archiveReason).toBe('Session crashed')
            expect(meta?.archivedBy).toBeUndefined()
            expect(meta?.lifecycleStateSince).toBeUndefined()
        })

        it('is a no-op when the session is gone', async () => {
            const store = new Store(':memory:')
            const events: SyncEvent[] = []
            const cache = new SessionCache(store, createPublisher(events))

            await expect(cache.restoreSessionArchiveMetadata('missing', {
                lifecycleState: 'archived'
            })).resolves.toBeUndefined()
        })
    })

    // tiann/hapi#916: when the CLI is gone, the kill-RPC throws
    // RpcTargetMissingError. markSessionArchivedFromHub writes the archive
    // metadata directly so the row's lifecycleState still flips to 'archived'.
    describe('markSessionArchivedFromHub (tiann/hapi#916)', () => {
        it('flips lifecycleState to archived with archivedBy=hub and the supplied reason', () => {
            const store = new Store(':memory:')
            const events: SyncEvent[] = []
            const cache = new SessionCache(store, createPublisher(events))

            const session = cache.getOrCreateSession(
                'session-hub-archive',
                { path: '/tmp/project', host: 'localhost', flavor: 'codex', codexSessionId: 'thread-1' },
                null,
                'default'
            )

            const updatedAtBeforeArchive = store.sessions.getSession(session.id)?.updatedAt
            cache.markSessionArchivedFromHub(session.id, 'Archived from hub (CLI unreachable)')

            const meta = cache.getSession(session.id)?.metadata as Record<string, unknown> | null | undefined
            expect(store.sessions.getSession(session.id)?.updatedAt).toBe(updatedAtBeforeArchive)
            expect(meta?.lifecycleState).toBe('archived')
            expect(meta?.archivedBy).toBe('hub')
            expect(meta?.archiveReason).toBe('Archived from hub (CLI unreachable)')
            expect(typeof meta?.lifecycleStateSince).toBe('number')
        })

        it('is idempotent for already-archived sessions (does not reset lifecycleStateSince)', async () => {
            const store = new Store(':memory:')
            const events: SyncEvent[] = []
            const cache = new SessionCache(store, createPublisher(events))

            const initialSince = 1700000000000
            const session = cache.getOrCreateSession(
                'session-already-archived',
                {
                    path: '/tmp/project',
                    host: 'localhost',
                    flavor: 'codex',
                    lifecycleState: 'archived',
                    archivedBy: 'cli',
                    archiveReason: 'User terminated',
                    lifecycleStateSince: initialSince
                },
                null,
                'default'
            )

            cache.markSessionArchivedFromHub(session.id, 'Should not overwrite')

            const meta = cache.getSession(session.id)?.metadata as Record<string, unknown> | null | undefined
            expect(meta?.lifecycleState).toBe('archived')
            expect(meta?.archivedBy).toBe('cli')
            expect(meta?.archiveReason).toBe('User terminated')
            expect(meta?.lifecycleStateSince).toBe(initialSince)
        })

        it('self-heals on version-mismatch via refresh-and-retry', () => {
            const store = new Store(':memory:')
            const events: SyncEvent[] = []
            const cache = new SessionCache(store, createPublisher(events))

            const session = cache.getOrCreateSession(
                'session-hub-archive-stale',
                { path: '/tmp/project', host: 'localhost', flavor: 'codex' },
                null,
                'default'
            )

            const dbSession = store.sessions.getSessionByNamespace(session.id, 'default')!
            const oobWrite = store.sessions.updateSessionMetadata(
                session.id,
                { ...dbSession.metadata!, name: 'oob' },
                dbSession.metadataVersion,
                'default',
                { touchUpdatedAt: false }
            )
            expect(oobWrite.result).toBe('success')

            cache.markSessionArchivedFromHub(session.id, 'CLI unreachable')

            const meta = cache.getSession(session.id)?.metadata as Record<string, unknown> | null | undefined
            expect(meta?.lifecycleState).toBe('archived')
            expect(meta?.archivedBy).toBe('hub')
            expect(meta?.name).toBe('oob')
        })

        // tiann/hapi#916 review feedback: persistence failures must surface
        // so the /archive route returns 5xx per the acceptance criteria
        // "Non-RPC errors during archive still propagate as 5xx (DB write
        // failure, etc.)" — silent return would let the route claim success
        // while the row stays unarchived.
        it('throws when the store reports a hard error on the metadata write', () => {
            const store = new Store(':memory:')
            const events: SyncEvent[] = []
            const cache = new SessionCache(store, createPublisher(events))

            const session = cache.getOrCreateSession(
                'session-hub-archive-error',
                { path: '/tmp/project', host: 'localhost', flavor: 'codex' },
                null,
                'default'
            )

            const updateSpy = spyOn(store.sessions, 'updateSessionMetadata').mockReturnValue({
                result: 'error',
                error: new Error('simulated DB write failure')
            } as ReturnType<typeof store.sessions.updateSessionMetadata>)

            try {
                expect(() => cache.markSessionArchivedFromHub(session.id, 'CLI unreachable')).toThrow(/Failed to archive session metadata from hub/)
            } finally {
                updateSpy.mockRestore()
            }
        })

        it('throws when retries are exhausted by sustained version-mismatch contention', () => {
            const store = new Store(':memory:')
            const events: SyncEvent[] = []
            const cache = new SessionCache(store, createPublisher(events))

            const session = cache.getOrCreateSession(
                'session-hub-archive-exhausted',
                { path: '/tmp/project', host: 'localhost', flavor: 'codex' },
                null,
                'default'
            )

            const updateSpy = spyOn(store.sessions, 'updateSessionMetadata').mockReturnValue({
                result: 'version-mismatch'
            } as ReturnType<typeof store.sessions.updateSessionMetadata>)

            try {
                expect(() => cache.markSessionArchivedFromHub(session.id, 'CLI unreachable')).toThrow(/Session was modified concurrently while archiving from hub/)
            } finally {
                updateSpy.mockRestore()
            }
        })
    })

    // tiann/hapi#919: the three metadata writers must self-heal on
    // version-mismatch instead of one-shot-throwing. The bug was that a
    // stale cache snapshot produced forever-409 on the corresponding HTTP
    // endpoints — the cache never refreshed, so the same retry hit the
    // same mismatch. Pattern mirrors mergeSessions (line ~780).
    describe('version-mismatch self-heal (tiann/hapi#919)', () => {
        it('renameSession recovers after a stale cache snapshot is detected', async () => {
            const store = new Store(':memory:')
            const events: SyncEvent[] = []
            const cache = new SessionCache(store, createPublisher(events))

            const session = cache.getOrCreateSession(
                'session-rename-stale',
                { path: '/tmp/project', host: 'localhost', flavor: 'codex' },
                null,
                'default'
            )

            // Simulate a concurrent writer bumping the DB version under our feet:
            // write a metadata patch out-of-band via the store, leaving the cache
            // snapshot stale.
            const dbSession = store.sessions.getSessionByNamespace(session.id, 'default')!
            const oobWrite = store.sessions.updateSessionMetadata(
                session.id,
                { ...dbSession.metadata!, name: 'concurrent-rename' },
                dbSession.metadataVersion,
                'default',
                { touchUpdatedAt: false }
            )
            expect(oobWrite.result).toBe('success')

            // Cache still holds the pre-OOB snapshot. Pre-fix, this call threw
            // 'Session was modified concurrently'. Post-fix, it refreshes and
            // succeeds.
            await expect(cache.renameSession(session.id, 'final-name')).resolves.toBeUndefined()

            const meta = cache.getSession(session.id)?.metadata as Record<string, unknown> | null | undefined
            expect(meta?.name).toBe('final-name')
        })

        it('clearSessionArchiveMetadata recovers after a stale cache snapshot', async () => {
            const store = new Store(':memory:')
            const events: SyncEvent[] = []
            const cache = new SessionCache(store, createPublisher(events))

            const session = cache.getOrCreateSession(
                'session-clear-stale',
                {
                    path: '/tmp/project',
                    host: 'localhost',
                    flavor: 'codex',
                    codexSessionId: 'thread-stale',
                    lifecycleState: 'archived',
                    archivedBy: 'cli',
                    archiveReason: 'User terminated'
                },
                null,
                'default'
            )

            // Concurrent rename via the store bumps the DB version.
            const dbSession = store.sessions.getSessionByNamespace(session.id, 'default')!
            const oobWrite = store.sessions.updateSessionMetadata(
                session.id,
                { ...dbSession.metadata!, name: 'oob-name' },
                dbSession.metadataVersion,
                'default',
                { touchUpdatedAt: false }
            )
            expect(oobWrite.result).toBe('success')

            await expect(cache.clearSessionArchiveMetadata(session.id)).resolves.toBeDefined()

            const meta = cache.getSession(session.id)?.metadata as Record<string, unknown> | null | undefined
            expect(meta?.lifecycleState).toBeUndefined()
            expect(meta?.archivedBy).toBeUndefined()
            expect(meta?.name).toBe('oob-name')
        })

        it('restoreSessionArchiveMetadata recovers after a stale cache snapshot', async () => {
            const store = new Store(':memory:')
            const events: SyncEvent[] = []
            const cache = new SessionCache(store, createPublisher(events))

            const session = cache.getOrCreateSession(
                'session-restore-stale',
                {
                    path: '/tmp/project',
                    host: 'localhost',
                    flavor: 'codex',
                    codexSessionId: 'thread-restore-stale'
                    // Started without archive metadata - simulates the post-clear state.
                },
                null,
                'default'
            )

            // Concurrent unrelated write bumps DB version.
            const dbSession = store.sessions.getSessionByNamespace(session.id, 'default')!
            const oobWrite = store.sessions.updateSessionMetadata(
                session.id,
                { ...dbSession.metadata!, name: 'parallel-rename' },
                dbSession.metadataVersion,
                'default',
                { touchUpdatedAt: false }
            )
            expect(oobWrite.result).toBe('success')

            await expect(cache.restoreSessionArchiveMetadata(session.id, {
                lifecycleState: 'archived',
                archivedBy: 'cli',
                archiveReason: 'User terminated',
                lifecycleStateSince: 1234
            })).resolves.toBeUndefined()

            const meta = cache.getSession(session.id)?.metadata as Record<string, unknown> | null | undefined
            expect(meta?.lifecycleState).toBe('archived')
            expect(meta?.archiveReason).toBe('User terminated')
            expect(meta?.lifecycleStateSince).toBe(1234)
            expect(meta?.name).toBe('parallel-rename')
        })
    })

    describe('imported Antigravity capability and session-ready gating', () => {
        it('rejects reopenSession and resumeSession when the runner lacks agy-imported-resume capability', async () => {
            const store = new Store(':memory:')
            const engine = new SyncEngine(
                store,
                {} as never,
                new RpcRegistry(),
                { broadcast() {} } as never
            )
            try {
                const archivedSession = engine.getOrCreateSession(
                    'agy-imported-archived',
                    {
                        path: '/tmp/project',
                        host: 'localhost',
                        machineId: 'machine-old-cli',
                        flavor: 'agy',
                        agySessionId: 'agy-conv-1',
                        agyImportedAt: 1_700,
                        lifecycleState: 'archived'
                    },
                    null,
                    'default'
                )
                const coldSession = engine.getOrCreateSession(
                    'agy-imported-cold',
                    {
                        path: '/tmp/project',
                        host: 'localhost',
                        machineId: 'machine-old-cli',
                        flavor: 'agy',
                        agySessionId: 'agy-conv-2',
                        agyImportedAt: 1_700
                    },
                    null,
                    'default'
                )
                engine.getOrCreateMachine(
                    'machine-old-cli',
                    { host: 'localhost', platform: 'linux', happyCliVersion: '0.1.0', capabilities: ['local-session-import'] },
                    null,
                    'default'
                )
                engine.handleMachineAlive({ machineId: 'machine-old-cli', time: Date.now() })

                expect(await engine.reopenSession(archivedSession.id, 'default')).toMatchObject({
                    type: 'error',
                    code: 'resume_failed'
                })
                expect(await engine.resumeSession(coldSession.id, 'default')).toMatchObject({
                    type: 'error',
                    code: 'resume_failed'
                })
            } finally {
                engine.stop()
                store.close()
            }
        })

        it('waits for session-ready before resolving reopenSession on an imported Antigravity session', async () => {
            const store = new Store(':memory:')
            const engine = new SyncEngine(
                store,
                { of: () => ({ to: () => ({ emit() {} }) }) } as never,
                new RpcRegistry(),
                { broadcast() {} } as never
            )
            try {
                const session = engine.getOrCreateSession(
                    'agy-imported-ready-gate',
                    {
                        path: '/tmp/project',
                        host: 'localhost',
                        machineId: 'machine-ready',
                        flavor: 'agy',
                        agySessionId: 'agy-conv-ready',
                        agyImportedAt: 1_700,
                        lifecycleState: 'archived'
                    },
                    null,
                    'default'
                )
                engine.getOrCreateMachine(
                    'machine-ready',
                    {
                        host: 'localhost',
                        platform: 'linux',
                        happyCliVersion: '0.1.0',
                        capabilities: ['local-session-import', 'agy-imported-resume']
                    },
                    null,
                    'default'
                )
                engine.handleMachineAlive({ machineId: 'machine-ready', time: Date.now() })

                let settled = false
                ;(engine as any).rpcGateway.spawnSession = async () => {
                    // Emit session-alive immediately (process booted), then session-ready slightly later (ACP resume verified).
                    engine.handleSessionAlive({ sid: session.id, time: Date.now() })
                    setTimeout(() => {
                        expect(settled).toBe(false)
                        engine.handleSessionReady({ sid: session.id, time: Date.now() })
                    }, 30)
                    return { type: 'success', sessionId: session.id }
                }

                const result = await engine.reopenSession(session.id, 'default').then((res) => {
                    settled = true
                    return res
                })
                expect(result).toEqual({
                    type: 'success',
                    sessionId: session.id,
                    resumed: true
                })
            } finally {
                engine.stop()
                store.close()
            }
        })

        it('serializes overlapping reopenSession launch settings and applies the second request to the live child', async () => {
            const store = new Store(':memory:')
            const engine = new SyncEngine(
                store,
                { of: () => ({ to: () => ({ emit() {} }) }) } as never,
                new RpcRegistry(),
                { broadcast() {} } as never
            )
            try {
                const session = engine.getOrCreateSession(
                    'agy-overlapping-reopen',
                    {
                        path: '/tmp/project',
                        host: 'localhost',
                        machineId: 'machine-overlap',
                        flavor: 'agy',
                        agySessionId: 'agy-conv-overlap',
                        agyImportedAt: 1_700,
                        lifecycleState: 'archived'
                    },
                    null,
                    'default'
                )
                engine.getOrCreateMachine(
                    'machine-overlap',
                    {
                        host: 'localhost',
                        platform: 'linux',
                        happyCliVersion: '0.1.0',
                        capabilities: ['local-session-import', 'agy-imported-resume']
                    },
                    null,
                    'default'
                )
                engine.handleMachineAlive({ machineId: 'machine-overlap', time: Date.now() })

                const spawnedConfigs: Array<{ model: unknown; effort: unknown; permissionMode: unknown }> = []
                const liveAppliedConfigs: Array<Record<string, unknown>> = []
                let releaseReady!: () => void
                const readyGate = new Promise<void>((resolve) => {
                    releaseReady = resolve
                })

                ;(engine as any).rpcGateway.requestSessionConfig = async (_sid: string, config: Record<string, unknown>) => {
                    liveAppliedConfigs.push(config)
                    return { applied: config }
                }
                ;(engine as any).rpcGateway.spawnSession = async (...args: unknown[]) => {
                    spawnedConfigs.push({
                        model: args[3],
                        effort: args[9],
                        permissionMode: args[10]
                    })
                    void readyGate.then(() => {
                        engine.handleSessionAlive({ sid: session.id, time: Date.now() })
                        engine.handleSessionReady({ sid: session.id, time: Date.now() })
                    })
                    return { type: 'success', sessionId: session.id }
                }

                const first = engine.reopenSession(session.id, 'default', {
                    model: 'gemini-first',
                    effort: 'low',
                    permissionMode: 'default'
                })
                // Wait one tick so `first` has entered `spawnSession`, then issue overlapping `second` before child is active!
                await new Promise((resolve) => setTimeout(resolve, 10))
                const second = engine.reopenSession(session.id, 'default', {
                    model: 'gemini-second',
                    effort: 'high',
                    permissionMode: 'plan'
                })

                releaseReady()
                const [firstRes, secondRes] = await Promise.all([first, second])
                expect(firstRes).toEqual({ type: 'success', sessionId: session.id, resumed: true })
                expect(secondRes).toEqual({ type: 'success', sessionId: session.id, resumed: false })
                expect(spawnedConfigs).toEqual([
                    { model: 'gemini-first', effort: 'low', permissionMode: 'default' }
                ])
                expect(liveAppliedConfigs).toEqual([
                    { model: 'gemini-second', effort: 'high', permissionMode: 'plan' }
                ])
                expect(engine.getSession(session.id)?.model).toBe('gemini-second')
                expect(engine.getSession(session.id)?.effort).toBe('high')
                expect(engine.getSession(session.id)?.permissionMode).toBe('plan')

                // Also verify cold reopen rolls back stored settings when machine is offline.
                const offlineSession = engine.getOrCreateSession(
                    'agy-offline-rollback',
                    {
                        path: '/tmp/project',
                        host: 'localhost',
                        machineId: 'machine-missing',
                        flavor: 'agy',
                        agySessionId: 'agy-conv-missing',
                        agyImportedAt: 1_700,
                        lifecycleState: 'archived'
                    },
                    null,
                    'default',
                    'kept-model',
                    'low'
                )
                const failedOffline = await engine.reopenSession(offlineSession.id, 'default', {
                    model: 'discarded-model',
                    effort: 'high',
                    permissionMode: 'yolo'
                })
                expect(failedOffline).toMatchObject({ type: 'error', code: 'no_machine_online' })
                expect(engine.getSession(offlineSession.id)?.model).toBe('kept-model')
                expect(engine.getSession(offlineSession.id)?.effort).toBe('low')
                expect(engine.getSession(offlineSession.id)?.permissionMode).toBe('default')
            } finally {
                engine.stop()
                store.close()
            }
        })

        it('stops a timed-out imported Antigravity child before reporting retryable failure, and keeps archive un-restored if still alive', async () => {
            const store = new Store(':memory:')
            const engine = new SyncEngine(
                store,
                { of: () => ({ to: () => ({ emit() {} }) }) } as never,
                new RpcRegistry(),
                { broadcast() {} } as never
            )
            try {
                const session = engine.getOrCreateSession(
                    'agy-timeout-stop',
                    {
                        path: '/tmp/project',
                        host: 'localhost',
                        machineId: 'machine-timeout',
                        flavor: 'agy',
                        agySessionId: 'agy-conv-timeout',
                        agyImportedAt: 1_700,
                        lifecycleState: 'archived'
                    },
                    null,
                    'default'
                )
                engine.getOrCreateMachine(
                    'machine-timeout',
                    {
                        host: 'localhost',
                        platform: 'linux',
                        happyCliVersion: '0.1.0',
                        capabilities: ['local-session-import', 'agy-imported-resume']
                    },
                    null,
                    'default'
                )
                engine.handleMachineAlive({ machineId: 'machine-timeout', time: Date.now() })

                let attempt = 0
                let stopShouldFail = false
                ;(engine as any).waitForSessionReady = async () => (attempt === 1 ? 'timeout' : 'ready')
                ;(engine as any).rpcGateway.stopRunnerSession = async (_machineId: string, sid: string) => {
                    if (stopShouldFail) return 'still_alive'
                    engine.handleSessionEnd({ sid, time: Date.now(), reason: 'error' })
                    return 'stopped'
                }
                ;(engine as any).rpcGateway.spawnSession = async () => {
                    attempt += 1
                    engine.handleSessionAlive({ sid: session.id, time: Date.now() })
                    if (attempt >= 2) {
                        engine.handleSessionReady({ sid: session.id, time: Date.now() })
                    }
                    return { type: 'success', sessionId: session.id }
                }

                // Attempt 1 times out, stops the child cleanly, restores archive metadata, and allows immediate retry!
                const timedOut = await engine.reopenSession(session.id, 'default')
                expect(timedOut).toMatchObject({ type: 'error', code: 'resume_failed' })
                expect(engine.getSession(session.id)?.active).toBe(false)
                expect(engine.getSession(session.id)?.metadata?.lifecycleState).toBe('archived')

                const retried = await engine.reopenSession(session.id, 'default')
                expect(retried).toEqual({ type: 'success', sessionId: session.id, resumed: true })

                // If stopRunnerSession reports still_alive on timeout, do not restore archived over the live child.
                engine.handleSessionEnd({ sid: session.id, time: Date.now(), reason: 'terminated' })
                const archivedRow = store.sessions.getSessionByNamespace(session.id, 'default')!
                store.sessions.updateSessionMetadata(
                    session.id,
                    { ...(archivedRow.metadata as Record<string, unknown>), lifecycleState: 'archived' },
                    archivedRow.metadataVersion,
                    'default'
                )
                ;(engine as any).sessionCache.refreshSession(session.id)
                attempt = 0
                stopShouldFail = true
                const stillPending = await engine.reopenSession(session.id, 'default')
                expect(stillPending).toMatchObject({
                    type: 'error',
                    code: 'resume_failed',
                    message: expect.stringContaining('still pending')
                })
                expect(engine.getSession(session.id)?.active).toBe(true)
                expect(engine.getSession(session.id)?.metadata?.lifecycleState).toBeUndefined()
            } finally {
                engine.stop()
                store.close()
            }
        })

        it('keeps pending stop and blocks archive restore and retries on pre-heartbeat timeout and ambiguous spawn ack until runner confirms stop', async () => {
            const store = new Store(':memory:')
            const engine = new SyncEngine(
                store,
                { of: () => ({ to: () => ({ emit() {} }) }) } as never,
                new RpcRegistry(),
                { broadcast() {} } as never
            )
            try {
                const session = engine.getOrCreateSession(
                    'agy-pending-stop',
                    {
                        path: '/tmp/project',
                        host: 'localhost',
                        machineId: 'machine-stop',
                        flavor: 'agy',
                        agySessionId: 'agy-conv-stop',
                        agyImportedAt: 1_700,
                        lifecycleState: 'archived'
                    },
                    null,
                    'default'
                )
                engine.getOrCreateMachine(
                    'machine-stop',
                    {
                        host: 'localhost',
                        platform: 'linux',
                        happyCliVersion: '0.1.0',
                        capabilities: ['local-session-import', 'agy-imported-resume']
                    },
                    null,
                    'default'
                )
                engine.handleMachineAlive({ machineId: 'machine-stop', time: Date.now() })

                let stopResult: 'stopped' | 'already_gone' | 'still_alive' | 'unknown' | 'throw' = 'still_alive'
                let spawnCalls = 0
                let spawnBehavior: 'pre_heartbeat_timeout' | 'ambiguous_error' | 'ok' = 'pre_heartbeat_timeout'
                ;(engine as any).waitForSessionActive = async () => false
                ;(engine as any).rpcGateway.stopRunnerSession = async (_machineId: string, sid: string) => {
                    if (stopResult === 'throw') throw new Error('stop rpc failed')
                    if (stopResult === 'stopped') {
                        engine.handleSessionEnd({ sid, time: Date.now(), reason: 'error' })
                    }
                    return stopResult
                }
                ;(engine as any).rpcGateway.spawnSession = async () => {
                    spawnCalls += 1
                    if (spawnBehavior === 'ambiguous_error') {
                        return { type: 'error', message: 'Spawn ack lost' }
                    }
                    if (spawnBehavior === 'ok') {
                        engine.handleSessionAlive({ sid: session.id, time: Date.now() })
                        engine.handleSessionReady({ sid: session.id, time: Date.now() })
                    }
                    return { type: 'success', sessionId: session.id }
                }

                // Pre-heartbeat timeout with still_alive keeps row non-archived and pending.
                const timedOut = await engine.reopenSession(session.id, 'default')
                expect(timedOut).toMatchObject({
                    type: 'error',
                    code: 'resume_failed',
                    rollbackSafe: false,
                    message: expect.stringContaining('still pending')
                })
                expect(engine.getSession(session.id)?.active).toBe(false)
                expect(engine.getSession(session.id)?.metadata?.lifecycleState).toBeUndefined()

                // Retry while stop RPC throws must remain blocked without calling spawnSession again.
                stopResult = 'throw'
                const blockedRetry = await engine.reopenSession(session.id, 'default')
                expect(blockedRetry).toMatchObject({
                    type: 'error',
                    code: 'resume_failed',
                    message: expect.stringContaining('still pending')
                })
                expect(spawnCalls).toBe(1)

                // Once runner reports already_gone, pending clears and next attempt proceeds.
                // Test ambiguous spawn ack (childStarted !== false) failing to stop: it must stay pending and block retry.
                stopResult = 'already_gone'
                spawnBehavior = 'ambiguous_error'
                const origStop = (engine as any).rpcGateway.stopRunnerSession
                let stopCalls = 0
                ;(engine as any).rpcGateway.stopRunnerSession = async (machineId: string, sid: string) => {
                    stopCalls += 1
                    if (stopCalls === 2) stopResult = 'still_alive'
                    return await origStop(machineId, sid)
                }
                const ambiguous = await engine.reopenSession(session.id, 'default')
                expect(ambiguous).toMatchObject({ type: 'error', code: 'resume_failed', rollbackSafe: false })
                expect(spawnCalls).toBe(2)

                const blockedAfterAmbiguous = await engine.reopenSession(session.id, 'default')
                expect(blockedAfterAmbiguous).toMatchObject({
                    type: 'error',
                    code: 'resume_failed',
                    message: expect.stringContaining('still pending')
                })
                expect(spawnCalls).toBe(2)

                // Once runner confirms stopped, retry succeeds!
                stopResult = 'stopped'
                spawnBehavior = 'ok'
                ;(engine as any).waitForSessionActive = async () => true
                ;(engine as any).waitForSessionReady = async () => 'ready'
                const recovered = await engine.reopenSession(session.id, 'default')
                expect(recovered).toEqual({
                    type: 'success',
                    sessionId: session.id,
                    resumed: true
                })
                expect(spawnCalls).toBe(3)
            } finally {
                engine.stop()
                store.close()
            }
        })

        it('keeps imported AGY sessions retryable after pre-dispatch spawn disconnects while blocking ambiguous post-send failures', async () => {
            const store = new Store(':memory:')
            let socketMode: 'disconnected' | 'timeout' | 'success' = 'disconnected'
            let stopCalls = 0
            const rpcRegistry = {
                getSocketIdForMethod: () => socketMode === 'disconnected' ? undefined : 'socket-1'
            } as unknown as RpcRegistry
            const io = {
                of: () => ({
                    to: () => ({ emit() {} }),
                    sockets: {
                        get: () => socketMode === 'disconnected'
                            ? undefined
                            : {
                                timeout: () => ({
                                    emitWithAck: async () => {
                                        if (socketMode === 'timeout') {
                                            throw new Error('operation has timed out')
                                        }
                                        return JSON.stringify({ type: 'success', sessionId: 'agy-presend-retry' })
                                    }
                                })
                            }
                    }
                })
            } as never
            const engine = new SyncEngine(store, io, rpcRegistry, { broadcast() {} } as never)
            try {
                const session = engine.getOrCreateSession(
                    'agy-presend-retry',
                    {
                        path: '/tmp/project',
                        host: 'localhost',
                        machineId: 'machine-presend',
                        flavor: 'agy',
                        agySessionId: 'agy-conv-presend',
                        agyImportedAt: 1_700,
                        lifecycleState: 'archived'
                    },
                    null,
                    'default'
                )
                engine.getOrCreateMachine(
                    'machine-presend',
                    {
                        host: 'localhost',
                        platform: 'linux',
                        happyCliVersion: '0.1.0',
                        capabilities: ['local-session-import', 'agy-imported-resume']
                    },
                    null,
                    'default'
                )
                engine.handleMachineAlive({ machineId: 'machine-presend', time: Date.now() })
                ;(engine as any).rpcGateway.stopRunnerSession = async () => {
                    stopCalls += 1
                    return 'unknown'
                }

                // Pre-dispatch disconnect must not register pending stop or call stopRunnerSession.
                const preSendFailed = await engine.reopenSession(session.id, 'default')
                expect(preSendFailed).toMatchObject({ type: 'error', code: 'resume_failed' })
                expect((preSendFailed as { rollbackSafe?: boolean }).rollbackSafe).not.toBe(false)
                expect(stopCalls).toBe(0)
                expect(engine.getSession(session.id)?.metadata?.lifecycleState).toBe('archived')

                // After reconnect, post-send timeout IS ambiguous and must register pending stop.
                socketMode = 'timeout'
                const ambiguous = await engine.reopenSession(session.id, 'default')
                expect(ambiguous).toMatchObject({ type: 'error', code: 'resume_failed', rollbackSafe: false })
                expect(stopCalls).toBe(1)
                expect(engine.getSession(session.id)?.metadata?.lifecycleState).toBeUndefined()

                // Retry while runner reports unknown must stay blocked.
                socketMode = 'success'
                const stillBlocked = await engine.reopenSession(session.id, 'default')
                expect(stillBlocked).toMatchObject({
                    type: 'error',
                    code: 'resume_failed',
                    message: expect.stringContaining('still pending')
                })
                expect(stopCalls).toBe(2)

                // Once pre-dispatch disconnect happens on a clean session, reconnect retries straight to success.
                const retrySession = engine.getOrCreateSession(
                    'agy-presend-clean',
                    {
                        path: '/tmp/project',
                        host: 'localhost',
                        machineId: 'machine-presend',
                        flavor: 'agy',
                        agySessionId: 'agy-conv-presend-clean',
                        agyImportedAt: 1_700,
                        lifecycleState: 'archived'
                    },
                    null,
                    'default'
                )
                socketMode = 'disconnected'
                const firstCleanFail = await engine.reopenSession(retrySession.id, 'default')
                expect(firstCleanFail).toMatchObject({ type: 'error', code: 'resume_failed' })
                expect(stopCalls).toBe(2)
                expect(engine.getSession(retrySession.id)?.metadata?.lifecycleState).toBe('archived')

                socketMode = 'success'
                ;(engine as any).rpcGateway.spawnSession = async () => {
                    engine.handleSessionAlive({ sid: retrySession.id, time: Date.now() })
                    engine.handleSessionReady({ sid: retrySession.id, time: Date.now() })
                    return { type: 'success', sessionId: retrySession.id }
                }
                const recovered = await engine.reopenSession(retrySession.id, 'default')
                expect(recovered).toEqual({
                    type: 'success',
                    sessionId: retrySession.id,
                    resumed: true
                })
                expect(stopCalls).toBe(2)
            } finally {
                engine.stop()
                store.close()
            }
        })

        it('verifies wrapper exit when startup heartbeats expire and return ended without session-end', async () => {
            const store = new Store(':memory:')
            const engine = new SyncEngine(
                store,
                { of: () => ({ to: () => ({ emit() {} }) }) } as never,
                new RpcRegistry(),
                { broadcast() {} } as never
            )
            try {
                const session = engine.getOrCreateSession(
                    'agy-heartbeat-ended',
                    {
                        path: '/tmp/project',
                        host: 'localhost',
                        machineId: 'machine-hb',
                        flavor: 'agy',
                        agySessionId: 'agy-conv-hb',
                        agyImportedAt: 1_700,
                        lifecycleState: 'archived'
                    },
                    null,
                    'default'
                )
                engine.getOrCreateMachine(
                    'machine-hb',
                    {
                        host: 'localhost',
                        platform: 'linux',
                        happyCliVersion: '0.1.0',
                        capabilities: ['local-session-import', 'agy-imported-resume']
                    },
                    null,
                    'default'
                )
                engine.handleMachineAlive({ machineId: 'machine-hb', time: Date.now() })

                let stopResult: 'still_alive' | 'stopped' | 'already_gone' = 'still_alive'
                let spawnCalls = 0
                let emitExplicitEnd = false
                ;(engine as any).rpcGateway.stopRunnerSession = async (_machineId: string, sid: string) => {
                    if (stopResult === 'stopped') {
                        engine.handleSessionEnd({ sid, time: Date.now(), reason: 'error' })
                    }
                    return stopResult
                }
                ;(engine as any).rpcGateway.spawnSession = async () => {
                    spawnCalls += 1
                    engine.handleSessionAlive({ sid: session.id, time: Date.now() })
                    return { type: 'success', sessionId: session.id }
                }
                ;(engine as any).waitForSessionReady = async (sid: string) => {
                    if (emitExplicitEnd) {
                        engine.handleSessionEnd({ sid, time: Date.now(), reason: 'error' })
                    }
                    return 'ended'
                }

                // Simulate 30s heartbeat expiration (inactive with no handleSessionEnd): must block rollback and retry.
                const expired = await engine.reopenSession(session.id, 'default')
                expect(expired).toMatchObject({
                    type: 'error',
                    code: 'resume_failed',
                    rollbackSafe: false,
                    message: expect.stringContaining('without exit confirmation')
                })
                expect(engine.getSession(session.id)?.metadata?.lifecycleState).toBeUndefined()
                expect(spawnCalls).toBe(1)

                const blockedRetry = await engine.reopenSession(session.id, 'default')
                expect(blockedRetry).toMatchObject({
                    type: 'error',
                    code: 'resume_failed',
                    message: expect.stringContaining('still pending')
                })
                expect(spawnCalls).toBe(1)

                // Once runner confirms stopped, retry proceeds; an explicit session-end allows normal archive rollback.
                stopResult = 'stopped'
                let stopCallsBeforeExplicit = 0
                const origStop = (engine as any).rpcGateway.stopRunnerSession
                ;(engine as any).rpcGateway.stopRunnerSession = async (machineId: string, sid: string) => {
                    stopCallsBeforeExplicit += 1
                    return await origStop(machineId, sid)
                }
                const archivedRow = store.sessions.getSessionByNamespace(session.id, 'default')!
                store.sessions.updateSessionMetadata(
                    session.id,
                    { ...(archivedRow.metadata as Record<string, unknown>), lifecycleState: 'archived' },
                    archivedRow.metadataVersion,
                    'default'
                )
                ;(engine as any).sessionCache.refreshSession(session.id)
                emitExplicitEnd = true
                const confirmedEnd = await engine.reopenSession(session.id, 'default')
                expect(confirmedEnd).toMatchObject({ type: 'error', code: 'resume_failed' })
                expect((confirmedEnd as { rollbackSafe?: boolean }).rollbackSafe).not.toBe(false)
                expect(spawnCalls).toBe(2)
                // Only the pending-stop reconcile ran before retry; the explicit session-end did not trigger another stop RPC.
                expect(stopCallsBeforeExplicit).toBe(1)
                expect(engine.getSession(session.id)?.metadata?.lifecycleState).toBe('archived')
            } finally {
                engine.stop()
                store.close()
            }
        })

        it('preserves Pi model provider metadata when a configured reopen fails', async () => {
            const store = new Store(':memory:')
            const engine = new SyncEngine(
                store,
                { of: () => ({ to: () => ({ emit() {} }) }) } as never,
                new RpcRegistry(),
                { broadcast() {} } as never
            )
            try {
                const session = engine.getOrCreateSession(
                    'pi-reopen-provider',
                    {
                        path: '/tmp/project',
                        host: 'localhost',
                        machineId: 'machine-offline-pi',
                        flavor: 'pi',
                        piSessionId: 'pi-conv-1',
                        lifecycleState: 'archived',
                        piSelectedModel: { provider: 'openai', modelId: 'gpt-5' }
                    },
                    null,
                    'default'
                )
                await engine.applySessionConfig(session.id, {
                    model: { provider: 'openai', modelId: 'gpt-5' }
                })

                const failedObject = await engine.reopenSession(session.id, 'default', {
                    model: { provider: 'anthropic', modelId: 'claude-4' }
                })
                expect(failedObject).toMatchObject({ type: 'error', code: 'no_machine_online' })
                expect(engine.getSession(session.id)?.model).toBe('gpt-5')
                expect(engine.getSession(session.id)?.metadata?.piSelectedModel).toEqual({
                    provider: 'openai',
                    modelId: 'gpt-5'
                })

                const failedString = await engine.reopenSession(session.id, 'default', {
                    model: 'other-model'
                })
                expect(failedString).toMatchObject({ type: 'error', code: 'no_machine_online' })
                expect(engine.getSession(session.id)?.model).toBe('gpt-5')
                expect(engine.getSession(session.id)?.metadata?.piSelectedModel).toEqual({
                    provider: 'openai',
                    modelId: 'gpt-5'
                })
            } finally {
                engine.stop()
                store.close()
            }
        })
    })
})

describe('DSH native-id deduplication', () => {
    function confirmedMetadata(machineId: string, sessionId: string, overrides: Record<string, unknown> = {}) {
        return {
            path: '/tmp/project',
            host: 'localhost',
            flavor: 'dsh' as const,
            machineId,
            dshSessionId: sessionId,
            dshConfirmedNativeId: { machineId, sessionId },
            ...overrides
        }
    }

    function createCache() {
        const store = new Store(':memory:')
        const cache = new SessionCache(store, createPublisher([]))
        return { store, cache }
    }

    it('merges same-machine rows with matching confirmed ids', async () => {
        const { store, cache } = createCache()
        const peer = cache.getOrCreateSession('dsh-dedup-peer', confirmedMetadata('m1', 'd1'), null, 'default')
        const trigger = cache.getOrCreateSession('dsh-dedup-trigger', confirmedMetadata('m1', 'd1'), null, 'default')
        store.messages.addMessage(peer.id, {
            role: 'user',
            content: { type: 'text', text: 'kept transcript' }
        } as never)

        await cache.deduplicateByAgentSessionId(trigger.id)

        const survivors = [peer.id, trigger.id].filter((id) => cache.getSession(id) != null)
        expect(survivors).toHaveLength(1)
        const stored = store.messages.getMessages(peer.id, 10).concat(store.messages.getMessages(trigger.id, 10))
        expect(JSON.stringify(stored)).toContain('kept transcript')
    })

    const distinctPairs = [
        ['different machines', confirmedMetadata('m1', 'd1'), confirmedMetadata('m2', 'd1')],
        ['missing machine id', confirmedMetadata('m1', 'd1'), {
            path: '/tmp/project', host: 'localhost', flavor: 'dsh' as const, dshSessionId: 'd1',
            dshConfirmedNativeId: { machineId: 'm1', sessionId: 'd1' }
        }],
        ['confirmation on another machine', confirmedMetadata('m1', 'd1'), confirmedMetadata('m1', 'd1', {
            dshConfirmedNativeId: { machineId: 'm2', sessionId: 'd1' }
        })],
        ['confirmation for another native id', confirmedMetadata('m1', 'd1'), confirmedMetadata('m1', 'd1', {
            dshConfirmedNativeId: { machineId: 'm1', sessionId: 'd2' }
        })]
    ] as const

    it.each(distinctPairs)('keeps %s separate', async (_label, first, second) => {
        const { cache } = createCache()
        const a = cache.getOrCreateSession('dsh-distinct-a', first, null, 'default')
        const b = cache.getOrCreateSession('dsh-distinct-b', second, null, 'default')

        await cache.deduplicateByAgentSessionId(b.id)

        expect(cache.getSession(a.id)).toBeDefined()
        expect(cache.getSession(b.id)).toBeDefined()
    })

    it('runs a confirmed DSH pass whose key shape matches an in-flight Gemini pass', async () => {
        const { store, cache } = createCache()
        const gemini = (tag: string) => cache.getOrCreateSession(
            tag,
            { path: '/tmp/project', host: 'localhost', machineId: 'm1', flavor: 'gemini', geminiSessionId: 'thread' },
            null,
            'default'
        )
        const gemini1 = gemini('gemini-1')
        const gemini2 = gemini('gemini-2')
        const dsh1 = cache.getOrCreateSession('dsh-1', confirmedMetadata('geminiSessionId', 'thread'), null, 'default')
        const dsh2 = cache.getOrCreateSession('dsh-2', confirmedMetadata('geminiSessionId', 'thread'), null, 'default')

        const first = cache.deduplicateByAgentSessionId(gemini2.id)
        const second = cache.deduplicateByAgentSessionId(dsh2.id)
        await Promise.all([first, second])

        expect([gemini1, gemini2].filter((row) => cache.getSession(row.id))).toHaveLength(1)
        expect([dsh1, dsh2].filter((row) => cache.getSession(row.id))).toHaveLength(1)
        store.close()
    })

    it('keeps colliding machine/session tuples separate', async () => {
        const { store, cache } = createCache()
        const a = cache.getOrCreateSession('dsh-collision-a', confirmedMetadata('runner:west', 'thread'), null, 'default')
        const b = cache.getOrCreateSession('dsh-collision-b', confirmedMetadata('runner', 'west:thread'), null, 'default')
        store.messages.addMessage(a.id, {
            role: 'user',
            content: { type: 'text', text: 'first transcript' }
        } as never)
        store.messages.addMessage(b.id, {
            role: 'user',
            content: { type: 'text', text: 'second transcript' }
        } as never)

        await cache.deduplicateByAgentSessionId(b.id)

        expect(cache.getSession(a.id)).toBeDefined()
        expect(cache.getSession(b.id)).toBeDefined()
        expect(JSON.stringify(store.messages.getMessages(a.id, 10))).toContain('first transcript')
        expect(JSON.stringify(store.messages.getMessages(b.id, 10))).toContain('second transcript')
    })

    it('keeps unconfirmed and older-CLI rows out of DSH dedup', async () => {
        const { cache } = createCache()
        const unconfirmed = {
            path: '/tmp/project', host: 'localhost', flavor: 'dsh' as const, machineId: 'm1', dshSessionId: 'd1'
        }
        const a = cache.getOrCreateSession('dsh-unconfirmed-a', unconfirmed, null, 'default')
        const b = cache.getOrCreateSession('dsh-unconfirmed-b', unconfirmed, null, 'default')
        const c = cache.getOrCreateSession('dsh-confirmed-c', confirmedMetadata('m1', 'd1'), null, 'default')

        await cache.deduplicateByAgentSessionId(b.id)
        await cache.deduplicateByAgentSessionId(c.id)

        for (const id of [a.id, b.id, c.id]) expect(cache.getSession(id)).toBeDefined()
    })

    it('erases the confirmation on an older-CLI metadata write while keeping the resume token', async () => {
        const { cache } = createCache()
        const peer = cache.getOrCreateSession('dsh-older-peer', confirmedMetadata('m1', 'd1'), null, 'default')
        const reopened = cache.getOrCreateSession('dsh-older-reopened', confirmedMetadata('m1', 'd1'), null, 'default')
        const current = cache.getSession(reopened.id)!
        expect(cache.applySessionPatch(reopened.id, {
            metadata: {
                version: current.metadataVersion + 1,
                value: {
                    path: '/tmp/project',
                    host: 'localhost',
                    flavor: 'dsh',
                    machineId: 'm1',
                    dshSessionId: 'd1'
                }
            }
        })).toBe(true)

        await cache.deduplicateByAgentSessionId(reopened.id)

        expect(cache.getSession(reopened.id)?.metadata?.dshSessionId).toBe('d1')
        expect(cache.getSession(reopened.id)?.metadata).not.toHaveProperty('dshConfirmedNativeId')
        expect(cache.getSession(peer.id)).toBeDefined()
    })

    it.each([null, 'd1', { machineId: 'm1' }])('parses a malformed confirmation as absent (%s)', (malformed) => {
        const { store, cache } = createCache()
        const session = cache.getOrCreateSession('dsh-malformed', confirmedMetadata('m1', 'd1'), null, 'default')
        const current = store.sessions.getSession(session.id)!
        const result = store.sessions.updateSessionMetadata(
            session.id,
            { ...current.metadata!, dshConfirmedNativeId: malformed } as never,
            current.metadataVersion,
            'default'
        )
        expect(result.result).toBe('success')
        cache.refreshSession(session.id)

        expect(cache.getSession(session.id)?.metadata).not.toBeNull()
        expect(cache.getSession(session.id)?.metadata?.dshSessionId).toBe('d1')
    })

    it('ignores stale native ids from other flavors', async () => {
        const { cache } = createCache()
        const claude = cache.getOrCreateSession('dsh-stale-claude', {
            path: '/tmp/project', host: 'localhost', flavor: 'claude', claudeSessionId: 'c1'
        }, null, 'default')
        const dsh = cache.getOrCreateSession('dsh-stale-dsh', confirmedMetadata('m1', 'd1', { claudeSessionId: 'c1' }), null, 'default')

        await cache.deduplicateByAgentSessionId(dsh.id)
        expect(cache.getSession(claude.id)).toBeDefined()
        expect(cache.getSession(dsh.id)).toBeDefined()

        const { cache: secondCache } = createCache()
        const codex = secondCache.getOrCreateSession('dsh-stale-codex', {
            path: '/tmp/project', host: 'localhost', flavor: 'codex', codexSessionId: 'codex-1', machineId: 'm1',
            dshSessionId: 'd1', dshConfirmedNativeId: { machineId: 'm1', sessionId: 'd1' }
        }, null, 'default')
        const dshPeer = secondCache.getOrCreateSession('dsh-stale-peer', confirmedMetadata('m1', 'd1', {
            codexSessionId: 'codex-1'
        }), null, 'default')

        await secondCache.deduplicateByAgentSessionId(codex.id)
        expect(secondCache.getSession(codex.id)).toBeDefined()
        expect(secondCache.getSession(dshPeer.id)).toBeDefined()
    })

    it.each(['source', 'target'] as const)('re-checks cached identities between candidate merges (%s)', async (changed) => {
        const { cache } = createCache()
        const target = cache.getOrCreateSession('dsh-race-target', confirmedMetadata('m1', 'd1'), null, 'default')
        const source = cache.getOrCreateSession('dsh-race-source', confirmedMetadata('m1', 'd1'), null, 'default')
        const survivor = cache.getOrCreateSession('dsh-race-survivor', confirmedMetadata('m1', 'd1'), null, 'default')
        cache.markSessionActive(target.id, 100)
        // Pin the merge order: active target, then the source, then the row
        // whose confirmation will be dropped while the first merge is paused.
        cache.getSession(source.id)!.updatedAt = 300
        cache.getSession(survivor.id)!.updatedAt = 100

        const originalMerge = cache.mergeSessions.bind(cache)
        let afterFirstMerge!: () => void
        const firstMerged = new Promise<void>((resolve) => { afterFirstMerge = resolve })
        let resumeMerges!: () => void
        const gate = new Promise<void>((resolve) => { resumeMerges = resolve })
        let merges = 0
        cache.mergeSessions = async (...args: Parameters<SessionCache['mergeSessions']>) => {
            await originalMerge(...args)
            merges += 1
            if (merges === 1) {
                afterFirstMerge()
                await gate
            }
        }

        const dedup = cache.deduplicateByAgentSessionId(source.id)
        await firstMerged
        const changedId = changed === 'source' ? survivor.id : target.id
        const current = cache.getSession(changedId)!
        cache.applySessionPatch(changedId, {
            metadata: {
                version: current.metadataVersion + 1,
                value: {
                    ...current.metadata!,
                    dshConfirmedNativeId: undefined
                }
            }
        })
        resumeMerges()
        await dedup

        expect(merges).toBe(1)
        expect(cache.getSession(survivor.id)).toBeDefined()
        expect(cache.getSession(survivor.id)?.metadata?.dshSessionId).toBe('d1')
    })
})
