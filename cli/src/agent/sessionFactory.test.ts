import os from 'node:os'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Session } from '@/api/types'

const {
    getSessionMock,
    getOrCreateSessionMock,
    getOrCreateMachineMock,
    sessionSyncClientMock,
    notifyRunnerSessionStartedMock,
    readSettingsMock,
    getProcessStartMarkerMock
} = vi.hoisted(() => ({
    getSessionMock: vi.fn(),
    getOrCreateSessionMock: vi.fn(),
    getOrCreateMachineMock: vi.fn(),
    sessionSyncClientMock: vi.fn(),
    notifyRunnerSessionStartedMock: vi.fn(async () => ({})),
    readSettingsMock: vi.fn(),
    getProcessStartMarkerMock: vi.fn<(pid: number) => string | null>(() => null)
}))

vi.mock('@/utils/process', async (importOriginal) => ({
    ...(await importOriginal<typeof import('@/utils/process')>()),
    getProcessStartMarker: getProcessStartMarkerMock
}))

vi.mock('@/api/api', () => ({
    ApiClient: {
        create: async () => ({
            getSession: getSessionMock,
            getOrCreateSession: getOrCreateSessionMock,
            getOrCreateMachine: getOrCreateMachineMock,
            sessionSyncClient: sessionSyncClientMock
        })
    }
}))

vi.mock('@/runner/controlClient', () => ({
    notifyRunnerSessionStarted: notifyRunnerSessionStartedMock,
    getInstalledCliMtimeMs: () => 1_700_000_000_000,
}))

vi.mock('@/persistence', () => ({
    readSettings: readSettingsMock
}))

vi.mock('@/configuration', () => ({
    configuration: {
        happyHomeDir: '/tmp/.hapi',
        logsDir: '/tmp/.hapi/logs',
        isRunnerProcess: false
    }
}))

vi.mock('@/ui/logger', () => ({
    logger: {
        debug: vi.fn()
    }
}))

import {
    HAPI_SESSION_ID_ENV,
    bootstrapExistingSession,
    bootstrapLazySession,
    bootstrapSession,
    buildMachineMetadata,
    buildSessionMetadata,
    isPreSharedCodexRow
} from './sessionFactory'

function createSession(): Session {
    return {
        id: 'hapi-session-1',
        namespace: 'default',
        seq: 1,
        createdAt: 1,
        updatedAt: 1,
        active: false,
        activeAt: 1,
        metadata: {
            path: '/tmp/project',
            host: 'localhost',
            machineId: 'machine-1',
            flavor: 'codex',
            codexSessionId: 'codex-thread-1'
        },
        metadataVersion: 1,
        agentState: { controlledByUser: false },
        agentStateVersion: 1,
        thinking: false,
        thinkingAt: 1,
        todos: [],
        model: null,
        modelReasoningEffort: null,
        effort: null,
        serviceTier: null,
        permissionMode: undefined,
        collaborationMode: undefined
    }
}

describe('bootstrapExistingSession', () => {
    beforeEach(() => {
        getSessionMock.mockReset()
        getOrCreateSessionMock.mockReset()
        getOrCreateMachineMock.mockReset()
        sessionSyncClientMock.mockReset()
        notifyRunnerSessionStartedMock.mockClear()
        readSettingsMock.mockReset()
        getProcessStartMarkerMock.mockClear()
        delete process.env[HAPI_SESSION_ID_ENV]
    })

    it.each([false, true])('refuses unsafe attached session bootstrap before creating a socket (diverged=%s)', async diverged => {
        const session = createSession();
        const codexRuntime = { kind: 'attached', bindingId: '11111111-1111-4111-8111-111111111111', state: 'detached' } as const;
        session.metadata = { ...session.metadata!, codexRuntime, conversationHistoryDiverged: diverged };
        getSessionMock.mockResolvedValue(session);
        getOrCreateMachineMock.mockResolvedValue({ id: 'machine-1' });
        readSettingsMock.mockResolvedValue({ machineId: 'machine-1' });
        await expect(bootstrapExistingSession({ sessionId: session.id, flavor: 'codex', workingDirectory: '/tmp/project',
            ...(diverged ? { metadataOverrides: { codexRuntime } } : {}) })).rejects.toThrow(diverged ? 'history changed' : 'hapi attach');
        expect(sessionSyncClientMock).not.toHaveBeenCalled();
    });

    it('refuses local Codex resume of a CLI-archived source with a pending fork before creating a socket or changing metadata', async () => {
        const session = createSession()
        session.metadata = { ...session.metadata!, lifecycleState: 'archived', archivedBy: 'cli',
            codexArchivedFork: { operationId: '11111111-1111-4111-8111-111111111111', childSessionId: '22222222-2222-4222-8222-222222222222' } }
        getSessionMock.mockResolvedValue(session)
        getOrCreateMachineMock.mockResolvedValue({ id: 'machine-1' })
        readSettingsMock.mockResolvedValue({ machineId: 'machine-1' })
        await expect(bootstrapExistingSession({ sessionId: session.id, flavor: 'codex', workingDirectory: '/tmp/project' }))
            .rejects.toThrow('pending archived fork')
        expect(sessionSyncClientMock).not.toHaveBeenCalled()
        expect(notifyRunnerSessionStartedMock).not.toHaveBeenCalled()
    })

    it('does not wait for metadata when an existing session has no stale history capabilities', async () => {
        const session = createSession()
        const sessionClient = {
            updateMetadata: vi.fn(),
            flushMetadata: vi.fn(async () => false)
        }
        getSessionMock.mockResolvedValue(session)
        getOrCreateMachineMock.mockResolvedValue({ id: 'machine-1' })
        sessionSyncClientMock.mockReturnValue(sessionClient)
        readSettingsMock.mockResolvedValue({ machineId: 'machine-1' })

        const result = await bootstrapExistingSession({
            sessionId: 'hapi-session-1',
            flavor: 'codex',
            workingDirectory: '/tmp/project',
            requireMetadataFlush: metadata => Boolean(metadata?.capabilities?.conversationHistory)
        })

        expect(result.sessionInfo.id).toBe('hapi-session-1')
        expect(process.env[HAPI_SESSION_ID_ENV]).toBe('hapi-session-1')
        expect(result.workingDirectory).toBe('/tmp/project')
        expect(sessionSyncClientMock).toHaveBeenCalledWith(session)
        expect(sessionClient.updateMetadata).toHaveBeenCalledOnce()
        expect(sessionClient.flushMetadata).not.toHaveBeenCalled()
        expect(notifyRunnerSessionStartedMock).toHaveBeenCalledWith(
            'hapi-session-1',
            expect.objectContaining({
                path: '/tmp/project',
                flavor: 'codex',
                startedBy: 'terminal',
                startedFromRunner: false,
                machineId: 'machine-1'
            })
        )
    })

    it('exports the requested existing session id for Cursor runner resume (#1404)', async () => {
        // Runner passes --existing-session-id (buildCliArgs); child bootstrap must
        // publish that same hub row into HAPI_SESSION_ID for shell `hapi job run`.
        const session = createSession()
        session.metadata = {
            ...session.metadata!,
            flavor: 'cursor',
            cursorSessionId: 'cursor-csid-1',
            cursorSessionProtocol: 'acp'
        }
        const sessionClient = { updateMetadata: vi.fn() }
        getSessionMock.mockResolvedValue(session)
        getOrCreateMachineMock.mockResolvedValue({ id: 'machine-1' })
        sessionSyncClientMock.mockReturnValue(sessionClient)
        readSettingsMock.mockResolvedValue({ machineId: 'machine-1' })

        await bootstrapExistingSession({
            sessionId: 'hapi-session-1',
            flavor: 'cursor',
            startedBy: 'runner',
            workingDirectory: '/tmp/project'
        })

        expect(getSessionMock).toHaveBeenCalledWith('hapi-session-1')
        expect(process.env[HAPI_SESSION_ID_ENV]).toBe('hapi-session-1')
        expect(notifyRunnerSessionStartedMock).toHaveBeenCalledWith(
            'hapi-session-1',
            expect.objectContaining({
                flavor: 'cursor',
                startedBy: 'runner',
                startedFromRunner: true
            })
        )
    })

    it('recomputes canonicalProjectPath against the restored worktree, not the basis buildSessionMetadata\'s own probe used', async () => {
        // The old session's stored worktree (restored by
        // pickExistingSessionMetadata) genuinely contains this resume's own
        // workingDirectory (worktreePath === workingDirectory) — the normal
        // case for resuming a worktree session from inside its checkout —
        // but this resume has no HAPI_WORKTREE_* env vars and
        // workingDirectory is not a git repo, so buildSessionMetadata's own
        // live probe finds no worktree at all. If canonicalProjectPath were
        // trusted from that probe instead of recomputed against the restored
        // worktree, it would end up absent (or pointing at workingDirectory)
        // instead of the worktree's base.
        const restoredWorktreeBase = mkdtempSync(join(os.tmpdir(), 'hapi-sessionFactory-reopen-worktree-'))
        const liveWorkingDirectory = mkdtempSync(join(os.tmpdir(), 'hapi-sessionFactory-reopen-cwd-'))
        try {
            const session = createSession()
            session.metadata = {
                ...session.metadata!,
                worktree: { basePath: restoredWorktreeBase, worktreePath: liveWorkingDirectory, branch: 'feat', name: 'feat' }
            }
            const sessionClient = { updateMetadata: vi.fn() }
            getSessionMock.mockResolvedValue(session)
            getOrCreateMachineMock.mockResolvedValue({ id: 'machine-1' })
            sessionSyncClientMock.mockReturnValue(sessionClient)
            readSettingsMock.mockResolvedValue({ machineId: 'machine-1' })

            const result = await bootstrapExistingSession({
                sessionId: 'hapi-session-1',
                flavor: 'claude',
                workingDirectory: liveWorkingDirectory
            })

            expect(result.metadata.worktree?.basePath).toBe(restoredWorktreeBase)
            expect(result.metadata.canonicalProjectPath).toBe(realpathSync(restoredWorktreeBase))
            expect(result.metadata.canonicalProjectPath).not.toBe(realpathSync(liveWorkingDirectory))
        } finally {
            rmSync(restoredWorktreeBase, { recursive: true, force: true })
            rmSync(liveWorkingDirectory, { recursive: true, force: true })
        }
    })

    it('omits canonicalProjectPath on reopen when the restored worktree no longer exists on this machine', async () => {
        const liveWorkingDirectory = mkdtempSync(join(os.tmpdir(), 'hapi-sessionFactory-reopen-missing-cwd-'))
        try {
            const session = createSession()
            const missingWorktreeBase = `${os.tmpdir()}/hapi-sessionFactory-reopen-missing-${randomUUID()}`
            session.metadata = {
                ...session.metadata!,
                worktree: { basePath: missingWorktreeBase, worktreePath: liveWorkingDirectory, branch: 'feat', name: 'feat' }
            }
            const sessionClient = { updateMetadata: vi.fn() }
            getSessionMock.mockResolvedValue(session)
            getOrCreateMachineMock.mockResolvedValue({ id: 'machine-1' })
            sessionSyncClientMock.mockReturnValue(sessionClient)
            readSettingsMock.mockResolvedValue({ machineId: 'machine-1' })

            const result = await bootstrapExistingSession({
                sessionId: 'hapi-session-1',
                flavor: 'claude',
                workingDirectory: liveWorkingDirectory
            })

            expect(result.metadata.worktree?.basePath).toBe(missingWorktreeBase)
            expect(result.metadata).not.toHaveProperty('canonicalProjectPath')
        } finally {
            rmSync(liveWorkingDirectory, { recursive: true, force: true })
        }
    })

    it('ignores a restored worktree that does not contain this resume\'s own working directory', async () => {
        // Attaching a Codex thread (or any flow whose workingDirectory isn't
        // this process's own invoked cwd) can restore a worktree that
        // describes a completely unrelated checkout. canonicalProjectPath
        // must fall back to workingDirectory itself rather than mint a
        // confidently wrong key for that unrelated repository.
        const unrelatedWorktreeBase = mkdtempSync(join(os.tmpdir(), 'hapi-sessionFactory-reopen-unrelated-base-'))
        const unrelatedWorktreePath = mkdtempSync(join(os.tmpdir(), 'hapi-sessionFactory-reopen-unrelated-wt-'))
        const attachedWorkingDirectory = mkdtempSync(join(os.tmpdir(), 'hapi-sessionFactory-reopen-attached-'))
        try {
            const session = createSession()
            session.metadata = {
                ...session.metadata!,
                worktree: { basePath: unrelatedWorktreeBase, worktreePath: unrelatedWorktreePath, branch: 'feat', name: 'feat' }
            }
            const sessionClient = { updateMetadata: vi.fn() }
            getSessionMock.mockResolvedValue(session)
            getOrCreateMachineMock.mockResolvedValue({ id: 'machine-1' })
            sessionSyncClientMock.mockReturnValue(sessionClient)
            readSettingsMock.mockResolvedValue({ machineId: 'machine-1' })

            const result = await bootstrapExistingSession({
                sessionId: 'hapi-session-1',
                flavor: 'codex',
                workingDirectory: attachedWorkingDirectory
            })

            expect(result.metadata.canonicalProjectPath).toBe(realpathSync(attachedWorkingDirectory))
            expect(result.metadata.canonicalProjectPath).not.toBe(realpathSync(unrelatedWorktreeBase))
        } finally {
            rmSync(unrelatedWorktreeBase, { recursive: true, force: true })
            rmSync(unrelatedWorktreePath, { recursive: true, force: true })
            rmSync(attachedWorkingDirectory, { recursive: true, force: true })
        }
    })

    it('refuses to reopen a hub-archived session (hub-archive resurrection guard)', async () => {
        // #1911 M1 belt: hub-archived only (matches store merge-preserve scope).
        const session = createSession()
        const existing = session.metadata
        if (!existing) throw new Error('expected metadata')
        session.metadata = {
            ...existing,
            lifecycleState: 'archived',
            archivedBy: 'hub',
            archiveReason: 'Archived from hub',
        }
        const sessionClient = { updateMetadata: vi.fn() }
        getSessionMock.mockResolvedValue(session)
        getOrCreateMachineMock.mockResolvedValue({ id: 'machine-1' })
        sessionSyncClientMock.mockReturnValue(sessionClient)
        readSettingsMock.mockResolvedValue({ machineId: 'machine-1' })

        await expect(bootstrapExistingSession({
            sessionId: 'hapi-session-1',
            flavor: 'claude',
            workingDirectory: '/tmp/project',
            startedBy: 'runner',
        })).rejects.toThrow(/hub-archived|archived/)

        expect(sessionClient.updateMetadata).not.toHaveBeenCalled()
        expect(notifyRunnerSessionStartedMock).not.toHaveBeenCalled()
        expect(sessionSyncClientMock).not.toHaveBeenCalled()
    })

    it('allows reopen of CLI self-archived sessions (archivedBy=cli)', async () => {
        const session = createSession()
        const existing = session.metadata
        if (!existing) throw new Error('expected metadata')
        session.metadata = {
            ...existing,
            lifecycleState: 'archived',
            archivedBy: 'cli',
            archiveReason: 'clean exit',
        }
        const sessionClient = { updateMetadata: vi.fn() }
        getSessionMock.mockResolvedValue(session)
        getOrCreateMachineMock.mockResolvedValue({ id: 'machine-1' })
        sessionSyncClientMock.mockReturnValue(sessionClient)
        readSettingsMock.mockResolvedValue({ machineId: 'machine-1' })

        await expect(bootstrapExistingSession({
            sessionId: 'hapi-session-1',
            flavor: 'claude',
            workingDirectory: '/tmp/project',
            startedBy: 'runner',
        })).resolves.toMatchObject({ session: sessionClient })

        expect(sessionClient.updateMetadata).toHaveBeenCalledOnce()
    })

    it('preserves existing native resume metadata when reactivating a session', async () => {
        const checkpoint = { sessionId: 'native-child', messageIds: ['m1'], userMessageIds: ['m1'], localMessageIds: ['m2'], localPublicationPending: true as const }
        const session = createSession()
        const existingMetadata = session.metadata
        if (!existingMetadata) throw new Error('expected test session metadata')

        session.metadata = {
            ...existingMetadata,
            codexSessionId: 'codex-thread-1',
            cursorSessionId: 'cursor-thread-1',
            cursorSessionProtocol: 'acp',
            piResumeAttempt: {
                state: 'resuming',
                machineId: 'machine-1',
                startedAt: 123,
            },
            ptyResumeAttempt: {
                state: 'quarantined',
                machineId: 'machine-1',
                startedAt: 456,
            },
            summary: {
                text: 'resume me',
                updatedAt: 100
            },
            acpManualTitle: true,
            tools: ['read_file'],
            slashCommands: ['/compact'],
            conversationHistoryPoints: { 'local-user-1': true },
            opencodeHistoryCheckpoint: checkpoint,
            opencodeForkPending: true,
            conversationHistoryEntryIds: { 'local-user-1': 'pi-entry-1' },
            capabilities: {
                terminal: true,
                conversationHistory: { forkCurrent: true }
            }
        }
        const sessionClient = {
            updateMetadata: vi.fn(),
            flushMetadata: vi.fn(async () => true)
        }
        getSessionMock.mockResolvedValue(session)
        getOrCreateMachineMock.mockResolvedValue({ id: 'machine-1' })
        sessionSyncClientMock.mockReturnValue(sessionClient)
        readSettingsMock.mockResolvedValue({ machineId: 'machine-1' })

        const result = await bootstrapExistingSession({
            sessionId: 'hapi-session-1',
            flavor: 'codex',
            workingDirectory: '/tmp/project'
        })

        expect(result.metadata).toEqual(expect.objectContaining({
            acpManualTitle: true,
            codexSessionId: 'codex-thread-1',
            cursorSessionId: 'cursor-thread-1',
            cursorSessionProtocol: 'acp',
            piResumeAttempt: {
                state: 'resuming',
                machineId: 'machine-1',
                startedAt: 123,
            },
            ptyResumeAttempt: {
                state: 'quarantined',
                machineId: 'machine-1',
                startedAt: 456,
            },
            summary: {
                text: 'resume me',
                updatedAt: 100
            },
            tools: ['read_file'],
            slashCommands: ['/compact'],
            conversationHistoryPoints: { 'local-user-1': true },
            opencodeHistoryCheckpoint: checkpoint,
            opencodeForkPending: true,
            conversationHistoryEntryIds: { 'local-user-1': 'pi-entry-1' },
            capabilities: {
                terminal: true,
                conversationHistory: { forkCurrent: true }
            }
        }))
        expect(sessionClient.updateMetadata).toHaveBeenCalledOnce()
        const updateHandler = sessionClient.updateMetadata.mock.calls[0][0]
        expect(updateHandler(session.metadata)).toEqual(expect.objectContaining({
            acpManualTitle: true,
            codexSessionId: 'codex-thread-1',
            conversationHistoryEntryIds: { 'local-user-1': 'pi-entry-1' },
            opencodeHistoryCheckpoint: checkpoint,
            opencodeForkPending: true
        }))
        expect(notifyRunnerSessionStartedMock).toHaveBeenCalledWith(
            'hapi-session-1',
            expect.objectContaining({
                acpManualTitle: true,
                codexSessionId: 'codex-thread-1',
                conversationHistoryEntryIds: { 'local-user-1': 'pi-entry-1' }
            })
        )
    })

    it.each([
        { name: 'marks a pre-shared Codex row for legacy turn capture', stored: {}, expected: {} },
        { name: 'does not mark a hub-created row no launcher ran (archived-fork child)', stored: { hostPid: undefined, forkedFrom: 'source' }, expected: undefined },
        { name: 'keeps captured legacy turns', stored: { codexLegacyTurns: { 'codex-thread-1': ['turn-1'] }, capabilities: { concurrentClients: true } },
            expected: { 'codex-thread-1': ['turn-1'] } },
        { name: 'does not mark a shared-launcher row', stored: { capabilities: { concurrentClients: true } }, expected: undefined },
        { name: 'does not mark a row that was never bound', stored: { codexSessionId: undefined }, expected: undefined }
    ])('$name (#2086)', async ({ stored, expected }) => {
        const session = createSession()
        session.metadata = { ...session.metadata!, hostPid: 4242, ...stored }
        const sessionClient = { updateMetadata: vi.fn(), flushMetadata: vi.fn(async () => true) }
        getSessionMock.mockResolvedValue(session)
        getOrCreateMachineMock.mockResolvedValue({ id: 'machine-1' })
        sessionSyncClientMock.mockReturnValue(sessionClient)
        readSettingsMock.mockResolvedValue({ machineId: 'machine-1' })

        await bootstrapExistingSession({ sessionId: session.id, flavor: 'codex', workingDirectory: '/tmp/project',
            metadataOverrides: { capabilities: { concurrentClients: true } }, requireMetadataFlush: isPreSharedCodexRow })

        // The marker rides the same write that sets concurrentClients.
        const written = sessionClient.updateMetadata.mock.calls[0][0](session.metadata)
        expect(written.capabilities.concurrentClients).toBe(true)
        expect(written.codexLegacyTurns).toEqual(expected)
        // A new marker is durable (and cached) before bind reads it.
        expect(sessionClient.flushMetadata).toHaveBeenCalledTimes(expected && !('codexLegacyTurns' in stored) ? 1 : 0)
    })

    it('preserves a pending claudeRewind intent when reactivating a session', async () => {
        const session = createSession()
        session.metadata = {
            ...session.metadata!,
            claudeSessionId: 'claude-thread-1',
            claudeRewind: {
                targetLocalId: 'local-2',
                truncateFromLocalId: 'local-2',
                keepBoundary: 'keep-boundary-uuid',
                droppedPrompts: ['prompt-uuid-2']
            }
        }
        const sessionClient = {
            updateMetadata: vi.fn(),
            flushMetadata: vi.fn(async () => true)
        }
        getSessionMock.mockResolvedValue(session)
        getOrCreateMachineMock.mockResolvedValue({ id: 'machine-1' })
        sessionSyncClientMock.mockReturnValue(sessionClient)
        readSettingsMock.mockResolvedValue({ machineId: 'machine-1' })

        await bootstrapExistingSession({
            sessionId: 'hapi-session-1',
            flavor: 'claude',
            workingDirectory: '/tmp/project'
        })

        // The durable rewind intent must survive the reopen: runClaude's
        // reconcilePendingRewind() reads it right after bootstrap and re-arms
        // the native boundary. Dropping it here resumes the un-rewound JSONL
        // tail while the hub transcript stays truncated - permanent drift.
        const updateHandler = sessionClient.updateMetadata.mock.calls[0][0]
        expect(updateHandler(session.metadata)).toEqual(expect.objectContaining({
            claudeSessionId: 'claude-thread-1',
            claudeRewind: {
                targetLocalId: 'local-2',
                truncateFromLocalId: 'local-2',
                keepBoundary: 'keep-boundary-uuid',
                droppedPrompts: ['prompt-uuid-2']
            }
        }))
    })

    it('preserves externalRefs when bootstrap rebuild omits them', async () => {
        const session = createSession()
        const existingMetadata = session.metadata
        if (!existingMetadata) throw new Error('expected test session metadata')
        const externalRefs = [{
            kind: 'github_pr' as const,
            repo: 'tiann/hapi',
            number: 1160,
            url: 'https://github.com/tiann/hapi/pull/1160',
            role: 'primary' as const
        }]
        session.metadata = {
            ...existingMetadata,
            externalRefs
        }
        const sessionClient = { updateMetadata: vi.fn() }
        getSessionMock.mockResolvedValue(session)
        getOrCreateMachineMock.mockResolvedValue({ id: 'machine-1' })
        sessionSyncClientMock.mockReturnValue(sessionClient)
        readSettingsMock.mockResolvedValue({ machineId: 'machine-1' })

        const result = await bootstrapExistingSession({
            sessionId: 'hapi-session-1',
            flavor: 'codex',
            workingDirectory: '/tmp/project'
        })

        expect(result.metadata.externalRefs).toEqual(externalRefs)
        const updateHandler = sessionClient.updateMetadata.mock.calls[0][0]
        expect(updateHandler(session.metadata).externalRefs).toEqual(externalRefs)
    })

    it('lets metadataOverrides replace or clear externalRefs on bootstrap', async () => {
        const session = createSession()
        const existingMetadata = session.metadata
        if (!existingMetadata) throw new Error('expected test session metadata')
        session.metadata = {
            ...existingMetadata,
            externalRefs: [{
                kind: 'github_pr',
                repo: 'tiann/hapi',
                number: 1160,
                url: 'https://github.com/tiann/hapi/pull/1160',
                role: 'primary'
            }]
        }
        const replacement = [{
            kind: 'github_pr' as const,
            repo: 'owner/other',
            number: 9,
            url: 'https://github.com/owner/other/pull/9',
            role: 'primary' as const
        }]
        const sessionClient = { updateMetadata: vi.fn() }
        getSessionMock.mockResolvedValue(session)
        getOrCreateMachineMock.mockResolvedValue({ id: 'machine-1' })
        sessionSyncClientMock.mockReturnValue(sessionClient)
        readSettingsMock.mockResolvedValue({ machineId: 'machine-1' })

        const replaced = await bootstrapExistingSession({
            sessionId: 'hapi-session-1',
            flavor: 'codex',
            workingDirectory: '/tmp/project',
            metadataOverrides: { externalRefs: replacement }
        })
        expect(replaced.metadata.externalRefs).toEqual(replacement)

        const cleared = await bootstrapExistingSession({
            sessionId: 'hapi-session-1',
            flavor: 'codex',
            workingDirectory: '/tmp/project',
            metadataOverrides: { externalRefs: [] }
        })
        expect(cleared.metadata.externalRefs).toEqual([])
    })

    it('clears stale history capabilities before reporting a Codex session as started', async () => {
        const session = createSession()
        const existingMetadata = session.metadata
        if (!existingMetadata) throw new Error('expected test session metadata')

        session.metadata = {
            ...existingMetadata,
            capabilities: {
                terminal: true,
                conversationHistory: { forkCurrent: true }
            }
        }
        let releaseMetadataFlush: (() => void) | undefined
        let resolveMetadataFlushStarted: (() => void) | undefined
        const metadataFlushStarted = new Promise<void>((resolve) => {
            resolveMetadataFlushStarted = resolve
        })
        const sessionClient = {
            updateMetadata: vi.fn(),
            flushMetadata: vi.fn(async () => {
                resolveMetadataFlushStarted?.()
                await new Promise<void>((resolve) => {
                    releaseMetadataFlush = resolve
                })
                return true
            })
        }
        getSessionMock.mockResolvedValue(session)
        getOrCreateMachineMock.mockResolvedValue({ id: 'machine-1' })
        sessionSyncClientMock.mockReturnValue(sessionClient)
        readSettingsMock.mockResolvedValue({ machineId: 'machine-1' })

        const bootstrapPromise = bootstrapExistingSession({
            sessionId: 'hapi-session-1',
            flavor: 'codex',
            workingDirectory: '/tmp/project',
            metadataOverrides: {
                capabilities: {
                    terminal: true,
                    conversationHistory: undefined
                }
            },
            requireMetadataFlush: metadata => Boolean(metadata?.capabilities?.conversationHistory)
        })
        await metadataFlushStarted
        expect(notifyRunnerSessionStartedMock).not.toHaveBeenCalled()
        releaseMetadataFlush!()
        const result = await bootstrapPromise

        expect(result.metadata.capabilities).toEqual({ terminal: true })
        const updateHandler = sessionClient.updateMetadata.mock.calls[0][0]
        expect(updateHandler(session.metadata).capabilities).toEqual({ terminal: true })
        expect(sessionClient.flushMetadata).toHaveBeenCalledOnce()
        expect(notifyRunnerSessionStartedMock).toHaveBeenCalledWith(
            'hapi-session-1',
            expect.objectContaining({
                capabilities: { terminal: true }
            })
        )
    })

    it('advertises remote terminal capability in session metadata', () => {
        const metadata = buildSessionMetadata({
            flavor: 'codex',
            startedBy: 'terminal',
            workingDirectory: '/tmp/project',
            machineId: 'machine-1',
            now: 123
        })

        expect(metadata.capabilities?.terminal).toBe(true)
    })

    it('reports the start marker of its own process next to hostPid', () => {
        // The runner compares this against the live PID before adopting an
        // untracked webhook, so a reused PID is never pinned to this session.
        getProcessStartMarkerMock.mockReturnValueOnce('Mon Sep 28 10:00:00 2026')

        const metadata = buildSessionMetadata({
            flavor: 'claude',
            startedBy: 'runner',
            workingDirectory: '/tmp/project',
            machineId: 'machine-1',
            now: 123
        })

        expect(getProcessStartMarkerMock).toHaveBeenCalledWith(process.pid)
        expect(metadata.hostPid).toBe(process.pid)
        expect(metadata.hostStartMarker).toBe('Mon Sep 28 10:00:00 2026')
    })

    it('omits the start marker when the platform probe fails', () => {
        // null from the probe must not reach the hub as a null string.
        getProcessStartMarkerMock.mockReturnValueOnce(null)

        const metadata = buildSessionMetadata({
            flavor: 'claude',
            startedBy: 'runner',
            workingDirectory: '/tmp/project',
            machineId: 'machine-1',
            now: 123
        })

        expect(metadata.hostStartMarker).toBeUndefined()
    })

    it('does not probe the start marker for terminal sessions', () => {
        // The runner only reads the marker of runner-started sessions; the
        // probe is a synchronous process spawn (PowerShell on Windows) that a
        // terminal start must not pay for.
        const metadata = buildSessionMetadata({
            flavor: 'cursor',
            startedBy: 'terminal',
            workingDirectory: '/tmp/project',
            machineId: 'machine-1',
            now: 123
        })

        expect(getProcessStartMarkerMock).not.toHaveBeenCalled()
        expect(metadata.hostPid).toBe(process.pid)
        expect(metadata).not.toHaveProperty('hostStartMarker')
    })

    it('records the realpath of the working directory as canonicalProjectPath', () => {
        // os.tmpdir() always exists, so realpath succeeds for real.
        const realDir = os.tmpdir()
        const metadata = buildSessionMetadata({
            flavor: 'claude',
            startedBy: 'terminal',
            workingDirectory: realDir,
            machineId: 'machine-1',
            now: 123
        })

        expect(metadata.canonicalProjectPath).toBeDefined()
        expect(metadata.canonicalProjectPath).toBe(realpathSync(realDir))
    })

    it('omits canonicalProjectPath when the directory cannot be realpathed', () => {
        const missingDir = `${os.tmpdir()}/hapi-sessionFactory-test-missing-${randomUUID()}`
        const metadata = buildSessionMetadata({
            flavor: 'claude',
            startedBy: 'terminal',
            workingDirectory: missingDir,
            machineId: 'machine-1',
            now: 123
        })

        expect(metadata).not.toHaveProperty('canonicalProjectPath')
    })

    it('prefers worktree.basePath over workingDirectory when realpathing for canonicalProjectPath', () => {
        const realBase = os.tmpdir()
        // workingDirectory must actually be inside the worktree for its
        // basePath to be trusted (resolveProjectCanonicalPath's containment
        // check) — the normal case for invoking the CLI from within a
        // worktree checkout.
        const worktreeCheckout = mkdtempSync(join(realBase, 'hapi-sessionFactory-worktree-env-'))
        const worktreeEnvKeys = [
            'HAPI_WORKTREE_BASE_PATH',
            'HAPI_WORKTREE_BRANCH',
            'HAPI_WORKTREE_NAME',
            'HAPI_WORKTREE_PATH',
            'HAPI_WORKTREE_CREATED_AT'
        ] as const
        const originalEnv = Object.fromEntries(worktreeEnvKeys.map((key) => [key, process.env[key]]))
        process.env.HAPI_WORKTREE_BASE_PATH = realBase
        process.env.HAPI_WORKTREE_BRANCH = 'feat'
        process.env.HAPI_WORKTREE_NAME = 'feat-worktree'
        process.env.HAPI_WORKTREE_PATH = worktreeCheckout
        process.env.HAPI_WORKTREE_CREATED_AT = '123'
        try {
            const metadata = buildSessionMetadata({
                flavor: 'claude',
                startedBy: 'terminal',
                workingDirectory: worktreeCheckout,
                machineId: 'machine-1',
                now: 123
            })

            expect(metadata.canonicalProjectPath).toBe(realpathSync(realBase))
            expect(metadata.canonicalProjectPath).not.toBe(realpathSync(worktreeCheckout))
        } finally {
            rmSync(worktreeCheckout, { recursive: true, force: true })
            for (const key of worktreeEnvKeys) {
                const value = originalEnv[key]
                if (value === undefined) delete process.env[key]
                else process.env[key] = value
            }
        }
    })

    it('falls back to workingDirectory when the detected worktree does not contain it', () => {
        // readWorktreeEnv() probes this process's own invoked cwd / env vars,
        // which is not guaranteed to be the directory a given bootstrap call
        // is actually about (e.g. attaching a Codex thread passes that
        // thread's own cwd). A worktree that does not contain
        // workingDirectory must not be trusted as its basis.
        const realBase = os.tmpdir()
        const unrelatedWorktreeCheckout = mkdtempSync(join(realBase, 'hapi-sessionFactory-worktree-unrelated-'))
        const attachedWorkingDirectory = mkdtempSync(join(realBase, 'hapi-sessionFactory-attached-cwd-'))
        const worktreeEnvKeys = [
            'HAPI_WORKTREE_BASE_PATH',
            'HAPI_WORKTREE_BRANCH',
            'HAPI_WORKTREE_NAME',
            'HAPI_WORKTREE_PATH',
            'HAPI_WORKTREE_CREATED_AT'
        ] as const
        const originalEnv = Object.fromEntries(worktreeEnvKeys.map((key) => [key, process.env[key]]))
        process.env.HAPI_WORKTREE_BASE_PATH = realBase
        process.env.HAPI_WORKTREE_BRANCH = 'feat'
        process.env.HAPI_WORKTREE_NAME = 'feat-worktree'
        process.env.HAPI_WORKTREE_PATH = unrelatedWorktreeCheckout
        process.env.HAPI_WORKTREE_CREATED_AT = '123'
        try {
            const metadata = buildSessionMetadata({
                flavor: 'codex',
                startedBy: 'terminal',
                workingDirectory: attachedWorkingDirectory,
                machineId: 'machine-1',
                now: 123
            })

            expect(metadata.canonicalProjectPath).toBe(realpathSync(attachedWorkingDirectory))
            expect(metadata.canonicalProjectPath).not.toBe(realpathSync(realBase))
        } finally {
            rmSync(unrelatedWorktreeCheckout, { recursive: true, force: true })
            rmSync(attachedWorkingDirectory, { recursive: true, force: true })
            for (const key of worktreeEnvKeys) {
                const value = originalEnv[key]
                if (value === undefined) delete process.env[key]
                else process.env[key] = value
            }
        }
    })

    it('drops a native-id confirmation while preserving the resume token on reopen', async () => {
        const session = createSession()
        session.metadata = {
            ...session.metadata!,
            flavor: 'dsh',
            dshSessionId: 'dsh-thread-1',
            dshConfirmedNativeId: { machineId: 'machine-1', sessionId: 'dsh-thread-1' }
        }
        const sessionClient = {
            updateMetadata: vi.fn(),
            flushMetadata: vi.fn(async () => true)
        }
        getSessionMock.mockResolvedValue(session)
        getOrCreateMachineMock.mockResolvedValue({ id: 'machine-1' })
        sessionSyncClientMock.mockReturnValue(sessionClient)
        readSettingsMock.mockResolvedValue({ machineId: 'machine-1' })

        const result = await bootstrapExistingSession({
            sessionId: session.id,
            flavor: 'dsh',
            workingDirectory: '/tmp/project',
            metadataOverrides: {
                dshConfirmedNativeId: { machineId: 'machine-1', sessionId: 'dsh-thread-1' }
            }
        })

        expect(result.metadata.dshSessionId).toBe('dsh-thread-1')
        expect('dshConfirmedNativeId' in result.metadata).toBe(false)
        const updateHandler = sessionClient.updateMetadata.mock.calls[0][0]
        expect('dshConfirmedNativeId' in updateHandler(session.metadata)).toBe(false)
    })

    it('strips a confirmation injected through metadataOverrides on a fresh bootstrap', () => {
        const metadata = buildSessionMetadata({
            flavor: 'dsh',
            startedBy: 'terminal',
            workingDirectory: '/tmp/project',
            machineId: 'machine-1',
            metadataOverrides: {
                dshConfirmedNativeId: { machineId: 'machine-1', sessionId: 'dsh-thread-1' }
            }
        })

        expect(metadata.dshSessionId).toBeUndefined()
        expect('dshConfirmedNativeId' in metadata).toBe(false)
    })

    it('waits for the metadata flush when required and fails closed when it does not ACK', async () => {
        const session = createSession()
        session.metadata = {
            ...session.metadata!,
            dshConfirmedNativeId: { machineId: 'machine-1', sessionId: 'dsh-thread-1' }
        }
        const sessionClient = {
            updateMetadata: vi.fn(),
            flushMetadata: vi.fn(async () => false)
        }
        getSessionMock.mockResolvedValue(session)
        getOrCreateMachineMock.mockResolvedValue({ id: 'machine-1' })
        sessionSyncClientMock.mockReturnValue(sessionClient)
        readSettingsMock.mockResolvedValue({ machineId: 'machine-1' })

        await expect(bootstrapExistingSession({
            sessionId: session.id,
            flavor: 'dsh',
            workingDirectory: '/tmp/project',
            requireMetadataFlush: (metadata) => metadata?.dshConfirmedNativeId !== undefined
        })).rejects.toThrow('Unable to persist existing-session metadata')
        expect(sessionClient.flushMetadata).toHaveBeenCalledOnce()
    })
})

describe('bootstrapLazySession', () => {
    beforeEach(() => {
        getOrCreateSessionMock.mockReset()
        getOrCreateMachineMock.mockReset()
        sessionSyncClientMock.mockReset()
        notifyRunnerSessionStartedMock.mockClear()
        readSettingsMock.mockReset()
        delete process.env[HAPI_SESSION_ID_ENV]
    })

    it('does not export HAPI_SESSION_ID until the hub row is materialized', async () => {
        const pendingClient = { isPending: () => true }
        sessionSyncClientMock.mockReturnValue(pendingClient)
        readSettingsMock.mockResolvedValue({ machineId: 'machine-1' })

        const result = await bootstrapLazySession({
            flavor: 'codex',
            startedBy: 'terminal',
            workingDirectory: '/tmp/project',
            agentState: { controlledByUser: false }
        })

        expect(process.env[HAPI_SESSION_ID_ENV]).toBeUndefined()
        expect(result.sessionInfo.id).toMatch(/^[0-9a-f-]{36}$/)

        const [, options] = sessionSyncClientMock.mock.calls[0]
        const materialized = createSession()
        materialized.id = result.sessionInfo.id
        options.onMaterialized(materialized, {
            metadata: result.metadata,
            agentState: { controlledByUser: false }
        })

        expect(process.env[HAPI_SESSION_ID_ENV]).toBe(result.sessionInfo.id)
    })

    it('does not persist a machine or session until materialization', async () => {
        const pendingClient = { isPending: () => true }
        sessionSyncClientMock.mockReturnValue(pendingClient)
        readSettingsMock.mockResolvedValue({ machineId: 'machine-1' })

        const result = await bootstrapLazySession({
            flavor: 'codex',
            startedBy: 'terminal',
            workingDirectory: '/tmp/project',
            agentState: { controlledByUser: false }
        })

        expect(result.session).toBe(pendingClient)
        expect(getOrCreateMachineMock).not.toHaveBeenCalled()
        expect(getOrCreateSessionMock).not.toHaveBeenCalled()
        expect(notifyRunnerSessionStartedMock).not.toHaveBeenCalled()

        const [provisional, options] = sessionSyncClientMock.mock.calls[0]
        expect(provisional.id).toMatch(/^[0-9a-f-]{36}$/)
        expect(provisional.metadata).toEqual(expect.objectContaining({
            machineId: 'machine-1',
            path: '/tmp/project',
            flavor: 'codex'
        }))

        const materialized = createSession()
        materialized.id = provisional.id
        getOrCreateSessionMock.mockResolvedValue(materialized)
        const snapshot = {
            metadata: {
                ...provisional.metadata,
                codexSessionId: 'codex-thread-1'
            },
            agentState: { controlledByUser: true }
        }
        await options.materialize(snapshot, new AbortController().signal)

        expect(getOrCreateSessionMock).toHaveBeenCalledWith(expect.objectContaining({
            id: provisional.id,
            metadata: snapshot.metadata,
            state: snapshot.agentState,
            timeoutMs: 10_000,
            machine: expect.objectContaining({ id: 'machine-1' })
        }))

        options.onMaterialized(materialized, snapshot)
        expect(notifyRunnerSessionStartedMock).toHaveBeenCalledWith(
            provisional.id,
            expect.objectContaining({ codexSessionId: 'codex-thread-1' })
        )
    })
})

describe('bootstrapSession HAPI_SESSION_ID export', () => {
    beforeEach(() => {
        getOrCreateSessionMock.mockReset()
        getOrCreateMachineMock.mockReset()
        sessionSyncClientMock.mockReset()
        notifyRunnerSessionStartedMock.mockClear()
        readSettingsMock.mockReset()
        delete process.env[HAPI_SESSION_ID_ENV]
    })

    it('exports the hub session id so spawned agents inherit it', async () => {
        const session = createSession()
        session.id = 'hub-session-42'
        getOrCreateSessionMock.mockResolvedValue(session)
        getOrCreateMachineMock.mockResolvedValue({ id: 'machine-1' })
        sessionSyncClientMock.mockReturnValue({ isPending: () => false })
        readSettingsMock.mockResolvedValue({ machineId: 'machine-1' })

        const result = await bootstrapSession({
            flavor: 'claude',
            workingDirectory: '/tmp/project'
        })

        expect(result.sessionInfo.id).toBe('hub-session-42')
        expect(process.env[HAPI_SESSION_ID_ENV]).toBe('hub-session-42')
    })

    it('passes reservedSessionId as getOrCreateSession id (adopt-stub, #1911)', async () => {
        const session = createSession()
        session.id = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
        getOrCreateSessionMock.mockResolvedValue(session)
        getOrCreateMachineMock.mockResolvedValue({ id: 'machine-1' })
        sessionSyncClientMock.mockReturnValue({ isPending: () => false })
        readSettingsMock.mockResolvedValue({ machineId: 'machine-1' })

        const result = await bootstrapSession({
            flavor: 'claude',
            workingDirectory: '/tmp/project',
            reservedSessionId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
        })

        expect(getOrCreateSessionMock).toHaveBeenCalledWith(
            expect.objectContaining({
                id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
                adopt: true,
            })
        )
        expect(result.sessionInfo.id).toBe('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee')
    })

    it('does not bind non-UUID reservedSessionId (reap stamp only; hub rejects non-uuid id)', async () => {
        const session = createSession()
        session.id = 'minted-hub-id'
        getOrCreateSessionMock.mockResolvedValue(session)
        getOrCreateMachineMock.mockResolvedValue({ id: 'machine-1' })
        sessionSyncClientMock.mockReturnValue({ isPending: () => false })
        readSettingsMock.mockResolvedValue({ machineId: 'machine-1' })

        await bootstrapSession({
            flavor: 'claude',
            workingDirectory: '/tmp/project',
            reservedSessionId: 'spawned-test-456'
        })

        expect(getOrCreateSessionMock).toHaveBeenCalledWith(
            expect.not.objectContaining({ id: expect.anything() })
        )
        // Call args should omit `id` entirely:
        const call = getOrCreateSessionMock.mock.calls[0][0] as { id?: string }
        expect(call.id).toBeUndefined()
    })

    it('throws when hub returns a different id than reservedSessionId', async () => {
        const session = createSession()
        session.id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
        getOrCreateSessionMock.mockResolvedValue(session)
        getOrCreateMachineMock.mockResolvedValue({ id: 'machine-1' })
        sessionSyncClientMock.mockReturnValue({ isPending: () => false })
        readSettingsMock.mockResolvedValue({ machineId: 'machine-1' })

        await expect(bootstrapSession({
            flavor: 'claude',
            workingDirectory: '/tmp/project',
            reservedSessionId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
        })).rejects.toThrow(/unexpected session id/)
    })
})

describe('buildMachineMetadata runner-only capabilities', () => {
    const originalSupervised = process.env.HAPI_RUNNER_SUPERVISED

    afterEach(() => {
        if (originalSupervised === undefined) {
            delete process.env.HAPI_RUNNER_SUPERVISED
        } else {
            process.env.HAPI_RUNNER_SUPERVISED = originalSupervised
        }
    })

    it('omits machine RPC capabilities for terminal bootstrap metadata', () => {
        delete process.env.HAPI_RUNNER_SUPERVISED
        const metadata = buildMachineMetadata()
        expect(metadata.capabilities).toBeUndefined()
        expect(metadata.startedCliMtimeMs).toBeUndefined()
        expect(metadata.installedCliMtimeMs).toBeUndefined()
        expect(metadata.supervisedRestart).toBeUndefined()
    })

    it('advertises capabilities and supervisedRestart only for asRunner', () => {
        process.env.HAPI_RUNNER_SUPERVISED = '1'
        const metadata = buildMachineMetadata({ asRunner: true, startedCliMtimeMs: 42 })
        expect(metadata.capabilities).toEqual(expect.arrayContaining(['cursor-chat-store-status', 'stop-runner', 'workspace-file-access']))
        expect(metadata.startedCliMtimeMs).toBe(42)
        expect(metadata.installedCliMtimeMs).toBe(1_700_000_000_000)
        expect(metadata.supervisedRestart).toBe(true)
    })

    it('always sends supervisedRestart boolean for asRunner so sticky true can clear', () => {
        delete process.env.HAPI_RUNNER_SUPERVISED
        const metadata = buildMachineMetadata({ asRunner: true })
        expect(metadata.capabilities).toEqual(expect.arrayContaining(['stop-runner']))
        expect(metadata.supervisedRestart).toBe(false)
    })
})
