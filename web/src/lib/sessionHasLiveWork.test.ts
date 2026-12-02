import { describe, expect, it } from 'vitest'
import {
    sessionBlocksHardArchive,
    sessionHasLiveWork,
    sessionHasProtectedArchiveMarkers,
} from './sessionHasLiveWork'

describe('sessionHasLiveWork', () => {
    it('is false for a quiet session', () => {
        expect(sessionHasLiveWork({ thinking: false })).toBe(false)
    })

    it('treats thinking, derivedToolWork, background, and requests as live', () => {
        expect(sessionHasLiveWork({ thinking: true })).toBe(true)
        expect(sessionHasLiveWork({ derivedToolWork: true })).toBe(true)
        expect(sessionHasLiveWork({ backgroundTaskCount: 1 })).toBe(true)
        expect(sessionHasLiveWork({ pendingRequestsCount: 1 })).toBe(true)
        expect(sessionHasLiveWork({
            agentState: { requests: { 'req-1': { tool: 'Bash' } } }
        })).toBe(true)
    })

    it('treats metadata.waiting as live work (#2020 / #2616)', () => {
        expect(sessionHasLiveWork({
            thinking: false,
            metadata: { waiting: { since: 1, reason: 'watch CI on tip' } }
        })).toBe(true)
    })
})

describe('sessionBlocksHardArchive', () => {
    it('refuses idleReconcileExempt on an active session even when hasLiveWork is false', () => {
        const session = { active: true, thinking: false, metadata: { idleReconcileExempt: true } }
        expect(sessionHasLiveWork(session)).toBe(false)
        expect(sessionBlocksHardArchive(session)).toBe(true)
    })

    it('allows a quiet connected session', () => {
        expect(sessionBlocksHardArchive({ active: true, thinking: false, metadata: {} })).toBe(false)
    })

    it('allows inactive rows with waiting so hub crash recovery stays clickable', () => {
        expect(sessionBlocksHardArchive({
            active: false,
            thinking: false,
            metadata: { waiting: { since: 1, reason: 'stale after crash' } },
        })).toBe(false)
    })
})

describe('sessionHasProtectedArchiveMarkers', () => {
    it('flags waiting and exempt for dissolve preflight', () => {
        expect(sessionHasProtectedArchiveMarkers({
            active: false,
            metadata: { waiting: { since: 1 } },
        })).toBe(true)
        expect(sessionHasProtectedArchiveMarkers({
            active: false,
            metadata: { idleReconcileExempt: true },
        })).toBe(true)
        expect(sessionHasProtectedArchiveMarkers({ active: false, metadata: {} })).toBe(false)
    })
})
