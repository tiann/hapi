import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { I18nProvider } from '@/lib/i18n-context'
import { followSessionTail, getSessionLastSeenAt, observeSessionReadStates } from '@/lib/sessionLastSeen'
import { SessionActionMenu } from '@/components/SessionActionMenu'
import { SESSION_REFERENCE_STEER_SUFFIX } from '@hapi/protocol/sessionCitation'

const platformState = vi.hoisted(() => ({ isTelegram: false }))

vi.mock('@/hooks/usePlatform', () => ({
    usePlatform: () => ({
        isTelegram: platformState.isTelegram,
        haptic: { notification: vi.fn(), impact: vi.fn() },
    }),
}))

afterEach(() => cleanup())

function renderMenu(overrides: Partial<React.ComponentProps<typeof SessionActionMenu>> = {}) {
    const defaults: React.ComponentProps<typeof SessionActionMenu> = {
        isOpen: true,
        onClose: vi.fn(),
        sessionId: 'sess-123',
        sessionTitle: 'Test session',
        sessionActive: false,
        onRename: vi.fn(),
        onArchive: vi.fn(),
        onReopen: vi.fn(),
        onDelete: vi.fn(),
        anchorPoint: { x: 0, y: 0 },
    }
    const merged = { ...defaults, ...overrides }
    return {
        ...render(
            <I18nProvider>
                <SessionActionMenu {...merged} />
            </I18nProvider>
        ),
        props: merged
    }
}

beforeEach(() => {
    vi.clearAllMocks()
    platformState.isTelegram = false
})

it('offers archive on a disconnected live lifecycle without hiding inactive-row actions', () => {
    const { props } = renderMenu({ sessionActive: false, canArchive: true })
    expect(screen.getByRole('menuitem', { name: 'Reopen' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Archive' }))
    expect(props.onArchive).toHaveBeenCalledOnce()
})

describe('SessionActionMenu - Pin action', () => {
    it('renders project and global pin actions', () => {
        const onSetPinMode = vi.fn()
        const { rerender } = renderMenu({ onSetPinMode, sessionPinned: false, sessionGlobalPinned: false })

        fireEvent.click(screen.getByRole('menuitem', { name: 'Pin in project' }))
        expect(onSetPinMode).toHaveBeenCalledWith('project')

        fireEvent.click(screen.getByRole('menuitem', { name: 'Pin globally' }))
        expect(onSetPinMode).toHaveBeenCalledWith('global')

        rerender(
            <I18nProvider>
                <SessionActionMenu
                    isOpen={true}
                    onClose={vi.fn()}
                    sessionId="session-1"
                    sessionTitle="Session 1"
                    sessionActive={false}
                    sessionPinned={true}
                    sessionGlobalPinned={true}
                    onSetPinMode={onSetPinMode}
                    onRename={vi.fn()}
                    onArchive={vi.fn()}
                    onDelete={vi.fn()}
                    anchorPoint={{ x: 0, y: 0 }}
                />
            </I18nProvider>
        )
        expect(screen.getByRole('menuitem', { name: 'Unpin from project' })).toBeInTheDocument()
        expect(screen.getByRole('menuitem', { name: 'Unpin globally' })).toBeInTheDocument()
    })
})

describe('SessionActionMenu - Mark unread action', () => {
    it('can mark one unread session read and reverse that choice', () => {
        const onClose = vi.fn()
        renderMenu({ readTarget: { id: 'read-toggle', contentRevision: 7 }, onClose })
        fireEvent.click(screen.getByRole('menuitem', { name: 'Mark as read' }))
        fireEvent.click(screen.getByRole('menuitem', { name: 'Mark as unread' }))
        expect(screen.getByRole('menuitem', { name: 'Mark as read' })).toBeInTheDocument()
        expect(onClose).toHaveBeenCalledTimes(2)
    })

    it('offers an explicit read even while a followed tail suppresses the ordinary dot', () => {
        const release = followSessionTail('suppressed')
        try {
            renderMenu({ readTarget: { id: 'suppressed', contentRevision: 7 } })
            expect(screen.getByRole('menuitem', { name: 'Mark as unread' })).toBeInTheDocument()
            fireEvent.click(screen.getByRole('menuitem', { name: 'Mark as read' }))
            expect(getSessionLastSeenAt('suppressed')).toBe(7)
        } finally { release() }
    })

    it.each(['Mark as read', 'Mark as unread', 'Rename'])('preserves menu focus on a remote acknowledgement: %s', focused => {
        const id = 'focus-' + focused
        renderMenu({ readTarget: { id, contentRevision: 2 } })
        screen.getByRole('menuitem', { name: focused }).focus()
        act(() => observeSessionReadStates([{ id, readState: { version: 1, readRevision: 2, manualUnread: false } }]))
        expect(screen.getByRole('menuitem', { name: focused === 'Rename' ? 'Rename' : 'Mark as unread' })).toHaveFocus()
    })

    it('does not reinterpret a pending click as the opposite action after remote acknowledgement', () => {
        const id = 'read-during-press'
        const onClose = vi.fn()
        renderMenu({ readTarget: { id, contentRevision: 3 }, onClose })
        const pressed = screen.getByRole('menuitem', { name: 'Mark as read' })
        fireEvent.pointerDown(pressed)
        act(() => observeSessionReadStates([{ id, readState: { version: 1, readRevision: 3, manualUnread: false } }]))
        expect(pressed).not.toBeInTheDocument()
        fireEvent.pointerUp(screen.getByRole('menuitem', { name: 'Mark as unread' }))
        expect(onClose).not.toHaveBeenCalled()
    })

    it('does not render the action when no handler is provided', () => {
        renderMenu()

        expect(screen.queryByRole('menuitem', { name: 'Mark as unread' })).toBeNull()
    })
})

describe('SessionActionMenu - positioning', () => {
    it('repositions when an open menu gains a read action at the bottom edge', () => {
        let reflow!: () => void
        vi.stubGlobal('ResizeObserver', class {
            constructor(callback: () => void) { reflow = callback }
            observe() {}
            disconnect() {}
        })
        const height = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(160)
        try {
            const anchorPoint = { x: 160, y: window.innerHeight - 20 }
            const { props, rerender } = renderMenu({ anchorPoint, readTarget: { id: 'growing-menu', contentRevision: 0 } })
            const menu = screen.getByRole('menu').parentElement!
            expect(menu.style.top).toContain(`${anchorPoint.y - 168}px`)
            height.mockReturnValue(200)
            rerender(<I18nProvider><SessionActionMenu {...props} readTarget={{ id: 'growing-menu', contentRevision: 1 }} /></I18nProvider>)
            expect(screen.getByRole('menuitem', { name: 'Mark as read' })).toBeInTheDocument()
            act(() => reflow())
            expect(menu.style.top).toContain(`${anchorPoint.y - 208}px`)
        } finally { height.mockRestore(); vi.unstubAllGlobals() }
    })

    it('centers the menu on the supplied anchor', () => {
        const originalInnerWidth = window.innerWidth
        Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 })
        const height = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(320)
        const width = vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(240)

        try {
            renderMenu({ anchorPoint: { x: 160, y: 100 } })

            const menu = screen.getByRole('menu').parentElement
            expect(menu).toHaveClass('w-max')
            expect(menu).toHaveStyle({ left: '40px' })
            expect(screen.getAllByRole('menuitem')[0]).toHaveClass('pl-3', 'pr-[42px]')
        } finally {
            height.mockRestore()
            width.mockRestore()
            Object.defineProperty(window, 'innerWidth', { configurable: true, value: originalInnerWidth })
        }
    })

    it('clamps the trigger-centered menu at the viewport edge', () => {
        const originalInnerWidth = window.innerWidth
        Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 })
        const height = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(320)
        const width = vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(240)

        try {
            renderMenu({ anchorPoint: { x: 100, y: 100 } })

            expect(screen.getByRole('menu').parentElement).toHaveStyle({ left: '8px' })
        } finally {
            height.mockRestore()
            width.mockRestore()
            Object.defineProperty(window, 'innerWidth', { configurable: true, value: originalInnerWidth })
        }
    })
})

describe('SessionActionMenu - Reopen action', () => {
    it('renders the Reopen item on inactive sessions when onReopen is provided', () => {
        renderMenu({ sessionActive: false })

        expect(screen.getByRole('menuitem', { name: /Reopen/ })).toBeInTheDocument()
    })

    it('does not render the Reopen item on active sessions', () => {
        renderMenu({ sessionActive: true })

        expect(screen.queryByRole('menuitem', { name: /Reopen/ })).toBeNull()
    })

    it('does not render the Reopen item when onReopen is omitted (back-compat)', () => {
        renderMenu({ sessionActive: false, onReopen: undefined })

        expect(screen.queryByRole('menuitem', { name: /Reopen/ })).toBeNull()
        // Delete item is still present for inactive sessions.
        expect(screen.getByRole('menuitem', { name: /Delete/ })).toBeInTheDocument()
    })

    it('renders a disabled Reopen item with an explanation when resume data is missing', () => {
        const onClose = vi.fn()
        renderMenu({
            sessionActive: false,
            onReopen: undefined,
            reopenDisabledReason: 'Cursor chat data is no longer available on this machine.',
            onClose,
        })

        const reopen = screen.getByRole('menuitem', { name: /Reopen/ })
        expect(reopen).toHaveAttribute('aria-disabled', 'true')
        expect(reopen).toHaveAccessibleDescription('Cursor chat data is no longer available on this machine.')

        fireEvent.click(reopen)
        expect(onClose).not.toHaveBeenCalled()
    })

    it('keeps Reopen enabled with a soft-fail hint when probe is unverified', () => {
        const onReopen = vi.fn()
        renderMenu({
            sessionActive: false,
            onReopen,
            reopenHint: 'Could not verify Cursor chat data (runner may be outdated).',
        })

        const reopen = screen.getByRole('menuitem', { name: /Reopen/ })
        expect(reopen).not.toHaveAttribute('aria-disabled', 'true')
        expect(reopen).toHaveAccessibleDescription('Could not verify Cursor chat data (runner may be outdated).')

        fireEvent.click(reopen)
        expect(onReopen).toHaveBeenCalledTimes(1)
    })

    it('fires onReopen and closes the menu when the Reopen item is clicked', () => {
        const onReopen = vi.fn()
        const onClose = vi.fn()
        renderMenu({ sessionActive: false, onReopen, onClose })

        fireEvent.click(screen.getByRole('menuitem', { name: /Reopen/ }))

        expect(onReopen).toHaveBeenCalledTimes(1)
        expect(onClose).toHaveBeenCalledTimes(1)
    })

    it('renders Reopen alongside Delete for inactive sessions', () => {
        renderMenu({ sessionActive: false })

        expect(screen.getByRole('menuitem', { name: /Reopen/ })).toBeInTheDocument()
        expect(screen.getByRole('menuitem', { name: /Delete/ })).toBeInTheDocument()
        // Archive should not show up for inactive sessions (it is the active-session destructive).
        expect(screen.queryByRole('menuitem', { name: /Archive/ })).toBeNull()
    })
})

describe('SessionActionMenu - Codex sync action', () => {
    it('renders Sync session only when a Codex handler is provided', () => {
        const { rerender } = renderMenu({ onSyncCodex: undefined })

        expect(screen.queryByRole('menuitem', { name: /Sync session/ })).toBeNull()

        rerender(
            <I18nProvider>
                <SessionActionMenu
                    isOpen={true}
                    onClose={vi.fn()}
                    sessionId="sess-123"
                    sessionTitle="Test session"
                    sessionActive={false}
                    onRename={vi.fn()}
                    onExport={vi.fn()}
                    onSyncCodex={vi.fn()}
                    onArchive={vi.fn()}
                    onReopen={vi.fn()}
                    onDelete={vi.fn()}
                    anchorPoint={{ x: 0, y: 0 }}
                />
            </I18nProvider>
        )

        expect(screen.getByRole('menuitem', { name: /Sync session/ })).toBeInTheDocument()
    })

    it('fires onSyncCodex and closes the menu when clicked', () => {
        const onSyncCodex = vi.fn()
        const onClose = vi.fn()
        renderMenu({ onSyncCodex, onClose })

        fireEvent.click(screen.getByRole('menuitem', { name: /Sync session/ }))

        expect(onSyncCodex).toHaveBeenCalledTimes(1)
        expect(onClose).toHaveBeenCalledTimes(1)
    })
})

describe('SessionActionMenu - Pi sync action', () => {
    it('renders, fires, and closes Sync session when a Pi handler is provided', () => {
        const onSyncPi = vi.fn()
        const onClose = vi.fn()
        renderMenu({ onSyncPi, onClose })

        fireEvent.click(screen.getByRole('menuitem', { name: /Sync session/ }))

        expect(onSyncPi).toHaveBeenCalledOnce()
        expect(onClose).toHaveBeenCalledOnce()
    })

    it('hides Sync session when no Pi handler is provided', () => {
        renderMenu({ onSyncPi: undefined })
        expect(screen.queryByRole('menuitem', { name: /Sync session/ })).toBeNull()
    })
})

describe('SessionActionMenu - Copy reference action', () => {
    it('renders the Copy reference item', () => {
        renderMenu()

        expect(screen.getByRole('menuitem', { name: /Copy reference/ })).toBeInTheDocument()
    })

    it('copies a session citation and closes the menu when Copy reference is clicked', async () => {
        const writeText = vi.fn().mockResolvedValue(undefined)
        Object.defineProperty(navigator, 'clipboard', {
            value: { writeText },
            configurable: true,
        })

        const onClose = vi.fn()
        renderMenu({
            sessionId: 'abc-def',
            sessionTitle: 'upstream issue/pr discovery',
            onClose,
        })

        fireEvent.click(screen.getByRole('menuitem', { name: /Copy reference/ }))

        expect(onClose).toHaveBeenCalledTimes(1)
        await vi.waitFor(() => {
            expect(writeText).toHaveBeenCalledWith(
                `See session "upstream issue/pr discovery" (/sessions/abc-def) for context.${SESSION_REFERENCE_STEER_SUFFIX}`
            )
        })
    })
})

describe('SessionActionMenu - Linked PR header', () => {
    it('shows linked PR detail above More actions when linkedPr is set', () => {
        renderMenu({
            linkedPr: {
                glyph: '⚠️',
                detail: 'tiann/hapi#1163 · ready to merge',
                href: 'https://github.com/tiann/hapi/pull/1163',
            },
        })

        const block = screen.getByTestId('session-action-menu-linked-pr')
        expect(block).toHaveTextContent('Linked pull request')
        expect(block).toHaveTextContent('⚠️')
        expect(block).toHaveTextContent('tiann/hapi#1163 · ready to merge')
        expect(screen.getByRole('link', { name: /tiann\/hapi#1163/ })).toHaveAttribute(
            'href',
            'https://github.com/tiann/hapi/pull/1163'
        )
    })

    it('omits the linked PR block when linkedPr is absent', () => {
        renderMenu()
        expect(screen.queryByTestId('session-action-menu-linked-pr')).not.toBeInTheDocument()
    })
})

describe('SessionActionMenu - Fork session action', () => {
    it('places Fork session immediately after Copy reference', () => {
        renderMenu({ onForkSession: vi.fn() })
        const items = screen.getAllByRole('menuitem')
        const copyIndex = items.findIndex((item) => item.textContent?.includes('Copy reference'))
        expect(copyIndex).toBeGreaterThanOrEqual(0)
        expect(items[copyIndex + 1]).toHaveTextContent('Fork session')
    })

    it('fires the fork handler and closes the menu', () => {
        const onForkSession = vi.fn()
        const onClose = vi.fn()
        renderMenu({ onForkSession, onClose })
        fireEvent.click(screen.getByRole('menuitem', { name: 'Fork session' }))
        expect(onForkSession).toHaveBeenCalledOnce()
        expect(onClose).toHaveBeenCalledOnce()
    })

    it('keeps the action visible but disabled while its reason applies', () => {
        const onForkSession = vi.fn()
        renderMenu({ onForkSession, forkDisabledReason: 'Finish the current turn first.' })
        const item = screen.getByRole('menuitem', { name: 'Fork session' })
        expect(item).toHaveAttribute('aria-disabled', 'true')
        fireEvent.click(item)
        expect(onForkSession).not.toHaveBeenCalled()
    })
})

describe('SessionActionMenu - separate window action', () => {
    it('opens the session separately and closes the menu', () => {
        const onClose = vi.fn()

        renderMenu({ onClose })
        const link = screen.getByRole('menuitem', { name: 'Open in separate window' })
        link.addEventListener('click', (event) => event.preventDefault(), { once: true })
        fireEvent.click(link)

        expect(onClose).toHaveBeenCalledOnce()
        expect(link).toHaveAttribute('href', '/sessions/sess-123?sidebar=hidden')
        expect(link).toHaveAttribute('target', '_blank')
        expect(link).toHaveAttribute('rel', 'noopener noreferrer')
        const icon = link.querySelector('svg')
        expect(icon?.querySelectorAll('rect')).toHaveLength(2)
        expect(icon?.querySelectorAll('path')).toHaveLength(0)
    })

    it('does not render the action inside Telegram', () => {
        platformState.isTelegram = true

        renderMenu()

        expect(screen.queryByRole('menuitem', { name: 'Open in separate window' })).toBeNull()
    })
})

describe('SessionActionMenu - icon sizing', () => {
    it('declares a fixed size on the leading icon of every menu item', () => {
        renderMenu({
            readTarget: { id: 'icon-sizing', contentRevision: 3 },
            canArchive: true,
            onLinkPr: vi.fn(),
            onForkSession: vi.fn(),
            onSetPinMode: vi.fn(),
            onExport: vi.fn(),
            onSyncCodex: vi.fn(),
            onSyncPi: vi.fn(),
            onToggleTranslateInput: vi.fn(),
        })

        expect(screen.getByRole('menuitem', { name: 'Mark as read' })).toBeInTheDocument()

        const items = [...screen.getAllByRole('menuitem'), ...screen.getAllByRole('menuitemcheckbox')]
        expect(items.length).toBeGreaterThan(0)
        const unsized = items
            .filter(item => {
                const icon = item.querySelector('svg')
                if (!icon) return true
                if (icon.getAttribute('width') && icon.getAttribute('height')) return false
                const classes = icon.getAttribute('class')?.split(/\s+/) ?? []
                const hasSize = (prefix: string) => classes.some(name => new RegExp(`^${prefix}(\\[|\\d)`).test(name))
                return !(hasSize('h-') && hasSize('w-'))
            })
            .map(item => item.textContent ?? '')
        expect(unsized).toEqual([])
    })
})

describe('SessionActionMenu - group actions', () => {
    it('shows group actions only when given, in order before Dissolve group, and keeps them neutral', () => {
        const onMoveToGroup = vi.fn()
        const onLeaveGroup = vi.fn()
        const onUngroup = vi.fn()
        const onDissolveGroup = vi.fn()
        const { props } = renderMenu({ onMoveToGroup, onLeaveGroup, onUngroup, onDissolveGroup })

        const items = screen.getAllByRole('menuitem').map(item => item.textContent ?? '')
        const move = items.indexOf('Move to group…')
        const leave = items.indexOf('Leave group')
        const ungroup = items.indexOf('Ungroup')
        const dissolve = items.indexOf('Dissolve group')
        expect(move).toBeGreaterThanOrEqual(0)
        expect(leave).toBeGreaterThan(move)
        expect(ungroup).toBeGreaterThan(leave)
        expect(dissolve).toBeGreaterThan(ungroup)

        for (const name of ['Move to group…', 'Leave group', 'Ungroup']) {
            const item = screen.getByRole('menuitem', { name })
            expect(item.className).not.toContain('text-red')
            fireEvent.click(item)
        }
        expect(props.onMoveToGroup).toHaveBeenCalledOnce()
        expect(props.onLeaveGroup).toHaveBeenCalledOnce()
        expect(props.onUngroup).toHaveBeenCalledOnce()
        expect(props.onClose).toHaveBeenCalledTimes(3)
    })

    it('hides each group action when its handler is omitted', () => {
        renderMenu()

        expect(screen.queryByRole('menuitem', { name: 'Move to group…' })).not.toBeInTheDocument()
        expect(screen.queryByRole('menuitem', { name: 'Leave group' })).not.toBeInTheDocument()
        expect(screen.queryByRole('menuitem', { name: 'Ungroup' })).not.toBeInTheDocument()
    })
})
