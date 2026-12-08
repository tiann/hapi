import { describe, expect, it } from 'vitest'
import { io, type ManagerOptions, type SocketOptions } from 'socket.io-client'
import {
    MACHINE_RECONNECT_BASE_MS,
    RECONNECT_CEILING_MS,
    RECONNECT_RANDOMIZATION_FACTOR,
    SESSION_RECONNECT_BASE_MAX_MS,
    SESSION_RECONNECT_BASE_MIN_MS,
    machineSocketReconnectOptions,
    sessionSocketReconnectOptions
} from './socketReconnect'

// What socket.io does with the options: a real Manager, never connected.

type Ladder = { attempts: () => number; duration: () => number }

function ladderOf(options: Partial<ManagerOptions & SocketOptions>): Ladder {
    const socket = io('http://127.0.0.1:1/cli', {
        path: '/socket.io/',
        transports: ['websocket'],
        autoConnect: false,
        forceNew: true,
        ...options
    })
    const manager = socket.io as unknown as {
        backoff: { attempts: number; duration: () => number }
    }
    return { attempts: () => manager.backoff.attempts, duration: () => manager.backoff.duration() }
}

/** How many reconnection attempts the ladder makes in a simulated minute, by its own waits. */
function attemptsWithin(ladder: Ladder, windowMs: number): number {
    let at = 0
    let attempts = 0
    for (;;) {
        at += ladder.duration()
        if (at > windowMs) return attempts
        attempts += 1
    }
}

/** A small deterministic generator, so that the spread below is the same on every run. */
function seeded(seed: number): () => number {
    let state = seed >>> 0
    return () => {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0
        return state / 0x1_0000_0000
    }
}

const OLD_OPTIONS: Partial<ManagerOptions & SocketOptions> = {
    reconnection: true,
    reconnectionAttempts: Infinity,
    reconnectionDelay: 1000,
    reconnectionDelayMax: 5000
}

describe('CLI socket reconnection options', () => {
    it('gives session sockets a base between 1s and 2s, a 30s ceiling and explicit 0.5 jitter', () => {
        expect(sessionSocketReconnectOptions(() => 0)).toEqual({
            reconnection: true,
            reconnectionAttempts: Infinity,
            reconnectionDelay: SESSION_RECONNECT_BASE_MIN_MS,
            reconnectionDelayMax: RECONNECT_CEILING_MS,
            randomizationFactor: RECONNECT_RANDOMIZATION_FACTOR
        })
        expect(sessionSocketReconnectOptions(() => 0.5).reconnectionDelay).toBe(1_500)
        expect(sessionSocketReconnectOptions(() => 0.999999).reconnectionDelay).toBe(SESSION_RECONNECT_BASE_MAX_MS)
        // A source outside [0, 1] is held to the window.
        expect(sessionSocketReconnectOptions(() => -0.2).reconnectionDelay).toBe(SESSION_RECONNECT_BASE_MIN_MS)
        expect(sessionSocketReconnectOptions(() => 1.5).reconnectionDelay).toBe(SESSION_RECONNECT_BASE_MAX_MS)
    })

    it('gives a fleet of session sockets bases of their own, not one shared step', () => {
        const random = seeded(7)
        const bases = Array.from({ length: 40 }, () => sessionSocketReconnectOptions(random).reconnectionDelay!)
        for (const base of bases) {
            expect(base).toBeGreaterThanOrEqual(1_000)
            expect(base).toBeLessThanOrEqual(2_000)
        }
        expect(new Set(bases).size).toBeGreaterThan(30)
        expect(Math.max(...bases) - Math.min(...bases)).toBeGreaterThan(700)
    })

    it('keeps the machine socket on a fixed 1s base, with the same ceiling and jitter', () => {
        expect(machineSocketReconnectOptions()).toEqual({
            reconnection: true,
            reconnectionAttempts: Infinity,
            reconnectionDelay: MACHINE_RECONNECT_BASE_MS,
            reconnectionDelayMax: RECONNECT_CEILING_MS,
            randomizationFactor: RECONNECT_RANDOMIZATION_FACTOR
        })
    })

    it('hands the options to a Manager of its own per socket, where the waits grow to 30s and no further', () => {
        const first = io('http://127.0.0.1:1/cli', {
            path: '/socket.io/',
            transports: ['websocket'],
            autoConnect: false,
            ...sessionSocketReconnectOptions(() => 0)
        })
        const second = io('http://127.0.0.1:1/cli', {
            path: '/socket.io/',
            transports: ['websocket'],
            autoConnect: false,
            ...sessionSocketReconnectOptions(() => 1)
        })
        try {
            // One Manager per socket, so each keeps the base it drew.
            expect(first.io).not.toBe(second.io)
            expect(first.io.reconnectionDelay()).toBe(1_000)
            expect(second.io.reconnectionDelay()).toBe(2_000)
            expect(first.io.reconnectionDelayMax()).toBe(30_000)
            expect(first.io.randomizationFactor()).toBe(0.5)
            expect(first.io.reconnectionAttempts()).toBe(Infinity)

            const backoff = (first.io as unknown as { backoff: { duration: () => number } }).backoff
            const waits = Array.from({ length: 8 }, () => backoff.duration())
            for (const wait of waits) expect(wait).toBeLessThanOrEqual(30_000)
            // 1000 · 2^5 · 0.5 is 16000, short of the ceiling; from the seventh wait on even the lowest draw is past it.
            expect(Math.min(...waits.slice(0, 6))).toBeGreaterThanOrEqual(500)
            expect(waits.slice(6)).toEqual([30_000, 30_000])
        } finally {
            first.disconnect()
            second.disconnect()
        }
    })

    it("knocks on a hub that stays down 3 to 6 times a minute, where the old 5s ceiling knocked at least 12", () => {
        // Deterministic however the jitter falls: these are the bounds over every draw.
        for (let round = 0; round < 200; round += 1) {
            const session = attemptsWithin(ladderOf(sessionSocketReconnectOptions()), 60_000)
            expect(session).toBeGreaterThanOrEqual(3)
            expect(session).toBeLessThanOrEqual(6)

            const machine = attemptsWithin(ladderOf(machineSocketReconnectOptions()), 60_000)
            expect(machine).toBeGreaterThanOrEqual(5)
            expect(machine).toBeLessThanOrEqual(6)

            expect(attemptsWithin(ladderOf(OLD_OPTIONS), 60_000)).toBeGreaterThanOrEqual(12)
        }
    })
})
