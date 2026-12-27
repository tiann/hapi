import { z } from 'zod'

export const BackgroundTerminalSchema = z.discriminatedUnion('status', [
    z.object({ status: z.literal('running') }),
    z.object({ status: z.literal('exited'), exitCode: z.number() }),
    z.object({ status: z.literal('unknown') })
])

export const BackgroundMomentSchema = z.enum(['start', 'complete'])

export const BackgroundWorkRefSchema = z.object({
    moment: BackgroundMomentSchema,
    terminal: BackgroundTerminalSchema.optional(),
    /** Agent-native id for diagnostics only, never used for linking. */
    nativeId: z.string().optional()
})

export type BackgroundTerminal = z.infer<typeof BackgroundTerminalSchema>

/** One moment of a background tool call, attached to the row that reports it.
 * The row's call id links every moment to its card.
 */
export type BackgroundWorkRef = z.infer<typeof BackgroundWorkRefSchema>

/** A complete describes a settled command and outranks any start of the same call. */
export function mergeBackgroundWorkRef(stored: unknown, incoming: unknown): BackgroundWorkRef | undefined {
    const parsedStored = stored == null ? null : BackgroundWorkRefSchema.safeParse(stored)
    const parsedIncoming = incoming == null ? null : BackgroundWorkRefSchema.safeParse(incoming)
    const storedRef = parsedStored?.success ? parsedStored.data : undefined
    const incomingRef = parsedIncoming?.success ? parsedIncoming.data : undefined
    if (incomingRef === undefined) return storedRef
    if (storedRef === undefined) return incomingRef
    const tier = (ref: BackgroundWorkRef): number => ref.moment === 'complete' ? 1 : 0
    return tier(incomingRef) >= tier(storedRef) ? incomingRef : storedRef
}

const CLAUDE_RUNNING_PATTERN = /\bCommand running in background with ID: ([A-Za-z0-9][A-Za-z0-9_-]{0,63})(?![\w-])/;
const CLAUDE_MOVED_PATTERN = /\bCommand (?:did not complete within its [^\n]{1,40} timeout and )?was moved to the background \(ID: ([A-Za-z0-9][A-Za-z0-9_-]{0,63})\)/;
const CLAUDE_LAUNCH_PATTERNS = [CLAUDE_RUNNING_PATTERN, CLAUDE_MOVED_PATTERN];

function findWithMatcher(value: unknown, match: (text: string) => string | null): string | null {
    if (typeof value === 'string') return match(value)
    if (Array.isArray(value)) {
        for (const item of value) {
            const id = findWithMatcher(item, match)
            if (id) return id
        }
        return null
    }
    if (typeof value !== 'object' || value === null) return null
    for (const entry of Object.values(value)) {
        const id = findWithMatcher(entry, match)
        if (id) return id
    }
    return null
}

/** Claude appends its own notice after the command output, so the last match is the one for this call. */
function lastMatchId(pattern: RegExp, text: string): string | null {
    let id: string | null = null
    for (const match of text.matchAll(new RegExp(pattern.source, 'g'))) id = match[1] ?? id
    return id
}

/** Extract the native id from one of Claude's background launch notices. */
function claudeBackgroundLaunchId(value: unknown): string | null {
    if (typeof value !== 'string') return null
    for (const pattern of CLAUDE_LAUNCH_PATTERNS) {
        const id = lastMatchId(pattern, value)
        if (id) return id
    }
    return null
}

/** Finds a launch id in Claude tool result text, including nested blocks and structured toolUseResult objects. */
export function findClaudeBackgroundLaunchId(value: unknown): string | null {
    return findWithMatcher(value, claudeBackgroundLaunchId)
}

/** Finds the native id only when Claude moved a foreground command to the background. */
export function findClaudeMovedToBackgroundId(value: unknown): string | null {
    return findWithMatcher(value, (text) => lastMatchId(CLAUDE_MOVED_PATTERN, text))
}

/** Whether any launch notice in a tool result names this native id. */
export function hasClaudeBackgroundLaunchId(value: unknown, id: string): boolean {
    return findWithMatcher(value, (text) => CLAUDE_LAUNCH_PATTERNS.some((pattern) =>
        Array.from(text.matchAll(new RegExp(pattern.source, 'g'))).some((match) => match[1] === id)
    ) ? id : null) !== null
}
