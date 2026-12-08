import { describe, expect, it } from 'bun:test'
import type { Server, Socket } from 'socket.io'
import { getSessionStopPreparationMethod, PERMISSION_REQUEST_NOT_FOUND_MESSAGE, RPC_METHODS } from '@hapi/protocol/rpcMethods'
import { RpcRegistry } from '../socket/rpcRegistry'
import {
    PermissionRequestNotFoundError,
    RpcCancelledError,
    RpcGateway,
    RpcTargetMissingError,
    RpcTimeoutError
} from './rpcGateway'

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
        registry.register(old as unknown as Socket, `session-1:${RPC_METHODS.KillSession}`)
        registry.register(newer as unknown as Socket, `session-1:${RPC_METHODS.KillSession}`)
        registry.register(old as unknown as Socket, `session-1:${getSessionStopPreparationMethod('machine-1', 42)}`)
        registry.register(newer as unknown as Socket, `session-1:${getSessionStopPreparationMethod('machine-1', 43)}`)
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
        registry.register(newer, `session-1:${RPC_METHODS.KillSession}`)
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

describe('RpcGateway lightweight ping watchdog, cancellation propagation & timeout tiers', () => {
    it('tiers timeouts across control ops (10s), large transfers (60s), and model list discovery (60s)', async () => {
        const { gateway, timeouts } = createGateway()
        await gateway.approvePermission('session-1', 'req-1')
        await gateway.denyPermission('session-1', 'req-2')
        await gateway.abortSession('session-1')
        await gateway.switchSession('session-1', 'remote')
        await gateway.readGeneratedImage('session-1', 'img-1')
        await gateway.uploadFile('session-1', 'a.png', 'base64', 'image/png')
        await gateway.listOpencodeModelsForSession('session-1')
        await gateway.listGrokModelsForSession('session-1')

        expect(timeouts).toEqual([10_000, 10_000, 10_000, 10_000, 60_000, 60_000, 60_000, 60_000])
    })

    it('probes session and machine sockets with lightweight :ping first and disconnects wedged session sockets', async () => {
        const probedMethods: string[] = []
        let disconnected = 0
        const socket = {
            id: 'session-socket',
            connected: true,
            disconnect(close?: boolean) {
                if (close) disconnected += 1
            },
            timeout(timeoutMs: number) {
                return {
                    async emitWithAck(_event: string, payload: { method: string; params: string }) {
                        probedMethods.push(payload.method)
                        if (payload.method.endsWith(':ping')) {
                            await new Promise((resolve) => setTimeout(resolve, timeoutMs + 20))
                            throw new Error('operation has timed out')
                        }
                        throw new Error('operation has timed out')
                    }
                }
            }
        }
        const registry = new RpcRegistry()
        registry.register(socket as unknown as Socket, `session-1:${RPC_METHODS.Ping}`)
        registry.register(socket as unknown as Socket, `session-1:${RPC_METHODS.ReadGeneratedImage}`)
        const io = { of: () => ({ sockets: new Map([['session-socket', socket]]) }) } as unknown as Server
        const gateway = new RpcGateway(io, registry, { probeTimeoutMs: 30, probeCooldownMs: 0 })

        await expect(gateway.readGeneratedImage('session-1', 'img-1')).rejects.toBeInstanceOf(RpcTimeoutError)
        await new Promise((resolve) => setTimeout(resolve, 80))

        expect(probedMethods).toEqual(['session-1:readGeneratedImage', 'session-1:ping'])
        expect(disconnected).toBe(1)
    })

    it('prefers :ping over :agent-availability on machine sockets and falls back to :agent-availability for legacy runners', async () => {
        const makeWatchdogTest = (registerPing: boolean) => {
            const probed: string[] = []
            const socket = {
                id: 'runner-socket',
                connected: true,
                disconnect() {},
                timeout() {
                    return {
                        async emitWithAck(_event: string, payload: { method: string }) {
                            probed.push(payload.method)
                            if (payload.method.endsWith(':ping') || payload.method.endsWith(':agent-availability')) {
                                return JSON.stringify({ ok: true })
                            }
                            throw new Error('operation has timed out')
                        }
                    }
                }
            }
            const registry = new RpcRegistry()
            if (registerPing) registry.register(socket as unknown as Socket, `machine-1:${RPC_METHODS.Ping}`)
            registry.register(socket as unknown as Socket, `machine-1:${RPC_METHODS.AgentAvailability}`)
            registry.register(socket as unknown as Socket, `machine-1:${RPC_METHODS.ListMachineDirectory}`)
            const io = { of: () => ({ sockets: new Map([['runner-socket', socket]]) }) } as unknown as Server
            return { gateway: new RpcGateway(io, registry, { probeTimeoutMs: 50, probeCooldownMs: 0 }), probed }
        }

        const modern = makeWatchdogTest(true)
        await expect(modern.gateway.listMachineDirectory('machine-1', '/tmp')).rejects.toBeInstanceOf(RpcTimeoutError)
        await new Promise((resolve) => setTimeout(resolve, 20))
        expect(modern.probed).toEqual(['machine-1:list-directory', 'machine-1:ping'])

        const legacy = makeWatchdogTest(false)
        await expect(legacy.gateway.listMachineDirectory('machine-1', '/tmp')).rejects.toBeInstanceOf(RpcTimeoutError)
        await new Promise((resolve) => setTimeout(resolve, 20))
        expect(legacy.probed).toEqual(['machine-1:list-directory', 'machine-1:agent-availability'])
    })

    it('respects probe cooldown and enabled=false option', async () => {
        const probed: string[] = []
        let disconnects = 0
        const socket = {
            id: 'runner-socket',
            connected: true,
            disconnect(close?: boolean) {
                if (close) disconnects += 1
            },
            timeout(timeoutMs: number) {
                return {
                    async emitWithAck(_event: string, payload: { method: string }) {
                        probed.push(payload.method)
                        if (payload.method.endsWith(':ping')) {
                            await new Promise((resolve) => setTimeout(resolve, timeoutMs + 15))
                        }
                        throw new Error('operation has timed out')
                    }
                }
            }
        }
        const registry = new RpcRegistry()
        registry.register(socket as unknown as Socket, `machine-1:${RPC_METHODS.Ping}`)
        registry.register(socket as unknown as Socket, `machine-1:${RPC_METHODS.ListMachineDirectory}`)
        const io = { of: () => ({ sockets: new Map([['runner-socket', socket]]) }) } as unknown as Server

        const cooled = new RpcGateway(io, registry, { probeTimeoutMs: 20, probeCooldownMs: 60_000 })
        await expect(cooled.listMachineDirectory('machine-1', '/a')).rejects.toBeInstanceOf(RpcTimeoutError)
        await new Promise((resolve) => setTimeout(resolve, 60))
        await expect(cooled.listMachineDirectory('machine-1', '/b')).rejects.toBeInstanceOf(RpcTimeoutError)
        await new Promise((resolve) => setTimeout(resolve, 60))
        expect(probed.filter((m) => m.endsWith(':ping'))).toHaveLength(1)
        expect(disconnects).toBe(1)

        probed.length = 0
        disconnects = 0
        const disabled = new RpcGateway(io, registry, { probeTimeoutMs: 20, enabled: false })
        await expect(disabled.listMachineDirectory('machine-1', '/c')).rejects.toBeInstanceOf(RpcTimeoutError)
        await new Promise((resolve) => setTimeout(resolve, 40))
        expect(probed.filter((m) => m.endsWith(':ping'))).toHaveLength(0)
        expect(disconnects).toBe(0)
    })

    it('propagates AbortSignal cancellation by rejecting early and emitting rpc-cancel with callId', async () => {
        const emitted: Array<{ event: string; payload: unknown }> = []
        let capturedCallId: string | undefined
        const socket = {
            id: 'session-socket',
            emit(event: string, payload: unknown) {
                emitted.push({ event, payload })
            },
            timeout() {
                return {
                    emitWithAck(_event: string, payload: { method: string; params: string; callId?: string }) {
                        capturedCallId = payload.callId
                        return new Promise(() => {})
                    }
                }
            }
        }
        const registry = new RpcRegistry()
        registry.register(socket as unknown as Socket, `session-1:${RPC_METHODS.ReadGeneratedImage}`)
        const io = { of: () => ({ sockets: new Map([['session-socket', socket]]) }) } as unknown as Server
        const gateway = new RpcGateway(io, registry)

        const ac = new AbortController()
        const pending = gateway.readGeneratedImage('session-1', 'img-1', { signal: ac.signal })
        ac.abort()
        await expect(pending).rejects.toBeInstanceOf(RpcCancelledError)
        expect(typeof capturedCallId).toBe('string')
        expect(emitted).toEqual([{ event: 'rpc-cancel', payload: { callId: capturedCallId } }])

        // Pre-aborted signal fails immediately without touching the socket.
        const preAborted = new AbortController()
        preAborted.abort()
        emitted.length = 0
        await expect(gateway.readGeneratedImage('session-1', 'img-2', { signal: preAborted.signal })).rejects.toBeInstanceOf(RpcCancelledError)
        expect(emitted).toEqual([])
    })
})
