/**
 * Session-row width budget and pressure contract (#2866 / #2891).
 *
 * ## Lines
 * - L1 identity: title + tiny presence/activity/unread + age (named stop/import
 *   when the stamp is not last-activity).
 * - L2 context: blocked, path/project, permission/schedule, todos, PR chip.
 * - Fold control stays its own grid row. Member indent stays.
 *
 * ## Hard keeps
 * 1. Fold control operable and not covered by the PR chip hit box.
 * 2. Age fully visible as a compact named stamp; title yields first.
 * 3. Title remains at least ~4ch (soft floor).
 * 4. Interactive targets stay clickable: row open, Archive/Unpin, PR link,
 *    permission affordance.
 *
 * ## Sacrifice order when oversubscribed
 * 1. Path / project text truncates.
 * 2. Blocked label truncates.
 * 3. Title truncates (after age took its natural width).
 * 4. PR glyph may truncate under a width cap; `#N` preferred over glyph.
 * 5. Todo digits truncate (ellipsis) — they must not be painted over by the
 *    absolute PR chip; bounded meta trail + reserve keep the trade intentional.
 * 6. Nested HoverTooltip perfection under every keyboard/overflow case is not
 *    a hard keep. Pointer hover is primary discovery. Native `title`/aria
 *    fallbacks are partial on this tip (see keyboard matrix).
 *
 * ## Out of contract for #2866
 * Configured full-width PR glyph profiles, zero paint conflict in every
 * 130%+indent combination, and member-panel overflow clipping of a focused
 * PR chip tooltip (accepted trade: chip `title` still has the full string).
 * Combined keyboard bubble at `side=bottom` may clip at the scroller bottom
 * (CSS-only HoverTooltip; no flip). Schedule clock fire detail is
 * HoverTooltip-only on this tip — native `title`/aria on that icon is a
 * follow-up, not claimed as a fallback here.
 *
 * ## Keyboard-focus affordances on the row (verify after layout moves)
 * 1. Row control `:focus-visible` → HoverTooltips
 *    (`SESSION_ROW_TOOLTIP_FOCUS_CLASS`). Placement matrix:
 *    - Permission/input alone: `side=bottom` `align=end` (icon near trail end).
 *    - Schedule alone: `side=bottom` `align=end`; copy is the fire detail only
 *      (no "Scheduled message pending" heading above `Fires …`). Clock target
 *      has no native `title`/aria on this tip (HoverTooltip only).
 *    - Both present: keyboard opens one combined bubble (`align=row`,
 *      `side=bottom`) with compact permission tools + fire detail — no
 *      pending heading, no "Approve:" lead. Hover still uses the per-icon
 *      bubbles. A 14rem sibling pair cannot both clear each other and fit
 *      280px. `side=top` would clear the bottom edge but clips under the
 *      list chrome on the first blocked row. Bottom-of-scroller rows may
 *      clip the bubble (accepted trade; CSS-only, no flip).
 * 2. Archive / Unpin (revealed on row hover/focus) — hit boxes clear the PR chip.
 * 3. PR chip focus (`hoverGroup=help`) — bubble may clip at the member panel
 *    bottom; `title` / aria keep the full string (accepted trade).
 * 4. Group fold control — operable; not covered by the PR chip.
 * 5. Age / path — native `title` only (no HoverTooltip). Blocked-since is on
 *    the blocked chip `title` / aria as well as the age tooltip, so Archive
 *    hover hiding the trail does not drop the promised stamp.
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
    /** Session creation time. Hub seeds activeAt/updatedAt to this before any connect. */
    createdAt?: number | null
}): SessionRowTimeReferent {
    if (opts.imported) return 'importedFromCodex'
    if (opts.showStoppedTime && !opts.active) {
        // getStoppedSessionTime uses max(activeAt, updatedAt). Name the field
        // that actually won so a post-stop update is not labeled "stopped".
        const activeAt = opts.activeAt ?? 0
        const updatedAt = opts.updatedAt ?? 0
        const createdAt = opts.createdAt ?? 0
        // Never connected: hub initializes activeAt (and often updatedAt) to
        // createdAt. Calling that a "stop" paints "stop just now" on a fresh
        // inactive import before any runner handshake.
        if (createdAt > 0 && activeAt === createdAt) return 'lastActivity'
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
 * on absolute dates so touch users can tell them apart. The age cell is
 * shrink-0 + nowrap (title yields); tooltips keep the full absolute stamp.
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
    t: (key: string, params?: Record<string, string | number>) => string,
    blockedSinceAbsolute?: string | null,
): string | undefined {
    if (!absolute) return undefined
    const label = referent === 'stoppedAt'
        ? t('session.time.referent.stopped', { time: absolute })
        : referent === 'importedFromCodex'
            ? t('session.time.referent.imported', { time: absolute })
            : t('session.time.referent.lastActivity', { time: absolute })
    if (blockedSinceAbsolute) {
        return `${label} · ${t('session.time.referent.blockedSince', { time: blockedSinceAbsolute })}`
    }
    return label
}
