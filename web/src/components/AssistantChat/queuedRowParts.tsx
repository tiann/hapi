/** Parts the pending panel's rows and a waiting bubble share. */

/** 24 px here, a full 32 px where a finger does the tapping; the group widens its gap to match. */
const ROW_BUTTON_BASE = 'flex h-6 w-6 items-center justify-center rounded transition-colors disabled:cursor-not-allowed disabled:opacity-40 pointer-coarse:h-8 pointer-coarse:w-8'

export const ROW_BUTTON_CLASS = `${ROW_BUTTON_BASE} text-[var(--app-hint)] hover:bg-[var(--app-border)] hover:text-[var(--app-fg)]`
export const ROW_BUTTON_GROUP_CLASS = 'flex shrink-0 items-center gap-1 pointer-coarse:gap-1.5'
/**
 * The cancel is the one red control on a row the agent does not have yet. It is the same size and shape as the
 * others: it is not more important than they are, only more final.
 */
export const CANCEL_BUTTON_CLASS = `${ROW_BUTTON_BASE} shrink-0 text-red-500 hover:bg-red-500/10 disabled:hover:bg-transparent`

/**
 * The same buttons inside a bubble, on its own surface. They stand on a 16 px line and overhang it above and
 * below, so the hit area is still a full 24 / 32 px without making the line any taller.
 */
const BUBBLE_BUTTON_BASE = 'flex h-6 w-6 -my-1 shrink-0 items-center justify-center rounded transition-colors disabled:cursor-not-allowed disabled:opacity-40 pointer-coarse:h-8 pointer-coarse:w-8 pointer-coarse:-my-2'

export const BUBBLE_BUTTON_CLASS = `${BUBBLE_BUTTON_BASE} text-[var(--app-chat-user-fg)] opacity-60 hover:opacity-100 hover:bg-[var(--app-chat-user-fg)]/10`
export const BUBBLE_CANCEL_BUTTON_CLASS = `${BUBBLE_BUTTON_BASE} text-red-500 hover:bg-red-500/10`

export function ClockIcon({ className = 'h-[14px] w-[14px]' }: { className?: string }) {
    return (
        <svg className={`${className} shrink-0`} viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="1.5" />
            <path d="M8 5v3.5l2.5 1.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
    )
}

export function SteerIcon() {
    return (
        <svg viewBox="0 0 16 16" fill="none" className="h-3.5 w-3.5" aria-hidden="true">
            <path d="M9.5 1 3 9h3.8L6 15l6.5-8H8.7L9.5 1Z" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" />
        </svg>
    )
}

export function EditIcon() {
    return (
        <svg viewBox="0 0 16 16" fill="none" className="h-3.5 w-3.5" aria-hidden="true">
            <path
                d="M11.5 2.5a1.414 1.414 0 0 1 2 2L5 13H3v-2L11.5 2.5Z"
                stroke="currentColor"
                strokeWidth="1.4"
                strokeLinecap="round"
                strokeLinejoin="round"
            />
        </svg>
    )
}

export function CrossIcon() {
    return (
        <svg viewBox="0 0 16 16" fill="none" className="h-3.5 w-3.5" aria-hidden="true">
            <path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        </svg>
    )
}
