import { useMemo, useState } from 'react'
import { useHubClock } from '@/lib/app-context'

/**
 * Start time, on the hub's clock, and word seed of the running turn. The hub stamps
 * only turns that begin with a prompt sent to an idle agent. For others, such as a
 * scheduled prompt or one typed in the agent's terminal, use the moment this page
 * saw the turn begin; a page opened later has no start to count from.
 */
export function useWorkingTurn(thinking: boolean, hubStartedAt: number | null): {
    startedAt: number | null
    wordSeed: number
} {
    const hubClock = useHubClock()
    const readClock = () => Math.round(hubClock?.now() ?? Date.now())
    const [turn, setTurn] = useState(() => ({ thinking, seenAt: null as number | null, wordSeed: hubStartedAt ?? readClock() }))
    let current = turn
    if (turn.thinking !== thinking) {
        const now = readClock()
        // The hub moves its start while the prompt waits in the queue; the seed stays.
        current = { thinking, seenAt: thinking ? now : null, wordSeed: hubStartedAt ?? now }
        setTurn(current)
    }
    const startedAt = hubStartedAt ?? current.seenAt
    const { wordSeed } = current
    return useMemo(() => ({ startedAt, wordSeed }), [startedAt, wordSeed])
}
