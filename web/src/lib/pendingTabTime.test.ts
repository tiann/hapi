import { describe, expect, it } from 'vitest'
import { formatPendingTabTime } from './pendingTabTime'

describe('formatPendingTabTime', () => {
    const locale = 'en-US'
    // A Tuesday, 10:30 in the machine's own zone, wherever the test runs.
    const now = new Date(2026, 10, 3, 10, 30).getTime()
    const DAY = 24 * 60 * 60_000

    it('is the clock time while it is today', () => {
        expect(formatPendingTabTime(new Date(2026, 10, 3, 20, 5).getTime(), now, locale)).toBe('8:05 PM')
        expect(formatPendingTabTime(new Date(2026, 10, 3, 23, 59).getTime(), now, locale)).toBe('11:59 PM')
    })

    it('is the weekday up to a week ahead, and the date beyond', () => {
        expect(formatPendingTabTime(now + DAY, now, locale)).toBe('Wed')
        // Six days ahead is still Monday; seven is the Monday after, by its date.
        expect(formatPendingTabTime(now + 6 * DAY, now, locale)).toBe('Mon')
        expect(formatPendingTabTime(now + 7 * DAY, now, locale)).toBe('11/10')
        expect(formatPendingTabTime(new Date(2027, 0, 2, 9).getTime(), now, locale)).toBe('1/2')
    })

    it('follows the calendar, not the clock: 11 pm to 1 am is tomorrow', () => {
        const lateEvening = new Date(2026, 10, 3, 23, 0).getTime()
        const afterMidnight = new Date(2026, 10, 4, 1, 0).getTime()
        expect(formatPendingTabTime(afterMidnight, lateEvening, locale)).toBe('Wed')
    })

    it("is said in the app's language", () => {
        const at = new Date(2026, 10, 4, 9, 0).getTime()
        expect(formatPendingTabTime(at, now, 'zh-CN')).toBe('周三')
        expect(formatPendingTabTime(new Date(2026, 10, 3, 20, 5).getTime(), now, 'zh-CN')).toBe('20:05')
    })
})
