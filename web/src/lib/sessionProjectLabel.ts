import { getPathDisplayName } from '@/utils/path'

export type SessionProjectMetadata = {
    path?: string | null
    worktree?: {
        basePath?: string | null
    } | null
}

/** Use the repository path for worktrees and the session path otherwise. */
export function getSessionProjectPath(metadata: SessionProjectMetadata | null | undefined): string | null {
    if (metadata?.worktree) {
        return metadata.worktree.basePath?.trim() || null
    }
    return metadata?.path?.trim() || null
}

export function getSessionProjectKey(metadata: (SessionProjectMetadata & { machineId?: string | null }) | null | undefined): string {
    return `${metadata?.machineId ?? UNKNOWN_MACHINE_BUCKET}::${getSessionProjectPath(metadata) ?? 'Other'}`
}

/** Match the compact project labels used by the session sidebar. */
export function getSessionProjectLabel(directory: string): string {
    return getPathDisplayName(directory)
}

export type ProjectGroupTitleInput = {
    key: string
    machineId: string | null
    directory: string
}

const UNKNOWN_MACHINE_BUCKET = '__unknown__'

function normalizeProjectPath(raw: string): string | null {
    let trimmed = raw.trim()
    if (!trimmed || trimmed === 'Other') return null
    while (trimmed.length > 1 && (trimmed.endsWith('/') || trimmed.endsWith('\\'))) {
        trimmed = trimmed.slice(0, -1)
    }
    return trimmed || null
}

/**
 * Compute concise project group titles matching the iOS session list:
 * - Unique basenames on a machine display only the leaf directory name (`hapi`).
 * - Colliding basenames on the same machine expand the shortest distinguishing
 *   parent suffix (`work/hapi` vs `oss/hapi`).
 * - Identical basenames on different machines stay compact (`hapi`) because
 *   machine labels distinguish them.
 */
export function disambiguateProjectGroupTitles(
    groups: readonly ProjectGroupTitleInput[],
    otherLabel = 'Other'
): Map<string, string> {
    type Entry = {
        key: string
        machineBucket: string
        components: string[]
    }

    const entries: Entry[] = []
    const titles = new Map<string, string>()

    for (const group of groups) {
        const normalized = normalizeProjectPath(group.directory)
        if (!normalized) {
            titles.set(group.key, otherLabel)
            continue
        }
        const components = normalized.split(/[\\/]+/).filter(Boolean)
        const last = components[components.length - 1]
        if (!last) {
            titles.set(group.key, normalized)
            continue
        }
        const machineBucket = group.machineId?.trim() || UNKNOWN_MACHINE_BUCKET
        entries.push({ key: group.key, machineBucket, components })
        titles.set(group.key, last)
    }

    const collisions = new Map<string, Entry[]>()
    for (const entry of entries) {
        const base = entry.components[entry.components.length - 1]
        if (!base) continue
        const bucketKey = `${entry.machineBucket}|${base.toLowerCase()}`
        const bucket = collisions.get(bucketKey)
        if (bucket) bucket.push(entry)
        else collisions.set(bucketKey, [entry])
    }

    for (const group of collisions.values()) {
        if (group.length <= 1) continue
        const maxDepth = Math.max(...group.map(entry => entry.components.length), 2)
        for (let depth = 2; depth <= maxDepth; depth += 1) {
            const candidates = group.map(entry => {
                const start = Math.max(0, entry.components.length - depth)
                return [entry.key, entry.components.slice(start).join('/')] as const
            })
            const uniqueLabels = new Set(candidates.map(([, label]) => label.toLowerCase()))
            if (uniqueLabels.size === group.length || depth === maxDepth) {
                for (const [key, label] of candidates) {
                    titles.set(key, label)
                }
                break
            }
        }
    }

    return titles
}
