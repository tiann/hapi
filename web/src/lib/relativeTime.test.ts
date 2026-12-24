import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
    formatAbsoluteDateTime,
    formatRelativeTime,
    formatSessionListDate,
    formatSessionRowAbsoluteDate,
    formatSessionRowRelativeTime,
} from '@/lib/relativeTime'

type TFunc = (key: string, params?: Record<string, string | number>) => string

const t: TFunc = (key, params) => {
    if (!params) return key
    let s = key
    for (const [k, v] of Object.entries(params)) {
        s = s.replaceAll(`{${k}}`, String(v))
    }
    return s
}

afterEach(() => {
    vi.useRealTimers()
})

describe('formatSessionListDate', () => {
    it('zero-pads months and days', () => {
        expect(formatSessionListDate(new Date(2026, 6, 7))).toBe('2026/07/07')
    })
})

describe('formatSessionRowAbsoluteDate', () => {
    it('uses a locale-aware compact stamp; width stays 5 / 8 across shipped locales', () => {
        const now = new Date(2026, 11, 11)
        const april5 = new Date(2026, 3, 5)
        const prior = new Date(2025, 11, 4)
        for (const locale of ['en', 'ja', 'zh-CN', 'ru'] as const) {
            const sameYear = formatSessionRowAbsoluteDate(april5, now, locale)
            const withYear = formatSessionRowAbsoluteDate(prior, now, locale)
            expect(sameYear, `${locale} same-year`).not.toBeNull()
            expect(withYear, `${locale} prior-year`).not.toBeNull()
            expect(sameYear!.length, `${locale} same-year width`).toBe(5)
            expect(withYear!.length, `${locale} prior-year width`).toBe(8)
        }
        expect(formatSessionRowAbsoluteDate(april5, now, 'en')).toBe('04/05')
        expect(formatSessionRowAbsoluteDate(april5, now, 'ja')).toBe('04/05')
        expect(formatSessionRowAbsoluteDate(april5, now, 'zh-CN')).toBe('04/05')
        // Russian is day-first and dot-separated; 04/05 would read as 4 May.
        expect(formatSessionRowAbsoluteDate(april5, now, 'ru')).toBe('05.04')
        expect(formatSessionRowAbsoluteDate(prior, now, 'en')).toBe('12/04/25')
        expect(formatSessionRowAbsoluteDate(prior, now, 'ru')).toBe('04.12.25')
    })
})

describe('formatRelativeTime', () => {
    const NOW = new Date('2026-06-13T17:00:00Z').getTime()

    beforeEach(() => {
        vi.useFakeTimers()
        vi.setSystemTime(new Date(NOW))
    })

    it('returns just-now bucket for sub-minute deltas', () => {
        expect(formatRelativeTime(NOW - 30_000, t)).toBe('session.time.justNow')
        expect(formatRelativeTime(NOW - 59_000, t)).toBe('session.time.justNow')
    })

    it('returns minutes bucket for sub-hour deltas', () => {
        expect(formatRelativeTime(NOW - 5 * 60_000, t)).toBe('session.time.minutesAgo')
        expect(formatRelativeTime(NOW - 5 * 60_000, ((key, params) => {
            return `${key}:${params?.n ?? ''}`
        }) as TFunc)).toBe('session.time.minutesAgo:5')
    })

    it('returns hours bucket for sub-day deltas', () => {
        expect(formatRelativeTime(NOW - 3 * 60 * 60_000, ((key, params) => {
            return `${key}:${params?.n ?? ''}`
        }) as TFunc)).toBe('session.time.hoursAgo:3')
    })

    it('returns days bucket through 13 days', () => {
        const keyed: TFunc = (key, params) => `${key}:${params?.n ?? ''}`
        expect(formatRelativeTime(NOW - 4 * 24 * 60 * 60_000, keyed)).toBe('session.time.daysAgo:4')
        expect(formatRelativeTime(NOW - 13 * 24 * 60 * 60_000, keyed)).toBe('session.time.daysAgo:13')
    })

    it('returns weeks bucket between 2 weeks and under 2 months', () => {
        const keyed: TFunc = (key, params) => `${key}:${params?.n ?? ''}`
        expect(formatRelativeTime(NOW - 15 * 24 * 60 * 60_000, keyed)).toBe('session.time.weeksAgo:2')
        expect(formatRelativeTime(NOW - 45 * 24 * 60 * 60_000, keyed)).toBe('session.time.weeksAgo:6')
    })

    it('returns months bucket from ~2 months until almost a year', () => {
        const keyed: TFunc = (key, params) => `${key}:${params?.n ?? ''}`
        expect(formatRelativeTime(NOW - 70 * 24 * 60 * 60_000, keyed)).toBe('session.time.monthsAgo:2')
        expect(formatRelativeTime(NOW - 300 * 24 * 60 * 60_000, keyed)).toBe('session.time.monthsAgo:10')
    })

    it('returns almost-one-year for the final stretch under 365 days', () => {
        expect(formatRelativeTime(NOW - 340 * 24 * 60 * 60_000, t)).toBe('session.time.almostOneYearAgo')
        expect(formatRelativeTime(NOW - 364 * 24 * 60 * 60_000, t)).toBe('session.time.almostOneYearAgo')
    })

    it('falls back to the padded session-list date at >= 1 year', () => {
        const yearAgo = NOW - 400 * 24 * 60 * 60_000
        const out = formatRelativeTime(yearAgo, t)
        expect(out).toBe(formatSessionListDate(new Date(yearAgo)))
    })

    it('lands on the correct bucket at each exact threshold', () => {
        const keyed: TFunc = (key, params) => `${key}:${params?.n ?? ''}`
        expect(formatRelativeTime(NOW - 14 * 24 * 60 * 60_000, keyed)).toBe('session.time.weeksAgo:2')
        expect(formatRelativeTime(NOW - 60 * 24 * 60 * 60_000, keyed)).toBe('session.time.monthsAgo:2')
        expect(formatRelativeTime(NOW - 330 * 24 * 60 * 60_000, t)).toBe('session.time.almostOneYearAgo')
        const exactlyOneYearAgo = NOW - 365 * 24 * 60 * 60_000
        expect(formatRelativeTime(exactlyOneYearAgo, t)).toBe(formatSessionListDate(new Date(exactlyOneYearAgo)))
    })

    it('uses the padded date once a full year has passed', () => {
        vi.setSystemTime(new Date(2027, 6, 21, 12, 0))
        expect(formatRelativeTime(new Date(2026, 6, 7, 9, 0).getTime(), t)).toBe('2026/07/07')
    })

    it('treats Unix-second timestamps the same as ms (auto-detect)', () => {
        const secs = Math.floor((NOW - 30_000) / 1000)
        expect(formatRelativeTime(secs, t)).toBe('session.time.justNow')
    })

    it('returns null for non-finite values', () => {
        expect(formatRelativeTime(Number.NaN, t)).toBeNull()
        expect(formatRelativeTime(Number.POSITIVE_INFINITY, t)).toBeNull()
    })
})

describe('formatSessionRowRelativeTime', () => {
    const NOW = new Date('2026-06-13T17:00:00Z').getTime()

    beforeEach(() => {
        vi.useFakeTimers()
        vi.setSystemTime(new Date(NOW))
    })

    it('drops the past-tense suffix from session-row ages', () => {
        const keyed: TFunc = (key, params) => `${key}:${params?.n ?? ''}`
        expect(formatSessionRowRelativeTime(NOW - 5 * 60_000, keyed)).toBe('session.time.compact.minutes:5')
        expect(formatSessionRowRelativeTime(NOW - 3 * 60 * 60_000, keyed)).toBe('session.time.compact.hours:3')
        expect(formatSessionRowRelativeTime(NOW - 4 * 24 * 60 * 60_000, keyed)).toBe('session.time.compact.days:4')
        expect(formatSessionRowRelativeTime(NOW - 30_000, t)).toBe('session.time.justNow')
    })

    it('uses a compact month/day stamp after the relative window', () => {
        const tenDaysAgo = NOW - 10 * 24 * 60 * 60_000
        expect(formatSessionRowRelativeTime(tenDaysAgo, t)).toBe(
            formatSessionRowAbsoluteDate(new Date(tenDaysAgo), new Date(NOW))
        )
    })

    it('omits the age for a finite past timestamp outside the Date range', () => {
        // Just past ECMAScript Time Clip — finite, but Invalid Date / Intl RangeError.
        const pastOutOfRange = -8.64e15 - 1
        expect(Number.isFinite(pastOutOfRange)).toBe(true)
        expect(formatSessionRowRelativeTime(pastOutOfRange, t)).toBeNull()
        expect(formatSessionRowAbsoluteDate(new Date(pastOutOfRange))).toBeNull()
    })
})

describe('formatAbsoluteDateTime', () => {
    it('returns a non-null string for finite ms timestamps', () => {
        const out = formatAbsoluteDateTime(new Date('2026-06-13T17:00:00Z').getTime())
        expect(out).not.toBeNull()
        expect(typeof out).toBe('string')
    })

    it('returns null for non-finite values', () => {
        expect(formatAbsoluteDateTime(Number.NaN)).toBeNull()
        expect(formatAbsoluteDateTime(Number.POSITIVE_INFINITY)).toBeNull()
    })

    it('returns null for a finite out-of-range past timestamp', () => {
        expect(formatAbsoluteDateTime(-8.64e15 - 1)).toBeNull()
    })
})
