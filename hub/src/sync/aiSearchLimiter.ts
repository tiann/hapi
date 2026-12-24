export const AI_SEARCH_RATE_LIMIT = 30
export const AI_SEARCH_RATE_WINDOW_MS = 10 * 60 * 1000
export const AI_SEARCH_NAMESPACE_CONCURRENCY = 2
export const AI_SEARCH_RANKER_CONCURRENCY = 4

export type AiSearchLimitResult =
    | { ok: true; release: () => void }
    | { ok: false; error: string }

/**
 * Bounds paid ranking calls, which may share the title provider's quota. The
 * namespace cap is below the ranker cap so one namespace cannot fill a ranker.
 */
export class AiSearchLimiter {
    private readonly startedAt = new Map<string, number[]>()
    private readonly active = new Map<string, number>()

    constructor(private readonly now: () => number = Date.now) {}

    acquire(namespace: string, ranker: string): AiSearchLimitResult {
        const cutoff = this.now() - AI_SEARCH_RATE_WINDOW_MS
        for (const [key, times] of this.startedAt) {
            const recent = times.filter((at) => at > cutoff)
            if (recent.length > 0) this.startedAt.set(key, recent)
            else this.startedAt.delete(key)
        }

        const namespaceKey = `namespace:${namespace}`
        const rankerKey = `ranker:${ranker}`
        if (
            this.count(namespaceKey) >= AI_SEARCH_NAMESPACE_CONCURRENCY
            || this.count(rankerKey) >= AI_SEARCH_RANKER_CONCURRENCY
        ) {
            return { ok: false, error: 'Too many AI searches are running. Try again when one finishes.' }
        }
        const recent = this.startedAt.get(namespace) ?? []
        if (recent.length >= AI_SEARCH_RATE_LIMIT) {
            return {
                ok: false,
                error: `AI search is limited to ${AI_SEARCH_RATE_LIMIT} searches every ${AI_SEARCH_RATE_WINDOW_MS / 60_000} minutes. Try again later.`
            }
        }

        this.startedAt.set(namespace, [...recent, this.now()])
        this.change(namespaceKey, 1)
        this.change(rankerKey, 1)
        let released = false
        return {
            ok: true,
            release: () => {
                if (released) return
                released = true
                this.change(namespaceKey, -1)
                this.change(rankerKey, -1)
            }
        }
    }

    private count(key: string): number {
        return this.active.get(key) ?? 0
    }

    private change(key: string, delta: number): void {
        const next = this.count(key) + delta
        if (next > 0) this.active.set(key, next)
        else this.active.delete(key)
    }
}
