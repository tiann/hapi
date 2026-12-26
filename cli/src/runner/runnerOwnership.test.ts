import { mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
    configuration: { happyHomeDir: '' },
    identity: vi.fn<(pid: number) => 'runner' | 'foreign' | 'unknown' | 'dead'>(),
    startMarker: vi.fn<(pid: number) => string | null>(),
    home: vi.fn<(pid: number) => string | null>(),
}))

vi.mock('@/configuration', () => ({ configuration: mocks.configuration }))
vi.mock('@/utils/process', () => ({
    getHapiRunnerProcessIdentity: mocks.identity,
    getProcessStartMarker: mocks.startMarker,
    getProcessHapiHome: mocks.home,
}))

import { classifyRunnerOwnership } from './runnerOwnership'

const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!
const PID = 424242

function setPlatform(platform: NodeJS.Platform): void {
    Object.defineProperty(process, 'platform', { ...originalPlatform, value: platform })
}

describe('classifyRunnerOwnership', () => {
    let root: string

    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), 'hapi-runner-ownership-'))
        mocks.configuration.happyHomeDir = root
        mocks.identity.mockReset().mockReturnValue('runner')
        mocks.startMarker.mockReset().mockReturnValue('current')
        mocks.home.mockReset().mockReturnValue(null)
    })

    afterEach(() => {
        Object.defineProperty(process, 'platform', originalPlatform)
        rmSync(root, { recursive: true, force: true })
    })

    it('treats a leftover record of our own PID as stale', () => {
        expect(classifyRunnerOwnership({ pid: process.pid })).toBe('stale')
    })

    it.each(['linux', 'darwin', 'win32'] as const)('maps process identity on %s', (platform) => {
        setPlatform(platform)
        for (const [identity, expected] of [['dead', 'stale'], ['foreign', 'stale'], ['unknown', 'unknown']] as const) {
            mocks.identity.mockReturnValue(identity)
            expect(classifyRunnerOwnership({ pid: PID, processStartMarker: 'current' })).toBe(expected)
        }
    })

    describe('on Linux', () => {
        beforeEach(() => setPlatform('linux'))

        it('compares the live HAPI_HOME', () => {
            mocks.home.mockReturnValue(root)
            expect(classifyRunnerOwnership({ pid: PID })).toBe('owner')
            mocks.home.mockReturnValue(join(root, 'other-home'))
            expect(classifyRunnerOwnership({ pid: PID })).toBe('stale')
            mocks.home.mockReturnValue(null)
            expect(classifyRunnerOwnership({ pid: PID })).toBe('unknown')
        })

        it('recognizes the same home through a symlink', () => {
            const link = join(root, 'link')
            symlinkSync(root, link, 'junction')
            mocks.home.mockReturnValue(link)
            expect(classifyRunnerOwnership({ pid: PID })).toBe('owner')
        })

        it('keeps ownership when a clock adjustment changes the start marker', () => {
            mocks.home.mockReturnValue(root)
            expect(classifyRunnerOwnership({ pid: PID, processStartMarker: 'before-adjustment' })).toBe('owner')
        })
    })

    it.each(['darwin', 'win32'] as const)('compares the process generation on %s', (platform) => {
        setPlatform(platform)
        expect(classifyRunnerOwnership({ pid: PID, processStartMarker: 'current' })).toBe('owner')
        expect(classifyRunnerOwnership({ pid: PID, processStartMarker: 'previous' })).toBe('stale')
        expect(classifyRunnerOwnership({ pid: PID })).toBe('unknown')
        mocks.startMarker.mockReturnValue(null)
        expect(classifyRunnerOwnership({ pid: PID, processStartMarker: 'current' })).toBe('unknown')
    })
})
