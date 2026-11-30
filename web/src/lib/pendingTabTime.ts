/**
 * A moment on the tab of the pending panel, as short as the tab is wide: the clock time while it is
 * today, the weekday within a week, the date beyond.
 */
export function formatPendingTabTime(at: number, now: number, locale: string): string {
    const date = new Date(at)
    const localDay = (value: number) => {
        const day = new Date(value)
        return Date.UTC(day.getFullYear(), day.getMonth(), day.getDate())
    }
    const days = Math.round((localDay(at) - localDay(now)) / 86_400_000)
    const format = (options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(locale, options).format(date)
    // The hour without a leading zero: "8:05 PM" is one character narrower than "08:05 PM", and the tab is narrow.
    if (days === 0) return format({ hour: 'numeric', minute: '2-digit' })
    if (days > 0 && days < 7) return format({ weekday: 'short' })
    return format({ month: 'numeric', day: 'numeric' })
}
