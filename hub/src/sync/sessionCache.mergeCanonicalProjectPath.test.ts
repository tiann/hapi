import { describe, expect, it } from 'bun:test'
import { mergeSessionMetadataForSessionMerge } from './sessionCache'

describe('mergeSessionMetadataForSessionMerge canonicalProjectPath', () => {
    it('drops canonicalProjectPath when path is carried forward from the old row', () => {
        // The new row's own canonicalProjectPath describes ITS path, not the
        // old path the carry-forward is about to substitute in — keeping it
        // would pair a directory fact from one session with a canonical key
        // computed for the other.
        const oldMetadata = {
            path: '/old/project',
            canonicalProjectPath: '/old/project',
            host: 'old-host'
        }
        const newMetadata = {
            host: 'new-host',
            flavor: 'cursor',
            canonicalProjectPath: '/some/unrelated/realpath'
        }

        const merged = mergeSessionMetadataForSessionMerge(oldMetadata, newMetadata) as Record<string, unknown>

        expect(merged.path).toBe('/old/project')
        expect(merged.canonicalProjectPath).toBe('/old/project')
    })

    it('omits canonicalProjectPath entirely when the old row carrying path forward never had one', () => {
        const oldMetadata = {
            path: '/old/project',
            host: 'old-host'
        }
        const newMetadata = {
            host: 'new-host',
            canonicalProjectPath: '/some/unrelated/realpath'
        }

        const merged = mergeSessionMetadataForSessionMerge(oldMetadata, newMetadata) as Record<string, unknown>

        expect(merged.path).toBe('/old/project')
        expect('canonicalProjectPath' in merged).toBe(false)
    })

    it('drops canonicalProjectPath when worktree is carried forward from the old row', () => {
        const oldMetadata = {
            path: '/old/worktree-checkout',
            worktree: { basePath: '/old/repo', branch: 'feat', name: 'feat' },
            canonicalProjectPath: '/realpath/old/repo',
            host: 'old-host'
        }
        const newMetadata = {
            path: '/new/path',
            host: 'new-host',
            canonicalProjectPath: '/realpath/new/path'
        }

        const merged = mergeSessionMetadataForSessionMerge(oldMetadata, newMetadata) as Record<string, unknown>

        expect(merged.worktree).toEqual(oldMetadata.worktree)
        expect(merged.canonicalProjectPath).toBe('/realpath/old/repo')
    })

    it('keeps the new row own canonicalProjectPath when neither path nor worktree is carried forward', () => {
        const oldMetadata = {
            path: '/old/project',
            canonicalProjectPath: '/realpath/old/project',
            host: 'old-host'
        }
        const newMetadata = {
            path: '/new/project',
            host: 'new-host',
            canonicalProjectPath: '/realpath/new/project'
        }

        const merged = mergeSessionMetadataForSessionMerge(oldMetadata, newMetadata) as Record<string, unknown>

        expect(merged.path).toBe('/new/project')
        expect(merged.canonicalProjectPath).toBe('/realpath/new/project')
    })

    it('keeps the new row worktree-derived canonicalProjectPath when the new row has its own worktree', () => {
        // Even though the old row's path gets carried forward (new lacks a
        // path string), the new row's own worktree is what actually
        // determines the merged directory, so canonicalProjectPath must stay
        // the new row's own value, not the old row's.
        const oldMetadata = {
            path: '/old/project',
            canonicalProjectPath: '/realpath/old/project',
            host: 'old-host'
        }
        const newMetadata = {
            worktree: { basePath: '/new/repo', branch: 'feat', name: 'feat' },
            canonicalProjectPath: '/realpath/new/repo',
            host: 'new-host'
        }

        const merged = mergeSessionMetadataForSessionMerge(oldMetadata, newMetadata) as Record<string, unknown>

        expect(merged.path).toBe('/old/project')
        expect(merged.worktree).toEqual(newMetadata.worktree)
        expect(merged.canonicalProjectPath).toBe('/realpath/new/repo')
    })
})
