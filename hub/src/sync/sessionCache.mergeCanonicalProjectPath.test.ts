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

    it('keeps the new row\'s own canonicalProjectPath when only worktree is carried forward, since worktree plays no part in the basis', () => {
        // canonicalProjectPath is a function of `path` alone
        // (discoverWorktreeFromDirectory rediscovers any worktree fresh from
        // the directory, never from a stored `worktree` object). A merge
        // that carries `worktree` forward but keeps the new row's own
        // `path` must leave canonicalProjectPath as the new row's own value
        // too — tying it to the worktree carry instead would pair the old
        // row's directory fact with the new row's path, present/trusted/wrong.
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
        expect(merged.path).toBe('/new/path')
        expect(merged.canonicalProjectPath).toBe('/realpath/new/path')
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

    it('follows path to the old row even when the new row has its own worktree, since worktree does not gate the basis', () => {
        // The new row's worktree is irrelevant to canonicalProjectPath: only
        // whether `path` itself carried forward matters. Here it does (new
        // lacks a path string), so canonicalProjectPath must follow it to
        // the old row's value, regardless of either row's worktree.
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
        expect(merged.canonicalProjectPath).toBe('/realpath/old/project')
    })

    it('never carries canonicalProjectPath across a machineId boundary, even when path carries forward', () => {
        // canonicalProjectPath means "this directory, on this machine" — a
        // value computed on one machine is wrong by definition for a row
        // now associated with another, not merely possibly stale.
        const oldMetadata = {
            path: '/old/project',
            canonicalProjectPath: '/realpath/old/project',
            machineId: 'machine-A',
            host: 'old-host'
        }
        const newMetadata = {
            host: 'new-host',
            machineId: 'machine-B'
        }

        const merged = mergeSessionMetadataForSessionMerge(oldMetadata, newMetadata) as Record<string, unknown>

        expect(merged.path).toBe('/old/project')
        expect(merged.machineId).toBe('machine-B')
        expect('canonicalProjectPath' in merged).toBe(false)
    })
})
