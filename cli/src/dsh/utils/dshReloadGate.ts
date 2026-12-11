import type { AgentMessage } from '@/agent/types'
import { DshPluginToolTracker } from './dshPluginTools'
import { readDshLaunchFingerprint } from './dshProfileFingerprint'

export type DshReloadGateOptions = {
    /** Profile directory to fingerprint (default: resolveDshProfileDir()). */
    profileDir?: string
    /** Home-level overlay to fingerprint (default: resolveDshHomePatchPath()). */
    homePatchPath?: string
    /** ACP process spawn directory (default: process.cwd()), not the ACP session directory. */
    cwd?: string
    /** Injectable fingerprint reader for tests. Null means an installation is in progress. */
    readFingerprint?: () => Promise<string | null>
    /** Injectable wait for tests (default: setTimeout). */
    wait?: (ms: number) => Promise<void>
    /** Injectable millisecond clock for the candidate failure backoff. */
    now?: () => number
}

/** How long a changed profile has to hold still before it counts as changed
 * (see DshReloadGate.getCandidate). */
export const PROFILE_SETTLE_MS = 250

/** How many settle rounds a still-changing profile gets before the change is
 * given up on for this message (a later message re-checks from scratch). */
export const PROFILE_SETTLE_ROUNDS = 4

const CANDIDATE_FAILURE_BACKOFF_MS = 5_000
const MAX_CANDIDATE_FAILURE_BACKOFF_MS = 60_000
const MAX_REMEMBERED_CANDIDATES = 64

/**
 * Answers one question for the DSH launcher: must the dsh child be replaced
 * before the next message runs?
 *
 * The `dsh --profile acp` child reads its profile once, at startup: live
 * reload is disabled for ACP, so an edited model table or gateway route, a
 * newly installed plugin, a changed lockfile — none of it reaches a running
 * session until the process starts again. Rather than restarting every
 * session the moment a file changes (which interrupted idle sessions, fired
 * per edit instead of per use, and could land under a message the launcher
 * was already holding), the launcher asks this gate right before it
 * dispatches each message, with the batch in hand and inside its own loop:
 *
 *   1. the launch fingerprint differs from what the current child was
 *      started with — the tracked files' content (utils/dshProfileFingerprint)
 *      plus the identity of the dsh executable and the explicitly passed
 *      patch files, or
 *   2. dsh itself said the child needs a restart — a completed
 *      plugin_manager change whose result is marked "restart-required" (see
 *      DshPluginToolTracker).
 *
 * A fingerprint of null means DSH's own package manager (or its compatibility
 * writer) still owns the profile: the write is not finished, so the change
 * does not count and the live child keeps serving turns until it is.
 *
 * A candidate generation that could not start or restore is remembered with
 * a backoff, so the next messages keep serving on the live child instead of
 * retrying a broken update per message; a different generation (the update
 * was repaired) is tried immediately.
 *
 * So a reload only happens for a session that is about to be used, covers
 * every change made since that session's last start, and cannot race the
 * loop: nothing outside the loop restarts the child.
 */
export class DshReloadGate {
    private readonly read: () => Promise<string | null>
    private readonly wait: (ms: number) => Promise<void>
    private readonly now: () => number
    private readonly tools = new DshPluginToolTracker()
    private readonly candidateFailures = new Map<string, { delay: number; retryAt: number }>()
    /** undefined before the first spawn; null for a spawn during a write. */
    private spawnedWith: string | null | undefined
    private restartRequested = false

    constructor(options: DshReloadGateOptions = {}) {
        this.read = options.readFingerprint ?? (() => readDshLaunchFingerprint(process.env, options))
        this.wait = options.wait ?? ((ms) => new Promise((resolve) => { setTimeout(resolve, ms) }))
        this.now = options.now ?? (() => performance.now())
    }

    /**
     * The launch fingerprint as it is right now. Read before a child is
     * spawned and again before each message, so a change that lands while
     * the child is starting still counts as a change.
     */
    capture(): Promise<string | null> {
        return this.read()
    }

    /**
     * Call right before a dsh child is spawned: what is on disk at this
     * moment is what that child will load. Taken before the spawn rather
     * than after the handshake, so a change that lands while the child is
     * starting still counts as a change.
     */
    async armBeforeSpawn(): Promise<void> {
        this.spawnedWith = await this.capture()
    }

    /**
     * Call once the newly spawned child is established: whatever the
     * previous child still had in flight must not count as a new change.
     */
    noteSpawned(fingerprint = this.spawnedWith): void {
        this.spawnedWith = fingerprint
        if (typeof fingerprint === 'string') this.candidateFailures.delete(fingerprint)
        this.tools.reset()
        this.restartRequested = false
    }

    /** Feed every agent message from the backend stream; a completed
     * plugin_manager change that dsh marks "restart-required" asks for the
     * child to be replaced before the next message. */
    observeAgentMessage(message: AgentMessage): void {
        if (this.tools.observe(message)) {
            this.restartRequested = true
        }
    }

    /** Remember a candidate that could not start or restore. Other generations
     * may still be attempted immediately. */
    noteCandidateFailure(fingerprint: string): void {
        const previous = this.candidateFailures.get(fingerprint)
        const delay = previous ? Math.min(previous.delay * 2, MAX_CANDIDATE_FAILURE_BACKOFF_MS) : CANDIDATE_FAILURE_BACKOFF_MS
        // Keep the most recently failed generations without growing for the
        // full lifetime of a session that sees many updates.
        this.candidateFailures.delete(fingerprint)
        this.candidateFailures.set(fingerprint, { delay, retryAt: this.now() + delay })
        if (this.candidateFailures.size > MAX_REMEMBERED_CANDIDATES) {
            const oldest = this.candidateFailures.keys().next()
            if (!oldest.done) this.candidateFailures.delete(oldest.value)
        }
    }

    /** True while a failed generation is still in its cooldown. */
    isCandidateCoolingDown(fingerprint: string): boolean {
        const failure = this.candidateFailures.get(fingerprint)
        return failure !== undefined && this.now() < failure.retryAt
    }

    /** The stable generation to try, or null if the current child should keep serving. */
    async getCandidate(): Promise<string | null> {
        if (this.spawnedWith === undefined) return null
        let current = await this.capture()
        if (current === null || !this.shouldTry(current)) return null
        // Follow the actual writer locks, plus a stability check for editors,
        // file sync and installers that do not use those locks. Return the
        // exact stable generation: recapturing it could select a partial edit.
        for (let round = 0; round < PROFILE_SETTLE_ROUNDS; round++) {
            await this.wait(PROFILE_SETTLE_MS)
            const again = await this.capture()
            if (again === null) return null
            if (again === current) return this.shouldTry(again) ? again : null
            current = again
        }
        return null
    }

    /** True when the child must be replaced before the next message runs. */
    async needsReload(): Promise<boolean> {
        return await this.getCandidate() !== null
    }

    private shouldTry(fingerprint: string): boolean {
        return (fingerprint !== this.spawnedWith || this.restartRequested) && !this.isCandidateCoolingDown(fingerprint)
    }
}
