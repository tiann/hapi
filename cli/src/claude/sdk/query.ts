/**
 * Main query implementation for Claude Code SDK
 * Handles spawning Claude process and managing message streams
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createInterface } from 'node:readline'
import { existsSync } from 'node:fs'
import { Stream } from './stream'
import {
    type QueryOptions,
    type QueryPrompt,
    type SDKMessage,
    type SDKControlRequest,
    type ControlRequest,
    type SetPermissionModeRequest,
    type ApplyFlagSettingsRequest,
    type SDKControlResponse,
    type CanCallToolCallback,
    type CanUseToolControlRequest,
    type CanUseToolControlResponse,
    type ControlCancelRequest,
    type PermissionResult,
    AbortError
} from './types'
import { getDefaultClaudeCodePath, logDebug, streamToStdin } from './utils'
import { withBunRuntimeEnv } from '@/utils/bunRuntime'
import { killProcessByChildProcess } from '@/utils/process'
import { stripNewlinesForWindowsShellArg } from '@/utils/shellEscape'
import type { Writable } from 'node:stream'
import { logger } from '@/ui/logger'
import type { PermissionModeOf, Flavors } from '@hapi/protocol/types'
import { appendMcpConfigArg } from '../utils/mcpConfig'

const DEFAULT_PROMPT_FAILURE_CLEANUP_TIMEOUT_MS = 3_000
export const STDERR_TAIL_BUFFER_BYTES = 8 * 1024
export const DEFAULT_CONTROL_REQUEST_TIMEOUT_MS = 15_000
export const INTERRUPT_CONTROL_REQUEST_TIMEOUT_MS = 8_000

interface PendingControlResponse {
    resolve: (response: SDKControlResponse['response']) => void
    reject: (error: Error) => void
    timer: ReturnType<typeof setTimeout>
}

/**
 * Bounded 8 KiB ring-tail buffer for child stderr so stderr is always drained
 * (preventing 64 KiB POSIX pipe write deadlocks) while keeping recent failure diagnostics.
 */
export class StderrTailBuffer {
    private chunks: Buffer[] = []
    private totalBytes = 0

    constructor(private readonly maxBytes: number = STDERR_TAIL_BUFFER_BYTES) {}

    append(chunk: Buffer | string): void {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8')
        if (buf.byteLength === 0) return
        if (buf.byteLength >= this.maxBytes) {
            this.chunks = [buf.subarray(buf.byteLength - this.maxBytes)]
            this.totalBytes = this.maxBytes
            return
        }
        this.chunks.push(buf)
        this.totalBytes += buf.byteLength
        while (this.totalBytes > this.maxBytes && this.chunks.length > 0) {
            const excess = this.totalBytes - this.maxBytes
            const head = this.chunks[0]!
            if (head.byteLength <= excess) {
                this.chunks.shift()
                this.totalBytes -= head.byteLength
            } else {
                this.chunks[0] = head.subarray(excess)
                this.totalBytes -= excess
            }
        }
    }

    get byteLength(): number {
        return this.totalBytes
    }

    toString(): string {
        if (this.chunks.length === 0) return ''
        return Buffer.concat(this.chunks, this.totalBytes).toString('utf8')
    }
}

/**
 * Query class manages Claude Code process interaction
 */
export class Query implements AsyncIterableIterator<SDKMessage> {
    private pendingControlResponses = new Map<string, PendingControlResponse>()
    private cancelControllers = new Map<string, AbortController>()
    private sdkMessages: AsyncIterableIterator<SDKMessage>
    private inputStream: Stream<SDKMessage>
    private canCallTool?: CanCallToolCallback
    private promptFailure: Error | null = null
    private streamClosed = false
    private backpressurePromise: Promise<void> | null = null
    private backpressureResume: (() => void) | null = null

    constructor(
        private childStdin: Writable | null,
        private childStdout: NodeJS.ReadableStream,
        private processExitPromise: Promise<void>,
        canCallTool?: CanCallToolCallback
    ) {
        this.canCallTool = canCallTool
        this.inputStream = new Stream<SDKMessage>({
            onPause: () => {
                this.childStdout.pause()
                if (!this.backpressurePromise) {
                    this.backpressurePromise = new Promise<void>((resolve) => {
                        this.backpressureResume = resolve
                    })
                }
            },
            onResume: () => {
                this.childStdout.resume()
                this.releaseBackpressure()
            }
        })
        this.readMessages()
        this.sdkMessages = this.readSdkMessages()
    }

    private releaseBackpressure(): void {
        const resolve = this.backpressureResume
        this.backpressureResume = null
        this.backpressurePromise = null
        resolve?.()
    }

    private rejectAllPendingControlResponses(error: Error): void {
        for (const [requestId, pending] of this.pendingControlResponses.entries()) {
            this.pendingControlResponses.delete(requestId)
            clearTimeout(pending.timer)
            pending.reject(error)
        }
    }

    /**
     * Set an error on the stream
     */
    setError(error: Error): void {
        this.rejectAllPendingControlResponses(error)
        this.releaseBackpressure()
        this.inputStream.error(error)
    }

    registerPromptFailure(error: Error): boolean {
        if (this.promptFailure) {
            return false
        }
        this.promptFailure = error
        this.releaseBackpressure()
        this.cleanupControllers(error)
        return true
    }

    getPromptFailure(): Error | null {
        return this.promptFailure
    }

    /**
     * AsyncIterableIterator implementation
     */
    next(...args: [] | [undefined]): Promise<IteratorResult<SDKMessage>> {
        return this.sdkMessages.next(...args)
    }

    return(value?: any): Promise<IteratorResult<SDKMessage>> {
        if (this.sdkMessages.return) {
            return this.sdkMessages.return(value)
        }
        return Promise.resolve({ done: true, value: undefined })
    }

    throw(e: any): Promise<IteratorResult<SDKMessage>> {
        if (this.sdkMessages.throw) {
            return this.sdkMessages.throw(e)
        }
        return Promise.reject(e)
    }

    [Symbol.asyncIterator](): AsyncIterableIterator<SDKMessage> {
        return this.sdkMessages
    }

    /**
     * Read messages from Claude process stdout
     */
    private async readMessages(): Promise<void> {
        const rl = createInterface({ input: this.childStdout })
        let hadError = false
        let readError: Error | null = null

        try {
            for await (const line of rl) {
                if (this.promptFailure) {
                    break
                }

                if (line.trim()) {
                    try {
                        const message = JSON.parse(line) as SDKMessage | SDKControlResponse

                        if (this.promptFailure) {
                            break
                        }

                        if (message.type === 'control_response') {
                            const controlResponse = message as SDKControlResponse
                            const pending = this.pendingControlResponses.get(controlResponse.response.request_id)
                            if (pending) {
                                this.pendingControlResponses.delete(controlResponse.response.request_id)
                                clearTimeout(pending.timer)
                                if (controlResponse.response.subtype === 'success') {
                                    pending.resolve(controlResponse.response)
                                } else {
                                    pending.reject(new Error(controlResponse.response.error))
                                }
                            }
                            continue
                        } else if (message.type === 'control_request') {
                            await this.handleControlRequest(message as unknown as CanUseToolControlRequest)
                            continue
                        } else if (message.type === 'control_cancel_request') {
                            this.handleControlCancelRequest(message as unknown as ControlCancelRequest)
                            continue
                        }

                        this.inputStream.enqueue(message)
                        if (this.backpressurePromise) {
                            await this.backpressurePromise
                        }
                    } catch {
                        logger.debug(line)
                    }
                }
            }
            await this.processExitPromise
        } catch (error) {
            hadError = true
            readError = error instanceof Error ? error : new Error(String(error))
            this.inputStream.error(readError)
        } finally {
            this.streamClosed = true
            this.releaseBackpressure()
            // Only call done() on clean exit - calling done() after error()
            // would mask the error since Stream.next() checks isDone before hasError
            if (!hadError && !this.inputStream.hasTerminalError) {
                this.inputStream.done()
            }
            this.cleanupControllers(readError ?? this.promptFailure ?? new Error('Claude Code query closed before control response arrived'))
            rl.close()
        }
    }

    /**
     * Async generator for SDK messages
     */
    private async *readSdkMessages(): AsyncIterableIterator<SDKMessage> {
        for await (const message of this.inputStream) {
            yield message
        }
    }

    /**
     * Send interrupt request to Claude
     */
    async interrupt(): Promise<void> {
        if (!this.childStdin) {
            throw new Error('Interrupt requires --input-format stream-json')
        }

        await this.request({
            subtype: 'interrupt'
        }, this.childStdin, INTERRUPT_CONTROL_REQUEST_TIMEOUT_MS)
    }

    /**
     * Ask Claude for the active model's effective context window (what /context shows:
     * honors CLAUDE_CODE_DISABLE_1M_CONTEXT and settings autoCompactWindow).
     */
    async getContextUsage(): Promise<{ model?: string, maxTokens?: number }> {
        if (!this.childStdin) {
            throw new Error('getContextUsage requires --input-format stream-json')
        }

        const response = await this.request({
            subtype: 'get_context_usage'
        }, this.childStdin) as { response?: { model?: string, maxTokens?: number } }
        return response.response ?? {}
    }

    /**
     * Query the running Claude process for its authenticated account/provider identity.
     */
    async getAccountIdentity(): Promise<string | null> {
        if (!this.childStdin) {
            throw new Error('getAccountIdentity requires --input-format stream-json')
        }

        const response = await this.request({
            subtype: 'initialize'
        } as unknown as ControlRequest, this.childStdin) as {
            response?: {
                account?: {
                    email?: string
                    accountUuid?: string
                    tokenSource?: string
                    apiProvider?: string
                }
            }
        }
        const account = response.response?.account
        if (typeof account?.email === 'string' && account.email.trim()) {
            return `acct:${account.email.trim().toLowerCase()}`
        }
        if (typeof account?.accountUuid === 'string' && account.accountUuid.trim()) {
            return `acct:${account.accountUuid.trim().toLowerCase()}`
        }
        return null
    }

    /**
     * Change Claude's native permission mode without restarting the process
     */
    async setPermissionMode(mode: PermissionModeOf<typeof Flavors.claude>): Promise<void> {
        if (!this.childStdin) {
            throw new Error('setPermissionMode requires --input-format stream-json')
        }

        await this.request({
            subtype: 'set_permission_mode',
            mode
        } as SetPermissionModeRequest, this.childStdin)
    }

    /**
     * Change the session effort without restarting the process; null restores
     * the model default. Older Claude Code builds reject the request.
     */
    async setEffort(effort: string | null): Promise<void> {
        if (!this.childStdin) {
            throw new Error('setEffort requires --input-format stream-json')
        }

        await this.request({
            subtype: 'apply_flag_settings',
            settings: { effortLevel: effort }
        } as ApplyFlagSettingsRequest, this.childStdin)
    }

    /**
     * Send control request to Claude process with bounded timeout so a silent
     * or exited child can never hang control RPCs indefinitely.
     */
    private request(
        request: ControlRequest,
        childStdin: Writable,
        timeoutMs: number = DEFAULT_CONTROL_REQUEST_TIMEOUT_MS
    ): Promise<SDKControlResponse['response']> {
        if (this.streamClosed || this.promptFailure || this.inputStream.hasTerminalError) {
            return Promise.reject(this.promptFailure ?? new Error('Claude Code query stream is closed'))
        }

        const requestId = Math.random().toString(36).substring(2, 15)
        const sdkRequest: SDKControlRequest = {
            request_id: requestId,
            type: 'control_request',
            request
        }

        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                const pending = this.pendingControlResponses.get(requestId)
                if (!pending) return
                this.pendingControlResponses.delete(requestId)
                pending.reject(new Error(`Control request '${request.subtype}' timed out after ${timeoutMs}ms`))
            }, timeoutMs)
            timer.unref?.()

            this.pendingControlResponses.set(requestId, { resolve, reject, timer })

            try {
                childStdin.write(JSON.stringify(sdkRequest) + '\n')
            } catch (writeError) {
                const pending = this.pendingControlResponses.get(requestId)
                if (pending) {
                    this.pendingControlResponses.delete(requestId)
                    clearTimeout(pending.timer)
                    pending.reject(writeError instanceof Error ? writeError : new Error(String(writeError)))
                }
            }
        })
    }

    /**
     * Handle incoming control requests for tool permissions
     * Replicates the exact logic from the SDK's handleControlRequest method
     */
    private async handleControlRequest(request: CanUseToolControlRequest): Promise<void> {
        if (!this.childStdin) {
            logDebug('Cannot handle control request - no stdin available')
            return
        }

        const controller = new AbortController()
        this.cancelControllers.set(request.request_id, controller)

        try {
            const response = await this.processControlRequest(request, controller.signal)
            if (this.promptFailure || controller.signal.aborted || !this.childStdin?.writable) {
                return
            }
            const controlResponse: CanUseToolControlResponse = {
                type: 'control_response',
                response: {
                    subtype: 'success',
                    request_id: request.request_id,
                    response
                }
            }
            this.childStdin.write(JSON.stringify(controlResponse) + '\n')
        } catch (error) {
            if (this.promptFailure || controller.signal.aborted || !this.childStdin?.writable) {
                return
            }
            const controlErrorResponse: CanUseToolControlResponse = {
                type: 'control_response',
                response: {
                    subtype: 'error',
                    request_id: request.request_id,
                    error: error instanceof Error ? error.message : String(error)
                }
            }
            this.childStdin.write(JSON.stringify(controlErrorResponse) + '\n')
        } finally {
            this.cancelControllers.delete(request.request_id)
        }
    }

    /**
     * Handle control cancel requests
     * Replicates the exact logic from the SDK's handleControlCancelRequest method
     */
    private handleControlCancelRequest(request: ControlCancelRequest): void {
        const controller = this.cancelControllers.get(request.request_id)
        if (controller) {
            controller.abort()
            this.cancelControllers.delete(request.request_id)
        }
    }

    /**
     * Process control requests based on subtype
     * Replicates the exact logic from the SDK's processControlRequest method
     */
    private async processControlRequest(request: CanUseToolControlRequest, signal: AbortSignal): Promise<PermissionResult> {
        if (request.request.subtype === 'can_use_tool') {
            if (!this.canCallTool) {
                throw new Error('canCallTool callback is not provided.')
            }
            return this.canCallTool(request.request.tool_name, request.request.input, {
                signal
            })
        }
        
        throw new Error('Unsupported control request subtype: ' + request.request.subtype)
    }

    /**
     * Cleanup method to abort all pending control requests and reject any
     * outstanding control response waiters.
     */
    private cleanupControllers(reason?: Error): void {
        for (const [requestId, controller] of this.cancelControllers.entries()) {
            controller.abort()
            this.cancelControllers.delete(requestId)
        }
        this.rejectAllPendingControlResponses(
            reason ?? new Error('Claude Code query closed before control response arrived')
        )
    }
}

/**
 * Main query function to interact with Claude Code
 */
export function query(config: {
    prompt: QueryPrompt
    options?: QueryOptions
}): Query {
    const {
        prompt,
        options: {
            additionalArgs = [],
            additionalDirectories = [],
            allowedTools = [],
            appendSystemPrompt,
            customSystemPrompt,
            cwd,
            disallowedTools = [],
            maxTurns,
            mcpServers,
            pathToClaudeCodeExecutable = getDefaultClaudeCodePath(),
            permissionMode = 'default',
            continue: continueConversation,
            resume,
            forkSession,
            resumeSessionAt,
            model,
            effort,
            fallbackModel,
            settingsPath,
            strictMcpConfig,
            replayUserMessages,
            canCallTool,
            promptFailureCleanupTimeoutMs = DEFAULT_PROMPT_FAILURE_CLEANUP_TIMEOUT_MS
        } = {}
    } = config

    // Set entrypoint if not already set
    if (!process.env.CLAUDE_CODE_ENTRYPOINT) {
        process.env.CLAUDE_CODE_ENTRYPOINT = 'sdk-ts'
    }

    // Build command arguments
    const args = ['--output-format', 'stream-json', '--verbose']
    let cleanupMcpConfig: (() => void) | null = null

    if (customSystemPrompt) args.push('--system-prompt', stripNewlinesForWindowsShellArg(customSystemPrompt))
    if (appendSystemPrompt) args.push('--append-system-prompt', stripNewlinesForWindowsShellArg(appendSystemPrompt))
    if (maxTurns) args.push('--max-turns', maxTurns.toString())
    if (model) args.push('--model', model)
    if (effort) args.push('--effort', effort)
    if (canCallTool) {
        if (typeof prompt === 'string') {
            throw new Error('canCallTool callback requires --input-format stream-json. Please set prompt as an AsyncIterable.')
        }
        args.push('--permission-prompt-tool', 'stdio')
    }
    if (continueConversation) args.push('--continue')
    if (resume) args.push('--resume', resume)
    if (forkSession) args.push('--fork-session')
    if (resumeSessionAt) args.push('--resume-session-at', resumeSessionAt)
    args.push(...additionalArgs)
    if (settingsPath) args.push('--settings', settingsPath)
    if (allowedTools.length > 0) args.push('--allowedTools', allowedTools.join(','))
    if (disallowedTools.length > 0) args.push('--disallowedTools', disallowedTools.join(','))
    if (additionalDirectories.length > 0) args.push('--add-dir', ...additionalDirectories)
    if (strictMcpConfig) args.push('--strict-mcp-config')
    if (permissionMode) args.push('--permission-mode', permissionMode)

    if (fallbackModel) {
        if (model && fallbackModel === model) {
            throw new Error('Fallback model cannot be the same as the main model. Please specify a different model for fallbackModel option.')
        }
        args.push('--fallback-model', fallbackModel)
    }

    // Handle prompt input
    if (typeof prompt === 'string') {
        args.push('--print', stripNewlinesForWindowsShellArg(prompt.trim()))
    } else {
        args.push('--input-format', 'stream-json')
        if (replayUserMessages) args.push('--replay-user-messages')
    }

    // Determine how to spawn Claude Code
    // - If it's just 'claude' command → spawn('claude', args) with shell on Windows
    // - If it's a full path to binary or script → spawn(path, args)
    const isCommandOnly = pathToClaudeCodeExecutable === 'claude'
    
    // Validate executable path (skip for command-only mode)
    if (!isCommandOnly && !existsSync(pathToClaudeCodeExecutable)) {
        throw new ReferenceError(`Claude Code executable not found at ${pathToClaudeCodeExecutable}. Is options.pathToClaudeCodeExecutable set?`)
    }

    const spawnCommand = pathToClaudeCodeExecutable
    const spawnArgs = args

    cleanupMcpConfig = appendMcpConfigArg(spawnArgs, mcpServers)

    // Spawn Claude Code process
    const spawnEnv = withBunRuntimeEnv(process.env, { allowBunBeBun: false })
    logDebug(`Spawning Claude Code process: ${spawnCommand} ${spawnArgs.join(' ')}`)

    const child = spawn(spawnCommand, spawnArgs, {
        cwd,
        stdio: ['pipe', 'pipe', 'pipe'],
        signal: config.options?.abort,
        env: spawnEnv,
        // Use shell: false with absolute path from getDefaultClaudeCodePath()
        // This avoids cmd.exe resolution issues on Windows
        shell: false,
        // Hide transient console windows on Windows when spawning Claude Code
        windowsHide: process.platform === 'win32'
    }) as ChildProcessWithoutNullStreams

    // Handle process exit
    let resolveExit: () => void
    let rejectExit: (error: Error) => void
    const processExitPromise = new Promise<void>((resolve, reject) => {
        resolveExit = resolve
        rejectExit = reject
    })

    // Handle stdin
    let childStdin: Writable | null = null
    if (typeof prompt === 'string') {
        child.stdin.end()
    } else {
        childStdin = child.stdin
    }

    // Always drain stderr regardless of DEBUG so the 64 KiB POSIX pipe can never
    // fill and deadlock Claude Code; retain an 8 KiB rolling tail for crash diagnostics.
    const stderrTail = new StderrTailBuffer(STDERR_TAIL_BUFFER_BYTES)
    child.stderr.on('data', (data: Buffer | string) => {
        stderrTail.append(data)
        if (process.env.DEBUG) {
            console.error('Claude Code stderr:', data.toString())
        }
    })

    // Setup cleanup
    let cleanupPromise: Promise<void> | null = null
    const cleanup = (): Promise<void> => {
        if (cleanupPromise) {
            return cleanupPromise
        }
        cleanupPromise = (async () => {
            await killProcessByChildProcess(child)
            child.stdin.destroy()
            child.stdout.destroy()
            child.stderr.destroy()
        })()
        return cleanupPromise
    }

    const handleAbort = () => {
        void cleanup()
    }
    const handleProcessExit = () => {
        void cleanup()
    }
    config.options?.abort?.addEventListener('abort', handleAbort)
    process.on('exit', handleProcessExit)

    // Create query instance BEFORE registering close handler
    // to avoid temporal dependency on `query` variable
    const query = new Query(childStdin, child.stdout, processExitPromise, canCallTool)

    if (typeof prompt !== 'string') {
        void streamToStdin(prompt, child.stdin, config.options?.abort).catch(async (error) => {
            const err = error instanceof Error ? error : new Error(String(error))
            if (!query.registerPromptFailure(err)) {
                return
            }
            await Promise.race([
                cleanup(),
                new Promise<void>((resolve) => setTimeout(resolve, promptFailureCleanupTimeoutMs))
            ])
            query.setError(err)
            rejectExit(err)
        })
    }

    // Register close handler - query is safely defined now
    child.on('close', (code) => {
        const promptFailure = query.getPromptFailure()
        if (promptFailure) {
            rejectExit(promptFailure)
        } else if (config.options?.abort?.aborted) {
            const err = new AbortError('Claude Code process aborted by user')
            query.setError(err)
            rejectExit(err)
        } else if (code !== 0) {
            const tail = stderrTail.toString().trim()
            if (tail) {
                logger.debug(`[claude/sdk/query] Claude Code exited with code ${code}; stderr tail:\n${tail}`)
            }
            const err = new Error(
                tail
                    ? `Claude Code process exited with code ${code}\nstderr tail: ${tail}`
                    : `Claude Code process exited with code ${code}`
            )
            query.setError(err)
            rejectExit(err)
        } else {
            resolveExit()
        }
    })

    // Handle process errors
    child.on('error', (error) => {
        cleanupMcpConfig?.()
        const promptFailure = query.getPromptFailure()
        if (promptFailure) {
            rejectExit(promptFailure)
        } else if (config.options?.abort?.aborted) {
            const err = new AbortError('Claude Code process aborted by user')
            query.setError(err)
            rejectExit(err)
        } else {
            const err = new Error(`Failed to spawn Claude Code process: ${error.message}`)
            query.setError(err)
            rejectExit(err)
        }
    })

    // Cleanup on exit (catch rejection to avoid unhandled promise warning)
    processExitPromise.catch(() => {}).finally(() => {
        void cleanup()
        process.removeListener('exit', handleProcessExit)
        config.options?.abort?.removeEventListener('abort', handleAbort)
        if (process.env.CLAUDE_SDK_MCP_SERVERS) {
            delete process.env.CLAUDE_SDK_MCP_SERVERS
        }
        cleanupMcpConfig?.()
    })

    return query
}
