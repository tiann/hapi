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

/** Compact parent chip reserved for a later flat list mode. */
export const SESSION_ROW_PARENT_AFFORDANCE_REM = 1.75

export type SessionRowTimeReferent = 'lastActivity' | 'stoppedAt' | 'importedFromCodex'

export function sessionRowTimeReferent(opts: {
    imported: boolean
    showStoppedTime: boolean
    active: boolean
}): SessionRowTimeReferent {
    if (opts.imported) return 'importedFromCodex'
    if (opts.showStoppedTime && !opts.active) return 'stoppedAt'
    return 'lastActivity'
}

/**
 * Relative age is last activity (or stop/import time). While a turn is
 * running the spinner already says "now"; unread still needs the age cue.
 */
export function shouldShowSessionRowAge(opts: {
    thinking: boolean
    unread: boolean
}): boolean {
    if (opts.thinking && !opts.unread) return false
    return true
}

/**
 * Visible age text names its referent when that referent is not last activity.
 * Last activity stays bare (`23h ago`). Hover titles remain the detail layer.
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
