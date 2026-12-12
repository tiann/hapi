import { MACHINE_CAPABILITIES } from '@hapi/protocol/runnerCapabilities'
import type { ChatBlock } from '@/chat/types'
import { buildVisibleChatBlocks, type VisibleChatBlock } from '@/chat/toolGroups'
import { assignThreadMessageIds } from '@/lib/assistant-runtime'

/**
 * DSH historical message fork (client view).
 *
 * Old DSH wrappers never persist `metadata.capabilities.conversationHistory`
 * or `conversationHistoryPoints`, so the web derives the entry live instead of
 * rewriting persisted metadata: the DSH flavor, the session's native DSH id
 * and the same machine being online with the `dsh-historical-fork-v1`
 * capability. The hub re-checks every one of these on `/fork-preview` and
 * `/fork`; nothing here authorizes anything.
 */

/** The session facts the machine gate reads (a superset is fine). */
export type DshForkSessionFacts = {
    flavor?: string | null
    machineId?: string | null
    dshSessionId?: string | null
} | null | undefined

/** Minimal machine row shape; `/api/machines` rows satisfy it. */
export type DshForkMachine = {
    id: string
    active: boolean
    metadata?: { capabilities?: string[] } | null
}

/**
 * True when this session's own machine is online and registers the DSH
 * historical-fork capability. Machines that are offline or lack the flag
 * (older runners) keep the entry hidden — no probing, no error.
 */
export function isDshHistoricalForkMachine(
    facts: DshForkSessionFacts,
    machines: readonly DshForkMachine[]
): boolean {
    if (facts?.flavor !== 'dsh' || !facts.dshSessionId || !facts.machineId) return false
    const machine = machines.find((machine) => machine.id === facts.machineId)
    return machine?.active === true
        && machine.metadata?.capabilities?.includes(MACHINE_CAPABILITIES.DshHistoricalFork) === true
}

/**
 * Derive the fork anchors the hub accepts for a DSH conversation: invoked user
 * `localId`s with at least one completed round (invoked user + assistant text)
 * before them. The cut is exclusive — before the selected user — so the child
 * always ends on the previous complete round; the first user turn is therefore
 * never an anchor. This mirrors the hub-side proof's own rule ("no completed
 * DSH turn before the selected HAPI user message") closely enough to avoid
 * offering entries the hub would refuse; the preview stays authoritative.
 *
 * `null` when there is nothing derivable, so callers fall back to persisted
 * `conversationHistoryPoints` for every other flavor.
 */
export function deriveDshHistoryPoints(
    blocks: readonly ChatBlock[],
    visibleOptions: Parameters<typeof buildVisibleChatBlocks>[1]
): Record<string, true> | null {
    const points: Record<string, true> = {}
    let completedRounds = 0
    let roundStarted = false
    let roundHasAssistantText = false
    for (const { block } of assignThreadMessageIds(buildVisibleChatBlocks([...blocks], visibleOptions))) {
        if (isUserTextBlock(block)) {
            if (roundStarted && roundHasAssistantText) completedRounds += 1
            roundStarted = block.invokedAt != null && Boolean(block.localId)
            roundHasAssistantText = false
            if (roundStarted && block.localId && completedRounds >= 1) {
                points[block.localId] = true
            }
        } else if (block.kind === 'agent-text' && block.text.trim().length > 0) {
            // A complete DSH turn always ends with assistant text (the hub-side
            // turn proof requires it); anything else does not close a round.
            roundHasAssistantText = true
        }
    }
    return Object.keys(points).length > 0 ? points : null
}

function isUserTextBlock(block: VisibleChatBlock): block is Extract<VisibleChatBlock, { kind: 'user-text' }> {
    return block.kind === 'user-text'
}
