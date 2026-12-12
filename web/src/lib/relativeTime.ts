export function formatSessionListDate(date: Date): string {
    const year = String(date.getFullYear())
    const month = String(date.getMonth() + 1).padStart(2, '0')
    const day = String(date.getDate()).padStart(2, '0')
    return `${year}/${month}/${day}`
}

/**
 * Compact calendar stamp for session-row ages. Same-year dates are a
 * locale-aware month/day (Intl 2-digit); prior-year dates keep a two-digit
 * year so touch users can tell years apart without the full YYYY/MM/DD
 * width. Tooltips keep the full stamp.
 */
export function formatSessionRowAbsoluteDate(
    date: Date,
    now: Date = new Date(),
    locale?: string,
): string {
    if (date.getFullYear() === now.getFullYear()) {
        return new Intl.DateTimeFormat(locale, { month: '2-digit', day: '2-digit' }).format(date)
    }
    return new Intl.DateTimeFormat(locale, {
        month: '2-digit',
        day: '2-digit',
        year: '2-digit',
    }).format(date)
}

/**
 * Formats an epoch ms / s value as a localised "Nm ago" / "Nh ago" / date label.
 * Accepts both ms and seconds; values smaller than 1e12 are treated as seconds.
 *
 * Returns `null` when the input is not finite.
 */
export function formatRelativeTime(
    value: number,
    t: (key: string, params?: Record<string, string | number>) => string
): string | null {
    const ms = value < 1_000_000_000_000 ? value * 1000 : value
    if (!Number.isFinite(ms)) return null
    const delta = Date.now() - ms
    if (delta < 60_000) return t('session.time.justNow')
    const minutes = Math.floor(delta / 60_000)
    if (minutes < 60) return t('session.time.minutesAgo', { n: minutes })
    const hours = Math.floor(minutes / 60)
    if (hours < 24) return t('session.time.hoursAgo', { n: hours })
    const days = Math.floor(hours / 24)
    if (days < 7) return t('session.time.daysAgo', { n: days })
    return formatSessionListDate(new Date(ms))
}

/**
 * Session-row ages are always in the past, so the visible label omits "ago".
 * Same buckets as formatRelativeTime. Tooltips keep the absolute stamp.
 */
export function formatSessionRowRelativeTime(
    value: number,
    t: (key: string, params?: Record<string, string | number>) => string,
    locale?: string,
): string | null {
    const ms = value < 1_000_000_000_000 ? value * 1000 : value
    if (!Number.isFinite(ms)) return null
    const delta = Date.now() - ms
    if (delta < 60_000) return t('session.time.justNow')
    const minutes = Math.floor(delta / 60_000)
    if (minutes < 60) return t('session.time.compact.minutes', { n: minutes })
    const hours = Math.floor(minutes / 60)
    if (hours < 24) return t('session.time.compact.hours', { n: hours })
    const days = Math.floor(hours / 24)
    if (days < 7) return t('session.time.compact.days', { n: days })
    return formatSessionRowAbsoluteDate(new Date(ms), new Date(), locale)
}

/**
 * Absolute date+time string for tooltips that want the precise stamp
 * alongside the smart-relative label. Locale-aware.
 */
export function formatAbsoluteDateTime(value: number): string | null {
    const ms = value < 1_000_000_000_000 ? value * 1000 : value
    if (!Number.isFinite(ms)) return null
    return new Date(ms).toLocaleString()
}
