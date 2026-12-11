/**
 * Session-row width budget.
 *
 * The title is the identifier; ornaments compete for the remainder.
 * Constants reserve the grouping member indent and a future flat-mode
 * parent affordance.
 */

/** Title keeps at least this share of the header before ornaments compete. */
export const SESSION_ROW_TITLE_MIN_SHARE = 0.55

/** Title floor in rem, readable on a narrow list. */
export const SESSION_ROW_TITLE_MIN_REM = 12

/** Grouping member indent (`pl-[2.125rem]`). */
export const SESSION_ROW_MEMBER_INDENT_REM = 2.125

/**
 * Compact parent chip for a later flat list mode (tiann/hapi#2832).
 * Recorded budget only. Do not apply this as width, padding, or an empty
 * slot until that chip exists: unused reservation takes space from the title.
 * A flat mode replaces the member indent and puts the chip on `.session-row-meta`.
 */
export const SESSION_ROW_PARENT_AFFORDANCE_REM = 1.75

export type SessionRowTimeReferent = 'lastActivity' | 'stoppedAt' | 'importedFromCodex'

export function sessionRowTimeReferent(opts: {
    imported: boolean
    showStoppedTime: boolean
    active: boolean
    /** Last connected/stop stamp. Used with updatedAt when Active-first. */
    activeAt?: number | null
    /** Last update stamp. Used with activeAt when Active-first. */
    updatedAt?: number | null
}): SessionRowTimeReferent {
    if (opts.imported) return 'importedFromCodex'
    if (opts.showStoppedTime && !opts.active) {
        // getStoppedSessionTime uses max(activeAt, updatedAt). Name the field
        // that actually won so a post-stop update is not labeled "stopped".
        const activeAt = opts.activeAt ?? 0
        const updatedAt = opts.updatedAt ?? 0
        if (updatedAt > activeAt) return 'lastActivity'
        return 'stoppedAt'
    }
    return 'lastActivity'
}

/**
 * Relative age is last activity (or stop/import time). Show whenever a
 * timestamp exists — unread only controls emphasis, not visibility.
 */
export function shouldShowSessionRowAge(_opts: {
    thinking: boolean
    unread: boolean
}): boolean {
    return true
}

/**
 * Visible age text names its referent when that referent is not last activity.
 * Last activity stays bare (`23h`). Stop/import ages keep a short prefix even
 * on absolute dates so touch users can tell them apart; the age column truncates
 * under its max-width budget, and tooltips keep the full stamp.
 */
export function sessionRowVisibleAge(opts: {
    referent: SessionRowTimeReferent
    relativeLabel: string
    importAgeAlreadyNamed: boolean
    t: (key: string, params?: Record<string, string | number>) => string
}): string {
    if (opts.referent === 'stoppedAt') {
        return opts.t('session.time.visible.stopped', { time: opts.relativeLabel })
    }
    if (opts.referent === 'importedFromCodex' && !opts.importAgeAlreadyNamed) {
        return opts.t('session.time.visible.imported', { time: opts.relativeLabel })
    }
    return opts.relativeLabel
}

/**
 * Split a visible age so a stop/import lead can ellipsize while the stamp
 * (`relativeLabel`) stays measurable inside a max-width budget. Bare ages
 * (`23h`, `just now`) stay in `keep` with an empty lead.
 */
export function sessionRowAgeLeadKeep(visibleAge: string, stamp: string): { lead: string; keep: string } {
    if (!stamp || visibleAge === stamp) return { lead: '', keep: visibleAge }
    if (visibleAge.endsWith(stamp)) {
        return { lead: visibleAge.slice(0, visibleAge.length - stamp.length), keep: stamp }
    }
    return { lead: '', keep: visibleAge }
}

export function sessionRowTimeTitle(
    referent: SessionRowTimeReferent,
    absolute: string | null,
    t: (key: string, params?: Record<string, string | number>) => string
): string | undefined {
    if (!absolute) return undefined
    if (referent === 'stoppedAt') return t('session.time.referent.stopped', { time: absolute })
    if (referent === 'importedFromCodex') return t('session.time.referent.imported', { time: absolute })
    return t('session.time.referent.lastActivity', { time: absolute })
}
