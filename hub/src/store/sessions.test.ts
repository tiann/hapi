import { describe, expect, it } from 'bun:test'
import type { Database } from 'bun:sqlite'
import { AGENT_MESSAGE_PAYLOAD_TYPE } from '@hapi/protocol'
import { AgentStateSchema } from '@hapi/protocol/schemas'
import { Store } from './index'
import { randomUUID } from 'node:crypto'
import { mergeSessionMetadata, SessionIdentityConflictError } from './sessions'

function makeStore(): Store {
    return new Store(':memory:')
}

function claudeToolUse(id: string, name: string, input: unknown): unknown {
    return {
        role: 'agent',
        content: {
            type: 'output',
            data: { type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } }
        }
    }
}

function acpToolCall(callId: string, name: string, input: unknown): unknown {
    return {
        role: 'agent',
        content: {
            type: AGENT_MESSAGE_PAYLOAD_TYPE,
            data: { type: 'tool-call', callId, name, input }
        }
    }
}

function getMetadata(store: Store, id: string): Record<string, unknown> | null {
    const row = store.sessions.getSession(id)
    return (row?.metadata ?? null) as Record<string, unknown> | null
}

describe('getOrCreateSession: active_at', () => {
    it('persists a non-null active_at on insert (never NULL)', () => {
        const store = makeStore()
        const created = store.sessions.getOrCreateSession(
            'active-at-write',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )

        expect(typeof created.activeAt).toBe('number')
        expect(created.activeAt).not.toBeNull()
        expect(created.activeAt).toBe(created.createdAt)

        const reloaded = store.sessions.getSession(created.id)
        expect(reloaded?.activeAt).toBe(created.createdAt)
        store.close()
    })
})

describe('session pinning', () => {
    it('persists project and global pin modes without changing session recency', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession('pin-test', {}, null, 'default')

        expect(session.pinned).toBe(false)
        expect(session.globalPinned).toBe(false)
        expect(store.sessions.setSessionPinMode(session.id, 'project', 'default')).toBe(true)

        const projectPinned = store.sessions.getSession(session.id)
        expect(projectPinned?.pinned).toBe(true)
        expect(projectPinned?.globalPinned).toBe(false)
        expect(projectPinned?.updatedAt).toBe(session.updatedAt)

        expect(store.sessions.setSessionPinMode(session.id, 'global', 'default')).toBe(true)
        const globalPinned = store.sessions.getSession(session.id)
        expect(globalPinned?.pinned).toBe(false)
        expect(globalPinned?.globalPinned).toBe(true)

        expect(store.sessions.setSessionPinMode(session.id, 'none', 'other')).toBe(false)
        expect(store.sessions.getSession(session.id)?.globalPinned).toBe(true)
        store.close()
    })
})

describe('getOrCreateSession: requested identity', () => {
    it('creates and idempotently reloads a client-requested id', () => {
        const store = makeStore()
        const requestedId = randomUUID()

        const created = store.sessions.getOrCreateSession(
            'lazy-session-tag',
            { path: '/tmp/project' },
            { controlledByUser: true },
            'default',
            undefined,
            undefined,
            undefined,
            requestedId
        )
        const reloaded = store.sessions.getOrCreateSession(
            'lazy-session-tag',
            { path: '/tmp/ignored' },
            null,
            'default',
            undefined,
            undefined,
            undefined,
            requestedId
        )

        expect(created.id).toBe(requestedId)
        expect(reloaded.id).toBe(requestedId)
        expect(store.sessions.getSessionsByNamespace('default')).toHaveLength(1)
        store.close()
    })

    it('rejects a tag already bound to another requested id', () => {
        const store = makeStore()
        const firstId = randomUUID()
        store.sessions.getOrCreateSession(
            'conflicting-tag', {}, null, 'default', undefined, undefined, undefined, firstId
        )

        expect(() => store.sessions.getOrCreateSession(
            'conflicting-tag', {}, null, 'default', undefined, undefined, undefined, randomUUID()
        )).toThrow(SessionIdentityConflictError)
        store.close()
    })

    it('rejects a requested id already bound to another tag', () => {
        const store = makeStore()
        const requestedId = randomUUID()
        store.sessions.getOrCreateSession(
            'first-tag', {}, null, 'default', undefined, undefined, undefined, requestedId
        )

        expect(() => store.sessions.getOrCreateSession(
            'second-tag', {}, null, 'default', undefined, undefined, undefined, requestedId
        )).toThrow(SessionIdentityConflictError)
        store.close()
    })

    it('reproduces hub-prealloc vs CLI-tag conflict (machine-spawn stub, #1911)', () => {
        // Hub preallocates with tag machine-spawn:<uuid>; CLI create used a random
        // tag + the same id → 409. This documents the bug adopt must fix.
        const store = makeStore()
        const allocatedId = randomUUID()
        store.sessions.getOrCreateSession(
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

        expect(() => store.sessions.getOrCreateSession(
            randomUUID(), // CLI bootstrap tag
            {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'claude',
                machineId: 'machine-1',
                startedBy: 'runner',
                hostPid: 12345,
            },
            {},
            'default',
            undefined,
            undefined,
            undefined,
            allocatedId
        )).toThrow(SessionIdentityConflictError)
        store.close()
    })

    it('adopts a machine-spawn preallocated stub and overwrites tag + metadata', () => {
        const store = makeStore()
        const allocatedId = randomUUID()
        const cliTag = randomUUID()
        store.sessions.getOrCreateSession(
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
            'stub-model',
            undefined,
            undefined,
            allocatedId
        )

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
            'default',
            'claude-sonnet',
            undefined,
            undefined
        )

        expect(adopted.id).toBe(allocatedId)
        expect(adopted.tag).toBe(cliTag)
        expect(adopted.model).toBe('claude-sonnet')
        const meta = adopted.metadata as { hostPid?: number }
        expect(meta.hostPid).toBe(4242)
        // Idempotent adopt with same tag returns the row
        const again = store.sessions.adoptPreallocatedSession(
            allocatedId,
            cliTag,
            { path: '/tmp/project', host: 'localhost', flavor: 'claude' },
            {},
            'default'
        )
        expect(again.id).toBe(allocatedId)
        expect(again.tag).toBe(cliTag)
        store.close()
    })

    it('rejects adopt when the row is not a preallocated stub', () => {
        const store = makeStore()
        const id = randomUUID()
        store.sessions.getOrCreateSession(
            'live-terminal-tag',
            { path: '/tmp', startedBy: 'terminal' },
            null,
            'default',
            undefined,
            undefined,
            undefined,
            id
        )

        expect(() => store.sessions.adoptPreallocatedSession(
            id,
            randomUUID(),
            { path: '/tmp', startedBy: 'runner' },
            {},
            'default'
        )).toThrow(/not a preallocated stub|not adoptable/i)
        store.close()
    })

    it('releases machine-spawn stub tag on metadata update (reopen-flavor path)', () => {
        // codex/cursor/pi/… use --existing-session-id → bootstrapExistingSession
        // → updateMetadata, never adopt. Stub tag must not stick forever.
        const store = makeStore()
        const allocatedId = randomUUID()
        const created = store.sessions.getOrCreateSession(
            `machine-spawn:${allocatedId}`,
            {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'cursor',
                machineId: 'm1',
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
        expect(created.tag).toBe(`machine-spawn:${allocatedId}`)

        const updated = store.sessions.updateSessionMetadata(
            allocatedId,
            {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'cursor',
                machineId: 'm1',
                startedBy: 'runner',
                startedFromRunner: true,
                hostPid: 999,
            },
            created.metadataVersion,
            'default'
        )
        expect(updated.result).toBe('success')
        const row = store.sessions.getSession(allocatedId)
        expect(row?.tag).not.toMatch(/^machine-spawn:/)
        expect((row?.metadata as { hostPid?: number } | null)?.hostPid).toBe(999)

        // Live row must no longer be adoptable.
        expect(() => store.sessions.adoptPreallocatedSession(
            allocatedId,
            randomUUID(),
            { path: '/tmp', flavor: 'cursor' },
            {},
            'default'
        )).toThrow(/not a preallocated stub|not adoptable/i)
        store.close()
    })

    it('preserves machine-spawn stub tag when preservePreallocation is set', () => {
        const store = makeStore()
        const allocatedId = randomUUID()
        const created = store.sessions.getOrCreateSession(
            `machine-spawn:${allocatedId}`,
            {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'claude',
                machineId: 'm1',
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
        expect(created.tag).toBe(`machine-spawn:${allocatedId}`)

        const updated = store.sessions.updateSessionMetadata(
            allocatedId,
            {
                ...(created.metadata as object),
                externalRefs: [{
                    kind: 'github_pr',
                    repo: 'tiann/hapi',
                    number: 1163,
                    url: 'https://github.com/tiann/hapi/pull/1163',
                    role: 'primary',
                    source: 'user',
                    linkedAt: 1,
                }],
            },
            created.metadataVersion,
            'default',
            { touchUpdatedAt: false, preservePreallocation: true }
        )
        expect(updated.result).toBe('success')
        const row = store.sessions.getSession(allocatedId)
        expect(row?.tag).toBe(`machine-spawn:${allocatedId}`)

        const cliTag = randomUUID()
        const adopted = store.sessions.adoptPreallocatedSession(
            allocatedId,
            cliTag,
            {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'claude',
                machineId: 'm1',
                startedBy: 'runner',
                startedFromRunner: true,
                hostPid: 4242,
            },
            { controlledByUser: false },
            'default'
        )
        expect(adopted.tag).toBe(cliTag)
        store.close()
    })

    it('preserves explicit null metadata on adopt (#2839)', () => {
        const store = makeStore()
        const allocatedId = randomUUID()
        store.sessions.getOrCreateSession(
            `machine-spawn:${allocatedId}`,
            {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'claude',
                machineId: 'm1',
                startedBy: 'runner',
                startedFromRunner: true,
            },
            null,
            'default',
            undefined,
            undefined,
            undefined,
            allocatedId,
        )

        const adopted = store.sessions.adoptPreallocatedSession(
            allocatedId,
            randomUUID(),
            null,
            null,
            'default',
        )
        expect(adopted.metadata).toBeNull()
        store.close()
    })

    it('strips forged lifecycleState=archived on adopt of a live stub (#2839)', () => {
        const store = makeStore()
        const allocatedId = randomUUID()
        store.sessions.getOrCreateSession(
            `machine-spawn:${allocatedId}`,
            {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'claude',
                machineId: 'm1',
                startedBy: 'runner',
                startedFromRunner: true,
                lifecycleState: 'running',
                lifecycleStateSince: 1_700_000_000_000,
            },
            null,
            'default',
            undefined,
            undefined,
            undefined,
            allocatedId,
        )

        const adopted = store.sessions.adoptPreallocatedSession(
            allocatedId,
            randomUUID(),
            {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'claude',
                machineId: 'm1',
                startedBy: 'runner',
                startedFromRunner: true,
                hostPid: 4242,
                lifecycleState: 'archived',
                archivedBy: 'cli',
                archiveReason: 'smuggled',
                lifecycleStateSince: 1,
            },
            null,
            'default',
        )
        const meta = adopted.metadata as {
            lifecycleState?: string
            lifecycleStateSince?: number
            hostPid?: number
        } | null
        expect(meta?.lifecycleState).toBe('running')
        expect(meta?.lifecycleStateSince).toBe(1_700_000_000_000)
        expect(meta?.hostPid).toBe(4242)
        store.close()
    })

    it('rejects adopt of an archived preallocated stub', () => {
        const store = makeStore()
        const allocatedId = randomUUID()
        store.sessions.getOrCreateSession(
            `machine-spawn:${allocatedId}`,
            {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'claude',
                startedBy: 'runner',
                startedFromRunner: true,
                lifecycleState: 'archived',
                archivedBy: 'hub',
                archiveReason: 'user archived while booting',
            },
            null,
            'default',
            undefined,
            undefined,
            undefined,
            allocatedId
        )

        expect(() => store.sessions.adoptPreallocatedSession(
            allocatedId,
            randomUUID(),
            { path: '/tmp/project', host: 'localhost', flavor: 'claude' },
            {},
            'default'
        )).toThrow(/archived|not adoptable/i)
        const row = store.sessions.getSession(allocatedId)
        expect(row?.tag).toBe(`machine-spawn:${allocatedId}`)
        expect((row?.metadata as { lifecycleState?: string } | null)?.lifecycleState).toBe('archived')
        store.close()
    })
})

describe('updateSessionMetadata: refuse un-archive (#1911 M1)', () => {
    it('merge-preserves hub archive on unauthorized running write (success, not mismatch)', () => {
        const store = makeStore()
        const allocatedId = randomUUID()
        const session = store.sessions.getOrCreateSession(
            `machine-spawn:${allocatedId}`,
            {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'claude',
                lifecycleState: 'archived',
                archivedBy: 'hub',
                archiveReason: 'KillSession miss',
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

        const preserved = store.sessions.updateSessionMetadata(
            session.id,
            {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'claude',
                lifecycleState: 'running',
            },
            session.metadataVersion,
            'default'
        )
        expect(preserved.result).toBe('success')
        if (preserved.result !== 'success') throw new Error('expected success')
        expect((preserved.value as { lifecycleState?: string; archivedBy?: string } | null)?.lifecycleState)
            .toBe('archived')
        expect((preserved.value as { archivedBy?: string } | null)?.archivedBy).toBe('hub')
        expect(getMetadata(store, session.id)?.lifecycleState).toBe('archived')
        expect(getMetadata(store, session.id)?.archivedBy).toBe('hub')
        // Tag may already be released by archive-via-metadata; assert archive held.
        expect(store.sessions.getSession(session.id)?.tag).toBe(`machine-spawn:${allocatedId}`)

        const allowed = store.sessions.updateSessionMetadata(
            session.id,
            {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'claude',
                lifecycleStateSince: Date.now(),
            },
            // version advanced by preserve write
            (preserved.version),
            'default',
            { allowUnarchive: true }
        )
        expect(allowed.result).toBe('success')
        expect(getMetadata(store, session.id)?.lifecycleState).toBeUndefined()
        store.close()
    })

    it('does not preserve CLI self-archive (archivedBy=cli) when writing running', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'cli-self-archive',
            {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'claude',
                lifecycleState: 'archived',
                archivedBy: 'cli',
                archiveReason: 'clean exit',
            },
            null,
            'default'
        )

        const result = store.sessions.updateSessionMetadata(
            session.id,
            {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'claude',
                lifecycleState: 'running',
            },
            session.metadataVersion,
            'default'
        )
        expect(result.result).toBe('success')
        expect(getMetadata(store, session.id)?.lifecycleState).toBe('running')
        store.close()
    })

    it('still allows non-lifecycle updates while hub-archived', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'archived-keep-fields',
            {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'claude',
                lifecycleState: 'archived',
                archivedBy: 'hub',
                archiveReason: 'inactivity',
            },
            null,
            'default'
        )

        const result = store.sessions.updateSessionMetadata(
            session.id,
            {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'claude',
                lifecycleState: 'archived',
                archivedBy: 'hub',
                archiveReason: 'inactivity',
                hostPid: 4242,
            },
            session.metadataVersion,
            'default'
        )
        expect(result.result).toBe('success')
        expect(getMetadata(store, session.id)?.lifecycleState).toBe('archived')
        expect(getMetadata(store, session.id)?.hostPid).toBe(4242)
        store.close()
    })
})

describe('updateSessionMetadata: protocol resume token preservation', () => {
    it('preserves externalRefs when a sparse replacement omits them', () => {
        const store = makeStore()
        const externalRefs = [{
            kind: 'github_pr',
            repo: 'tiann/hapi',
            number: 1160,
            url: 'https://github.com/tiann/hapi/pull/1160',
            role: 'primary'
        }]
        const session = store.sessions.getOrCreateSession(
            'external-refs-preserve',
            {
                path: '/tmp/project',
                host: 'example',
                flavor: 'cursor',
                externalRefs
            },
            null,
            'default'
        )

        const result = store.sessions.updateSessionMetadata(
            session.id,
            {
                path: '/tmp/project',
                host: 'example',
                flavor: 'cursor',
                lifecycleState: 'running'
            },
            session.metadataVersion,
            'default'
        )
        expect(result.result).toBe('success')
        expect(getMetadata(store, session.id)?.externalRefs).toEqual(externalRefs)
        store.close()
    })

    it('lets an explicit externalRefs write win, including clearing with []', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'external-refs-explicit',
            {
                path: '/tmp/project',
                host: 'example',
                flavor: 'cursor',
                externalRefs: [{
                    kind: 'github_pr',
                    repo: 'tiann/hapi',
                    number: 1160,
                    url: 'https://github.com/tiann/hapi/pull/1160',
                    role: 'primary'
                }]
            },
            null,
            'default'
        )

        const replacement = [{
            kind: 'github_pr',
            repo: 'owner/other',
            number: 42,
            url: 'https://github.com/owner/other/pull/42',
            role: 'secondary'
        }]
        let version = session.metadataVersion
        let result = store.sessions.updateSessionMetadata(
            session.id,
            {
                path: '/tmp/project',
                host: 'example',
                flavor: 'cursor',
                externalRefs: replacement
            },
            version,
            'default'
        )
        expect(result.result).toBe('success')
        if (result.result === 'success') version = result.version
        expect(getMetadata(store, session.id)?.externalRefs).toEqual(replacement)

        result = store.sessions.updateSessionMetadata(
            session.id,
            {
                path: '/tmp/project',
                host: 'example',
                flavor: 'cursor',
                externalRefs: []
            },
            version,
            'default'
        )
        expect(result.result).toBe('success')
        expect(getMetadata(store, session.id)?.externalRefs).toEqual([])
        store.close()
    })

    it.each(['Fork: Source title', 'Branch: Source title'])('preserves a generated %s summary across sparse child startup metadata', (text) => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            `generated-summary-preserve:${text}`,
            { path: '/tmp/project', host: 'example', summary: { text, updatedAt: 1234 } },
            null,
            'default'
        )
        const result = store.sessions.updateSessionMetadata(
            session.id,
            { path: '/tmp/project', host: 'example', lifecycleState: 'running' },
            session.metadataVersion,
            'default'
        )
        expect(result.result).toBe('success')
        expect(getMetadata(store, session.id)?.summary).toEqual({ text, updatedAt: 1234 })
        store.close()
    })

    it('does not globally preserve ordinary summaries across sparse metadata updates', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'ordinary-summary-replace',
            { path: '/tmp/project', host: 'example', summary: { text: 'Generated title', updatedAt: 1234 } },
            null,
            'default'
        )
        const result = store.sessions.updateSessionMetadata(
            session.id,
            { path: '/tmp/project', host: 'example', lifecycleState: 'running' },
            session.metadataVersion,
            'default'
        )
        expect(result.result).toBe('success')
        expect(getMetadata(store, session.id)?.summary).toBeUndefined()
        store.close()
    })

    it('preserves the automatic title attempt marker across sparse metadata updates', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'auto-title-marker',
            {
                path: '/tmp/project',
                host: 'example',
                titleSuggestionAutoAttemptedAt: 1234,
                titleSuggestionTurn: { first: true, completed: false }
            },
            null,
            'default'
        )

        const result = store.sessions.updateSessionMetadata(
            session.id,
            { path: '/tmp/project', host: 'example', lifecycleState: 'archived' },
            session.metadataVersion,
            'default'
        )

        expect(result.result).toBe('success')
        expect(getMetadata(store, session.id)?.titleSuggestionAutoAttemptedAt).toBe(1234)
        expect(getMetadata(store, session.id)?.titleSuggestionTurn).toEqual({ first: true, completed: false })
        store.close()
    })

    it('preserves the group leader across sparse metadata updates', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'group-member',
            { path: '/tmp/project', host: 'example', groupLeaderId: 'leader-1' },
            null,
            'default'
        )

        const result = store.sessions.updateSessionMetadata(
            session.id,
            { path: '/tmp/project', host: 'example', flavor: 'claude' },
            session.metadataVersion,
            'default'
        )

        expect(result.result).toBe('success')
        expect(getMetadata(store, session.id)?.groupLeaderId).toBe('leader-1')
        store.close()
    })

    it('preserves cursorSessionId when archive payload omits it (Cursor crash-archive)', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'cursor-archive-cursor-id',
            {
                path: '/tmp/project',
                host: 'example',
                flavor: 'cursor',
                cursorSessionId: 'cursor-thread-abc',
                cursorSessionProtocol: 'stream-json',
                lifecycleState: 'running'
            },
            null,
            'default'
        )

        const result = store.sessions.updateSessionMetadata(
            session.id,
            {
                path: '/tmp/project',
                host: 'example',
                flavor: 'cursor',
                lifecycleState: 'archived',
                lifecycleStateSince: 2,
                archivedBy: 'cli',
                archiveReason: 'Session crashed'
            },
            session.metadataVersion,
            'default'
        )
        expect(result.result).toBe('success')

        const metadata = getMetadata(store, session.id)
        expect(metadata).not.toBeNull()
        expect(metadata?.cursorSessionId).toBe('cursor-thread-abc')
        expect(metadata?.cursorSessionProtocol).toBe('stream-json')
        expect(metadata?.lifecycleState).toBe('archived')
        expect(metadata?.archiveReason).toBe('Session crashed')
        expect(metadata?.archivedBy).toBe('cli')
    })

    it('preserves codexSessionId when archive payload omits it (Codex generic flavor)', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'codex-archive',
            {
                path: '/tmp/project',
                host: 'example',
                flavor: 'codex',
                codexSessionId: 'codex-thread-1',
                lifecycleState: 'running'
            },
            null,
            'default'
        )

        const result = store.sessions.updateSessionMetadata(
            session.id,
            {
                path: '/tmp/project',
                host: 'example',
                flavor: 'codex',
                lifecycleState: 'archived',
                archivedBy: 'cli',
                archiveReason: 'User terminated'
            },
            session.metadataVersion,
            'default'
        )
        expect(result.result).toBe('success')

        const metadata = getMetadata(store, session.id)
        expect(metadata?.codexSessionId).toBe('codex-thread-1')
    })

    it.each([
        ['claudeSessionId', 'claude-thread-x'],
        ['codexSessionId', 'codex-thread-x'],
        ['geminiSessionId', 'gemini-thread-x'],
        ['opencodeSessionId', 'opencode-thread-x'],
        ['grokSessionId', 'grok-thread-x'],
        ['cursorSessionId', 'cursor-thread-x'],
        ['kimiSessionId', 'kimi-thread-x'],
        ['copilotSessionId', 'copilot-thread-x'],
        ['piSessionId', 'pi-thread-x'],
        ['dshSessionId', 'dsh-thread-x']
    ])('preserves %s across an archive metadata replacement', (field, value) => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            `archive-${field}`,
            {
                path: '/tmp/project',
                host: 'example',
                [field]: value
            },
            null,
            'default'
        )

        const result = store.sessions.updateSessionMetadata(
            session.id,
            {
                path: '/tmp/project',
                host: 'example',
                lifecycleState: 'archived',
                archiveReason: 'Session crashed'
            },
            session.metadataVersion,
            'default'
        )
        expect(result.result).toBe('success')

        const metadata = getMetadata(store, session.id)
        expect(metadata?.[field]).toBe(value)
    })

    it('preserves agySessionId across a sparse metadata write and clears it on explicit null', () => {
        const store = makeStore()
        const agyId = '7f3c1e9a-2b4d-4c6e-8a1f-5d9b0e3c7a21'
        const session = store.sessions.getOrCreateSession(
            'agy-carry-forward',
            {
                path: '/tmp/project',
                host: 'example',
                flavor: 'agy',
                agySessionId: agyId
            },
            null,
            'default'
        )

        const sparse = store.sessions.updateSessionMetadata(
            session.id,
            { path: '/tmp/project', host: 'example' },
            session.metadataVersion,
            'default'
        )
        expect(sparse.result).toBe('success')
        const afterSparse = getMetadata(store, session.id)
        expect(afterSparse?.agySessionId).toBe(agyId)
        expect(afterSparse?.flavor).toBe('agy')

        const refreshed = store.sessions.getSession(session.id)
        const cleared = store.sessions.updateSessionMetadata(
            session.id,
            { path: '/tmp/project', host: 'example', agySessionId: null },
            refreshed?.metadataVersion ?? session.metadataVersion + 1,
            'default'
        )
        expect(cleared.result).toBe('success')
        const afterClear = getMetadata(store, session.id) as Record<string, unknown> | null
        expect('agySessionId' in (afterClear ?? {})).toBe(false)
    })

    it('preserves cursorSessionProtocol independently of cursorSessionId', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'cursor-protocol-only',
            {
                path: '/tmp/project',
                host: 'example',
                flavor: 'cursor',
                cursorSessionProtocol: 'acp'
            },
            null,
            'default'
        )

        store.sessions.updateSessionMetadata(
            session.id,
            { path: '/tmp/project', host: 'example' },
            session.metadataVersion,
            'default'
        )

        const metadata = getMetadata(store, session.id)
        expect(metadata?.cursorSessionProtocol).toBe('acp')
    })

    it('lets the next write override a flavor session id when it explicitly sets a different value', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'cursor-overwrite',
            {
                path: '/tmp/project',
                host: 'example',
                cursorSessionId: 'old-thread'
            },
            null,
            'default'
        )

        store.sessions.updateSessionMetadata(
            session.id,
            {
                path: '/tmp/project',
                host: 'example',
                cursorSessionId: 'new-thread'
            },
            session.metadataVersion,
            'default'
        )

        const metadata = getMetadata(store, session.id)
        expect(metadata?.cursorSessionId).toBe('new-thread')
    })

    it('does not invent fields when the prior row had no resume token', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'no-prior-token',
            { path: '/tmp/project', host: 'example' },
            null,
            'default'
        )

        store.sessions.updateSessionMetadata(
            session.id,
            {
                path: '/tmp/project',
                host: 'example',
                lifecycleState: 'archived',
                archiveReason: 'Session crashed'
            },
            session.metadataVersion,
            'default'
        )

        const metadata = getMetadata(store, session.id)
        expect(metadata).not.toBeNull()
        expect('cursorSessionId' in (metadata as Record<string, unknown>)).toBe(false)
        expect('codexSessionId' in (metadata as Record<string, unknown>)).toBe(false)
    })

    it('preserves resume token when CLI sends an empty payload (stale-cache failure mode)', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'cursor-empty-payload',
            {
                path: '/tmp/project',
                host: 'example',
                cursorSessionId: 'survives-empty-payload'
            },
            null,
            'default'
        )

        store.sessions.updateSessionMetadata(
            session.id,
            {
                lifecycleState: 'archived',
                archivedBy: 'cli',
                archiveReason: 'Session crashed'
            },
            session.metadataVersion,
            'default'
        )

        const metadata = getMetadata(store, session.id)
        expect(metadata?.cursorSessionId).toBe('survives-empty-payload')
        expect(metadata?.lifecycleState).toBe('archived')
    })

    it('preserves resume token across multiple consecutive metadata writes', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'cursor-multi-write',
            {
                path: '/tmp/project',
                host: 'example',
                cursorSessionId: 'persistent-thread'
            },
            null,
            'default'
        )

        const v1 = store.sessions.updateSessionMetadata(
            session.id,
            { path: '/tmp/project', host: 'example', name: 'renamed' },
            session.metadataVersion,
            'default'
        )
        expect(v1.result).toBe('success')

        const v2 = store.sessions.updateSessionMetadata(
            session.id,
            { path: '/tmp/project', host: 'example', name: 'renamed', tools: ['read_file'] },
            v1.result === 'success' ? v1.version : -1,
            'default'
        )
        expect(v2.result).toBe('success')

        const metadata = getMetadata(store, session.id)
        expect(metadata?.cursorSessionId).toBe('persistent-thread')
        expect(metadata?.name).toBe('renamed')
        expect(metadata?.tools).toEqual(['read_file'])
    })

    it('returns version-mismatch unchanged when the expected version is stale', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'cursor-version-mismatch',
            {
                path: '/tmp/project',
                host: 'example',
                cursorSessionId: 'stable-id'
            },
            null,
            'default'
        )

        const result = store.sessions.updateSessionMetadata(
            session.id,
            { path: '/tmp/project', host: 'example' },
            session.metadataVersion + 99,
            'default'
        )
        expect(result.result).toBe('version-mismatch')
        if (result.result === 'version-mismatch') {
            const value = result.value as Record<string, unknown> | null
            expect(value?.cursorSessionId).toBe('stable-id')
        }
    })

    it('returns error when the session row does not exist', () => {
        const store = makeStore()
        const result = store.sessions.updateSessionMetadata(
            'no-such-session',
            { path: '/tmp/project', host: 'example' },
            0,
            'default'
        )
        expect(result.result).toBe('error')
    })

    it('archive then read-back ships a payload that legacy resume routing can use', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'cursor-roundtrip',
            {
                path: '/tmp/project',
                host: 'example',
                flavor: 'cursor',
                cursorSessionId: 'legacy-uuid',
                lifecycleState: 'running'
            },
            null,
            'default'
        )

        store.sessions.updateSessionMetadata(
            session.id,
            {
                path: '/tmp/project',
                host: 'example',
                flavor: 'cursor',
                lifecycleState: 'archived',
                archiveReason: 'Session crashed',
                archivedBy: 'cli'
            },
            session.metadataVersion,
            'default'
        )

        const metadata = getMetadata(store, session.id)
        // Legacy routing in cursorProtocol.isLegacyCursorSession() defaults to
        // legacy when cursorSessionProtocol is unset and cursorSessionId is
        // truthy. Preserving the id alone is enough for resume to route
        // correctly even if the protocol marker was never persisted.
        expect(metadata?.cursorSessionId).toBe('legacy-uuid')
        expect(metadata?.flavor).toBe('cursor')
    })

    // P1 from cold review: a sparse archive payload must result in a
    // metadata blob that still parses against MetadataSchema (path/host
    // are required). Without these, downstream consumers null-out the
    // metadata and resume cannot find the session even though the
    // resume token survived in the DB.
    it('preserves required path and host when archive payload is sparse (sparse-cache failure mode)', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'cursor-sparse-archive',
            {
                path: '/tmp/project',
                host: 'example',
                flavor: 'cursor',
                cursorSessionId: 'parse-required'
            },
            null,
            'default'
        )

        store.sessions.updateSessionMetadata(
            session.id,
            {
                lifecycleState: 'archived',
                archivedBy: 'cli',
                archiveReason: 'Session crashed'
            },
            session.metadataVersion,
            'default'
        )

        const metadata = getMetadata(store, session.id) as Record<string, unknown> | null
        expect(metadata?.path).toBe('/tmp/project')
        expect(metadata?.host).toBe('example')
        expect(metadata?.cursorSessionId).toBe('parse-required')
        expect(metadata?.lifecycleState).toBe('archived')
    })

    it('preserves lastModelError across sparse archive (durable alert state)', () => {
        const store = makeStore()
        const lastModelError = {
            eventId: 'evt-1700000000000',
            kind: 'quota_exhausted',
            transient: false,
            rawSnippet: 'Error: T: [resource_exhausted]',
            atTs: 1_700_000_000_000,
            priorAssistantClaimsDone: false
        }
        const session = store.sessions.getOrCreateSession(
            'cursor-model-error-survives',
            {
                path: '/tmp/project',
                host: 'example',
                flavor: 'cursor',
                cursorSessionId: 'err-uuid',
                lastModelError
            },
            null,
            'default'
        )

        store.sessions.updateSessionMetadata(
            session.id,
            {
                lifecycleState: 'archived',
                archivedBy: 'cli',
                archiveReason: 'Session crashed'
            },
            session.metadataVersion,
            'default'
        )

        const metadata = getMetadata(store, session.id) as Record<string, unknown> | null
        expect(metadata?.lastModelError).toEqual(lastModelError)
        expect(metadata?.lifecycleState).toBe('archived')
    })

    it('preserves lastModelError.acknowledgedAt against stale CLI rewrite of same eventId', () => {
        const store = makeStore()
        const eventId = 'evt-ack-1700000000111'
        const atTs = 1_700_000_000_111
        const session = store.sessions.getOrCreateSession(
            'cursor-model-error-ack-survives',
            {
                path: '/tmp/project',
                host: 'example',
                flavor: 'cursor',
                cursorSessionId: 'ack-uuid',
                lastModelError: {
                    eventId,
                    kind: 'quota_exhausted',
                    transient: false,
                    rawSnippet: 'Error: T: [resource_exhausted]',
                    atTs,
                    priorAssistantClaimsDone: false,
                    acknowledgedAt: 1_700_000_000_222
                }
            },
            null,
            'default'
        )

        // CLI local snapshot still has the same error without acknowledgedAt.
        store.sessions.updateSessionMetadata(
            session.id,
            {
                path: '/tmp/project',
                host: 'example',
                flavor: 'cursor',
                cursorSessionId: 'ack-uuid',
                lastModelError: {
                    eventId,
                    kind: 'quota_exhausted',
                    transient: false,
                    rawSnippet: 'Error: T: [resource_exhausted]',
                    atTs,
                    priorAssistantClaimsDone: false
                }
            },
            session.metadataVersion,
            'default'
        )

        const metadata = getMetadata(store, session.id) as {
            lastModelError?: { atTs?: number; acknowledgedAt?: number }
        } | null
        expect(metadata?.lastModelError?.atTs).toBe(atTs)
        expect(metadata?.lastModelError?.acknowledgedAt).toBe(1_700_000_000_222)
    })

    it('preserves lastModelError.notifiedAt against stale CLI rewrite of same eventId', () => {
        const store = makeStore()
        const eventId = 'evt-notified-1700000000333'
        const atTs = 1_700_000_000_333
        const session = store.sessions.getOrCreateSession(
            'cursor-model-error-notified-survives',
            {
                path: '/tmp/project',
                host: 'example',
                flavor: 'cursor',
                cursorSessionId: 'notify-uuid',
                lastModelError: {
                    eventId,
                    kind: 'rate_limited',
                    transient: true,
                    rawSnippet: 'Error: T: [resource_exhausted]',
                    atTs,
                    priorAssistantClaimsDone: false,
                    notifiedAt: 1_700_000_000_444
                }
            },
            null,
            'default'
        )

        store.sessions.updateSessionMetadata(
            session.id,
            {
                path: '/tmp/project',
                host: 'example',
                flavor: 'cursor',
                cursorSessionId: 'notify-uuid',
                lastModelError: {
                    eventId,
                    kind: 'rate_limited',
                    transient: true,
                    rawSnippet: 'Error: T: [resource_exhausted]',
                    atTs,
                    priorAssistantClaimsDone: false
                }
            },
            session.metadataVersion,
            'default'
        )

        const metadata = getMetadata(store, session.id) as {
            lastModelError?: { atTs?: number; notifiedAt?: number }
        } | null
        expect(metadata?.lastModelError?.atTs).toBe(atTs)
        expect(metadata?.lastModelError?.notifiedAt).toBe(1_700_000_000_444)
    })

    it('does not invent path or host when prior had none', () => {
        const store = makeStore()
        // create with minimal raw metadata (path is technically required by
        // the schema, but the store accepts any JSON; this exercises the
        // edge case where prior is missing identity fields)
        const session = store.sessions.getOrCreateSession(
            'no-prior-identity',
            { flavor: 'cursor' },
            null,
            'default'
        )

        store.sessions.updateSessionMetadata(
            session.id,
            { lifecycleState: 'archived' },
            session.metadataVersion,
            'default'
        )

        const metadata = getMetadata(store, session.id) as Record<string, unknown> | null
        expect(metadata?.lifecycleState).toBe('archived')
        expect('path' in (metadata ?? {})).toBe(false)
        expect('host' in (metadata ?? {})).toBe(false)
    })

    // P2 from cold review: flavor + machineId are routing fields. Without
    // flavor, hub/src/web/routes/sessions.ts and syncEngine fall through
    // to the `?? 'claude'` default and ignore the preserved Cursor/Codex
    // token. Without machineId, the CLI's resumable listing filters the
    // row out of the resume picker. Both must survive sparse archive.
    it('preserves flavor and machineId across sparse archive (resume routing)', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'cursor-routing-survives',
            {
                path: '/tmp/project',
                host: 'example',
                flavor: 'cursor',
                machineId: 'mach-xyz',
                cursorSessionId: 'cursor-thread-routed'
            },
            null,
            'default'
        )

        store.sessions.updateSessionMetadata(
            session.id,
            {
                lifecycleState: 'archived',
                archivedBy: 'cli',
                archiveReason: 'Session crashed'
            },
            session.metadataVersion,
            'default'
        )

        const metadata = getMetadata(store, session.id) as Record<string, unknown> | null
        expect(metadata?.flavor).toBe('cursor')
        expect(metadata?.machineId).toBe('mach-xyz')
        expect(metadata?.cursorSessionId).toBe('cursor-thread-routed')
    })

    it('does not invent flavor or machineId when prior had none', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'no-prior-routing',
            { path: '/tmp/project', host: 'example' },
            null,
            'default'
        )

        store.sessions.updateSessionMetadata(
            session.id,
            { lifecycleState: 'archived' },
            session.metadataVersion,
            'default'
        )

        const metadata = getMetadata(store, session.id) as Record<string, unknown> | null
        expect(metadata?.lifecycleState).toBe('archived')
        expect('flavor' in (metadata ?? {})).toBe(false)
        expect('machineId' in (metadata ?? {})).toBe(false)
    })

    it('lets the next write override flavor and machineId when explicitly set', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'override-routing',
            {
                path: '/tmp/project',
                host: 'example',
                flavor: 'cursor',
                machineId: 'mach-old'
            },
            null,
            'default'
        )

        store.sessions.updateSessionMetadata(
            session.id,
            {
                path: '/tmp/project',
                host: 'example',
                flavor: 'codex',
                machineId: 'mach-new'
            },
            session.metadataVersion,
            'default'
        )

        const metadata = getMetadata(store, session.id) as Record<string, unknown> | null
        expect(metadata?.flavor).toBe('codex')
        expect(metadata?.machineId).toBe('mach-new')
    })

    // P2 from cold review: cursorSessionProtocol must NOT carry over
    // when the next write explicitly sets a different cursorSessionId.
    // The protocol is tied to the id, and a different id may use a
    // different protocol (e.g. legacy stream-json id under an old
    // ACP marker would be misrouted).
    it('drops cursorSessionProtocol when a new cursorSessionId is written', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'cursor-protocol-pair-drop',
            {
                path: '/tmp/project',
                host: 'example',
                cursorSessionId: 'old-id',
                cursorSessionProtocol: 'acp'
            },
            null,
            'default'
        )

        store.sessions.updateSessionMetadata(
            session.id,
            {
                path: '/tmp/project',
                host: 'example',
                cursorSessionId: 'new-id'
            },
            session.metadataVersion,
            'default'
        )

        const metadata = getMetadata(store, session.id) as Record<string, unknown> | null
        expect(metadata?.cursorSessionId).toBe('new-id')
        expect(metadata?.cursorSessionProtocol).toBeUndefined()
    })

    it('preserves cursorSessionProtocol when neither id nor protocol is in the next write', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'cursor-protocol-pair-preserve',
            {
                path: '/tmp/project',
                host: 'example',
                cursorSessionId: 'stable-id',
                cursorSessionProtocol: 'acp'
            },
            null,
            'default'
        )

        store.sessions.updateSessionMetadata(
            session.id,
            {
                path: '/tmp/project',
                host: 'example',
                lifecycleState: 'archived',
                archiveReason: 'Session crashed'
            },
            session.metadataVersion,
            'default'
        )

        const metadata = getMetadata(store, session.id) as Record<string, unknown> | null
        expect(metadata?.cursorSessionId).toBe('stable-id')
        expect(metadata?.cursorSessionProtocol).toBe('acp')
    })

    it('respects an explicit cursorSessionProtocol on the next write even when the id is unchanged', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'cursor-protocol-pair-explicit',
            {
                path: '/tmp/project',
                host: 'example',
                cursorSessionId: 'stable-id'
            },
            null,
            'default'
        )

        store.sessions.updateSessionMetadata(
            session.id,
            {
                path: '/tmp/project',
                host: 'example',
                cursorSessionProtocol: 'stream-json'
            },
            session.metadataVersion,
            'default'
        )

        const metadata = getMetadata(store, session.id) as Record<string, unknown> | null
        expect(metadata?.cursorSessionId).toBe('stable-id')
        expect(metadata?.cursorSessionProtocol).toBe('stream-json')
    })

    // P2 from cold review: the broadcast on a successful update must
    // ship the merged value so other CLIs in the session room update
    // their local cache to the persisted state. This is enforced in the
    // socket handler (see hub/src/socket/handlers/cli/sessionHandlers.ts);
    // the store-level guarantee here is that result.value reflects the
    // merged state and not the pre-merge input.
    it('returns the merged value in the success ack, not the pre-merge input', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'cursor-ack-merged',
            {
                path: '/tmp/project',
                host: 'example',
                cursorSessionId: 'should-survive-ack'
            },
            null,
            'default'
        )

        const result = store.sessions.updateSessionMetadata(
            session.id,
            {
                lifecycleState: 'archived',
                archivedBy: 'cli',
                archiveReason: 'Session crashed'
            },
            session.metadataVersion,
            'default'
        )

        expect(result.result).toBe('success')
        if (result.result === 'success') {
            const value = result.value as Record<string, unknown> | null
            expect(value?.path).toBe('/tmp/project')
            expect(value?.host).toBe('example')
            expect(value?.cursorSessionId).toBe('should-survive-ack')
            expect(value?.lifecycleState).toBe('archived')
        }
    })

    // Upstream cold-review (Major): preserve-on-omit must not block
    // intentional clears. `cli/src/codex/session.ts resetCodexThread()`
    // is the existing site that needs to drop `codexSessionId` (called
    // from /clear in codexRemoteLauncher.ts). The explicit-clear
    // sentinel: `null` in `next` means "drop this field entirely from
    // the merged blob" (key removed, not stored as null) — distinct
    // from omitted (`undefined`) which carries forward.
    it('drops a carry-forward field when next sets it to null (explicit clear)', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'codex-explicit-clear',
            {
                path: '/tmp/project',
                host: 'example',
                flavor: 'codex',
                codexSessionId: 'old-thread'
            },
            null,
            'default'
        )

        const result = store.sessions.updateSessionMetadata(
            session.id,
            {
                path: '/tmp/project',
                host: 'example',
                flavor: 'codex',
                codexSessionId: null
            },
            session.metadataVersion,
            'default'
        )

        expect(result.result).toBe('success')
        const metadata = getMetadata(store, session.id) as Record<string, unknown> | null
        expect(metadata).not.toBeNull()
        expect('codexSessionId' in (metadata ?? {})).toBe(false)
        expect(metadata?.flavor).toBe('codex')
    })

    it('treats null as clear for any carry-forward field, independently of others', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'multi-token-explicit-clear',
            {
                path: '/tmp/project',
                host: 'example',
                flavor: 'cursor',
                cursorSessionId: 'cursor-keep',
                codexSessionId: 'codex-clear-me'
            },
            null,
            'default'
        )

        store.sessions.updateSessionMetadata(
            session.id,
            {
                path: '/tmp/project',
                host: 'example',
                codexSessionId: null
            },
            session.metadataVersion,
            'default'
        )

        const metadata = getMetadata(store, session.id) as Record<string, unknown> | null
        expect('codexSessionId' in (metadata ?? {})).toBe(false)
        expect(metadata?.cursorSessionId).toBe('cursor-keep')
        expect(metadata?.flavor).toBe('cursor')
    })

    it('null on a never-set field is a no-op (does not introduce the key)', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'null-on-absent',
            { path: '/tmp/project', host: 'example' },
            null,
            'default'
        )

        store.sessions.updateSessionMetadata(
            session.id,
            {
                path: '/tmp/project',
                host: 'example',
                codexSessionId: null
            },
            session.metadataVersion,
            'default'
        )

        const metadata = getMetadata(store, session.id) as Record<string, unknown> | null
        expect('codexSessionId' in (metadata ?? {})).toBe(false)
    })

    it('explicit clear leaves the merged value in the success ack', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'explicit-clear-ack',
            {
                path: '/tmp/project',
                host: 'example',
                codexSessionId: 'thread-x'
            },
            null,
            'default'
        )

        const result = store.sessions.updateSessionMetadata(
            session.id,
            {
                path: '/tmp/project',
                host: 'example',
                codexSessionId: null
            },
            session.metadataVersion,
            'default'
        )

        expect(result.result).toBe('success')
        if (result.result === 'success') {
            const value = result.value as Record<string, unknown> | null
            expect('codexSessionId' in (value ?? {})).toBe(false)
            expect(value?.path).toBe('/tmp/project')
        }
    })
})

describe('replaceSessionTodos: watermark ratchet (PR #897 rewind race)', () => {
    it('advances todosUpdatedAt past the prior write even when rebuilding older content', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'rewind-todos-watermark',
            { path: '/tmp/project' },
            null,
            'default'
        )

        const priorAt = 1_700_000_000_000
        const lateTodos = [{ content: 'late', status: 'pending', activeForm: 'doing late' }]
        const earlyTodos = [{ content: 'early', status: 'pending', activeForm: 'doing early' }]

        expect(store.sessions.setSessionTodos(session.id, lateTodos, priorAt, 'default')).toBe(true)
        expect(store.sessions.getSession(session.id)?.todosUpdatedAt).toBe(priorAt)

        // Rewind would otherwise stamp the remaining TodoWrite's older createdAt.
        expect(store.sessions.replaceSessionTodos(session.id, earlyTodos, 'default')).toBe(true)

        const after = store.sessions.getSession(session.id)
        expect(after?.todosUpdatedAt).toBe(priorAt + 1)
        expect(after?.todos).toEqual(earlyTodos)

        // A lagged pre-rewind structured patch using priorAt must lose the
        // store-side monotonic write too (defense in depth vs SSE gate).
        expect(store.sessions.setSessionTodos(session.id, lateTodos, priorAt, 'default')).toBe(false)
        expect(store.sessions.getSession(session.id)?.todos).toEqual(earlyTodos)

        store.close()
    })

    it('stamps Date.now() when replacing into a null watermark', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'rewind-todos-null-watermark',
            { path: '/tmp/project' },
            null,
            'default'
        )

        const before = Date.now()
        expect(store.sessions.replaceSessionTodos(
            session.id,
            [{ content: 'only', status: 'pending', activeForm: 'doing' }],
            'default'
        )).toBe(true)
        const after = store.sessions.getSession(session.id)
        expect(after?.todosUpdatedAt).toBeGreaterThanOrEqual(before)
        expect(after?.todosUpdatedAt).toBeLessThanOrEqual(Date.now())

        store.close()
    })

    it('clears todos while still ratcheting the watermark', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'rewind-todos-clear',
            { path: '/tmp/project' },
            null,
            'default'
        )

        expect(store.sessions.setSessionTodos(
            session.id,
            [{ content: 'gone', status: 'pending', activeForm: 'going' }],
            50,
            'default'
        )).toBe(true)

        expect(store.sessions.replaceSessionTodos(session.id, null, 'default')).toBe(true)
        const after = store.sessions.getSession(session.id)
        expect(after?.todos).toBeNull()
        expect(after?.todosUpdatedAt).toBe(51)

        store.close()
    })
})

describe('updateSessionAgentState: transcript-verified input compaction', () => {
    const asyncQuestion = {
        questions: [{ id: 'q1', question: 'Which database?', options: [{ label: 'Postgres' }, { label: 'SQLite' }] }],
        isBlocking: false
    }

    const expectCompaction = (
        entries: Record<string, unknown>,
        expected: Record<string, unknown>,
        callRows: unknown[] = [],
        flavor: string | null = null
    ): void => {
        const store = makeStore()
        const metadata: Record<string, unknown> = { path: '/tmp/p', host: 'h' }
        if (flavor !== null) metadata.flavor = flavor
        const session = store.sessions.getOrCreateSession(`compaction-${flavor ?? 'none'}`, metadata, null, 'default')
        for (const row of callRows) store.messages.addMessage(session.id, row)
        const result = store.sessions.updateSessionAgentState(session.id, {
            requests: {},
            completedRequests: entries
        }, session.agentStateVersion, 'default')
        expect(result.result).toBe('success')
        expect(store.sessions.getSession(session.id)?.agentState).toEqual({
            requests: {},
            completedRequests: expected
        })
        store.close()
    }

    it('keeps a Codex async request_user_input entry the page cannot reach and clears Bash when its call carries it', () => {
        // An async question stays open across turns, so its call message can
        // sit beyond every page and lookback; this copy is then the only
        // input the clients get.
        const kept = { tool: 'request_user_input', arguments: asyncQuestion, createdAt: 1, completedAt: 2, status: 'approved' }
        const bashInput = { command: 'npm test' }
        expectCompaction({
            'call-async': kept,
            'call-bash': { tool: 'Bash', arguments: bashInput, createdAt: 1, completedAt: 2, status: 'approved' }
        }, {
            'call-async': kept,
            'call-bash': { tool: 'Bash', arguments: null, createdAt: 1, completedAt: 2, status: 'approved' }
        }, [claudeToolUse('call-bash', 'Bash', bashInput), claudeToolUse('call-async', 'request_user_input', asyncQuestion)], 'claude')
    })

    it('clears Claude answered entries whose tool_use calls carry the same input', () => {
        const question = { questions: [{ id: 'q1', question: 'Pick one', options: [{ label: 'A' }] }] }
        const editInput = { file_path: '/a.ts', old_string: 'a', new_string: 'b' }
        const writeInput = { file_path: '/b.ts', content: 'x' }
        const planInput = { plan: '## Steps\n1. Ship it' }
        const bashInput = { command: 'npm test' }
        expectCompaction({
            'call-asked': { tool: 'AskUserQuestion', arguments: question, createdAt: 1, completedAt: 2, status: 'approved' },
            'call-bash': { tool: 'Bash', arguments: bashInput, createdAt: 1, completedAt: 2, status: 'approved' },
            'call-edit': { tool: 'Edit', arguments: editInput, createdAt: 1, completedAt: 2, status: 'approved' },
            'call-write': { tool: 'Write', arguments: writeInput, createdAt: 1, completedAt: 2, status: 'approved' },
            'call-plan': { tool: 'ExitPlanMode', arguments: planInput, createdAt: 1, completedAt: 2, status: 'approved' }
        }, {
            'call-asked': { tool: 'AskUserQuestion', arguments: null, createdAt: 1, completedAt: 2, status: 'approved' },
            'call-bash': { tool: 'Bash', arguments: null, createdAt: 1, completedAt: 2, status: 'approved' },
            'call-edit': { tool: 'Edit', arguments: null, createdAt: 1, completedAt: 2, status: 'approved' },
            'call-write': { tool: 'Write', arguments: null, createdAt: 1, completedAt: 2, status: 'approved' },
            'call-plan': { tool: 'ExitPlanMode', arguments: null, createdAt: 1, completedAt: 2, status: 'approved' }
        }, [
            claudeToolUse('call-asked', 'AskUserQuestion', question),
            claudeToolUse('call-bash', 'Bash', bashInput),
            claudeToolUse('call-edit', 'Edit', editInput),
            claudeToolUse('call-write', 'Write', writeInput),
            claudeToolUse('call-plan', 'ExitPlanMode', planInput)
        ], 'claude')
    })

    it('keeps an agy session form-only AskUserQuestion with no matching call', () => {
        // agy asks through its extension form; a form without a toolCallId
        // never produces a transcript row, so the state copy is the only
        // place the questions live.
        const question = { questions: [{ id: 'q1', question: 'Pick one', options: [{ label: 'A' }] }] }
        expectCompaction({
            'call-form': { tool: 'AskUserQuestion', arguments: question, createdAt: 1, completedAt: 2, status: 'approved' }
        }, {
            'call-form': { tool: 'AskUserQuestion', arguments: question, createdAt: 1, completedAt: 2, status: 'approved' }
        }, [], 'agy')
    })

    it('decides by the transcript, not by the flavor', () => {
        const question = { questions: [{ id: 'q1', question: 'Pick one', options: [{ label: 'A' }] }] }
        const bashInput = { command: 'npm test' }
        const entries = {
            'call-bash': { tool: 'Bash', arguments: bashInput, createdAt: 1, completedAt: 2, status: 'approved' },
            'call-asked': { tool: 'AskUserQuestion', arguments: question, createdAt: 1, completedAt: 2, status: 'approved' }
        }
        const verified = {
            'call-bash': { tool: 'Bash', arguments: null, createdAt: 1, completedAt: 2, status: 'approved' },
            'call-asked': { tool: 'AskUserQuestion', arguments: question, createdAt: 1, completedAt: 2, status: 'approved' }
        }
        const calls = [claudeToolUse('call-bash', 'Bash', bashInput)]
        expectCompaction(entries, verified, calls, null)
        expectCompaction(entries, verified, calls, 'mystery')
        expectCompaction(entries, verified, calls, 'claude')
        // No call row for the Bash answer: uncertain, so keep it even in a
        // flavor whose writer usually duplicates the input.
        expectCompaction(entries, entries, [], 'claude')
    })

    it('keeps a completed Cursor plan whose transcript call carries no input', () => {
        const plan = { plan: '## Steps\n1. Inspect\n2. Implement', overview: 'Refactor the module' }
        const answered = { tool: 'CursorCreatePlan', toolCallId: 'plan-call', arguments: plan, createdAt: 1, completedAt: 2, status: 'approved' }
        const result = {
            role: 'agent',
            content: { type: AGENT_MESSAGE_PAYLOAD_TYPE, data: { type: 'tool-call-result', callId: 'plan-call', output: 'ok' } }
        }
        expectCompaction({ 'plan-req': answered }, { 'plan-req': answered }, [
            acpToolCall('plan-call', 'create_plan', null), result
        ], 'cursor')
    })

    it('keeps an entry whose call carries a different input', () => {
        const question = { questions: [{ id: 'q1', question: 'Pick one', options: [{ label: 'A' }] }] }
        const answered = { tool: 'AskUserQuestion', arguments: question, createdAt: 1, completedAt: 2, status: 'approved' }
        const edited = { questions: [{ id: 'q1', question: 'Pick another', options: [{ label: 'A' }] }] }
        expectCompaction({ 'call-asked': answered }, { 'call-asked': answered }, [
            claudeToolUse('call-asked', 'AskUserQuestion', edited)
        ], 'claude')
    })

    it('keeps an async question whose name arrives under the functions. wrapper', () => {
        expectCompaction({
            'call-async': { tool: 'functions.request_user_input', arguments: asyncQuestion, createdAt: 1, completedAt: 2, status: 'approved' }
        }, {
            'call-async': { tool: 'functions.request_user_input', arguments: asyncQuestion, createdAt: 1, completedAt: 2, status: 'approved' }
        }, [claudeToolUse('call-async', 'request_user_input', asyncQuestion)], 'claude')
    })

    it('clears a call whose input matches exactly, including Codex and mcp__ tools', () => {
        const execInput = { message: 'approve', command: ['npm', 'test'], cwd: '/repo' }
        const execAnswered = { tool: 'CodexBash', arguments: execInput, createdAt: 1, completedAt: 2, status: 'approved' }
        expectCompaction({ 'call-exec': execAnswered }, {
            'call-exec': { ...execAnswered, arguments: null }
        }, [acpToolCall('call-exec', 'CodexBash', execInput)], 'codex')

        // A rendered Codex call omits the approval-only fields. The inputs
        // are not equal, so the copied input stays.
        const rendered = { command: ['npm', 'test'], cwd: '/repo' }
        expectCompaction({ 'call-exec': execAnswered }, { 'call-exec': execAnswered }, [
            acpToolCall('call-exec', 'CodexBash', rendered)
        ], 'codex')

        const titleInput = { title: 'x' }
        const mcpAnswered = { tool: 'mcp__hapi__change_title', arguments: titleInput, createdAt: 1, completedAt: 2, status: 'approved' }
        expectCompaction({ 'call-mcp': mcpAnswered }, {
            'call-mcp': { ...mcpAnswered, arguments: null }
        }, [claudeToolUse('call-mcp', 'mcp__hapi__change_title', titleInput)], 'claude')
        expectCompaction({ 'call-mcp': mcpAnswered }, { 'call-mcp': mcpAnswered }, [], 'agy')
    })
})

describe('updateSessionAgentState: answered inputs the stored row already has', () => {
    const question = { questions: [{ id: 'q1', question: 'Pick one', options: [{ label: 'A' }] }] }
    const answered = { tool: 'AskUserQuestion', arguments: question, createdAt: 1, completedAt: 2, status: 'approved' }

    it('keeps an answered input the row already stored when the session flavor changes', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'flavor-rewrite-keeps-input',
            { path: '/tmp/p', host: 'h', flavor: 'agy' },
            null,
            'default'
        )
        // agy keeps the copied input of an answered ACP question: its
        // transcript row can carry no input at all.
        store.sessions.updateSessionAgentState(session.id, {
            requests: {},
            completedRequests: { 'call-form': answered }
        }, session.agentStateVersion, 'default')

        // The session is reopened with another flavor, which rewrites the
        // stored metadata.
        const metadataUpdate = store.sessions.updateSessionMetadata(
            session.id,
            { flavor: 'claude' },
            session.metadataVersion,
            'default'
        )
        expect(metadataUpdate.result).toBe('success')

        const version = store.sessions.getSession(session.id)?.agentStateVersion ?? 0
        const result = store.sessions.updateSessionAgentState(session.id, {
            requests: {},
            completedRequests: { 'call-form': answered }
        }, version, 'default')

        expect(result.result).toBe('success')
        expect(store.sessions.getSession(session.id)?.agentState).toEqual({
            requests: {},
            completedRequests: { 'call-form': answered }
        })
        store.close()
    })

    it('compacts an entry new to the completed requests in the same write', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'flavor-rewrite-compacts-new',
            { path: '/tmp/p', host: 'h', flavor: 'agy' },
            null,
            'default'
        )
        store.sessions.updateSessionAgentState(session.id, {
            requests: {},
            completedRequests: { 'call-form': answered }
        }, session.agentStateVersion, 'default')
        store.sessions.updateSessionMetadata(
            session.id,
            { flavor: 'claude' },
            session.metadataVersion,
            'default'
        )
        const bashInput = { command: 'npm test' }
        store.messages.addMessage(session.id, claudeToolUse('call-bash', 'Bash', bashInput))

        const version = store.sessions.getSession(session.id)?.agentStateVersion ?? 0
        const result = store.sessions.updateSessionAgentState(session.id, {
            requests: {},
            completedRequests: {
                'call-form': answered,
                'call-bash': { tool: 'Bash', arguments: bashInput, createdAt: 1, completedAt: 2, status: 'approved' }
            }
        }, version, 'default')

        expect(result.result).toBe('success')
        expect(store.sessions.getSession(session.id)?.agentState).toEqual({
            requests: {},
            completedRequests: {
                'call-form': answered,
                'call-bash': { tool: 'Bash', arguments: null, createdAt: 1, completedAt: 2, status: 'approved' }
            }
        })
        store.close()
    })

    it('keeps an already compacted entry compacted when the CLI resends it with arguments', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'resent-compacted-entry',
            { path: '/tmp/p', host: 'h', flavor: 'claude' },
            null,
            'default'
        )
        const bashInput = { command: 'npm test' }
        store.messages.addMessage(session.id, claudeToolUse('call-bash', 'Bash', bashInput))
        store.sessions.updateSessionAgentState(session.id, {
            requests: {},
            completedRequests: {
                'call-bash': { tool: 'Bash', arguments: bashInput, createdAt: 1, completedAt: 2, status: 'approved' }
            }
        }, session.agentStateVersion, 'default')

        const version = store.sessions.getSession(session.id)?.agentStateVersion ?? 0
        const result = store.sessions.updateSessionAgentState(session.id, {
            requests: {},
            completedRequests: {
                'call-bash': { tool: 'Bash', arguments: bashInput, createdAt: 1, completedAt: 2, status: 'approved' }
            }
        }, version, 'default')

        expect(result.result).toBe('success')
        expect(store.sessions.getSession(session.id)?.agentState).toEqual({
            requests: {},
            completedRequests: {
                'call-bash': { tool: 'Bash', arguments: null, createdAt: 1, completedAt: 2, status: 'approved' }
            }
        })
        store.close()
    })

    it('adopts an update to an existing entry from the incoming state, keeping only the stored arguments', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'existing-entry-update',
            { path: '/tmp/p', host: 'h', flavor: 'codex' },
            null,
            'default'
        )
        // A dismissed optional Codex question is stored canceled.
        store.sessions.updateSessionAgentState(session.id, {
            requests: {},
            completedRequests: { 'call-q': { tool: 'request_user_input', arguments: question, createdAt: 1, completedAt: 2, status: 'canceled', decision: 'abort' } }
        }, session.agentStateVersion, 'default')

        // The CLI later resolves the same question with answers, resending
        // its arguments: the update must reach the row, and the stored
        // arguments (whatever they are) stay.
        const version = store.sessions.getSession(session.id)?.agentStateVersion ?? 0
        const result = store.sessions.updateSessionAgentState(session.id, {
            requests: {},
            completedRequests: {
                'call-q': { tool: 'request_user_input', arguments: { ...question, isBlocking: true }, createdAt: 1, completedAt: 3, status: 'resolved', answers: { q1: { answers: ['A'] } } }
            }
        }, version, 'default')

        expect(result.result).toBe('success')
        expect(store.sessions.getSession(session.id)?.agentState).toEqual({
            requests: {},
            completedRequests: {
                'call-q': { tool: 'request_user_input', arguments: question, createdAt: 1, completedAt: 3, status: 'resolved', answers: { q1: { answers: ['A'] } } }
            }
        })
        store.close()
    })

    it('keeps compacted stored arguments when an existing entry is updated', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'existing-entry-keeps-compacted',
            { path: '/tmp/p', host: 'h', flavor: 'claude' },
            null,
            'default'
        )
        const bashInput = { command: 'npm test' }
        store.messages.addMessage(session.id, claudeToolUse('call-bash', 'Bash', bashInput))
        store.sessions.updateSessionAgentState(session.id, {
            requests: {},
            completedRequests: { 'call-bash': { tool: 'Bash', arguments: bashInput, createdAt: 1, completedAt: 2, status: 'canceled', decision: 'abort' } }
        }, session.agentStateVersion, 'default')

        const version = store.sessions.getSession(session.id)?.agentStateVersion ?? 0
        const result = store.sessions.updateSessionAgentState(session.id, {
            requests: {},
            completedRequests: {
                'call-bash': { tool: 'Bash', arguments: bashInput, createdAt: 1, completedAt: 3, status: 'approved', decision: 'approved_for_session' }
            }
        }, version, 'default')

        expect(result.result).toBe('success')
        expect(store.sessions.getSession(session.id)?.agentState).toEqual({
            requests: {},
            completedRequests: {
                'call-bash': { tool: 'Bash', arguments: null, createdAt: 1, completedAt: 3, status: 'approved', decision: 'approved_for_session' }
            }
        })
        store.close()
    })

    it('lets a valid update replace a malformed stored entry', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'malformed-stored-entry',
            { path: '/tmp/p', host: 'h', flavor: 'claude' },
            null,
            'default'
        )
        store.messages.addMessage(session.id, claudeToolUse('req', 'AskUserQuestion', question))
        const db = (store as unknown as { db: Database }).db
        db.prepare('UPDATE sessions SET agent_state = ? WHERE id = ?').run(
            JSON.stringify({ requests: {}, completedRequests: { req: null } }),
            session.id
        )
        const valid = {
            tool: 'AskUserQuestion', arguments: question,
            createdAt: 1, completedAt: 2, status: 'approved'
        }

        const result = store.sessions.updateSessionAgentState(session.id, {
            requests: {},
            completedRequests: { req: valid }
        }, session.agentStateVersion, 'default')

        const expected = {
            requests: {},
            completedRequests: { req: { ...valid, arguments: null } }
        }
        expect(result).toMatchObject({ result: 'success', value: expected })
        const stored = store.sessions.getSession(session.id)?.agentState
        expect(stored).toEqual(expected)
        expect(AgentStateSchema.safeParse(stored).success).toBe(true)
        store.close()
    })

    it('keeps the stored entry whole when the incoming entry for an existing key is incomplete', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'incomplete-incoming-entry',
            { path: '/tmp/p', host: 'h', flavor: 'codex' },
            null,
            'default'
        )
        const storedEntry = { tool: 'request_user_input', arguments: question, createdAt: 1, completedAt: 2, status: 'canceled', decision: 'abort' }
        store.sessions.updateSessionAgentState(session.id, {
            requests: {},
            completedRequests: { 'call-q': storedEntry }
        }, session.agentStateVersion, 'default')

        // A lagging or malformed write carries an incomplete entry for the
        // same key: the stored entry must survive whole, and the served
        // state must still parse under the shared schema.
        const version = store.sessions.getSession(session.id)?.agentStateVersion ?? 0
        const result = store.sessions.updateSessionAgentState(session.id, {
            requests: {},
            completedRequests: { 'call-q': { arguments: null } }
        }, version, 'default')

        expect(result.result).toBe('success')
        const stored = store.sessions.getSession(session.id)?.agentState
        expect(stored).toEqual({ requests: {}, completedRequests: { 'call-q': storedEntry } })
        expect(AgentStateSchema.safeParse(stored).success).toBe(true)
        store.close()
    })
})

describe('session creation and adopt: answered inputs supplied as initial agent state', () => {
    const bashEntry = { tool: 'Bash', arguments: { command: 'npm test' }, createdAt: 1, completedAt: 2, status: 'approved' }
    const initialState = { requests: {}, completedRequests: { 'call-bash': bashEntry } }

    it('keeps an answered entry supplied at session creation until the transcript proves it duplicated', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'created-keeps-unverified-state',
            { path: '/tmp/p', host: 'h', flavor: 'claude' },
            initialState,
            'default'
        )
        expect(store.sessions.getSession(session.id)?.agentState).toEqual(initialState)
        store.close()
    })

    it('keeps an answered entry supplied at adopt until the transcript proves it duplicated', () => {
        const store = makeStore()
        const allocatedId = randomUUID()
        store.sessions.getOrCreateSession(
            `machine-spawn:${allocatedId}`,
            { path: '/tmp/project', host: 'localhost', machineId: 'machine-1', startedBy: 'runner', startedFromRunner: true },
            null,
            'default',
            undefined,
            undefined,
            undefined,
            allocatedId
        )
        const adopted = store.sessions.adoptPreallocatedSession(
            allocatedId,
            randomUUID(),
            { path: '/tmp/project', host: 'localhost', flavor: 'claude', machineId: 'machine-1' },
            initialState,
            'default'
        )
        expect(adopted.agentState).toEqual(initialState)
        store.close()
    })

    it('keeps every answered entry supplied at creation when the flavor is missing or unknown', () => {
        const store = makeStore()
        const unknown = store.sessions.getOrCreateSession(
            'created-keeps-unknown-flavor',
            { path: '/tmp/p', host: 'h', flavor: 'mystery' },
            initialState,
            'default'
        )
        expect(store.sessions.getSession(unknown.id)?.agentState).toEqual(initialState)
        const missing = store.sessions.getOrCreateSession(
            'created-keeps-missing-flavor',
            { path: '/tmp/p', host: 'h' },
            initialState,
            'default'
        )
        expect(store.sessions.getSession(missing.id)?.agentState).toEqual(initialState)
        store.close()
    })
})

describe('updateSessionAgentState: updated_at (#1855)', () => {
    it('only advances updated_at when a new permission request arrives', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession('agent-state-recency', { path: '/tmp/p', host: 'h' }, null, 'default')
        const resetUpdatedAt = () => (store as unknown as { db: Database }).db
            .prepare('UPDATE sessions SET updated_at = 1000 WHERE id = ?').run(session.id)
        resetUpdatedAt()
        const update = (state: unknown, version: number) =>
            store.sessions.updateSessionAgentState(session.id, state, version, 'default')

        expect(update({ codexUsage: { primary: 1 }, requests: {} }, 1).result).toBe('success')
        expect(store.sessions.getSession(session.id)?.updatedAt).toBe(1000)

        expect(update({ requests: { r1: { tool: 'Bash', arguments: {} } } }, 2).result).toBe('success')
        const touched = store.sessions.getSession(session.id)?.updatedAt ?? 0
        expect(touched).toBeGreaterThan(1000)

        resetUpdatedAt()
        expect(update({ requests: {}, completedRequests: { r1: { tool: 'Bash', arguments: {}, status: 'approved' } } }, 3).result).toBe('success')
        expect(store.sessions.getSession(session.id)?.updatedAt).toBe(1000)
        expect(update({}, 3).result).toBe('version-mismatch')
    })
})

describe('setSessionLastNotify / clearSessionLastNotify (#1717)', () => {
    function seed(store: Store) {
        return store.sessions.getOrCreateSession(
            `notify-${randomUUID()}`,
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
    }

    it('persists the footer and reads it back', () => {
        const store = makeStore()
        const session = seed(store)

        expect(store.sessions.setSessionLastNotify(
            session.id,
            { status: 'blocked', at: 2000, note: 'needs creds' },
            'default'
        )).toBe(true)

        const row = store.sessions.getSession(session.id)
        expect(row?.lastNotifyStatus).toBe('blocked')
        expect(row?.lastNotifyAt).toBe(2000)
        expect(row?.lastNotifyNote).toBe('needs creds')
    })

    it('does not let a replayed older message resurrect a superseded status', () => {
        const store = makeStore()
        const session = seed(store)
        store.sessions.setSessionLastNotify(session.id, { status: 'done', at: 3000, note: null }, 'default')

        expect(store.sessions.setSessionLastNotify(
            session.id,
            { status: 'blocked', at: 1000, note: 'stale' },
            'default'
        )).toBe(false)
        expect(store.sessions.getSession(session.id)?.lastNotifyStatus).toBe('done')
    })

    it('leaves updated_at alone so stamping never re-sorts the session list', () => {
        const store = makeStore()
        const session = seed(store)
        const before = store.sessions.getSession(session.id)?.updatedAt

        store.sessions.setSessionLastNotify(
            session.id,
            { status: 'blocked', at: Date.now() + 60_000, note: null },
            'default'
        )

        expect(store.sessions.getSession(session.id)?.updatedAt).toBe(before!)
    })

    it('clears on a new turn, and still advances the boundary with nothing stored', () => {
        const store = makeStore()
        const session = seed(store)

        // Previously a no-op. It must not be: a turn can start BEFORE the
        // previous footer reaches the hub, and if that start writes nothing
        // the delayed footer slips past the boundary later and revives an
        // answered blocker. The write moves the watermark even with no footer.
        expect(store.sessions.clearSessionLastNotify(session.id, 'default', 1000)).toBe(true)
        expect(store.sessions.getSession(session.id)?.lastNotifyClearedAt).toBe(1000)

        // Genuinely idempotent once the boundary is already at or past it.
        expect(store.sessions.clearSessionLastNotify(session.id, 'default', 500)).toBe(false)

        store.sessions.setSessionLastNotify(session.id, { status: 'blocked', at: 2000, note: 'x' }, 'default')
        expect(store.sessions.clearSessionLastNotify(session.id, 'default', 3000)).toBe(true)

        const row = store.sessions.getSession(session.id)
        expect(row?.lastNotifyStatus).toBeNull()
        expect(row?.lastNotifyAt).toBeNull()
        expect(row?.lastNotifyNote).toBeNull()
        expect(row?.lastNotifyClearedAt).toBe(3000)
    })

    it('rejects a footer stamped before the clear boundary', () => {
        const store = makeStore()
        const session = seed(store)

        store.sessions.clearSessionLastNotify(session.id, 'default', 5000)
        // Delayed Claude replay carrying its original pre-reply timestamp.
        store.sessions.setSessionLastNotify(session.id, { status: 'blocked', at: 4000, note: 'stale' }, 'default')
        expect(store.sessions.getSession(session.id)?.lastNotifyStatus).toBeNull()

        store.sessions.setSessionLastNotify(session.id, { status: 'blocked', at: 6000, note: 'fresh' }, 'default')
        expect(store.sessions.getSession(session.id)?.lastNotifyStatus).toBe('blocked')
    })

    it('measures the delivery boundary against hub ARRIVAL, not the runner clock', () => {
        const store = makeStore()
        const session = seed(store)

        // A footer's own timestamp comes off the agent runner (the transcript
        // preserves it verbatim); the boundary is stamped when the hub delivers
        // the reply. Comparing those two is never sound in either direction.
        // The footer's hub ARRIVAL is, because it is the same clock.
        const HUB_NOW = 1_700_000_000_000
        store.sessions.clearSessionLastNotify(session.id, 'default', HUB_NOW)

        // Runner clock an hour FAST, so a superseded footer from before the
        // reply looks like the future. Its arrival is what decides, and it
        // arrived before the delivery.
        store.sessions.setSessionLastNotify(
            session.id,
            { status: 'blocked', at: HUB_NOW + 3_600_000, note: 'superseded', receivedAt: HUB_NOW - 5_000 },
            'default'
        )
        expect(store.sessions.getSession(session.id)?.lastNotifyStatus).toBeNull()

        // Runner clock an hour SLOW, so a genuinely new blocker reported after
        // the reply looks older than the boundary. It arrived after the
        // delivery, so the operator still learns the agent is stuck.
        store.sessions.setSessionLastNotify(
            session.id,
            { status: 'blocked', at: HUB_NOW - 3_600_000, note: 'live', receivedAt: HUB_NOW + 5_000 },
            'default'
        )
        const row = store.sessions.getSession(session.id)
        expect(row?.lastNotifyStatus).toBe('blocked')
        expect(row?.lastNotifyNote).toBe('live')
        expect(row?.lastNotifyReceivedAt).toBe(HUB_NOW + 5_000)
    })

    it('rejects delayed output from the turn the delivery already answered', () => {
        const store = makeStore()
        const session = seed(store)

        // The agent reported blocked, and the operator answered.
        store.sessions.setSessionLastNotify(
            session.id,
            { status: 'blocked', at: 5_000, note: 'needs a key', receivedAt: 100_000 },
            'default'
        )
        store.sessions.clearSessionLastNotify(session.id, 'default', 110_000)
        // The clear captures what it superseded, so a late arrival from that
        // same turn is still measurable once `last_notify_at` is null.
        expect(store.sessions.getSession(session.id)?.lastNotifyClearedAuthorAt).toBe(5_000)

        // A second footer from BEFORE the reply, reaching the hub for the first
        // time afterwards. Its arrival is genuinely later than the delivery, so
        // only its author time can reveal that the reply already answered it.
        expect(store.sessions.setSessionLastNotify(
            session.id,
            { status: 'blocked', at: 4_000, note: 'stale sibling', receivedAt: 120_000 },
            'default'
        )).toBe(false)
        expect(store.sessions.getSession(session.id)?.lastNotifyStatus).toBeNull()

        // A genuinely new report from after the answered turn still lands.
        expect(store.sessions.setSessionLastNotify(
            session.id,
            { status: 'blocked', at: 6_000, note: 'stuck again', receivedAt: 130_000 },
            'default'
        )).toBe(true)
        expect(store.sessions.getSession(session.id)?.lastNotifyNote).toBe('stuck again')
    })

    it('a rewind scopes both boundaries to the surviving transcript', () => {
        const store = makeStore()
        const session = seed(store)

        store.sessions.setSessionLastNotify(
            session.id,
            { status: 'blocked', at: 5_000, note: 'old', receivedAt: 100_000 },
            'default'
        )
        store.sessions.clearSessionLastNotify(session.id, 'default', 110_000)
        expect(store.sessions.getSession(session.id)?.lastNotifyClearedAuthorAt).toBe(5_000)

        // The rewind deletes the history both boundaries describe.
        expect(store.sessions.replaceNotifyAfterTruncate(
            session.id,
            'default',
            null,
            0
        )).toBe(true)
        const cleared = store.sessions.getSession(session.id)
        expect(cleared?.lastNotifyClearedAuthorAt).toBeNull()
        expect(cleared?.lastNotifyClearedAt).toBe(0)

        // Carried forward, the author boundary of 5000 would have suppressed
        // every footer the retained transcript is entitled to report — and the
        // clear's MAX meant nothing could ever lower it again.
        expect(store.sessions.setSessionLastNotify(
            session.id,
            { status: 'blocked', at: 4_500, note: 'stuck again', receivedAt: 200_000 },
            'default'
        )).toBe(true)
        expect(store.sessions.getSession(session.id)?.lastNotifyStatus).toBe('blocked')
    })

    it('is namespace scoped', () => {
        const store = makeStore()
        const session = seed(store)
        expect(store.sessions.setSessionLastNotify(
            session.id,
            { status: 'blocked', at: 2000, note: null },
            'other'
        )).toBe(false)
        expect(store.sessions.getSession(session.id)?.lastNotifyStatus).toBeNull()
    })
})

describe('setSessionBlockedAck (#1717 manual unblock)', () => {
    function seed(store: Store) {
        return store.sessions.getOrCreateSession(
            `ack-${randomUUID()}`,
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
    }

    it('persists the watermark and the rationale', () => {
        const store = makeStore()
        const session = seed(store)

        expect(store.sessions.setSessionBlockedAck(
            session.id,
            { at: 5000, reason: 'handled outside HAPI' },
            'default'
        )).toBe(true)

        const row = store.sessions.getSession(session.id)
        expect(row?.blockedAckAt).toBe(5000)
        expect(row?.blockedAckReason).toBe('handled outside HAPI')
    })

    it('does not let a replayed older ack un-dismiss a newer one', () => {
        const store = makeStore()
        const session = seed(store)
        store.sessions.setSessionBlockedAck(
            session.id, { at: 9000, reason: 'newer', keys: ['notify:9000'] }, 'default'
        )

        // The write is now accepted — with identities, an older acknowledgement
        // is legitimate (dismissing an older prompt after a newer one), and
        // rejecting it turned that into a 500. What must NOT move backwards is
        // the watermark and the reason that describes the newest dismissal.
        store.sessions.setSessionBlockedAck(
            session.id, { at: 1000, reason: 'older replay', keys: ['notify:9000'] }, 'default'
        )
        const row = store.sessions.getSession(session.id)
        expect(row?.blockedAckAt).toBe(9000)
        expect(row?.blockedAckReason).toBe('newer')
    })

    it('retains dismissals for several prompts, in any order', () => {
        const store = makeStore()
        const session = seed(store)

        store.sessions.setSessionBlockedAck(
            session.id, { at: 9000, reason: 'newer question', keys: ['request:q1'] }, 'default'
        )
        // Dismissing the OLDER permission afterwards used to be rejected by the
        // monotonic guard, which the route surfaced as a 500.
        store.sessions.setSessionBlockedAck(
            session.id,
            { at: 5000, reason: 'older permission', keys: ['request:q1', 'request:p1'] },
            'default'
        )

        expect(store.sessions.getSession(session.id)?.blockedAckKeys)
            .toEqual(['request:q1', 'request:p1'])
    })

    it('leaves updated_at alone — dismissing chrome is not conversation', () => {
        const store = makeStore()
        const session = seed(store)
        const before = store.sessions.getSession(session.id)?.updatedAt

        store.sessions.setSessionBlockedAck(
            session.id,
            { at: Date.now() + 60_000, reason: 'x' },
            'default'
        )

        expect(store.sessions.getSession(session.id)?.updatedAt).toBe(before!)
    })

    it('is namespace scoped', () => {
        const store = makeStore()
        const session = seed(store)
        expect(store.sessions.setSessionBlockedAck(
            session.id,
            { at: 5000, reason: 'x' },
            'other'
        )).toBe(false)
        expect(store.sessions.getSession(session.id)?.blockedAckAt).toBeNull()
    })
})

describe('clearSessionBlockedAck (#1717 cold-review round 36)', () => {
    function seed(store: Store) {
        return store.sessions.getOrCreateSession(
            `ack-clear-${randomUUID()}`,
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
    }

    it('nulls the timestamp, reason, and keys entirely — not just the keys', () => {
        // `serialiseAckKeys([]) === null`, same wire value as "never
        // dismissed," but `blocked_ack_at` only ever grows via MAX — a
        // caller that writes an empty key set through `setSessionBlockedAck`
        // leaves a stale timestamp behind that the web's watermark fallback
        // (for rows written before keys existed) would still read as an
        // acknowledgement of whatever shares that author time.
        const store = makeStore()
        const session = seed(store)
        store.sessions.setSessionBlockedAck(
            session.id, { at: 9000, reason: 'handled', keys: ['notify:9000'] }, 'default'
        )

        expect(store.sessions.clearSessionBlockedAck(session.id, 'default')).toBe(true)

        const row = store.sessions.getSession(session.id)
        expect(row?.blockedAckAt).toBeNull()
        expect(row?.blockedAckReason).toBeNull()
        expect(row?.blockedAckKeys).toBeNull()
    })

    it('is namespace-scoped like the sibling setter', () => {
        const store = makeStore()
        const session = seed(store)
        store.sessions.setSessionBlockedAck(
            session.id, { at: 9000, reason: 'handled', keys: ['notify:9000'] }, 'default'
        )

        expect(store.sessions.clearSessionBlockedAck(session.id, 'other')).toBe(false)
        expect(store.sessions.getSession(session.id)?.blockedAckAt).toBe(9000)
    })
})

describe('DSH metadata carry-forward', () => {
    it('keeps the resume token but drops the per-launch confirmation', () => {
        const prior = {
            path: '/tmp/project',
            host: 'localhost',
            flavor: 'dsh',
            machineId: 'm1',
            dshSessionId: 'd1',
            dshConfirmedNativeId: { machineId: 'm1', sessionId: 'd1' }
        }
        const next = {
            path: '/tmp/project',
            host: 'localhost',
            flavor: 'dsh',
            machineId: 'm1'
        }

        const merged = mergeSessionMetadata(prior, next) as Record<string, unknown>
        expect(merged.dshSessionId).toBe('d1')
        expect('dshConfirmedNativeId' in merged).toBe(false)
    })
})
