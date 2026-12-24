import { describe, expect, it } from 'bun:test'
import {
    AI_SEARCH_NAMESPACE_CONCURRENCY,
    AI_SEARCH_RANKER_CONCURRENCY,
    AI_SEARCH_RATE_LIMIT,
    AI_SEARCH_RATE_WINDOW_MS,
    AiSearchLimiter
} from './aiSearchLimiter'

describe('AiSearchLimiter', () => {
    it('limits searches per namespace within the window', () => {
        let now = 1_000
        const limiter = new AiSearchLimiter(() => now)
        for (let i = 0; i < AI_SEARCH_RATE_LIMIT; i += 1) {
            const slot = limiter.acquire('a', 'r')
            if (!slot.ok) throw new Error(slot.error)
            slot.release()
        }
        expect(limiter.acquire('a', 'r').ok).toBe(false)
        expect(limiter.acquire('b', 'r').ok).toBe(true)
        now += AI_SEARCH_RATE_WINDOW_MS
        expect(limiter.acquire('a', 'r').ok).toBe(true)
    })

    it('limits running searches per namespace and per ranker', () => {
        const limiter = new AiSearchLimiter()
        const held = Array.from({ length: AI_SEARCH_NAMESPACE_CONCURRENCY }, () => limiter.acquire('a', 'r'))
        expect(limiter.acquire('a', 'other').ok).toBe(false)
        for (let i = held.length; i < AI_SEARCH_RANKER_CONCURRENCY; i += 1) {
            expect(limiter.acquire(`ns-${i}`, 'r').ok).toBe(true)
        }
        expect(limiter.acquire('late', 'r').ok).toBe(false)
        expect(limiter.acquire('late', 'other').ok).toBe(true)

        const first = held[0]!
        if (!first.ok) throw new Error(first.error)
        first.release()
        first.release()
        expect(limiter.acquire('a', 'r').ok).toBe(true)
        expect(limiter.acquire('a', 'r').ok).toBe(false)
    })
})
