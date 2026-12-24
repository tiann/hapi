import type { ReactNode, Ref } from 'react'
import { cn } from '@/lib/utils'

type IconProps = {
    className?: string
    /** Lets a caller hand the SVG to a direct-DOM animation (e.g. the low-rate ticker). */
    ref?: Ref<SVGSVGElement>
}

function createIcon(paths: ReactNode, props: IconProps, strokeWidth = 1.5) {
    return (
        <svg
            ref={props.ref}
            className={cn('h-4 w-4', props.className)}
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth={strokeWidth}
            strokeLinecap="round"
            strokeLinejoin="round"
        >
            {paths}
        </svg>
    )
}

export function CloseIcon(props: IconProps) {
    return createIcon(
        <path d="M6 18 18 6M6 6l12 12" />,
        props,
        2
    )
}

export function ArrowLeftIcon(props: IconProps) {
    return createIcon(
        <path d="M19 12H5m7-7-7 7 7 7" />,
        props,
        2
    )
}

export function ArrowRightIcon(props: IconProps) {
    return createIcon(
        <path d="M5 12h14m-7-7 7 7-7 7" />,
        props,
        2
    )
}

export function MinusIcon(props: IconProps) {
    return createIcon(
        <path d="M5 12h14" />,
        props,
        2
    )
}

export function PlusIcon(props: IconProps) {
    return createIcon(
        <path d="M12 5v14M5 12h14" />,
        props,
        2
    )
}

/** Full-screen/expand corners icon. */
export function FullscreenIcon(props: IconProps) {
    return createIcon(
        <>
            <path d="M8 3H3v5" />
            <path d="m3 3 5 5" />
            <path d="M16 3h5v5" />
            <path d="m21 3-5 5" />
            <path d="M8 21H3v-5" />
            <path d="m3 21 5-5" />
            <path d="M16 21h5v-5" />
            <path d="m21 21-5-5" />
        </>,
        props
    )
}

/** Exit full-screen/restore corners icon. */
export function FullscreenExitIcon(props: IconProps) {
    return createIcon(
        <>
            <path d="M8 3v5H3" />
            <path d="M16 3v5h5" />
            <path d="M8 21v-5H3" />
            <path d="M16 21v-5h5" />
        </>,
        props
    )
}

export function ShareIcon(props: IconProps) {
    return createIcon(
        <path d="M9 8.25H7.5a2.25 2.25 0 0 0-2.25 2.25v9a2.25 2.25 0 0 0 2.25 2.25h9a2.25 2.25 0 0 0 2.25-2.25v-9a2.25 2.25 0 0 0-2.25-2.25H15m0-3-3-3m0 0-3 3m3-3v12" />,
        props
    )
}

export function PlusCircleIcon(props: IconProps) {
    return createIcon(
        <path d="M12 9v6m3-3H9m12 0a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z" />,
        props
    )
}

export function MinusCircleIcon(props: IconProps) {
    return createIcon(
        <path d="M15 12H9m12 0a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z" />,
        props
    )
}

export function CopyIcon(props: IconProps) {
    return createIcon(
        <>
            <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
            <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
        </>,
        props,
        2
    )
}

export function CheckIcon(props: IconProps) {
    return createIcon(
        <polyline points="20 6 9 17 4 12" />,
        props,
        2
    )
}

export function MarkAllReadIcon(props: IconProps) {
    return createIcon(
        <>
            <path d="m3 5 2 2 4-4" />
            <path d="M13 5h8" />
            <path d="m3 12 2 2 4-4" />
            <path d="M13 12h8" />
            <path d="m3 19 2 2 4-4" />
            <path d="M13 19h8" />
        </>,
        props,
        2
    )
}

export function InfoIcon(props: IconProps) {
    return createIcon(
        <>
            <circle cx="12" cy="12" r="9" />
            <path d="M12 11v5" />
            <path d="M12 8h.01" />
        </>,
        props,
        2
    )
}

export function ArchiveIcon(props: IconProps) {
    return createIcon(
        <>
            <rect width="20" height="5" x="2" y="3" rx="1" />
            <path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8" />
            <path d="M10 12h4" />
        </>,
        props,
        2
    )
}

export function PinOffIcon(props: IconProps) {
    return createIcon(
        <>
            <path d="M12 17v5" />
            <path d="M15 9.34V4h2V2H7.66" />
            <path d="M9 9v4l-2 2h8" />
            <path d="M5 17h12" />
            <path d="m2 2 20 20" />
        </>,
        props,
        2
    )
}

export function ForkIcon(props: IconProps) {
    return createIcon(
        <>
            <circle cx="6" cy="4" r="1.5" />
            <circle cx="18" cy="4" r="1.5" />
            <circle cx="18" cy="20" r="1.5" />
            <path d="M6 5.5v4.75A5.75 5.75 0 0 0 11.75 16H16.5" />
            <path d="M12 16a5.75 5.75 0 0 0 5.75-5.75V5.5" />
        </>,
        props,
        2
    )
}

export function RewindIcon(props: IconProps) {
    return createIcon(
        <>
            <path d="M3 12a9 9 0 1 0 3-6.7" />
            <polyline points="3 4 3 10 9 10" />
        </>,
        props,
        2
    )
}

export function RefreshIcon(props: IconProps) {
    return createIcon(
        <>
            <path d="M21 12a9 9 0 1 1-3-6.7" />
            <polyline points="21 3 21 9 15 9" />
        </>,
        props,
        2
    )
}

/** Composer schedule-send clock — circle + hands (matches ComposerButtons). */
export function ScheduleIcon(props: IconProps) {
    return createIcon(
        <>
            <circle cx="12" cy="12" r="9" />
            <polyline points="12 7 12 12 15.5 14" />
        </>,
        props,
        2
    )
}

/**
 * Power/standby mark — a stopped or archived session's presence badge. Drawn
 * heavier than the other icons (stroke 3.6 of 24) because it renders at 10px.
 */
export function StoppedBadgeIcon(props: IconProps) {
    return createIcon(
        <>
            <path d="M7.2 6.2a8.6 8.6 0 1 0 9.6 0" />
            <path d="M12 2v8.4" />
        </>,
        props,
        3.6
    )
}

/** Raised hand — a session waiting for permission approval. */
export function HandIcon(props: IconProps) {
    return createIcon(
        <>
            <path d="M18 11V6a2 2 0 0 0-2-2a2 2 0 0 0-2 2" />
            <path d="M14 10V4a2 2 0 0 0-2-2a2 2 0 0 0-2 2v2" />
            <path d="M10 10.5V6a2 2 0 0 0-2-2a2 2 0 0 0-2 2v8" />
            <path d="M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15" />
        </>,
        props,
        2
    )
}

/** Speech bubble — a session waiting for the user's reply. */
export function MessageIcon(props: IconProps) {
    return createIcon(
        <path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z" />,
        props,
        2
    )
}

/** Spinner spokes; callers add the spin animation and color. */
export function LoaderIcon(props: IconProps) {
    return createIcon(
        <>
            <line x1="12" y1="2" x2="12" y2="6" />
            <line x1="12" y1="18" x2="12" y2="22" />
            <line x1="4.93" y1="4.93" x2="7.76" y2="7.76" />
            <line x1="16.24" y1="16.24" x2="19.07" y2="19.07" />
            <line x1="2" y1="12" x2="6" y2="12" />
            <line x1="18" y1="12" x2="22" y2="12" />
            <line x1="4.93" y1="19.07" x2="7.76" y2="16.24" />
            <line x1="16.24" y1="7.76" x2="19.07" y2="4.93" />
        </>,
        props,
        2
    )
}

/** Word-wrap toggle — lines with a wrap-around arrow on the last line. */
export function WrapIcon(props: IconProps) {
    return createIcon(
        <>
            <path d="M3 6h18" />
            <path d="M3 12h13a3 3 0 0 1 0 6h-4" />
            <polyline points="15 15 12 18 15 21" />
            <path d="M3 18h4" />
        </>,
        props,
        2
    )
}
