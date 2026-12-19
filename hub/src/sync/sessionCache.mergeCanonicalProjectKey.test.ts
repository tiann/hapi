import { describe, expect, it } from 'bun:test'
import { mergeSessionMetadataForSessionMerge } from './sessionCache'

describe('mergeSessionMetadataForSessionMerge canonicalProjectKey', () => {
    it('drops canonicalProjectKey when path is carried forward from the old row', () => {
        // The new row's own canonicalProjectKey describes ITS path, not the
        // old path the carry-forward is about to substitute in — keeping it
        // would pair a directory fact from one session with a canonical key
        // computed for the other.
        const oldMetadata = {
            path: '/old/project',
            canonicalProjectKey: '/old/project',
            host: 'old-host'
        }
        const newMetadata = {
            host: 'new-host',
            flavor: 'cursor',
            canonicalProjectKey: '/some/unrelated/realpath'
        }

        const merged = mergeSessionMetadataForSessionMerge(oldMetadata, newMetadata) as Record<string, unknown>

        expect(merged.path).toBe('/old/project')
        expect(merged.canonicalProjectKey).toBe('/old/project')
    })

    it('omits canonicalProjectKey entirely when the old row carrying path forward never had one', () => {
        const oldMetadata = {
            path: '/old/project',
            host: 'old-host'
        }
        const newMetadata = {
            host: 'new-host',
            canonicalProjectKey: '/some/unrelated/realpath'
        }

        const merged = mergeSessionMetadataForSessionMerge(oldMetadata, newMetadata) as Record<string, unknown>

        expect(merged.path).toBe('/old/project')
        expect('canonicalProjectKey' in merged).toBe(false)
    })

    it('keeps the new row\'s own canonicalProjectKey when only worktree is carried forward, since worktree plays no part in the basis', () => {
        // canonicalProjectKey is a function of `path` alone
        // (resolveProjectCanonicalKey rediscovers the repo identity fresh
        // from the directory, never from a stored `worktree` object). A merge
        // that carries `worktree` forward but keeps the new row's own
        // `path` must leave canonicalProjectKey as the new row's own value
        // too — tying it to the worktree carry instead would pair the old
        // row's directory fact with the new row's path, present/trusted/wrong.
        const oldMetadata = {
            path: '/old/worktree-checkout',
            worktree: { basePath: '/old/repo', branch: 'feat', name: 'feat' },
            canonicalProjectKey: '/realpath/old/repo',
            host: 'old-host'
        }
        const newMetadata = {
            path: '/new/path',
            host: 'new-host',
            canonicalProjectKey: '/realpath/new/path'
        }

        const merged = mergeSessionMetadataForSessionMerge(oldMetadata, newMetadata) as Record<string, unknown>

        expect(merged.worktree).toEqual(oldMetadata.worktree)
        expect(merged.path).toBe('/new/path')
        expect(merged.canonicalProjectKey).toBe('/realpath/new/path')
    })

    it('keeps the new row own canonicalProjectKey when neither path nor worktree is carried forward', () => {
        const oldMetadata = {
            path: '/old/project',
            canonicalProjectKey: '/realpath/old/project',
            host: 'old-host'
        }
        const newMetadata = {
            path: '/new/project',
            host: 'new-host',
            canonicalProjectKey: '/realpath/new/project'
        }

        const merged = mergeSessionMetadataForSessionMerge(oldMetadata, newMetadata) as Record<string, unknown>

        expect(merged.path).toBe('/new/project')
        expect(merged.canonicalProjectKey).toBe('/realpath/new/project')
    })

    it('follows path to the old row even when the new row has its own worktree, since worktree does not gate the basis', () => {
        // The new row's worktree is irrelevant to canonicalProjectKey: only
        // whether `path` itself carried forward matters. Here it does (new
        // lacks a path string), so canonicalProjectKey must follow it to
        // the old row's value, regardless of either row's worktree.
        const oldMetadata = {
            path: '/old/project',
            canonicalProjectKey: '/realpath/old/project',
            host: 'old-host'
        }
        const newMetadata = {
            worktree: { basePath: '/new/repo', branch: 'feat', name: 'feat' },
            canonicalProjectKey: '/realpath/new/repo',
            host: 'new-host'
        }

        const merged = mergeSessionMetadataForSessionMerge(oldMetadata, newMetadata) as Record<string, unknown>

        expect(merged.path).toBe('/old/project')
        expect(merged.worktree).toEqual(newMetadata.worktree)
        expect(merged.canonicalProjectKey).toBe('/realpath/old/project')
    })

    it('never carries canonicalProjectKey across a machineId boundary, even when path carries forward', () => {
        // canonicalProjectKey means "this directory, on this machine" — a
        // value computed on one machine is wrong by definition for a row
        // now associated with another, not merely possibly stale.
        const oldMetadata = {
            path: '/old/project',
            canonicalProjectKey: '/realpath/old/project',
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
        expect('canonicalProjectKey' in merged).toBe(false)
    })
})
