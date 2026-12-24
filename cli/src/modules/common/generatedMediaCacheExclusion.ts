import type { Dirent } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { isAbsolute, join, posix, relative, resolve, sep } from 'node:path'
import { run as runRipgrep, runFileSearch, type FileSearchOptions, type RipgrepResult } from '@/modules/ripgrep/index'
import {
    createGeneratedMediaCachePathMatcher,
    GENERATED_MEDIA_CACHE_MARKER,
    hasGeneratedMediaCacheMarker,
    isPathWithinGeneratedMediaCache,
    isSameOrChildPath,
    normalizePathForCacheComparison,
    resolveCanonicalGeneratedMediaCacheDirs,
} from './generatedImages'

/** Drop directory entries that are, or link into, a generated media cache. */
export async function omitGeneratedMediaCacheEntries(dirPath: string, entries: Dirent[]): Promise<Dirent[]> {
    const [canonicalDirPath, cacheRoots] = await Promise.all([
        realpath(dirPath).catch(() => resolve(dirPath)),
        resolveCanonicalGeneratedMediaCacheDirs(),
    ])
    const hidden = await Promise.all(entries.map(async (entry) => {
        const fullPath = join(dirPath, entry.name)
        if (entry.isSymbolicLink()) return isPathWithinGeneratedMediaCache(fullPath)
        const canonicalPath = normalizePathForCacheComparison(join(canonicalDirPath, entry.name))
        if (cacheRoots.some((root) => isSameOrChildPath(canonicalPath, root))) return true
        return entry.isDirectory() && hasGeneratedMediaCacheMarker(fullPath)
    }))
    return entries.filter((_, index) => !hidden[index])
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

async function discoverMarkedCacheDirs(cwd: string, args: readonly string[], signal?: AbortSignal): Promise<string[]> {
    const discoveryArgs = [
        '--files',
        '--hidden',
        '--no-ignore',
        '--no-messages',
        ...(argsFollowSymlinks(args) ? ['--follow'] : []),
        '--glob',
        GENERATED_MEDIA_CACHE_MARKER,
    ]
    const result = await runFileSearch(
        discoveryArgs,
        { cwd, query: GENERATED_MEDIA_CACHE_MARKER, limit: Number.MAX_SAFE_INTEGER },
        signal,
    )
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

/**
 * Run ripgrep without exposing any generated media cache. Returns null when the
 * request targets a cache directly.
 *
 * File-name searches filter paths as the single abortable, result-limited
 * search streams them. Content searches have free-form output, so they need the
 * cache directories excluded up front.
 */
export async function runRipgrepOutsideGeneratedMediaCache(
    args: string[],
    cwd: string,
    fileSearch?: FileSearchOptions,
    signal?: AbortSignal,
): Promise<RipgrepResult | null> {
    if (await isPathWithinGeneratedMediaCache(cwd)) return null
    for (const candidate of candidateRipgrepPaths(args)) {
        signal?.throwIfAborted()
        if (await isPathWithinGeneratedMediaCache(resolve(cwd, candidate))) return null
    }
    if (fileSearch) {
        const isCachePath = await createGeneratedMediaCachePathMatcher()
        return runFileSearch(args, { ...fileSearch, cwd, exclude: (path) => isCachePath(resolve(cwd, path)) }, signal)
    }
    const [canonicalCwd, cacheRoots, markedRelativeDirs] = await Promise.all([
        realpath(cwd).catch(() => cwd),
        resolveCanonicalGeneratedMediaCacheDirs(),
        discoverMarkedCacheDirs(cwd, args, signal),
    ])
    signal?.throwIfAborted()
    return runRipgrep(
        withExcludedCacheGlobs(args, normalizePathForCacheComparison(canonicalCwd), cacheRoots, markedRelativeDirs),
        { cwd },
    )
}
