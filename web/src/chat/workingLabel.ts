import type { ChatBlock, ToolCallBlock } from '@/chat/types'
import type { SessionMetadataSummary } from '@/types/api'
import { formatDuration } from '@/chat/presentation'
import { getToolGroupActionKind, type ToolGroupActionKind } from '@/chat/toolGroups'
import { getToolPresentation } from '@/components/ToolCard/knownTools'

/** Where a working label shows the turn's elapsed time. */
export const ELAPSED = '{elapsed}'

const CLAUDE_WORDS = [
    "Accomplishing", "Actioning", "Actualizing", "Baking", "Booping", "Brewing",
    "Calculating", "Cerebrating", "Channelling", "Churning", "Clauding", "Coalescing",
    "Cogitating", "Computing", "Combobulating", "Concocting", "Conjuring", "Considering",
    "Contemplating", "Cooking", "Crafting", "Creating", "Crunching", "Deciphering",
    "Deliberating", "Determining", "Discombobulating", "Divining", "Doing", "Effecting",
    "Elucidating", "Enchanting", "Envisioning", "Finagling", "Flibbertigibbeting",
    "Forging", "Forming", "Frolicking", "Generating", "Germinating", "Hatching",
    "Herding", "Honking", "Ideating", "Imagining", "Incubating", "Inferring",
    "Manifesting", "Marinating", "Meandering", "Moseying", "Mulling", "Mustering",
    "Musing", "Noodling", "Percolating", "Perusing", "Philosophising", "Pontificating",
    "Pondering", "Processing", "Puttering", "Puzzling", "Reticulating", "Ruminating",
    "Scheming", "Schlepping", "Shimmying", "Simmering", "Smooshing", "Spelunking",
    "Spinning", "Stewing", "Sussing", "Synthesizing", "Thinking", "Tinkering",
    "Transmuting", "Unfurling", "Unravelling", "Vibing", "Wandering", "Whirring",
    "Wibbling", "Wizarding", "Working", "Wrangling"
]

const CURSOR_VERBS: Partial<Record<ToolGroupActionKind, string>> = {
    read: 'Reading',
    search: 'Searching',
    web: 'Searching',
    command: 'Running',
    mutation: 'Editing'
}

type Phase = 'waiting' | 'thinking' | 'responding' | ToolCallBlock

/**
 * What the agent is doing, judged from this turn's newest blocks. The blocks on
 * screen can belong to an earlier turn: a queued prompt is not shown yet, and
 * history can replace the tail. Without a start time they cannot be told apart.
 */
function getPhase(blocks: readonly ChatBlock[], turnStartedAt: number | null): Phase {
    if (turnStartedAt === null) return 'waiting'
    let afterTool = false
    for (let index = blocks.length - 1; index >= 0; index -= 1) {
        const block = blocks[index]
        if ((block.invokedAt ?? block.createdAt) < turnStartedAt) return 'waiting'
        if (block.kind === 'tool-call') {
            if (block.tool.state === 'running' || block.tool.state === 'pending') return block
            // An older call of the same batch can still be running.
            afterTool = true
            continue
        }
        if (block.kind === 'agent-event') continue
        // A prompt queued behind this turn is not part of it.
        if (block.kind === 'user-text' && block.invokedAt == null) continue
        if (afterTool) return 'waiting'
        if (block.kind === 'agent-reasoning') return 'thinking'
        if (block.kind === 'agent-text') return 'responding'
        return 'waiting'
    }
    return 'waiting'
}

/**
 * The status text the agent's own terminal shows during a turn, or null when
 * it shows only an animation. Nothing one agent does is copied to another.
 */
export function getWorkingLabel(input: {
    flavor: string | null
    model: string | null
    blocks: readonly ChatBlock[]
    metadata: SessionMetadataSummary | null
    /** Turn start on the hub's clock; null when the turn did not begin with a prompt through the hub. */
    turnStartedAt: number | null
    /** Whether the caller has a start time to count from. */
    timed: boolean
    /** Fixed for the whole turn. */
    wordSeed: number
}): string | null {
    const { timed } = input
    switch (input.flavor) {
        case 'claude': {
            // Claude Code does not report the word its terminal shows, so pick one per turn.
            const word = CLAUDE_WORDS[input.wordSeed % CLAUDE_WORDS.length]
            return timed ? `${word}… (${ELAPSED})` : `${word}…`
        }
        case 'codex':
            return timed ? `Working (${ELAPSED})` : 'Working'
        case 'grok': {
            const phase = getPhase(input.blocks, input.turnStartedAt)
            const text = phase === 'waiting' ? 'Waiting for response'
                : phase === 'thinking' ? 'Thinking'
                    : phase === 'responding' ? 'Responding'
                        : getToolPresentation({
                            toolName: phase.tool.name,
                            input: phase.tool.input,
                            result: phase.tool.result,
                            childrenCount: phase.children.length,
                            description: phase.tool.nativeTitle ?? phase.tool.description,
                            metadata: input.metadata
                        }).title
            return timed ? `${text}… ${ELAPSED}` : `${text}…`
        }
        case 'cursor': {
            const phase = getPhase(input.blocks, input.turnStartedAt)
            if (phase === 'thinking') return 'Thinking'
            const verb = typeof phase === 'string' ? undefined : CURSOR_VERBS[getToolGroupActionKind(phase)]
            return verb ?? (input.model?.toLowerCase().includes('composer') ? 'Composing' : 'Working')
        }
        case 'kimi': {
            const phase = getPhase(input.blocks, input.turnStartedAt)
            if (phase !== 'thinking' && phase !== 'responding') return null
            return timed ? `Working for ${ELAPSED}` : 'Working…'
        }
        case 'opencode':
            return null
        case 'copilot':
            return 'Thinking'
        default:
            return 'Working'
    }
}

export function formatWorkingElapsed(ms: number): string {
    const seconds = Math.max(0, Math.floor(ms / 1000))
    return seconds < 60 ? `${seconds}s` : formatDuration(seconds * 1000)
}
