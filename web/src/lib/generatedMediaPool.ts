/**
 * Bounded concurrency pool for generated inline media requests.
 *
 * Opening a session with many generated images used to fire every blob fetch
 * simultaneously, saturating mobile HTTP/2 streams and CLI RPC queues and
 * causing cascading timeouts. This pool caps in-flight requests and honours
 * `AbortSignal` both while queued (evicting the entry immediately so off-screen
 * or unmounted cards never start a request) and while in flight (forwarding the
 * signal so the request aborts and releases its slot).
 */

export const GENERATED_MEDIA_MAX_CONCURRENCY = 3

export interface GeneratedMediaPool {
    run<T>(task: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T>
    stats(): { inFlight: number; queued: number }
}

function getAbortReason(signal: AbortSignal): unknown {
    return signal.reason ?? new DOMException('The operation was aborted.', 'AbortError')
}

export function createGeneratedMediaPool(maxConcurrency: number = GENERATED_MEDIA_MAX_CONCURRENCY): GeneratedMediaPool {
    const limit = Math.max(1, Math.floor(maxConcurrency))
    let inFlight = 0

    type QueuedEntry = {
        start: () => void
        reject: (reason: unknown) => void
        signal?: AbortSignal
        onAbort?: () => void
    }

    const queue: QueuedEntry[] = []

    const detachAbortListener = (entry: QueuedEntry) => {
        if (entry.signal && entry.onAbort) {
            entry.signal.removeEventListener('abort', entry.onAbort)
            entry.onAbort = undefined
        }
    }

    const drain = () => {
        while (inFlight < limit && queue.length > 0) {
            const next = queue.shift()!
            detachAbortListener(next)
            if (next.signal?.aborted) {
                next.reject(getAbortReason(next.signal))
                continue
            }
            next.start()
        }
    }

    const execute = <T>(
        task: (signal: AbortSignal) => Promise<T>,
        signal: AbortSignal | undefined,
        resolve: (value: T | PromiseLike<T>) => void,
        reject: (reason?: unknown) => void
    ) => {
        inFlight += 1
        const effectiveSignal = signal ?? new AbortController().signal
        const release = () => {
            inFlight -= 1
            drain()
        }
        Promise.resolve()
            .then(() => {
                if (effectiveSignal.aborted) {
                    throw getAbortReason(effectiveSignal)
                }
                return task(effectiveSignal)
            })
            .then(
                (value) => {
                    release()
                    resolve(value)
                },
                (error) => {
                    release()
                    reject(error)
                }
            )
    }

    return {
        run<T>(task: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
            if (signal?.aborted) {
                return Promise.reject(getAbortReason(signal))
            }

            return new Promise<T>((resolve, reject) => {
                if (inFlight < limit) {
                    execute(task, signal, resolve, reject)
                    return
                }

                const entry: QueuedEntry = {
                    signal,
                    reject,
                    start: () => execute(task, signal, resolve, reject)
                }

                if (signal) {
                    const onAbort = () => {
                        const index = queue.indexOf(entry)
                        if (index !== -1) {
                            queue.splice(index, 1)
                        }
                        detachAbortListener(entry)
                        reject(getAbortReason(signal))
                    }
                    entry.onAbort = onAbort
                    signal.addEventListener('abort', onAbort, { once: true })
                }

                queue.push(entry)
            })
        },

        stats() {
            return { inFlight, queued: queue.length }
        }
    }
}

export const generatedMediaPool: GeneratedMediaPool = createGeneratedMediaPool()
