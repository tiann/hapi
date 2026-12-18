import { useState, type ReactNode } from 'react'
import { MutationObserver, useMutation, useQueryClient } from '@tanstack/react-query'
import { isLiveLifecycleState } from '@hapi/protocol'
import type { ApiClient } from '@/api/client'
import type { SessionSummary } from '@/types/api'
import { useTranslation } from '@/lib/use-translation'
import { getSessionProjectPath } from '@/lib/sessionProjectLabel'
import { useAddToast } from '@/lib/toast-context'
import { safeCopyToClipboard } from '@/lib/clipboard'
import { queryKeys } from '@/lib/query-keys'
import { usePlatform } from '@/hooks/usePlatform'
import { useLongPress } from '@/hooks/useLongPress'
import { useAnchoredMenu } from '@/hooks/useAnchoredMenu'
import { sessionArchiveMutationKey } from '@/hooks/mutations/useSessionActions'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { ArchiveIcon, CopyIcon, PlusIcon } from '@/components/icons'

// Same liveness the hub archive route accepts.
export function isArchivable(session: SessionSummary): boolean {
    return session.active || isLiveLifecycleState(session.metadata?.lifecycleState)
}

/**
 * Sidebar project-group header row with a right-click / long-press menu.
 * `sessions` is the whole project group (not just the filtered rows), so
 * "Archive all" also reaches rows floated into the pinned sections.
 */
export function ProjectGroupRow(props: {
    className: string
    directory: string
    /** Real, un-rewritten path for the long-press Copy Path action — see `SessionGroup.actionPath`. */
    actionPath: string
    displayName: string
    sessions: SessionSummary[]
    api: ApiClient | null
    onClick?: () => void
    expanded?: boolean
    onNewSession?: () => void
    children: ReactNode
}) {
    const { directory, actionPath, displayName, api, onClick, onNewSession } = props
    const { t } = useTranslation()
    const { haptic } = usePlatform()
    const addToast = useAddToast()
    const queryClient = useQueryClient()
    const [menuPoint, setMenuPoint] = useState<{ x: number; y: number } | null>(null)
    const [confirmOpen, setConfirmOpen] = useState(false)
    const liveSessions = props.sessions.filter(isArchivable)
    // `directory`/the group key is a heuristic that can false-merge unrelated
    // repositories (see resolveSessionGroupDirectory's docstring) — fine for
    // a cosmetic mis-grouping, not fine for silently archiving sessions from
    // a repo the operator never meant to touch. A real alias also produces
    // distinct recorded roots (that's what aliasing means), so distinct
    // roots cannot tell a true alias from a false merge — the code has no
    // way to know which this is. So don't try: list the real, un-rewritten
    // roots (the same source as actionPath, not the group key) as neutral
    // fact, never as a warning, and never blocking. A human reading two
    // paths can tell a legitimate alias from an unrelated repo instantly;
    // the dialog's job is only to put the facts in front of them.
    const archiveRoots = Array.from(new Set(liveSessions.map((s) => getSessionProjectPath(s.metadata) ?? 'Other'))).sort()
    const archiveRootsDetails = archiveRoots.length > 1
        ? t('dialog.archiveAll.rootsList', { roots: archiveRoots.map((root) => `• ${root}`).join('\n') })
        : undefined

    const closeMenu = () => setMenuPoint(null)
    const { menuRef, menuStyle } = useAnchoredMenu({
        isOpen: menuPoint !== null,
        onClose: closeMenu,
        anchorPoint: menuPoint ?? { x: 0, y: 0 },
        align: 'start'
    })
    // Touch long-press and right-click only; taps keep the row's native click.
    const { onTouchStart, onTouchMove, onTouchCancel, onContextMenu } = useLongPress({
        onLongPress: (point) => {
            haptic.impact('medium')
            setMenuPoint(point)
        }
    })

    const archiveAll = useMutation({
        mutationFn: async () => {
            if (!api) return
            // Per-session archive key so row spinners and the delete dialog's
            // waiting-for-archive guard see each request.
            const results = await Promise.allSettled(liveSessions.map((s) => {
                const observer = new MutationObserver(queryClient, {
                    mutationKey: sessionArchiveMutationKey(s.id),
                    mutationFn: () => api.archiveSession(s.id)
                })
                // Detach once settled so the mutation can be garbage-collected.
                return observer.mutate().finally(() => observer.reset())
            }))
            void queryClient.invalidateQueries({ queryKey: queryKeys.sessions })
            const failed = results.filter((r) => r.status === 'rejected').length
            if (failed > 0) {
                addToast({
                    title: t('dialog.archive.error'),
                    body: t('dialog.archiveAll.failed', { n: failed, total: results.length }),
                    sessionId: '',
                    url: ''
                })
            }
        }
    })

    const run = (action: () => void) => () => {
        closeMenu()
        action()
    }
    const itemClassName = 'flex w-full items-center gap-3 rounded-md py-2 pl-3 pr-[42px] text-left text-base transition-colors hover:bg-[var(--app-subtle-bg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)]'
    const iconClassName = 'h-[18px] w-[18px] text-[var(--app-hint)]'

    return (
        <>
            <div
                className={props.className}
                style={{ WebkitTouchCallout: 'none' }}
                title={directory}
                role="button"
                tabIndex={0}
                aria-expanded={props.expanded}
                aria-haspopup="menu"
                onClick={onClick && (() => { if (!menuPoint) onClick() })}
                onKeyDown={(event) => {
                    // Ignore keys bubbling from the copy / new-session buttons.
                    if (event.target !== event.currentTarget) return
                    const menuKey = event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')
                    if (!menuKey && event.key !== 'Enter' && event.key !== ' ') return
                    event.preventDefault()
                    if (menuKey || !onClick) {
                        const rect = event.currentTarget.getBoundingClientRect()
                        setMenuPoint({ x: rect.left, y: rect.bottom })
                    } else {
                        onClick()
                    }
                }}
                onTouchStart={(event) => {
                    // Copy / new-session buttons keep plain taps; no long-press there.
                    if (!(event.target as Element).closest('button')) onTouchStart(event)
                }}
                onTouchMove={onTouchMove}
                onTouchCancel={onTouchCancel}
                onContextMenu={onContextMenu}
            >
                {props.children}
            </div>

            {menuPoint ? (
                <div
                    ref={menuRef}
                    role="menu"
                    aria-label={displayName}
                    className="fixed z-50 box-border w-max max-w-[calc(100vw-16px)] rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] p-1 shadow-lg animate-menu-pop"
                    style={menuStyle}
                >
                    <button
                        type="button"
                        role="menuitem"
                        className={itemClassName}
                        onClick={run(() => {
                            safeCopyToClipboard(actionPath).then(
                                () => haptic.notification('success'),
                                () => haptic.notification('error')
                            )
                        })}
                    >
                        <CopyIcon className={iconClassName} />
                        {t('file.menu.copyPath')}
                    </button>
                    {onNewSession ? (
                        <button type="button" role="menuitem" className={itemClassName} onClick={run(onNewSession)}>
                            <PlusIcon className={iconClassName} />
                            {t('sessions.group.new')}
                        </button>
                    ) : null}
                    {api && liveSessions.length > 0 ? (
                        <button type="button" role="menuitem" className={itemClassName} onClick={run(() => setConfirmOpen(true))}>
                            <ArchiveIcon className={iconClassName} />
                            {t('sessions.group.archiveAll')}
                        </button>
                    ) : null}
                </div>
            ) : null}

            {confirmOpen ? (
                <ConfirmDialog
                    isOpen
                    onClose={() => setConfirmOpen(false)}
                    title={t('sessions.group.archiveAll')}
                    description={t('dialog.archiveAll.description', { n: liveSessions.length, name: displayName })}
                    details={archiveRootsDetails}
                    confirmLabel={t('dialog.archive.confirm')}
                    confirmingLabel={t('dialog.archive.confirming')}
                    onConfirm={archiveAll.mutateAsync}
                    isPending={archiveAll.isPending}
                    destructive
                />
            ) : null}
        </>
    )
}
