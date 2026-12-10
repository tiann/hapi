import type { Database } from 'bun:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { isObject } from '@hapi/protocol'
import { stripFunctionsPrefix } from '../utils/toolName'
import { getAllMessages, getMaxSeq, getMessageEpoch } from './messages'
import { toolCallBlocks } from './toolCallBlocks'

/** One transcript call, indexed by every id field the link reader uses. */
export type ToolCallInput = {
    name: string
    input: unknown
    /** Two call rows claimed the same id with different non-null inputs. */
    ambiguous: boolean
}

export type ToolCallInputIndex = Map<string, ToolCallInput>

type CachedIndex = { epoch: number; headSeq: number; generation: number; index: ToolCallInputIndex }

const indexByDb = new WeakMap<Database, Map<string, CachedIndex>>()
// One generation per deleted session id, per database: deletion ages it, so
// an index built for one incarnation of a session id never serves a later
// one even if the row comes back with the same head and epoch.
const generationByDb = new WeakMap<Database, Map<string, number>>()

const CALL_ID_FIELDS = ['id', 'callId', 'toolCallId', 'toolUseId', 'tool_use_id'] as const

/**
 * One pass over a session's transcript, keyed by tool-call id. Only the
 * restricted blocks the link reader uses are inspected: a call-shaped record
 * inside a tool's output is not a call the transcript made. Call ids include
 * every field the link reader recognises, so a Codex child question wrapped
 * in an `agent-run-trace` event is found by its `callId` as well as by the
 * event's own `id`.
 *
 * The map is memoized per session until the message head moves, the message
 * epoch changes (rewinds, merges and copies bump it), a tool-call row's
 * content is edited in place (`invalidateToolCallInputIndex` — the row keeps
 * its seq and the epoch, so the two key fields alone cannot see that swap),
 * or the session row is deleted (`evictToolCallInputIndex`, which also ages
 * the generation so a recreated session with the same id, head and epoch
 * cannot reuse the old map). Every mutation of a tool-call row's content
 * must invalidate the session's index before the next verification. This
 * memo keeps a live session from decoding its whole transcript on every
 * agent-state write or cache refresh: calling `getAllMessages` once per
 * completed entry would make a 766-entry session cost tens of seconds
 * instead of one scan.
 */
export function getToolCallInputIndex(db: Database, sessionId: string): ToolCallInputIndex {
    const epoch = getMessageEpoch(db, sessionId)
    const headSeq = getMaxSeq(db, sessionId)
    const generation = generationByDb.get(db)?.get(sessionId) ?? 0
    let sessions = indexByDb.get(db)
    if (!sessions) {
        sessions = new Map()
        indexByDb.set(db, sessions)
    }
    const cached = sessions.get(sessionId)
    if (cached && cached.generation === generation && cached.epoch === epoch && cached.headSeq === headSeq) {
        return cached.index
    }

    const index: ToolCallInputIndex = new Map()
    for (const message of getAllMessages(db, sessionId)) {
        for (const block of toolCallBlocks(message.content)) {
            if (!isObject(block) || (block.type !== 'tool-call' && block.type !== 'tool_use')) continue
            const name = typeof block.name === 'string' ? block.name : ''
            const input = block.input
            for (const field of CALL_ID_FIELDS) {
                const id = block[field]
                if (typeof id !== 'string' || id.length === 0) continue
                const existing = index.get(id)
                if (!existing) {
                    index.set(id, { name, input, ambiguous: false })
                } else if (input != null) {
                    // A re-emitted call may first appear without input and
                    // gain it later; two different inputs for one id cannot
                    // prove which one the answer copied, so keep both out.
                    if (existing.input == null) {
                        existing.input = input
                    } else if (!isDeepStrictEqual(existing.input, input)) {
                        existing.ambiguous = true
                    }
                }
            }
        }
    }

    sessions.set(sessionId, { epoch, headSeq, generation, index })
    return index
}

/**
 * Drop one session's memoized index. Any mutation of a tool-call row's
 * content must call this before the next verification: an in-place content
 * swap keeps the row's seq and the message epoch, so the cache key alone
 * cannot see it and a stale map would prove an input the transcript no
 * longer carries.
 */
export function invalidateToolCallInputIndex(db: Database, sessionId: string): void {
    indexByDb.get(db)?.delete(sessionId)
}

/**
 * Drop a deleted session's memoized index and age its generation, so a
 * session recreated with the same id, head and epoch cannot reuse the old
 * map. Called when the session row is deleted.
 */
export function evictToolCallInputIndex(db: Database, sessionId: string): void {
    invalidateToolCallInputIndex(db, sessionId)
    let generations = generationByDb.get(db)
    if (!generations) {
        generations = new Map()
        generationByDb.set(db, generations)
    }
    generations.set(sessionId, (generations.get(sessionId) ?? 0) + 1)
}

/**
 * Whether a completed request's copied input is provably duplicated by its
 * transcript call. The identity rule matches the client contract: the
 * optional `toolCallId`, or the request id when the writer omitted it
 * (Claude's permission request id is the `tool_use` block id).
 *
 * Matching is strict: the call must exist, carry a non-null input, and that
 * input must be deep-equal to the copied one. This is the predicate Claude's
 * own permission handler uses to correlate a request with its `tool_use`.
 * An async question stays open across turns, so its call can sit beyond every
 * page and lookback; it always keeps the copy. ACP writers can omit the
 * input, and Codex approvals carry fields the rendered call does not, so a
 * non-equal input keeps the copy as well.
 */
export function transcriptCarriesInput(
    entry: unknown,
    requestId: string,
    index: ToolCallInputIndex
): boolean {
    if (!isObject(entry) || entry.arguments == null) return false
    const tool = typeof entry.tool === 'string' ? stripFunctionsPrefix(entry.tool) : ''
    if (tool === 'request_user_input') return false
    const callId = typeof entry.toolCallId === 'string' && entry.toolCallId.length > 0
        ? entry.toolCallId
        : requestId
    const call = index.get(callId)
    if (!call || call.ambiguous || call.input == null) return false
    return isDeepStrictEqual(call.input, entry.arguments)
}
