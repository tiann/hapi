import type { ApiSessionClient } from '@/api/apiSession'
import type { SessionEndReason } from '@hapi/protocol'
import { logger } from '@/ui/logger'
import { restoreTerminalState } from '@/ui/terminalState'

type RunnerLifecycleOptions = {
    session: ApiSessionClient
    logTag: string
    stopKeepAlive?: () => void
    onBeforeClose?: () => Promise<void> | void
    onAfterClose?: () => Promise<void> | void
}

export type RunnerLifecycle = {
    setExitCode: (code: number) => void
    setArchiveReason: (reason: string) => void
    setSessionEndReason: (reason: SessionEndReason) => void
    hasExplicitSessionEndReason: () => boolean
    markCrash: (error: unknown) => void
    cleanup: () => Promise<void>
    cleanupConfirmed: (options?: { timeoutMs?: number }) => Promise<void>
    suspendAndExit: () => void
    cleanupAndExit: (codeOverride?: number) => Promise<void>
    registerProcessHandlers: () => void
}

export function createRunnerLifecycle(options: RunnerLifecycleOptions): RunnerLifecycle {
    let exitCode = 0
    // tiann/hapi#914: default reason is 'Hub restart' (parent-driven SIGTERM
    // is the most common non-user cause). Genuine user actions (clicking
    // Archive in the web UI, or Ctrl-C in a local terminal) explicitly
    // reassign this via `setArchiveReason` BEFORE `cleanupAndExit` runs:
    //   - KillSession RPC handler  → 'User terminated' (see registerKillSessionHandler)
    //   - SIGINT handler           → 'User terminated' (Ctrl-C in local terminal)
    //   - uncaughtException/Reject → 'Session crashed' (via markCrash)
    //
    // Out-of-band SIGTERM (hub-restart cascade, systemd cgroup kill on
    // hapi-runner.service stop, `kill <pid>` from the operator) keeps the
    // default and is correctly labelled 'Hub restart' on the audit trail.
    //
    // Runner-internal stop paths (`hapi runner stop-session`, webhook-timeout
    // cleanup at run.ts:587, orphan cleanup at run.ts:267) also currently
    // hit this default - that is technically inaccurate but follows the
    // friction-mode "smallest defensible change" rule for this PR. Finer
    // attribution would require an IPC channel (stdio: 'ipc' on spawn) so
    // the runner can stamp `setArchiveReason` before SIGTERMing; tracked as
    // a follow-up to keep this PR focussed on the user-action lie that
    // motivated #914.
    let archiveReason = 'Hub restart'
    let sessionEndReason: SessionEndReason = 'terminated'
    let sessionEndReasonExplicit = false
    let cleanupStarted = false
    let cleanupPromise: Promise<void> | null = null
    let confirmedCleanupPrepared = false
    let confirmedCleanupComplete = false
    // Guards against the exit-retry loop that filled oos-linux's root disk
    // (postmortem 2026-12-01): a vitest worker where process.exit() throws
    // instead of exiting turned "catch -> process.exit(1) again" into an
    // unbounded unhandledRejection -> markCrash -> cleanupAndExit cascade.
    // Once exiting, every further call is a no-op.
    let exiting = false
    let exitAttemptStarted = false
    let crashLogged = false

    const logPrefix = `[${options.logTag}]`

    // Shutdown diagnostics are best-effort: with DEBUG enabled, logger.debug
    // rethrows append failures (full/unwritable filesystem). A throw here
    // must never skip process.exit() or the SIGKILL fallback — the re-entry
    // guard would then ignore later SIGTERM and leave the wrapper alive.
    const debugBestEffort = (message: string, ...args: unknown[]) => {
        try {
            logger.debug(message, ...args)
        } catch {
            // Ignore log filesystem failures during shutdown.
        }
    }

    let suspending = false
    const closeSession = async () => {
        if (suspending) {
            options.session.sendSessionDeath('terminated', { preserveUploads: true })
            await options.session.flush({ timeoutMs: 1_000 })
            await options.session.close()
            return
        }
        options.session.updateMetadata((currentMetadata) => ({
            ...currentMetadata,
            lifecycleState: 'archived',
            lifecycleStateSince: Date.now(),
            archivedBy: 'cli',
            archiveReason
        }))

        options.session.sendSessionDeath(sessionEndReason)
        await options.session.flush({ timeoutMs: 1_000 })
        await options.session.close()
    }

    const cleanup = async () => {
        if (cleanupPromise) {
            return cleanupPromise
        }

        cleanupStarted = true
        cleanupPromise = (async () => {
            debugBestEffort(`${logPrefix} Cleanup start`)
            restoreTerminalState()

            try {
                options.stopKeepAlive?.()
                await options.onBeforeClose?.()
                await closeSession()
                debugBestEffort(`${logPrefix} Cleanup complete`)
            } finally {
                try {
                    await options.onAfterClose?.()
                } catch (error) {
                    debugBestEffort(`${logPrefix} Error during post-cleanup:`, error)
                }
            }
        })()

        return cleanupPromise
    }

    const cleanupConfirmed = async (confirmedOptions?: { timeoutMs?: number }) => {
        if (confirmedCleanupComplete) {
            return
        }
        cleanupStarted = true
        if (!confirmedCleanupPrepared) {
            debugBestEffort(`${logPrefix} Confirmed cleanup start`)
            restoreTerminalState()
            options.stopKeepAlive?.()
            await options.onBeforeClose?.()
            options.session.updateMetadata((currentMetadata) => ({
                ...currentMetadata,
                lifecycleState: 'archived',
                lifecycleStateSince: Date.now(),
                archivedBy: 'cli',
                archiveReason
            }))
            options.session.sendSessionDeath(sessionEndReason)
            confirmedCleanupPrepared = true
        }

        const confirmed = await options.session.flush({ timeoutMs: confirmedOptions?.timeoutMs ?? 5_000 })
        if (!confirmed) {
            throw Object.assign(new Error(`${logPrefix} Timed out confirming session archive`), { code: 'ETIMEDOUT' })
        }

        await options.session.close()
        confirmedCleanupComplete = true
        try {
            await options.onAfterClose?.()
        } catch (error) {
            debugBestEffort(`${logPrefix} Error during post-cleanup:`, error)
        }
        debugBestEffort(`${logPrefix} Confirmed cleanup complete`)
    }

    const cleanupAndExit = async (codeOverride?: number) => {
        // Check re-entrancy BEFORE touching exitCode: cleanupAndExit has
        // multiple independent callers (SIGTERM/SIGINT, uncaughtException/
        // unhandledRejection, the HandoffLocal RPC handler). If a second
        // caller's codeOverride were applied while the first call's cleanup
        // is still in flight, it would silently clobber the exit code the
        // in-flight call is about to use.
        if (exiting) {
            return
        }
        exiting = true

        if (codeOverride !== undefined) {
            exitCode = codeOverride
        }

        try {
            await cleanup()
        } catch (error) {
            debugBestEffort(`${logPrefix} Error during cleanup:`, error)
            exitCode = 1
        }

        // Fatal events during the cleanup await still need to update the
        // crash state. Once the actual exit attempt begins, ignore them.
        exitAttemptStarted = true

        try {
            process.exit(exitCode)
        } catch (error) {
            // process.exit() throwing (e.g. intercepted by a test harness)
            // must never retry via process.exit again — that is exactly what
            // produced the runaway loop. Fall back to an OS-level kill, which
            // can't be intercepted the way a stubbed process.exit can.
            debugBestEffort(`${logPrefix} process.exit threw, forcing termination:`, error)
            try {
                process.kill(process.pid, 'SIGKILL')
            } catch {
                // Nothing else to try.
            }
        }
    }

    const setExitCode = (code: number) => {
        exitCode = code
    }

    const setArchiveReason = (reason: string) => {
        archiveReason = reason
    }

    const setSessionEndReason = (reason: SessionEndReason) => {
        sessionEndReason = reason
        sessionEndReasonExplicit = true
        // tiann/hapi#914 review round 4: every agent runner
        // (runClaude / runCodex / runCursor / runGemini / runKimi /
        // runOpencode) calls setSessionEndReason('completed') before
        // cleanupAndExit() on the natural-exit path without setting an
        // archive reason. With the SIGTERM-driven default of 'Hub restart',
        // clean completions would otherwise be audit-trailed as restart
        // cascades. Flip the default to 'Session completed' when the end
        // reason transitions to 'completed' AND no caller has already
        // overridden the archive reason.
        if (reason === 'completed' && archiveReason === 'Hub restart') {
            archiveReason = 'Session completed'
        }
    }

    const hasExplicitSessionEndReason = () => sessionEndReasonExplicit

    const markCrash = (error: unknown) => {
        // Log at most once per process: if cleanupAndExit's own exit path
        // fails, process-level handlers can re-fire markCrash repeatedly —
        // bound the logging regardless of how many times that happens.
        if (!crashLogged) {
            crashLogged = true
            debugBestEffort(`${logPrefix} Unhandled error:`, error)
        }
        exitCode = 1
        archiveReason = 'Session crashed'
        sessionEndReason = 'error'
    }

    const registerProcessHandlers = () => {
        // tiann/hapi#914: SIGTERM is treated as the default reason ('Hub restart')
        // because the runner is restarted by systemd as part of hub restart in
        // production. If a future code path needs to distinguish "operator
        // killed the host process" from "hub restart", it can call
        // setArchiveReason() before the runner exits.
        process.on('SIGTERM', () => {
            void cleanupAndExit()
        })

        // Ctrl-C in a local terminal is genuine user intent — keep the
        // pre-#914 label so the audit trail still shows it.
        process.on('SIGINT', () => {
            archiveReason = 'User terminated'
            void cleanupAndExit()
        })

        process.on('uncaughtException', (error) => {
            if (exitAttemptStarted) return
            markCrash(error)
            void cleanupAndExit(1)
        })

        process.on('unhandledRejection', (reason) => {
            if (exitAttemptStarted) return
            markCrash(reason)
            void cleanupAndExit(1)
        })
    }

    return {
        setExitCode,
        setArchiveReason,
        setSessionEndReason,
        hasExplicitSessionEndReason,
        markCrash,
        cleanup,
        cleanupConfirmed,
        suspendAndExit() {
            if (cleanupStarted) throw new Error('Session is already closing')
            suspending = true
            void cleanupAndExit()
        },
        cleanupAndExit,
        registerProcessHandlers
    }
}

export function setControlledByUser(session: ApiSessionClient, mode: 'local' | 'remote' | 'pty'): void {
    session.updateAgentState((currentState) => ({
        ...currentState,
        controlledByUser: mode === 'local',
        // Persist the launch mode so reopen/resume can restore it. 'pty' is an
        // immutable launch identity (the web gates the agent-terminal toggle on
        // it), so once set it must survive later local/remote collaboration-mode
        // changes — otherwise a pty→local→pty handoff reports external mode
        // 'remote' and would rewrite it, hiding the terminal toggle for a session
        // whose PTY is still running.
        startingMode: currentState.startingMode === 'pty' ? 'pty' : mode
    }))
    // Also surface it in metadata so the web can gate the agent-terminal toggle
    // (only PTY sessions have an agent PTY to view).
    session.updateMetadata((metadata) => ({
        ...metadata,
        startingMode: metadata.startingMode === 'pty' ? 'pty' : mode
    }))
}

export function createModeChangeHandler(session: ApiSessionClient): (mode: 'local' | 'remote') => void {
    return (mode) => {
        session.sendSessionEvent({ type: 'switch', mode })
        setControlledByUser(session, mode)
    }
}
