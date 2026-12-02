type LiveWorkSession = {
    active?: boolean | null
    thinking?: boolean | null
    derivedToolWork?: boolean | null
    backgroundTaskCount?: number | null
    pendingRequestsCount?: number | null
    agentState?: { requests?: Record<string, unknown> | null } | null
    // SessionSummary metadata is a wider wire type; read only the archive-gate fields.
    metadata?: {
        idleReconcileExempt?: boolean | null
        waiting?: { since?: number; reason?: string } | null
        [key: string]: unknown
    } | null
}

/**
 * Hub-visible work that must never be reconciled away as a zombie.
 * Mirrors `hasLiveWork` in `hub/src/sync/sessionIdle.ts` — keep them aligned.
 * Not a destroy-state liveness gate; use `sessionBlocksHardArchive` for Archive.
 */
export function sessionHasLiveWork(session: LiveWorkSession): boolean {
    if (session.thinking) return true
    if (session.derivedToolWork === true) return true
    if ((session.backgroundTaskCount ?? 0) > 0) return true
    if ((session.pendingRequestsCount ?? 0) > 0) return true
    const requests = session.agentState?.requests
    if (requests && Object.keys(requests).length > 0) return true
    // Externally blocked work distinct from turn-scoped thinking (#2020 / #2616).
    if (session.metadata?.waiting && typeof session.metadata.waiting === 'object') return true
    return false
}

/**
 * Mirrors hub `blocksHardArchive` — refuse Archive UI while exempt or live work
 * is set, active or not. Inactive+waiting must not look archivable: dissolve /
 * archive-all would otherwise partial-archive around a hub 409.
 */
export function sessionBlocksHardArchive(session: LiveWorkSession): boolean {
    if (session.metadata?.idleReconcileExempt === true) return true
    return sessionHasLiveWork(session)
}
