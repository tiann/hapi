import { describe, expect, it, vi } from 'vitest'
import {
    activateWaitingServiceWorkerAndReload,
    installVitePreloadErrorHandler,
    isChunkLoadError,
    retryDynamicImport,
} from './lazyWithRetry'

describe('lazyWithRetry', () => {
    it('classifies dynamic import and chunk load errors accurately', () => {
        expect(isChunkLoadError(new TypeError('Failed to fetch dynamically imported module: /assets/foo.js'))).toBe(true)
        expect(isChunkLoadError(new Error('Importing a module script failed.'))).toBe(true)
        const chunkErr = new Error('Loading chunk 42 failed')
        chunkErr.name = 'ChunkLoadError'
        expect(isChunkLoadError(chunkErr)).toBe(true)
        expect(isChunkLoadError(new Error('Regular runtime bug'))).toBe(false)
    })

    it('retries chunk load errors with exponential backoff and resolves on recovery', async () => {
        const delays: number[] = []
        const importer = vi.fn()
            .mockRejectedValueOnce(new TypeError('Failed to fetch dynamically imported module'))
            .mockRejectedValueOnce(new Error('Importing a module script failed'))
            .mockResolvedValueOnce({ default: 'recovered-module' })

        const result = await retryDynamicImport(importer, {
            retries: 2,
            retryDelayMs: 100,
            sleep: async (ms) => { delays.push(ms) },
        })

        expect(result).toEqual({ default: 'recovered-module' })
        expect(importer).toHaveBeenCalledTimes(3)
        expect(delays).toEqual([100, 200])
    })

    it('does not retry non-chunk errors', async () => {
        const importer = vi.fn().mockRejectedValue(new ReferenceError('broken code'))
        const sleep = vi.fn()

        await expect(retryDynamicImport(importer, { retries: 2, sleep })).rejects.toThrow('broken code')
        expect(importer).toHaveBeenCalledTimes(1)
        expect(sleep).not.toHaveBeenCalled()
    })

    it('handles vite:preloadError once per cooldown window to avoid infinite reload loops', () => {
        const target = new EventTarget()
        const store = new Map<string, string>()
        const storage = {
            getItem: (key: string) => store.get(key) ?? null,
            setItem: (key: string, value: string) => { store.set(key, value) },
        }
        let clock = 100_000
        const reload = vi.fn()

        const cleanup = installVitePreloadErrorHandler({
            target,
            storage,
            now: () => clock,
            reload,
            cooldownMs: 30_000,
        })

        const first = new Event('vite:preloadError', { cancelable: true })
        target.dispatchEvent(first)
        expect(first.defaultPrevented).toBe(true)
        expect(reload).toHaveBeenCalledTimes(1)

        // Inside cooldown: do not trigger another reload.
        clock += 5_000
        const second = new Event('vite:preloadError', { cancelable: true })
        target.dispatchEvent(second)
        expect(second.defaultPrevented).toBe(false)
        expect(reload).toHaveBeenCalledTimes(1)

        // After cooldown: allowed again.
        clock += 30_000
        const third = new Event('vite:preloadError', { cancelable: true })
        target.dispatchEvent(third)
        expect(third.defaultPrevented).toBe(true)
        expect(reload).toHaveBeenCalledTimes(2)

        cleanup()
    })

    it('posts SKIP_WAITING to a waiting service worker before reloading', async () => {
        const postMessage = vi.fn()
        const listeners = new Set<EventListener>()
        const originalSw = navigator.serviceWorker
        Object.defineProperty(navigator, 'serviceWorker', {
            configurable: true,
            value: {
                getRegistration: vi.fn().mockResolvedValue({ waiting: { postMessage } }),
                addEventListener: (_type: string, fn: EventListener) => listeners.add(fn),
                removeEventListener: (_type: string, fn: EventListener) => listeners.delete(fn),
            },
        })
        try {
            const reloadPage = vi.fn()
            await activateWaitingServiceWorkerAndReload({ reloadPage })
            expect(postMessage).toHaveBeenCalledWith({ type: 'SKIP_WAITING' })
            expect(reloadPage).not.toHaveBeenCalled()

            for (const fn of listeners) fn(new Event('controllerchange'))
            expect(reloadPage).toHaveBeenCalledTimes(1)
        } finally {
            Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: originalSw })
        }
    })
})
