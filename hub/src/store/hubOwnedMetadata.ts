/**
 * Metadata fields the hub alone may write.
 *
 * The CLI reaches the hub through a token, so whatever it sends is client
 * input. Both existing write paths keep their own list because they use them
 * differently (one carries values forward through sparse merges, the other
 * restores them after an update), but they live side by side here so a new
 * hub-owned field is visible in one place. Session creation and adoption strip
 * the union of both before the store ever sees the payload (#3214).
 */

/** Fields a sparse metadata merge must not lose (carryForwardIfMissing). */
export const HUB_OWNED_METADATA_FIELDS = [
    'codexArchivedFork',
    'codexResumePending',
    'titleSuggestionAutoAttemptedAt',
    'titleSuggestionTurn',
    'promptTitle',
    'translateInput',
    'forkedFrom',
    'groupLeaderId',
    'conversationBranch'
] as const

/** Fields the `update-metadata` RPC restores from the stored row. */
export const HUB_OWNED_METADATA_KEYS = [
    'codexImportedAt',
    'opencodeRewind',
    'supersededBySessionId',
    'opencodeClearOperation',
    'opencodeForkPending',
    'titleSuggestionAutoAttemptedAt',
    'titleSuggestionTurn',
    'jobsAcceptedFromSessionIds',
    'jobsTransferredToSessionId',
    'jobKeyRedirects',
    'promptTitle',
    'translateInput',
    'groupLeaderId'
] as const

/** Union of both lists: no client write path may set any of these. */
export const CLIENT_FORGEABLE_HUB_METADATA_FIELDS: ReadonlyArray<string> = [
    ...new Set<string>([...HUB_OWNED_METADATA_FIELDS, ...HUB_OWNED_METADATA_KEYS])
]

const HUB_OWNED_METADATA_KEY_SET: ReadonlySet<string> = new Set(CLIENT_FORGEABLE_HUB_METADATA_FIELDS)

/**
 * The one hub-owned field a client may name itself: a live Shared Codex fork
 * sends the parent session id with its own bootstrap. The route keeps it only
 * after the hub has confirmed the caller can reach that session.
 */
export const CLIENT_PASSABLE_HUB_METADATA_FIELDS = ['forkedFrom'] as const

/**
 * Remove hub-owned fields from client-supplied metadata.
 *
 * Non-object payloads pass through untouched so callers keep their existing
 * null/undefined handling.
 */
export function stripHubOwnedMetadata(metadata: unknown): unknown {
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return metadata
    const record = { ...(metadata as Record<string, unknown>) }
    let stripped = false
    for (const key of Object.keys(record)) {
        if (HUB_OWNED_METADATA_KEY_SET.has(key)) {
            delete record[key]
            stripped = true
        }
    }
    return stripped ? record : metadata
}

/**
 * Put a stored row's hub-owned values back after a merge.
 *
 * Adoption merges client metadata over the stub, and that merge only fills in
 * missing fields, so an explicit client value would win. Restoring the stub's
 * own values keeps the hub's fields out of client hands even if something
 * reaches the store without going through the route filter.
 */
export function restoreHubOwnedMetadata(prior: unknown, merged: unknown): unknown {
    if (!merged || typeof merged !== 'object' || Array.isArray(merged)) return merged
    const existing = prior && typeof prior === 'object' && !Array.isArray(prior)
        ? prior as Record<string, unknown>
        : {}
    const result = { ...(merged as Record<string, unknown>) }
    const passable: ReadonlySet<string> = new Set(CLIENT_PASSABLE_HUB_METADATA_FIELDS)
    for (const key of CLIENT_FORGEABLE_HUB_METADATA_FIELDS) {
        if (passable.has(key)) continue
        if (Object.prototype.hasOwnProperty.call(existing, key)) result[key] = existing[key]
        else delete result[key]
    }
    return result
}
