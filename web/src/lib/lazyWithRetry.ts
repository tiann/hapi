import { lazy, type ComponentType, type LazyExoticComponent } from 'react'

export const DEFAULT_CHUNK_RETRY_COUNT = 2
export const DEFAULT_CHUNK_RETRY_DELAY_MS = 500
export const PRELOAD_ERROR_RELOAD_COOLDOWN_MS = 30_000
const PRELOAD_RELOAD_STORAGE_KEY = 'hapi:chunk-preload-reload-at'

const CHUNK_LOAD_ERROR_PATTERNS = [
    /ChunkLoadError/i,
    /Loading chunk [\w-]+ failed/i,
    /Failed to fetch dynamically imported module/i,
    /Importing a module script failed/i,
    /error loading dynamically imported module/i,
    /Unable to preload CSS/i,
]

export function isChunkLoadError(error: unknown): boolean {
    if (!error) return false
    const name = typeof error === 'object' && 'name' in error && typeof (error as { name?: unknown }).name === 'string'
        ? (error as { name: string }).name
        : ''
    const message = typeof error === 'object' && 'message' in error && typeof (error as { message?: unknown }).message === 'string'
        ? (error as { message: string }).message
        : String(error)
    const combined = `${name} ${message}`
    return CHUNK_LOAD_ERROR_PATTERNS.some((pattern) => pattern.test(combined))
}

function delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Retries a dynamic `import()` when it fails with a transient chunk/module
 * load error (weak network drop or in-flight deploy). Non-chunk errors fail
 * immediately without wasting retries.
 */
export async function retryDynamicImport<T>(
    importer: () => Promise<T>,
    options: {
        retries?: number
        retryDelayMs?: number
        sleep?: (ms: number) => Promise<void>
    } = {},
): Promise<T> {
    const retries = options.retries ?? DEFAULT_CHUNK_RETRY_COUNT
    const baseDelay = options.retryDelayMs ?? DEFAULT_CHUNK_RETRY_DELAY_MS
    const sleep = options.sleep ?? delay

    let lastError: unknown
    for (let attempt = 0; attempt <= retries; attempt += 1) {
        try {
            return await importer()
        } catch (error) {
            lastError = error
            if (attempt >= retries || !isChunkLoadError(error)) {
                throw error
            }
            await sleep(baseDelay * (2 ** attempt))
        }
    }
    throw lastError
}

/**
 * Drop-in replacement for `React.lazy` that retries transient chunk fetch
 * failures with bounded exponential backoff before surfacing to an ErrorBoundary.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function lazyWithRetry<T extends ComponentType<any>>(
    importer: () => Promise<{ default: T }>,
    options?: { retries?: number; retryDelayMs?: number },
): LazyExoticComponent<T> {
    return lazy(() => retryDynamicImport(importer, options))
}

/**
 * If a waiting service worker exists (PWA `prompt` mode after a new deploy),
 * instruct it to `SKIP_WAITING` before reloading so the browser does not reload
 * straight back into stale precached HTML/chunk references.
 */
export async function activateWaitingServiceWorkerAndReload(
    options: {
        reloadPage?: () => void
        fallbackDelayMs?: number
        setTimeoutFn?: typeof setTimeout
        clearTimeoutFn?: typeof clearTimeout
    } = {},
): Promise<void> {
    const reloadPage = options.reloadPage ?? (() => window.location.reload())
    const fallbackDelayMs = options.fallbackDelayMs ?? 1500
    const setTimeoutFn = options.setTimeoutFn ?? setTimeout
    const clearTimeoutFn = options.clearTimeoutFn ?? clearTimeout

    const sw = typeof navigator !== 'undefined' ? navigator.serviceWorker : undefined
    if (!sw || typeof sw.getRegistration !== 'function') {
        reloadPage()
        return
    }

    try {
        const registration = await sw.getRegistration()
        const waiting = registration?.waiting
        if (!waiting) {
            reloadPage()
            return
        }

        let reloaded = false
        let fallbackTimer: ReturnType<typeof setTimeout> | undefined
        const finish = () => {
            if (reloaded) return
            reloaded = true
            if (fallbackTimer !== undefined) {
                clearTimeoutFn(fallbackTimer)
                fallbackTimer = undefined
            }
            sw.removeEventListener('controllerchange', finish)
            reloadPage()
        }

        sw.addEventListener('controllerchange', finish)
        fallbackTimer = setTimeoutFn(finish, fallbackDelayMs)
        waiting.postMessage({ type: 'SKIP_WAITING' })
    } catch {
        reloadPage()
    }
}

/**
 * Listens for Vite's `vite:preloadError` event (fired when a hashed async chunk
 * returns 404 after a hub upgrade or drops mid-flight) and triggers a bounded,
 * cooldown-guarded reload that activates any waiting service worker first.
 */
export function installVitePreloadErrorHandler(
    options: {
        target?: EventTarget
        storage?: Pick<Storage, 'getItem' | 'setItem'> | null
        now?: () => number
        reload?: () => void | Promise<void>
        cooldownMs?: number
    } = {},
): () => void {
    const target = options.target ?? (typeof window !== 'undefined' ? window : null)
    if (!target) return () => {}

    const storage = options.storage !== undefined
        ? options.storage
        : (() => {
            try {
                return typeof sessionStorage !== 'undefined' ? sessionStorage : null
            } catch {
                return null
            }
        })()
    const now = options.now ?? (() => Date.now())
    const reload = options.reload ?? (() => activateWaitingServiceWorkerAndReload())
    const cooldownMs = options.cooldownMs ?? PRELOAD_ERROR_RELOAD_COOLDOWN_MS

    const handlePreloadError = (event: Event) => {
        const current = now()
        try {
            const raw = storage?.getItem(PRELOAD_RELOAD_STORAGE_KEY)
            const lastReloadAt = raw ? Number.parseInt(raw, 10) : 0
            if (Number.isFinite(lastReloadAt) && lastReloadAt > 0 && current - lastReloadAt < cooldownMs) {
                return
            }
            storage?.setItem(PRELOAD_RELOAD_STORAGE_KEY, String(current))
        } catch {
            // Ignore storage errors (private browsing) and still attempt one reload.
        }
        event.preventDefault()
        void reload()
    }

    target.addEventListener('vite:preloadError', handlePreloadError)
    return () => {
        target.removeEventListener('vite:preloadError', handlePreloadError)
    }
}
