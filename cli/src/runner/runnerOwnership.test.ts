import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
    identity: vi.fn<(pid: number) => 'runner' | 'foreign' | 'unknown' | 'dead'>(),
    startMarker: vi.fn<(pid: number) => string | null>(),
    bootId: vi.fn<() => string | null>(),
    pidStat: vi.fn<(pid: number) => { state: string; starttime: string } | undefined>(),
}))

vi.mock('@/utils/process', () => ({
    getHapiRunnerProcessIdentity: mocks.identity,
    getProcessStartMarker: mocks.startMarker,
    getSystemBootId: mocks.bootId,
    readLinuxPidStat: mocks.pidStat,
}))

import { classifyRunnerOwnership, getOwnRunnerRecord } from './runnerOwnership'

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

    it('records its own generation', () => {
        expect(getOwnRunnerRecord()).toEqual({ pid: process.pid, processGeneration: generation })
    })

    it('treats a leftover record of our own PID as stale', () => {
        expect(classifyRunnerOwnership({ pid: process.pid, processGeneration: generation })).toBe('stale')
    })

    it.each([
        ['runner', 'owner'],
        ['unknown', 'unknown'],
        ['dead', 'stale'],
        ['foreign', 'stale'],
    ] as const)('maps a matching generation with %s identity to %s', (identity, expected) => {
        mocks.identity.mockReturnValue(identity)
        expect(classifyRunnerOwnership({ pid: PID, processGeneration: generation })).toBe(expected)
    })

    it.each(['runner', 'unknown'] as const)('treats another generation with %s identity as stale', (identity) => {
        mocks.identity.mockReturnValue(identity)
        expect(classifyRunnerOwnership({ pid: PID, processGeneration: 'previous' })).toBe('stale')
    })

    it('does not guess when either generation is missing', () => {
        expect(classifyRunnerOwnership({ pid: PID })).toBe('unknown')
        mocks.startMarker.mockReturnValue(null)
        mocks.pidStat.mockReturnValue(undefined)
        expect(classifyRunnerOwnership({ pid: PID, processGeneration: generation })).toBe('unknown')
    })
})
