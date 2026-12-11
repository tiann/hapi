import type { Database } from 'bun:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { isObject } from '@hapi/protocol'
import { stripFunctionsPrefix } from '../utils/toolName'
import { getAllMessages, getMaxSeq, getMessageEpoch, getMessagesAfterSeq } from './messages'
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

/** Add the restricted transcript blocks from one row to the index. Tool
 *  input and output stay opaque, so a call-shaped record inside tool output
 *  cannot prove that the transcript made that call. */
function addMessageToIndex(index: ToolCallInputIndex, content: unknown): void {
    for (const block of toolCallBlocks(content)) {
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

function messageHasSameToolCallInputs(beforeContent: unknown, afterContent: unknown): boolean {
    const before: ToolCallInputIndex = new Map()
    const after: ToolCallInputIndex = new Map()
    addMessageToIndex(before, beforeContent)
    addMessageToIndex(after, afterContent)
    if (before.size !== after.size) return false
    for (const [id, call] of before) {
        const updated = after.get(id)
        if (!updated || call.name !== updated.name || call.ambiguous !== updated.ambiguous || !isDeepStrictEqual(call.input, updated.input)) {
            return false
        }
    }
    return true
}

/**
 * A cold index reads the transcript once. Later appends extend the same map
 * from rows after its cached head, without decoding the earlier transcript.
 * The message epoch changes for structural changes (rewinds, merges and
 * copies), and an in-place call id, name or input edit explicitly invalidates
 * the cache; either case builds a fresh map. Session deletion also ages the
 * generation so a recreated session id cannot reuse the deleted session's
 * index.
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

    let index: ToolCallInputIndex
    let messages: ReturnType<typeof getAllMessages>
    if (cached && cached.generation === generation && cached.epoch === epoch && cached.headSeq < headSeq) {
        index = cached.index
        messages = getMessagesAfterSeq(db, sessionId, cached.headSeq)
    } else {
        index = new Map()
        messages = getAllMessages(db, sessionId)
    }
    for (const message of messages) addMessageToIndex(index, message.content)

    sessions.set(sessionId, { epoch, headSeq, generation, index })
    return index
}

/** Preserve the memo across status, progress and other edits that leave every
 *  call id, name and input unchanged. A real id, name or input edit drops the
 *  whole map so the next verification rebuilds the ambiguity rule from the
 *  transcript. */
export function invalidateToolCallInputIndexForEdit(
    db: Database,
    sessionId: string,
    beforeContent: unknown,
    afterContent: unknown
): void {
    if (messageHasSameToolCallInputs(beforeContent, afterContent)) return
    invalidateToolCallInputIndex(db, sessionId)
}

/** Drop one session's memoized index. An in-place content swap keeps the row's
 *  seq and the message epoch, so the cache key alone cannot see it. */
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

/** Whether an answered entry carries an input that transcript verification
 *  may clear. Async questions retain their copy because their call can move
 *  beyond every page while the question remains open across turns. */
export function copiedInputNeedsVerification(entry: unknown): boolean {
    if (!isObject(entry) || entry.arguments == null) return false
    const tool = typeof entry.tool === 'string' ? stripFunctionsPrefix(entry.tool) : ''
    return tool !== 'request_user_input'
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
    if (!isObject(entry) || !copiedInputNeedsVerification(entry)) return false
    const callId = typeof entry.toolCallId === 'string' && entry.toolCallId.length > 0
        ? entry.toolCallId
        : requestId
    const call = index.get(callId)
    if (!call || call.ambiguous || call.input == null) return false
    return isDeepStrictEqual(call.input, entry.arguments)
}
