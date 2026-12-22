/**
 * Shared Hub sanitiser for forged `lifecycleState=archived` on REST create /
 * stub adopt. Does not touch update-metadata (CLI death still publishes
 * archived there — see tiann/hapi#2845 for converging writers / exit proof).
 *
 * @see https://github.com/tiann/hapi/pull/2839
 */

const ARCHIVED_LIFECYCLE_KEYS = [
    'lifecycleState',
    'archivedBy',
    'archiveReason',
    'lifecycleStateSince',
    'archiveCleanupUnconfirmed',
] as const

/**
 * When incoming metadata tries to introduce `lifecycleState=archived`, restore
 * prior values from `current` if present; otherwise drop the archive keys.
 * `archiveCleanupUnconfirmed` is strictly hub-owned and is always stripped from
 * client-supplied metadata regardless of `lifecycleState`, preserving only what
 * the hub already stored on `current`.
 */
export function stripIncomingArchivedLifecycle(
    incoming: Record<string, unknown>,
    current: Record<string, unknown>,
): Record<string, unknown> {
    const forgingArchived = incoming.lifecycleState === 'archived'
    const hasCleanupMarker = Object.prototype.hasOwnProperty.call(incoming, 'archiveCleanupUnconfirmed')
        || Object.prototype.hasOwnProperty.call(current, 'archiveCleanupUnconfirmed')
    if (!forgingArchived && !hasCleanupMarker) {
        return incoming
    }
    const next = { ...incoming }
    const keys = forgingArchived ? ARCHIVED_LIFECYCLE_KEYS : (['archiveCleanupUnconfirmed'] as const)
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
): Omit<T, 'lifecycleState' | 'archivedBy' | 'archiveReason' | 'lifecycleStateSince' | 'archiveCleanupUnconfirmed'> {
    const {
        lifecycleState: _lifecycleState,
        archivedBy: _archivedBy,
        archiveReason: _archiveReason,
        lifecycleStateSince: _lifecycleStateSince,
        archiveCleanupUnconfirmed: _archiveCleanupUnconfirmed,
        ...rest
    } = metadata
    return rest
}
