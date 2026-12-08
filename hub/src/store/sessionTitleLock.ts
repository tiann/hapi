type TitleWriteOptions = {
    allowTitleUpdate?: boolean
    titleLocked?: boolean
    /** Override process-wide name-once policy for tests. */
    nameOnce?: boolean
    /**
     * Hub resume/dedup title carry-forward: do not consume the name_once shot,
     * but still honor an active title lock's protected fields (#2831).
     */
    hubTitleTransfer?: boolean
}

const record = (value: unknown): Record<string, unknown> | null =>
    value !== null && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown> : null

let nameOnceEnabled = false

/** Hub settings apply this so create/update paths auto-lock under name_once. */
export function setNameOnceTitlePolicyEnabled(enabled: boolean): void {
    nameOnceEnabled = enabled === true
}

export function isNameOnceTitlePolicyEnabled(): boolean {
    return nameOnceEnabled
}

/** Trimmed metadata.name, or empty when absent. */
export function metadataSessionName(meta: Record<string, unknown> | null | undefined): string {
    if (!meta) return ''
    return typeof meta.name === 'string' ? meta.name.trim() : ''
}

/**
 * Durable titles exclude provisional promptTitle (does not block naming).
 * Kept for callers/tests; name_once auto-lock uses {@link metadataSessionName} only so
 * hub-generated summary.text cannot consume the agent's single naming shot (#372).
 */
export function metadataHasDurableTitle(meta: Record<string, unknown> | null | undefined): boolean {
    if (metadataSessionName(meta)) return true
    if (!meta) return false
    const summary = meta.summary
    if (summary && typeof summary === 'object' && !Array.isArray(summary)) {
        const text = (summary as { text?: unknown }).text
        if (typeof text === 'string' && text.trim().length > 0) return true
    }
    return false
}

function stampLock(
    result: Record<string, unknown>,
    source: 'user' | 'name_once'
): void {
    result.titleLocked = true
    result.titleLockSource = source
}

/**
 * name_once policy stamps only enforce while the policy is on. Explicit user /
 * legacy padlocks (missing source) always enforce. Switching to allow_rename
 * must not leave owners unlocking every auto-locked row by hand (#2831).
 */
function priorLockIsActive(
    previous: Record<string, unknown> | null,
    nameOnce: boolean
): boolean {
    if (previous?.titleLocked !== true) return false
    if (previous.titleLockSource === 'name_once' && !nameOnce) return false
    return true
}

/** Only a user title save may change the lock; enforce against the raw persisted row. */
export function preserveSessionTitle(prior: unknown, incoming: unknown, options?: TitleWriteOptions): unknown {
    const previous = record(prior)
    const nameOnce = options?.nameOnce ?? nameOnceEnabled
    const locked = options?.titleLocked ?? priorLockIsActive(previous, nameOnce)
    const protectTitle = priorLockIsActive(previous, nameOnce) && !options?.allowTitleUpdate
    const next = record(incoming)
    if (!next && !locked && !protectTitle && !nameOnce) return incoming
    const result = { ...(next ?? previous ?? {}) }
    delete result.titleLocked
    delete result.titleLockSource
    if (protectTitle) {
        for (const key of ['name', 'summary'] as const) {
            if (Object.prototype.hasOwnProperty.call(previous, key)) result[key] = previous![key]
            else delete result[key]
        }
    }
    if (locked) {
        // Preserve an existing stamp. Legacy rows without titleLockSource are
        // upstream #2072 user padlocks — do not rewrite them to name_once just
        // because the live policy flipped on (#372 cold review).
        // Re-sending titleLocked:true on an already-locked name_once row (title-only
        // rename dialog save) must not reclassify the source as user (#2831).
        const priorSource = previous?.titleLockSource
        const lockingNow = options?.allowTitleUpdate
            && options?.titleLocked === true
            && previous?.titleLocked !== true
        const source: 'user' | 'name_once' =
            lockingNow
                ? 'user'
                : priorSource === 'name_once'
                    ? 'name_once'
                    : 'user'
        stampLock(result, source)
    } else if (nameOnce) {
        // Explicit unlock (titleLocked:false) leaves the padlock open until the next
        // intentional title write — not the next ordinary agent metadata heartbeat (#372).
        if (options?.hubTitleTransfer) {
            // Resume/dedup: keep lock state from titleOwner; never stamp a new shot.
        } else if (options?.allowTitleUpdate) {
            // Rename dialog always sends an explicit titleLocked boolean. Omitted
            // titleLocked is the spawnPeer PATCH { name } path — provisional label,
            // must not consume the agent's content-based naming shot (#372 live-verify).
            if (options.titleLocked === true) {
                stampLock(result, 'user')
            }
        } else if (previous) {
            const prevName = metadataSessionName(previous)
            const nextName = metadataSessionName(result)
            if (nextName && nextName !== prevName) {
                stampLock(result, 'name_once')
            }
        }
        // Create (previous == null) and spawn-style rename (allowTitleUpdate +
        // titleLocked omitted): do not consume the agent shot.
    }
    return result
}
