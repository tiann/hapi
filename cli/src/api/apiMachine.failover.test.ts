import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const ioMock = vi.hoisted(() => vi.fn())
const listOpencodeModelsForCwdMock = vi.hoisted(() => vi.fn())
const listOpencodeModelVariantsMock = vi.hoisted(() => vi.fn())
const listGrokModelsForCwdMock = vi.hoisted(() => vi.fn())
const listCopilotModelsForCwdMock = vi.hoisted(() => vi.fn())
const listKimiModelsForCwdMock = vi.hoisted(() => vi.fn())
const inspectCursorChatStoreMock = vi.hoisted(() => vi.fn())

vi.mock('socket.io-client', () => ({
    io: ioMock
}))

vi.mock('../modules/common/opencodeModels', () => ({
    listOpencodeModelsForCwd: listOpencodeModelsForCwdMock
}))

vi.mock('../modules/common/opencodeModelVariants', () => ({
    listOpencodeModelVariants: listOpencodeModelVariantsMock
}))

vi.mock('../modules/common/grokModels', () => ({
    listGrokModelsForCwd: listGrokModelsForCwdMock
}))

vi.mock('../modules/common/copilotModels', () => ({
    listCopilotModelsForCwd: listCopilotModelsForCwdMock
}))

vi.mock('../modules/common/kimiModels', () => ({
    listKimiModelsForCwd: listKimiModelsForCwdMock
}))

vi.mock('@/cursor/cursorChatStoreStatus', () => ({
    inspectCursorChatStore: inspectCursorChatStoreMock
}))

import {
    ApiMachineClient,
    DEFAULT_FAILOVER_AFTER,
    PRIMARY_ENTRY_PROBE_INTERVAL_MS,
    buildHubEntryRotation,
    resolveFailoverThreshold
} from './apiMachine'
import { DEFAULT_SOCKET_CONNECT_TIMEOUT_MS, normalizeHubEntryUrl } from './hubEntryManager'
import { configuration } from '@/configuration'
import { logger } from '@/ui/logger'
import type { Machine } from './types'

function makeMachine(id: string): Machine {
    return {
        id,
        namespace: 'default',
        seq: 1,
        createdAt: 0,
        updatedAt: 0,
        active: true,
        activeAt: 0,
        metadata: null,
        metadataVersion: 0,
        runnerState: null,
        runnerStateVersion: 0
    }
}

describe('buildHubEntryRotation', () => {
    it('returns only the normalized primary entry when the fallback env is unset', () => {
        expect(buildHubEntryRotation('https://primary.example', undefined))
            .toEqual(['https://primary.example'])
    })

    it('returns only the primary entry when every fallback entry is blank', () => {
        expect(buildHubEntryRotation('https://primary.example', ' , ,, '))
            .toEqual(['https://primary.example'])
    })

    it('appends trimmed fallback entries after the primary', () => {
        expect(buildHubEntryRotation('https://primary.example', ' https://a.example ,https://b.example '))
            .toEqual(['https://primary.example', 'https://a.example', 'https://b.example'])
    })

    it('strictly strips trailing slashes from both primary and fallback entries', () => {
        expect(buildHubEntryRotation('https://primary.example/', 'https://a.example/,,https://b.example///'))
            .toEqual(['https://primary.example', 'https://a.example', 'https://b.example'])
    })

    it('drops duplicates against the primary (even with differing trailing slashes) and within the fallback list', () => {
        expect(buildHubEntryRotation('https://primary.example/', 'https://primary.example,https://a.example,https://a.example/'))
            .toEqual(['https://primary.example', 'https://a.example'])
    })
})

describe('resolveFailoverThreshold', () => {
    it(`defaults to ${DEFAULT_FAILOVER_AFTER} for unset, blank, non-numeric or non-positive values`, () => {
        expect(DEFAULT_FAILOVER_AFTER).toBe(3)
        expect(resolveFailoverThreshold(undefined)).toBe(DEFAULT_FAILOVER_AFTER)
        expect(resolveFailoverThreshold('')).toBe(DEFAULT_FAILOVER_AFTER)
        expect(resolveFailoverThreshold('   ')).toBe(DEFAULT_FAILOVER_AFTER)
        expect(resolveFailoverThreshold('not-a-number')).toBe(DEFAULT_FAILOVER_AFTER)
        expect(resolveFailoverThreshold('0')).toBe(DEFAULT_FAILOVER_AFTER)
        expect(resolveFailoverThreshold('-3')).toBe(DEFAULT_FAILOVER_AFTER)
    })

    it('accepts positive integers and trims whitespace', () => {
        expect(resolveFailoverThreshold('2')).toBe(2)
        expect(resolveFailoverThreshold(' 12 ')).toBe(12)
    })
})

type FakeSocket = {
    connected: boolean
    on: ReturnType<typeof vi.fn>
    emit: ReturnType<typeof vi.fn>
    emitWithAck: ReturnType<typeof vi.fn>
    timeout: ReturnType<typeof vi.fn>
    removeAllListeners: ReturnType<typeof vi.fn>
    close: ReturnType<typeof vi.fn>
}

type CreatedSocket = {
    url: string
    options: Record<string, unknown>
    socket: FakeSocket
    fire: (event: string, ...args: unknown[]) => void
}

function trackSockets(): CreatedSocket[] {
    const created: CreatedSocket[] = []
    ioMock.mockImplementation((url: string, options: Record<string, unknown>) => {
        const handlers = new Map<string, (...args: unknown[]) => void>()
        const emitWithAck = vi.fn().mockResolvedValue({
            result: 'success',
            version: 1,
            runnerState: { status: 'running', capabilities: {} }
        })
        const socket: FakeSocket = {
            connected: false,
            on: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
                handlers.set(event, handler)
            }),
            emit: vi.fn(),
            emitWithAck,
            timeout: vi.fn(() => ({ emitWithAck })),
            removeAllListeners: vi.fn(),
            close: vi.fn()
        }
        const fire = (event: string, ...args: unknown[]) => {
            if (event === 'connect') socket.connected = true
            if (event === 'disconnect' || event === 'connect_error') socket.connected = false
            const handler = handlers.get(event)
            if (!handler) throw new Error(`No fake-socket handler registered for "${event}"`)
            handler(...args)
        }
        created.push({ url, options, socket, fire })
        return socket
    })
    return created
}

function fireConnectError(entry: CreatedSocket, message = 'websocket error'): void {
    entry.fire('connect_error', new Error(message))
}

describe('ApiMachineClient hub entry failover', () => {
    const originalFallbackEnv = process.env.HAPI_API_FALLBACK_URLS
    const originalFailoverAfterEnv = process.env.HAPI_API_FAILOVER_AFTER
    let debugSpy: ReturnType<typeof vi.spyOn>

    beforeEach(() => {
        vi.useFakeTimers()
        ioMock.mockReset()
        // Silence debug logging while keeping calls observable for assertions.
        debugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => {})
        delete process.env.HAPI_API_FALLBACK_URLS
        delete process.env.HAPI_API_FAILOVER_AFTER
    })

    afterEach(() => {
        vi.clearAllTimers()
        vi.useRealTimers()
        vi.restoreAllMocks()
        if (originalFallbackEnv === undefined) delete process.env.HAPI_API_FALLBACK_URLS
        else process.env.HAPI_API_FALLBACK_URLS = originalFallbackEnv
        if (originalFailoverAfterEnv === undefined) delete process.env.HAPI_API_FAILOVER_AFTER
        else process.env.HAPI_API_FAILOVER_AFTER = originalFailoverAfterEnv
    })

    it('never rotates when no fallback entries are configured', () => {
        const created = trackSockets()
        const machine = makeMachine('failover-none')
        const client = new ApiMachineClient('cli-token', machine)

        try {
            client.connect()
            for (let i = 0; i < 12; i++) {
                fireConnectError(created[0])
            }

            expect(ioMock).toHaveBeenCalledTimes(1)
            expect(created[0].url).toBe(`${normalizeHubEntryUrl(configuration.apiUrl)}/cli`)
            expect(created[0].socket.close).not.toHaveBeenCalled()
            expect(created[0].socket.removeAllListeners).not.toHaveBeenCalled()
        } finally {
            client.shutdown()
        }
    })

    it('treats an all-blank fallback env exactly like unset (zero rotation)', () => {
        process.env.HAPI_API_FALLBACK_URLS = '  , , '
        const created = trackSockets()
        const client = new ApiMachineClient('cli-token', makeMachine('failover-blank'))

        try {
            client.connect()
            for (let i = 0; i < 8; i++) {
                fireConnectError(created[0])
            }
            expect(ioMock).toHaveBeenCalledTimes(1)
        } finally {
            client.shutdown()
        }
    })

    it('rebuilds the socket on the fallback origin after 3 consecutive connect failures with 8s connect timeout', () => {
        process.env.HAPI_API_FALLBACK_URLS = 'https://fallback-a.example,https://fallback-b.example'
        const created = trackSockets()
        const machine = makeMachine('failover-rotate')
        const client = new ApiMachineClient('cli-token', machine)

        try {
            client.connect()
            for (let i = 0; i < 2; i++) {
                fireConnectError(created[0])
            }
            expect(ioMock).toHaveBeenCalledTimes(1)

            fireConnectError(created[0]) // 3rd consecutive failure
            expect(ioMock).toHaveBeenCalledTimes(2)
            expect(created[0].url).toBe(`${normalizeHubEntryUrl(configuration.apiUrl)}/cli`)
            expect(created[1].url).toBe('https://fallback-a.example/cli')
            expect(created[0].socket.removeAllListeners).toHaveBeenCalled()
            expect(created[0].socket.close).toHaveBeenCalled()
            expect(debugSpy).toHaveBeenCalledWith(
                `[API MACHINE] hub entry switched ${normalizeHubEntryUrl(configuration.apiUrl)} -> https://fallback-a.example (reason=connect-failure)`
            )
            expect(created[1].options).toMatchObject({
                path: '/socket.io/',
                timeout: DEFAULT_SOCKET_CONNECT_TIMEOUT_MS,
                auth: {
                    token: 'cli-token',
                    clientType: 'machine-scoped',
                    machineId: machine.id
                }
            })
        } finally {
            client.shutdown()
        }
    })

    it('rotates around the ring and wraps back to primary after 3 failures per entry', () => {
        process.env.HAPI_API_FALLBACK_URLS = 'https://fallback-a.example,https://fallback-b.example'
        const created = trackSockets()
        const client = new ApiMachineClient('cli-token', makeMachine('failover-ring'))

        try {
            client.connect()
            for (let i = 0; i < 3; i++) fireConnectError(created[0])
            expect(created[1].url).toBe('https://fallback-a.example/cli')

            for (let i = 0; i < 3; i++) fireConnectError(created[1])
            expect(created[2].url).toBe('https://fallback-b.example/cli')

            for (let i = 0; i < 3; i++) fireConnectError(created[2])
            expect(created[3].url).toBe(`${normalizeHubEntryUrl(configuration.apiUrl)}/cli`)
            expect(ioMock).toHaveBeenCalledTimes(4)
        } finally {
            client.shutdown()
        }
    })

    it('honors HAPI_API_FAILOVER_AFTER when set', () => {
        process.env.HAPI_API_FALLBACK_URLS = 'https://fallback-a.example'
        process.env.HAPI_API_FAILOVER_AFTER = '2'
        const created = trackSockets()
        const client = new ApiMachineClient('cli-token', makeMachine('failover-threshold'))

        try {
            client.connect()
            fireConnectError(created[0])
            expect(ioMock).toHaveBeenCalledTimes(1)
            fireConnectError(created[0])
            expect(ioMock).toHaveBeenCalledTimes(2)
            expect(created[1].url).toBe('https://fallback-a.example/cli')
        } finally {
            client.shutdown()
        }
    })

    it('resets connect failure streak on connect but still fails over on repeated short-lived disconnect flaps', () => {
        process.env.HAPI_API_FALLBACK_URLS = 'https://fallback-a.example'
        const created = trackSockets()
        const client = new ApiMachineClient('cli-token', makeMachine('failover-flap'))

        try {
            client.connect()
            // 2 connect errors then a successful connect clears the error streak.
            fireConnectError(created[0])
            fireConnectError(created[0])
            created[0].fire('connect')

            // Repeated short-lived disconnects (1s lifetime) inside 5 minutes trigger flap failover.
            vi.advanceTimersByTime(1_000)
            created[0].fire('disconnect', 'transport close')
            expect(ioMock).toHaveBeenCalledTimes(1)

            vi.advanceTimersByTime(2_000)
            created[0].fire('connect')
            vi.advanceTimersByTime(1_000)
            created[0].fire('disconnect', 'transport close')
            expect(ioMock).toHaveBeenCalledTimes(1)

            vi.advanceTimersByTime(2_000)
            created[0].fire('connect')
            vi.advanceTimersByTime(1_000)
            created[0].fire('disconnect', 'transport close')
            expect(ioMock).toHaveBeenCalledTimes(2)
            expect(created[1].url).toBe('https://fallback-a.example/cli')
        } finally {
            client.shutdown()
        }
    })

    it('probes primary /health out-of-band on fallback and only fails back after 2 consecutive healthy checks', async () => {
        process.env.HAPI_API_FALLBACK_URLS = 'https://fallback-a.example'
        const created = trackSockets()
        const probeStatuses = [503, 200, 500, 200, 200]
        const probeFetch = vi.fn(async () => {
            const status = probeStatuses.shift() ?? 200
            return new Response(JSON.stringify({ ok: status === 200 }), { status })
        })
        const client = new ApiMachineClient('cli-token', makeMachine('failover-mbb'), undefined, {
            primaryProbeFetch: probeFetch as unknown as typeof globalThis.fetch
        })

        try {
            client.connect()
            for (let i = 0; i < 3; i++) fireConnectError(created[0])
            expect(created[1].url).toBe('https://fallback-a.example/cli')
            expect(client.getHubEntryManager()?.isPrimaryProbeArmed()).toBe(false)

            created[1].fire('connect')
            expect(client.getHubEntryManager()?.isPrimaryProbeArmed()).toBe(true)

            // Probe 1 (503) -> fallback connection untouched!
            await vi.advanceTimersByTimeAsync(PRIMARY_ENTRY_PROBE_INTERVAL_MS)
            expect(probeFetch).toHaveBeenCalledTimes(1)
            expect(ioMock).toHaveBeenCalledTimes(2)
            expect(created[1].socket.close).not.toHaveBeenCalled()

            // Probe 2 (200, 1/2) -> still on fallback, NOT torn down!
            await vi.advanceTimersByTimeAsync(PRIMARY_ENTRY_PROBE_INTERVAL_MS)
            expect(probeFetch).toHaveBeenCalledTimes(2)
            expect(ioMock).toHaveBeenCalledTimes(2)
            expect(created[1].socket.close).not.toHaveBeenCalled()

            // Probe 3 (500, resets streak) -> fallback still alive!
            await vi.advanceTimersByTimeAsync(PRIMARY_ENTRY_PROBE_INTERVAL_MS)
            expect(probeFetch).toHaveBeenCalledTimes(3)
            expect(ioMock).toHaveBeenCalledTimes(2)
            expect(created[1].socket.close).not.toHaveBeenCalled()

            // Probe 4 (200, 1/2) -> still on fallback
            await vi.advanceTimersByTimeAsync(PRIMARY_ENTRY_PROBE_INTERVAL_MS)
            expect(probeFetch).toHaveBeenCalledTimes(4)
            expect(ioMock).toHaveBeenCalledTimes(2)

            // Probe 5 (200, 2/2) -> smooth Make-Before-Break failback to primary!
            await vi.advanceTimersByTimeAsync(PRIMARY_ENTRY_PROBE_INTERVAL_MS)
            expect(probeFetch).toHaveBeenCalledTimes(5)
            expect(ioMock).toHaveBeenCalledTimes(3)
            expect(created[2].url).toBe(`${normalizeHubEntryUrl(configuration.apiUrl)}/cli`)
            expect(created[1].socket.close).toHaveBeenCalled()

            // Dwelling on primary does not arm any probe timer
            created[2].fire('connect')
            expect(client.getHubEntryManager()?.isPrimaryProbeArmed()).toBe(false)
            await vi.advanceTimersByTimeAsync(PRIMARY_ENTRY_PROBE_INTERVAL_MS * 2)
            expect(probeFetch).toHaveBeenCalledTimes(5)
        } finally {
            client.shutdown()
        }
    })

    it('clears the pending primary probe timer on rotation and on shutdown', async () => {
        process.env.HAPI_API_FALLBACK_URLS = 'https://fallback-a.example,https://fallback-b.example'
        const created = trackSockets()
        const probeFetch = vi.fn(async () => new Response('{}', { status: 503 }))
        const client = new ApiMachineClient('cli-token', makeMachine('failover-timer-cleanup'), undefined, {
            primaryProbeFetch: probeFetch as unknown as typeof globalThis.fetch
        })

        try {
            client.connect()
            for (let i = 0; i < 3; i++) fireConnectError(created[0])
            created[1].fire('connect')
            expect(client.getHubEntryManager()?.isPrimaryProbeArmed()).toBe(true)

            // Rotate again to fallback-b: probe timer cleared until fallback-b connects
            for (let i = 0; i < 3; i++) fireConnectError(created[1])
            expect(created[2].url).toBe('https://fallback-b.example/cli')
            expect(client.getHubEntryManager()?.isPrimaryProbeArmed()).toBe(false)

            await vi.advanceTimersByTimeAsync(PRIMARY_ENTRY_PROBE_INTERVAL_MS)
            expect(probeFetch).toHaveBeenCalledTimes(0)

            // Connect on fallback-b -> re-arms probe; shutdown clears it cleanly
            created[2].fire('connect')
            expect(client.getHubEntryManager()?.isPrimaryProbeArmed()).toBe(true)
            client.shutdown()
            await vi.advanceTimersByTimeAsync(PRIMARY_ENTRY_PROBE_INTERVAL_MS * 2)
            expect(probeFetch).toHaveBeenCalledTimes(0)
        } finally {
            client.shutdown()
        }
    })
})
