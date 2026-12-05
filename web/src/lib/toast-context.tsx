import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { randomId } from '@/lib/randomId'

export type Toast = {
    id: string
    /**
     * The name the caller gave it. A toast added again under the same name
     * takes the place of the one there, timer and all: a notice that changes as
     * it goes is one toast, not a line of them.
     */
    key?: string
    title: string
    body: string
    sessionId: string
    url: string
    /** Optional inline action, e.g. reopening a just-archived session. */
    action?: { label: string; onClick: () => void }
    /** How long it stays up. The default otherwise; null until it is closed. */
    durationMs?: number | null
}

export type ToastContextValue = {
    toasts: Toast[]
    addToast: (toast: Omit<Toast, 'id'>) => void
    removeToast: (id: string) => void
    /** Takes down the toast added under this name, if it is up. */
    dismissToast: (key: string) => void
}

const ToastContext = createContext<ToastContextValue | null>(null)
const AddToastContext = createContext<ToastContextValue['addToast'] | null>(null)
const TOAST_DURATION_MS = 6000

function createToastId(): string {
    return randomId()
}

export function ToastProvider({ children }: { children: ReactNode }) {
    const [toasts, setToasts] = useState<Toast[]>([])
    const timersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map())

    useEffect(() => {
        return () => {
            for (const timer of timersRef.current.values()) {
                clearTimeout(timer)
            }
            timersRef.current.clear()
        }
    }, [])

    const removeToast = useCallback((id: string) => {
        setToasts((prev) => prev.filter((toast) => toast.id !== id))
        const timer = timersRef.current.get(id)
        if (timer) {
            clearTimeout(timer)
            timersRef.current.delete(id)
        }
    }, [])

    const addToast = useCallback((toast: Omit<Toast, 'id'>) => {
        const id = toast.key === undefined ? createToastId() : `named:${toast.key}`
        setToasts((prev) => {
            const existing = prev.findIndex((item) => item.id === id)
            if (existing === -1) return [...prev, { id, ...toast }]
            return prev.map((item, index) => (index === existing ? { ...item, ...toast, id } : item))
        })
        const timer = timersRef.current.get(id)
        if (timer) {
            clearTimeout(timer)
            timersRef.current.delete(id)
        }
        if (toast.durationMs === null) return
        const next = setTimeout(() => {
            removeToast(id)
        }, toast.durationMs ?? TOAST_DURATION_MS)
        timersRef.current.set(id, next)
    }, [removeToast])

    const dismissToast = useCallback((key: string) => {
        removeToast(`named:${key}`)
    }, [removeToast])

    const value = useMemo<ToastContextValue>(() => ({
        toasts,
        addToast,
        removeToast,
        dismissToast
    }), [toasts, addToast, removeToast, dismissToast])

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

/** Like `useToast`, but returns null outside a ToastProvider (embedded / test shells). */
export function useOptionalToast(): ToastContextValue | null {
    return useContext(ToastContext)
}

/** Like `useAddToast`, but returns null outside a ToastProvider (embedded / test shells). */
export function useOptionalAddToast(): ToastContextValue['addToast'] | null {
    return useContext(AddToastContext)
}
