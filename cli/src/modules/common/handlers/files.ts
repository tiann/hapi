import { logger } from '@/ui/logger'
import { readFile, readlink, realpath, stat, writeFile } from 'fs/promises'
import { createHash } from 'crypto'
import { basename, delimiter, dirname, isAbsolute, resolve, sep } from 'path'
import { resolveThroughDanglingLinks } from '@/api/machinePathPolicy'
import type { FileReadResponse, GeneratedImageResponse } from '@hapi/protocol/apiTypes'
import { RPC_METHODS } from '@hapi/protocol/rpcMethods'
import type { RpcHandlerManager } from '@/api/rpc/RpcHandlerManager'
import { validatePath } from '../pathSecurity'
import { getGeneratedImage, readBoundedRegularFile } from '../generatedImages'
import { classifyFileReadError, FileReadFailureError } from '../fileReadFailures'
import { getErrorMessage, rpcError } from '../rpcResponses'

interface ReadFileRequest {
    path: string
    maxBytes?: number
}

type ReadFileResponse = FileReadResponse

interface ReadGeneratedImageRequest {
    id: string
}

type ReadGeneratedImageResponse = GeneratedImageResponse

interface WriteFileRequest {
    path: string
    content: string
    expectedHash?: string | null
}

interface WriteFileResponse {
    success: boolean
    hash?: string
    error?: string
}

const OPTIONAL_ROOT_PROBE_BUDGET_MS = 10_000
interface OptionalOperation {
    pending: Promise<unknown>
    signal: AbortSignal
    canonicalRoot?: string
}
const pendingOptionalOperations = new Map<string, OptionalOperation>()

function trackOptionalOperation(root: string, operation: OptionalOperation): void {
    pendingOptionalOperations.set(root, operation)
    const release = () => {
        if (pendingOptionalOperations.get(root) === operation) pendingOptionalOperations.delete(root)
    }
    void operation.pending.then(release, release)
}

function optionalOperation<T>(root: string, probe: (operation: OptionalOperation) => Promise<T>, signal: AbortSignal): Promise<T> {
    const active = pendingOptionalOperations.get(root)
    if (active) {
        if (active.signal.aborted) {
            return Promise.reject(Object.assign(new Error('Optional read root has pending I/O (ETIMEDOUT)'), { code: 'ETIMEDOUT' }))
        }
        return active.pending.catch(() => {}).then(() => {
            signal.throwIfAborted()
            return optionalOperation(root, probe, signal)
        })
    }
    const pending = Promise.resolve().then(() => probe(operation))
    const operation: OptionalOperation = { pending, signal }
    trackOptionalOperation(root, operation)
    return pending
}

async function readFileFromRoots(path: string, workingDirectory: string, extraRoots: string[], maxBytes?: number): Promise<ReadFileResponse> {
    const cwd = resolve(workingDirectory)
    const realCwd = await realpath(cwd)
    if (!(await stat(realCwd)).isDirectory()) {
        throw new Error('Working directory is not a directory (ENOTDIR)')
    }
    type ReadRoot = {
        path: string
        realPath?: string | null
        pending?: Promise<string | null>
        timeout?: { canonical?: string; hint?: string }
    }
    const roots: ReadRoot[] = [...new Set([cwd, ...extraRoots.map(root => resolve(cwd, root))])]
        .map(path => ({ path, realPath: path === cwd ? realCwd : undefined }))

    // Resolve optional directories only when needed.
    function resolveRoot(root: ReadRoot, checkLink = false): Promise<string | null> {
        if (root.realPath !== undefined) return Promise.resolve(root.realPath)
        // A fallback must share any probe already started by a slow workspace read.
        return root.pending ??= probeRoot(root, checkLink)
    }

    async function probeRoot(root: ReadRoot, checkLink: boolean): Promise<string | null> {
        let hint: string | undefined
        let timeout: ReturnType<typeof setTimeout> | undefined
        const controller = new AbortController()
        let probePath = pendingOptionalOperations.get(root.path)?.canonicalRoot
        try {
            // Divide the request budget equally so a stalled root leaves time
            // for later roots without changing their lookup order.
            root.realPath = await Promise.race([
                optionalOperation(root.path, async operation => {
                    if (checkLink) {
                        // Either lookup can stall. Keep the best available prefix for
                        // the deadline only, never for authorization.
                        let parent = dirname(root.path)
                        let link: string | undefined
                        await Promise.all([
                            realpath(parent).then(directory => {
                                parent = directory
                                hint = resolve(parent, link ?? basename(root.path))
                            }, () => {}),
                            readlink(root.path).then(target => {
                                link = target
                                hint = resolve(parent, target)
                            }, () => {})
                        ])
                        controller.signal.throwIfAborted()
                    }
                    const canonical = await realpath(root.path)
                    operation.canonicalRoot = canonical
                    probePath = canonical
                    controller.signal.throwIfAborted()
                    return (await stat(canonical)).isDirectory() ? canonical : null
                }, controller.signal),
                new Promise<never>((_, reject) => {
                    timeout = setTimeout(() => {
                        controller.abort()
                        reject(Object.assign(new Error('Directory probe timed out'), { code: 'ETIMEDOUT' }))
                    }, OPTIONAL_ROOT_PROBE_BUDGET_MS / (roots.length - 1))
                })
            ])
        } catch (error) {
            if ((error as NodeJS.ErrnoException)?.code === 'ETIMEDOUT') root.timeout = { canonical: probePath, hint }
            root.realPath = null
        } finally {
            clearTimeout(timeout)
        }
        return root.realPath
    }

    const contains = (rootPath: string, target: string): boolean => target === rootPath
        || target.startsWith(rootPath.endsWith(sep) ? rootPath : rootPath + sep)
    // Keep workspace I/O running during discovery. Only evidence of a
    // nested mount can displace this already authorized read.
    async function matchesNestedAlias(root: ReadRoot, file: string): Promise<boolean> {
        const canonical = await resolveRoot(root, true)
        const directory = canonical ?? root.timeout?.canonical ?? root.timeout?.hint
        return !!directory && !contains(directory, realCwd) && contains(directory, file)
    }

    const rootTimeout = () => new FileReadFailureError('read-failed', 'Optional read root timed out (ETIMEDOUT)')
    // A timed-out directory can explain a denial, but never grants access.
    function denied(target: string, resolved: boolean): FileReadFailureError {
        if (roots.some(root => root.timeout && (resolved
            ? !root.timeout.canonical || contains(root.timeout.canonical, target)
            : contains(root.path, target)))) {
            return rootTimeout()
        }
        return new FileReadFailureError('outside-workspace', resolved
            ? 'Access denied: resolved path is outside the allowed read roots'
            : 'Access denied: path is outside the allowed read roots')
    }
    const attempted: string[] = []
    const fail = (error: unknown): FileReadFailureError => {
        const { reason, size } = classifyFileReadError(error)
        return new FileReadFailureError(reason,
            `${getErrorMessage(error, 'Failed to read file')}. Tried: ${attempted.map(p => JSON.stringify(p)).join(', ')}`, size)
    }
    let lookupError: unknown
    let fileTypeError: FileReadFailureError | undefined
    const destinationChecks: Array<() => Promise<string | null>> = []

    for (const root of isAbsolute(path) ? [roots[0]] : roots) {
        if (!await resolveRoot(root)) continue
        const candidate = resolve(root.path, path)
        if (attempted.includes(candidate)) continue
        attempted.push(candidate)
        let grantingRoot: typeof roots[number] | undefined
        for (const allowedRoot of roots) {
            if (validatePath(candidate, allowedRoot.path).valid && await resolveRoot(allowedRoot)) {
                grantingRoot = allowedRoot
                break
            }
        }
        if (!grantingRoot) {
            lookupError ??= denied(candidate, false)
            continue
        }
        // The producing optional root owns the budget even inside the workspace.
        // An optional ancestor must not occupy the slot for local files.
        // Workspace realpath can follow a link into a stalled optional mount,
        // so bound resolution until its canonical grant is known.
        let operationRoot = root !== roots[0] ? root : grantingRoot
        if (operationRoot === roots[0]) {
            operationRoot = roots.slice(1).find(allowedRoot => !validatePath(cwd, allowedRoot.path).valid
                && validatePath(candidate, allowedRoot.path).valid) ?? operationRoot
        }
        let remainingCandidateMs = roots.length > 1 ? OPTIONAL_ROOT_PROBE_BUDGET_MS / (roots.length - 1) : undefined
        let nestedWorkspaceFile: string | undefined
        const candidateController = new AbortController()
        async function probeCandidate<T>(probe: () => Promise<T>): Promise<T> {
            if (remainingCandidateMs === undefined) return probe()
            const timeoutError = () => Object.assign(new Error('Optional read candidate timed out (ETIMEDOUT)'), { code: 'ETIMEDOUT' })
            if (remainingCandidateMs <= 0 && !nestedWorkspaceFile) throw timeoutError()
            const started = Date.now()
            const timeoutMs = Math.max(0, remainingCandidateMs)
            let timer: ReturnType<typeof setTimeout> | undefined
            try {
                return await Promise.race([
                    optionalOperation(
                        operationRoot === roots[0] ? nestedWorkspaceFile ?? candidate : operationRoot.realPath ?? operationRoot.path,
                        operation => {
                            if (operationRoot !== roots[0] && operationRoot.realPath) {
                                operation.canonicalRoot = operationRoot.realPath
                                // Retries can reach the configured path before resolving it.
                                if (!pendingOptionalOperations.has(operationRoot.path)) {
                                    trackOptionalOperation(operationRoot.path, operation)
                                }
                            }
                            return probe()
                        },
                        candidateController.signal
                    ),
                    new Promise<never>((_resolve, reject) => {
                        timer = setTimeout(() => {
                            const expire = () => {
                                if (timer === undefined) return
                                candidateController.abort()
                                reject(timeoutError())
                            }
                            const file = nestedWorkspaceFile
                            if (!file) return expire()
                            for (const alias of roots.slice(1)) {
                                void matchesNestedAlias(alias, file).then(matches => {
                                    if (!matches) return
                                    // Keep both keys busy until the original workspace I/O settles.
                                    const active = pendingOptionalOperations.get(file)
                                    if (active?.signal === candidateController.signal && alias.realPath) {
                                        active.canonicalRoot = alias.realPath
                                        for (const key of [alias.path, alias.realPath]) {
                                            if (!pendingOptionalOperations.has(key)) trackOptionalOperation(key, active)
                                        }
                                    }
                                    expire()
                                })
                            }
                        }, timeoutMs)
                    })
                ])
            } finally {
                remainingCandidateMs -= Date.now() - started
                clearTimeout(timer)
                timer = undefined
            }
        }
        let resolvingCandidate = true
        try {
            const realPath = await probeCandidate(() => realpath(candidate))
            resolvingCandidate = false
            let canonicalRootAllowed = false
            // Only nested optional roots take precedence over the workspace.
            const inWorkspace = contains(realCwd, realPath)
            const matchingOptionalRoots = roots.slice(1).filter(allowedRoot => {
                const directory = allowedRoot.realPath ?? allowedRoot.path
                if (inWorkspace && contains(directory, realCwd)) return false
                return allowedRoot.realPath ? contains(directory, realPath) : validatePath(realPath, directory).valid
            })
            // A parent alias can hide the canonical prefix. Prefer matching
            // directory names among unresolved roots, never as authorization.
            const directories = realPath.split(sep).slice(0, -1)
            const remaining = roots.filter(root => !matchingOptionalRoots.includes(root))
            const unresolved = remaining.filter(root => root.realPath === undefined)
            for (const allowedRoot of [
                ...matchingOptionalRoots,
                ...remaining.filter(root => root.realPath !== undefined),
                ...unresolved.filter(root => directories.includes(basename(root.path))),
                ...unresolved.filter(root => !directories.includes(basename(root.path))),
            ]) {
                const canonicalRoot = await resolveRoot(allowedRoot)
                // Canonical paths retain case distinctions, including in
                // case-sensitive directories on Windows.
                if (canonicalRoot && contains(canonicalRoot, realPath)) {
                    if (allowedRoot !== roots[0] && inWorkspace && contains(canonicalRoot, realCwd)) continue
                    canonicalRootAllowed = true
                    if (allowedRoot !== roots[0]) {
                        if (root === roots[0]) operationRoot = allowedRoot
                        remainingCandidateMs ??= OPTIONAL_ROOT_PROBE_BUDGET_MS / (roots.length - 1)
                    }
                    break
                }
            }
            if (!canonicalRootAllowed) {
                lookupError ??= denied(realPath, true)
                continue
            }
            // A workspace grant does not clear pending I/O on a nested mount.
            if (inWorkspace && roots.slice(1).some(root => {
                const active = pendingOptionalOperations.get(root.path)
                if (!active?.signal.aborted) return false
                const directory = active.canonicalRoot
                return matchingOptionalRoots.includes(root)
                    || (directory !== undefined && !contains(directory, realCwd) && contains(directory, realPath))
            })) {
                lookupError ??= new Error('Optional read root has pending I/O (ETIMEDOUT)')
                continue
            }
            if (operationRoot === roots[0]) {
                if (dirname(realPath) !== realCwd && unresolved.length) nestedWorkspaceFile = realPath
                else remainingCandidateMs = undefined
            }
            const stats = await probeCandidate(() => stat(realPath))
            if (!stats.isFile()) {
                fileTypeError ??= new FileReadFailureError('not-regular-file',
                    stats.isDirectory() ? 'Path is not a regular file (EISDIR)' : 'Path is not a regular file')
                continue
            }
            const buffer = maxBytes === undefined
                ? await probeCandidate(() => readFile(realPath, { signal: candidateController.signal }))
                : await probeCandidate(() => readBoundedRegularFile(realPath, maxBytes, candidateController.signal))
            const finalStats = maxBytes === undefined ? stats : await probeCandidate(() => stat(realPath))
            return {
                success: true,
                content: buffer.toString('base64'),
                size: finalStats.size,
                modified: finalStats.mtime.getTime()
            }
        } catch (error) {
            const code = (error as NodeJS.ErrnoException).code
            const missing = isNotFoundError(error) || isNotDirectoryError(error)
            if (resolvingCandidate && (missing || isPermissionError(error))) {
                // Only classify missing or blocked links if all fallbacks fail.
                destinationChecks.push(() => probeCandidate(() => resolveThroughDanglingLinks(candidate)).catch(() => null))
            }
            if (missing) continue
            let optionalIO = operationRoot !== roots[0] || (resolvingCandidate && roots.length > 1 && !isAbsolute(path))
            const ioError = code === 'EIO' || code === 'ESTALE'
            // Fast failures can precede the timer's nested alias discovery.
            // Only confirmed directories can displace a workspace error.
            if (ioError && nestedWorkspaceFile && !isAbsolute(path)) {
                for (const alias of roots.slice(1)) {
                    if (await matchesNestedAlias(alias, nestedWorkspaceFile) && alias.realPath) {
                        optionalIO = true
                        break
                    }
                }
            }
            const unavailable = optionalIO && ioError
            if (code === 'EACCES' || code === 'EPERM' || code === 'ELOOP' || code === 'ETIMEDOUT' || unavailable) {
                lookupError ??= error
                continue
            }
            throw fail(error)
        }
    }
    for (const check of destinationChecks) {
        const destination = await check()
        if (!destination || contains(realCwd, destination)) continue
        let allowed = false
        for (const root of roots.slice(1)) {
            const directory = await resolveRoot(root)
            if (directory && contains(directory, destination)) {
                allowed = true
                break
            }
        }
        if (!allowed) throw fail(denied(destination, true))
    }
    if (!lookupError && !fileTypeError && !isAbsolute(path) && roots.some(root => root.timeout)) {
        throw fail(rootTimeout())
    }
    throw fail(lookupError ?? fileTypeError ?? new FileReadFailureError('not-found', 'File not found (ENOENT)'))
}

function isNotFoundError(error: unknown): boolean {
    return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT'
}

function isNotDirectoryError(error: unknown): boolean {
    return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOTDIR'
}

function isPermissionError(error: unknown): boolean {
    if (typeof error !== 'object' || error === null) return false
    const code = (error as { code?: unknown }).code
    return code === 'EACCES' || code === 'EPERM'
}

export function registerFileHandlers(rpcHandlerManager: RpcHandlerManager, workingDirectory: string): void {
    rpcHandlerManager.registerHandler<ReadFileRequest, ReadFileResponse>(RPC_METHODS.ReadFile, async (data) => {
        logger.debug('Read file request:', data.path)

        try {
            const extraRoots = (process.env.HAPI_READ_ROOTS ?? '').split(delimiter).filter(root => root.trim() !== '')
            const maxBytes = typeof data.maxBytes === 'number' && Number.isFinite(data.maxBytes) && data.maxBytes > 0
                ? Math.min(Math.floor(data.maxBytes), 10 * 1024 * 1024)
                : undefined
            return await readFileFromRoots(data.path, workingDirectory, extraRoots, maxBytes)
        } catch (error) {
            logger.debug('Failed to read file:', error)
            const failure = classifyFileReadError(error)
            return rpcError(getErrorMessage(error, 'Failed to read file'), {
                reason: failure.reason,
                ...(failure.size === undefined ? {} : { size: failure.size }),
            })
        }
    })

    rpcHandlerManager.registerHandler<ReadGeneratedImageRequest, ReadGeneratedImageResponse>(RPC_METHODS.ReadGeneratedImage, async (data) => {
        logger.debug('Read generated image request:', data.id)

        const image = getGeneratedImage(data.id)
        if (!image) {
            return rpcError('Generated image not found')
        }

        try {
            return {
                success: true,
                content: image.content.toString('base64'),
                mimeType: image.mimeType,
                fileName: image.fileName
            }
        } catch (error) {
            logger.debug('Failed to read generated image:', error)
            return rpcError(getErrorMessage(error, 'Failed to read generated image'))
        }
    })

    rpcHandlerManager.registerHandler<WriteFileRequest, WriteFileResponse>(RPC_METHODS.WriteFile, async (data) => {
        logger.debug('Write file request:', data.path)

        const validation = validatePath(data.path, workingDirectory)
        if (!validation.valid) {
            return rpcError(validation.error ?? 'Invalid file path', { reason: 'outside-workspace' as const })
        }

        try {
            if (data.expectedHash !== null && data.expectedHash !== undefined) {
                try {
                    const existingBuffer = await readFile(data.path)
                    const existingHash = createHash('sha256').update(existingBuffer).digest('hex')

                    if (existingHash !== data.expectedHash) {
                        return rpcError(`File hash mismatch. Expected: ${data.expectedHash}, Actual: ${existingHash}`)
                    }
                } catch (error) {
                    const nodeError = error as NodeJS.ErrnoException
                    if (nodeError.code !== 'ENOENT') {
                        throw error
                    }
                    return rpcError('File does not exist but hash was provided')
                }
            } else {
                try {
                    await stat(data.path)
                    return rpcError('File already exists but was expected to be new')
                } catch (error) {
                    const nodeError = error as NodeJS.ErrnoException
                    if (nodeError.code !== 'ENOENT') {
                        throw error
                    }
                }
            }

            const buffer = Buffer.from(data.content, 'base64')
            await writeFile(data.path, buffer)

            const hash = createHash('sha256').update(buffer).digest('hex')

            return { success: true, hash }
        } catch (error) {
            logger.debug('Failed to write file:', error)
            return rpcError(getErrorMessage(error, 'Failed to write file'))
        }
    })
}
