import { describe, expect, it } from 'bun:test'
import { isSessionBuildOutdated } from './sessionBuild'
import type { MachineMetadata } from './schemas'

const runner = (extra: Partial<MachineMetadata> = {}): MachineMetadata => ({
    host: 'host', platform: 'linux', happyCliVersion: '1',
    capabilities: ['session-build-report'], startedCliMtimeMs: 200, installedCliMtimeMs: 200, ...extra
} as MachineMetadata)

describe('isSessionBuildOutdated', () => {
    it('compares builds only under a current runner that reports them', () => {
        expect(isSessionBuildOutdated({ startedCliMtimeMs: 200 }, runner())).toBe(false)
        expect(isSessionBuildOutdated({ startedCliMtimeMs: 100 }, runner())).toBe(true)
        // Rolled back runner, and a session from before builds were reported.
        expect(isSessionBuildOutdated({ startedCliMtimeMs: 300 }, runner())).toBe(true)
        expect(isSessionBuildOutdated({}, runner())).toBe(true)
        expect(isSessionBuildOutdated({ startedCliMtimeMs: 100 }, runner({ capabilities: [] }))).toBeNull()
        expect(isSessionBuildOutdated({ startedCliMtimeMs: 100 }, runner({ installedCliMtimeMs: 300 }))).toBeNull()
    })
})
