import { realpathSync } from 'node:fs'
import { lstat, readlink, realpath } from 'node:fs/promises'
import {
    basename,
    dirname,
    isAbsolute,
    join,
    parse,
    relative,
    resolve,
    sep,
} from 'node:path'

export function normalizeWindowsDriveRoot(path: string): string {
    return /^[A-Za-z]:$/.test(path) ? `${path}\\` : path
}

function canonicalizeExistingPathSync(path: string): string {
    return normalizeWindowsDriveRoot(realpathSync.native(path))
}

function normalizeRoots(paths: readonly string[]): string[] {
    return Array.from(new Set(paths.map((path) => {
        try {
            return canonicalizeExistingPathSync(path)
        } catch {
            return normalizeWindowsDriveRoot(resolve(path))
        }
    })))
}

function isPathWithinRoots(path: string, roots: readonly string[]): boolean {
    return roots.some((root) => {
        const child = relative(root, path)
        return child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child)
    })
}

function isNotFoundError(error: unknown): boolean {
    return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT'
}

/** A path component that cannot be traversed is part of the missing tail, exactly like an absence. */
function isMissingPathError(error: unknown): boolean {
    return isNotFoundError(error)
        || (typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOTDIR')
}

/** A prefix the account may see but cannot traverse: the destination still has to be classified. */
function isPermissionError(error: unknown): boolean {
    if (typeof error !== 'object' || error === null) return false
    const code = (error as { code?: unknown }).code
    return code === 'EACCES' || code === 'EPERM'
}

function componentsOf(path: string): { root: string; rest: string[] } {
    const parsed = parse(path)
    const root = parsed.root || sep
    return { root, rest: path.slice(root.length).split(sep).filter(Boolean) }
}

/**
 * Resolve components in filesystem order so a parent segment applies after any symlink in front of
 * it is followed, the way the kernel walks the path. `path.resolve` would drop `link/..` before
 * looking at the link, which reports a destination the filesystem never reaches.
 */
async function resolveComponents(root: string, rest: readonly string[], depth: number): Promise<string> {
    let current = root
    for (let index = 0; index < rest.length; index += 1) {
        const component = rest[index]
        if (!component || component === '.') continue
        if (component === '..') {
            current = dirname(current)
            continue
        }
        const next = join(current, component)
        const resolved = await realpath(next).catch(() => null)
        if (resolved) {
            current = resolved
            continue
        }
        // The component does not resolve: it is either missing or a link whose destination is
        // missing. A dangling link still shows where the rest of the path would land.
        const stats = await lstat(next).catch(() => null)
        const target = stats?.isSymbolicLink() && depth < 32 ? await readlink(next).catch(() => null) : null
        if (!target) {
            current = next
            continue
        }
        const absoluteTarget = isAbsolute(target) ? target : `${current}${sep}${target}`
        const nested = componentsOf(absoluteTarget)
        return resolveComponents(nested.root, [...nested.rest, ...rest.slice(index + 1)], depth + 1)
    }
    return current
}

/**
 * Resolve a path whose tail may be missing, following a component that is a dangling symlink to its
 * destination instead of walking past the link, and following a symlink whose destination cannot be
 * traversed. A realpath of the whole path fails both for a file that is genuinely missing and for
 * one that is only reachable through a dangling link; lstat keeps the two apart so containment is
 * judged where the file would actually be created. An untraversable prefix (EACCES) resolves up to
 * its nearest readable ancestor for the same reason.
 *
 * This answers "where would the file have to live", so it is only for classifying why a read
 * failed. Existing-path operations keep using `resolveForCheck`, which must not make a directory
 * browser open a destination the requested link does not actually reach.
 */
export async function resolveThroughDanglingLinks(path: string, depth = 0): Promise<string> {
    if (depth > 32) return path
    const absolute = isAbsolute(path) ? path : `${process.cwd()}${sep}${path}`
    try {
        return await realpath(absolute)
    } catch (error) {
        if (!isMissingPathError(error) && !isPermissionError(error)) throw error
    }
    const { root, rest } = componentsOf(absolute)
    return resolveComponents(root, rest, depth)
}

/**
 * Single authority for machine-scoped path access.
 *
 * Browsing and spawning share the same boundaries. Without explicit workspace
 * roots, both can access any path available to the runner's OS account; a
 * client's initial directory is a navigation preference, not an access limit.
 */
export class MachinePathPolicy {
    readonly workspaceRoots: readonly string[]

    constructor(options: {
        workspaceRoots?: readonly string[]
    } = {}) {
        this.workspaceRoots = normalizeRoots(options.workspaceRoots ?? [])
    }

    hasWorkspaceRoots(): boolean {
        return this.workspaceRoots.length > 0
    }

    isWithinSpawnRoots(path: string): boolean {
        return !this.hasWorkspaceRoots() || isPathWithinRoots(path, this.workspaceRoots)
    }

    isWithinBrowseRoots(path: string): boolean {
        return this.isWithinSpawnRoots(path)
    }

    async resolveForCheck(path: string): Promise<string> {
        const absolute = resolve(path)
        try {
            return normalizeWindowsDriveRoot(await realpath(absolute))
        } catch {
            const missing: string[] = []
            let cursor = absolute
            while (cursor !== dirname(cursor)) {
                missing.unshift(basename(cursor))
                cursor = dirname(cursor)
                try {
                    return join(normalizeWindowsDriveRoot(await realpath(cursor)), ...missing)
                } catch {
                    // Continue to the nearest existing ancestor. This resolves
                    // symlinks in the existing prefix before adding a missing tail.
                }
            }
            return normalizeWindowsDriveRoot(absolute)
        }
    }

    async allowsSpawn(path: string): Promise<boolean> {
        return this.isWithinSpawnRoots(await this.resolveForCheck(path))
    }

    async allowsBrowse(path: string): Promise<boolean> {
        return this.isWithinBrowseRoots(await this.resolveForCheck(path))
    }
}
