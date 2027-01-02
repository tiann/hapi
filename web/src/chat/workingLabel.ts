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
 * history can replace the tail. The hub's start separates them; without one, the
 * last delivered prompt does. When this page noticed the turn is no boundary: it
 * can be later than the turn's first output.
 */
function getPhase(blocks: readonly ChatBlock[], hubStartedAt: number | null): Phase {
    let afterTool = false
    for (let index = blocks.length - 1; index >= 0; index -= 1) {
        const block = blocks[index]
        if (hubStartedAt !== null && (block.invokedAt ?? block.createdAt) < hubStartedAt) return 'waiting'
        if (block.kind === 'tool-call') {
            if (block.tool.state === 'running' || block.tool.state === 'pending') return block
            // An older call of the same batch can still be running.
            afterTool = true
            continue
        }
        if (block.kind === 'agent-event') continue
        if (block.kind === 'user-text') {
            // Queued behind this turn, steered into it, or, within the hub's
            // turn, either the prompt itself or a steer that lost its flag.
            if (block.invokedAt == null || block.steered || hubStartedAt !== null) continue
            return 'waiting'
        }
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
    /** See getThinkingTitle. */
    thinkingTitle: string | null
    metadata: SessionMetadataSummary | null
    /** Turn start stamped by the hub; it stamps only prompts sent to an idle agent. */
    hubStartedAt: number | null
    /** The hub's start, else when this page saw the turn begin, which can be late. */
    startedAt: number | null
    /** Fixed for the whole turn. */
    wordSeed: number
}): string | null {
    const timed = input.startedAt !== null
    switch (input.flavor) {
        case 'claude': {
            // Claude Code does not report the word its terminal shows, so pick one per turn.
            const word = CLAUDE_WORDS[input.wordSeed % CLAUDE_WORDS.length]
            return timed ? `${word}… (${ELAPSED})` : `${word}…`
        }
        case 'codex': {
            const text = input.thinkingTitle ?? 'Working'
            return timed ? `${text} (${ELAPSED})` : text
        }
        case 'grok': {
            const phase = getPhase(input.blocks, input.hubStartedAt)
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
            const phase = getPhase(input.blocks, input.hubStartedAt)
            if (phase === 'thinking') return 'Thinking'
            const verb = typeof phase === 'string' ? undefined : CURSOR_VERBS[getToolGroupActionKind(phase)]
            return verb ?? (input.model?.toLowerCase().includes('composer') ? 'Composing' : 'Working')
        }
        case 'kimi': {
            const phase = getPhase(input.blocks, input.hubStartedAt)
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
