import { useMemo, useRef } from 'react'

/** Compare Map/Set values by size and entries, other values by identity. */
export function haveSameEntries(a: unknown, b: unknown): boolean {
    if (a === b) return true
    if (a instanceof Map && b instanceof Map) {
        if (a.size !== b.size) return false
        for (const [key, value] of a) {
            if (!b.has(key) || b.get(key) !== value) return false
        }
        return true
    }
    if (a instanceof Set && b instanceof Set) {
        if (a.size !== b.size) return false
        for (const value of a) {
            if (!b.has(value)) return false
        }
        return true
    }
    return false
}

/** Keep the previous Map instance while a recomputed one has the same entries. */
export function useStableForkPoints(
    computed: ReadonlyMap<string, string>
): ReadonlyMap<string, string> {
    const previousRef = useRef<ReadonlyMap<string, string> | null>(null)
    return useMemo(() => {
        const previous = previousRef.current
        if (previous && haveSameEntries(previous, computed)) return previous
        previousRef.current = computed
        return computed
    }, [computed])
}
