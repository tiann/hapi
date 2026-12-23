import { describe, expect, it, vi } from 'vitest'
import { Session } from './session'
import { resolveClaudeLocalResumeGuardId } from './utils/claudeResumeGuard'

function makeSession(opts: {
    sessionId: string | null
    claudeArgs?: string[]
}) {
    const metadata: Record<string, unknown> = {
        claudeSessionId: opts.sessionId ?? undefined
    }
    const updateMetadata = vi.fn((handler: (meta: Record<string, unknown>) => Record<string, unknown>) => {
        const next = handler({ ...metadata })
        for (const key of Object.keys(metadata)) {
            delete metadata[key]
        }
        Object.assign(metadata, next)
        return metadata
    })
    const sendSessionEvent = vi.fn()
    const session = new Session({
        api: {} as never,
        client: {
            updateMetadata,
            keepAlive() {},
            emitMessagesConsumed() {},
            sendSessionEvent,
            getMetadata: () => metadata
        } as never,
        path: '/tmp',
        logPath: '/tmp/test.log',
        sessionId: opts.sessionId,
        claudeArgs: opts.claudeArgs,
        mcpServers: {},
        messageQueue: { onBatchConsumed: null } as never,
        onModeChange: () => {},
        startedBy: 'runner',
        startingMode: 'remote',
        hookSettingsPath: '/tmp/hooks.json'
    })
    return { session, metadata, updateMetadata, sendSessionEvent }
}

describe('Session.onSessionFound resume mismatch (#1933)', () => {
    it('does not overwrite claudeSessionId when resume requested A and Claude reports B', () => {
        const requested = 'c66b46bc-7647-491a-9cd4-06ba640b9910'
        const minted = '3e0eb081-1111-4111-8111-111111111111'
        const { session, metadata, updateMetadata, sendSessionEvent } = makeSession({
            sessionId: requested
        })

        session.onSessionFound(minted)

        // Live process may be on B for transport; durable resume pointer stays A.
        expect(session.sessionId).toBe(minted)
        expect(metadata.claudeSessionId).toBe(requested)
        expect(updateMetadata).not.toHaveBeenCalled()
        expect(sendSessionEvent).toHaveBeenCalledWith(expect.objectContaining({
            type: 'message',
            message: expect.stringContaining('resume mismatch')
        }))
    })

    it('still adopts a forked child id when --fork-session was requested', () => {
        const parent = 'parent-session-id'
        const child = 'child-session-id'
        const { session, metadata, updateMetadata } = makeSession({
            sessionId: parent,
            claudeArgs: ['--resume', parent, '--fork-session']
        })

        session.onSessionFound(child, { forkedFrom: parent })

        expect(session.sessionId).toBe(child)
        expect(metadata.claudeSessionId).toBe(child)
        expect(updateMetadata).toHaveBeenCalled()
    })

    it('adopts a matching resume id', () => {
        const id = 'same-session-id'
        const { session, metadata, updateMetadata } = makeSession({ sessionId: id })

        session.onSessionFound(id)

        expect(session.sessionId).toBe(id)
        expect(metadata.claudeSessionId).toBe(id)
        expect(updateMetadata).toHaveBeenCalled()
    })

    it('allows a later /clear-style SessionStart to mint a new id after resume adopted', () => {
        const resumed = 'c66b46bc-7647-491a-9cd4-06ba640b9910'
        const afterClear = 'aaaaaaaa-1111-4111-8111-111111111111'
        const { session, metadata, updateMetadata } = makeSession({ sessionId: resumed })

        session.onSessionFound(resumed)
        expect(metadata.claudeSessionId).toBe(resumed)

        updateMetadata.mockClear()
        session.onSessionFound(afterClear)

        expect(session.sessionId).toBe(afterClear)
        expect(metadata.claudeSessionId).toBe(afterClear)
        expect(updateMetadata).toHaveBeenCalled()
    })

    it('releases the guard when local resume re-emits the same SessionStart id', () => {
        const resumed = 'bbbbbbbb-2222-4222-8222-222222222222'
        const afterClear = 'cccccccc-3333-4333-8333-333333333333'
        const { session, metadata, updateMetadata } = makeSession({ sessionId: resumed })

        // Local successful --resume often skips onSessionFound (same id).
        session.confirmResumeSessionId(resumed)
        updateMetadata.mockClear()
        session.onSessionFound(afterClear)

        expect(session.sessionId).toBe(afterClear)
        expect(metadata.claudeSessionId).toBe(afterClear)
        expect(updateMetadata).toHaveBeenCalled()
    })

    it('on mismatch still notifies listeners for local transport without burning metadata', () => {
        const requested = 'c66b46bc-7647-491a-9cd4-06ba640b9910'
        const minted = '3e0eb081-1111-4111-8111-111111111111'
        const { session, metadata, updateMetadata } = makeSession({ sessionId: requested })
        const found: string[] = []
        session.addSessionFoundCallback((id) => found.push(id))

        session.onSessionFound(minted)

        expect(metadata.claudeSessionId).toBe(requested)
        expect(updateMetadata).not.toHaveBeenCalled()
        expect(session.sessionId).toBe(minted)
        expect(found).toEqual([minted])
    })

    it('keeps the guard armed after mismatch so a second B cannot burn metadata', () => {
        const requested = 'c66b46bc-7647-491a-9cd4-06ba640b9910'
        const minted = '3e0eb081-1111-4111-8111-111111111111'
        const { session, metadata, updateMetadata } = makeSession({ sessionId: requested })

        session.onSessionFound(minted)
        updateMetadata.mockClear()
        session.onSessionFound(minted)

        expect(metadata.claudeSessionId).toBe(requested)
        expect(updateMetadata).not.toHaveBeenCalled()
    })

    it('guards resumes supplied only via --resume in claudeArgs', () => {
        const requested = 'aaaaaaaa-1111-4111-8111-111111111111'
        const minted = 'bbbbbbbb-2222-4222-8222-222222222222'
        const { session, metadata, updateMetadata, sendSessionEvent } = makeSession({
            sessionId: null,
            claudeArgs: ['--resume', requested]
        })

        session.onSessionFound(minted)

        // Persist the requested id so hub reopen cannot recover minted B from
        // message rows after this wrapper exits.
        expect(metadata.claudeSessionId).toBe(requested)
        expect(sendSessionEvent).toHaveBeenCalledWith(expect.objectContaining({
            type: 'message',
            message: expect.stringContaining('resume mismatch')
        }))
    })

    it('rearms the guard before a later launch so a mismatched relaunch cannot burn metadata', () => {
        const requested = 'c66b46bc-7647-491a-9cd4-06ba640b9910'
        const minted = '3e0eb081-1111-4111-8111-111111111111'
        const { session, metadata, updateMetadata } = makeSession({ sessionId: requested })

        session.onSessionFound(requested)
        expect(metadata.claudeSessionId).toBe(requested)
        updateMetadata.mockClear()

        session.armResumeGuard(requested)
        session.onSessionFound(minted)

        expect(metadata.claudeSessionId).toBe(requested)
        expect(updateMetadata).not.toHaveBeenCalled()
    })

    it('keeps the durable resume target after mismatch so a B-live relaunch cannot burn A', () => {
        const requested = 'c66b46bc-7647-491a-9cd4-06ba640b9910'
        const minted = '3e0eb081-1111-4111-8111-111111111111'
        const { session, metadata, updateMetadata } = makeSession({ sessionId: requested })

        session.onSessionFound(minted)
        expect(session.sessionId).toBe(minted)
        expect(metadata.claudeSessionId).toBe(requested)
        expect(session.getClaudeResumeSessionId()).toBe(requested)
        updateMetadata.mockClear()

        session.armResumeGuard(session.getClaudeResumeSessionId())
        session.onSessionFound(minted)

        expect(metadata.claudeSessionId).toBe(requested)
        expect(updateMetadata).not.toHaveBeenCalled()
    })

    it('local arm accepts an explicit --resume id that differs from the stored id', () => {
        const stored = 'aaaaaaaa-1111-4111-8111-111111111111'
        const selected = 'bbbbbbbb-2222-4222-8222-222222222222'
        const { session, metadata, updateMetadata } = makeSession({
            sessionId: stored,
            claudeArgs: ['--resume', selected]
        })

        session.armResumeGuard(resolveClaudeLocalResumeGuardId(stored, ['--resume', selected]))
        session.onSessionFound(selected)

        expect(metadata.claudeSessionId).toBe(selected)
        expect(updateMetadata).toHaveBeenCalled()
    })

    it('local arm does not guard when --continue overrides a stored id', () => {
        const stored = 'aaaaaaaa-1111-4111-8111-111111111111'
        const continued = 'cccccccc-3333-4333-8333-333333333333'
        const { session, metadata, updateMetadata } = makeSession({
            sessionId: stored,
            claudeArgs: ['--continue']
        })

        session.armResumeGuard(resolveClaudeLocalResumeGuardId(stored, ['--continue']))
        session.onSessionFound(continued)

        expect(metadata.claudeSessionId).toBe(continued)
        expect(updateMetadata).toHaveBeenCalled()
    })

    it('clears durable metadata resume id on /clear so the next launch starts fresh', () => {
        const requested = 'c66b46bc-7647-491a-9cd4-06ba640b9910'
        const { session, metadata, updateMetadata } = makeSession({ sessionId: requested })

        session.onSessionFound(requested)
        expect(metadata.claudeSessionId).toBe(requested)
        updateMetadata.mockClear()

        session.clearSessionId()

        expect(session.sessionId).toBeNull()
        expect(metadata.claudeSessionId).toBeUndefined()
        expect(session.getClaudeResumeSessionId()).toBeNull()
        expect(metadata.claudeSessionIdHistory).toEqual([requested])
        expect(updateMetadata).toHaveBeenCalled()
    })

    it('proves rewind against the durable resume id after a mismatch', () => {
        const requested = 'c66b46bc-7647-491a-9cd4-06ba640b9910'
        const minted = '3e0eb081-1111-4111-8111-111111111111'
        const { session } = makeSession({ sessionId: requested })

        session.onSessionFound(minted)

        expect(session.sessionId).toBe(minted)
        expect(session.getClaudeResumeSessionId()).toBe(requested)
        expect(session.getClaudeRewindProofSessionId()).toBe(requested)
    })

    it('persists an argument-only resume id when Claude reports a different transcript', () => {
        const requested = 'c66b46bc-7647-491a-9cd4-06ba640b9910'
        const minted = '3e0eb081-1111-4111-8111-111111111111'
        const { session, metadata } = makeSession({
            sessionId: null,
            claudeArgs: ['--resume', requested]
        })

        session.armResumeGuard(requested)
        session.onSessionFound(minted)

        expect(session.sessionId).toBe(minted)
        expect(session.getClaudeResumeSessionId()).toBe(requested)
        expect(metadata.claudeSessionId).toBe(requested)
    })

    it('does not treat a stale --fork-session buffer as authorization after spawn stripped it', () => {
        const requested = 'c66b46bc-7647-491a-9cd4-06ba640b9910'
        const minted = '3e0eb081-1111-4111-8111-111111111111'
        const { session, metadata } = makeSession({
            sessionId: requested,
            claudeArgs: ['--resume', requested, '--fork-session']
        })

        session.armResumeGuard(requested, false)
        session.onSessionFound(minted)

        expect(metadata.claudeSessionId).toBe(requested)
        expect(session.sessionId).toBe(minted)
        expect(session.getClaudeResumeSessionId()).toBe(requested)
    })

    it('does not prove rewind against a live session id when no durable resume pointer is set', () => {
        // Production never lands here: constructor, adopt, confirm, mismatch,
        // and /clear keep live sessionId and durableResumeId in lockstep except
        // after mismatch, when durable stays A. Assigning sessionId without
        // adopt is fixture-only and must not reintroduce proof against B.
        const { session } = makeSession({
            sessionId: null,
            claudeArgs: ['--resume', 'native-a']
        })
        session.sessionId = 'native-a'

        expect(session.getClaudeResumeSessionId()).toBeNull()
        expect(session.getClaudeRewindProofSessionId()).toBeNull()
    })

    it('ignores stale metadata.claudeSessionId immediately after /clear', () => {
        const requested = 'c66b46bc-7647-491a-9cd4-06ba640b9910'
        const metadata: Record<string, unknown> = { claudeSessionId: requested }
        const updateMetadata = vi.fn((_handler: (meta: Record<string, unknown>) => Record<string, unknown>) => {
            // Simulate delayed hub ACK: local metadata view still has A.
            return metadata
        })
        const session = new Session({
            api: {} as never,
            client: {
                updateMetadata,
                keepAlive() {},
                emitMessagesConsumed() {},
                sendSessionEvent: vi.fn(),
                getMetadata: () => metadata
            } as never,
            path: '/tmp',
            logPath: '/tmp/test.log',
            sessionId: requested,
            mcpServers: {},
            messageQueue: { onBatchConsumed: null } as never,
            onModeChange: () => {},
            startedBy: 'runner',
            startingMode: 'remote',
            hookSettingsPath: '/tmp/hooks.json'
        })

        session.clearSessionId()

        expect(session.getClaudeResumeSessionId()).toBeNull()
    })

    it('prefers a newly adopted id over stale metadata still returning A', () => {
        const previous = 'aaaaaaaa-1111-4111-8111-111111111111'
        const adopted = 'bbbbbbbb-2222-4222-8222-222222222222'
        const metadata: Record<string, unknown> = { claudeSessionId: previous }
        const session = new Session({
            api: {} as never,
            client: {
                updateMetadata: vi.fn((handler: (meta: Record<string, unknown>) => Record<string, unknown>) => {
                    // Delayed ACK: leave metadata at previous.
                    void handler
                    return metadata
                }),
                keepAlive() {},
                emitMessagesConsumed() {},
                sendSessionEvent: vi.fn(),
                getMetadata: () => metadata
            } as never,
            path: '/tmp',
            logPath: '/tmp/test.log',
            sessionId: previous,
            mcpServers: {},
            messageQueue: { onBatchConsumed: null } as never,
            onModeChange: () => {},
            startedBy: 'runner',
            startingMode: 'remote',
            hookSettingsPath: '/tmp/hooks.json'
        })

        session.armResumeGuard(null)
        session.onSessionFound(adopted)

        expect(session.getClaudeResumeSessionId()).toBe(adopted)
        expect(metadata.claudeSessionId).toBe(previous)
    })

    it('adopts a local /clear SessionStart after a resume mismatch', () => {
        const requested = 'c66b46bc-7647-491a-9cd4-06ba640b9910'
        const minted = '3e0eb081-1111-4111-8111-111111111111'
        const afterClear = 'dddddddd-4444-4444-8444-444444444444'
        const { session, metadata, updateMetadata } = makeSession({ sessionId: requested })

        session.onSessionFound(minted)
        expect(metadata.claudeSessionId).toBe(requested)
        updateMetadata.mockClear()

        session.acceptContextReset(afterClear)

        expect(session.sessionId).toBe(afterClear)
        expect(metadata.claudeSessionId).toBe(afterClear)
        expect(session.getClaudeResumeSessionId()).toBe(afterClear)
        expect(updateMetadata).toHaveBeenCalled()
    })

    it('keeps a fresh mint unmaterialized until the transcript exists', () => {
        const fresh = 'cccccccc-3333-4333-8333-333333333333'
        const { session } = makeSession({ sessionId: null })

        session.armResumeGuard(null)
        session.onSessionFound(fresh)

        expect(session.hasUnmaterializedFreshId(fresh)).toBe(true)
        session.markFreshMaterialized()
        expect(session.hasUnmaterializedFreshId(fresh)).toBe(false)
    })

    it('keeps a /clear replacement awaiting its first transcript', () => {
        const previous = 'c66b46bc-7647-491a-9cd4-06ba640b9910'
        const afterClear = 'dddddddd-4444-4444-8444-444444444444'
        const { session, metadata } = makeSession({ sessionId: previous })

        session.onSessionFound(previous)
        session.acceptContextReset(afterClear)

        expect(session.hasUnmaterializedFreshId(afterClear)).toBe(true)
        expect(metadata.claudeAwaitingTranscript).toBe(true)
        expect(metadata.claudeSessionId).toBe(afterClear)
    })

    it('persists a local /clear rotation in one metadata update', () => {
        const previous = 'c66b46bc-7647-491a-9cd4-06ba640b9910'
        const afterClear = 'dddddddd-4444-4444-8444-444444444444'
        const { session, metadata, updateMetadata } = makeSession({ sessionId: previous })

        session.onSessionFound(previous)
        updateMetadata.mockClear()

        session.acceptContextReset(afterClear)

        expect(updateMetadata).toHaveBeenCalledTimes(1)
        expect(metadata.claudeSessionId).toBe(afterClear)
        expect(metadata.claudeSessionId).not.toBeUndefined()
        expect(session.getClaudeResumeSessionId()).toBe(afterClear)
        expect(metadata.claudeSessionIdHistory).toEqual([previous])
        expect(metadata.claudeAwaitingTranscript).toBe(true)
    })

    it('clears awaiting-transcript once a live session writes its first transcript', () => {
        const fresh = 'cccccccc-3333-4333-8333-333333333333'
        const { session, metadata } = makeSession({ sessionId: null })

        session.armResumeGuard(null)
        session.onSessionFound(fresh)
        expect(metadata.claudeAwaitingTranscript).toBe(true)

        session.noteTranscriptMaterialized(fresh)

        expect(session.hasUnmaterializedFreshId(fresh)).toBe(false)
        expect(metadata.claudeAwaitingTranscript).toBeUndefined()
        expect(metadata.claudeSessionId).toBe(fresh)
    })

    it('does not treat an empty scanner id as materializing a /clear replacement', () => {
        const previous = 'c66b46bc-7647-491a-9cd4-06ba640b9910'
        const afterClear = 'dddddddd-4444-4444-8444-444444444444'
        const { session, metadata } = makeSession({ sessionId: previous })

        session.onSessionFound(previous)
        session.markFreshMaterialized()
        session.acceptContextReset(afterClear)
        session.noteTranscriptMaterialized()

        expect(session.hasUnmaterializedFreshId(afterClear)).toBe(true)
        expect(metadata.claudeAwaitingTranscript).toBe(true)
        expect(metadata.claudeSessionId).toBe(afterClear)
    })

    it('persists that a fresh mint is still awaiting its first transcript', () => {
        const fresh = 'cccccccc-3333-4333-8333-333333333333'
        const { session, metadata } = makeSession({ sessionId: null })

        session.armResumeGuard(null)
        session.onSessionFound(fresh)

        expect(session.hasUnmaterializedFreshId(fresh)).toBe(true)
        expect(metadata.claudeAwaitingTranscript).toBe(true)
        expect(metadata.claudeSessionId).toBe(fresh)
    })

    it('clears the awaiting-transcript flag once the transcript exists', () => {
        const fresh = 'cccccccc-3333-4333-8333-333333333333'
        const { session, metadata } = makeSession({ sessionId: null })

        session.armResumeGuard(null)
        session.onSessionFound(fresh)
        session.markFreshMaterialized()

        expect(session.hasUnmaterializedFreshId(fresh)).toBe(false)
        expect(metadata.claudeAwaitingTranscript).toBeUndefined()
        expect(metadata.claudeSessionId).toBe(fresh)
    })

    it('restores an unmaterialized fresh id after the wrapper restarts', () => {
        const fresh = 'cccccccc-3333-4333-8333-333333333333'
        const metadata: Record<string, unknown> = {
            claudeSessionId: fresh,
            claudeAwaitingTranscript: true
        }
        const session = new Session({
            api: {} as never,
            client: {
                updateMetadata: vi.fn((handler: (meta: Record<string, unknown>) => Record<string, unknown>) => {
                    Object.assign(metadata, handler(metadata))
                    return metadata
                }),
                keepAlive() {},
                emitMessagesConsumed() {},
                sendSessionEvent: vi.fn(),
                getMetadata: () => metadata
            } as never,
            path: '/tmp',
            logPath: '/tmp/test.log',
            sessionId: fresh,
            mcpServers: {},
            messageQueue: { onBatchConsumed: null } as never,
            onModeChange: () => {},
            startedBy: 'runner',
            startingMode: 'remote',
            hookSettingsPath: '/tmp/hooks.json'
        })

        expect(session.hasUnmaterializedFreshId(fresh)).toBe(true)
    })

    it('restores awaiting-transcript when the runner supplies the resume id in CLI arguments', () => {
        const fresh = 'cccccccc-3333-4333-8333-333333333333'
        const metadata: Record<string, unknown> = {
            claudeSessionId: fresh,
            claudeAwaitingTranscript: true
        }
        const session = new Session({
            api: {} as never,
            client: {
                updateMetadata: vi.fn((handler: (meta: Record<string, unknown>) => Record<string, unknown>) => {
                    Object.assign(metadata, handler(metadata))
                    return metadata
                }),
                keepAlive() {},
                emitMessagesConsumed() {},
                sendSessionEvent: vi.fn(),
                getMetadata: () => metadata
            } as never,
            path: '/tmp',
            logPath: '/tmp/test.log',
            sessionId: null,
            claudeArgs: ['--resume', fresh],
            mcpServers: {},
            messageQueue: { onBatchConsumed: null } as never,
            onModeChange: () => {},
            startedBy: 'runner',
            startingMode: 'remote',
            hookSettingsPath: '/tmp/hooks.json'
        })

        expect(session.hasUnmaterializedFreshId(fresh)).toBe(true)
    })

    it('does not treat a leftover transcript row from the previous id as materializing a /clear replacement', () => {
        const previous = 'c66b46bc-7647-491a-9cd4-06ba640b9910'
        const afterClear = 'dddddddd-4444-4444-8444-444444444444'
        const { session, metadata } = makeSession({ sessionId: previous })

        session.onSessionFound(previous)
        session.markFreshMaterialized()
        session.acceptContextReset(afterClear)
        session.noteTranscriptMaterialized(previous)

        expect(session.hasUnmaterializedFreshId(afterClear)).toBe(true)
        expect(metadata.claudeAwaitingTranscript).toBe(true)
        expect(metadata.claudeSessionId).toBe(afterClear)

        session.noteTranscriptMaterialized(afterClear)
        expect(session.hasUnmaterializedFreshId(afterClear)).toBe(false)
        expect(metadata.claudeAwaitingTranscript).toBeUndefined()
    })

    it('marks the next mint as awaiting a transcript after a reset with no replacement id', () => {
        const previous = 'c66b46bc-7647-491a-9cd4-06ba640b9910'
        const next = 'eeeeeeee-5555-4555-8555-555555555555'
        const { session, metadata } = makeSession({ sessionId: previous })

        session.onSessionFound(previous)
        session.clearSessionId()
        session.armResumeGuard(null)
        session.onSessionFound(next)

        expect(session.hasUnmaterializedFreshId(next)).toBe(true)
        expect(metadata.claudeAwaitingTranscript).toBe(true)
        expect(metadata.claudeSessionId).toBe(next)
    })
})

describe('Session pending-fork recovery metadata (#1934 follow-up)', () => {
    it('does not clear pending-fork recovery when markFreshMaterialized runs from the fork-SOURCE probe, not the child transcript', () => {
        const child = 'ffffffff-6666-4666-8666-666666666666'
        const { session, metadata } = makeSession({ sessionId: null })
        session.onSessionFound(child)
        metadata.claudePendingForkSourceId = 'source-transcript-id'
        metadata.claudePendingForkResumeAt = '2026-01-01T00:00:00.000Z'

        // onResumeTranscriptFound fires when the fork SOURCE transcript is
        // found during the probe that precedes --fork-session -- not when
        // the child's own transcript materializes.
        session.markFreshMaterialized()

        expect(metadata.claudePendingForkSourceId).toBe('source-transcript-id')
        expect(metadata.claudePendingForkResumeAt).toBe('2026-01-01T00:00:00.000Z')
    })

    it('does not clear pending-fork recovery merely because the child id gets adopted into metadata', () => {
        const source = '11111111-1111-4111-8111-111111111111'
        const child = 'aaaaaaaa-7777-4777-8777-777777777777'
        const { session, metadata } = makeSession({
            sessionId: source,
            claudeArgs: ['--resume', source, '--fork-session']
        })
        metadata.claudePendingForkSourceId = source
        metadata.claudePendingForkResumeAt = '2026-01-01T00:00:00.000Z'
        session.armResumeGuard(source, true)

        session.onSessionFound(child, { forkedFrom: source })

        expect(metadata.claudeSessionId).toBe(child)
        expect(metadata.claudePendingForkSourceId).toBe(source)
        expect(metadata.claudePendingForkResumeAt).toBe('2026-01-01T00:00:00.000Z')
    })

    it('clears pending-fork recovery once noteTranscriptMaterialized confirms the matching CHILD transcript', () => {
        const child = 'bbbbbbbb-8888-4888-8888-888888888888'
        const { session, metadata } = makeSession({ sessionId: null })
        session.onSessionFound(child)
        metadata.claudePendingForkSourceId = 'source-transcript-id'
        metadata.claudePendingForkResumeAt = '2026-01-01T00:00:00.000Z'

        session.noteTranscriptMaterialized(child)

        expect(metadata.claudePendingForkSourceId).toBeUndefined()
        expect(metadata.claudePendingForkResumeAt).toBeUndefined()
        expect(metadata.claudeAwaitingTranscript).toBeUndefined()
    })

    it('does not clear pending-fork recovery when a mismatched transcript id arrives', () => {
        const child = 'cccccccc-9999-4999-8999-999999999999'
        const unrelated = 'dddddddd-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
        const { session, metadata } = makeSession({ sessionId: null })
        session.onSessionFound(child)
        metadata.claudePendingForkSourceId = 'source-transcript-id'

        session.noteTranscriptMaterialized(unrelated)

        expect(metadata.claudePendingForkSourceId).toBe('source-transcript-id')
    })

    it('drops pending-fork recovery when /clear adopts a replacement id', () => {
        const child = 'eeeeeeee-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
        const afterClear = 'ffffffff-cccc-4ccc-8ccc-cccccccccccc'
        const { session, metadata } = makeSession({ sessionId: child })
        metadata.claudePendingForkSourceId = 'source-transcript-id'
        metadata.claudePendingForkResumeAt = '2026-01-01T00:00:00.000Z'

        session.acceptContextReset(afterClear)

        expect(metadata.claudeSessionId).toBe(afterClear)
        expect(metadata.claudePendingForkSourceId).toBeUndefined()
        expect(metadata.claudePendingForkResumeAt).toBeUndefined()
    })

    it('drops pending-fork recovery when /clear retires the id without a replacement', () => {
        const child = 'abababab-dddd-4ddd-8ddd-dddddddddddd'
        const { session, metadata } = makeSession({ sessionId: child })
        metadata.claudePendingForkSourceId = 'source-transcript-id'
        metadata.claudePendingForkResumeAt = '2026-01-01T00:00:00.000Z'

        session.clearSessionId()

        expect(metadata.claudePendingForkSourceId).toBeUndefined()
        expect(metadata.claudePendingForkResumeAt).toBeUndefined()
    })

    it('clears pending-fork recovery when a resume probe verifies the CHILD transcript, even without a materialization event', () => {
        // The wrapper can resume straight into an already-materialized child
        // (file written, process exited before noteTranscriptMaterialized
        // ran) and then idle waiting for input -- no later event would ever
        // clear the stale recovery fields without this path.
        const sourceId = 'source-transcript-id'
        const child = '12121212-1212-4212-8212-121212121212'
        const { session, metadata } = makeSession({ sessionId: child })
        metadata.claudePendingForkSourceId = sourceId
        metadata.claudePendingForkResumeAt = '2026-01-01T00:00:00.000Z'

        session.noteResumeTranscriptFound(child)

        expect(metadata.claudePendingForkSourceId).toBeUndefined()
        expect(metadata.claudePendingForkResumeAt).toBeUndefined()
    })

    it('does not clear pending-fork recovery when a resume probe only verifies the fork SOURCE', () => {
        const sourceId = 'source-transcript-id'
        const child = '34343434-3434-4434-8434-343434343434'
        const { session, metadata } = makeSession({ sessionId: child })
        metadata.claudePendingForkSourceId = sourceId
        metadata.claudePendingForkResumeAt = '2026-01-01T00:00:00.000Z'

        session.noteResumeTranscriptFound(sourceId)

        expect(metadata.claudePendingForkSourceId).toBe(sourceId)
        expect(metadata.claudePendingForkResumeAt).toBe('2026-01-01T00:00:00.000Z')
    })

    it('does not clear pending-fork recovery at the FIRST fork spawn, before the child id is even bound', () => {
        // Before the child reports its own id, the session's own resume
        // target (durableResumeId / getClaudeResumeSessionId) resolves to the
        // SOURCE too -- a positive predicate ("clear when verifiedId matches
        // this session's own resume target", i.e. delegating to
        // noteTranscriptMaterialized) would match and clear here, re-breaking
        // the bug fixed at a8206c248. Only the negative predicate against the
        // recorded source id is correct.
        const sourceId = 'source-transcript-id'
        const { session, metadata } = makeSession({ sessionId: sourceId })
        metadata.claudePendingForkSourceId = sourceId
        metadata.claudePendingForkResumeAt = '2026-01-01T00:00:00.000Z'

        session.noteResumeTranscriptFound(sourceId)

        expect(metadata.claudePendingForkSourceId).toBe(sourceId)
        expect(metadata.claudePendingForkResumeAt).toBe('2026-01-01T00:00:00.000Z')
    })
})
