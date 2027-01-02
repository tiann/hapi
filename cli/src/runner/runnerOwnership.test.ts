import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
    identity: vi.fn<(pid: number) => 'runner' | 'foreign' | 'unknown' | 'dead'>(),
    startMarker: vi.fn<(pid: number, timeoutMs?: number) => string | null>(),
    bootId: vi.fn<() => string | null>(),
    liveness: vi.fn<(pid: number, timeoutMs?: number) => 'alive' | 'exited' | 'unknown'>(),
    pidStat: vi.fn<(pid: number) => { state: string; starttime: string } | undefined>(),
}))

vi.mock('@/utils/process', () => ({
    getHapiRunnerProcessIdentity: mocks.identity,
    getProcessStartMarker: mocks.startMarker,
    getSystemBootId: mocks.bootId,
    readLinuxPidStat: mocks.pidStat,
    probeProcessLiveness: mocks.liveness,
}))

import { canUseRunnerPort, classifyRunnerOwnership } from './runnerOwnership'

const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!
const PID = 424242

describe.each([
    ['linux', 'boot:100'],
    ['darwin', 'marker'],
    ['win32', 'marker'],
] as const)('runner ownership on %s', (platform, generation) => {
    beforeEach(() => {
        Object.defineProperty(process, 'platform', { ...originalPlatform, value: platform })
        mocks.identity.mockReset().mockReturnValue('runner')
        mocks.startMarker.mockReset().mockReturnValue('marker')
        mocks.bootId.mockReset().mockReturnValue('boot')
        mocks.pidStat.mockReset().mockReturnValue({ state: 'S', starttime: '100' })
    })

    afterEach(() => {
        Object.defineProperty(process, 'platform', originalPlatform)
    })

    it('records its own generation once and survives a failed first probe', async () => {
        vi.resetModules()
        const { getOwnRunnerRecord } = await import('./runnerOwnership')
        mocks.startMarker.mockReturnValueOnce(null)
        mocks.pidStat.mockReturnValueOnce(undefined)
        const record = { pid: process.pid, processGeneration: generation }
        expect(getOwnRunnerRecord()).toEqual(record)

        mocks.startMarker.mockReturnValue(null)
        mocks.pidStat.mockReturnValue(undefined)
        expect(getOwnRunnerRecord()).toEqual(record)
    })

    it('fails when its own generation cannot be read', async () => {
        vi.resetModules()
        const { getOwnRunnerRecord } = await import('./runnerOwnership')
        mocks.startMarker.mockReturnValue(null)
        mocks.pidStat.mockReturnValue(undefined)
        expect(() => getOwnRunnerRecord()).toThrow('start time')
    })

    it('treats a leftover record of our own PID as stale', () => {
        expect(classifyRunnerOwnership({ pid: process.pid, processGeneration: generation })).toBe('stale')
    })

    it.each(['runner', 'foreign', 'unknown'] as const)('decides by generation when the identity probe reports %s', (identity) => {
        mocks.identity.mockReturnValue(identity)
        expect(classifyRunnerOwnership({ pid: PID, processGeneration: generation })).toBe('owner')
        expect(classifyRunnerOwnership({ pid: PID, processGeneration: 'previous' })).toBe('stale')
    })

    it.each([
        ['runner', 'unknown'],
        ['unknown', 'unknown'],
        ['dead', 'stale'],
        ['foreign', 'stale'],
    ] as const)('maps %s identity to %s when a generation is missing', (identity, expected) => {
        mocks.identity.mockReturnValue(identity)
        expect(classifyRunnerOwnership({ pid: PID })).toBe(expected)
        mocks.startMarker.mockReturnValue(null)
        mocks.pidStat.mockReturnValue(undefined)
        expect(classifyRunnerOwnership({ pid: PID, processGeneration: generation })).toBe(expected)
    })
})

describe('canUseRunnerPort', () => {
    beforeEach(() => {
        Object.defineProperty(process, 'platform', { ...originalPlatform, value: 'win32' })
        mocks.identity.mockReset()
        mocks.startMarker.mockReset().mockReturnValue('marker')
        mocks.liveness.mockReset().mockReturnValue('alive')
    })

    afterEach(() => {
        Object.defineProperty(process, 'platform', originalPlatform)
    })

    it.each([
        ['alive', 'marker', true],
        ['alive', 'other', false],
        ['alive', null, true],
        ['unknown', 'marker', true],
        ['unknown', 'other', false],
        ['unknown', null, false],
    ] as const)('with %s liveness and generation %s returns %s', (liveness, generation, usable) => {
        mocks.liveness.mockReturnValue(liveness)
        mocks.startMarker.mockReturnValue(generation)
        expect(canUseRunnerPort({ pid: PID, processGeneration: 'marker' })).toBe(usable)
        expect(mocks.liveness.mock.calls).toEqual([[PID, 1_000]])
        expect(mocks.startMarker.mock.calls).toEqual([[PID, 2_000]])
        expect(mocks.identity).not.toHaveBeenCalled()
    })

    it('rejects a confirmed exit without reading the generation', () => {
        mocks.liveness.mockReturnValue('exited')
        mocks.startMarker.mockClear()
        expect(canUseRunnerPort({ pid: PID, processGeneration: 'marker' })).toBe(false)
        expect(mocks.startMarker).not.toHaveBeenCalled()
    })
})

it.each([
    [null, 'boot:100', '100', 'runner', 'unknown'],
    ['boot', ':100', '100', 'runner', 'unknown'],
    [null, ':100', '100', 'runner', 'unknown'],
    [null, ':100', '100', 'foreign', 'stale'],
    [null, 'boot:100', '200', 'runner', 'stale'],
    ['boot', 'other-boot:100', '100', 'runner', 'stale'],
] as const)('compares Linux generations with boot ID %s against %s at tick %s of a %s process', (bootId, recorded, starttime, identity, expected) => {
    Object.defineProperty(process, 'platform', { ...originalPlatform, value: 'linux' })
    try {
        mocks.bootId.mockReturnValue(bootId)
        mocks.pidStat.mockReturnValue({ state: 'S', starttime })
        mocks.identity.mockReturnValue(identity)
        expect(classifyRunnerOwnership({ pid: PID, processGeneration: recorded })).toBe(expected)
    } finally {
        Object.defineProperty(process, 'platform', originalPlatform)
    }
})

it('does not treat a Linux zombie as the owner', () => {
    Object.defineProperty(process, 'platform', { ...originalPlatform, value: 'linux' })
    try {
        mocks.bootId.mockReturnValue('boot')
        mocks.pidStat.mockReturnValue({ state: 'Z', starttime: '100' })
        mocks.identity.mockReturnValue('foreign')
        expect(classifyRunnerOwnership({ pid: PID, processGeneration: 'boot:100' })).toBe('stale')
    } finally {
        Object.defineProperty(process, 'platform', originalPlatform)
    }
})
