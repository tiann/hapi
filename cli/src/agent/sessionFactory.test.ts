import os from 'node:os'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Session } from '@/api/types'
import { minimalGitEnv } from '@/utils/worktreeEnv'

// Matches cli/src/utils/isLinkedGitWorktree.test.ts's helper: a real repo and
// a real linked worktree are the only way to exercise
// discoverGitCommonDir (it shells out to git directly), not env vars.
//
// Deliberately not `...process.env`: an ambient GIT_DIR/GIT_WORK_TREE/
// GIT_COMMON_DIR/GIT_OBJECT_DIRECTORY/GIT_INDEX_FILE (left over from a
// filter-branch, bisect, or rebase in the shell these tests run in) would
// redirect `git init`/`add`/`commit` away from the test's own tempdir and
// into whatever repository that variable names — confirmed by direct
// repro, exporting GIT_DIR before running this suite made every `git add`
// in it fail outright rather than touch the tempdir. Reuses the same
// `minimalGitEnv()` allowlist production uses, rather than a hand-rolled
// `PATH`/`HOME`-only subset: an earlier version of this fix inlined just
// those two keys in four separate test files, which is exactly how a
// future git-spawning test would copy a fifth variant missing the same
// Windows keys (`USERPROFILE`/`SystemRoot`/etc.) that subset silently
// dropped — one shared, exported allowlist instead.
//
// `minimalGitEnv()` forwards `GIT_CONFIG_GLOBAL`/`GIT_CONFIG_SYSTEM` on
// purpose for production's identity-resolution probe (see its own doc
// comment), but that's the wrong default for *this* helper's job, which is
// only to set up a throwaway fixture repo: forwarding them here would let
// the developer's or CI runner's real git config (hooks, signing,
// `init.defaultBranch`, ...) influence the fixture, making it depend on
// whatever machine runs the suite. Overridden to `/dev/null` below so the
// fixture itself stays hermetic; the actual `discoverGitCommonDir` call
// under test builds its own fresh `minimalGitEnv()` separately and is
// unaffected.
function git(cwd: string, args: string[]): void {
    execFileSync('git', args, {
        cwd,
        stdio: ['ignore', 'ignore', 'pipe'],
        env: {
            ...minimalGitEnv(),
            GIT_CONFIG_GLOBAL: '/dev/null',
            GIT_CONFIG_SYSTEM: '/dev/null',
            GIT_AUTHOR_NAME: 'test',
            GIT_AUTHOR_EMAIL: 'test@example.com',
            GIT_COMMITTER_NAME: 'test',
            GIT_COMMITTER_EMAIL: 'test@example.com'
        }
    })
}

function initGitRepo(dir: string): void {
    git(dir, ['init', '-q'])
    writeFileSync(join(dir, 'README'), 'x\n')
    git(dir, ['add', 'README'])
    git(dir, ['commit', '-q', '-m', 'init'])
}

const {
    getSessionMock,
    getOrCreateSessionMock,
    getOrCreateMachineMock,
    prepareSessionForLocalResumeMock,
    sessionSyncClientMock,
    notifyRunnerSessionStartedMock,
    readSettingsMock,
    getProcessStartMarkerMock
} = vi.hoisted(() => ({
    getSessionMock: vi.fn(),
    getOrCreateSessionMock: vi.fn(),
    getOrCreateMachineMock: vi.fn(),
    prepareSessionForLocalResumeMock: vi.fn(async (_sessionId: string) => {}),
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
            prepareSessionForLocalResume: prepareSessionForLocalResumeMock,
            sessionSyncClient: sessionSyncClientMock
        })
    }
}))

vi.mock('@/runner/controlClient', () => ({
    notifyRunnerSessionStarted: notifyRunnerSessionStartedMock,
    getInstalledCliMtimeMs: () => 1_700_000_000_000,
    startedCliMtimeMs: 1_600_000_000_000,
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
        prepareSessionForLocalResumeMock.mockClear()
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

    it('refuses to reopen a Grok chat whose command is missing before reporting it started', async () => {
        const session = createSession()
        session.metadata = { ...session.metadata!, flavor: 'grok', grokCommand: 'cursor-agent' }
        getSessionMock.mockResolvedValue(session)
        getOrCreateMachineMock.mockResolvedValue({ id: 'machine-1' })
        readSettingsMock.mockResolvedValue({ machineId: 'machine-1' })
        vi.stubEnv('PATH', '')
        try {
            await expect(bootstrapExistingSession({ sessionId: session.id, flavor: 'grok', workingDirectory: '/tmp/project' }))
                .rejects.toThrow('"cursor-agent" is not installed')
        } finally { vi.unstubAllEnvs() }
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

    it('recomputes canonicalProjectKey by rediscovering updated.path\'s own repo identity via git, ignoring whatever worktree the old session had stored', async () => {
        // A real repo with a real linked worktree: resuming from inside that
        // worktree must resolve to the repo's own git-common-dir identity,
        // not to whatever unrelated worktree the old session's metadata
        // happened to store — discoverGitCommonDir never consults that
        // stored value, only the live directory it's given.
        const repoRoot = mkdtempSync(join(os.tmpdir(), 'hapi-sessionFactory-reopen-repo-'))
        const worktreeContainer = mkdtempSync(join(os.tmpdir(), 'hapi-sessionFactory-reopen-wt-container-'))
        const unrelatedOldBase = mkdtempSync(join(os.tmpdir(), 'hapi-sessionFactory-reopen-old-base-'))
        try {
            initGitRepo(repoRoot)
            const worktreeDir = join(worktreeContainer, 'feat')
            git(repoRoot, ['worktree', 'add', '-b', 'feat', worktreeDir])

            const session = createSession()
            session.metadata = {
                ...session.metadata!,
                worktree: { basePath: unrelatedOldBase, worktreePath: unrelatedOldBase, branch: 'old', name: 'old' }
            }
            const sessionClient = { updateMetadata: vi.fn() }
            getSessionMock.mockResolvedValue(session)
            getOrCreateMachineMock.mockResolvedValue({ id: 'machine-1' })
            sessionSyncClientMock.mockReturnValue(sessionClient)
            readSettingsMock.mockResolvedValue({ machineId: 'machine-1' })

            const result = await bootstrapExistingSession({
                sessionId: 'hapi-session-1',
                flavor: 'claude',
                workingDirectory: worktreeDir
            })

            expect(result.metadata.canonicalProjectKey).toBe(realpathSync(join(repoRoot, '.git')))
            expect(result.metadata.canonicalProjectKey).not.toBe(realpathSync(unrelatedOldBase))
            expect(result.metadata.canonicalProjectKey).not.toBe(realpathSync(worktreeDir))
        } finally {
            rmSync(repoRoot, { recursive: true, force: true })
            rmSync(worktreeContainer, { recursive: true, force: true })
            rmSync(unrelatedOldBase, { recursive: true, force: true })
        }
    })

    it('omits canonicalProjectKey on reopen when the resumed directory no longer exists', async () => {
        const session = createSession()
        const missingWorkingDirectory = `${os.tmpdir()}/hapi-sessionFactory-reopen-missing-${randomUUID()}`
        const sessionClient = { updateMetadata: vi.fn() }
        getSessionMock.mockResolvedValue(session)
        getOrCreateMachineMock.mockResolvedValue({ id: 'machine-1' })
        sessionSyncClientMock.mockReturnValue(sessionClient)
        readSettingsMock.mockResolvedValue({ machineId: 'machine-1' })

        const result = await bootstrapExistingSession({
            sessionId: 'hapi-session-1',
            flavor: 'claude',
            workingDirectory: missingWorkingDirectory
        })

        expect(result.metadata).not.toHaveProperty('canonicalProjectKey')
    })

    it('ignores the old session\'s stored worktree entirely when it describes a plain, non-git directory', async () => {
        // The old worktree's own worktreePath equals this resume's
        // workingDirectory exactly — the one shape a path-containment check
        // (an earlier, rejected design for this fix) would have accepted as
        // "relevant" even though workingDirectory isn't a git repo at all.
        // Rediscovering fresh via git means there's nothing to accept: it
        // just finds no worktree, and omits the key (changed by design, not
        // because this assertion was in the way — the field is deliberately
        // git-repository-only now, see resolveProjectCanonicalKey's doc
        // comment), rather than falling back to workingDirectory itself.
        // Fenced the same way as the sibling tests above, since
        // liveWorkingDirectory is mkdtemp'd under os.tmpdir() too and has
        // the identical TMPDIR-inside-a-checkout fragility.
        const oldWorktreeBase = mkdtempSync(join(os.tmpdir(), 'hapi-sessionFactory-reopen-nongit-old-base-'))
        const liveWorkingDirectory = mkdtempSync(join(os.tmpdir(), 'hapi-sessionFactory-reopen-nongit-cwd-'))
        const originalCeiling = process.env.GIT_CEILING_DIRECTORIES
        process.env.GIT_CEILING_DIRECTORIES = dirname(liveWorkingDirectory)
        try {
            const session = createSession()
            session.metadata = {
                ...session.metadata!,
                worktree: { basePath: oldWorktreeBase, worktreePath: liveWorkingDirectory, branch: 'feat', name: 'feat' }
            }
            const sessionClient = { updateMetadata: vi.fn() }
            getSessionMock.mockResolvedValue(session)
            getOrCreateMachineMock.mockResolvedValue({ id: 'machine-1' })
            sessionSyncClientMock.mockReturnValue(sessionClient)
            readSettingsMock.mockResolvedValue({ machineId: 'machine-1' })

            const result = await bootstrapExistingSession({
                sessionId: 'hapi-session-1',
                flavor: 'codex',
                workingDirectory: liveWorkingDirectory
            })

            expect('canonicalProjectKey' in result.metadata).toBe(false)
        } finally {
            rmSync(oldWorktreeBase, { recursive: true, force: true })
            rmSync(liveWorkingDirectory, { recursive: true, force: true })
            if (originalCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES
            else process.env.GIT_CEILING_DIRECTORIES = originalCeiling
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

    it.each([
        { announce: true, active: false, isAnnounced: true },
        { announce: true, active: true, isAnnounced: false },
        { announce: false, active: false, isAnnounced: false }
    ])('announces a session to the hub (announce: $announce, active: $active): $isAnnounced', async ({ announce, active, isAnnounced }) => {
        getSessionMock.mockResolvedValue({ ...createSession(), active })
        getOrCreateMachineMock.mockResolvedValue({ id: 'machine-1' })
        sessionSyncClientMock.mockReturnValue({ updateMetadata: vi.fn() })
        readSettingsMock.mockResolvedValue({ machineId: 'machine-1' })
        await bootstrapExistingSession({ sessionId: 'hapi-session-1', flavor: 'codex', workingDirectory: '/tmp/project', announce })
        expect(prepareSessionForLocalResumeMock.mock.calls).toEqual(isAnnounced ? [['hapi-session-1']] : [])
    })

    it('does not open a session next to the hub, which is reopening it', async () => {
        getSessionMock.mockResolvedValue(createSession())
        getOrCreateMachineMock.mockResolvedValue({ id: 'machine-1' })
        readSettingsMock.mockResolvedValue({ machineId: 'machine-1' })
        prepareSessionForLocalResumeMock.mockRejectedValueOnce(new Error('Session is being reopened right now'))
        await expect(bootstrapExistingSession({ sessionId: 'hapi-session-1', flavor: 'codex', workingDirectory: '/tmp/project', announce: true }))
            .rejects.toThrow('being reopened')
        expect(sessionSyncClientMock).not.toHaveBeenCalled()
        expect(notifyRunnerSessionStartedMock).not.toHaveBeenCalled()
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
            grokCommand: 'agent',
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
            grokCommand: 'agent',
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

    it('preserves the awaiting-transcript flag when reopening a fresh Claude session', async () => {
        const session = createSession()
        const existingMetadata = session.metadata
        if (!existingMetadata) throw new Error('expected test session metadata')

        session.metadata = {
            ...existingMetadata,
            flavor: 'claude',
            claudeSessionId: 'c66b46bc-7647-491a-9cd4-06ba640b9910',
            claudeAwaitingTranscript: true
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
            flavor: 'claude',
            workingDirectory: '/tmp/project'
        })

        expect(result.metadata.claudeAwaitingTranscript).toBe(true)
        expect(result.metadata.claudeSessionId).toBe('c66b46bc-7647-491a-9cd4-06ba640b9910')
        const updateHandler = sessionClient.updateMetadata.mock.calls[0][0]
        expect(updateHandler(session.metadata).claudeAwaitingTranscript).toBe(true)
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
        expect(metadata.startedCliMtimeMs).toBe(1_600_000_000_000)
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

    it('omits canonicalProjectKey for a plain, non-git working directory — the field is deliberately git-repository-only', () => {
        // Changed by design, not because this test was in the way: an
        // earlier version recorded realpath(workingDirectory) here. That
        // broke on a routine workflow — `git init` on an existing working
        // directory is ordinary, not an edge case, and it's a state
        // *change*, not a failure: a session before init got
        // realpath(directory); a session after got the real
        // git-common-dir value. Two present, non-matching keys for the
        // literal same directory, confirmed by direct repro before
        // reverting this. The pre-existing path heuristic groups both
        // sessions today (same `path` either way); this field would have
        // silently un-grouped them the moment someone added version
        // control. The symlink-collapse benefit this fallback bought for
        // plain non-git folders was real but weaker than that cost — see
        // resolveProjectCanonicalKey's own doc comment for the full
        // reasoning. A fresh child of os.tmpdir(), not os.tmpdir() itself:
        // if TMPDIR is ITSELF a checkout root, the probe finds its .git
        // directly — before ever reaching the ceiling fence at the parent,
        // since the ceiling only stops a walk from crossing a boundary, not
        // from finding something already present at the directory it starts
        // from. A fresh, guaranteed-empty child sidesteps that entirely.
        const realDir = mkdtempSync(join(os.tmpdir(), 'hapi-sessionFactory-nongit-'))
        const originalCeiling = process.env.GIT_CEILING_DIRECTORIES
        process.env.GIT_CEILING_DIRECTORIES = dirname(realDir)
        try {
            const metadata = buildSessionMetadata({
                flavor: 'claude',
                startedBy: 'terminal',
                workingDirectory: realDir,
                machineId: 'machine-1',
                now: 123
            })

            expect('canonicalProjectKey' in metadata).toBe(false)
        } finally {
            if (originalCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES
            else process.env.GIT_CEILING_DIRECTORIES = originalCeiling
            rmSync(realDir, { recursive: true, force: true })
        }
    })

    it('omits before git init and resolves a real key after, rather than two present, disagreeing values — the motivating case for this design', () => {
        // The exact scenario that reverted the realpath(directory)
        // fallback: a session in a plain working directory, then a
        // second session in the identical directory after `git init`.
        // Omitting before init (instead of falling back to
        // realpath(directory)) means the pre-existing path heuristic
        // handles this pair correctly — a session with no key compares
        // by path, and both sessions share the identical `path` string
        // regardless of git state. The old fallback design produced two
        // present, non-matching keys here instead (realpath(directory)
        // vs. the real git-common-dir value), which a consumer trusting
        // key equality would read as two different projects even though
        // nothing about the directory's *location* ever changed.
        const dir = mkdtempSync(join(os.tmpdir(), 'hapi-sessionFactory-gitinit-transition-'))
        // If TMPDIR points inside a git checkout (a developer's own machine
        // setup, not anything this test controls), `dir` is nested inside
        // that ancestor repository before `git init` ever runs here — the
        // "omits before init" assertion below would then resolve the
        // ancestor's real key instead of omitting, failing depending on
        // where the box running the suite happens to keep its temp files.
        // Fencing discovery at `dir`'s own parent makes this test's result
        // independent of that: git can't walk past the fence to find an
        // ancestor's .git, but still finds the repo `initGitRepo` creates
        // directly inside `dir` for the second assertion, since that never
        // requires walking up at all.
        const originalCeiling = process.env.GIT_CEILING_DIRECTORIES
        process.env.GIT_CEILING_DIRECTORIES = dirname(dir)
        try {
            const before = buildSessionMetadata({
                flavor: 'claude', startedBy: 'terminal', workingDirectory: dir, machineId: 'machine-1', now: 123
            })
            expect('canonicalProjectKey' in before).toBe(false)

            initGitRepo(dir)

            const after = buildSessionMetadata({
                flavor: 'claude', startedBy: 'terminal', workingDirectory: dir, machineId: 'machine-1', now: 123
            })
            expect(after.canonicalProjectKey).toBe(realpathSync(join(dir, '.git')))
        } finally {
            if (originalCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES
            else process.env.GIT_CEILING_DIRECTORIES = originalCeiling
            rmSync(dir, { recursive: true, force: true })
        }
    })

    it('omits canonicalProjectKey when the directory cannot be realpathed', () => {
        const missingDir = `${os.tmpdir()}/hapi-sessionFactory-test-missing-${randomUUID()}`
        const metadata = buildSessionMetadata({
            flavor: 'claude',
            startedBy: 'terminal',
            workingDirectory: missingDir,
            machineId: 'machine-1',
            now: 123
        })

        expect(metadata).not.toHaveProperty('canonicalProjectKey')
    })

    it('resolves canonicalProjectKey to the repo base for a workingDirectory that is itself a linked git worktree', () => {
        const repoRoot = mkdtempSync(join(os.tmpdir(), 'hapi-sessionFactory-write-repo-'))
        const worktreeContainer = mkdtempSync(join(os.tmpdir(), 'hapi-sessionFactory-write-wt-container-'))
        try {
            initGitRepo(repoRoot)
            const worktreeDir = join(worktreeContainer, 'feat')
            git(repoRoot, ['worktree', 'add', '-b', 'feat', worktreeDir])

            const metadata = buildSessionMetadata({
                flavor: 'claude',
                startedBy: 'terminal',
                workingDirectory: worktreeDir,
                machineId: 'machine-1',
                now: 123
            })

            expect(metadata.canonicalProjectKey).toBe(realpathSync(join(repoRoot, '.git')))
            expect(metadata.canonicalProjectKey).not.toBe(realpathSync(worktreeDir))
        } finally {
            rmSync(repoRoot, { recursive: true, force: true })
            rmSync(worktreeContainer, { recursive: true, force: true })
        }
    })

    it('ignores HAPI_WORKTREE_* env vars entirely when resolving canonicalProjectKey (Codex attach regression)', () => {
        // Attaching a Codex thread passes that thread's own cwd as
        // workingDirectory, which can be a repo the attaching CLI process
        // itself knows nothing about — env vars describing some OTHER
        // worktree (set for this process's own invocation) must never leak
        // into a different directory's canonical path. workingDirectory here
        // is a plain, unrelated directory with no git repo at all, so
        // canonicalProjectKey is omitted entirely (the field is
        // deliberately git-repository-only, changed by design — see
        // resolveProjectCanonicalKey's doc comment); omission by itself
        // already proves nothing leaked, since a leak would have produced
        // a *defined* key derived from the env vars' own paths. Fenced the
        // same way as the sibling "omits before git init" test, since
        // attachedWorkingDirectory is mkdtemp'd under os.tmpdir() too and
        // has the identical TMPDIR-inside-a-checkout fragility.
        const unrelatedWorktreeCheckout = mkdtempSync(join(os.tmpdir(), 'hapi-sessionFactory-write-unrelated-'))
        const attachedWorkingDirectory = mkdtempSync(join(os.tmpdir(), 'hapi-sessionFactory-write-attached-'))
        const worktreeEnvKeys = [
            'HAPI_WORKTREE_BASE_PATH',
            'HAPI_WORKTREE_BRANCH',
            'HAPI_WORKTREE_NAME',
            'HAPI_WORKTREE_PATH',
            'HAPI_WORKTREE_CREATED_AT'
        ] as const
        const originalEnv = Object.fromEntries(worktreeEnvKeys.map((key) => [key, process.env[key]]))
        process.env.HAPI_WORKTREE_BASE_PATH = os.tmpdir()
        process.env.HAPI_WORKTREE_BRANCH = 'feat'
        process.env.HAPI_WORKTREE_NAME = 'feat-worktree'
        process.env.HAPI_WORKTREE_PATH = unrelatedWorktreeCheckout
        process.env.HAPI_WORKTREE_CREATED_AT = '123'
        const originalCeiling = process.env.GIT_CEILING_DIRECTORIES
        process.env.GIT_CEILING_DIRECTORIES = dirname(attachedWorkingDirectory)
        try {
            const metadata = buildSessionMetadata({
                flavor: 'codex',
                startedBy: 'terminal',
                workingDirectory: attachedWorkingDirectory,
                machineId: 'machine-1',
                now: 123
            })

            expect('canonicalProjectKey' in metadata).toBe(false)
        } finally {
            rmSync(unrelatedWorktreeCheckout, { recursive: true, force: true })
            rmSync(attachedWorkingDirectory, { recursive: true, force: true })
            if (originalCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES
            else process.env.GIT_CEILING_DIRECTORIES = originalCeiling
            for (const key of worktreeEnvKeys) {
                const value = originalEnv[key]
                if (value === undefined) delete process.env[key]
                else process.env[key] = value
            }
        }
    })

    it('resolves canonicalProjectKey to a nested independent repo\'s own base, not the outer worktree it sits inside', () => {
        // A directory merely nested inside another repo's worktree is not
        // part of that worktree — git resolves to the nearest enclosing
        // repository, which here is the nested repo itself.
        const outerRepoRoot = mkdtempSync(join(os.tmpdir(), 'hapi-sessionFactory-write-outer-repo-'))
        const outerWorktreeContainer = mkdtempSync(join(os.tmpdir(), 'hapi-sessionFactory-write-outer-wt-'))
        try {
            initGitRepo(outerRepoRoot)
            const outerWorktreeDir = join(outerWorktreeContainer, 'feat')
            git(outerRepoRoot, ['worktree', 'add', '-b', 'feat', outerWorktreeDir])

            const nestedRepoDir = join(outerWorktreeDir, 'vendor', 'unrelated-repo')
            mkdirSync(nestedRepoDir, { recursive: true })
            initGitRepo(nestedRepoDir)

            const metadata = buildSessionMetadata({
                flavor: 'claude',
                startedBy: 'terminal',
                workingDirectory: nestedRepoDir,
                machineId: 'machine-1',
                now: 123
            })

            expect(metadata.canonicalProjectKey).toBe(realpathSync(join(nestedRepoDir, '.git')))
            expect(metadata.canonicalProjectKey).not.toBe(realpathSync(outerRepoRoot))
        } finally {
            rmSync(outerRepoRoot, { recursive: true, force: true })
            rmSync(outerWorktreeContainer, { recursive: true, force: true })
        }
    })

    it('resolves canonicalProjectKey to the identical value for a worktree of a repo and that repo\'s own primary checkout — the actual cross-category case #2978 reported', () => {
        // The operator's two real reported sessions were exactly this
        // shape: one session with no worktree metadata at all (equivalent
        // to buildSessionMetadata's workingDirectory being the plain
        // checkout), one a linked worktree of the same repo. An earlier
        // version of this mechanism branched on "is this a linked
        // worktree", using git-common-dir for the worktree case and a
        // plain realpath(workingDirectory) fallback for the non-worktree
        // case — which fixed every fixture that stayed within one category
        // or the other, but left exactly this cross-category pair one path
        // segment apart (missing the trailing `.git`), reproducing the
        // original bug. Confirmed fixed by direct repro against the real
        // reported directories before this was written, not assumed from
        // the mechanism alone.
        const repoRoot = mkdtempSync(join(os.tmpdir(), 'hapi-sessionFactory-cross-repo-'))
        const worktreeContainer = mkdtempSync(join(os.tmpdir(), 'hapi-sessionFactory-cross-wt-'))
        try {
            initGitRepo(repoRoot)
            const worktreeDir = join(worktreeContainer, 'feat')
            git(repoRoot, ['worktree', 'add', '-b', 'feat', worktreeDir])

            const primaryMetadata = buildSessionMetadata({
                flavor: 'claude', startedBy: 'terminal', workingDirectory: repoRoot, machineId: 'machine-1', now: 123
            })
            const worktreeMetadata = buildSessionMetadata({
                flavor: 'claude', startedBy: 'terminal', workingDirectory: worktreeDir, machineId: 'machine-1', now: 123
            })

            expect(primaryMetadata.canonicalProjectKey).toBeDefined()
            expect(primaryMetadata.canonicalProjectKey).toBe(worktreeMetadata.canonicalProjectKey)
        } finally {
            rmSync(repoRoot, { recursive: true, force: true })
            rmSync(worktreeContainer, { recursive: true, force: true })
        }
    })

    it('resolves canonicalProjectKey to the identical value for the primary checkout and a linked worktree even when the git directory is relocated', () => {
        // git init --separate-git-dir relocates the git directory. An
        // earlier version of this mechanism tried to locate the primary
        // checkout's own *path* in this case and, failing to find a real
        // one (git has no administrative record of the main worktree's
        // location once its git directory moves), omitted the key
        // entirely for the worktree side while the non-worktree side still
        // resolved to something — another way the two sides disagreed.
        // This mechanism never tries to locate a working directory at all,
        // so there is nothing to fail to locate.
        const gitDataDir = mkdtempSync(join(os.tmpdir(), 'hapi-sessionFactory-relocated-gitdata-'))
        const checkoutDir = mkdtempSync(join(os.tmpdir(), 'hapi-sessionFactory-relocated-checkout-'))
        const worktreeContainer = mkdtempSync(join(os.tmpdir(), 'hapi-sessionFactory-relocated-wt-'))
        try {
            git(checkoutDir, ['init', '-q', `--separate-git-dir=${join(gitDataDir, 'repo.git')}`])
            writeFileSync(join(checkoutDir, 'README'), 'x\n')
            git(checkoutDir, ['add', 'README'])
            git(checkoutDir, ['commit', '-q', '-m', 'init'])
            const worktreeDir = join(worktreeContainer, 'feat')
            git(checkoutDir, ['worktree', 'add', '-b', 'feat', worktreeDir])

            const primaryMetadata = buildSessionMetadata({
                flavor: 'claude', startedBy: 'terminal', workingDirectory: checkoutDir, machineId: 'machine-1', now: 123
            })
            const worktreeMetadata = buildSessionMetadata({
                flavor: 'claude', startedBy: 'terminal', workingDirectory: worktreeDir, machineId: 'machine-1', now: 123
            })

            expect(primaryMetadata.canonicalProjectKey).toBeDefined()
            expect(primaryMetadata.canonicalProjectKey).toBe(worktreeMetadata.canonicalProjectKey)
            expect(primaryMetadata.canonicalProjectKey).toBe(realpathSync(join(gitDataDir, 'repo.git')))
        } finally {
            rmSync(gitDataDir, { recursive: true, force: true })
            rmSync(checkoutDir, { recursive: true, force: true })
            rmSync(worktreeContainer, { recursive: true, force: true })
        }
    })

    it.skipIf(process.platform === 'win32')('omits canonicalProjectKey, rather than falling back to a plain realpath, when git-common-dir discovery fails for any reason', () => {
        // A uniform fallback (realpath(workingDirectory) on any probe
        // failure) was tried and reverted: it's safe against *correlated*
        // failures (two sessions hitting the identical failure at once),
        // but not against an *uncorrelated* one — a session that
        // transiently fails this probe would get a fallback key that
        // disagrees with a sibling session of the identical directory that
        // succeeded moments earlier or later and got the true
        // git-common-dir-derived key. Two sessions of literally the same
        // directory would then carry two different, non-matching keys —
        // present-and-wrong by comparison, which a consumer that trusts a
        // present key over the path heuristic (the obvious reading of this
        // field's purpose) would read as two different projects. This
        // simulates the probe failing via a `git` on PATH that fails only
        // `rev-parse --git-common-dir` while `--is-inside-work-tree` still
        // genuinely succeeds.
        const repoRoot = mkdtempSync(join(os.tmpdir(), 'hapi-sessionFactory-probefail-repo-'))
        const fakeGitDir = mkdtempSync(join(os.tmpdir(), 'hapi-sessionFactory-probefail-bin-'))
        const originalPath = process.env.PATH
        try {
            initGitRepo(repoRoot)
            const realGitPath = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()
            const fakeGitPath = join(fakeGitDir, 'git')
            writeFileSync(fakeGitPath, [
                '#!/bin/sh',
                'if [ "$1" = "rev-parse" ] && [ "$2" = "--git-common-dir" ]; then exit 1; fi',
                `exec "${realGitPath}" "$@"`,
                ''
            ].join('\n'))
            execFileSync('chmod', ['755', fakeGitPath])
            process.env.PATH = `${fakeGitDir}:${originalPath}`

            const metadata = buildSessionMetadata({
                flavor: 'claude', startedBy: 'terminal', workingDirectory: repoRoot, machineId: 'machine-1', now: 123
            })

            expect('canonicalProjectKey' in metadata).toBe(false)
        } finally {
            process.env.PATH = originalPath
            rmSync(repoRoot, { recursive: true, force: true })
            rmSync(fakeGitDir, { recursive: true, force: true })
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

    it('computes canonicalProjectKey from a path carried in metadataOverrides, not from workingDirectory', () => {
        // canonicalProjectKey must describe the *final* metadata.path, not
        // whatever directory this bootstrap happened to be invoked with:
        // options.metadataOverrides spreads over `path` in the metadata
        // object, so a caller overriding path must get a key computed from
        // that override — pairing a key from the invocation directory with
        // a path from somewhere else is exactly the present-but-mismatched
        // value this field exists to avoid everywhere else it's computed.
        const overrideRepo = mkdtempSync(join(os.tmpdir(), 'hapi-sessionFactory-override-repo-'))
        try {
            initGitRepo(overrideRepo)

            const metadata = buildSessionMetadata({
                flavor: 'claude',
                startedBy: 'terminal',
                workingDirectory: '/tmp/unrelated-invocation-directory',
                machineId: 'machine-1',
                metadataOverrides: { path: overrideRepo }
            })

            expect(metadata.path).toBe(overrideRepo)
            expect(metadata.canonicalProjectKey).toBe(realpathSync(join(overrideRepo, '.git')))
        } finally {
            rmSync(overrideRepo, { recursive: true, force: true })
        }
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
