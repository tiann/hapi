/**
 * Shared Hub sanitiser for forged `lifecycleState=archived` on REST create /
 * stub adopt. Does not touch update-metadata (CLI death still publishes
 * archived there — see tiann/hapi#2845 for converging writers / exit proof).
 *
 * @see https://github.com/tiann/hapi/pull/2839
 */

const HUB_OWNED_CLEANUP_KEYS = [
    'archiveCleanupUnconfirmed',
    'archiveCleanupConfirmed',
    'pendingResumeArchive',
] as const

const ARCHIVED_LIFECYCLE_KEYS = [
    'lifecycleState',
    'archivedBy',
    'archiveReason',
    'lifecycleStateSince',
    ...HUB_OWNED_CLEANUP_KEYS,
] as const

/**
 * When incoming metadata tries to introduce `lifecycleState=archived`, restore
 * prior values from `current` if present; otherwise drop the archive keys.
 * `archiveCleanupUnconfirmed` and `archiveCleanupConfirmed` are strictly
 * hub-owned and are always stripped from client-supplied metadata regardless of
 * `lifecycleState`, preserving only what the hub already stored on `current`.
 */
export function stripIncomingArchivedLifecycle(
    incoming: Record<string, unknown>,
    current: Record<string, unknown>,
): Record<string, unknown> {
    const forgingArchived = incoming.lifecycleState === 'archived'
    const hasCleanupMarker = HUB_OWNED_CLEANUP_KEYS.some(
        (key) => Object.prototype.hasOwnProperty.call(incoming, key)
            || Object.prototype.hasOwnProperty.call(current, key)
    )
    if (!forgingArchived && !hasCleanupMarker) {
        return incoming
    }
    const next = { ...incoming }
    const keys = forgingArchived ? ARCHIVED_LIFECYCLE_KEYS : HUB_OWNED_CLEANUP_KEYS
    for (const key of keys) {
        if (Object.prototype.hasOwnProperty.call(current, key)) {
            next[key] = current[key]
        } else {
            delete next[key]
        }
    }
    return next
}

/**
 * Drop archived lifecycle fields from a metadata blob (e.g. REST create).
 */
export function withoutArchivedLifecycleFields<T extends Record<string, unknown>>(
    metadata: T,
): Omit<
    T,
    | 'lifecycleState'
    | 'archivedBy'
    | 'archiveReason'
    | 'lifecycleStateSince'
    | 'archiveCleanupUnconfirmed'
    | 'archiveCleanupConfirmed'
    | 'pendingResumeArchive'
> {
    const {
        lifecycleState: _lifecycleState,
        archivedBy: _archivedBy,
        archiveReason: _archiveReason,
        lifecycleStateSince: _lifecycleStateSince,
        archiveCleanupUnconfirmed: _archiveCleanupUnconfirmed,
        archiveCleanupConfirmed: _archiveCleanupConfirmed,
        pendingResumeArchive: _pendingResumeArchive,
        ...rest
    } = metadata
    return rest
}
