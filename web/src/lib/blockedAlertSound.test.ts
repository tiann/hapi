import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
    BLOCKED_SOUND_THROTTLE_MS,
    playBlockedAlertSound,
    resetBlockedAlertSoundThrottle,
    unlockBlockedAlertAudioContext
} from './blockedAlertSound'

type Stub = {
    started: number
    resumed: number
    state: string
}

function installAudioStub(): Stub {
    const stub: Stub = { started: 0, resumed: 0, state: 'running' }
    class FakeAudioContext {
        currentTime = 0
        get state() { return stub.state }
        resume() { stub.resumed += 1; stub.state = 'running'; return Promise.resolve() }
        createOscillator() {
            return {
                type: '',
                frequency: { setValueAtTime: () => {} },
                connect: () => {},
                start: () => { stub.started += 1 },
                stop: () => {},
            }
        }
        createGain() {
            return {
                gain: { setValueAtTime: () => {}, exponentialRampToValueAtTime: () => {} },
                connect: () => {},
            }
        }
        destination = {}
    }
    // @ts-expect-error test stub
    window.AudioContext = FakeAudioContext
    return stub
}

beforeEach(() => {
    resetBlockedAlertSoundThrottle()
    // @ts-expect-error test stub
    delete window.AudioContext
    // @ts-expect-error test stub
    delete window.webkitAudioContext
})

describe('playBlockedAlertSound', () => {
    it('plays a two-beep tone', () => {
        const stub = installAudioStub()
        expect(playBlockedAlertSound(1000)).toBe(true)
        expect(stub.started).toBe(2)
    })

    it('throttles a burst so a wave of blockers is one tone, not twelve', () => {
        const stub = installAudioStub()
        expect(playBlockedAlertSound(1000)).toBe(true)
        expect(playBlockedAlertSound(1500)).toBe(false)
        expect(playBlockedAlertSound(1000 + BLOCKED_SOUND_THROTTLE_MS)).toBe(true)
        expect(stub.started).toBe(4)
    })

    it('resumes a suspended context rather than silently dropping the tone', () => {
        const stub = installAudioStub()
        stub.state = 'suspended'
        expect(playBlockedAlertSound(1000)).toBe(true)
        expect(stub.resumed).toBe(1)
    })

    it('does not consume the throttle window when resume() is called but the context never actually unlocks (#1717 cold-review round 35)', () => {
        // Mobile autoplay policy: resume() can be called without a user
        // gesture, but the context simply stays suspended — no error, no
        // audible tone. Scheduling nodes and stamping the throttle anyway
        // would silently eat the window on a tone nothing ever played,
        // leaving a LATER genuinely unlockable attempt silent too.
        const stub = { started: 0, resumed: 0, state: 'suspended' }
        class StuckSuspendedAudioContext {
            currentTime = 0
            get state() { return stub.state }
            resume() { stub.resumed += 1; return Promise.resolve() }
            createOscillator() {
                return {
                    type: '', frequency: { setValueAtTime: () => {} }, connect: () => {},
                    start: () => { stub.started += 1 }, stop: () => {}
                }
            }
            createGain() {
                return { gain: { setValueAtTime: () => {}, exponentialRampToValueAtTime: () => {} }, connect: () => {} }
            }
            destination = {}
        }
        // @ts-expect-error test stub
        window.AudioContext = StuckSuspendedAudioContext

        expect(playBlockedAlertSound(1000)).toBe(false)
        expect(stub.started).toBe(0)
        stub.state = 'running'
        expect(playBlockedAlertSound(1000 + BLOCKED_SOUND_THROTTLE_MS)).toBe(true)
    })

    it('reports false instead of throwing when the browser has no WebAudio', () => {
        // Autoplay-blocked or unsupported: the visual pulse still fires, and an
        // alert sound is never worth an unhandled rejection.
        expect(playBlockedAlertSound(1000)).toBe(false)
    })

    it('reports false instead of throwing when the context constructor fails', () => {
        // @ts-expect-error test stub
        window.AudioContext = class { constructor() { throw new Error('blocked') } }
        expect(() => playBlockedAlertSound(1000)).not.toThrow()
        expect(playBlockedAlertSound(2000)).toBe(false)
    })
})

describe('unlockBlockedAlertAudioContext', () => {
    it('resumes a suspended context from a user gesture, before any tone is attempted (#1717 cold-review round 35)', () => {
        const stub = installAudioStub()
        stub.state = 'suspended'
        unlockBlockedAlertAudioContext()
        expect(stub.resumed).toBe(1)
    })

    it('does nothing when there is no context yet or it is already running', () => {
        expect(() => unlockBlockedAlertAudioContext()).not.toThrow()
        const stub = installAudioStub()
        unlockBlockedAlertAudioContext()
        expect(stub.resumed).toBe(0)
    })

    it('reports whether the context actually ended up running, not just whether resume() was called (#1717 cold-review round 36)', async () => {
        // A caller (SessionList's one-time gesture listener) decides whether
        // to stop listening for the enabling gesture based on this — a
        // `resume()` that was attempted but did not take must not read the
        // same as a genuine unlock.
        const stub = { started: 0, resumed: 0, state: 'suspended' }
        class StuckSuspendedAudioContext {
            currentTime = 0
            get state() { return stub.state }
            resume() { stub.resumed += 1; return Promise.resolve() }
            createOscillator() {
                return { type: '', frequency: { setValueAtTime: () => {} }, connect: () => {}, start: () => {}, stop: () => {} }
            }
            createGain() {
                return { gain: { setValueAtTime: () => {}, exponentialRampToValueAtTime: () => {} }, connect: () => {} }
            }
            destination = {}
        }
        // @ts-expect-error test stub
        window.AudioContext = StuckSuspendedAudioContext

        await expect(unlockBlockedAlertAudioContext()).resolves.toBe(false)

        stub.state = 'running'
        await expect(unlockBlockedAlertAudioContext()).resolves.toBe(true)
    })
})
