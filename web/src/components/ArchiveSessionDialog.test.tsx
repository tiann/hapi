import { StrictMode, useState } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'
import { ToastProvider } from '@/lib/toast-context'
import { ArchiveSessionDialog } from './ArchiveSessionDialog'
import { ToastContainer } from './ToastContainer'

const { navigate } = vi.hoisted(() => ({ navigate: vi.fn() }))
vi.mock('@tanstack/react-router', () => ({
    useNavigate: () => navigate,
    Link: ({ params, children }: { params: { sessionId: string }; children: React.ReactNode }) =>
        <a href={`/sessions/${params.sessionId}`}>{children}</a>,
}))

afterEach(cleanup)

function pendingArchive() {
    let resolve!: () => void
    let reject!: (error: Error) => void
    const promise = new Promise<void>((done, fail) => { resolve = done; reject = fail })
    return { promise, resolve, reject }
}

function Harness(props: { active: boolean; confirm: () => Promise<void>; unmountOnClose?: boolean }) {
    const [open, setOpen] = useState(true)
    const [pending, setPending] = useState(false)
    return <>
        {open || !props.unmountOnClose ? <ArchiveSessionDialog
            isOpen={open} onClose={() => setOpen(false)}
            sessionId="session-1" sessionName="My session" active={props.active}
            isPending={pending} onConfirm={async () => {
                setPending(true)
                try { await props.confirm() } finally { setPending(false) }
            }}
        /> : null}
        <ToastContainer />
    </>
}

function view(active: boolean, confirm: () => Promise<void>, unmountOnClose = false) {
    return <StrictMode><I18nProvider><ToastProvider>
        <Harness active={active} confirm={confirm} unmountOnClose={unmountOnClose} />
    </ToastProvider></I18nProvider></StrictMode>
}

describe('ArchiveSessionDialog', () => {
    it('shows cleanup progress after inactive SSE and still waits for HTTP success', async () => {
        const archive = pendingArchive()
        const confirm = vi.fn(() => archive.promise)
        const rendered = render(view(true, confirm))
        fireEvent.click(screen.getByRole('button', { name: 'Archive' }))
        expect(screen.getByRole('button', { name: 'Archiving…' })).toBeDisabled()
        expect(screen.getByText(/Archiving this session\. You can close this window/)).toBeVisible()
        expect(within(screen.getByRole('dialog')).getAllByRole('button', { name: 'Close' })).toHaveLength(2)
        rendered.rerender(view(false, confirm))
        expect(screen.getByText(/Session disconnected\. Confirming archive/)).toBeVisible()
        expect(screen.getByRole('button', { name: 'Confirming cleanup…' })).toBeDisabled()
        expect(within(screen.getByRole('dialog')).getAllByRole('button', { name: 'Close' })[0]).toBeEnabled()
        expect(confirm).toHaveBeenCalledTimes(1)
        await act(async () => archive.resolve())
        await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
        expect(await screen.findByRole('status')).toHaveTextContent(/Session archived\s*My session/)
    })

    it.each([
        { active: true, unmountOnClose: false },
        { active: true, unmountOnClose: true },
        { active: false, unmountOnClose: false },
        { active: false, unmountOnClose: true },
    ])('surfaces a failure after dismissal (active=$active, unmount=$unmountOnClose)', async ({ active, unmountOnClose }) => {
        const archive = pendingArchive()
        const confirm = vi.fn(() => archive.promise)
        const rendered = render(view(true, confirm, unmountOnClose))
        fireEvent.click(screen.getByRole('button', { name: 'Archive' }))
        rendered.rerender(view(active, confirm, unmountOnClose))
        expect(within(screen.getByRole('dialog')).getAllByRole('button', { name: 'Close' })).toHaveLength(2)
        fireEvent.click(within(screen.getByRole('dialog')).getAllByRole('button', { name: 'Close' })[0]!)
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
        await act(async () => archive.reject(new Error('Session process is still running')))
        const notice = await screen.findByRole('status')
        expect(notice).toHaveTextContent('My session · Session process is still running')
        expect(within(notice).getByRole('link', { name: 'View session' })).toHaveAttribute('href', '/sessions/session-1')
        fireEvent.click(within(notice).getByText('Archive could not be confirmed'))
        expect(navigate).not.toHaveBeenCalled()
        expect(confirm).toHaveBeenCalledTimes(1)
    })

    it.each([true, false])('keeps the archive running after closing (active=%s)', async active => {
        const archive = pendingArchive()
        const confirm = vi.fn(() => archive.promise)
        render(view(active, confirm))
        fireEvent.click(screen.getByRole('button', { name: 'Archive' }))
        const dialog = screen.getByRole('dialog')
        const closeButtons = within(dialog).getAllByRole('button', { name: 'Close' })
        expect(closeButtons).toHaveLength(2)
        fireEvent.click(closeButtons[0]!)
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
        expect(confirm).toHaveBeenCalledTimes(1)
        await act(async () => archive.resolve())
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
        expect(await screen.findByRole('status')).toHaveTextContent(/Session archived\s*My session/)
    })

    it('keeps failures visible in an open dialog without claiming success', async () => {
        const archive = pendingArchive()
        render(view(false, () => archive.promise))
        fireEvent.click(screen.getByRole('button', { name: 'Archive' }))
        await act(async () => archive.reject(new Error('Stop not confirmed')))
        expect(screen.getByRole('dialog')).toBeVisible()
        expect(screen.getByText('Stop not confirmed')).toBeVisible()
        expect(screen.getByRole('button', { name: 'Archive' })).toBeEnabled()
        expect(screen.queryByRole('status')).not.toBeInTheDocument()
    })
})
