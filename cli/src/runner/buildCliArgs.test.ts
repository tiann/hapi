import { describe, it, expect } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildCliArgs, cursorNativeWorktreeAllowed, usesCursorNativeWorktree, classifyRecoveredProcessGeneration, createSpawnDeduplicator, probeRecoveredProcessGeneration, releaseRecoveredSpawnDedupe } from './run'
import { minimalGitEnv } from '@/utils/worktreeEnv'

describe('buildCliArgs', () => {
    it('adds --permission-mode for valid permission mode', () => {
        const args = buildCliArgs('claude', {
            directory: '/tmp',
            permissionMode: 'bypassPermissions',
        })
        expect(args).toContain('--permission-mode')
        expect(args).toContain('bypassPermissions')
        expect(args).not.toContain('--yolo')
    })

    it('passes the Antigravity permission mode chosen at create time', () => {
        const args = buildCliArgs('agy', {
            directory: '/tmp',
            permissionMode: 'plan',
        })
        expect(args.slice(args.indexOf('--permission-mode'), args.indexOf('--permission-mode') + 2))
            .toEqual(['--permission-mode', 'plan'])
        expect(args).not.toContain('--yolo')
    })

    it('ignores invalid permission mode and falls back to --yolo', () => {
        const args = buildCliArgs('claude', {
            directory: '/tmp',
            permissionMode: 'not-a-real-mode',
        }, true)
        expect(args).not.toContain('--permission-mode')
        expect(args).toContain('--yolo')
    })

    it('ignores invalid permission mode without yolo fallback', () => {
        const args = buildCliArgs('claude', {
            directory: '/tmp',
            permissionMode: 'not-a-real-mode',
        })
        expect(args).not.toContain('--permission-mode')
        expect(args).not.toContain('--yolo')
    })

    it('prefers --permission-mode over --yolo when both present', () => {
        const args = buildCliArgs('cursor', {
            directory: '/tmp',
            permissionMode: 'yolo',
        }, true)
        expect(args).toContain('--permission-mode')
        expect(args).toContain('yolo')
        // --yolo flag should NOT be added when --permission-mode is used
        const permIdx = args.indexOf('--permission-mode')
        const yoloIdx = args.indexOf('--yolo')
        expect(yoloIdx).toBe(-1)
    })

    it('throws for the removed gemini agent (no longer launchable)', () => {
        expect(() => buildCliArgs('gemini', { directory: '/tmp' })).toThrow(/no longer supported/)
    })

    it('adds --yolo when no permissionMode and yolo is true', () => {
        const args = buildCliArgs('claude', {
            directory: '/tmp',
        }, true)
        expect(args).toContain('--yolo')
        expect(args).not.toContain('--permission-mode')
    })

    it('passes --model through for opencode (mid-session model change support)', () => {
        const args = buildCliArgs('opencode', {
            directory: '/tmp',
            model: 'ollama/exaone:4.5-33b-q8',
        })
        expect(args).toContain('--model')
        expect(args).toContain('ollama/exaone:4.5-33b-q8')
    })



    it('passes --model-reasoning-effort through for opencode', () => {
        const args = buildCliArgs('opencode', {
            directory: '/tmp',
            modelReasoningEffort: 'high',
        })
        expect(args).toContain('--model-reasoning-effort')
        expect(args).toContain('high')
    })

    it('passes --service-tier through for codex (resume preserves Fast/Standard)', () => {
        const args = buildCliArgs('codex', {
            directory: '/tmp',
            serviceTier: 'fast',
        })
        expect(args).toContain('--service-tier')
        expect(args).toContain('fast')
    })

    it('passes --collaboration-mode through for codex Plan mode', () => {
        const args = buildCliArgs('codex', {
            directory: '/tmp',
            collaborationMode: 'plan',
        })
        expect(args).toContain('--collaboration-mode')
        expect(args).toContain('plan')
    })

    it('omits --collaboration-mode for default collaboration mode', () => {
        const args = buildCliArgs('codex', {
            directory: '/tmp',
            collaborationMode: 'default',
        })
        expect(args).not.toContain('--collaboration-mode')
    })

    it('does not pass --service-tier for non-codex agents', () => {
        const args = buildCliArgs('claude', {
            directory: '/tmp',
            serviceTier: 'fast',
        })
        expect(args).not.toContain('--service-tier')
    })

    it('passes existing Hapi session id separately from Codex resume thread', () => {
        const args = buildCliArgs('codex', {
            directory: '/tmp',
            resumeSessionId: 'codex-thread-1',
            existingSessionId: 'hapi-session-1',
            model: 'gpt-5.5',
            modelReasoningEffort: 'low',
        })
        expect(args).toEqual([
            'codex',
            'resume',
            'codex-thread-1',
            '--started-by',
            'runner',
            '--existing-session-id',
            'hapi-session-1',
            '--model',
            'gpt-5.5',
            '--model-reasoning-effort',
            'low',
        ])
    })



    it('passes the preallocated HAPI id to OpenCode without resuming its native session', () => {
        const args = buildCliArgs('opencode', {
            directory: '/tmp',
            existingSessionId: 'fresh-hapi-session',
        })

        expect(args).toContain('--existing-session-id')
        expect(args).toContain('fresh-hapi-session')
        expect(args).not.toContain('--resume')
    })

    it('passes the existing HAPI row id when resuming OpenCode', () => {
        const args = buildCliArgs('opencode', {
            directory: '/tmp',
            resumeSessionId: 'opencode-session-1',
            existingSessionId: 'hapi-session-1',
        })
        expect(args).toContain('--resume')
        expect(args).toContain('opencode-session-1')
        expect(args).toContain('--existing-session-id')
        expect(args).toContain('hapi-session-1')
        expect(args).not.toContain('--hapi-session-id')
    })

    it('passes --existing-session-id for cursor resume when existingSessionId is set (#991)', () => {
        // Child `hapi cursor --existing-session-id <hub-row>` must bootstrap that
        // same id into HAPI_SESSION_ID (sessionFactory) so job run can target it.
        const args = buildCliArgs('cursor', {
            directory: '/tmp',
            resumeSessionId: 'cursor-csid-1',
            existingSessionId: 'hapi-session-991',
        })
        expect(args).toContain('--existing-session-id')
        expect(args[args.indexOf('--existing-session-id') + 1]).toBe('hapi-session-991')
        expect(args).toContain('--resume')
        expect(args).toContain('cursor-csid-1')
        expect(args).not.toContain('--hapi-session-id')
    })

    it('does not pass --collaboration-mode for non-codex agents', () => {
        const args = buildCliArgs('claude', {
            directory: '/tmp',
            collaborationMode: 'plan',
        })
        expect(args).not.toContain('--collaboration-mode')
    })

    it('validates all known permission modes', () => {
        for (const mode of ['default', 'acceptEdits', 'auto', 'bypassPermissions', 'plan', 'ask', 'debug', 'autoReview', 'read-only', 'safe-yolo', 'yolo']) {
            const args = buildCliArgs('claude', {
                directory: '/tmp',
                permissionMode: mode,
            })
            expect(args).toContain('--permission-mode')
            expect(args).toContain(mode)
        }
    })

    it('passes --cursor-worktree for cursor worktree sessions', () => {
        const args = buildCliArgs('cursor', {
            directory: '/tmp/repo',
            sessionType: 'worktree',
            worktreeName: 'feature-x',
        })
        expect(args).toContain('--cursor-worktree')
        expect(args).toContain('feature-x')
    })

    it('falls back to the HAPI worktree for an unsafe explicit Cursor worktree name', async () => {
        expect(await cursorNativeWorktreeAllowed('/srv/repo', 'my feature')).toBe(false)
        expect(await cursorNativeWorktreeAllowed('/srv/repo', '_release', async () => true)).toBe(false)
        expect(await cursorNativeWorktreeAllowed('/srv/repo', 'release-1')).toBe(true)
    })
    it.each(['--yolo', 'a&calc', 'x|y', '../up'])('never passes an unsafe Cursor worktree name (%s)', (worktreeName) => {
        const args = buildCliArgs('cursor', { directory: '/tmp/repo', sessionType: 'worktree', worktreeName })
        expect(args).not.toContain(worktreeName)
        expect(args[args.length - 1]).toBe('--cursor-worktree')
    })

    it('checks the Cursor-native worktree directory against the workspace roots', async () => {
        const checked: string[] = []
        expect(await cursorNativeWorktreeAllowed('/srv/repo', 'feat', async (path) => { checked.push(path); return false })).toBe(false)
        expect(checked[0]).toMatch(/[\\/]\.cursor[\\/]worktrees[\\/]repo[\\/]feat$/)
        expect(await cursorNativeWorktreeAllowed('/srv/repo', undefined)).toBe(true)
    })

    it('checks the Cursor worktree destination of a symlinked checkout under its real name', async () => {
        const parent = mkdtempSync(join(tmpdir(), 'hapi-cursor-alias-'))
        try {
            mkdirSync(join(parent, 'real-repo'))
            symlinkSync(join(parent, 'real-repo'), join(parent, 'alias'), 'junction')
            const checked: string[] = []
            await cursorNativeWorktreeAllowed(join(parent, 'alias'), undefined, async (path) => { checked.push(path); return true })
            expect(checked[0]).toMatch(/[\\/]worktrees[\\/]real-repo$/)
        } finally {
            rmSync(parent, { recursive: true, force: true })
        }
    })

    it('passes bare --cursor-worktree when name is omitted', () => {
        const args = buildCliArgs('cursor', {
            directory: '/tmp/repo',
            sessionType: 'worktree',
        })
        expect(args).toContain('--cursor-worktree')
        expect(args[args.length - 1]).toBe('--cursor-worktree')
    })

    it('skips --cursor-worktree when directory is already a linked git worktree', () => {
        const main = mkdtempSync(join(tmpdir(), 'hapi-cliargs-main-'))
        const linkedParent = mkdtempSync(join(tmpdir(), 'hapi-cliargs-wt-'))
        const linked = join(linkedParent, 'feature')
        // Deliberately not `...process.env`: an ambient GIT_DIR/GIT_WORK_TREE
        // would redirect these calls into a real repository instead of the
        // test's own tempdir. See cli/src/agent/sessionFactory.test.ts's
        // `git()` helper for the direct repro that motivated this allowlist —
        // reuses the same exported `minimalGitEnv()` rather than a
        // hand-rolled subset. GIT_CONFIG_GLOBAL/SYSTEM forced to /dev/null
        // so this fixture's own setup doesn't depend on the machine's real
        // git config.
        const gitEnv = {
            ...minimalGitEnv(),
            GIT_CONFIG_GLOBAL: '/dev/null',
            GIT_CONFIG_SYSTEM: '/dev/null',
            GIT_AUTHOR_NAME: 'test',
            GIT_AUTHOR_EMAIL: 'test@example.com',
            GIT_COMMITTER_NAME: 'test',
            GIT_COMMITTER_EMAIL: 'test@example.com'
        }
        const git = (cwd: string, args: string[]) => {
            execFileSync('git', args, { cwd, stdio: ['ignore', 'ignore', 'pipe'], env: gitEnv })
        }
        try {
            git(main, ['init'])
            writeFileSync(join(main, 'README'), 'x\n')
            git(main, ['add', 'README'])
            git(main, ['commit', '-m', 'init'])
            git(main, ['worktree', 'add', '-b', 'feature', linked])

            const args = buildCliArgs('cursor', {
                directory: linked,
                sessionType: 'worktree',
                worktreeName: 'should-not-appear',
            })
            expect(args).not.toContain('--cursor-worktree')
            expect(args).not.toContain('should-not-appear')
            // The spawn then creates a HAPI worktree instead of reusing the source checkout.
            expect(usesCursorNativeWorktree('cursor', linked)).toBe(false)
            expect(usesCursorNativeWorktree('cursor', main)).toBe(true)
        } finally {
            rmSync(linkedParent, { recursive: true, force: true })
            rmSync(main, { recursive: true, force: true })
        }
    })

    it('does not pass --cursor-worktree for non-cursor worktree sessions', () => {
        const args = buildCliArgs('claude', {
            directory: '/tmp/repo',
            sessionType: 'worktree',
            worktreeName: 'feature-x',
        })
        expect(args).not.toContain('--cursor-worktree')
    })

    it('uses --session-id for pi resume (not --resume)', () => {
        const args = buildCliArgs('pi', {
            directory: '/tmp',
            resumeSessionId: 'some-pi-session-id',
        })
        expect(args).not.toContain('--resume')
        expect(args).toContain('--session-id')
        expect(args).toContain('some-pi-session-id')
        expect(args[0]).toBe('pi')
    })

    it('reuses the original HAPI row for Pi native resume', () => {
        const args = buildCliArgs('pi', {
            directory: '/tmp',
            resumeSessionId: 'pi-native-session-1',
            existingSessionId: 'hapi-session-pi-1',
        })

        expect(args).toContain('--session-id')
        expect(args).toContain('pi-native-session-1')
        expect(args).toContain('--existing-session-id')
        expect(args).toContain('hapi-session-pi-1')
    })

    it('still passes --resume for claude when resumeSessionId is provided', () => {
        // Guard against accidentally swallowing claude's --resume when
        // the pi branch was added.
        const args = buildCliArgs('claude', {
            directory: '/tmp',
            resumeSessionId: 'some-claude-session-id',
        })
        expect(args).toContain('--resume')
        expect(args).toContain('some-claude-session-id')
    })

    it('passes --fork-session and --existing-session-id for Claude message-level fork', () => {
        const args = buildCliArgs('claude', {
            directory: '/tmp',
            resumeSessionId: 'claude-source-id',
            existingSessionId: 'hapi-child-id',
            forkSession: true,
        })
        expect(args).toContain('--resume')
        expect(args).toContain('claude-source-id')
        expect(args).toContain('--fork-session')
        expect(args.indexOf('--fork-session')).toBeGreaterThan(args.indexOf('--resume'))
        expect(args).toContain('--existing-session-id')
        expect(args).toContain('hapi-child-id')
    })

    it('passes --resume-session-at for Claude fork at a message and rewind (no drops guard)', () => {
        const args = buildCliArgs('claude', {
            directory: '/tmp',
            resumeSessionId: 'claude-source-id',
            existingSessionId: 'hapi-child-id',
            forkSession: true,
            resumeSessionAt: 'keep-boundary-uuid',
        })
        expect(args).toContain('--resume-session-at')
        expect(args[args.indexOf('--resume-session-at') + 1]).toBe('keep-boundary-uuid')
        // claude 2.1.322's --resume-drops-turn takes ONE uuid (repeated flags overwrite,
        // last wins) and its guard refuses any range holding a second external prompt,
        // so multi-turn drops cannot be expressed with it. resume-session-at alone
        // truncates unconditionally, which is the semantics rewind/fork-at-message need.
        expect(args).not.toContain('--resume-drops-turn')
        expect(args.indexOf('--resume-session-at')).toBeGreaterThan(args.indexOf('--fork-session'))
    })

    it('omits resume-at flags for non-claude agents', () => {
        const args = buildCliArgs('codex', {
            directory: '/tmp',
            resumeSessionId: 'codex-thread-id',
            resumeSessionAt: 'keep-boundary-uuid',
        })
        expect(args).not.toContain('--resume-session-at')
        expect(args).not.toContain('--resume-drops-turn')
    })

    it('passes --effort for pi agent', () => {
        const args = buildCliArgs('pi', {
            directory: '/tmp',
            effort: 'high',
        })
        expect(args).toContain('--effort')
        expect(args).toContain('high')
    })

    it('passes --effort for copilot agent so resume keeps the selection', () => {
        const args = buildCliArgs('copilot', {
            directory: '/tmp',
            effort: 'high',
        })
        expect(args.slice(args.indexOf('--effort'))).toEqual(expect.arrayContaining(['--effort', 'high']))
    })

    it('passes --effort for claude agent', () => {
        const args = buildCliArgs('claude', {
            directory: '/tmp',
            effort: 'high',
        })
        expect(args).toContain('--effort')
        expect(args).toContain('high')
    })

    it('builds Grok runner resume, model, effort, and permission arguments', () => {
        const args = buildCliArgs('grok', {
            directory: '/tmp',
            resumeSessionId: 'grok-session-1',
            model: 'grok-4.5',
            effort: 'low',
            permissionMode: 'plan'
        })

        expect(args).toEqual([
            'grok',
            '--resume', 'grok-session-1',
            '--hapi-starting-mode', 'remote',
            '--started-by', 'runner',
            '--model', 'grok-4.5',
            '--effort', 'low',
            '--permission-mode', 'plan'
        ])
    })
    it('emits --existing-session-id for agy reopen', () => {
        const args = buildCliArgs('agy', {
            directory: '/tmp',
            existingSessionId: 'existing-hub-id',
            startingMode: 'remote',
        })
        expect(args).toContain('--existing-session-id')
        expect(args[args.indexOf('--existing-session-id') + 1]).toBe('existing-hub-id')
        expect(args).not.toContain('--hapi-session-id')
    })

    it.each(['read-only', 'default'] as const)('builds a remote DSH ACP runner command with the %s spawn-time policy flag', (permissionMode) => {
        // dsh accepts the standard permission flags since the DSH_PERMISSION_MODE
        // spawn mapping: read-only/yolo pin the server's sandbox preset.
        const args = buildCliArgs('dsh', {
            directory: '/tmp',
            existingSessionId: 'existing-hub-id',
            startingMode: 'remote',
            permissionMode
        }, true)
        expect(args).toEqual([
            'dsh',
            '--hapi-starting-mode', 'remote',
            '--started-by', 'runner',
            '--existing-session-id', 'existing-hub-id',
            '--permission-mode', permissionMode
        ])
    })

    it('stamps --hapi-session-id for local HTTP sessionId hints (reap / adopt-stub)', () => {
        // sessionId alone is not reopen — that was the round-4 Major when we
        // collapsed everything onto --existing-session-id.
        const args = buildCliArgs('claude', {
            directory: '/tmp',
            sessionId: 'spawned-test-456',
        })
        expect(args).toContain('--hapi-session-id')
        expect(args[args.indexOf('--hapi-session-id') + 1]).toBe('spawned-test-456')
        expect(args).not.toContain('--existing-session-id')
    })

    it('does not stamp UUID local-HTTP sessionId as adopt (would 404/409)', () => {
        // #1911 Opus Major: controlServer passes sessionId through; UUID entered
        // resolveReservedHubSessionId → adoptPreallocatedSession against a
        // non-stub / missing row.
        const args = buildCliArgs('claude', {
            directory: '/tmp',
            sessionId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
        })
        expect(args).not.toContain('--hapi-session-id')
        expect(args).not.toContain('--existing-session-id')
    })

    it('stamps --hapi-session-id for reservedSessionId (fresh machine-spawn stub)', () => {
        const args = buildCliArgs('codex', {
            directory: '/tmp',
            reservedSessionId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
            startingMode: 'remote',
        })
        expect(args).toContain('--hapi-session-id')
        expect(args[args.indexOf('--hapi-session-id') + 1]).toBe('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee')
        expect(args).not.toContain('--existing-session-id')
    })

    it('stamps --existing-session-id for Claude reopen/resume (not adopt --hapi-session-id)', () => {
        // #1911 Opus Critical: syncEngine resume passes access.sessionId as
        // existingSessionId; adopt-stub stamp → SessionNotAdoptableError → 409.
        const args = buildCliArgs('claude', {
            directory: '/tmp',
            existingSessionId: 'live-hub-row-uuid',
            resumeSessionId: 'native-claude-resume-token',
            startingMode: 'remote',
        })
        expect(args).toContain('--existing-session-id')
        expect(args[args.indexOf('--existing-session-id') + 1]).toBe('live-hub-row-uuid')
        expect(args).not.toContain('--hapi-session-id')
        expect(args).toContain('--resume')
    })

    it('stamps --existing-session-id for kimi and copilot reopen (same adopt trap)', () => {
        for (const agent of ['kimi', 'copilot'] as const) {
            const args = buildCliArgs(agent, {
                directory: '/tmp',
                existingSessionId: 'live-hub-row-uuid',
                startingMode: 'remote',
            })
            expect(args).toContain('--existing-session-id')
            expect(args[args.indexOf('--existing-session-id') + 1]).toBe('live-hub-row-uuid')
            expect(args).not.toContain('--hapi-session-id')
        }
    })

    it('prefers existingSessionId over reservedSessionId when both are set', () => {
        const args = buildCliArgs('claude', {
            directory: '/tmp',
            existingSessionId: 'live-row',
            reservedSessionId: 'stub-row',
        })
        expect(args).toContain('--existing-session-id')
        expect(args).not.toContain('--hapi-session-id')
    })

    it('does not emit --hapi-session-id for a non-pty flavor that already uses --existing-session-id', () => {
        const args = buildCliArgs('opencode', {
            directory: '/tmp',
            existingSessionId: 'existing-hub-id',
            startingMode: 'remote',
        })
        expect(args).not.toContain('--hapi-session-id')
        expect(args).toContain('--existing-session-id')
    })

})


describe('createSpawnDeduplicator', () => {
    it('rehydrates a live child after runner restart without spawning again', async () => {
        let calls = 0
        const dedupe = createSpawnDeduplicator(async () => {
            calls += 1
            return { type: 'success' as const, sessionId: 'duplicate' }
        })

        dedupe.recoverChild('fresh-hapi-session', {
            type: 'error',
            errorMessage: 'Session fresh-hapi-session is still starting'
        }, 123)

        await expect(dedupe({ directory: '/tmp', existingSessionId: 'fresh-hapi-session' })).resolves.toEqual({
            type: 'error', errorMessage: 'Session fresh-hapi-session is still starting'
        })
        expect(calls).toBe(0)
    })

    it('shares an in-flight spawn and its successful result while the child is alive', async () => {
        let calls = 0
        let resolveSpawn: ((result: { type: 'success'; sessionId: string }) => void) | undefined
        const dedupe = createSpawnDeduplicator(async () => {
            calls += 1
            return await new Promise<{ type: 'success'; sessionId: string }>((resolve) => {
                resolveSpawn = resolve
            })
        })

        const first = dedupe({ directory: '/tmp', existingSessionId: 'fresh-hapi-session' })
        const concurrentRetry = dedupe({ directory: '/tmp', existingSessionId: 'fresh-hapi-session' })
        expect(calls).toBe(1)
        resolveSpawn?.({ type: 'success', sessionId: 'fresh-hapi-session' })
        await expect(first).resolves.toEqual({ type: 'success', sessionId: 'fresh-hapi-session' })
        await expect(concurrentRetry).resolves.toEqual({ type: 'success', sessionId: 'fresh-hapi-session' })

        await expect(dedupe({ directory: '/tmp', existingSessionId: 'fresh-hapi-session' })).resolves.toEqual({
            type: 'success', sessionId: 'fresh-hapi-session'
        })
        expect(calls).toBe(1)
    })

    it('retries immediately when spawning fails before a child PID is registered', async () => {
        let calls = 0
        const dedupe = createSpawnDeduplicator(async () => {
            calls += 1
            return { type: 'error' as const, errorMessage: 'Failed to spawn HAPI process - no PID returned' }
        })

        const options = { directory: '/tmp', existingSessionId: 'fresh-hapi-session' }
        await expect(dedupe(options)).resolves.toEqual({ type: 'error', errorMessage: 'Failed to spawn HAPI process - no PID returned' })
        await expect(dedupe(options)).resolves.toEqual({ type: 'error', errorMessage: 'Failed to spawn HAPI process - no PID returned' })

        expect(calls).toBe(2)
    })

    it('keeps a timed-out child deduped until the runner observes its exit', async () => {
        let calls = 0
        let dedupe!: ReturnType<typeof createSpawnDeduplicator>
        dedupe = createSpawnDeduplicator(async (options) => {
            calls += 1
            dedupe.markChildAlive(options.existingSessionId!, 123)
            return { type: 'error' as const, errorMessage: 'Session webhook timeout' }
        })

        const options = { directory: '/tmp', existingSessionId: 'fresh-hapi-session' }
        await expect(dedupe(options)).resolves.toEqual({ type: 'error', errorMessage: 'Session webhook timeout' })
        await expect(dedupe(options)).resolves.toEqual({ type: 'error', errorMessage: 'Session webhook timeout' })
        expect(calls).toBe(1)

        dedupe.onChildExited('fresh-hapi-session', 123)
        await expect(dedupe(options)).resolves.toEqual({ type: 'error', errorMessage: 'Session webhook timeout' })
        expect(calls).toBe(2)
    })

    it('keeps a stopped child deduped until the runner observes its exit', async () => {
        let calls = 0
        let dedupe!: ReturnType<typeof createSpawnDeduplicator>
        dedupe = createSpawnDeduplicator(async (options) => {
            calls += 1
            dedupe.markChildAlive(options.existingSessionId!, 123)
            return { type: 'success' as const, sessionId: 'fresh-hapi-session' }
        })

        const options = { directory: '/tmp', existingSessionId: 'fresh-hapi-session' }
        await expect(dedupe(options)).resolves.toEqual({ type: 'success', sessionId: 'fresh-hapi-session' })

        // stopSession() has only requested termination; the child can still be alive.
        dedupe.markChildStopping('fresh-hapi-session')
        await expect(dedupe(options)).resolves.toEqual({ type: 'success', sessionId: 'fresh-hapi-session' })
        expect(calls).toBe(1)

        dedupe.onChildExited('fresh-hapi-session', 123)
        await expect(dedupe(options)).resolves.toEqual({ type: 'success', sessionId: 'fresh-hapi-session' })
        expect(calls).toBe(2)
    })
})

describe('spawn dedupe identity', () => {
    it('starts a new child when the old one exits while its session is looked up', async () => {
        let calls = 0
        const dedupe = createSpawnDeduplicator(async () => {
            calls += 1
            return { type: 'success' as const, sessionId: 'new-child' }
        }, async (sessionId, pid) => {
            dedupe.onChildExited(sessionId, pid)
            return false
        })
        dedupe.recoverChild('same-row', { type: 'success', sessionId: 'old-child' }, 100)

        await expect(dedupe({ directory: '/tmp', existingSessionId: 'same-row' }))
            .resolves.toEqual({ type: 'success', sessionId: 'new-child' })
        expect(calls).toBe(1)
    })

    it('does not drop a newer cached spawn when the old wrapper exits late', async () => {
        let calls = 0
        const dedupe = createSpawnDeduplicator(async (options) => {
            calls += 1
            return { type: 'success' as const, sessionId: options.existingSessionId ?? 'fresh-hapi-session' }
        })
        dedupe.recoverChild('same-row', { type: 'success', sessionId: 'old-child' }, 100)

        // The old wrapper exits after a newer child was registered for the same row.
        dedupe.onChildExited('same-row', 100)
        dedupe.recoverChild('same-row', { type: 'success', sessionId: 'new-child' }, 200)
        dedupe.onChildExited('same-row', 100)

        await expect(dedupe({ directory: '/tmp', existingSessionId: 'same-row' })).resolves.toEqual({
            type: 'success',
            sessionId: 'new-child'
        })
        expect(calls).toBe(0)
    })
})

describe('classifyRecoveredProcessGeneration', () => {
    it('uses the process table liveness evidence without probing the PID again', () => {
        const pid = 2147483647
        const record = { processStartMarker: 'expected' }
        expect(probeRecoveredProcessGeneration(pid, record, 'expected', true)).toBe('verified')
        expect(probeRecoveredProcessGeneration(pid, record, null, true)).toBe('quarantined')
        expect(probeRecoveredProcessGeneration(pid, record, 'different', true)).toBe('exited')
        expect(probeRecoveredProcessGeneration(pid, record, 'expected')).toBe('exited')
    })

    it('releases a recovered record from a different boot even when its PID is alive and its marker is unavailable', () => {
        expect(classifyRecoveredProcessGeneration(true, null, 'old-marker', {
            pid: 123, threadGroupId: 123,
            currentBootId: 'new-boot', persistedBootId: 'old-boot'
        })).toBe('exited')
    })

    it('releases a legacy process ID now occupied by a non-leader thread', () => {
        expect(classifyRecoveredProcessGeneration(true, null, 'old-marker', {
            pid: 123, threadGroupId: 456, currentBootId: null
        })).toBe('exited')
    })

    it('does not treat missing boot or thread information as proof of exit', () => {
        expect(classifyRecoveredProcessGeneration(true, null, 'old-marker', {
            pid: 123, threadGroupId: null, currentBootId: null, persistedBootId: 'old-boot'
        })).toBe('quarantined')
        expect(classifyRecoveredProcessGeneration(true, 'old-marker', 'old-marker', {
            pid: 123, threadGroupId: 123, currentBootId: 'new-boot'
        })).toBe('verified')
    })

    it('quarantines a live recovered child while its generation marker is unavailable', () => {
        expect(classifyRecoveredProcessGeneration(true, null, 'persisted-marker')).toBe('quarantined')
    })

    it('releases quarantine only after exit or a generation mismatch is proven', () => {
        expect(classifyRecoveredProcessGeneration(false, null, 'persisted-marker')).toBe('exited')
        expect(classifyRecoveredProcessGeneration(true, 'other-marker', 'persisted-marker')).toBe('exited')
        expect(classifyRecoveredProcessGeneration(true, 'persisted-marker', 'persisted-marker')).toBe('verified')
    })
})

describe('releaseRecoveredSpawnDedupe', () => {
    it('allows an immediate same-row spawn after a recovered child reaches a terminal stop branch', async () => {
        let calls = 0
        const dedupe = createSpawnDeduplicator(async () => {
            calls += 1
            return { type: 'success' as const, sessionId: 'fresh-hapi-session' }
        })
        dedupe.recoverChild('fresh-hapi-session', { type: 'success', sessionId: 'fresh-hapi-session' }, 123)
        const recovered = new Map([[123, 'fresh-hapi-session']])

        releaseRecoveredSpawnDedupe(123, recovered, dedupe)
        await dedupe({ directory: '/tmp', existingSessionId: 'fresh-hapi-session' })

        expect(calls).toBe(1)
        expect(recovered.has(123)).toBe(false)
    })
})


describe.skipIf(process.platform !== 'linux')('Linux recovered process generation', () => {
    it('releases a legacy PID actually occupied by a live non-leader thread', () => {
        const tid = readdirSync(`/proc/${process.pid}/task`).map(Number).find(id => id !== process.pid)
        expect(tid).toBeDefined()
        // Use a real, still-live thread: signal 0 succeeds but ps -p cannot
        // provide a process start marker, exactly as after the reported reboot.
        expect(process.kill(tid!, 0)).toBe(true)
        expect(probeRecoveredProcessGeneration(tid!, { processStartMarker: 'Sun Oct 25 04:46:27 2026' })).toBe('exited')
        expect(process.kill(tid!, 0)).toBe(true)
    })
})
