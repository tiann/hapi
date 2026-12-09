import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { randomId } from '@/lib/randomId'

export type Toast = {
    id: string
    title: string
    body: string
    sessionId: string
    url: string
    /** Optional inline action, e.g. reopening a just-archived session. */
    action?: { label: string; onClick: () => void }
}

export type ToastContextValue = {
    toasts: Toast[]
    addToast: (toast: Omit<Toast, 'id'>) => void
    removeToast: (id: string) => void
}

const ToastContext = createContext<ToastContextValue | null>(null)
const AddToastContext = createContext<ToastContextValue['addToast'] | null>(null)
const TOAST_DURATION_MS = 6000

function createToastId(): string {
    return randomId()
}

export function ToastProvider({ children, identityKey }: { children: ReactNode; identityKey?: string | null }) {
    const [toasts, setToasts] = useState<Toast[]>([])
    const timersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map())
    const lastIdentityRef = useRef(identityKey)

    // Toasts are owned by the outer provider, outside the identity-keyed app
    // subtree. A notification raised just before an account switch must not
    // stay visible to the new account, so a new identity drops both the list
    // and the timers that would retire those toasts.
    useEffect(() => {
        if (lastIdentityRef.current === identityKey) return
        lastIdentityRef.current = identityKey
        for (const timer of timersRef.current.values()) {
            clearTimeout(timer)
        }
        timersRef.current.clear()
        setToasts([])
    }, [identityKey])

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
        const id = createToastId()
        setToasts((prev) => [...prev, { id, ...toast }])
        const timer = setTimeout(() => {
            removeToast(id)
        }, TOAST_DURATION_MS)
        timersRef.current.set(id, timer)
    }, [removeToast])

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
