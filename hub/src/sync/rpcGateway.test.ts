import { describe, expect, it } from 'bun:test'
import type { Server, Socket } from 'socket.io'
import { getSessionStopPreparationMethod, PERMISSION_REQUEST_NOT_FOUND_MESSAGE, RPC_METHODS } from '@hapi/protocol/rpcMethods'
import { RpcRegistry, rpcKey } from '../socket/rpcRegistry'
import { PermissionRequestNotFoundError, RpcGateway, RpcTargetMissingError } from './rpcGateway'

function createGateway() {
    const timeouts: number[] = []
    const calls: Array<{ method: string; params: string }> = []
    const socket = {
        timeout(timeoutMs: number) {
            timeouts.push(timeoutMs)
            return {
                async emitWithAck(_event: string, payload: { method: string; params: string }) {
                    calls.push(payload)
                    if (payload.method.endsWith(':stop-session')) return JSON.stringify({ status: 'already_gone' })
                    if (payload.method.endsWith(':cursor-chat-store-status')) {
                        return JSON.stringify({ onDisk: false, store: null })
                    }
                    if (payload.method.endsWith(':preview-fork-boundary')) {
                        return JSON.stringify({ nativeTurnId: 'turn-2', cutBeforeLocalId: 'u2' })
                    }
                    return JSON.stringify({
                        success: true,
                        method: payload.method,
                        params: JSON.parse(payload.params) as unknown
                    })
                }
            }
        }
    }

    const io = {
        of() {
            return {
                sockets: {
                    get() {
                        return socket
                    }
                }
            }
        }
    } as unknown as Server

    const rpcRegistry = {
        getSocketIdForMethod() {
            return 'socket-1'
        }
    } as unknown as RpcRegistry

    return {
        gateway: new RpcGateway(io, rpcRegistry),
        timeouts,
        calls
    }
}

describe('RpcGateway RPC timeouts', () => {
    it('proves no spawn only before dispatch, never from a lost acknowledgement', async () => {
        const registry = new RpcRegistry()
        const sockets = new Map()
        const gateway = new RpcGateway({ of: () => ({ sockets }) } as never, registry)
        const spawn = () => gateway.spawnSession('m', '/work', 'codex')
        expect(await spawn()).toMatchObject({ type: 'error', childStarted: false })
        registry.register({ id: 'socket' } as Socket, rpcKey('machine', 'm', 'm:spawn-happy-session'), () => true)
        expect(await spawn()).toMatchObject({ type: 'error', childStarted: false })
        sockets.set('socket', { timeout: () => ({ emitWithAck: async () => { throw new Error('ack lost') } }) })
        expect(await spawn()).toEqual({ type: 'error', message: 'ack lost' })
    })

    it('allows Codex startup and preflight to finish before the outer RPC expires', async () => {
        const { gateway, timeouts } = createGateway()
        await gateway.spawnSession('machine-1', 'C:\\workspace', 'codex')
        await gateway.spawnSession('machine-1', 'C:\\workspace', 'claude')
        expect(timeouts).toEqual([60_000, 30_000])
    })

    it('uses the archive stop budget without putting timeout options on the wire', async () => {
        const { gateway, timeouts, calls } = createGateway()
        expect(await gateway.stopRunnerSession('machine-1', 'session-1', { timeoutMs: 75_000 })).toBe('already_gone')
        expect(timeouts).toEqual([75_000])
        expect(JSON.parse(calls[0].params)).toEqual({ sessionId: 'session-1' })
    })

    it('retains the normal stop timeout for unrelated callers', async () => {
        const { gateway, timeouts } = createGateway()
        await gateway.stopRunnerSession('machine-1', 'session-1')
        expect(timeouts).toEqual([30_000])
    })
    it('uses the default RPC timeout for regular machine RPCs', async () => {
        const { gateway, timeouts } = createGateway()

        await gateway.listMachineDirectory('machine-1', 'C:\\workspace')

        expect(timeouts).toEqual([30_000])
    })

    it('uses an extended RPC timeout when listing Codex models', async () => {
        const { gateway, timeouts } = createGateway()

        await gateway.listCodexModelsForMachine('machine-1')

        expect(timeouts).toEqual([120_000])
    })

    it('uses the session RPC for explicit Codex fallback discovery', async () => {
        const { gateway, calls, timeouts } = createGateway()

        await gateway.listCodexModelsForSession('session-1')

        expect(calls.map((call) => call.method)).toEqual(['session-1:listCodexModels'])
        expect(timeouts).toEqual([120_000])
    })

    it('uses an extended RPC timeout when listing Cursor models for a machine', async () => {
        const { gateway, timeouts } = createGateway()

        await gateway.listCursorModelsForMachine('machine-1')

        expect(timeouts).toEqual([120_000])
    })

    it('uses an extended RPC timeout when listing Copilot models', async () => {
        const { gateway, timeouts } = createGateway()

        await gateway.listCopilotModelsForCwd('machine-1', '/workspace')
        await gateway.listCopilotModelsForSession('session-1')

        expect(timeouts).toEqual([120_000, 120_000])
    })

    it('forwards the recorded session owner home to the Cursor store probe', async () => {
        const { gateway, calls } = createGateway()

        await gateway.getCursorChatStoreStatus(
            'machine-1',
            '/workspace/project',
            'cursor-session',
            '/home/recorded-owner'
        )

        expect(calls).toEqual([{
            method: 'machine-1:cursor-chat-store-status',
            params: JSON.stringify({
                workspacePath: '/workspace/project',
                cursorSessionId: 'cursor-session',
                homeDir: '/home/recorded-owner'
            })
        }])
    })

    it('uses machine-scoped RPCs for workspace file operations', async () => {
        const { gateway, calls } = createGateway()

        await gateway.readWorkspaceFile('machine-1', { cwd: '/workspace/project', path: 'src/index.ts' })
        await gateway.listWorkspaceDirectory('machine-1', { cwd: '/workspace/project', path: 'src' })
        await gateway.statWorkspaceFiles('machine-1', { cwd: '/workspace/project', paths: ['src/index.ts'] })
        await gateway.getWorkspaceGitStatus('machine-1', { cwd: '/workspace/project' })
        await gateway.getWorkspaceGitDiffNumstat('machine-1', { cwd: '/workspace/project', staged: true })
        await gateway.getWorkspaceGitDiffFile('machine-1', {
            cwd: '/workspace/project',
            filePath: 'src/index.ts',
            staged: false
        })
        await gateway.runWorkspaceRipgrep('machine-1', {
            args: ['--files'],
            cwd: '/workspace/project',
            fileSearch: { query: '*.ts', limit: 20 }
        })

        expect(calls.map((call) => call.method)).toEqual([
            'machine-1:workspace-read-file',
            'machine-1:workspace-list-directory',
            'machine-1:workspace-stat-files',
            'machine-1:workspace-git-status',
            'machine-1:workspace-git-diff-numstat',
            'machine-1:workspace-git-diff-file',
            'machine-1:workspace-ripgrep'
        ])
        expect(JSON.parse(calls[0].params)).toEqual({
            cwd: '/workspace/project',
            path: 'src/index.ts'
        })
        expect(JSON.parse(calls[5].params)).toEqual({
            cwd: '/workspace/project',
            filePath: 'src/index.ts',
            staged: false
        })
    })
})

// tiann/hapi#2950: a runner refusing to recreate a resumed session's missing
// workspace surfaces as requestToApproveDirectoryCreation. The message this
// gateway builds from it must tell a resuming caller their workspace is
// gone, not reuse the generic new-spawn "requires approval" copy.
describe('RpcGateway requestToApproveDirectoryCreation messaging (tiann/hapi#2950)', () => {
    function createGatewayWithSpawnResponse(response: unknown) {
        const calls: Array<{ method: string; params: string }> = []
        const socket = {
            timeout() {
                return {
                    async emitWithAck(_event: string, payload: { method: string; params: string }) {
                        calls.push(payload)
                        return JSON.stringify(response)
                    }
                }
            }
        }
        const io = {
            of() {
                return { sockets: { get: () => socket } }
            }
        } as unknown as Server
        const rpcRegistry = {
            getSocketIdForMethod() {
                return 'socket-1'
            }
        } as unknown as RpcRegistry
        return { gateway: new RpcGateway(io, rpcRegistry), calls }
    }

    it('names the workspace as gone when the runner flags isResume', async () => {
        const { gateway } = createGatewayWithSpawnResponse({
            type: 'requestToApproveDirectoryCreation',
            directory: '/tmp/deleted-worktree',
            isResume: true
        })
        const result = await gateway.spawnSession('machine-1', '/tmp/deleted-worktree', 'claude')
        expect(result.type).toBe('error')
        expect(result.type === 'error' && result.message).toMatch(/no longer exists/i)
        expect(result.type === 'error' && result.message).toContain('/tmp/deleted-worktree')
        // Must not promise an "approve" action - this collapses to a plain
        // string with no follow-up approval flow wired up for a resume.
        expect(result.type === 'error' && result.message).not.toMatch(/approve/i)
        // Must tell the user to RESTORE the original workspace, not just
        // "recreate the directory" - an empty mkdir would satisfy the
        // runner's existence check and launch the agent with none of its
        // original files, reproducing tiann/hapi#2950 via bad instructions.
        expect(result.type === 'error' && result.message).toMatch(/restore the original workspace/i)
        expect(result.type === 'error' && result.message).toMatch(/empty directory.*will satisfy this check/i)
        expect(result.type === 'error' && result.childStarted).toBe(false)
        // The next action (resume vs retry a fork vs archive) is caller-
        // specific, not baked in here - each caller appends its own,
        // gated on this flag.
        expect(result.type === 'error' && result.message).not.toMatch(/resume again|retry/i)
        expect(result.type === 'error' && result.workspaceMissing).toBe(true)
    })

    it('keeps the generic new-spawn message when isResume is absent', async () => {
        const { gateway } = createGatewayWithSpawnResponse({
            type: 'requestToApproveDirectoryCreation',
            directory: '/tmp/new-project'
        })
        const result = await gateway.spawnSession('machine-1', '/tmp/new-project', 'claude')
        expect(result.type).toBe('error')
        expect(result.type === 'error' && result.message).toBe('Directory creation requires approval: /tmp/new-project')
        expect(result.type === 'error' && result.workspaceMissing).toBeUndefined()
    })
})

// tiann/hapi#916: rpcCall throws a typed `RpcTargetMissingError` when the
// target CLI is unreachable, so syncEngine.archiveSession can narrow on it
// and treat the kill as a benign no-op.
describe('RpcGateway no-target diagnostics (tiann/hapi#916)', () => {
    it('targets an older process alias while the generic session method belongs to a newer wrapper', async () => {
        const registry = new RpcRegistry()
        const calls: string[] = []
        const fixture = (id: string, pid: number) => ({ id, timeout: () => ({ emitWithAck: async (_event: string, request: { params: string }) => {
            calls.push(id)
            const params = JSON.parse(request.params)
            return JSON.stringify({ success: true, pid, machineId: params.expectedMachineId,
                processStartMarker: params.expectedProcessStartMarker, preparationLease: params.preparationLease })
        } }) })
        const old = fixture('old', 42)
        const newer = fixture('new', 43)
        registry.register(old as unknown as Socket, rpcKey('session', 'session-1', `session-1:${RPC_METHODS.KillSession}`), () => true)
        registry.register(newer as unknown as Socket, rpcKey('session', 'session-1', `session-1:${RPC_METHODS.KillSession}`), () => true)
        registry.register(old as unknown as Socket, rpcKey('session', 'session-1', `session-1:${getSessionStopPreparationMethod('machine-1', 42)}`), () => true)
        registry.register(newer as unknown as Socket, rpcKey('session', 'session-1', `session-1:${getSessionStopPreparationMethod('machine-1', 43)}`), () => true)
        const sockets = new Map([['old', old], ['new', newer]])
        const gateway = new RpcGateway({ of: () => ({ sockets }) } as unknown as Server, registry)
        const options = { prepareOnly: true, expectedMachineId: 'machine-1', expectedPid: 42, expectedProcessStartMarker: 'old-generation' }
        expect((await gateway.killSession('session-1', options)).pid).toBe(42)
        registry.unregisterAll(newer as unknown as Socket)
        sockets.delete('new')
        expect((await gateway.killSession('session-1', options)).pid).toBe(42)
        expect(calls).toEqual(['old', 'old'])
    })

    it('does not fall back to the newer generic wrapper when an older process alias is unavailable', async () => {
        const registry = new RpcRegistry()
        const newer = { id: 'new' } as Socket
        registry.register(newer, rpcKey('session', 'session-1', `session-1:${RPC_METHODS.KillSession}`), () => true)
        const gateway = new RpcGateway({ of: () => { throw new Error('must not call generic socket') } } as unknown as Server, registry)
        await expect(gateway.killSession('session-1', { prepareOnly: true, expectedMachineId: 'machine-1',
            expectedPid: 42, expectedProcessStartMarker: 'old-generation' })).rejects.toBeInstanceOf(RpcTargetMissingError)
    })

    it('rejects a KillSession error envelope instead of allowing runner force termination', async () => {
        const io = { of: () => ({ sockets: { get: () => ({ timeout: () => ({
            emitWithAck: async () => JSON.stringify({ error: 'publication drain failed' })
        }) }) } }) } as unknown as Server
        const registry = { getSocketIdForMethod: () => 'socket-1' } as unknown as RpcRegistry
        await expect(new RpcGateway(io, registry).killSession('session-1')).rejects.toThrow('publication drain failed')
    })

    it('throws RpcTargetMissingError(handler-not-registered) when no socket is registered for the method', async () => {
        const io = {
            of() {
                return {
                    sockets: {
                        get() { return undefined }
                    }
                }
            }
        } as unknown as Server
        const rpcRegistry = {
            getSocketIdForMethod() { return undefined }
        } as unknown as RpcRegistry
        const gateway = new RpcGateway(io, rpcRegistry)

        const error = await gateway.killSession('session-1').catch((e: unknown) => e)
        expect(error).toBeInstanceOf(RpcTargetMissingError)
        expect((error as RpcTargetMissingError).code).toBe('handler-not-registered')
    })

    it('throws RpcTargetMissingError(socket-disconnected) when the socket id is registered but no socket exists', async () => {
        const io = {
            of() {
                return {
                    sockets: {
                        get() { return undefined }
                    }
                }
            }
        } as unknown as Server
        const rpcRegistry = {
            getSocketIdForMethod() { return 'socket-1' }
        } as unknown as RpcRegistry
        const gateway = new RpcGateway(io, rpcRegistry)

        const error = await gateway.killSession('session-1').catch((e: unknown) => e)
        expect(error).toBeInstanceOf(RpcTargetMissingError)
        expect((error as RpcTargetMissingError).code).toBe('socket-disconnected')
    })
})

describe('RpcGateway cancellation', () => {
    function createCancellableGateway() {
        const emitted: Array<{ event: string; data: unknown }> = []
        let resolveAck!: (value: string) => void
        const socket = {
            emit(event: string, data: unknown) {
                emitted.push({ event, data })
            },
            timeout() {
                return {
                    emitWithAck: () => new Promise<string>((resolve) => {
                        resolveAck = resolve
                    })
                }
            }
        }
        const io = {
            of() {
                return { sockets: { get: () => socket } }
            }
        } as unknown as Server
        const rpcRegistry = {
            getSocketIdForMethod() { return 'socket-1' }
        } as unknown as RpcRegistry
        return {
            gateway: new RpcGateway(io, rpcRegistry),
            emitted,
            resolveAck: (value: string) => resolveAck(value)
        }
    }

    it('sends a cancel event and rejects the aborted session RPC', async () => {
        const { gateway, emitted, resolveAck } = createCancellableGateway()
        const controller = new AbortController()

        const pending = gateway.runRipgrep(
            'session-1',
            ['--files'],
            '/workspace',
            { query: 'src', limit: 200 },
            controller.signal,
        )
        controller.abort()

        await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
        expect(emitted).toHaveLength(1)
        expect(emitted[0]).toMatchObject({
            event: 'rpc-cancel',
            data: { requestId: expect.any(String) },
        })

        // Let the underlying ack promise settle too; the caller has already
        // observed the abort, but the socket operation remains in flight until
        // the CLI finishes handling the cancellation.
        resolveAck(JSON.stringify({ success: true }))
    })

    it('cancels an aborted workspace RPC used by inactive-session fallback', async () => {
        const { gateway, emitted, resolveAck } = createCancellableGateway()
        const controller = new AbortController()

        const pending = gateway.runWorkspaceRipgrep(
            'machine-1',
            {
                args: ['--files'],
                cwd: '/workspace',
                fileSearch: { query: 'src', limit: 200 }
            },
            controller.signal,
        )
        controller.abort()

        await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
        expect(emitted).toHaveLength(1)
        expect(emitted[0]).toMatchObject({
            event: 'rpc-cancel',
            data: { requestId: expect.any(String) },
        })

        resolveAck(JSON.stringify({ success: true }))
    })
})

// tiann/hapi#1735: a stale/canceled permission request answer must surface as
// a real error, not resolve as if it had been accepted.
describe('RpcGateway permission RPC error surfacing (tiann/hapi#1735)', () => {
    function createGatewayWithResponse(errorMessage: string) {
        const socket = {
            timeout() {
                return {
                    async emitWithAck() {
                        return JSON.stringify({ error: errorMessage })
                    }
                }
            }
        }
        const io = {
            of() {
                return { sockets: { get() { return socket } } }
            }
        } as unknown as Server
        const rpcRegistry = {
            getSocketIdForMethod() { return 'socket-1' }
        } as unknown as RpcRegistry
        return new RpcGateway(io, rpcRegistry)
    }

    it('throws PermissionRequestNotFoundError when the CLI reports no pending request for approve', async () => {
        const gateway = createGatewayWithResponse(PERMISSION_REQUEST_NOT_FOUND_MESSAGE)
        const error = await gateway.approvePermission('session-1', 'request-1').catch((e: unknown) => e)
        expect(error).toBeInstanceOf(PermissionRequestNotFoundError)
    })

    it('throws PermissionRequestNotFoundError when the CLI reports no pending request for deny', async () => {
        const gateway = createGatewayWithResponse(PERMISSION_REQUEST_NOT_FOUND_MESSAGE)
        const error = await gateway.denyPermission('session-1', 'request-1').catch((e: unknown) => e)
        expect(error).toBeInstanceOf(PermissionRequestNotFoundError)
    })

    it('propagates rejected replies without reporting a stale request', async () => {
        const message = 'Select an option offered by Cursor, or skip the question'
        const gateway = createGatewayWithResponse(message)
        await expect(gateway.approvePermission('session-1', 'request-1')).rejects.toThrow(message)
        await expect(gateway.denyPermission('session-1', 'request-1')).rejects.toThrow(message)
    })

    it('resolves normally when the CLI accepts the answer', async () => {
        const { gateway } = createGateway()
        await expect(gateway.approvePermission('session-1', 'request-1')).resolves.toBeUndefined()
    })
})

describe('RpcGateway preview boundary error surfacing', () => {
    it('surfaces a resolved CLI error envelope as a rejected preview', async () => {
        // RpcHandlerManager serializes a thrown handler error as a RESOLVED
        // {error} envelope; the preview must not mistake it for a cut.
        const socket = {
            timeout() {
                return {
                    async emitWithAck() {
                        return JSON.stringify({ error: 'Native history is ambiguous' })
                    }
                }
            }
        }
        const io = {
            of() {
                return { sockets: { get() { return socket } } }
            }
        } as unknown as Server
        const rpcRegistry = {
            getSocketIdForMethod() { return 'socket-1' }
        } as unknown as RpcRegistry
        const gateway = new RpcGateway(io, rpcRegistry)

        await expect(gateway.previewForkBoundary('session-1', { mode: 'current' }))
            .rejects.toThrow('Native history is ambiguous')
    })

    it('answers the boundary when the CLI reports success', async () => {
        const { gateway } = createGateway()
        await expect(gateway.previewForkBoundary('session-1', { mode: 'current' }))
            .resolves.toEqual({ nativeTurnId: 'turn-2', cutBeforeLocalId: 'u2' })
    })
})
