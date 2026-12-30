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
