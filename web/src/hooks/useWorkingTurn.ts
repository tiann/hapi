import { useMemo, useState } from 'react'

/**
 * Start time and word seed of the running turn. The hub stamps only turns that
 * begin with a prompt sent through it. For others, such as a prompt typed in the
 * agent's terminal, count from when this page saw the turn begin; a page opened
 * later has no start to count from.
 */
export function useWorkingTurn(thinking: boolean, hubStartedAt: number | null): {
    startedAt: number | null
    wordSeed: number
} {
    const [turn, setTurn] = useState(() => ({ thinking, seenAt: null as number | null, wordSeed: hubStartedAt ?? Date.now() }))
    let current = turn
    if (turn.thinking !== thinking) {
        const now = Date.now()
        // The hub moves its start while the prompt waits in the queue; the seed stays.
        current = { thinking, seenAt: thinking ? now : null, wordSeed: hubStartedAt ?? now }
        setTurn(current)
    }
    const startedAt = hubStartedAt ?? current.seenAt
    const { wordSeed } = current
    return useMemo(() => ({ startedAt, wordSeed }), [startedAt, wordSeed])
}
