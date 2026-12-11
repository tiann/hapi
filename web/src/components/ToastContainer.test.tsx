import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useEffect } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'
import { ToastProvider, useAddToast, useToast, type Toast } from '@/lib/toast-context'
import { ToastContainer } from './ToastContainer'

const { navigate } = vi.hoisted(() => ({ navigate: vi.fn() }))

vi.mock('@tanstack/react-router', () => ({
    Link: ({ to, params, children, ref }: { to: string; params: { sessionId: string }; children: React.ReactNode; ref: React.Ref<HTMLAnchorElement> }) =>
        <a ref={ref} href={to.replace('$sessionId', params?.sessionId ?? '')}>{children}</a>,
    useNavigate: () => navigate,
    useLocation: ({ select }: { select: (location: { pathname: string }) => unknown }) => select({ pathname: '/sessions' }),
}))

afterEach(() => { cleanup(); navigate.mockClear(); vi.useRealTimers() })

function Announce({ toast }: { toast: Omit<Toast, 'id'> }) {
    const addToast = useAddToast()
    useEffect(() => { addToast(toast) }, [addToast, toast])
    return null
}

it('shows archive results as text and only reopens through the named action', () => {
    const reopen = vi.fn()
    render(<I18nProvider><ToastProvider>
        <Announce toast={{ title: 'Session archived', body: 'My chat', sessionId: 'target', url: '/sessions/target',
            explicitActions: true, action: { label: 'Reopen', onClick: reopen } }} />
        <ToastContainer />
    </ToastProvider></I18nProvider>)
    fireEvent.click(screen.getByText('Session archived'))
    expect(navigate).not.toHaveBeenCalled()
    expect(screen.getByText('My chat')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Reopen' }))
    expect(reopen).toHaveBeenCalledOnce()
    expect(navigate).not.toHaveBeenCalled()
    expect(screen.queryByText('Session archived')).not.toBeInTheDocument()
})

it('keeps the reopen link available while hovered or focused', () => {
    vi.useFakeTimers()
    render(<I18nProvider><ToastProvider>
        <Announce toast={{ title: 'Session reopened', body: 'Archived chat', sessionId: 'target', url: '', reopenFeedback: { key: 'target' } }} />
        <button type="button">Continue reading</button>
        <ToastContainer />
    </ToastProvider></I18nProvider>)
    const link = screen.getByRole('link', { name: 'Enter session' })
    expect(link).toHaveAttribute('href', '/sessions/target')
    const toast = screen.getByText('Session reopened').closest('[role="status"]')!
    fireEvent.pointerEnter(toast, { pointerType: 'mouse' })
    act(() => vi.advanceTimersByTime(7000))
    expect(link).toBeInTheDocument()
    act(() => link.focus())
    fireEvent.pointerLeave(toast, { pointerType: 'mouse' })
    act(() => vi.advanceTimersByTime(7000))
    expect(link).toHaveFocus()
    act(() => screen.getByRole('button', { name: 'Continue reading' }).focus())
    act(() => vi.advanceTimersByTime(7000))
    expect(link).not.toBeInTheDocument()
})

it('gives an archive failure an explicit link to the affected session', () => {
    render(<I18nProvider><ToastProvider>
        <Announce toast={{ title: 'Archive could not be confirmed', body: 'My chat · Cleanup failed',
            sessionId: 'target', url: '', sessionLinkLabel: 'View session' }} />
        <ToastContainer />
    </ToastProvider></I18nProvider>)
    fireEvent.click(screen.getByText('My chat · Cleanup failed'))
    expect(navigate).not.toHaveBeenCalled()
    expect(screen.getByRole('link', { name: 'View session' })).toHaveAttribute('href', '/sessions/target')
})

it('moves focus to the enter link when it replaces a focused checking action', () => {
    function view(checking: boolean) {
        return <I18nProvider><ToastProvider>
            <Announce toast={checking
                ? { title: 'Checking status…', body: 'My chat', sessionId: '', url: '', reopenFeedback: { key: 'source', checking: true },
                    action: { label: 'Checking status…', onClick: vi.fn() } }
                : { title: 'Session reopened', body: 'My chat', sessionId: 'target', url: '', reopenFeedback: { key: 'source' } }} />
            <ToastContainer />
        </ToastProvider></I18nProvider>
    }
    const { rerender } = render(view(true))
    const checking = screen.getByRole('button', { name: 'Checking status…' })
    act(() => checking.focus())
    rerender(view(false))
    const link = screen.getByRole('link', { name: 'Enter session' })
    expect(link).toHaveAttribute('href', '/sessions/target')
    expect(link).toHaveFocus()
})

it('expires the reopen result after focus leaves the compact notice', () => {
    vi.useFakeTimers()
    function view(checking: boolean) {
        return <I18nProvider><ToastProvider>
            <Announce toast={checking
                ? { title: 'Checking status…', body: 'My chat', sessionId: '', url: '', reopenFeedback: { key: 'source', checking: true } }
                : { title: 'Session reopened', body: 'My chat', sessionId: 'target', url: '', reopenFeedback: { key: 'source' } }} />
            <button type="button">Continue reading</button>
            <ToastContainer />
        </ToastProvider></I18nProvider>
    }
    const { rerender } = render(view(true))
    const dismiss = screen.getByRole('button', { name: 'Dismiss' })
    act(() => dismiss.focus())
    fireEvent.click(dismiss)
    expect(screen.getByRole('button', { name: 'Show reopen status' })).toHaveFocus()
    act(() => screen.getByRole('button', { name: 'Continue reading' }).focus())
    rerender(view(false))
    expect(screen.getByRole('button', { name: 'Continue reading' })).toHaveFocus()
    const result = screen.getByRole('link', { name: 'Enter session' })
    act(() => vi.advanceTimersByTime(5999))
    expect(result).toBeVisible()
    act(() => vi.advanceTimersByTime(1))
    expect(result).not.toBeInTheDocument()
})

it('clears notices on a connection change and rejects notices published by the old connection', () => {
    const connectionA = {}
    const connectionB = {}
    let publish!: ReturnType<typeof useAddToast>
    let notices: Toast[] = []
    const check = vi.fn()
    function Probe() {
        const toast = useToast()
        publish = toast.addToast
        notices = toast.toasts
        return null
    }
    const view = (connection: object | null) => <I18nProvider><ToastProvider connection={connection}>
        <Probe />
        <ToastContainer />
    </ToastProvider></I18nProvider>
    const { rerender } = render(view(connectionA))
    const oldPublish = publish
    const notice = {
        title: 'Reopen status unknown', body: 'Chat on the old connection', sessionId: '', url: '',
        reopenFeedback: { key: 'same-id', unconfirmed: true }, action: { label: 'Check status', onClick: check },
    }
    act(() => { oldPublish(notice) })
    expect(screen.getByRole('button', { name: 'Check status' })).toBeVisible()
    const oldAction = notices[0]?.action?.onClick
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    expect(screen.getByRole('button', { name: 'Show reopen status' })).toBeVisible()
    rerender(view(null))
    rerender(view(connectionB))
    expect(screen.queryByRole('button', { name: 'Show reopen status' })).not.toBeInTheDocument()
    expect(screen.queryByText(notice.body)).not.toBeInTheDocument()
    act(() => {
        oldAction?.()
        expect(oldPublish(notice)).toBe(false)
    })
    expect(check).not.toHaveBeenCalled()
    expect(screen.queryByText(notice.body)).not.toBeInTheDocument()
    act(() => { publish({ ...notice, body: 'Chat on the current connection' }) })
    expect(screen.getByText('Chat on the current connection')).toBeVisible()
})
