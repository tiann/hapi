import { createContext, useCallback, useContext, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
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
    secondaryAction?: { label: string; onClick: () => void }
}

export type ToastContextValue = {
    toasts: Toast[]
    addToast: (toast: Omit<Toast, 'id'>, options?: { replaceOnly?: boolean }) => boolean
    removeToast: (id: string) => void
    setToastPaused: (id: string, paused: boolean) => void
}

const ToastContext = createContext<ToastContextValue | null>(null)
const AddToastContext = createContext<ToastContextValue['addToast'] | null>(null)
const RemoveReopenToastContext = createContext<(sessionId: string) => void>(() => {})
const IsCurrentToastConnection = createContext<() => boolean>(() => true)
const TOAST_DURATION_MS = 6000
const reopenToastId = (sessionId: string) => `reopen:${sessionId}`
const EMPTY_TOASTS: Toast[] = []

function createToastId(): string {
    return randomId()
}

/** The authenticated API client stays stable across token refreshes in the same scope. */
export function ToastProvider({ children, connection }: { children: ReactNode; connection?: object | null }) {
    const scope = useMemo(() => ({ enabled: connection !== null }), [connection])
    const currentScope = useRef<typeof scope | null>(scope)
    const isCurrent = useCallback(() => scope.enabled && currentScope.current === scope, [scope])
    const [state, setState] = useState(() => ({ scope, toasts: EMPTY_TOASTS }))
    const toasts = state.scope === scope ? state.toasts : EMPTY_TOASTS
    const timersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map())
    const pausedRef = useRef(new Set<string>())
    const persistentRef = useRef(new Set<string>())
    const activeToastsRef = useRef(new Map<string, Toast>())

    useLayoutEffect(() => {
        currentScope.current = scope
        setState(previous => previous.scope === scope ? previous : { scope, toasts: EMPTY_TOASTS })
        return () => {
            currentScope.current = null
            for (const timer of timersRef.current.values()) {
                clearTimeout(timer)
            }
            timersRef.current.clear()
            pausedRef.current.clear()
            persistentRef.current.clear()
            activeToastsRef.current.clear()
        }
    }, [scope])

    const removeToast = useCallback((id: string) => {
        if (!isCurrent()) return
        setState(previous => ({ scope, toasts: previous.toasts.filter(toast => toast.id !== id) }))
        pausedRef.current.delete(id)
        persistentRef.current.delete(id)
        activeToastsRef.current.delete(id)
        const timer = timersRef.current.get(id)
        if (timer) {
            clearTimeout(timer)
            timersRef.current.delete(id)
        }
    }, [isCurrent, scope])

    const removeReopenToast = useCallback((sessionId: string) => {
        if (!isCurrent()) return
        for (const toast of activeToastsRef.current.values()) {
            if (toast.reopenFeedback && (toast.reopenFeedback.key === sessionId || toast.sessionId === sessionId)) {
                removeToast(toast.id)
            }
        }
    }, [isCurrent, removeToast])

    const setToastPaused = useCallback((id: string, paused: boolean) => {
        if (!isCurrent() || !activeToastsRef.current.has(id)) return
        const timer = timersRef.current.get(id)
        if (timer) clearTimeout(timer)
        timersRef.current.delete(id)
        if (paused) pausedRef.current.add(id)
        else pausedRef.current.delete(id)
        if (!paused && !persistentRef.current.has(id)) {
            timersRef.current.set(id, setTimeout(() => removeToast(id), TOAST_DURATION_MS))
        }
    }, [isCurrent, removeToast])

    const addToast = useCallback((toast: Omit<Toast, 'id'>, options?: { replaceOnly?: boolean }) => {
        if (!isCurrent()) return false
        const id = toast.reopenFeedback ? reopenToastId(toast.reopenFeedback.key) : createToastId()
        if (options?.replaceOnly && !activeToastsRef.current.has(id)) return false
        const guardAction = (action: Toast['action']): Toast['action'] => action && { ...action, onClick: () => {
            if (isCurrent() && (!toast.reopenFeedback || activeToastsRef.current.get(id) === notice)) action.onClick()
        } }
        const notice = { ...toast, id, action: guardAction(toast.action), secondaryAction: guardAction(toast.secondaryAction) }
        activeToastsRef.current.set(id, notice)
        setState(previous => {
            const items = previous.scope === scope ? previous.toasts : EMPTY_TOASTS
            return { scope, toasts: items.some(item => item.id === id)
                ? items.map(item => item.id === id ? notice : item)
                : [...items, notice] }
        })
        if (toast.reopenFeedback?.checking || toast.reopenFeedback?.unconfirmed) persistentRef.current.add(id)
        else persistentRef.current.delete(id)
        setToastPaused(id, pausedRef.current.has(id))
        return true
    }, [isCurrent, scope, setToastPaused])

    const value = useMemo<ToastContextValue>(() => ({
        toasts,
        addToast,
        removeToast,
        setToastPaused,
    }), [toasts, addToast, removeToast, setToastPaused])

    return (
        <IsCurrentToastConnection.Provider value={isCurrent}>
            <AddToastContext.Provider value={addToast}>
                <RemoveReopenToastContext.Provider value={removeReopenToast}>
                    <ToastContext.Provider value={value}>
                        {children}
                    </ToastContext.Provider>
                </RemoveReopenToastContext.Provider>
            </AddToastContext.Provider>
        </IsCurrentToastConnection.Provider>
    )
}

export function useIsCurrentToastConnection(): () => boolean {
    return useContext(IsCurrentToastConnection)
}

export function useRemoveReopenToast(): (sessionId: string) => void {
    return useContext(RemoveReopenToastContext)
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
