import { realpathSync } from 'node:fs'
import { lstat, readlink, realpath } from 'node:fs/promises'
import {
    basename,
    dirname,
    isAbsolute,
    join,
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

/**
 * Resolve a path whose tail may be missing, without walking past a component that is a dangling
 * symlink. A realpath of the whole path fails for both a genuinely missing file and one that is
 * only reachable through a dangling link; checking each component with lstat keeps the second case
 * pointed at the link target, so containment is judged where the file would actually be created.
 */
async function resolveSymlinkAware(path: string, depth: number): Promise<string> {
    if (depth > 32) return path
    try {
        return await realpath(path)
    } catch {
        // Missing, or unreachable through a dangling link; lstat below tells them apart.
    }
    try {
        const stats = await lstat(path)
        if (stats.isSymbolicLink()) {
            const target = resolve(dirname(path), await readlink(path))
            return resolveSymlinkAware(target, depth + 1)
        }
    } catch {
        // The component itself does not exist, so it is part of the missing tail.
    }
    const parent = dirname(path)
    if (parent === path) return path
    return join(await resolveSymlinkAware(parent, depth), basename(path))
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
        return normalizeWindowsDriveRoot(await resolveSymlinkAware(resolve(path), 0))
    }

    async allowsSpawn(path: string): Promise<boolean> {
        return this.isWithinSpawnRoots(await this.resolveForCheck(path))
    }

    async allowsBrowse(path: string): Promise<boolean> {
        return this.isWithinBrowseRoots(await this.resolveForCheck(path))
    }
}
