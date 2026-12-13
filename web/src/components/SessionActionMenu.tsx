import { useCallback, useId, useLayoutEffect, useRef } from 'react'
import { useTranslation } from '@/lib/use-translation'
import { safeCopyToClipboard } from '@/lib/clipboard'
import { buildSessionReferenceText } from '@/lib/sessionReference'
import { usePlatform } from '@/hooks/usePlatform'
import { useAnchoredMenu } from '@/hooks/useAnchoredMenu'
import { ArchiveIcon, CheckIcon, CopyIcon, ForkIcon } from '@/components/icons'
import { buildSessionWindowPath } from '@/lib/sessionNavigation'
import { getSessionManualUnreadAt, sessionNeedsReadAction, markListedSessionSeen, markSessionUnread, useSessionLastSeenVersion } from '@/lib/sessionLastSeen'
import type { SessionSummary } from '@/types/api'

// Keep recovery instructions in the scrolling menu, including on touch screens.
function MenuHint({ id, text }: { id: string; text?: string }) {
    return text ? <p id={id} className="max-w-72 px-3 pb-2 text-sm leading-snug text-[var(--app-hint)]">{text}</p> : null
}

type ReadTarget = Pick<SessionSummary, 'id' | 'contentRevision' | 'readState'>

function ReadAction({ session, className, onClose }: { session: ReadTarget; className: string; onClose: () => void }) {
    const { t } = useTranslation()
    useSessionLastSeenVersion()
    const unread = sessionNeedsReadAction(session)
    const manual = getSessionManualUnreadAt(session.id, session.readState) !== null
    const actions = useRef(new Set<HTMLButtonElement>())
    const restoreFocus = useRef(false)
    const actionRef = useCallback((button: HTMLButtonElement | null) => {
        if (!button) return
        actions.current.add(button)
        return () => {
            if (document.activeElement === button) restoreFocus.current = true
            actions.current.delete(button)
        }
    }, [])
    useLayoutEffect(() => {
        if (restoreFocus.current && document.activeElement === document.body) {
            actions.current.values().next().value?.focus()
        }
        restoreFocus.current = false
    }, [unread, manual])
    const markUnread = () => { onClose(); markSessionUnread(session.id, session.readState) }
    const markRead = () => { onClose(); markListedSessionSeen(session) }
    return (
        <>
            {unread && <button ref={actionRef} type="button" role="menuitem" className={className} onClick={markRead}>
                <CheckIcon className="text-[var(--app-hint)]" />
                {t('session.action.markRead')}
            </button>}
            {!manual && <button ref={actionRef} type="button" role="menuitem" className={className} onClick={markUnread}>
                <UnreadIcon className="text-[var(--app-hint)]" />
                {t('session.action.markUnread')}
            </button>}
        </>
    )
}

export type SessionActionMenuLinkedPr = {
    /** Chip glyph (emoji / `PR` / `?`) — leading the status explanation. */
    glyph: string
    /** Status line without glyph: `owner/repo#N · status · …` */
    detail: string
    href: string
}

type SessionActionMenuProps = {
    isOpen: boolean
    onClose: () => void
    sessionId: string
    sessionTitle: string
    sessionActive: boolean
    canArchive?: boolean
    onRename: () => void
    onLinkPr?: () => void
    /** When linked, shown at the top of the long-press / more menu. */
    linkedPr?: SessionActionMenuLinkedPr | null
    sessionPinned?: boolean
    sessionGlobalPinned?: boolean
    onSetPinMode?: (mode: 'none' | 'project' | 'global') => void
    onExport?: () => void
    readTarget?: ReadTarget
    /** Present only when the hub has a translation provider configured. */
    onToggleTranslateInput?: () => void
    translateInputEnabled?: boolean
    /** View toggles surfaced in the kebab when the header hides them on narrow viewports (F5 §8.5). */
    onToggleFiles?: () => void
    filesActive?: boolean
    onToggleOutline?: () => void
    outlineActive?: boolean
    onForkSession?: () => void
    forkDisabledReason?: string
    /** #1717: present only when the session currently reads as blocked. */
    onMarkUnblocked?: () => void
    onSyncCodex?: () => void
    onSyncPi?: () => void
    onArchive: () => void
    /** Present on a group leader whose group still has sessions to archive. */
    onDissolveGroup?: () => void
    onReopen?: () => void
    reopenDisabledReason?: string
    /** Soft-fail tip when reopen is allowed but chat-store probe could not verify. */
    reopenHint?: string
    onDelete: () => void
    anchorPoint: { x: number; y: number }
    menuId?: string
}

function EditIcon(props: { className?: string }) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={props.className}
        >
            <path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" />
            <path d="m15 5 4 4" />
        </svg>
    )
}

function FilesIcon(props: { className?: string }) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={props.className}
        >
            <path d="M14 2H7a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" />
            <path d="M14 2v6h6" />
        </svg>
    )
}

function OutlineIcon(props: { className?: string }) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={props.className}
        >
            <path d="M8 6h13" />
            <path d="M8 12h13" />
            <path d="M8 18h13" />
            <path d="M3 6h.01" />
            <path d="M3 12h.01" />
            <path d="M3 18h.01" />
        </svg>
    )
}

function UnreadIcon(props: { className?: string }) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            className={props.className}
        >
            <circle cx="12" cy="12" r="4" fill="currentColor" />
        </svg>
    )
}

function TranslateIcon(props: { className?: string }) {
    return (
        <svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24"
            fill="none" stroke="currentColor" strokeWidth="2"
            strokeLinecap="round" strokeLinejoin="round" className={props.className}>
            <path d="m5 8 6 6" />
            <path d="m4 14 6-6 2-3" />
            <path d="M2 5h12" />
            <path d="M7 2h1" />
            <path d="m22 22-5-10-5 10" />
            <path d="M14 18h6" />
        </svg>
    )
}

function PinIcon(props: { className?: string; filled?: boolean }) {
    return (
        <svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24"
            fill={props.filled ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="2"
            strokeLinecap="round" strokeLinejoin="round" className={props.className}>
            <path d="M12 17v5" />
            <path d="M5 17h14" />
            <path d="M7 4V2h10v2l-2 5v4l2 2H7l2-2V9Z" />
        </svg>
    )
}

function DownloadIcon(props: { className?: string }) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={props.className}
        >
            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
            <polyline points="7 10 12 15 17 10" />
            <line x1="12" x2="12" y1="15" y2="3" />
        </svg>
    )
}

function ReopenIcon(props: { className?: string }) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={props.className}
        >
            <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
            <path d="M3 3v5h5" />
        </svg>
    )
}

function SyncIcon(props: { className?: string }) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={props.className}
        >
            <path d="M3 12a9 9 0 0 1 15-6.7L21 8" />
            <path d="M21 3v5h-5" />
            <path d="M21 12a9 9 0 0 1-15 6.7L3 16" />
            <path d="M3 21v-5h5" />
        </svg>
    )
}

function TrashIcon(props: { className?: string }) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={props.className}
        >
            <path d="M3 6h18" />
            <path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6" />
            <path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2" />
            <line x1="10" x2="10" y1="11" y2="17" />
            <line x1="14" x2="14" y1="11" y2="17" />
        </svg>
    )
}

function OpenWindowIcon(props: { className?: string }) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={props.className}
        >
            <rect x="3" y="7" width="13" height="13" rx="2" />
            <rect x="8" y="3" width="13" height="13" rx="2" fill="var(--app-bg)" />
        </svg>
    )
}

export function SessionActionMenu(props: SessionActionMenuProps) {
    const { t } = useTranslation()
    const { haptic, isTelegram } = usePlatform()
    const {
        isOpen,
        onClose,
        sessionId,
        sessionTitle,
        sessionActive,
        canArchive = sessionActive,
        onRename,
        onLinkPr,
        linkedPr,
        sessionPinned = false,
        sessionGlobalPinned = false,
        onSetPinMode,
        onExport,
        readTarget,
        onToggleTranslateInput,
        translateInputEnabled = false,
        onToggleFiles,
        filesActive = false,
        onToggleOutline,
        outlineActive = false,
        onForkSession,
        forkDisabledReason,
        onMarkUnblocked,
        onSyncCodex,
        onSyncPi,
        onArchive,
        onDissolveGroup,
        onReopen,
        reopenDisabledReason,
        reopenHint,
        onDelete,
        anchorPoint,
        menuId
    } = props
    const { menuRef, menuStyle } = useAnchoredMenu({ isOpen, onClose, anchorPoint })
    const internalId = useId()
    const resolvedMenuId = menuId ?? `session-action-menu-${internalId}`
    const headingId = `${resolvedMenuId}-heading`

    const handleRename = () => {
        onClose()
        onRename()
    }

    const handleLinkPr = () => {
        onClose()
        onLinkPr?.()
    }

    const handleCopyReference = async () => {
        onClose()
        try {
            await safeCopyToClipboard(buildSessionReferenceText(sessionTitle, sessionId))
            haptic.notification('success')
        } catch {
            haptic.notification('error')
        }
    }

    const handleSetPinMode = (mode: 'none' | 'project' | 'global') => {
        onClose()
        onSetPinMode?.(mode)
    }

    const handleArchive = () => {
        onClose()
        onArchive()
    }

    const handleDissolveGroup = () => {
        onClose()
        onDissolveGroup?.()
    }

    const handleReopen = () => {
        onClose()
        onReopen?.()
    }

    const handleExport = () => {
        onClose()
        onExport?.()
    }

    const handleToggleTranslateInput = () => {
        onClose()
        onToggleTranslateInput?.()
    }

    const handleToggleFiles = () => {
        onClose()
        onToggleFiles?.()
    }

    const handleToggleOutline = () => {
        onClose()
        onToggleOutline?.()
    }

    const handleForkSession = () => {
        onClose()
        onForkSession?.()
    }

    const handleMarkUnblocked = () => {
        onClose()
        onMarkUnblocked?.()
    }

    const handleSyncCodex = () => {
        onClose()
        onSyncCodex?.()
    }

    const handleSyncPi = () => {
        onClose()
        onSyncPi?.()
    }

    const handleDelete = () => {
        onClose()
        onDelete()
    }

    if (!isOpen) return null

    // The left text inset includes the icon and gap; mirror it on the right so
    // the text-to-border distance is symmetric without counting the icon twice.
    const baseItemClassName =
        'flex w-full items-center gap-3 rounded-md py-2 pl-3 pr-[42px] text-left text-base transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)]'

    const linkedPrHeadingId = `${resolvedMenuId}-linked-pr`

    return (
        <div
            ref={menuRef}
            // Shares `data-session-id` with the row button it belongs to
            // (SessionList.tsx): this menu renders as the button's SIBLING,
            // not its descendant — it needs `position: fixed` to escape
            // the row's own overflow clipping — so a focus-containment
            // check keyed on the row button alone misses focus that moves
            // in here (#1717 cold-review round 36).
            data-session-id={sessionId}
            className="fixed z-50 box-border w-max max-w-[calc(100vw-16px)] max-h-[calc(100dvh-env(safe-area-inset-top)-env(safe-area-inset-bottom)-16px)] overflow-y-auto rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] p-1 shadow-lg animate-menu-pop"
            style={menuStyle}
        >
            {linkedPr ? (
                <div
                    id={linkedPrHeadingId}
                    className="border-b border-[var(--app-border)] px-3 py-2"
                    data-testid="session-action-menu-linked-pr"
                >
                    <div className="text-[10px] font-semibold uppercase tracking-wide text-[var(--app-hint)]">
                        {t('session.menu.linkedPr')}
                    </div>
                    <a
                        href={linkedPr.href}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="mt-1 flex items-start gap-2 whitespace-normal text-sm font-medium leading-snug text-[var(--app-link)] hover:underline"
                        onClick={onClose}
                    >
                        <span className="shrink-0 text-base leading-snug" aria-hidden="true">
                            {linkedPr.glyph}
                        </span>
                        <span className="min-w-0">{linkedPr.detail}</span>
                    </a>
                </div>
            ) : null}
            <div
                id={headingId}
                className="px-3 py-1.5 text-[10px] font-semibold uppercase tracking-wide text-[var(--app-hint)]"
            >
                {t('session.more')}
            </div>
            <div
                id={resolvedMenuId}
                role="menu"
                aria-labelledby={headingId}
                className="flex flex-col gap-1"
            >
                <button
                    type="button"
                    role="menuitem"
                    className={`${baseItemClassName} hover:bg-[var(--app-subtle-bg)]`}
                    onClick={handleRename}
                >
                    <EditIcon className="text-[var(--app-hint)]" />
                    {t('session.action.rename')}
                </button>

                {onLinkPr ? (
                    <button
                        type="button"
                        role="menuitem"
                        className={`${baseItemClassName} hover:bg-[var(--app-subtle-bg)]`}
                        onClick={handleLinkPr}
                    >
                        <EditIcon className="text-[var(--app-hint)]" />
                        {t('session.menu.linkPr')}
                    </button>
                ) : null}

                <button
                    type="button"
                    role="menuitem"
                    className={`${baseItemClassName} hover:bg-[var(--app-subtle-bg)]`}
                    onClick={() => void handleCopyReference()}
                >
                    <CopyIcon className="h-[18px] w-[18px] text-[var(--app-hint)]" />
                    {t('session.action.copyReference')}
                </button>

                {onForkSession || forkDisabledReason ? (
                    <>
                        <button
                            type="button"
                            role="menuitem"
                            aria-disabled={forkDisabledReason ? true : undefined}
                            aria-describedby={forkDisabledReason ? `${resolvedMenuId}-fork-hint` : undefined}
                            className={`${baseItemClassName} ${forkDisabledReason
                                ? 'cursor-not-allowed opacity-50'
                                : 'hover:bg-[var(--app-subtle-bg)]'}`}
                            onClick={forkDisabledReason ? undefined : handleForkSession}
                        >
                            <ForkIcon className="h-[18px] w-[18px] text-[var(--app-hint)]" />
                            {t('session.action.fork')}
                        </button>
                        <MenuHint id={`${resolvedMenuId}-fork-hint`} text={forkDisabledReason} />
                    </>
                ) : null}

                {!isTelegram ? (
                    <a
                        href={buildSessionWindowPath(sessionId)}
                        target="_blank"
                        rel="noopener noreferrer"
                        role="menuitem"
                        className={`${baseItemClassName} hidden split:flex hover:bg-[var(--app-subtle-bg)]`}
                        onClick={onClose}
                    >
                        <OpenWindowIcon className="text-[var(--app-hint)]" />
                        {t('session.action.openSeparateWindow')}
                    </a>
                ) : null}

                {onMarkUnblocked ? (
                    <button
                        type="button"
                        role="menuitem"
                        data-testid="session-action-mark-unblocked"
                        className={`${baseItemClassName} hover:bg-[var(--app-subtle-bg)]`}
                        onClick={handleMarkUnblocked}
                    >
                        <span
                            aria-hidden="true"
                            className="inline-flex h-[18px] w-[18px] items-center justify-center text-[var(--app-badge-warning-text)]"
                        >
                            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" className="h-3.5 w-3.5">
                                <path d="M4 21V4h13l-2 4 2 4H4" />
                            </svg>
                        </span>
                        {t('session.action.markUnblocked')}
                    </button>
                ) : null}

                {readTarget ? <ReadAction session={readTarget} onClose={onClose}
                    className={`${baseItemClassName} hover:bg-[var(--app-subtle-bg)]`} /> : null}

                {onToggleFiles ? (
                    <button
                        type="button"
                        role="menuitemcheckbox"
                        aria-checked={filesActive}
                        className={`${baseItemClassName} hover:bg-[var(--app-subtle-bg)]`}
                        onClick={handleToggleFiles}
                    >
                        <FilesIcon className={filesActive ? 'text-[var(--app-link)]' : 'text-[var(--app-hint)]'} />
                        {t(filesActive ? 'session.view.returnToChat' : 'session.title')}
                    </button>
                ) : null}

                {onToggleOutline ? (
                    <button
                        type="button"
                        role="menuitemcheckbox"
                        aria-checked={outlineActive}
                        className={`${baseItemClassName} hover:bg-[var(--app-subtle-bg)]`}
                        onClick={handleToggleOutline}
                    >
                        <OutlineIcon className={outlineActive ? 'text-[var(--app-link)]' : 'text-[var(--app-hint)]'} />
                        {t(outlineActive ? 'session.outline.close' : 'session.outline.open')}
                    </button>
                ) : null}

                {onToggleTranslateInput ? (
                    <button
                        type="button"
                        role="menuitemcheckbox"
                        aria-checked={translateInputEnabled}
                        className={`${baseItemClassName} hover:bg-[var(--app-subtle-bg)]`}
                        onClick={handleToggleTranslateInput}
                    >
                        <TranslateIcon className={translateInputEnabled ? 'text-[var(--app-link)]' : 'text-[var(--app-hint)]'} />
                        {t(translateInputEnabled ? 'session.action.translateInputOff' : 'session.action.translateInputOn')}
                    </button>
                ) : null}

                {onSetPinMode ? (
                    <>
                        <button
                            type="button"
                            role="menuitem"
                            className={`${baseItemClassName} hover:bg-[var(--app-subtle-bg)]`}
                            onClick={() => handleSetPinMode(sessionPinned ? 'none' : 'project')}
                        >
                            <PinIcon filled={sessionPinned} className="text-[var(--app-hint)]" />
                            {t(sessionPinned ? 'session.action.unpinProject' : 'session.action.pinProject')}
                        </button>
                        <button
                            type="button"
                            role="menuitem"
                            className={`${baseItemClassName} hover:bg-[var(--app-subtle-bg)]`}
                            onClick={() => handleSetPinMode(sessionGlobalPinned ? 'none' : 'global')}
                        >
                            <PinIcon filled={sessionGlobalPinned} className="text-[var(--app-hint)]" />
                            {t(sessionGlobalPinned ? 'session.action.unpinGlobal' : 'session.action.pinGlobal')}
                        </button>
                    </>
                ) : null}

                {onExport ? (
                    <button
                        type="button"
                        role="menuitem"
                        className={`${baseItemClassName} hover:bg-[var(--app-subtle-bg)]`}
                        onClick={handleExport}
                    >
                        <DownloadIcon className="text-[var(--app-hint)]" />
                        {t('session.action.export')}
                    </button>
                ) : null}

                {onSyncCodex ? (
                    <button
                        type="button"
                        role="menuitem"
                        className={`${baseItemClassName} hover:bg-[var(--app-subtle-bg)]`}
                        onClick={handleSyncCodex}
                    >
                        <SyncIcon className="text-[var(--app-hint)]" />
                        {t('session.action.syncCodex')}
                    </button>
                ) : null}

                {onSyncPi ? (
                    <button
                        type="button"
                        role="menuitem"
                        className={`${baseItemClassName} hover:bg-[var(--app-subtle-bg)]`}
                        onClick={handleSyncPi}
                    >
                        <SyncIcon className="text-[var(--app-hint)]" />
                        {t('session.action.syncPi')}
                    </button>
                ) : null}

                {onDissolveGroup ? (
                    <button
                        type="button"
                        role="menuitem"
                        className={`${baseItemClassName} text-red-500 hover:bg-red-500/10`}
                        onClick={handleDissolveGroup}
                    >
                        <ArchiveIcon className="h-[18px] w-[18px] text-red-500" />
                        {t('sessions.members.dissolve')}
                    </button>
                ) : null}
                {canArchive ? (
                    <button
                        type="button"
                        role="menuitem"
                        className={`${baseItemClassName} text-red-500 hover:bg-red-500/10`}
                        onClick={handleArchive}
                    >
                        <ArchiveIcon className="h-[18px] w-[18px] text-red-500" />
                        {t('session.action.archive')}
                    </button>
                ) : null}
                {!sessionActive && (
                    <>
                        {onReopen || reopenDisabledReason || reopenHint ? (
                            <>
                                <button
                                    type="button"
                                    role="menuitem"
                                    aria-disabled={reopenDisabledReason ? true : undefined}
                                    aria-describedby={
                                        reopenDisabledReason || reopenHint
                                            ? `${resolvedMenuId}-reopen-hint`
                                            : undefined
                                    }
                                    className={`${baseItemClassName} ${reopenDisabledReason
                                        ? 'cursor-not-allowed opacity-50'
                                        : 'hover:bg-[var(--app-subtle-bg)]'}`}
                                    onClick={reopenDisabledReason ? undefined : handleReopen}
                                >
                                    <ReopenIcon className="text-[var(--app-hint)]" />
                                    {t('session.action.reopen')}
                                </button>
                                <MenuHint id={`${resolvedMenuId}-reopen-hint`} text={reopenDisabledReason ?? reopenHint} />
                            </>
                        ) : null}
                        <button
                            type="button"
                            role="menuitem"
                            className={`${baseItemClassName} text-red-500 hover:bg-red-500/10`}
                            onClick={handleDelete}
                        >
                            <TrashIcon className="text-red-500" />
                            {t('session.action.delete')}
                        </button>
                    </>
                )}
            </div>
        </div>
    )
}
