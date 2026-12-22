import { describe, expect, it } from 'vitest'
import {
    disambiguateProjectGroupTitles,
    getSessionProjectLabel,
    getSessionProjectPath
} from './sessionProjectLabel'

describe('session project labels', () => {
    it('uses the repository path for worktree sessions', () => {
        expect(getSessionProjectPath({
            path: '/work/hapi-worktrees/fix-resume',
            worktree: { basePath: '/work/hapi' },
        })).toBe('/work/hapi')
        expect(getSessionProjectLabel('/work/hapi')).toBe('work/hapi')
    })

    it('formats nested POSIX and Windows paths like the sidebar', () => {
        expect(getSessionProjectLabel('/home/user/coding/hapi')).toBe('coding/hapi')
        expect(getSessionProjectLabel('C:\\work\\hapi')).toBe('work/hapi')
        expect(getSessionProjectLabel('hapi')).toBe('hapi')
    })

    it('falls back to the session path and hides blank paths', () => {
        expect(getSessionProjectPath({ path: '/repo' })).toBe('/repo')
        expect(getSessionProjectPath({ path: '   ' })).toBeNull()
        expect(getSessionProjectPath(null)).toBeNull()
    })

    it('does not treat a worktree with no base path as a simple session', () => {
        expect(getSessionProjectPath({
            path: '/work/hapi-worktrees/fix-resume',
            worktree: { basePath: '   ' },
        })).toBeNull()
    })
})

describe('disambiguateProjectGroupTitles', () => {
    it('uses clean basenames when directories do not collide on the same machine', () => {
        const titles = disambiguateProjectGroupTitles([
            { key: 'm1::/Users/dev/github/hapi', machineId: 'm1', directory: '/Users/dev/github/hapi' },
            { key: 'm1::/Users/dev/docs', machineId: 'm1', directory: '/Users/dev/docs' },
            { key: 'm2::/Users/dev/github/hapi', machineId: 'm2', directory: '/Users/dev/github/hapi' },
        ])
        expect(titles.get('m1::/Users/dev/github/hapi')).toBe('hapi')
        expect(titles.get('m1::/Users/dev/docs')).toBe('docs')
        expect(titles.get('m2::/Users/dev/github/hapi')).toBe('hapi')
    })

    it('expands the shortest distinguishing parent suffix on same-machine basename collisions', () => {
        const titles = disambiguateProjectGroupTitles([
            { key: 'm1::/Users/dev/work/hapi', machineId: 'm1', directory: '/Users/dev/work/hapi' },
            { key: 'm1::/Users/dev/oss/hapi', machineId: 'm1', directory: '/Users/dev/oss/hapi' },
            { key: 'm2::/Users/dev/work/hapi', machineId: 'm2', directory: '/Users/dev/work/hapi' },
        ])
        expect(titles.get('m1::/Users/dev/work/hapi')).toBe('work/hapi')
        expect(titles.get('m1::/Users/dev/oss/hapi')).toBe('oss/hapi')
        expect(titles.get('m2::/Users/dev/work/hapi')).toBe('hapi')
    })

    it('expands deeper segments when parent/leaf also collide on the same machine', () => {
        const titles = disambiguateProjectGroupTitles([
            { key: 'm1::/a/src/app', machineId: 'm1', directory: '/a/src/app' },
            { key: 'm1::/b/src/app', machineId: 'm1', directory: '/b/src/app' },
        ])
        expect(titles.get('m1::/a/src/app')).toBe('a/src/app')
        expect(titles.get('m1::/b/src/app')).toBe('b/src/app')
    })

    it('handles Windows separators, trailing slashes, and Other fallback', () => {
        const titles = disambiguateProjectGroupTitles([
            { key: 'm1::C:\\work\\hapi\\', machineId: 'm1', directory: 'C:\\work\\hapi\\' },
            { key: 'm1::C:\\oss\\hapi', machineId: 'm1', directory: 'C:\\oss\\hapi' },
            { key: 'm1::Other', machineId: 'm1', directory: 'Other' },
        ], '其他')
        expect(titles.get('m1::C:\\work\\hapi\\')).toBe('work/hapi')
        expect(titles.get('m1::C:\\oss\\hapi')).toBe('oss/hapi')
        expect(titles.get('m1::Other')).toBe('其他')
    })
})
