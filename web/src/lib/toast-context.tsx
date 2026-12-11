import { createContext, useCallback, useContext, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { randomId } from '@/lib/randomId'

export type Toast = {
    id: string
    title: string
    body: string
    sessionId: string
    url: string
    sessionLinkLabel?: string
    /** Optional inline action, e.g. reopening a just-archived session. */
    action?: { label: string; onClick: () => void }
}

export type ToastContextValue = {
    toasts: Toast[]
    addToast: (toast: Omit<Toast, 'id'>, duration?: number | null) => (() => void) | undefined
    removeToast: (id: string) => void
}

const ToastContext = createContext<ToastContextValue | null>(null)
const AddToastContext = createContext<ToastContextValue['addToast'] | null>(null)
const TOAST_DURATION_MS = 6000

function createToastId(): string {
    return randomId()
}

const DEFAULT_CONNECTION = {}
const EMPTY_TOASTS: Toast[] = []

export function ToastProvider({ children, connection = DEFAULT_CONNECTION }: { children: ReactNode; connection?: object }) {
    const [state, setState] = useState<{ connection: object; toasts: Toast[] }>({ connection, toasts: [] })
    const toasts = state.connection === connection ? state.toasts : EMPTY_TOASTS
    const timersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map())
    const currentConnection = useRef<object | null>(connection)

    useLayoutEffect(() => {
        currentConnection.current = connection
        return () => {
            currentConnection.current = null
            for (const timer of timersRef.current.values()) {
                clearTimeout(timer)
            }
            timersRef.current.clear()
        }
    }, [connection])

    const removeToast = useCallback((id: string) => {
        if (currentConnection.current !== connection) return
        setState(previous => previous.connection === connection
            ? { connection, toasts: previous.toasts.filter(toast => toast.id !== id) }
            : previous)
        const timer = timersRef.current.get(id)
        if (timer) {
            clearTimeout(timer)
            timersRef.current.delete(id)
        }
    }, [connection])

    const addToast = useCallback((toast: Omit<Toast, 'id'>, duration: number | null = TOAST_DURATION_MS) => {
        if (currentConnection.current !== connection) return
        const id = createToastId()
        setState(previous => ({ connection, toasts: [
            ...(previous.connection === connection ? previous.toasts : EMPTY_TOASTS), { id, ...toast },
        ] }))
        const dismiss = () => removeToast(id)
        if (duration !== null) timersRef.current.set(id, setTimeout(dismiss, duration))
        return dismiss
    }, [connection, removeToast])

    const value = useMemo<ToastContextValue>(() => ({
        toasts,
        addToast,
        removeToast
    }), [toasts, addToast, removeToast])

    return (
        <AddToastContext.Provider value={addToast}>
            <ToastContext.Provider value={value}>
                {children}
            </ToastContext.Provider>
        </AddToastContext.Provider>
    )
}

export function useToast(): ToastContextValue {
    const ctx = useContext(ToastContext)
    if (!ctx) {
        throw new Error('useToast must be used within ToastProvider')
    }
    return ctx
}

export function useAddToast(): ToastContextValue['addToast'] {
    const addToast = useContext(AddToastContext)
    if (!addToast) {
        throw new Error('useAddToast must be used within ToastProvider')
    }
    return addToast
}

/** Like `useAddToast`, but returns null outside a ToastProvider (embedded / test shells). */
export function useOptionalAddToast(): ToastContextValue['addToast'] | null {
    return useContext(AddToastContext)
}
