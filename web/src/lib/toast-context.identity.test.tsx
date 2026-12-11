import { describe, it, expect } from 'vitest'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { ToastProvider, useAddToast, useToast } from './toast-context'

function ToastControls() {
    const addToast = useAddToast()
    return (
        <button onClick={() => addToast({
            title: 'Task completed',
            body: 'previous account only',
            sessionId: 'shared-session',
            url: '/sessions/shared-session',
        })}>add</button>
    )
}

function ToastList() {
    const { toasts } = useToast()
    return <div>{toasts.map((toast) => <span key={toast.id}>{toast.body}</span>)}</div>
}

describe('toast state and authenticated identity', () => {
    it('drops a pending toast when the authenticated identity changes', async () => {
        const { rerender } = render(
            <ToastProvider identityKey="hub-a:alice">
                <ToastControls />
                <ToastList />
            </ToastProvider>,
        )
        await act(async () => { fireEvent.click(screen.getByText('add')) })
        expect(screen.getByText('previous account only')).toBeInTheDocument()

        rerender(
            <ToastProvider identityKey="hub-a:bob">
                <ToastControls />
                <ToastList />
            </ToastProvider>,
        )

        expect(screen.queryByText('previous account only')).not.toBeInTheDocument()
    })

    it('keeps a pending toast across a same-identity refresh', async () => {
        const view = (identityKey: string) => (
            <ToastProvider identityKey={identityKey}>
                <ToastControls />
                <ToastList />
            </ToastProvider>
        )
        const { rerender } = render(view('hub-a:alice'))
        await act(async () => { fireEvent.click(screen.getByText('add')) })

        rerender(view('hub-a:alice'))

        expect(screen.getByText('previous account only')).toBeInTheDocument()
    })
})
