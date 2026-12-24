import type { ReactNode } from 'react'
import { Link } from '@tanstack/react-router'

/** Links to the AI search settings, keeping the base path the app is hosted under. */
export function AiSearchSettingsLink(props: {
    children: ReactNode
    className?: string
    onClick?: () => void
}) {
    return (
        <Link
            to="/settings/general"
            hash="ai-search"
            onClick={props.onClick}
            className={`text-[var(--app-link)] underline underline-offset-2 ${props.className ?? ''}`}
        >
            {props.children}
        </Link>
    )
}
