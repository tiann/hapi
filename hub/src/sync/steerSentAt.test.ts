import { describe, expect, it, spyOn } from 'bun:test'
import { forgetSessionSteerSentAt, forgetSteerSentAt, rememberSteerSentAt, takeSteerSentAt } from './steerSentAt'

/** The sweep horizon the map promises to enforce. */
const TTL_MS = 60 * 60 * 1000

function withClock(at: number, run: () => void): void {
    const clock = spyOn(Date, 'now').mockReturnValue(at)
    try {
        run()
    } finally {
        clock.mockRestore()
    }
}

describe('steerSentAt memory', () => {
    it('returns and clears a remembered send time exactly once', () => {
        withClock(1_000, () => {
            rememberSteerSentAt('s-single', 'local-1', 1_000)
            expect(takeSteerSentAt('s-single', 'local-1')).toBe(1_000)
            expect(takeSteerSentAt('s-single', 'local-1')).toBeUndefined()
        })
    })

    it('drops entries older than the TTL horizon', () => {
        withClock(2_000_000, () => rememberSteerSentAt('s-ttl', 'stale', 2_000_000))
        // Just inside the horizon the entry survives; at it, it is swept.
        withClock(2_000_000 + TTL_MS - 1, () => {
            expect(takeSteerSentAt('s-ttl', 'stale')).toBe(2_000_000)
            rememberSteerSentAt('s-ttl', 'stale', 2_000_000)
        })
        withClock(2_000_000 + TTL_MS, () => {
            expect(takeSteerSentAt('s-ttl', 'stale')).toBeUndefined()
        })
    })

    it('forgets named rows and whole sessions', () => {
        withClock(3_000, () => {
            rememberSteerSentAt('s-forget', 'a', 3_000)
            rememberSteerSentAt('s-forget', 'b', 3_000)
            forgetSteerSentAt('s-forget', ['a'])
            expect(takeSteerSentAt('s-forget', 'a')).toBeUndefined()
            expect(takeSteerSentAt('s-forget', 'b')).toBe(3_000)

            rememberSteerSentAt('s-session', 'a', 3_000)
            forgetSessionSteerSentAt('s-session')
            expect(takeSteerSentAt('s-session', 'a')).toBeUndefined()
        })
    })
})
