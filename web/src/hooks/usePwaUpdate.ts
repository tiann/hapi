import { useCallback, useEffect, useRef, useState } from 'react'
import { registerSW } from 'virtual:pwa-register'
import {
    cleanupClientStaticCachesOnVersionChange,
    getSafeCacheStorage,
    getSafeLocalStorage,
} from '@/lib/swStaticCache'

export const PWA_UPDATE_CHECK_INTERVAL_MS = 60 * 60 * 1000
export const PWA_UPDATE_RELOAD_FALLBACK_MS = 2000

async function checkWorkerInstallation(registration: ServiceWorkerRegistration): Promise<boolean> {
    let worker = registration.installing
    const capture = () => { worker = registration.installing ?? worker }
    registration.addEventListener?.('updatefound', capture)
    try {
        await registration.update()
        capture()
        const replacement = worker
        if (!replacement) return true
        return await new Promise<boolean>(resolve => {
            const changed = () => {
                if (replacement.state === 'installing' || replacement.state === 'parsed') return
                replacement.removeEventListener('statechange', changed)
                resolve(replacement.state !== 'redundant')
            }
            replacement.addEventListener('statechange', changed)
            changed()
        })
    } finally {
        registration.removeEventListener?.('updatefound', capture)
    }
}

export async function requestPwaUpdateReload(
    updateSW: ((reloadPage?: boolean) => Promise<void>) | null | undefined,
    options: {
        reloadPage?: () => void
        setTimeoutFn?: typeof setTimeout
        clearTimeoutFn?: typeof clearTimeout
    } = {},
): Promise<void> {
    const reloadPage = options.reloadPage ?? (() => window.location.reload())
    const setTimeoutFn = options.setTimeoutFn ?? setTimeout
    const clearTimeoutFn = options.clearTimeoutFn ?? clearTimeout

    if (!updateSW) {
        reloadPage()
        return
    }

    let reloaded = false
    const doReload = () => {
        if (reloaded) {
            return
        }
        reloaded = true
        reloadPage()
    }

    const onControllerChange = () => {
        navigator.serviceWorker.removeEventListener('controllerchange', onControllerChange)
        doReload()
    }

    navigator.serviceWorker.addEventListener('controllerchange', onControllerChange)

    let fallbackTimer: ReturnType<typeof setTimeout> | undefined

    try {
        await updateSW(true)
    } catch (error) {
        console.error('PWA update failed', error)
        navigator.serviceWorker.removeEventListener('controllerchange', onControllerChange)
        if (fallbackTimer !== undefined) {
            clearTimeoutFn(fallbackTimer)
        }
        doReload()
        return
    }

    fallbackTimer = setTimeoutFn(() => {
        navigator.serviceWorker.removeEventListener('controllerchange', onControllerChange)
        doReload()
    }, PWA_UPDATE_RELOAD_FALLBACK_MS)
}

export function setupRegistrationUpdateChecks(
    registration: ServiceWorkerRegistration,
    isPaused: () => boolean = () => false,
): () => void {
    const check = () => {
        if (!isPaused()) void registration.update()
    }
    const intervalId = window.setInterval(check, PWA_UPDATE_CHECK_INTERVAL_MS)

    const handleVisibilityChange = () => {
        if (document.visibilityState === 'visible') {
            check()
        }
    }

    document.addEventListener('visibilitychange', handleVisibilityChange)

    return () => {
        window.clearInterval(intervalId)
        document.removeEventListener('visibilitychange', handleVisibilityChange)
    }
}

export function usePwaUpdate() {
    const [needRefresh, setNeedRefresh] = useState(false)
    const updateSWRef = useRef<((reloadPage?: boolean) => Promise<void>) | null>(null)
    const registrationRef = useRef<ServiceWorkerRegistration | null>(null)
    const pendingUpdateResolversRef = useRef<Array<(ok: boolean) => void>>([])
    const registrationStateRef = useRef<'idle' | 'pending' | 'registered' | 'failed'>('idle')
    const startRegistrationRef = useRef<(() => void) | null>(null)
    const cleanupRef = useRef<(() => void) | null>(null)
    const mountedRef = useRef(false)
    const isPausedRef = useRef(false)

    const runUpdateCheck = useCallback(async (registration: ServiceWorkerRegistration): Promise<boolean> => {
        try {
            return await checkWorkerInstallation(registration)
        } catch {
            return false
        } finally {
            if (mountedRef.current && registration.active && registration.waiting) {
                setNeedRefresh(true)
            }
        }
    }, [])

    useEffect(() => {
        mountedRef.current = true
        if (typeof window !== 'undefined') {
            const appVersion = typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '0.0.0'
            let scope: string | undefined
            try {
                scope = new URL(import.meta.env.BASE_URL || '/', window.location.origin).href
            } catch {
                scope = undefined
            }
            const serviceWorker = typeof navigator !== 'undefined' && 'serviceWorker' in navigator
                ? navigator.serviceWorker
                : null
            void cleanupClientStaticCachesOnVersionChange({
                appVersion,
                scope,
                storage: getSafeLocalStorage(),
                cacheStorage: getSafeCacheStorage(),
                serviceWorker,
            })
        }

        const startRegistration = () => {
            registrationStateRef.current = 'pending'
            const updateSW = registerSW({
                onNeedRefresh() {
                    setNeedRefresh(true)
                },
                onOfflineReady() {
                    console.log('App ready for offline use')
                },
                onRegistered(registration) {
                    cleanupRef.current?.()
                    cleanupRef.current = null
                    registrationRef.current = registration ?? null
                    registrationStateRef.current = registration ? 'registered' : 'failed'

                    const resolvers = pendingUpdateResolversRef.current.splice(0)
                    if (!registration) {
                        for (const resolve of resolvers) resolve(false)
                        return
                    }

                    if (resolvers.length > 0) {
                        void runUpdateCheck(registration)
                            .then((installed) => {
                                for (const resolve of resolvers) resolve(installed)
                            })
                    }

                    cleanupRef.current = setupRegistrationUpdateChecks(registration, () => isPausedRef.current)
                },
                onRegisterError(error) {
                    registrationStateRef.current = 'failed'
                    console.error('SW registration error:', error)
                    for (const resolve of pendingUpdateResolversRef.current.splice(0)) {
                        resolve(false)
                    }
                },
            })

            updateSWRef.current = updateSW
        }

        startRegistrationRef.current = startRegistration
        startRegistration()

        return () => {
            mountedRef.current = false
            cleanupRef.current?.()
            cleanupRef.current = null
            registrationRef.current = null
            registrationStateRef.current = 'idle'
            startRegistrationRef.current = null
            for (const resolve of pendingUpdateResolversRef.current.splice(0)) {
                resolve(false)
            }
            updateSWRef.current = null
        }
    }, [runUpdateCheck])

    const reload = useCallback(() => {
        void requestPwaUpdateReload(updateSWRef.current)
    }, [])

    const checkForUpdates = useCallback(async (): Promise<boolean> => {
        if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
            return false
        }

        const registration = registrationRef.current
        if (registration) {
            return await runUpdateCheck(registration)
        }

        const shouldRetryRegistration = registrationStateRef.current === 'failed'

        if (typeof navigator.serviceWorker.getRegistration === 'function') {
            try {
                const existing = await navigator.serviceWorker.getRegistration()
                const resolved = existing ?? registrationRef.current
                if (resolved) {
                    registrationRef.current = resolved
                    registrationStateRef.current = 'registered'
                    cleanupRef.current ??= setupRegistrationUpdateChecks(resolved, () => isPausedRef.current)
                    return await runUpdateCheck(resolved)
                }
            } catch {
                return false
            }
        }

        if (registrationRef.current) {
            return await runUpdateCheck(registrationRef.current)
        }

        if (shouldRetryRegistration && registrationStateRef.current === 'failed') {
            startRegistrationRef.current?.()
            if (registrationRef.current) {
                return await runUpdateCheck(registrationRef.current)
            }
        }

        if (registrationStateRef.current !== 'pending') {
            return false
        }

        return await new Promise<boolean>((resolve) => {
            pendingUpdateResolversRef.current.push(resolve)
        })
    }, [runUpdateCheck])

    /** Stops the automatic checks until the returned function is called, which makes up for them. */
    const pauseUpdateChecks = useCallback(() => {
        isPausedRef.current = true
        return () => {
            isPausedRef.current = false
            void registrationRef.current?.update()
        }
    }, [])

    return { needRefresh, reload, checkForUpdates, pauseUpdateChecks }
}
