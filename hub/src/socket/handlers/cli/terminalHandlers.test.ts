import { describe, expect, it } from 'bun:test'
import type { StoredSession } from '../../../store'
import type { CliSocketWithData } from '../../socketTypes'
import { TerminalRegistry } from '../../terminalRegistry'
import { cleanupTerminalHandlers, registerTerminalHandlers } from './terminalHandlers'
import { clearUserTerminalBuffer, getUserTerminalBuffer } from '../../userTerminalBuffer'
import { appendAgentTerminalOutput, clearAgentTerminalBuffer, getAgentTerminalReplay } from '../../agentTerminalBuffer'

type EmittedEvent = {
    event: string
    data: unknown
}

class FakeSocket {
    readonly id: string
    readonly data: Record<string, unknown> = {}
    readonly rooms = new Set<string>()
    readonly emitted: EmittedEvent[] = []
    private readonly handlers = new Map<string, (...args: unknown[]) => void>()

    constructor(id: string) {
        this.id = id
    }

    on(event: string, handler: (...args: unknown[]) => void): this {
        this.handlers.set(event, handler)
        return this
    }

    emit(event: string, data: unknown): boolean {
        this.emitted.push({ event, data })
        return true
    }

    trigger(event: string, data?: unknown): void {
        const handler = this.handlers.get(event)
        if (!handler) {
            return
        }
        if (typeof data === 'undefined') {
            handler()
            return
        }
        handler(data)
    }
}

type RoomEmit = {
    room: string
    event: string
    data: unknown
}

class FakeNamespace {
    readonly sockets = new Map<string, FakeSocket>()
    readonly roomEmits: RoomEmit[] = []

    to(room: string): { emit: (event: string, data: unknown) => FakeNamespace } {
        const self = this
        return {
            emit(event: string, data: unknown) {
                self.roomEmits.push({ room, event, data })
                return self
            }
        }
    }
}

function lastEmit(socket: FakeSocket, event: string): EmittedEvent | undefined {
    return [...socket.emitted].reverse().find((entry) => entry.event === event)
}

function lastRoomEmit(namespace: FakeNamespace, event: string): RoomEmit | undefined {
    return [...namespace.roomEmits].reverse().find((entry) => entry.event === event)
}

function firstRoomEmit(namespace: FakeNamespace, event: string): RoomEmit | undefined {
    return namespace.roomEmits.find((entry) => entry.event === event)
}

describe('cli terminal handlers', () => {
    it('forwards agent-terminal:output to the agent-terminal room on terminal namespace', () => {
        const cliSocket = new FakeSocket('cli-socket')
        const terminalNamespace = new FakeNamespace()
        const terminalRegistry = new TerminalRegistry({ idleTimeoutMs: 0 })
        cliSocket.rooms.add('session:session-1')

        registerTerminalHandlers(cliSocket as unknown as CliSocketWithData, {
            terminalRegistry,
            terminalNamespace: terminalNamespace as never,
            resolveSessionAccess: () => ({ ok: true, value: {} as StoredSession }),
            emitAccessError: () => {
                throw new Error('Unexpected access error')
            }
        })

        cliSocket.trigger('agent-terminal:output', {
            sessionId: 'session-1',
            terminalId: 'agent',
            data: '\x1b[32mhello\x1b[0m'
        })

        const emit = lastRoomEmit(terminalNamespace, 'agent-terminal:output')
        expect(emit).toBeDefined()
        expect(emit?.room).toBe('agent-session:session-1')
        expect(emit?.data).toEqual({
            sessionId: 'session-1',
            terminalId: 'agent',
            data: '\x1b[32mhello\x1b[0m'
        })
    })

    it('rejects agent-terminal:output when session access is denied', () => {
        const cliSocket = new FakeSocket('cli-socket')
        const terminalNamespace = new FakeNamespace()
        const terminalRegistry = new TerminalRegistry({ idleTimeoutMs: 0 })
        const accessErrors: { scope: string; id: string; reason: string }[] = []
        cliSocket.rooms.add('session:session-1')

        registerTerminalHandlers(cliSocket as unknown as CliSocketWithData, {
            terminalRegistry,
            terminalNamespace: terminalNamespace as never,
            resolveSessionAccess: () => ({ ok: false, reason: 'access-denied' }),
            emitAccessError: (scope, id, reason) => {
                accessErrors.push({ scope, id, reason })
            }
        })

        cliSocket.trigger('agent-terminal:output', {
            sessionId: 'session-1',
            terminalId: 'agent',
            data: 'should not pass'
        })

        expect(terminalNamespace.roomEmits).toHaveLength(0)
        expect(accessErrors).toEqual([
            { scope: 'session', id: 'session-1', reason: 'access-denied' }
        ])
    })

    it('does not refresh a replacement terminal from a stale CLI ready event', () => {
        const staleCli = new FakeSocket('stale-cli')
        const ownerCli = new FakeSocket('owner-cli')
        const terminalSocket = new FakeSocket('terminal-socket')
        const terminalNamespace = new FakeNamespace()
        terminalNamespace.sockets.set(terminalSocket.id, terminalSocket)
        const terminalRegistry = new TerminalRegistry({ idleTimeoutMs: 60_000 })
        terminalRegistry.register('terminal-1', 'session-1', terminalSocket.id, ownerCli.id)
        const before = terminalRegistry.get('terminal-1')?.idleTimer
        registerTerminalHandlers(staleCli as unknown as CliSocketWithData, {
            terminalRegistry, terminalNamespace: terminalNamespace as never,
            resolveSessionAccess: () => ({ ok: true, value: {} as StoredSession }),
            emitAccessError: () => { throw new Error('Unexpected access error') }
        })
        staleCli.trigger('terminal:ready', { sessionId: 'session-1', terminalId: 'terminal-1' })
        expect(terminalRegistry.get('terminal-1')?.idleTimer).toBe(before)
        terminalRegistry.remove('terminal-1')
    })

    it('rejects foreign agent-terminal output and reset without mutating replay', () => {
        const foreignCli = new FakeSocket('foreign-cli')
        foreignCli.rooms.add('session:session-a')
        const terminalNamespace = new FakeNamespace()
        const terminalRegistry = new TerminalRegistry({ idleTimeoutMs: 0 })
        clearAgentTerminalBuffer('session-b')
        appendAgentTerminalOutput('session-b', 'owned-screen')
        registerTerminalHandlers(foreignCli as unknown as CliSocketWithData, {
            terminalRegistry, terminalNamespace: terminalNamespace as never,
            resolveSessionAccess: () => ({ ok: true, value: {} as StoredSession }),
            emitAccessError: () => { throw new Error('Unexpected access error') }
        })
        foreignCli.trigger('agent-terminal:output', { sessionId: 'session-b', terminalId: 'agent', data: 'foreign' })
        foreignCli.trigger('agent-terminal:reset', { sessionId: 'session-b' })
        expect(getAgentTerminalReplay('session-b')).toBe('owned-screen')
        expect(terminalNamespace.roomEmits).toHaveLength(0)
        clearAgentTerminalBuffer('session-b')
    })

    it('buffers PTY output while the web socket is detached', () => {
        const cliSocket = new FakeSocket('cli-socket')
        const terminalNamespace = new FakeNamespace()
        const terminalRegistry = new TerminalRegistry({ idleTimeoutMs: 0 })
        clearUserTerminalBuffer('session-1', 'terminal-1')
        terminalRegistry.register('terminal-1', 'session-1', 'disconnected-socket', cliSocket.id)
        terminalRegistry.detachBySocket('disconnected-socket')

        registerTerminalHandlers(cliSocket as unknown as CliSocketWithData, {
            terminalRegistry,
            terminalNamespace: terminalNamespace as never,
            resolveSessionAccess: () => ({ ok: true, value: {} as StoredSession }),
            emitAccessError: () => { throw new Error('Unexpected access error') }
        })

        cliSocket.trigger('terminal:output', {
            sessionId: 'session-1',
            terminalId: 'terminal-1',
            data: 'output during reconnect'
        })

        expect(getUserTerminalBuffer('session-1', 'terminal-1')).toBe('output during reconnect')
        terminalRegistry.remove('terminal-1')
        clearUserTerminalBuffer('session-1', 'terminal-1')
    })

    it('does not buffer output for unknown or removed terminals', () => {
        const cliSocket = new FakeSocket('cli-socket')
        const terminalSocket = new FakeSocket('terminal-socket')
        const terminalNamespace = new FakeNamespace()
        const terminalRegistry = new TerminalRegistry({ idleTimeoutMs: 0 })
        terminalNamespace.sockets.set(terminalSocket.id, terminalSocket)
        clearUserTerminalBuffer('session-1', 'terminal-1')
        registerTerminalHandlers(cliSocket as unknown as CliSocketWithData, {
            terminalRegistry,
            terminalNamespace: terminalNamespace as never,
            resolveSessionAccess: () => ({ ok: true, value: {} as StoredSession }),
            emitAccessError: () => { throw new Error('Unexpected access error') }
        })
        cliSocket.trigger('terminal:output', { sessionId: 'session-1', terminalId: 'terminal-1', data: 'unknown' })
        terminalRegistry.register('terminal-1', 'session-1', terminalSocket.id, cliSocket.id)
        expect(getUserTerminalBuffer('session-1', 'terminal-1')).toBe('')
        terminalRegistry.remove('terminal-1')
        cliSocket.trigger('terminal:output', { sessionId: 'session-1', terminalId: 'terminal-1', data: 'late' })
        terminalRegistry.register('terminal-1', 'session-1', terminalSocket.id, cliSocket.id)
        expect(getUserTerminalBuffer('session-1', 'terminal-1')).toBe('')
    })

    it('removes stale registry entries after terminal errors', () => {
        const cliSocket = new FakeSocket('cli-socket')
        const terminalSocket = new FakeSocket('terminal-socket')
        const terminalNamespace = new FakeNamespace()
        const terminalRegistry = new TerminalRegistry({ idleTimeoutMs: 0 })

        terminalNamespace.sockets.set(terminalSocket.id, terminalSocket)
        terminalRegistry.register('terminal-1', 'session-1', terminalSocket.id, cliSocket.id)

        registerTerminalHandlers(cliSocket as unknown as CliSocketWithData, {
            terminalRegistry,
            terminalNamespace: terminalNamespace as never,
            resolveSessionAccess: () => ({ ok: true, value: {} as StoredSession }),
            emitAccessError: () => {
                throw new Error('Unexpected access error')
            }
        })

        cliSocket.trigger('terminal:error', {
            sessionId: 'session-1',
            terminalId: 'terminal-1',
            message: 'Remote terminal is not supported on Windows yet.'
        })

        expect(terminalRegistry.get('terminal-1')).toBeNull()
        expect(lastEmit(terminalSocket, 'terminal:error')?.data).toEqual({
            sessionId: 'session-1',
            terminalId: 'terminal-1',
            message: 'Remote terminal is not supported on Windows yet.'
        })
    })

    it('detaches on CLI disconnect and reattaches surviving terminals via terminal:reattach', () => {
        const cliOld = new FakeSocket('cli-old')
        const cliNew = new FakeSocket('cli-new')
        cliNew.rooms.add('session:session-1')
        const terminalSocket = new FakeSocket('terminal-socket')
        const terminalNamespace = new FakeNamespace()
        terminalNamespace.sockets.set(terminalSocket.id, terminalSocket)
        const terminalRegistry = new TerminalRegistry({ idleTimeoutMs: 0, cliGraceTimeoutMs: 60_000 })

        terminalRegistry.register('term-alive', 'session-1', terminalSocket.id, cliOld.id)
        terminalRegistry.register('term-dead', 'session-1', terminalSocket.id, cliOld.id)

        cleanupTerminalHandlers(cliOld as unknown as CliSocketWithData, {
            terminalRegistry,
            terminalNamespace: terminalNamespace as never
        })

        // Transient disconnect must NOT immediately error out the web terminal.
        expect(terminalSocket.emitted).toEqual([])
        expect(terminalRegistry.get('term-alive')?.cliDetached).toBe(true)

        registerTerminalHandlers(cliNew as unknown as CliSocketWithData, {
            terminalRegistry,
            terminalNamespace: terminalNamespace as never,
            resolveSessionAccess: () => ({ ok: true, value: {} as StoredSession }),
            emitAccessError: () => { throw new Error('Unexpected access error') }
        })

        cliNew.trigger('terminal:reattach', {
            sessionId: 'session-1',
            terminalIds: ['term-alive']
        })

        expect(terminalRegistry.get('term-alive')?.cliSocketId).toBe(cliNew.id)
        expect(terminalRegistry.get('term-alive')?.cliDetached).toBe(false)
        expect(terminalRegistry.get('term-dead')).toBeNull()
        expect(terminalSocket.emitted).toContainEqual({
            event: 'terminal:ready',
            data: { sessionId: 'session-1', terminalId: 'term-alive' }
        })
        expect(terminalSocket.emitted).toContainEqual({
            event: 'terminal:error',
            data: { terminalId: 'term-dead', message: 'CLI disconnected.' }
        })
        terminalRegistry.remove('term-alive')
    })

    it('unicasts agent-terminal:output replay when targetSocketId is present instead of room broadcast', () => {
        const cliSocket = new FakeSocket('cli-socket')
        cliSocket.rooms.add('session:session-unicast')
        const viewerNew = new FakeSocket('viewer-new')
        const viewerExisting = new FakeSocket('viewer-existing')
        const terminalNamespace = new FakeNamespace()
        terminalNamespace.sockets.set(viewerNew.id, viewerNew)
        terminalNamespace.sockets.set(viewerExisting.id, viewerExisting)
        const terminalRegistry = new TerminalRegistry({ idleTimeoutMs: 0 })
        clearAgentTerminalBuffer('session-unicast')

        registerTerminalHandlers(cliSocket as unknown as CliSocketWithData, {
            terminalRegistry,
            terminalNamespace: terminalNamespace as never,
            resolveSessionAccess: () => ({ ok: true, value: {} as StoredSession }),
            emitAccessError: () => { throw new Error('Unexpected access error') }
        })

        cliSocket.trigger('agent-terminal:output', {
            sessionId: 'session-unicast',
            terminalId: 'agent',
            data: '256KiB-replay',
            targetSocketId: viewerNew.id
        })

        expect(terminalNamespace.roomEmits).toEqual([])
        expect(viewerExisting.emitted).toEqual([])
        expect(viewerNew.emitted).toEqual([{
            event: 'agent-terminal:output',
            data: { sessionId: 'session-unicast', terminalId: 'agent', data: '256KiB-replay' }
        }])
        clearAgentTerminalBuffer('session-unicast')
    })
})
