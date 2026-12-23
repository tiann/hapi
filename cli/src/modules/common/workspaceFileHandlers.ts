import { readdir, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, posix, relative, resolve, sep } from 'node:path'
import type {
    CommandResponse,
    DirectoryEntry,
    FileMetadataEntry,
    FileReadResponse,
    ListDirectoryResponse,
    StatFilesResponse,
} from '@hapi/protocol/apiTypes'
import { RPC_METHODS } from '@hapi/protocol/rpcMethods'
import type { RpcHandlerManager } from '@/api/rpc/RpcHandlerManager'
import { normalizeWindowsDriveRoot, resolveThroughDanglingLinks } from '@/api/machinePathPolicy'
import { runGitCommand } from './handlers/git'
import { run as runRipgrep, runFileSearch, type FileSearchOptions } from '@/modules/ripgrep/index'
import {
    GENERATED_MEDIA_CACHE_MARKER,
    hasGeneratedMediaCacheMarker,
    isPathWithinGeneratedMediaCache,
    MAX_GENERATED_IMAGE_BYTES,
    readBoundedRegularFile,
    resolveCanonicalGeneratedMediaCacheDirs,
} from './generatedImages'
import { classifyFileReadError, FileReadFailureError } from './fileReadFailures'
import { getErrorMessage, rpcError } from './rpcResponses'

/**
 * The runner is the authority for resolving and enforcing workspace paths.
 * Keeping this interface small lets the machine client own the policy while
 * these handlers remain focused on read-only file operations.
 */
export type WorkspaceFilePathPolicy = {
    resolveForCheck: (path: string) => Promise<string>
    isWithinSpawnRoots: (path: string) => boolean
}

type WorkspaceReadFileRequest = {
    cwd?: unknown
    path?: unknown
    maxBytes?: unknown
}

type WorkspaceListDirectoryRequest = {
    cwd?: unknown
    path?: unknown
}

type WorkspaceStatFilesRequest = {
    cwd?: unknown
    paths?: unknown
}

type WorkspaceGitStatusRequest = {
    cwd?: unknown
    timeout?: number
}

type WorkspaceGitDiffNumstatRequest = {
    cwd?: unknown
    staged?: boolean
    timeout?: number
}

type WorkspaceGitDiffFileRequest = {
    cwd?: unknown
    filePath?: unknown
    staged?: boolean
    timeout?: number
}

type WorkspaceRipgrepRequest = {
    cwd?: unknown
    args?: unknown
    fileSearch?: FileSearchOptions
}

type ResolvedWorkspaceCwd = { cwd: string } | { error: string }
type ResolvedWorkspacePath = { cwd: string; path: string } | { error: string }

const OUTSIDE_WORKSPACE_ERROR = 'Path is outside workspace roots'
const OUTSIDE_SESSION_WORKSPACE_ERROR = 'Path is outside the session workspace'
const GENERATED_MEDIA_CACHE_ERROR = 'Access denied: path is inside the generated media cache'
const STAT_FILES_BATCH_SIZE = 16
type StatFileEntry = NonNullable<StatFilesResponse['entries']>[number]
export const MAX_WORKSPACE_FILE_BYTES = MAX_GENERATED_IMAGE_BYTES

function normalizeForCacheComparison(targetPath: string): string {
    const normalized = normalizeWindowsDriveRoot(resolve(targetPath))
    return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

function isSameOrChildPath(target: string, root: string): boolean {
    const child = relative(root, target)
    return child === '' || (child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child))
}

function escapeRipgrepGlob(pattern: string): string {
    return pattern.replace(/[\[\]{}*?!]/g, '\\$&')
}

function candidateRipgrepPaths(args: readonly string[]): string[] {
    const separatorIndex = args.indexOf('--')
    if (separatorIndex >= 0) {
        return args.slice(separatorIndex + 1)
    }
    const valueFlags = new Set([
        '-e', '--regexp', '-f', '--file', '-g', '--glob', '--iglob',
        '-t', '--type', '-T', '--type-not', '-m', '--max-count',
        '-A', '-B', '-C', '--context', '--max-depth', '--max-filesize',
        '--type-add', '--replace', '-r', '--encoding', '-E', '--color',
        '--colors', '--sort', '--sortr', '--threads', '-j', '--engine',
        '--pre', '--pre-glob', '--path-separator', '--field-match-separator',
        '--field-context-separator', '--context-separator', '--hostname-bin',
        '--dfa-size-limit', '--regex-size-limit',
    ])
    let seenPattern = args.includes('--files')
    const candidates: string[] = []
    for (let i = 0; i < args.length; i += 1) {
        const arg = args[i]!
        if (arg.startsWith('-')) {
            if (arg === '-e' || arg === '--regexp' || arg.startsWith('--regexp=')) {
                seenPattern = true
            }
            if (valueFlags.has(arg)) i += 1
            continue
        }
        if (!seenPattern) {
            seenPattern = true
            continue
        }
        candidates.push(arg)
    }
    return candidates
}

function argsFollowSymlinks(args: readonly string[]): boolean {
    for (const arg of args) {
        if (arg === '--') break
        if (arg === '--follow' || arg === '-L') return true
        if (/^-[a-zA-Z]+$/.test(arg) && arg.includes('L')) return true
    }
    return false
}

async function discoverMarkedCacheDirs(cwd: string, args: readonly string[]): Promise<string[]> {
    const discoveryArgs = [
        '--files',
        '--hidden',
        '--no-ignore',
        '--no-messages',
        ...(argsFollowSymlinks(args) ? ['--follow'] : []),
        '--glob',
        GENERATED_MEDIA_CACHE_MARKER,
    ]
    const result = await runRipgrep(discoveryArgs, { cwd })
    if (!result.stdout) return []
    const dirs = new Set<string>()
    for (const rawLine of result.stdout.split(/\r?\n/)) {
        const line = rawLine.trim()
        if (!line) continue
        const normalized = line.replaceAll('\\', '/')
        const dir = posix.dirname(normalized)
        if (dir && dir !== '.') {
            dirs.add(dir)
        }
    }
    return [...dirs]
}

function withExcludedCacheGlobs(
    args: string[],
    canonicalCwd: string,
    canonicalCacheRoots: readonly string[],
    markedRelativeDirs: readonly string[],
): string[] {
    const excluded = new Set<string>()
    for (const root of canonicalCacheRoots) {
        const rel = relative(canonicalCwd, root)
        if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
            continue
        }
        excluded.add(rel.split(sep).join('/'))
    }
    for (const dir of markedRelativeDirs) {
        const normalized = dir.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '')
        if (normalized && normalized !== '.' && normalized !== '..' && !normalized.startsWith('../')) {
            excluded.add(normalized)
        }
    }
    if (excluded.size === 0) {
        return args
    }
    const globArgs: string[] = []
    for (const rel of excluded) {
        const escaped = escapeRipgrepGlob(rel)
        globArgs.push('--glob', `!${escaped}`, '--glob', `!${escaped}/**`)
    }
    const separatorIndex = args.indexOf('--')
    if (separatorIndex >= 0) {
        return [...args.slice(0, separatorIndex), ...globArgs, ...args.slice(separatorIndex)]
    }
    return [...args, ...globArgs]
}

function isWithinRoot(root: string, target: string): boolean {
    const child = relative(root, target)
    return child === '' || (child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child))
}

function workspaceContainmentError(
    pathPolicy: WorkspaceFilePathPolicy,
    cwd: string,
    path: string,
): string | null {
    if (!pathPolicy.isWithinSpawnRoots(path)) return OUTSIDE_WORKSPACE_ERROR
    if (!isWithinRoot(cwd, path)) return OUTSIDE_SESSION_WORKSPACE_ERROR
    return null
}

async function resolveWorkspaceCwd(
    pathPolicy: WorkspaceFilePathPolicy,
    value: unknown,
): Promise<ResolvedWorkspaceCwd> {
    const raw = typeof value === 'string' ? value : ''
    if (!raw) {
        return { error: 'Workspace path is required' }
    }

    const cwd = await pathPolicy.resolveForCheck(raw)
    if (!pathPolicy.isWithinSpawnRoots(cwd)) {
        return { error: OUTSIDE_WORKSPACE_ERROR }
    }

    return { cwd }
}

async function resolveWorkspacePath(
    pathPolicy: WorkspaceFilePathPolicy,
    cwdValue: unknown,
    pathValue: unknown,
    options?: { allowEmptyPath?: boolean },
): Promise<ResolvedWorkspacePath> {
    const cwd = await resolveWorkspaceCwd(pathPolicy, cwdValue)
    if ('error' in cwd) {
        return cwd
    }

    const rawPath = typeof pathValue === 'string' ? pathValue : ''
    if (!options?.allowEmptyPath && !rawPath) {
        return { error: 'Path is required' }
    }

    const path = await pathPolicy.resolveForCheck(resolve(cwd.cwd, rawPath || '.'))
    if (!pathPolicy.isWithinSpawnRoots(path)) {
        return { error: OUTSIDE_WORKSPACE_ERROR }
    }
    if (!isWithinRoot(cwd.cwd, path)) {
        return { error: OUTSIDE_SESSION_WORKSPACE_ERROR }
    }

    return { cwd: cwd.cwd, path }
}

async function listDirectory(path: string): Promise<ListDirectoryResponse> {
    const [entries, canonicalDirPath, canonicalCacheRoots] = await Promise.all([
        readdir(path, { withFileTypes: true }),
        realpath(path).catch(() => resolve(path)),
        resolveCanonicalGeneratedMediaCacheDirs(),
    ])
    const normalizedDirPath = normalizeForCacheComparison(canonicalDirPath)
    const directoryEntries: DirectoryEntry[] = (await Promise.all(
        entries.map(async (entry): Promise<DirectoryEntry | null> => {
            const fullPath = join(path, entry.name)
            const normalizedEntryPath = normalizeForCacheComparison(join(normalizedDirPath, entry.name))
            let insideCache = false
            if (entry.isSymbolicLink()) {
                insideCache = await isPathWithinGeneratedMediaCache(fullPath)
            } else if (canonicalCacheRoots.some((root) => isSameOrChildPath(normalizedEntryPath, root))) {
                insideCache = true
            } else if (entry.isDirectory()) {
                insideCache = await hasGeneratedMediaCacheMarker(fullPath)
            }
            if (insideCache) {
                return null
            }
            let type: DirectoryEntry['type'] = 'other'
            let size: number | undefined
            let modified: number | undefined

            if (entry.isDirectory()) {
                type = 'directory'
            } else if (entry.isFile()) {
                type = 'file'
            }

            if (!entry.isSymbolicLink()) {
                try {
                    const stats = await stat(fullPath)
                    size = stats.size
                    modified = stats.mtime.getTime()
                } catch {
                    // Keep the entry visible even when metadata is unavailable.
                }
            }

            return { name: entry.name, type, size, modified }
        }),
    )).filter((entry): entry is DirectoryEntry => entry !== null)

    directoryEntries.sort((left, right) => {
        if (left.type === 'directory' && right.type !== 'directory') return -1
        if (left.type !== 'directory' && right.type === 'directory') return 1
        return left.name.localeCompare(right.name)
    })

    return { success: true, entries: directoryEntries }
}

/**
 * Register read-only workspace operations on the machine-scoped runner
 * socket. These are deliberately separate from session-scoped RPCs so an
 * inactive session can still inspect its current workspace while its CLI is
 * no longer connected.
 */
export function registerWorkspaceFileHandlers(
    rpcHandlerManager: RpcHandlerManager,
    pathPolicy: WorkspaceFilePathPolicy,
): void {
    rpcHandlerManager.registerHandler<WorkspaceReadFileRequest, FileReadResponse>(
        RPC_METHODS.WorkspaceReadFile,
        async (data) => {
            const cwd = await resolveWorkspaceCwd(pathPolicy, data.cwd)
            if ('error' in cwd) {
                return rpcError(cwd.error, { reason: 'outside-workspace' as const })
            }

            const rawPath = typeof data.path === 'string' ? data.path : ''
            if (!rawPath) {
                return rpcError('Path is required')
            }

            const requested = resolve(cwd.cwd, rawPath)

            try {
                // One resolution decides both the containment check and the bytes that are read:
                // checking one resolution and reading a second one would let a symlink swap between
                // the two hand back a file outside the workspace.
                const readPath = await realpath(requested)
                const containmentError = workspaceContainmentError(pathPolicy, cwd.cwd, readPath)
                if (containmentError) {
                    return rpcError(containmentError, { reason: 'outside-workspace' as const })
                }
                if (await isPathWithinGeneratedMediaCache(readPath)) {
                    return rpcError(GENERATED_MEDIA_CACHE_ERROR, { reason: 'outside-workspace' as const })
                }
                const stats = await stat(readPath)
                if (!stats.isFile()) {
                    throw new FileReadFailureError('not-regular-file', 'Path is not a regular file')
                }
                const requestedMaxBytes = typeof data.maxBytes === 'number' && Number.isFinite(data.maxBytes) && data.maxBytes > 0
                    ? Math.floor(data.maxBytes)
                    : MAX_WORKSPACE_FILE_BYTES
                const maxBytes = Math.min(requestedMaxBytes, MAX_WORKSPACE_FILE_BYTES)
                const buffer = await readBoundedRegularFile(readPath, maxBytes)
                return {
                    success: true,
                    content: buffer.toString('base64'),
                    size: stats.size,
                    modified: stats.mtime.getTime(),
                }
            } catch (error) {
                const failure = classifyFileReadError(error)
                // A missing path, a component that cannot be traversed and a prefix the account may
                // see but cannot traverse all have to be judged by where the file would live: a
                // dangling or blocked link aiming outside must not offer a retry the workspace
                // policy would reject anyway.
                const inferredTarget = failure.reason === 'not-found' || failure.reason === 'access-denied'
                    ? await resolveThroughDanglingLinks(requested).catch(() => null)
                    : null
                const outside = inferredTarget
                    ? workspaceContainmentError(pathPolicy, cwd.cwd, inferredTarget)
                    : null
                if (outside) {
                    return rpcError(outside, { reason: 'outside-workspace' as const })
                }
                if (inferredTarget && await isPathWithinGeneratedMediaCache(inferredTarget)) {
                    return rpcError(GENERATED_MEDIA_CACHE_ERROR, { reason: 'outside-workspace' as const })
                }
                return rpcError(getErrorMessage(error, 'Failed to read file'), {
                    reason: failure.reason,
                    ...(failure.size === undefined ? {} : { size: failure.size }),
                })
            }
        },
    )

    rpcHandlerManager.registerHandler<WorkspaceListDirectoryRequest, ListDirectoryResponse>(
        RPC_METHODS.WorkspaceListDirectory,
        async (data) => {
            const resolved = await resolveWorkspacePath(pathPolicy, data.cwd, data.path, { allowEmptyPath: true })
            if ('error' in resolved) {
                return rpcError(resolved.error)
            }
            if (await isPathWithinGeneratedMediaCache(resolved.path)) {
                return rpcError(GENERATED_MEDIA_CACHE_ERROR)
            }

            try {
                return await listDirectory(resolved.path)
            } catch (error) {
                return rpcError(getErrorMessage(error, 'Failed to list directory'))
            }
        },
    )

    rpcHandlerManager.registerHandler<WorkspaceStatFilesRequest, StatFilesResponse>(
        RPC_METHODS.WorkspaceStatFiles,
        async (data, signal) => {
            if (!Array.isArray(data.paths) || data.paths.length > 500) {
                return rpcError('Invalid file paths')
            }
            if (!data.paths.every((path): path is string => typeof path === 'string')) {
                return rpcError('Invalid file paths')
            }

            const cwd = await resolveWorkspaceCwd(pathPolicy, data.cwd)
            if ('error' in cwd) {
                return rpcError(cwd.error)
            }

            const resolvedPaths: Array<{ requested: string; path: string }> = []
            for (const requested of data.paths) {
                signal?.throwIfAborted()
                const path = await pathPolicy.resolveForCheck(resolve(cwd.cwd, requested))
                if (!pathPolicy.isWithinSpawnRoots(path)) {
                    return rpcError(OUTSIDE_WORKSPACE_ERROR)
                }
                if (!isWithinRoot(cwd.cwd, path)) {
                    return rpcError(OUTSIDE_SESSION_WORKSPACE_ERROR)
                }
                if (await isPathWithinGeneratedMediaCache(path)) {
                    return rpcError(GENERATED_MEDIA_CACHE_ERROR)
                }
                resolvedPaths.push({ requested, path })
            }

            const entries: StatFileEntry[] = []
            for (let index = 0; index < resolvedPaths.length; index += STAT_FILES_BATCH_SIZE) {
                signal?.throwIfAborted()
                const batch = resolvedPaths.slice(index, index + STAT_FILES_BATCH_SIZE)
                entries.push(...await Promise.all(batch.map(async ({ requested, path }) => {
                    try {
                        const stats = await stat(path)
                        const type: FileMetadataEntry['type'] = stats.isFile()
                            ? 'file'
                            : stats.isDirectory()
                                ? 'directory'
                                : 'other'
                        return {
                            path: requested,
                            type,
                            size: stats.size,
                            modified: stats.mtime.getTime(),
                        }
                    } catch {
                        return { path: requested }
                    }
                })))
            }
            signal?.throwIfAborted()

            return { success: true, entries }
        },
    )

    rpcHandlerManager.registerHandler<WorkspaceGitStatusRequest, CommandResponse>(
        RPC_METHODS.WorkspaceGitStatus,
        async (data) => {
            const resolved = await resolveWorkspaceCwd(pathPolicy, data.cwd)
            if ('error' in resolved) {
                return rpcError(resolved.error)
            }

            try {
                return await runGitCommand(
                    ['status', '--porcelain=v2', '--branch', '--untracked-files=all', '--', '.'],
                    resolved.cwd,
                    data.timeout,
                )
            } catch (error) {
                return rpcError(getErrorMessage(error, 'Command failed'))
            }
        },
    )

    rpcHandlerManager.registerHandler<WorkspaceGitDiffNumstatRequest, CommandResponse>(
        RPC_METHODS.WorkspaceGitDiffNumstat,
        async (data) => {
            const resolved = await resolveWorkspaceCwd(pathPolicy, data.cwd)
            if ('error' in resolved) {
                return rpcError(resolved.error)
            }

            const args = data.staged
                ? ['diff', '--cached', '--numstat', '--', '.']
                : ['diff', '--numstat', '--', '.']
            try {
                return await runGitCommand(args, resolved.cwd, data.timeout)
            } catch (error) {
                return rpcError(getErrorMessage(error, 'Command failed'))
            }
        },
    )

    rpcHandlerManager.registerHandler<WorkspaceGitDiffFileRequest, CommandResponse>(
        RPC_METHODS.WorkspaceGitDiffFile,
        async (data) => {
            const filePath = typeof data.filePath === 'string' ? data.filePath : ''
            const resolved = await resolveWorkspacePath(pathPolicy, data.cwd, filePath)
            if ('error' in resolved) {
                return rpcError(resolved.error)
            }

            const args = data.staged
                ? ['--literal-pathspecs', 'diff', '--cached', '--no-ext-diff', '--', filePath]
                : ['--literal-pathspecs', 'diff', '--no-ext-diff', '--', filePath]
            try {
                return await runGitCommand(args, resolved.cwd, data.timeout)
            } catch (error) {
                return rpcError(getErrorMessage(error, 'Command failed'))
            }
        },
    )

    rpcHandlerManager.registerHandler<WorkspaceRipgrepRequest, CommandResponse>(
        RPC_METHODS.WorkspaceRipgrep,
        async (data, signal) => {
            if (!Array.isArray(data.args) || !data.args.every((arg): arg is string => typeof arg === 'string')) {
                return rpcError('Invalid ripgrep arguments')
            }

            signal?.throwIfAborted()
            const resolved = await resolveWorkspaceCwd(pathPolicy, data.cwd)
            if ('error' in resolved) {
                return rpcError(resolved.error)
            }
            if (await isPathWithinGeneratedMediaCache(resolved.cwd)) {
                return rpcError(GENERATED_MEDIA_CACHE_ERROR)
            }
            for (const candidate of candidateRipgrepPaths(data.args)) {
                signal?.throwIfAborted()
                if (await isPathWithinGeneratedMediaCache(resolve(resolved.cwd, candidate))) {
                    return rpcError(GENERATED_MEDIA_CACHE_ERROR)
                }
            }
            try {
                signal?.throwIfAborted()
                const [canonicalCwd, canonicalCacheRoots, markedRelativeDirs] = await Promise.all([
                    realpath(resolved.cwd).catch(() => resolved.cwd),
                    resolveCanonicalGeneratedMediaCacheDirs(),
                    discoverMarkedCacheDirs(resolved.cwd, data.args),
                ])
                signal?.throwIfAborted()
                const effectiveArgs = withExcludedCacheGlobs(
                    data.args,
                    normalizeForCacheComparison(canonicalCwd),
                    canonicalCacheRoots,
                    markedRelativeDirs,
                )
                const result = data.fileSearch
                    ? await runFileSearch(effectiveArgs, { ...data.fileSearch, cwd: resolved.cwd }, signal)
                    : await runRipgrep(effectiveArgs, { cwd: resolved.cwd })
                return {
                    success: true,
                    exitCode: result.exitCode,
                    stdout: result.stdout,
                    stderr: result.stderr,
                }
            } catch (error) {
                if (error instanceof Error && error.name === 'AbortError') {
                    throw error
                }
                return rpcError(getErrorMessage(error, 'Failed to run ripgrep'))
            }
        },
    )
}
