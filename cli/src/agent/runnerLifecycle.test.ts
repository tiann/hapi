import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { configuration } from '@/configuration';
import {
    clearGeneratedImages,
    flushGeneratedImageDiskWritesForTesting,
    registerGeneratedImage,
    resetGeneratedImageMemoryCacheForTesting,
    resetGeneratedMediaSessionForTesting,
    resolveGeneratedImage,
    setGeneratedMediaSession
} from '@/modules/common/generatedImages';
import { createRunnerLifecycle } from './runnerLifecycle';
import type { RunnerLifecycle } from './runnerLifecycle';

// Mock heavy deps
vi.mock('@/ui/logger', () => ({
    logger: {
        debug: vi.fn(),
        getLogPath: vi.fn(() => '/tmp/test.log'),
    },
}));

vi.mock('@/ui/terminalState', () => ({
    restoreTerminalState: vi.fn(),
}));

function createMockApiSession() {
    return {
        updateMetadata: vi.fn(),
        sendSessionDeath: vi.fn(),
        flush: vi.fn(),
        close: vi.fn(),
    } as unknown as Parameters<typeof createRunnerLifecycle>[0]['session'];
}

function createMockApiSessionWithMetadataCapture() {
    const metadataWrites: Array<Record<string, unknown>> = []
    return {
        updateMetadata: vi.fn((handler: (m: Record<string, unknown>) => Record<string, unknown>) => {
            const next = handler({})
            metadataWrites.push(next)
            return next
        }),
        sendSessionDeath: vi.fn(),
        flush: vi.fn(async () => {}),
        close: vi.fn(async () => {}),
        metadataWrites
    } as unknown as Parameters<typeof createRunnerLifecycle>[0]['session'] & {
        metadataWrites: Array<Record<string, unknown>>
    }
}

describe('createRunnerLifecycle', () => {
    let lifecycle: RunnerLifecycle;

    beforeEach(() => {
        vi.clearAllMocks();
        lifecycle = createRunnerLifecycle({
            session: createMockApiSession(),
            logTag: 'test',
        });
    });

    // --- D-9: hasExplicitSessionEndReason ---

    describe('hasExplicitSessionEndReason', () => {
        it('returns false initially', () => {
            expect(lifecycle.hasExplicitSessionEndReason()).toBe(false);
        });

        it('returns true after setSessionEndReason is called', () => {
            lifecycle.setSessionEndReason('completed');
            expect(lifecycle.hasExplicitSessionEndReason()).toBe(true);
        });

        it('returns false after markCrash — markCrash does NOT set explicit flag', () => {
            lifecycle.markCrash(new Error('boom'));
            expect(lifecycle.hasExplicitSessionEndReason()).toBe(false);
        });

        it('stays true once set — subsequent markCrash does not clear it', () => {
            lifecycle.setSessionEndReason('handoff');
            lifecycle.markCrash(new Error('late crash'));
            expect(lifecycle.hasExplicitSessionEndReason()).toBe(true);
        });
    });

    // --- markCrash sets reason to 'error' but not explicit ---

    describe('markCrash', () => {
        it('sets sessionEndReason to error via sendSessionDeath during cleanup', async () => {
            const session = createMockApiSession();
            const lc = createRunnerLifecycle({ session, logTag: 'test' });
            lc.markCrash(new Error('fatal'));

            // cleanup triggers sendSessionDeath — verify 'error' reason
            await lc.cleanup();
            expect(session.sendSessionDeath).toHaveBeenCalledWith('error');
        });
    });

    // --- setSessionEndReason + cleanup propagates correct reason ---

    describe('setSessionEndReason + cleanup', () => {
        it('sends explicit reason via sendSessionDeath during cleanup', async () => {
            const session = createMockApiSession();
            const lc = createRunnerLifecycle({ session, logTag: 'test' });
            lc.setSessionEndReason('completed');

            await lc.cleanup();
            expect(session.sendSessionDeath).toHaveBeenCalledWith('completed');
        });

        it('limits the final connected flush budget to one second', async () => {
            const session = createMockApiSession();
            const lc = createRunnerLifecycle({ session, logTag: 'test' });

            await lc.cleanup();

            expect(session.flush).toHaveBeenCalledWith({ timeoutMs: 1_000 });
        });

        it('keeps the socket open when confirmed cleanup times out and closes only after a retry is acknowledged', async () => {
            const session = createMockApiSession();
            session.flush = vi.fn()
                .mockResolvedValueOnce(false)
                .mockResolvedValueOnce(true);
            const lc = createRunnerLifecycle({ session, logTag: 'test' });
            lc.setArchiveReason('Cleared by /clear');
            lc.setSessionEndReason('cleared');

            await expect(lc.cleanupConfirmed({ timeoutMs: 5_000 })).rejects.toMatchObject({ code: 'ETIMEDOUT' });
            expect(session.close).not.toHaveBeenCalled();

            await expect(lc.cleanupConfirmed({ timeoutMs: 5_000 })).resolves.toBeUndefined();
            expect(session.updateMetadata).toHaveBeenCalledTimes(1);
            expect(session.sendSessionDeath).toHaveBeenCalledTimes(1);
            expect(session.close).toHaveBeenCalledTimes(1);
        });

        it('drains queued generated media disk snapshots before closing on clean shutdown', async () => {
            const prevCacheDir = process.env.HAPI_GENERATED_MEDIA_CACHE_DIR;
            const prevToken = configuration.cliApiToken;
            const cacheBaseDir = await mkdtemp(join(tmpdir(), 'hapi-lifecycle-media-'));
            try {
                process.env.HAPI_GENERATED_MEDIA_CACHE_DIR = cacheBaseDir;
                configuration._setCliApiToken('lifecycle-media-token');
                resetGeneratedMediaSessionForTesting();
                setGeneratedMediaSession('lifecycle-session');
                const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 4, 2]);
                registerGeneratedImage({
                    id: 'shutdown-image',
                    path: 'shutdown.png',
                    mimeType: 'image/png',
                    bytes,
                    sessionId: 'lifecycle-session',
                });

                const session = createMockApiSession();
                const lc = createRunnerLifecycle({ session, logTag: 'test' });
                await lc.cleanup();

                const mediaDir = join(cacheBaseDir, 'generated-media');
                expect((await readdir(mediaDir)).some((name) => name.endsWith('.bin'))).toBe(true);
                resetGeneratedImageMemoryCacheForTesting();
                expect((await resolveGeneratedImage('shutdown-image', 'lifecycle-session'))?.content).toEqual(bytes);
            } finally {
                clearGeneratedImages();
                await flushGeneratedImageDiskWritesForTesting();
                resetGeneratedMediaSessionForTesting();
                configuration._setCliApiToken(prevToken);
                if (prevCacheDir === undefined) delete process.env.HAPI_GENERATED_MEDIA_CACHE_DIR;
                else process.env.HAPI_GENERATED_MEDIA_CACHE_DIR = prevCacheDir;
                await rm(cacheBaseDir, { recursive: true, force: true });
            }
        });
    });
});

// tiann/hapi#914: the runnerLifecycle's default archiveReason is now
// 'Hub restart' (was 'User terminated'). Out-of-band SIGTERM from the
// hub-restart cascade keeps that default. Explicit user actions
// (clicking Archive in the web UI, Ctrl-C in a local terminal,
// uncaught exception) reassign the reason before archive metadata is
// written.
describe('createRunnerLifecycle archiveReason defaults (tiann/hapi#914)', () => {
    it('uses Hub restart as the default archiveReason when no override is applied', async () => {
        const session = createMockApiSessionWithMetadataCapture()
        const lifecycle = createRunnerLifecycle({
            session,
            logTag: 'test'
        })

        await lifecycle.cleanup()

        expect(session.metadataWrites).toHaveLength(1)
        expect(session.metadataWrites[0]).toMatchObject({
            lifecycleState: 'archived',
            archivedBy: 'cli',
            archiveReason: 'Hub restart'
        })
    })

    it('writes the operator-supplied reason when setArchiveReason is called (e.g. KillSession RPC)', async () => {
        const session = createMockApiSessionWithMetadataCapture()
        const lifecycle = createRunnerLifecycle({
            session,
            logTag: 'test'
        })

        lifecycle.setArchiveReason('User terminated')
        await lifecycle.cleanup()

        expect(session.metadataWrites[0]).toMatchObject({
            archiveReason: 'User terminated'
        })
    })

    it('markCrash overrides the default reason to "Session crashed"', async () => {
        const session = createMockApiSessionWithMetadataCapture()
        const lifecycle = createRunnerLifecycle({
            session,
            logTag: 'test'
        })

        lifecycle.markCrash(new Error('boom'))
        await lifecycle.cleanup()

        expect(session.metadataWrites[0]).toMatchObject({
            archiveReason: 'Session crashed'
        })
    })

    // tiann/hapi#914 review round 4: clean agent-loop completions
    // (runClaude / runCodex / runCursor / runGemini / runKimi /
    // runOpencode all call setSessionEndReason('completed') without
    // touching archiveReason) must not be archived as 'Hub restart'.
    // The setSessionEndReason setter flips the default when the runner
    // transitions to 'completed'.
    it('setSessionEndReason("completed") flips the default reason to "Session completed"', async () => {
        const session = createMockApiSessionWithMetadataCapture()
        const lifecycle = createRunnerLifecycle({
            session,
            logTag: 'test'
        })

        lifecycle.setSessionEndReason('completed')
        await lifecycle.cleanup()

        expect(session.metadataWrites[0]).toMatchObject({
            archiveReason: 'Session completed'
        })
    })

    it('an explicit setArchiveReason before setSessionEndReason("completed") still wins', async () => {
        const session = createMockApiSessionWithMetadataCapture()
        const lifecycle = createRunnerLifecycle({
            session,
            logTag: 'test'
        })

        lifecycle.setArchiveReason('User terminated')
        lifecycle.setSessionEndReason('completed')
        await lifecycle.cleanup()

        expect(session.metadataWrites[0]).toMatchObject({
            archiveReason: 'User terminated'
        })
    })
})

// Postmortem 2026-12-01 (oos-linux root disk fill): inside a vitest worker
// process.exit() throws instead of exiting. The old cleanupAndExit caught
// that and retried process.exit(1) inside its own catch, which threw again
// and escaped as a rejected promise -> unhandledRejection -> markCrash ->
// cleanupAndExit(1) -> same throw, forever, logging at CPU speed until the
// disk filled. These tests pin the fix: re-entrancy is a no-op, a throwing
// process.exit falls back to a kill signal instead of retrying itself, and
// logging stays bounded no matter how many times handlers re-fire.
describe('createRunnerLifecycle exit-retry loop (postmortem 2026-12-01)', () => {
    // logger.debug is one shared vi.fn() across the whole file (per the
    // top-of-file vi.mock); clear its call history so this block's
    // assertions on call counts aren't polluted by other describe blocks.
    beforeEach(() => {
        vi.clearAllMocks()
    })

    it('falls back to SIGKILL, without retrying process.exit, when process.exit throws', async () => {
        const session = createMockApiSession()
        const lifecycle = createRunnerLifecycle({ session, logTag: 'test' })
        const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => {
            throw new Error('process.exit is not supported in this environment')
        })
        const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true)

        await expect(lifecycle.cleanupAndExit(1)).resolves.toBeUndefined()

        expect(exitSpy).toHaveBeenCalledTimes(1)
        expect(killSpy).toHaveBeenCalledWith(process.pid, 'SIGKILL')

        exitSpy.mockRestore()
        killSpy.mockRestore()
    })

    it('is a no-op on re-entry, so cleanup/close only ever run once', async () => {
        const session = createMockApiSession()
        const lifecycle = createRunnerLifecycle({ session, logTag: 'test' })
        const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => {
            throw new Error('process.exit is not supported in this environment')
        })
        const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true)

        // Mirrors how SIGTERM/SIGINT/uncaughtException/unhandledRejection
        // handlers all call this independently with `void cleanupAndExit()`.
        const first = lifecycle.cleanupAndExit()
        const second = lifecycle.cleanupAndExit(1)
        await Promise.all([first, second])

        expect(session.close).toHaveBeenCalledTimes(1)

        exitSpy.mockRestore()
        killSpy.mockRestore()
    })

    it('a second caller racing in mid-cleanup cannot clobber the exit code of the in-flight call', async () => {
        // e.g. localHandoff.ts's HandoffLocal RPC handler calling
        // cleanupAndExit(0) while an uncaughtException's cleanupAndExit(1)
        // is still in flight. Re-entrancy is checked (and `exiting` set)
        // synchronously before cleanupAndExit's first await, so firing both
        // calls back-to-back — without awaiting the first — reproduces the
        // race regardless of how long cleanup() itself takes.
        const session = createMockApiSession()
        const lifecycle = createRunnerLifecycle({ session, logTag: 'test' })
        const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never)

        const first = lifecycle.cleanupAndExit(1)
        const second = lifecycle.cleanupAndExit(0)
        await Promise.all([first, second])

        expect(exitSpy).toHaveBeenCalledTimes(1)
        expect(exitSpy).toHaveBeenCalledWith(1)

        exitSpy.mockRestore()
    })

    it('bounds "Unhandled error" logging to once per process, however many times markCrash fires', async () => {
        const { logger } = await import('@/ui/logger')
        const session = createMockApiSession()
        const lifecycle = createRunnerLifecycle({ session, logTag: 'test' })

        lifecycle.markCrash(new Error('first'))
        lifecycle.markCrash(new Error('second'))
        lifecycle.markCrash(new Error('third'))

        const crashLogLines = (logger.debug as ReturnType<typeof vi.fn>).mock.calls
            .filter(([prefixedMessage]) => String(prefixedMessage).includes('Unhandled error:'))
        expect(crashLogLines).toHaveLength(1)
    })

    it('still calls process.exit when shutdown logging throws', async () => {
        const { logger } = await import('@/ui/logger')
        ;(logger.debug as ReturnType<typeof vi.fn>).mockImplementation(() => {
            throw new Error('log filesystem full')
        })
        const session = createMockApiSession()
        const lifecycle = createRunnerLifecycle({ session, logTag: 'test' })
        const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never)

        await expect(lifecycle.cleanupAndExit(1)).resolves.toBeUndefined()
        expect(exitSpy).toHaveBeenCalledWith(1)

        exitSpy.mockRestore()
        ;(logger.debug as ReturnType<typeof vi.fn>).mockReset()
    })

    it('records a fatal error that arrives while graceful cleanup is still in flight', async () => {
        let releaseFlush: (() => void) | undefined
        const session = createMockApiSession()
        session.flush = vi.fn(() => new Promise<void>((resolve) => {
            releaseFlush = resolve
        })) as unknown as typeof session.flush
        const lifecycle = createRunnerLifecycle({ session, logTag: 'test' })
        const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never)

        const before = {
            uncaughtException: process.listeners('uncaughtException'),
            unhandledRejection: process.listeners('unhandledRejection'),
            SIGTERM: process.listeners('SIGTERM'),
            SIGINT: process.listeners('SIGINT'),
        }
        lifecycle.registerProcessHandlers()
        const added = {
            uncaughtException: process.listeners('uncaughtException').filter((listener) => !before.uncaughtException.includes(listener)),
            unhandledRejection: process.listeners('unhandledRejection').filter((listener) => !before.unhandledRejection.includes(listener)),
            SIGTERM: process.listeners('SIGTERM').filter((listener) => !before.SIGTERM.includes(listener)),
            SIGINT: process.listeners('SIGINT').filter((listener) => !before.SIGINT.includes(listener)),
        }

        try {
            const shutdown = lifecycle.cleanupAndExit()
            await vi.waitFor(() => {
                expect(session.flush).toHaveBeenCalled()
            })

            expect(added.uncaughtException).toHaveLength(1)
            added.uncaughtException[0](new Error('fatal during cleanup'), 'uncaughtException')
            releaseFlush?.()
            await shutdown

            expect(exitSpy).toHaveBeenCalledWith(1)
        } finally {
            for (const listener of added.uncaughtException) process.removeListener('uncaughtException', listener)
            for (const listener of added.unhandledRejection) process.removeListener('unhandledRejection', listener)
            for (const listener of added.SIGTERM) process.removeListener('SIGTERM', listener)
            for (const listener of added.SIGINT) process.removeListener('SIGINT', listener)
            exitSpy.mockRestore()
        }
    })

    it('still SIGKILLs when process.exit throws and the fallback diagnostic also throws', async () => {
        const { logger } = await import('@/ui/logger')
        ;(logger.debug as ReturnType<typeof vi.fn>).mockImplementation(() => {
            throw new Error('log filesystem full')
        })
        const session = createMockApiSession()
        const lifecycle = createRunnerLifecycle({ session, logTag: 'test' })
        const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => {
            throw new Error('process.exit is not supported in this environment')
        })
        const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true)

        await expect(lifecycle.cleanupAndExit(1)).resolves.toBeUndefined()
        expect(exitSpy).toHaveBeenCalledTimes(1)
        expect(killSpy).toHaveBeenCalledWith(process.pid, 'SIGKILL')

        exitSpy.mockRestore()
        killSpy.mockRestore()
        ;(logger.debug as ReturnType<typeof vi.fn>).mockReset()
    })
})
