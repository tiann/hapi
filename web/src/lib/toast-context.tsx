import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { randomId } from '@/lib/randomId'

export type Toast = {
    id: string
    title: string
    body: string
    sessionId: string
    url: string
    /** The notification text is informational. Only its controls are interactive. */
    explicitActions?: boolean
    /** Optional explicit link to the session identified by sessionId. */
    sessionLinkLabel?: string
    /** Results for the same reopen replace one another as status is checked. */
    reopenFeedback?: { key: string; checking?: boolean; unconfirmed?: boolean }
    /** Optional inline action, e.g. reopening a just-archived session. */
    action?: { label: string; onClick: () => void }
}

export type ToastContextValue = {
    toasts: Toast[]
    addToast: (toast: Omit<Toast, 'id'>, options?: { replaceOnly?: boolean }) => boolean
    removeToast: (id: string) => void
    setToastPaused: (id: string, paused: boolean) => void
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
    const pausedRef = useRef(new Set<string>())
    const persistentRef = useRef(new Set<string>())
    const currentIdsRef = useRef(new Set<string>())

    useEffect(() => {
        return () => {
            for (const timer of timersRef.current.values()) {
                clearTimeout(timer)
            }
            timersRef.current.clear()
            pausedRef.current.clear()
            persistentRef.current.clear()
            currentIdsRef.current.clear()
        }
    }, [])

    const removeToast = useCallback((id: string) => {
        setToasts((prev) => prev.filter((toast) => toast.id !== id))
        pausedRef.current.delete(id)
        persistentRef.current.delete(id)
        currentIdsRef.current.delete(id)
        const timer = timersRef.current.get(id)
        if (timer) {
            clearTimeout(timer)
            timersRef.current.delete(id)
        }
    }, [])

    const setToastPaused = useCallback((id: string, paused: boolean) => {
        if (!currentIdsRef.current.has(id)) return
        const timer = timersRef.current.get(id)
        if (timer) clearTimeout(timer)
        timersRef.current.delete(id)
        if (paused) pausedRef.current.add(id)
        else pausedRef.current.delete(id)
        if (!paused && !persistentRef.current.has(id)) {
            timersRef.current.set(id, setTimeout(() => removeToast(id), TOAST_DURATION_MS))
        }
    }, [removeToast])

    const addToast = useCallback((toast: Omit<Toast, 'id'>, options?: { replaceOnly?: boolean }) => {
        const id = toast.reopenFeedback ? `reopen:${toast.reopenFeedback.key}` : createToastId()
        if (options?.replaceOnly && !currentIdsRef.current.has(id)) return false
        currentIdsRef.current.add(id)
        setToasts((prev) => prev.some(item => item.id === id)
            ? prev.map(item => item.id === id ? { id, ...toast } : item)
            : [...prev, { id, ...toast }])
        if (toast.reopenFeedback?.checking || toast.reopenFeedback?.unconfirmed) persistentRef.current.add(id)
        else persistentRef.current.delete(id)
        setToastPaused(id, pausedRef.current.has(id))
        return true
    }, [setToastPaused])

    const value = useMemo<ToastContextValue>(() => ({
        toasts,
        addToast,
        removeToast,
        setToastPaused,
    }), [toasts, addToast, removeToast, setToastPaused])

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
