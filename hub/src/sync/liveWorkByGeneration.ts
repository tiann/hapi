/**
 * Generation-keyed durable live-work (#2658).
 *
 * One record per worker owner. Map keys are
 * `liveWorkOwnerKey(machineId, hostPid, hostStartMarker)` — hostStartMarker is
 * the generation identity used everywhere else; machineId + hostPid complete the
 * owner so same-second start markers cannot merge distinct PIDs.
 *
 * Contract — clear only on an authoritative exit (#2697):
 *   A generation's durable latch is cleared solely by an authoritative exit
 *   for that exact owner (machineId + hostPid + processStartMarker):
 *     - a worker-stamped `session-end` for that generation (generation-bound
 *       terminal record — accepted even when a replacement owns the row).
 *       CLI must omit owner stamps when runtime shutdown is unconfirmed
 *       (Codex app-server kill failed / ownership retained) so ordinary
 *       lifecycle end cannot clear-while-live; unstamped end updates the
 *       row only and strands Archive until a stamped end or recovery route, or
 *     - the owning runner's `session-child-exited` notice **only when no
 *       descendant was ever registered for that generation** (wrapper exit is
 *       authoritative about the wrapper, not about owned runtimes / tool
 *       children). If descendants were registered (or the flavor can own an
 *       outliving app-server), child-exit alone strands — do not clear.
 *   A clear writes `metadata.liveWorkGenerationExits[ownerKey]` (hub-owned)
 *   then drops that owner's latch, pending requests and transient/derived bits.
 *   Later reports for an exited owner never re-latch.
 *
 *   NOT authoritative — never clear a generation: ProbeSessionExit
 *   `already_gone` / `stopped` / `still_alive` / `unknown`, process-group
 *   scans, /proc reads, heartbeat gaps, empty snapshots, the Codex registry.
 *   A probe is not proof in either direction for clear decisions.
 *
 *   Strand + route (never clear without an exit record; never block without a
 *   route): a prior generation whose runner died without emitting an exit
 *   event keeps its latch and Archive refuses (`archive-session-working`).
 *   The route out is #2660 (launch-time containment / generation tombstones)
 *   or explicit operator recovery. Standalone terminal recovery → #2662.
 *   Markerless / foreign-owner / handoff surfaces strand by design.
 *
 * Platform scope for the durable Archive refuse:
 *   On Windows (`metadata.platform === 'win32'`) durable entries and
 *   Windows-owned permission requests are omitted from the refuse until
 *   launch-time tree containment lands (#2660): Archive falls through to
 *   merge-base KillSession / StopSession cleanup and drops the Windows latch
 *   (platform scope, not exit proof). ProbeSessionExit is not consulted.
 *   windowsProcessStop correctness (reject reused root, withhold incomplete
 *   tree proof) stays.
 *
 * Durable writes are runner-owned only. Terminal / imported rows keep transient
 * thinking / backgroundTask lifecycle — they never enter the keyed latch.
 *
 * Acceptance: the archive / live-work coverage tables (prior-gen refuse
 * without exit record; child-exit / stamped session-end clear; probe
 * already_gone alone does NOT clear; runner-owned hostPid scope; legacy
 * read-path project; report-bound write attribution) are criteria, not
 * decoration — #2021 must not regress them when it rebases onto this model.
 */

import type { BackgroundTask, Session } from '@hapi/protocol/types'

export type LiveWorkGenerationEntry = {
    machineId: string
    hostPid?: number
    /** Process start marker of the owning generation (may differ from map key). */
    hostStartMarker?: string
    since: number
    unresolvedTurn?: boolean
    /** Unsettled transcript tool call for this owner — not cleared by idle. */
    transcriptOpenWork?: boolean
    /** Outstanding call ids backing transcriptOpenWork (#2673). */
    openToolCallIds?: string[]
    backgroundTasks?: BackgroundTask[]
    /**
     * Sticky: this generation registered owned-runtime / tool-child work.
     * Wrapper child-exit alone must not clear while this is set (#2697).
     */
    descendantsRegistered?: boolean
}

export type LiveWorkByGeneration = Record<string, LiveWorkGenerationEntry>

/** Durable proof that one owner generation exited (#2697). */
export type LiveWorkGenerationExitRecord = {
    at: number
    source: 'child-exit' | 'session-end'
}

/** Keyed by `liveWorkOwnerKey` — same key space as `LiveWorkByGeneration`. */
export type LiveWorkGenerationExits = Record<string, LiveWorkGenerationExitRecord>

/** Oldest records beyond this are pruned; only recent generations can still race a late report. */
export const MAX_LIVE_WORK_GENERATION_EXITS = 64

/** Reserved key when the reporting worker has no hostStartMarker (fail closed). */
export const UNKNOWN_GENERATION_KEY = '__unknown__'

export function isRunnerOwnedSession(session: Session | { metadata?: Session['metadata'] } | null | undefined): boolean {
    const meta = session?.metadata
    return Boolean(meta?.codexResumePending)
        || meta?.startedBy === 'runner'
        || meta?.startedFromRunner === true
}

/** Owner map key: generation marker plus the PID/machine the probe already uses. */
export function liveWorkOwnerKey(opts: {
    machineId: string
    hostPid: number
    hostStartMarker: string
}): string {
    return `${opts.machineId}:${opts.hostPid}:${opts.hostStartMarker}`
}

/**
 * Shared gate for every path that may deactivate a session row on an end/exit
 * notice (session-end handshake, session-child-exited, …). One check — do not
 * add a per-path bypass of the live terminal guard (#2658).
 *
 * - Unstamped notices (no machineId+hostPid) stay accepted for legacy CLI and
 *   hub-internal ends that already know they own the row.
 * - Stamped notices must match the current owner generation; a late prior
 *   worker must not clear a replacement terminal's active / derived work.
 *
 * `metadata` is `unknown` so the same signature accepts SessionCache rows
 * (typed Session metadata) and socket `StoredSession` (metadata: unknown).
 */
export function endEventMatchesCurrentOwner(
    session: { metadata?: unknown },
    reported: {
        machineId?: string
        hostPid?: number
        processStartMarker?: string
        time: number
    },
): boolean {
    const hasReporter = typeof reported.machineId === 'string' && reported.machineId.length > 0
        && typeof reported.hostPid === 'number' && reported.hostPid > 0
    if (!hasReporter) return true

    const meta = session.metadata !== null
        && typeof session.metadata === 'object'
        && !Array.isArray(session.metadata)
        ? session.metadata as Record<string, unknown>
        : null
    if (!meta) return false

    if (meta.machineId !== reported.machineId) return false
    if (meta.hostPid !== reported.hostPid) return false

    const ownerStartMarker = typeof meta.hostStartMarker === 'string'
        ? meta.hostStartMarker
        : undefined
    if (ownerStartMarker !== undefined || reported.processStartMarker !== undefined) {
        return ownerStartMarker === reported.processStartMarker
    }
    // Both sides markerless: reject a notice older than the current owner's
    // registration so a reused PID's late end cannot flip the replacement.
    const ownerRegisteredAt = typeof meta.lifecycleStateSince === 'number'
        ? meta.lifecycleStateSince
        : undefined
    if (ownerRegisteredAt === undefined || reported.time < ownerRegisteredAt) return false
    return true
}

export function generationEntryHasWork(entry: LiveWorkGenerationEntry | null | undefined): boolean {
    if (!entry) return false
    if (entry.unresolvedTurn === true) return true
    if (entry.transcriptOpenWork === true) return true
    if (Array.isArray(entry.openToolCallIds) && entry.openToolCallIds.length > 0) return true
    return Array.isArray(entry.backgroundTasks) && entry.backgroundTasks.length > 0
}

export function liveWorkByGenerationHasWork(map: LiveWorkByGeneration | null | undefined): boolean {
    if (!map) return false
    for (const entry of Object.values(map)) {
        if (generationEntryHasWork(entry)) return true
    }
    return false
}

export function resolveEntryProbeMarker(ownerKey: string, entry: LiveWorkGenerationEntry): string {
    if (typeof entry.hostStartMarker === 'string' && entry.hostStartMarker.length > 0) {
        return entry.hostStartMarker
    }
    // Legacy marker-only keys from early seeds / read-path projection.
    return ownerKey
}

function projectOneLegacyLatch(
    _metadata: NonNullable<Session['metadata']>,
    marker: string,
    opts: { unresolvedTurn?: boolean; backgroundTasks?: BackgroundTask[]; since: number },
): { key: string; entry: LiveWorkGenerationEntry } {
    // Never attach the current row's machine/pid from marker equality alone —
    // Unix markers are second-precision, so a same-second replacement can match
    // and then clear the prior latch on its first idle heartbeat (#2658).
    // Legacy stays blocking and not exit-clearable until report-bound writes
    // materialize a real owner key.
    return {
        key: marker,
        entry: {
            machineId: '',
            ...(marker !== UNKNOWN_GENERATION_KEY ? { hostStartMarker: marker } : {}),
            since: opts.since,
            ...(opts.unresolvedTurn ? { unresolvedTurn: true as const } : {}),
            ...(opts.backgroundTasks && opts.backgroundTasks.length > 0
                ? { backgroundTasks: opts.backgroundTasks }
                : {}),
        },
    }
}

/**
 * Project legacy single-slot `unresolvedTurn` / `backgroundWork` into the keyed
 * map when the keyed field is absent (read-path only; no backfill job).
 * Turn and background keep separate owners when their markers differ.
 */
export function projectLegacyLiveWork(
    metadata: Session['metadata'] | null | undefined,
): LiveWorkByGeneration {
    if (!metadata) return {}
    const keyed = metadata.liveWorkByGeneration
    if (keyed && typeof keyed === 'object' && !Array.isArray(keyed)) {
        return { ...keyed }
    }

    const out: LiveWorkByGeneration = {}
    const legacyTurn = metadata.unresolvedTurn
    const legacyBg = metadata.backgroundWork
    const turnMarkerRaw = legacyTurn && typeof legacyTurn === 'object'
        ? legacyTurn.hostStartMarker
        : undefined
    const bgMarkerRaw = legacyBg && typeof legacyBg === 'object'
        ? legacyBg.hostStartMarker
        : undefined
    // Markerless latches stay under UNKNOWN — never inherit the current row's
    // marker/pid (that would let B's verified exit clear A's work).
    const turnMarker = (typeof turnMarkerRaw === 'string' && turnMarkerRaw.length > 0)
        ? turnMarkerRaw
        : UNKNOWN_GENERATION_KEY
    const bgMarker = (typeof bgMarkerRaw === 'string' && bgMarkerRaw.length > 0)
        ? bgMarkerRaw
        : UNKNOWN_GENERATION_KEY

    const hasTurn = Boolean(legacyTurn && typeof legacyTurn === 'object')
    const tasks = legacyBg && typeof legacyBg === 'object' && Array.isArray(legacyBg.tasks)
        ? legacyBg.tasks as BackgroundTask[]
        : []
    if (!hasTurn && tasks.length === 0) return out

    if (hasTurn) {
        const projected = projectOneLegacyLatch(metadata, turnMarker, {
            unresolvedTurn: true,
            since: (typeof legacyTurn === 'object' && typeof legacyTurn.since === 'number')
                ? legacyTurn.since
                : Date.now(),
            // Same marker: fold bg into the turn entry; different → separate below.
            ...(turnMarker === bgMarker && tasks.length > 0 ? { backgroundTasks: tasks } : {}),
        })
        out[projected.key] = projected.entry
    }

    if (tasks.length > 0 && (!hasTurn || bgMarker !== turnMarker)) {
        const projected = projectOneLegacyLatch(metadata, bgMarker, {
            backgroundTasks: tasks,
            since: Date.now(),
        })
        const existing = out[projected.key]
        if (existing) {
            out[projected.key] = {
                ...existing,
                backgroundTasks: tasks,
            }
        } else {
            out[projected.key] = projected.entry
        }
    }

    return out
}

export function resolveLiveWorkByGeneration(session: Session): LiveWorkByGeneration {
    return projectLegacyLiveWork(session.metadata)
}

/** Authoritative exit records (#2697). Malformed values are ignored. */
export function resolveLiveWorkGenerationExits(
    session: Session | { metadata?: Session['metadata'] | null } | null | undefined,
): LiveWorkGenerationExits {
    const raw = (session?.metadata as { liveWorkGenerationExits?: unknown } | null | undefined)
        ?.liveWorkGenerationExits
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
    const out: LiveWorkGenerationExits = {}
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
        if (key.length === 0 || !value || typeof value !== 'object') continue
        const record = value as { at?: unknown; source?: unknown }
        if (typeof record.at !== 'number') continue
        if (record.source !== 'child-exit' && record.source !== 'session-end') continue
        out[key] = { at: record.at, source: record.source }
    }
    return out
}

/**
 * Wrapper child-exit may clear this generation only when no owned descendant
 * was ever registered. Codex can outlive its wrapper via an app-server; open
 * tool / background bits are sticky descendant evidence (#2697).
 */
export function childExitMayClearGeneration(
    session: Session | { metadata?: Session['metadata'] | null } | null | undefined,
    ownerKey: string,
): boolean {
    if (!session) return true
    if (session.metadata?.flavor === 'codex') return false
    const entry = projectLegacyLiveWork(session.metadata ?? null)[ownerKey]
    if (!entry) return true
    if (entry.descendantsRegistered === true) return false
    if (entry.transcriptOpenWork === true) return false
    if ((entry.openToolCallIds?.length ?? 0) > 0) return false
    if ((entry.backgroundTasks?.length ?? 0) > 0) return false
    return true
}

/** Sticky descendant mark when tool/bg work is latched for an owner. */
export function entryRegistersDescendants(entry: Partial<LiveWorkGenerationEntry>): boolean {
    if (entry.descendantsRegistered === true) return true
    if (entry.transcriptOpenWork === true) return true
    if ((entry.openToolCallIds?.length ?? 0) > 0) return true
    if ((entry.backgroundTasks?.length ?? 0) > 0) return true
    return false
}

/**
 * Entry carries durable work under a full owner identity (machineId + hostPid
 * + marker), so an authoritative exit event can name it. These are the
 * entries Archive refuses on until an exit record exists — a probe never
 * clears them (#2697). Ownership is on the *entry*, not the current row's
 * `startedBy` — a terminal resume must not hide a prior runner generation.
 */
export function generationEntryHasDurableWork(
    _session: Session,
    ownerKey: string,
    entry: LiveWorkGenerationEntry,
): boolean {
    const marker = resolveEntryProbeMarker(ownerKey, entry)
    if (marker === UNKNOWN_GENERATION_KEY || marker.length === 0) return false
    if (typeof entry.machineId !== 'string' || entry.machineId.length === 0) return false
    if (typeof entry.hostPid !== 'number' || entry.hostPid <= 0) return false
    return generationEntryHasWork(entry)
}

/**
 * Durable Archive refuse is POSIX-scoped until #2660.
 * Explicit `win32` only — unknown platforms keep the guard (fail closed for
 * the kill direction). Windows durables must not block Archive; that omit is
 * platform scope, not exit proof.
 */
export function machinePlatformIsWindows(platform: unknown): boolean {
    return platform === 'win32'
}
