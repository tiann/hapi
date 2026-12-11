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

/**
 * Absolute calendar labels from formatSessionListDate (`YYYY/MM/DD`).
 * Prefixing those with "stopped"/"imported" wastes the age column.
 */
export function isSessionRowAbsoluteDateLabel(label: string): boolean {
    return /^\d{4}\/\d{2}\/\d{2}$/.test(label)
}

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
 * Last activity stays bare (`23h`). Absolute dates stay bare too — the tooltip
 * still names the referent. Hover titles remain the detail layer.
 */
export function sessionRowVisibleAge(opts: {
    referent: SessionRowTimeReferent
    relativeLabel: string
    importAgeAlreadyNamed: boolean
    t: (key: string, params?: Record<string, string | number>) => string
}): string {
    if (isSessionRowAbsoluteDateLabel(opts.relativeLabel)) {
        return opts.relativeLabel
    }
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
