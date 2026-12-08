import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, watch, writeFileSync, type FSWatcher } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { configuration } from '@/configuration'
import { logger } from '@/ui/logger'
import { buildHubRequestHeaders } from './hubExtraHeaders'

/** Default number of consecutive connect failures before rotating to the next hub entry. */
export const DEFAULT_FAILOVER_AFTER = 3

/** Socket.IO connect handshake timeout (ms) so blackholed entries fail over in < 25s (3 × 8s). */
export const DEFAULT_SOCKET_CONNECT_TIMEOUT_MS = 8_000

/** Sliding window (ms) for detecting short-lived disconnect flaps. */
export const DEFAULT_FLAP_WINDOW_MS = 5 * 60 * 1000

/** Connections that drop within this lifetime (ms) after connecting count as short-lived flaps. */
export const DEFAULT_FLAP_MAX_LIFETIME_MS = 60_000

/** Number of short-lived flaps within the sliding window that triggers hub entry failover. */
export const DEFAULT_FLAP_FAILOVER_THRESHOLD = 3

/** Interval (ms) between out-of-band `/health` probes of the primary entry while on a fallback. */
export const DEFAULT_PRIMARY_PROBE_INTERVAL_MS = 3 * 60 * 1000

/** Per-probe timeout (ms) for out-of-band `GET <primary>/health` checks. */
export const DEFAULT_PRIMARY_PROBE_TIMEOUT_MS = 5_000

/** Consecutive healthy `/health` responses required before failing back to the primary entry. */
export const DEFAULT_PRIMARY_PROBE_SUCCESS_THRESHOLD = 2

/** Lightweight poll fallback interval (ms) alongside `fs.watch` for active hub entry state file sync. */
export const DEFAULT_STATE_SYNC_POLL_MS = 2_000

/** Filename under `~/.hapi/` (or `HAPI_HOME`) where the runner atomically publishes its active hub entry. */
export const ACTIVE_HUB_ENTRY_FILENAME = 'active-hub-entry.json'

/** Environment variable carrying the runner's active hub entry into spawned session children. */
export const HUB_ENTRY_ENV_VAR = 'HAPI_HUB_ENTRY'

export type HubEntryChangeReason =
    | 'connect-failure'
    | 'flap'
    | 'primary-recovered'
    | 'rest-failover'
    | 'external-sync'
    | 'manual'

export type HubEntryChangeListener = (
    entry: string,
    reason: HubEntryChangeReason,
    previousEntry: string
) => void

export interface PersistedActiveHubEntry {
    url: string
    primaryUrl: string
    fallbackUrls: string[]
    updatedAt: number
    runnerPid: number
}

export interface HubEntryManagerOptions {
    primaryUrl: string
    fallbackUrlsEnv?: string
    /** Preferred initial active entry if it belongs to the configured ring (e.g. from HAPI_HUB_ENTRY). */
    initialActiveUrl?: string
    /** Consecutive connect failures before rotating to the next entry (default 3). */
    failoverAfter?: number
    /** Sliding window (ms) for short-lived disconnect flap detection (default 5 min). */
    flapWindowMs?: number
    /** Disconnects within this duration (ms) of connect count as flaps (default 60s). */
    flapMaxLifetimeMs?: number
    /** Number of flaps within `flapWindowMs` that triggers failover (default 3). */
    flapThreshold?: number
    /** Enable out-of-band `/health` probing of primary while dwelling on fallback (default true). */
    enablePrimaryProbe?: boolean
    /** Interval (ms) between `/health` probes while on fallback (default 3 min). */
    primaryProbeIntervalMs?: number
    /** Timeout (ms) per `/health` probe request (default 5s). */
    primaryProbeTimeoutMs?: number
    /** Consecutive healthy `/health` responses required before switching back to primary (default 2). */
    primaryProbeSuccessThreshold?: number
    /** Fetch implementation used for `/health` probes (injectable for tests). */
    fetchImpl?: typeof globalThis.fetch
    /** Clock source in ms (injectable for deterministic tests). */
    now?: () => number
    /** Path to `active-hub-entry.json`, or `null` to disable disk state reads/writes. */
    stateFilePath?: string | null
    /** Persist active entry updates atomically to `stateFilePath` (Runner role). */
    persistState?: boolean
    /** Watch/poll `stateFilePath` for Runner-initiated entry switches (Session role). */
    watchStateFile?: boolean
    /** Poll interval (ms) for state file sync fallback (default 2s). */
    stateSyncPollMs?: number
}

/** Strips surrounding whitespace and any trailing slashes from a hub entry URL. */
export function normalizeHubEntryUrl(raw: string): string {
    return raw.trim().replace(/\/+$/, '')
}

/**
 * Builds the hub entry rotation ring: primary entry first, followed by
 * comma-separated fallback entries. Trailing slashes are strictly stripped
 * from BOTH primary and all fallback entries, and blanks/duplicates are dropped.
 */
export function buildHubEntryRotation(primaryUrl: string, fallbackUrlsEnv: string | undefined): string[] {
    const primary = normalizeHubEntryUrl(primaryUrl)
    const entries: string[] = primary ? [primary] : []
    for (const rawEntry of (fallbackUrlsEnv ?? '').split(',')) {
        const entry = normalizeHubEntryUrl(rawEntry)
        if (!entry || entries.includes(entry)) continue
        entries.push(entry)
    }
    return entries
}

/**
 * Parses `HAPI_API_FAILOVER_AFTER` (minimum 1). Unset, non-numeric or
 * non-positive values fall back to `DEFAULT_FAILOVER_AFTER` (3).
 */
export function resolveFailoverThreshold(envValue: string | undefined): number {
    const parsed = Number.parseInt((envValue ?? '').trim(), 10)
    if (!Number.isFinite(parsed) || parsed < 1) {
        return DEFAULT_FAILOVER_AFTER
    }
    return parsed
}

export function activeHubEntryFilePath(homeDir: string = configuration.happyHomeDir): string {
    return join(homeDir, ACTIVE_HUB_ENTRY_FILENAME)
}

/**
 * Atomically writes the runner's currently active hub entry to disk via
 * sibling temp file + `renameSync` so session processes never see partial JSON.
 */
export function writeActiveHubEntryFile(
    record: PersistedActiveHubEntry,
    filePath: string = activeHubEntryFilePath()
): void {
    const normalized: PersistedActiveHubEntry = {
        url: normalizeHubEntryUrl(record.url),
        primaryUrl: normalizeHubEntryUrl(record.primaryUrl),
        fallbackUrls: record.fallbackUrls.map(normalizeHubEntryUrl).filter(Boolean),
        updatedAt: record.updatedAt,
        runnerPid: record.runnerPid,
    }
    const dir = dirname(filePath)
    const tmpPath = join(dir, `.${basename(filePath)}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`)
    try {
        if (!existsSync(dir)) {
            mkdirSync(dir, { recursive: true })
        }
        writeFileSync(tmpPath, JSON.stringify(normalized, null, 2), 'utf-8')
        renameSync(tmpPath, filePath)
    } catch (error) {
        try {
            if (existsSync(tmpPath)) unlinkSync(tmpPath)
        } catch {
            // Best-effort temp cleanup
        }
        logger.debug('[HUB ENTRY] Failed to persist active hub entry state', error)
    }
}

export function readActiveHubEntryFile(
    filePath: string = activeHubEntryFilePath()
): PersistedActiveHubEntry | null {
    try {
        if (!existsSync(filePath)) return null
        const raw = JSON.parse(readFileSync(filePath, 'utf-8')) as Record<string, unknown>
        if (!raw || typeof raw !== 'object') return null
        const url = typeof raw.url === 'string' ? normalizeHubEntryUrl(raw.url) : ''
        const primaryUrl = typeof raw.primaryUrl === 'string' ? normalizeHubEntryUrl(raw.primaryUrl) : ''
        const updatedAt = typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0
        const runnerPid = typeof raw.runnerPid === 'number' && Number.isFinite(raw.runnerPid) ? raw.runnerPid : 0
        const fallbackUrls = Array.isArray(raw.fallbackUrls)
            ? raw.fallbackUrls
                .filter((item): item is string => typeof item === 'string')
                .map(normalizeHubEntryUrl)
                .filter(Boolean)
            : []
        if (!url || !primaryUrl) return null
        return { url, primaryUrl, fallbackUrls, updatedAt, runnerPid }
    } catch {
        return null
    }
}

const NETWORK_ERROR_CODES: ReadonlySet<string> = new Set([
    'ECONNREFUSED',
    'ECONNRESET',
    'ECONNABORTED',
    'ETIMEDOUT',
    'ENOTFOUND',
    'EAI_AGAIN',
    'EHOSTUNREACH',
    'ENETUNREACH',
    'EPIPE',
    'ERR_NETWORK',
    'UND_ERR_CONNECT_TIMEOUT',
    'UND_ERR_SOCKET',
    'UND_ERR_HEADERS_TIMEOUT',
])

/**
 * Determines whether a REST failure indicates an unreachable hub entry (transport
 * failure, timeout, or edge gateway 502/504) that should trigger failover to the
 * next candidate entry. Explicit aborts and HTTP 4xx/500/503 responses are NOT
 * treated as entry-level network failures.
 */
export function isNetworkFailoverError(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false
    const err = error as {
        name?: unknown
        code?: unknown
        isAxiosError?: unknown
        response?: { status?: unknown } | null
        cause?: { code?: unknown } | null
    }

    if (err.code === 'ERR_CANCELED' || err.name === 'AbortError' || err.name === 'CanceledError') {
        return false
    }

    if (err.isAxiosError === true) {
        if (!err.response) return true
        const status = err.response.status
        return status === 502 || status === 504
    }

    if (err.response && typeof err.response.status === 'number') {
        return err.response.status === 502 || err.response.status === 504
    }

    if (typeof err.code === 'string' && NETWORK_ERROR_CODES.has(err.code)) {
        return true
    }

    if (typeof err.cause?.code === 'string' && NETWORK_ERROR_CODES.has(err.cause.code)) {
        return true
    }

    if (error instanceof TypeError) {
        return true
    }

    return false
}

export class HubEntryManager {
    private readonly entries: readonly string[]
    private activeIndex = 0
    private connectFailureStreak = 0
    private readonly failoverAfter: number
    private readonly flapWindowMs: number
    private readonly flapMaxLifetimeMs: number
    private readonly flapThreshold: number
    private flapTimestamps: number[] = []
    private lastConnectedAt: number | null = null

    private readonly enablePrimaryProbe: boolean
    private readonly primaryProbeIntervalMs: number
    private readonly primaryProbeTimeoutMs: number
    private readonly primaryProbeSuccessThreshold: number
    private readonly fetchImpl: typeof globalThis.fetch
    private readonly now: () => number
    private primaryProbeTimer: ReturnType<typeof setTimeout> | null = null
    private primaryProbeAbortController: AbortController | null = null
    private primaryProbeInFlight = false
    private primaryHealthyStreak = 0

    private readonly stateFilePath: string | null
    private readonly persistState: boolean
    private readonly stateSyncPollMs: number
    private stateWatcher: FSWatcher | null = null
    private statePollTimer: ReturnType<typeof setInterval> | null = null
    private lastSyncedStateUpdatedAt = 0

    private readonly listeners = new Set<HubEntryChangeListener>()
    private disposed = false

    constructor(options: HubEntryManagerOptions) {
        const ring = buildHubEntryRotation(options.primaryUrl, options.fallbackUrlsEnv)
        this.entries = ring.length > 0 ? ring : [normalizeHubEntryUrl(options.primaryUrl)]
        this.failoverAfter = options.failoverAfter ?? DEFAULT_FAILOVER_AFTER
        this.flapWindowMs = options.flapWindowMs ?? DEFAULT_FLAP_WINDOW_MS
        this.flapMaxLifetimeMs = options.flapMaxLifetimeMs ?? DEFAULT_FLAP_MAX_LIFETIME_MS
        this.flapThreshold = options.flapThreshold ?? DEFAULT_FLAP_FAILOVER_THRESHOLD

        this.enablePrimaryProbe = options.enablePrimaryProbe ?? true
        this.primaryProbeIntervalMs = options.primaryProbeIntervalMs ?? DEFAULT_PRIMARY_PROBE_INTERVAL_MS
        this.primaryProbeTimeoutMs = options.primaryProbeTimeoutMs ?? DEFAULT_PRIMARY_PROBE_TIMEOUT_MS
        this.primaryProbeSuccessThreshold = options.primaryProbeSuccessThreshold ?? DEFAULT_PRIMARY_PROBE_SUCCESS_THRESHOLD
        this.fetchImpl = options.fetchImpl ?? globalThis.fetch
        this.now = options.now ?? Date.now

        this.stateFilePath = options.stateFilePath ?? null
        this.persistState = options.persistState ?? false
        this.stateSyncPollMs = options.stateSyncPollMs ?? DEFAULT_STATE_SYNC_POLL_MS

        // Resolve initial active entry:
        // 1. If reading from runner's state file (non-runner role) and a matching entry exists, adopt it.
        // 2. Otherwise, honor initialActiveUrl (e.g. HAPI_HUB_ENTRY passed at spawn) if it's in our ring.
        let adoptedFromState = false
        if (this.stateFilePath && !this.persistState) {
            const persisted = readActiveHubEntryFile(this.stateFilePath)
            if (persisted && persisted.primaryUrl === this.entries[0]) {
                this.lastSyncedStateUpdatedAt = persisted.updatedAt
                const persistedIdx = this.entries.indexOf(persisted.url)
                if (persistedIdx !== -1) {
                    this.activeIndex = persistedIdx
                    adoptedFromState = true
                }
            }
        }
        if (!adoptedFromState && options.initialActiveUrl) {
            const normalizedInitial = normalizeHubEntryUrl(options.initialActiveUrl)
            const initialIdx = this.entries.indexOf(normalizedInitial)
            if (initialIdx !== -1) {
                this.activeIndex = initialIdx
            }
        }

        if (options.watchStateFile && this.stateFilePath) {
            this.startWatchingStateFile()
        }
    }

    getEntries(): readonly string[] {
        return this.entries
    }

    getPrimaryBaseUrl(): string {
        return this.entries[0]
    }

    getFallbackUrls(): string[] {
        return this.entries.slice(1)
    }

    getActiveBaseUrl(): string {
        return this.entries[this.activeIndex] ?? this.entries[0]
    }

    getActiveIndex(): number {
        return this.activeIndex
    }

    isOnFallback(): boolean {
        return this.activeIndex !== 0
    }

    hasFallbacks(): boolean {
        return this.entries.length > 1
    }

    getFailoverAfter(): number {
        return this.failoverAfter
    }

    getConnectFailureStreak(): number {
        return this.connectFailureStreak
    }

    getPrimaryHealthyStreak(): number {
        return this.primaryHealthyStreak
    }

    isPrimaryProbeArmed(): boolean {
        return this.primaryProbeTimer !== null
    }

    /**
     * Returns candidate base URLs in priority order starting from the currently
     * active entry, followed by the remaining entries around the ring.
     */
    getCandidateUrls(): string[] {
        if (this.entries.length <= 1) {
            return [this.entries[0]]
        }
        const candidates: string[] = []
        for (let offset = 0; offset < this.entries.length; offset += 1) {
            candidates.push(this.entries[(this.activeIndex + offset) % this.entries.length])
        }
        return candidates
    }

    onChange(listener: HubEntryChangeListener): () => void {
        this.listeners.add(listener)
        return () => {
            this.listeners.delete(listener)
        }
    }

    /**
     * Persists the currently active entry to `stateFilePath` if persistence is enabled.
     */
    persistCurrentEntry(): void {
        if (!this.persistState || !this.stateFilePath || this.disposed) return
        writeActiveHubEntryFile({
            url: this.getActiveBaseUrl(),
            primaryUrl: this.getPrimaryBaseUrl(),
            fallbackUrls: this.getFallbackUrls(),
            updatedAt: this.now(),
            runnerPid: process.pid,
        }, this.stateFilePath)
    }

    /**
     * Record a successful Socket.IO handshake on the active entry.
     * Clears the consecutive connect failure streak and — while dwelling on a
     * fallback entry — arms out-of-band Make-Before-Break `/health` probing of
     * the primary entry.
     */
    recordConnect(): void {
        if (this.disposed) return
        this.connectFailureStreak = 0
        this.lastConnectedAt = this.now()
        if (this.persistState) {
            this.persistCurrentEntry()
        }
        if (this.isOnFallback() && this.enablePrimaryProbe) {
            this.startPrimaryProbe()
        } else {
            this.stopPrimaryProbe()
        }
    }

    /**
     * Record a Socket.IO disconnect on the active entry. Short-lived connections
     * that drop within `flapMaxLifetimeMs` are recorded in a sliding window; once
     * `flapThreshold` flaps accumulate within `flapWindowMs`, rotates to the next
     * entry so intermittent RST/half-open flapping cannot keep a client pinned on
     * a degraded origin.
     *
     * Returns `true` if this disconnect triggered an entry switch.
     */
    recordDisconnect(reason?: string): boolean {
        if (this.disposed) return false
        const currentTime = this.now()
        const connectedAt = this.lastConnectedAt
        this.lastConnectedAt = null

        if (reason === 'io client disconnect') {
            return false
        }

        if (connectedAt !== null && currentTime - connectedAt <= this.flapMaxLifetimeMs) {
            this.flapTimestamps.push(currentTime)
            const cutoff = currentTime - this.flapWindowMs
            this.flapTimestamps = this.flapTimestamps.filter((ts) => ts >= cutoff)
            if (this.entries.length > 1 && this.flapTimestamps.length >= this.flapThreshold) {
                return this.rotateToNext('flap')
            }
        }
        return false
    }

    /**
     * Record a Socket.IO `connect_error` on the active entry. Rotates to the next
     * entry once `failoverAfter` consecutive failures occur.
     *
     * Returns `true` if this failure triggered an entry switch.
     */
    recordConnectError(): boolean {
        if (this.disposed) return false
        this.connectFailureStreak += 1
        if (this.entries.length > 1 && this.connectFailureStreak >= this.failoverAfter) {
            return this.rotateToNext('connect-failure')
        }
        return false
    }

    /** Rotate to the next entry in the ring. No-op for single-entry configs. */
    rotateToNext(reason: HubEntryChangeReason = 'manual'): boolean {
        if (this.disposed || this.entries.length <= 1) return false
        const nextIndex = (this.activeIndex + 1) % this.entries.length
        return this.switchToIndex(nextIndex, reason)
    }

    /** Select a specific known entry in the ring as active. */
    selectEntry(url: string, reason: HubEntryChangeReason = 'manual'): boolean {
        if (this.disposed) return false
        const normalized = normalizeHubEntryUrl(url)
        const nextIndex = this.entries.indexOf(normalized)
        if (nextIndex === -1 || nextIndex === this.activeIndex) {
            return false
        }
        return this.switchToIndex(nextIndex, reason)
    }

    private switchToIndex(nextIndex: number, reason: HubEntryChangeReason): boolean {
        if (this.disposed || nextIndex === this.activeIndex || nextIndex < 0 || nextIndex >= this.entries.length) {
            return false
        }
        const previousEntry = this.getActiveBaseUrl()
        this.activeIndex = nextIndex
        const nextEntry = this.getActiveBaseUrl()
        this.connectFailureStreak = 0
        this.flapTimestamps = []
        this.lastConnectedAt = null
        this.stopPrimaryProbe()

        if (this.persistState) {
            this.persistCurrentEntry()
        }

        logger.debug(`[HUB ENTRY] switched active hub entry ${previousEntry} -> ${nextEntry} (reason=${reason})`)

        for (const listener of [...this.listeners]) {
            try {
                listener(nextEntry, reason, previousEntry)
            } catch (error) {
                logger.debug('[HUB ENTRY] onChange listener threw', error)
            }
        }
        return true
    }

    /**
     * Arms periodic out-of-band `/health` probing of the primary entry while on a
     * fallback. Never tears down the working fallback connection until the primary
     * passes `primaryProbeSuccessThreshold` consecutive health probes.
     */
    startPrimaryProbe(): void {
        if (this.disposed || !this.enablePrimaryProbe || !this.isOnFallback()) {
            return
        }
        if (this.primaryProbeTimer !== null) {
            return
        }
        this.scheduleNextPrimaryProbe()
    }

    private scheduleNextPrimaryProbe(): void {
        if (this.disposed || !this.enablePrimaryProbe || !this.isOnFallback()) {
            return
        }
        if (this.primaryProbeTimer !== null) {
            clearTimeout(this.primaryProbeTimer)
        }
        this.primaryProbeTimer = setTimeout(() => {
            this.primaryProbeTimer = null
            void this.probePrimaryOnce()
        }, this.primaryProbeIntervalMs)
        this.primaryProbeTimer.unref?.()
    }

    stopPrimaryProbe(): void {
        if (this.primaryProbeTimer !== null) {
            clearTimeout(this.primaryProbeTimer)
            this.primaryProbeTimer = null
        }
        if (this.primaryProbeAbortController) {
            this.primaryProbeAbortController.abort()
            this.primaryProbeAbortController = null
        }
        this.primaryHealthyStreak = 0
    }

    /**
     * Performs a single out-of-band `GET <primary>/health` probe with a 5s timeout.
     * Switches back to primary ONLY after `primaryProbeSuccessThreshold` (default 2)
     * consecutive healthy responses; otherwise leaves the active fallback untouched.
     */
    async probePrimaryOnce(): Promise<boolean> {
        if (this.disposed || !this.isOnFallback() || this.primaryProbeInFlight) {
            return false
        }
        this.primaryProbeInFlight = true
        const controller = new AbortController()
        this.primaryProbeAbortController = controller
        const timeout = setTimeout(() => {
            controller.abort()
        }, this.primaryProbeTimeoutMs)
        timeout.unref?.()

        const primaryUrl = this.getPrimaryBaseUrl()
        let healthy = false
        try {
            const response = await this.fetchImpl(`${primaryUrl}/health`, {
                method: 'GET',
                headers: buildHubRequestHeaders({}),
                signal: controller.signal,
            })
            healthy = response.ok
            await response.body?.cancel?.().catch(() => undefined)
        } catch {
            healthy = false
        } finally {
            clearTimeout(timeout)
            if (this.primaryProbeAbortController === controller) {
                this.primaryProbeAbortController = null
            }
            this.primaryProbeInFlight = false
        }

        if (this.disposed || !this.isOnFallback()) {
            return false
        }

        if (healthy) {
            this.primaryHealthyStreak += 1
            logger.debug(
                `[HUB ENTRY] primary health probe succeeded (${this.primaryHealthyStreak}/${this.primaryProbeSuccessThreshold}) for ${primaryUrl}`
            )
            if (this.primaryHealthyStreak >= this.primaryProbeSuccessThreshold) {
                this.switchToIndex(0, 'primary-recovered')
                return true
            }
            this.scheduleNextPrimaryProbe()
            return true
        }

        if (this.primaryHealthyStreak > 0) {
            logger.debug(`[HUB ENTRY] primary health probe failed for ${primaryUrl}; resetting healthy streak`)
        }
        this.primaryHealthyStreak = 0
        this.scheduleNextPrimaryProbe()
        return false
    }

    /**
     * Execute an HTTP REST call against candidate hub entries starting from the
     * currently active entry. When a candidate fails with a network/gateway error,
     * automatically tries the next candidate and promotes the succeeding entry as
     * active (notifying listeners and persisting state when enabled).
     */
    async executeRestWithFailover<T>(
        request: (baseUrl: string) => Promise<T>,
        options: {
            isRetryable?: (error: unknown) => boolean
            allowFailover?: boolean
        } = {}
    ): Promise<T> {
        if (this.stateFilePath && !this.persistState) {
            this.syncFromStateFile()
        }
        const candidates = options.allowFailover === false
            ? [this.getActiveBaseUrl()]
            : this.getCandidateUrls()
        const isRetryable = options.isRetryable ?? isNetworkFailoverError

        let lastError: unknown
        for (let i = 0; i < candidates.length; i += 1) {
            const candidate = candidates[i]
            try {
                const result = await request(candidate)
                if (candidate !== this.getActiveBaseUrl()) {
                    this.selectEntry(candidate, 'rest-failover')
                }
                return result
            } catch (error) {
                lastError = error
                const hasMore = i + 1 < candidates.length
                if (!hasMore || !isRetryable(error)) {
                    throw error
                }
                logger.debug(
                    `[HUB ENTRY] REST call failed on ${candidate}, trying fallback entry ${candidates[i + 1]}`,
                    error instanceof Error ? error.message : String(error)
                )
            }
        }
        throw lastError
    }

    /**
     * Checks `active-hub-entry.json` written by the runner. Adopts a newer entry
     * if it matches our logical primary URL and belongs to our configured ring.
     * Ignores unchanged or older timestamps so a stale file cannot fight local failover.
     */
    syncFromStateFile(): boolean {
        if (this.disposed || !this.stateFilePath || this.persistState) {
            return false
        }
        const record = readActiveHubEntryFile(this.stateFilePath)
        if (!record) return false
        if (record.primaryUrl !== this.getPrimaryBaseUrl()) {
            return false
        }
        if (record.updatedAt <= this.lastSyncedStateUpdatedAt) {
            return false
        }
        this.lastSyncedStateUpdatedAt = record.updatedAt
        if (!this.entries.includes(record.url)) {
            return false
        }
        if (record.url === this.getActiveBaseUrl()) {
            return false
        }
        return this.selectEntry(record.url, 'external-sync')
    }

    private startWatchingStateFile(): void {
        if (!this.stateFilePath || this.stateWatcher || this.statePollTimer) return
        const targetDir = dirname(this.stateFilePath)
        const targetFile = basename(this.stateFilePath)
        try {
            if (existsSync(targetDir)) {
                this.stateWatcher = watch(targetDir, (_eventType, filename) => {
                    if (!filename || filename === targetFile) {
                        this.syncFromStateFile()
                    }
                })
                this.stateWatcher.on('error', () => {
                    // Fallback poll timer continues working if fs.watch errors.
                })
                this.stateWatcher.unref?.()
            }
        } catch {
            // fs.watch may be unavailable in restricted environments; poll timer covers it.
        }
        this.statePollTimer = setInterval(() => {
            this.syncFromStateFile()
        }, this.stateSyncPollMs)
        this.statePollTimer.unref?.()
    }

    dispose(): void {
        if (this.disposed) return
        this.disposed = true
        this.stopPrimaryProbe()
        if (this.stateWatcher) {
            try {
                this.stateWatcher.close()
            } catch {
                // Already closed
            }
            this.stateWatcher = null
        }
        if (this.statePollTimer) {
            clearInterval(this.statePollTimer)
            this.statePollTimer = null
        }
        this.listeners.clear()
    }
}

// --- Process-wide shared HubEntryManager ---

let overrideSharedManager: HubEntryManager | null = null
let defaultSharedManager: HubEntryManager | null = null
let defaultSharedConfigKey: string | null = null

function currentDefaultConfigKey(): string {
    return `${configuration.apiUrl}\0${process.env.HAPI_API_FALLBACK_URLS ?? ''}\0${process.env[HUB_ENTRY_ENV_VAR] ?? ''}\0${process.env.HAPI_API_FAILOVER_AFTER ?? ''}`
}

/**
 * Registers (or clears with `null`) an explicit process-wide `HubEntryManager`
 * (e.g. the runner's persistent manager or a test fixture).
 */
export function setSharedHubEntryManager(manager: HubEntryManager | null): void {
    overrideSharedManager = manager
}

/**
 * Returns the process-wide `HubEntryManager`. Automatically re-initializes if
 * `configuration.apiUrl` or failover env vars change (important for tests).
 */
export function getSharedHubEntryManager(): HubEntryManager {
    if (overrideSharedManager) {
        return overrideSharedManager
    }
    const key = currentDefaultConfigKey()
    if (!defaultSharedManager || defaultSharedConfigKey !== key) {
        defaultSharedManager?.dispose()
        const ring = buildHubEntryRotation(configuration.apiUrl, process.env.HAPI_API_FALLBACK_URLS)
        defaultSharedManager = new HubEntryManager({
            primaryUrl: configuration.apiUrl,
            fallbackUrlsEnv: process.env.HAPI_API_FALLBACK_URLS,
            initialActiveUrl: process.env[HUB_ENTRY_ENV_VAR],
            failoverAfter: resolveFailoverThreshold(process.env.HAPI_API_FAILOVER_AFTER),
            enablePrimaryProbe: false,
            stateFilePath: ring.length > 1 ? activeHubEntryFilePath() : null,
            persistState: false,
            watchStateFile: false,
        })
        defaultSharedConfigKey = key
    }
    return defaultSharedManager
}

/** Resets the cached default shared manager (for tests). */
export function resetSharedHubEntryManagerForTests(): void {
    overrideSharedManager = null
    defaultSharedManager?.dispose()
    defaultSharedManager = null
    defaultSharedConfigKey = null
}

/**
 * Returns the currently active normalized Hub base URL. If `explicitApiUrl` is
 * provided, returns it normalized verbatim; otherwise reads from the shared
 * `HubEntryManager` (syncing with `active-hub-entry.json` when fallbacks exist).
 */
export function getActiveHubBaseUrl(explicitApiUrl?: string): string {
    if (explicitApiUrl !== undefined) {
        return normalizeHubEntryUrl(explicitApiUrl)
    }
    const manager = getSharedHubEntryManager()
    if (manager.hasFallbacks()) {
        manager.syncFromStateFile()
    }
    return manager.getActiveBaseUrl()
}
