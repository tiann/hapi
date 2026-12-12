import type { ClientToServerEvents } from '@hapi/protocol'
import { z } from 'zod'
import { randomUUID } from 'node:crypto'
import type { CopilotAgentMode } from '@hapi/protocol'
import type { AgentState, BackgroundTask, CodexCollaborationMode, Metadata, PermissionMode } from '@hapi/protocol/types'
import { getToolCallId, isRedundantGoalStatusEventContent } from '@hapi/protocol/messages'
import type { Store, StoredSession } from '../../../store'
import type { SyncEvent } from '../../../sync/syncEngine'
import { extractTodoWriteTodosFromMessageContent } from '../../../sync/todos'
import { extractTeamStateFromMessageContent, applyTeamStateDelta } from '../../../sync/teams'
import { extractBackgroundTasks } from '../../../sync/backgroundTasks'
import { shouldRecordSessionActivity } from '../../../sync/sessionActivity'
import type { CliSocketWithData } from '../../socketTypes'
import type { SessionEndReason } from '@hapi/protocol'
import type { AccessErrorReason, AccessResult } from './types'
import { getConfiguration } from '../../../configuration'
import { stripExternalRefsWhenAwarenessDisabled, externalRefsInMetadataValid } from '../../../sync/externalRefsPolicy'
import { cliMetadataWaitingValid } from '../../../sync/waitingMetadataPolicy'

export { cliMetadataWaitingValid }

/**
 * Last-resort bound for a steer dispatch the CLI never settles and whose
 * socket never drops. Normal lifetime ends at settlement (consumed,
 * indeterminate, requeue) or connection loss; it must not follow
 * `HAPI_SESSION_IDLE_TIMEOUT_MS`, which a short idle setting would turn into
 * an expiry while the steered turn is still running.
 */
const STEER_DISPATCH_ORPHAN_TTL_MS = 24 * 60 * 60 * 1000

function gateExternalRefs(metadata: unknown): unknown {
    let awarenessEnabled = false
    try {
        awarenessEnabled = getConfiguration().githubPrAwareness
    } catch {
        awarenessEnabled = false
    }
    return stripExternalRefsWhenAwarenessDisabled(metadata, awarenessEnabled)
}

type SessionAlivePayload = {
    sid: string
    time: number
    thinking?: boolean
    mode?: 'local' | 'remote'
    permissionMode?: PermissionMode
    model?: string | null
    modelReasoningEffort?: string | null
    effort?: string | null
    serviceTier?: string | null
    collaborationMode?: CodexCollaborationMode
    copilotAgentMode?: CopilotAgentMode
}

type SessionEndPayload = {
    sid: string
    time: number
    reason?: SessionEndReason
}

type SessionReadyPayload = {
    sid: string
    time: number
}

type ResolveSessionAccess = (sessionId: string, opts?: { fresh?: boolean }) => AccessResult<StoredSession>

type EmitAccessError = (scope: 'session' | 'machine', id: string, reason: AccessErrorReason) => void

type UpdateMetadataHandler = ClientToServerEvents['update-metadata']
type UpdateStateHandler = ClientToServerEvents['update-state']

const messageSchema = z.object({
    sid: z.string(),
    message: z.union([z.string(), z.unknown()]),
    localId: z.string().optional(),
    // Client-provided origin timestamp (epoch ms) — e.g. a Claude transcript
    // entry's own `timestamp`. Only honored for agent messages (no localId);
    // see addMessage in messages.ts.
    createdAt: z.number().optional()
})

const updateMetadataSchema = z.object({
    sid: z.string(),
    expectedVersion: z.number().int(),
    metadata: z.unknown()
})

const updateStateSchema = z.object({
    sid: z.string(),
    expectedVersion: z.number().int(),
    agentState: z.unknown().nullable()
})

// Hub-only merge/clear/title links. CLI update-metadata must not forge or erase them
// (same strip/restore as supersededBySessionId — see sessionHandlers.test.ts).
const HUB_OWNED_METADATA_KEYS = [
    'codexImportedAt',
    'opencodeRewind',
    'supersededBySessionId',
    'opencodeClearOperation',
    'opencodeForkPending',
    'titleSuggestionAutoAttemptedAt',
    'titleSuggestionTurn',
    'jobsAcceptedFromSessionIds',
    'jobsTransferredToSessionId',
    'jobKeyRedirects',
    'promptTitle',
    'translateInput',
    'groupLeaderId'
] as const

function preserveHubOwnedMetadata(incoming: unknown, current: unknown): unknown {
    if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) return incoming
    const next = { ...(incoming as Record<string, unknown>) }
    const existing = current && typeof current === 'object' && !Array.isArray(current)
        ? current as Record<string, unknown>
        : {}
    for (const key of HUB_OWNED_METADATA_KEYS) {
        if (Object.prototype.hasOwnProperty.call(existing, key)) next[key] = existing[key]
        else delete next[key]
    }
    const rewind = existing.opencodeRewind as { phase?: string } | undefined
    if (rewind && ['reserved', 'prepared', 'unknown'].includes(rewind.phase ?? '')) {
        for (const key of ['opencodeHistoryCheckpoint', 'conversationHistoryIndexes', 'conversationHistoryPoints']) next[key] = existing[key]
    }
    return next
}

export type SessionHandlersDeps = {
    store: Store
    resolveSessionAccess: ResolveSessionAccess
    emitAccessError: EmitAccessError
    onSessionAlive?: (payload: SessionAlivePayload) => void
    onSessionReady?: (payload: SessionReadyPayload) => void
    onSessionEnd?: (payload: SessionEndPayload) => void
    onWebappEvent?: (event: SyncEvent) => void
    onBackgroundTasks?: (sessionId: string, tasks: BackgroundTask[]) => void
    onSessionActivity?: (sessionId: string, updatedAt: number) => void
    /** tiann/hapi#1820: any message is agent progress, either direction. */
    onAgentProgress?: (sessionId: string, at: number) => void
    /** Delegates session-end immediate-queue sweep to the MessageService layer. */
    onSweepImmediateQueued?: (sessionId: string, now: number) => void
    /** Drops the queued-thinking grace so synchronous CLI handlers (e.g. slash
     *  commands) don't leave the spinner stuck for the full grace window. */
    onMessagesConsumed?: (sessionId: string) => void
    /** Fired on CONFIRMED prompt consumption (#1717). */
    onPromptDelivered?: (sessionId: string, deliveredAt: number) => void
    /** #1717: the next turn is maintenance, so it must not clear the footer. */
    onMaintenanceTurn?: (sessionId: string) => void
}

export function registerSessionHandlers(socket: CliSocketWithData, deps: SessionHandlersDeps): void {
    const { store, resolveSessionAccess, emitAccessError, onSessionAlive, onSessionReady, onSessionEnd, onWebappEvent, onBackgroundTasks, onSessionActivity, onAgentProgress, onSweepImmediateQueued, onMessagesConsumed, onPromptDelivered, onMaintenanceTurn } = deps
    const dispatches = new Map<string, {
        sid: string; localId: string; dispatchId: string; messageId: string
        expiresAt: number; timer: ReturnType<typeof setTimeout>; at?: number
    }>()
    const liveTimeFloors = new Map<string, number>()
    const forgetDispatch = (key: string, notify = true) => {
        const dispatch = dispatches.get(key)
        if (!dispatch) return
        dispatches.delete(key)
        clearTimeout(dispatch.timer)
        const { sid, localId, dispatchId, messageId, at } = dispatch
        if (store.messages.liveSteerDispatches.get(key) === dispatch) store.messages.liveSteerDispatches.delete(key)
        if (notify && at !== undefined) {
            onWebappEvent?.({ type: 'agy-steer-placement', sessionId: sid, localId, dispatchId, messageId, placed: false })
        }
    }
    const activeDispatchRow = (key: string, dispatchId: unknown) => {
        const dispatch = dispatches.get(key)
        if (!dispatch || dispatch.dispatchId !== dispatchId || dispatch.expiresAt <= Date.now()
            || store.messages.liveSteerDispatches.get(key) !== dispatch) return null
        const row = store.messages.getMessageById(dispatch.sid, dispatch.messageId)
        return row?.localId === dispatch.localId && row.invokedAt === null && row.deliveryPending ? row : null
    }
    socket.on('disconnect', () => {
        for (const key of dispatches.keys()) forgetDispatch(key)
        liveTimeFloors.clear()
    })

    socket.on('native-queue-message', data => {
        const parsed = z.object({ sid: z.string(), localId: z.string().min(1), text: z.string().nullable() }).safeParse(data)
        if (!parsed.success) return
        const { sid, localId, text } = parsed.data
        // Fresh resolve: the capabilities gate below decides whether the
        // queue ledger is written, and capabilities can change via metadata
        // writes (e.g. a merge copying capabilities onto this session) — a
        // memo snapshot could silently drop or wrongly accept the entry.
        // Queued input is human-paced, not a stream hot path.
        const access = resolveSessionAccess(sid, { fresh: true })
        if (!access.ok) { emitAccessError('session', sid, access.reason); return }
        const metadata = access.value.metadata as Metadata | null
        if (!metadata?.capabilities?.concurrentClients) return
        if (text === null) {
            const prior = store.messages.lookupQueuedMessage(sid, localId)
            if ('resolvedId' in prior && store.messages.deleteQueuedMessageById(sid, localId)) {
                onWebappEvent?.({ type: 'message-cancelled', sessionId: sid, messageId: prior.resolvedId, localId })
            }
        } else {
            const message = store.messages.syncNativeQueuedMessage(sid, localId, text)
            onWebappEvent?.({ type: 'message-received', sessionId: sid, message })
        }
    })

    socket.on('message', (data: unknown) => {
        const parsed = messageSchema.safeParse(data)
        if (!parsed.success) {
            return
        }

        const { sid, localId, createdAt } = parsed.data
        const raw = parsed.data.message

        const content = typeof raw === 'string'
            ? (() => {
                try {
                    return JSON.parse(raw) as unknown
                } catch {
                    return raw
                }
            })()
            : raw

        const sessionAccess = resolveSessionAccess(sid)
        if (!sessionAccess.ok) {
            emitAccessError('session', sid, sessionAccess.reason)
            return
        }
        const session = sessionAccess.value

        if (isRedundantGoalStatusEventContent(content)) {
            return
        }

        // A background-task snapshot is session state, not chat: apply it
        // without storing a hidden row.
        const backgroundTasks = extractBackgroundTasks(content)
        if (backgroundTasks !== null) {
            onBackgroundTasks?.(sid, backgroundTasks)
            return
        }

        const wasStored = Boolean(localId && store.messages.lookupQueuedMessage(sid, localId).status !== 'absent')
        // ACP agents re-emit one tool call under a stable callId for every
        // state tick. When that callId is still live in the session tail, fold
        // the tick into the call's existing row instead of appending another
        // one, and broadcast the merged row under its original id/seq so
        // clients upsert it in place. Peer CLIs in the session room dedupe
        // that re-emit by message id, harmlessly: only user rows reach a
        // consumer there (onUserMessage), agent rows do not.
        const callId = getToolCallId(content)
        const floor = liveTimeFloors.get(sid)
        if (floor !== undefined && Date.now() >= floor) liveTimeFloors.delete(sid)
        const liveFloor = !localId && createdAt === undefined ? floor : undefined
        const stored = callId !== null && !wasStored
            ? store.messages.upsertToolCallMessage(sid, content, callId, localId, createdAt, liveFloor)
            : store.messages.addMessageSweepingLiveSnapshots(sid, content, localId, undefined, createdAt, liveFloor)
        const msg = stored.message
        // A merged row keeps its first snapshot's createdAt for stable
        // ordering, but derived todo/team versions must strictly advance
        // (setSessionTodos/setSessionTeamState gate on *_updated_at < candidate),
        // so stamp them at merge time instead.
        const derivedAt = stored.updated ? Math.max(Date.now(), msg.createdAt + 1) : msg.createdAt
        // A merged row keeps its first snapshot's createdAt for stable
        // ordering, but each repeated tick must still advance the
        // keepalive-idle clock: feeding onAgentProgress the frozen
        // first-snapshot timestamp lets an ACP call with thinking=false and
        // no background task be marked idle despite fresh updates.
        const progressAt = stored.updated ? Date.now() : msg.createdAt
        // The durable row already exists; replay must not be mistaken for
        // fresh agent progress or trigger another round of UI updates.
        if (wasStored) return

        // A reasoning stream arrives as a series of growing snapshots under one
        // stable id, so a stream should cost one row rather than one per
        // interval. The addMessageSweepingLiveSnapshots call above already
        // retired the earlier live snapshots of the incoming message's own
        // reasoning/text streams in the same transaction (INSERT first, then
        // DELETE — a crash rolls back both, so the stream never loses its
        // newest row). Tool-call content never carries a stream id, so the
        // upsert branch needs no sweep. Only rows marked live are eligible;
        // the settled message that closes a stream survives and also sweeps
        // up its own leftovers.

        // tiann/hapi#1820: every stored message proves the agent is doing
        // something, so it refreshes the keepalive-idle clock. Only human
        // turns additionally bump `updatedAt` (list ordering).
        onAgentProgress?.(sid, progressAt)

        if (shouldRecordSessionActivity(content)) {
            onSessionActivity?.(sid, msg.createdAt)
        }

        const todos = extractTodoWriteTodosFromMessageContent(content)
        if (todos) {
            const updated = store.sessions.setSessionTodos(sid, todos, derivedAt, session.namespace)
            if (updated) {
                const stored = store.sessions.getSession(sid)
                onWebappEvent?.({
                    type: 'session-updated',
                    sessionId: sid,
                    data: {
                        todos: {
                            version: stored?.todosUpdatedAt ?? msg.createdAt,
                            value: todos
                        },
                        updatedAt: stored?.updatedAt ?? msg.createdAt
                    }
                })
            }
        }

        const teamDelta = extractTeamStateFromMessageContent(content)
        if (teamDelta) {
            const existingSession = store.sessions.getSession(sid)
            const existingTeamState = existingSession?.teamState as import('@hapi/protocol/types').TeamState | null | undefined
            const newTeamState = applyTeamStateDelta(existingTeamState ?? null, teamDelta)
            const updated = store.sessions.setSessionTeamState(sid, newTeamState, derivedAt, session.namespace)
            if (updated) {
                const stored = store.sessions.getSession(sid)
                // Versioned clear: value null = TeamDelete. Consumers gate on
                // version (store team_state_updated_at) so dual SSE cannot
                // resurrect a deleted team from a lagged older event.
                onWebappEvent?.({
                    type: 'session-updated',
                    sessionId: sid,
                    data: {
                        teamState: {
                            version: stored?.teamStateUpdatedAt ?? msg.createdAt,
                            value: newTeamState
                        },
                        updatedAt: stored?.updatedAt ?? msg.createdAt
                    }
                })
            }
        }

        const update = {
            id: randomUUID(),
            seq: msg.seq,
            createdAt: Date.now(),
            body: {
                t: 'new-message' as const,
                sid,
                message: {
                    id: msg.id,
                    seq: msg.seq,
                    createdAt: msg.createdAt,
                    localId: msg.localId,
                    content: msg.content
                }
            }
        }
        socket.to(`session:${sid}`).emit('update', update)

        onWebappEvent?.({
            type: 'message-received',
            sessionId: sid,
            message: {
                id: msg.id,
                seq: msg.seq,
                localId: msg.localId,
                content: msg.content,
                createdAt: msg.createdAt,
                // Hub arrival must survive the hop into ingestion: without it
                // the footer falls back to the runner's clock and a slow-clock
                // agent's genuine blocker is rejected (#1717).
                receivedAt: msg.receivedAt,
                invokedAt: msg.invokedAt,
                ...(msg.contentRevision ? { contentRevision: msg.contentRevision } : {})
            }
        })
    })

    const handleUpdateMetadata: UpdateMetadataHandler = (data, cb) => {
        // The acknowledgement is the client's to send; one that leaves it out must not take the hub down.
        const reply = typeof cb === 'function' ? cb : () => {}
        const parsed = updateMetadataSchema.safeParse(data)
        if (!parsed.success) {
            reply({ result: 'error' })
            return
        }

        const { sid, metadata, expectedVersion } = parsed.data
        // Fresh resolve: preserveHubOwnedMetadata below merges against
        // sessionAccess.value.metadata, so the base must be the live row.
        // A memo-stale base would drop a concurrently-set hub-owned key or
        // resurrect a concurrently-cleared one in this very write.
        const sessionAccess = resolveSessionAccess(sid, { fresh: true })
        if (!sessionAccess.ok) {
            reply({ result: 'error', reason: sessionAccess.reason })
            return
        }

        const gatedMetadata = gateExternalRefs(metadata)
        if (!externalRefsInMetadataValid(gatedMetadata)) {
            reply({ result: 'error' })
            return
        }
        if (!cliMetadataWaitingValid(gatedMetadata)) {
            reply({ result: 'error' })
            return
        }

        const result = store.sessions.updateSessionMetadata(
            sid,
            preserveHubOwnedMetadata(gatedMetadata, sessionAccess.value.metadata),
            expectedVersion,
            sessionAccess.value.namespace
        )
        if (result.result === 'success') {
            reply({ result: 'success', version: result.version, metadata: result.value })
        } else if (result.result === 'version-mismatch') {
            reply({ result: 'version-mismatch', version: result.version, metadata: result.value })
        } else {
            reply({ result: 'error' })
        }

        if (result.result === 'success') {
            const stored = store.sessions.getSession(sid)
            const update = {
                id: randomUUID(),
                seq: Date.now(),
                createdAt: Date.now(),
                body: {
                    t: 'update-session' as const,
                    sid,
                    // Broadcast the persisted (merged) value, not the pre-merge
                    // payload — otherwise other CLIs in the session room would
                    // overwrite their local cache with a tokenless metadata
                    // snapshot even though the DB row was preserved.
                    // See store.sessions.mergeSessionMetadata for the merge
                    // contract.
                    metadata: { version: result.version, value: result.value },
                    agentState: null
                }
            }
            socket.to(`session:${sid}`).emit('update', update)
            onWebappEvent?.({
                type: 'session-updated',
                sessionId: sid,
                // The unknown-cast here mirrors the schema's MetadataSchema.nullable()
                // shape: the store returns raw JSON, the wire schema parses it on
                // both ends. Keeping the broadcast shape identical to the socket.io
                // `update-session` body (line ~213) lets the same patch travel
                // through both fan-out channels without divergence.
                data: {
                    metadata: { version: result.version, value: result.value as Metadata | null },
                    updatedAt: stored?.updatedAt ?? Date.now()
                }
            })
        }
    }

    socket.on('update-metadata', handleUpdateMetadata)

    const handleUpdateState: UpdateStateHandler = (data, cb) => {
        // The acknowledgement is the client's to send; one that leaves it out must not take the hub down.
        const reply = typeof cb === 'function' ? cb : () => {}
        const parsed = updateStateSchema.safeParse(data)
        if (!parsed.success) {
            reply({ result: 'error' })
            return
        }

        const { sid, agentState, expectedVersion } = parsed.data
        const sessionAccess = resolveSessionAccess(sid)
        if (!sessionAccess.ok) {
            reply({ result: 'error', reason: sessionAccess.reason })
            return
        }

        const result = store.sessions.updateSessionAgentState(
            sid,
            agentState,
            expectedVersion,
            sessionAccess.value.namespace
        )
        if (result.result === 'success') {
            reply({ result: 'success', version: result.version, agentState: result.value })
        } else if (result.result === 'version-mismatch') {
            reply({ result: 'version-mismatch', version: result.version, agentState: result.value })
        } else {
            reply({ result: 'error' })
        }

        if (result.result === 'success') {
            const stored = store.sessions.getSession(sid)
            const update = {
                id: randomUUID(),
                seq: Date.now(),
                createdAt: Date.now(),
                body: {
                    t: 'update-session' as const,
                    sid,
                    metadata: null,
                    agentState: { version: result.version, value: agentState }
                }
            }
            socket.to(`session:${sid}`).emit('update', update)
            onWebappEvent?.({
                type: 'session-updated',
                sessionId: sid,
                data: {
                    agentState: { version: result.version, value: agentState as AgentState | null },
                    updatedAt: stored?.updatedAt ?? Date.now()
                }
            })
        }
    }

    socket.on('update-state', handleUpdateState)

    socket.on('session-alive', (data: SessionAlivePayload) => {
        if (!data || typeof data.sid !== 'string' || typeof data.time !== 'number') {
            return
        }
        const sessionAccess = resolveSessionAccess(data.sid)
        if (!sessionAccess.ok) {
            emitAccessError('session', data.sid, sessionAccess.reason)
            return
        }
        onSessionAlive?.(data)
    })

    socket.on('session-ready', (data: SessionReadyPayload) => {
        if (!data || typeof data.sid !== 'string' || typeof data.time !== 'number') {
            return
        }
        const sessionAccess = resolveSessionAccess(data.sid)
        if (!sessionAccess.ok) {
            emitAccessError('session', data.sid, sessionAccess.reason)
            return
        }
        onSessionReady?.(data)
    })

    socket.on('agy-steer-placement', data => {
        if (!data || typeof data.sid !== 'string' || typeof data.localId !== 'string'
            || typeof data.dispatchId !== 'string' || typeof data.placed !== 'boolean') return
        const access = resolveSessionAccess(data.sid, { fresh: true })
        if (!access.ok || (access.value.metadata as Metadata | null)?.flavor !== 'agy') return
        const key = JSON.stringify([data.sid, data.localId])
        const dispatch = dispatches.get(key)
        if (!dispatch || dispatch.dispatchId !== data.dispatchId) return
        if (!data.placed) {
            forgetDispatch(key)
            return
        }
        const row = activeDispatchRow(key, data.dispatchId)
        if (!row || dispatch.at !== undefined) return
        const before = store.messages.getNewestMessagePosition(data.sid, true)
        const at = Math.max(Date.now(), before ? before.at + Number(row.seq <= before.seq) : 0)
        dispatch.at = at
        liveTimeFloors.set(data.sid, Math.max(liveTimeFloors.get(data.sid) ?? 0, at))
        onWebappEvent?.({ type: 'agy-steer-placement', sessionId: data.sid, localId: data.localId,
            dispatchId: data.dispatchId, messageId: row.id, placed: true })
    })

    socket.on('messages-consumed', (data: { sid: string; localIds: string[]; clearQueuedThinkingGrace?: boolean; steered?: boolean; maintenance?: boolean; dispatchId?: string }) => {
        if (!data || typeof data.sid !== 'string' || !Array.isArray(data.localIds)) {
            return
        }
        const localIds = data.localIds.filter((id): id is string => typeof id === 'string')
        if (localIds.length === 0) {
            return
        }
        const sessionAccess = resolveSessionAccess(data.sid)
        if (!sessionAccess.ok) {
            emitAccessError('session', data.sid, sessionAccess.reason)
            return
        }
        const key = JSON.stringify([data.sid, localIds[0]])
        const dispatch = data.steered && localIds.length === 1 ? dispatches.get(key) : undefined
        const row = dispatch?.at === undefined ? null : activeDispatchRow(key, data.dispatchId)
        const invokedAt = row && dispatch?.at !== undefined ? dispatch.at : Date.now()
        // Cursor readers paginate from the full head, including queued rows.
        // A placed confirmation that lands at the head (equal position, the
        // steer itself unchanged) also invalidates: readers already past that
        // position get an empty incremental page and would keep the row
        // queued, so only the epoch bump's reset verdict re-delivers it.
        // A confirmation placed strictly beyond the head needs no bump —
        // forward readers encounter the row on their next page.
        const head = row ? store.messages.getNewestMessagePosition(data.sid) : null
        const invalidate = Boolean(row && head && (invokedAt < head.at || (invokedAt === head.at && row.seq <= head.seq)))
        let consumed: { sessionUpdatedAt: number; messageEpoch: number; previousEpoch?: number; consumed: number }
        // Only rows that were still uninvoked count as newly delivered. A
        // replayed acknowledgement after the turn already finished blocked,
        // and one naming unknown local ids, consume nothing — clearing on
        // those erased a blocker the agent genuinely reported (#1717).
        let newlyDelivered = false
        try {
            consumed = store.recordMessagesConsumed(
                data.sid,
                localIds,
                invokedAt,
                sessionAccess.value.namespace,
                invalidate,
                // Persist the disposition, not just the live decision below:
                // the backfill, rewind and merge paths re-derive "was this
                // answered?" from the transcript long afterwards, and
                // `invoked_at` alone reads a locally handled command as an
                // answer the agent never received (#1717).
                { agentDelivered: data.clearQueuedThinkingGrace !== true && data.maintenance !== true }
            )
            newlyDelivered = consumed.consumed > 0
        } catch (err) {
            console.error('recordMessagesConsumed failed', err)
            return
        }

        try {
            onSessionActivity?.(data.sid, consumed.sessionUpdatedAt)
        } catch (err) {
            console.error('onSessionActivity failed', err)
        }

        // #1717: the blocker clears when the agent actually RECEIVES the
        // prompt, not when the hub optimistically queues it. Clearing at
        // queue time erased a footer on an idempotent retry of an
        // already-consumed message (no new turn started), and on a prompt
        // cancelled before it was ever delivered.
        //
        // `clearQueuedThinkingGrace` is the CLI saying it consumed the row
        // synchronously and no agent turn will follow: a slash command it
        // handled itself (Copilot `/model`, Pi `/stats`), a message it rejected
        // or aborted, or a steer that failed. The operator typed something, so
        // the row counts as consumed — but the agent never saw it, so whatever
        // it was waiting on is still unanswered. A successful steer reaches the
        // agent and reports `steered` instead, so it still clears.
        //
        // `maintenance` is the same statement on a separate axis: OpenCode
        // acknowledges /compact when it DEQUEUES the command, before
        // compaction starts, so that consumed a command rather than delivering
        // a prompt. It cannot reuse `clearQueuedThinkingGrace`, because
        // /compact must KEEP that grace for the prompts queued behind it — so
        // without its own flag the hub cleared an unanswered blocker, and a
        // cancellation during setup consumed no rows, leaving it gone.
        if (data.maintenance === true) {
            // The thinking start that follows must not delete the footer:
            // OpenCode sends thinking=true before compaction begins, and that
            // keepalive was erasing a blocker nothing had answered (#1717).
            try {
                onMaintenanceTurn?.(data.sid)
            } catch (err) {
                console.error('onMaintenanceTurn failed', err)
            }
        }

        if (newlyDelivered
            && data.clearQueuedThinkingGrace !== true
            && data.maintenance !== true) {
            try {
                onPromptDelivered?.(data.sid, invokedAt)
            } catch (err) {
                console.error('onPromptDelivered failed', err)
            }
        }

        // Only drop the queued-thinking grace when the CLI explicitly opts in
        // (synchronous handlers like slash commands that will never send
        // their own `thinking=true` keepalive). Normal queue drains still
        // need the grace so the spinner doesn't flicker between the queue
        // shift and `backend.prompt` start.
        if (data.clearQueuedThinkingGrace === true) {
            onMessagesConsumed?.(data.sid)
        }
        // Emit only after the DB transaction succeeds. This is an ACK-level
        // batch contract, so preserve its original timestamp even when IDs are
        // heterogeneous, replayed, or unknown. `steered` is a live-only signal
        // (never persisted) that marks mid-turn delivery for the web badge.
        for (const id of localIds) forgetDispatch(JSON.stringify([data.sid, id]), false)
        // A repeat may have lost its in-memory slot, but the first stored timestamp wins.
        const stored = data.steered && data.dispatchId && localIds.length === 1
            ? store.messages.lookupQueuedMessage(data.sid, localIds[0]) : null
        const publishedAt = stored?.status === 'invoked' ? stored.message.invokedAt ?? invokedAt : invokedAt
        // A steered late confirmation reorders already-delivered rows: carry
        // the exact epoch transition the transaction made so an open client
        // adopts the new epoch in place instead of rediscovering it through
        // an epoch-mismatched page read, which resets the window and
        // discards its loaded older history. Clients that miss the event
        // keep the epoch-mismatch reset as the safety net.
        const steerEpoch = data.steered === true && consumed.previousEpoch !== undefined
            ? { epoch: consumed.messageEpoch, previousEpoch: consumed.previousEpoch }
            : {}
        onWebappEvent?.({
            type: 'messages-consumed',
            sessionId: data.sid,
            localIds,
            invokedAt: publishedAt,
            ...(data.steered === true ? { steered: true } : {}),
            ...steerEpoch
        })
    })

    socket.on('messages-indeterminate', (data: { sid: string; localIds: string[] }) => {
        if (!data || typeof data.sid !== 'string' || !Array.isArray(data.localIds)) {
            return
        }
        const localIds = data.localIds.filter((id): id is string => typeof id === 'string')
        if (localIds.length === 0) return
        const sessionAccess = resolveSessionAccess(data.sid)
        if (!sessionAccess.ok) {
            emitAccessError('session', data.sid, sessionAccess.reason)
            return
        }
        try {
            store.recordMessagesIndeterminate(data.sid, localIds, sessionAccess.value.namespace)
        } catch (err) {
            console.error('recordMessagesIndeterminate failed', err)
            return
        }
        for (const id of localIds) forgetDispatch(JSON.stringify([data.sid, id]), false)
        onWebappEvent?.({ type: 'messages-indeterminate', sessionId: data.sid, localIds })
    })

    socket.on('messages-steer-state', (
        data: Parameters<ClientToServerEvents['messages-steer-state']>[0],
        ack?: (response: { ok: boolean }) => void
    ) => {
        const reply = typeof ack === 'function' ? ack : () => {}
        if (!data || typeof data.sid !== 'string' || !Array.isArray(data.localIds)
            || (data.state !== 'queued' && data.state !== 'dispatching')) {
            reply({ ok: false })
            return
        }
        const localIds = data.localIds.filter((id): id is string => typeof id === 'string')
        if (localIds.length === 0) {
            reply({ ok: false })
            return
        }
        const sessionAccess = resolveSessionAccess(data.sid)
        if (!sessionAccess.ok) {
            emitAccessError('session', data.sid, sessionAccess.reason)
            reply({ ok: false })
            return
        }
        try {
            const ok = store.recordSteerDeliveryState(
                data.sid,
                localIds,
                data.state,
                sessionAccess.value.namespace
            )
            if (ok) {
                for (const id of localIds) forgetDispatch(JSON.stringify([data.sid, id]), false)
                let dispatchId: string | undefined
                if (data.state === 'dispatching' && localIds.length === 1 && typeof data.dispatchId === 'string'
                    && data.dispatchId.length <= 64 && data.dispatchId
                    && (sessionAccess.value.metadata as Metadata | null)?.flavor === 'agy') {
                    const localId = localIds[0]
                    const lookup = store.messages.lookupQueuedMessage(data.sid, localId)
                    if (lookup.status === 'dispatching' && lookup.localId === localId) {
                        const key = JSON.stringify([data.sid, localId])
                        const timer = setTimeout(() => forgetDispatch(key), STEER_DISPATCH_ORPHAN_TTL_MS)
                        timer.unref()
                        dispatchId = data.dispatchId
                        const dispatch = { sid: data.sid, localId, dispatchId, messageId: lookup.resolvedId, timer, expiresAt: Date.now() + STEER_DISPATCH_ORPHAN_TTL_MS }
                        dispatches.set(key, dispatch)
                        store.messages.liveSteerDispatches.set(key, dispatch)
                    }
                }
                reply({ ok })
                onWebappEvent?.(data.state === 'queued'
                    ? { type: 'messages-requeued', sessionId: data.sid, localIds }
                    : { type: 'messages-indeterminate', sessionId: data.sid, localIds, dispatching: true, ...(dispatchId && { dispatchId }) })
            } else reply({ ok })
        } catch (err) {
            console.error('recordSteerDeliveryState failed', err)
            reply({ ok: false })
        }
    })

    socket.on('session-end', (data: SessionEndPayload) => {
        if (!data || typeof data.sid !== 'string' || typeof data.time !== 'number') {
            return
        }
        // Fresh resolve: the shared-Codex capability gate below decides
        // whether the queue ledger is swept, and capabilities can change via
        // metadata writes. Session end fires once per session — not a hot
        // path — so read the live row rather than a memo snapshot.
        const sessionAccess = resolveSessionAccess(data.sid, { fresh: true })
        if (!sessionAccess.ok) {
            emitAccessError('session', data.sid, sessionAccess.reason)
            return
        }

        // Force-invoke only immediate-queued messages (scheduled_at IS NULL) at
        // session end.  *All* scheduled rows — mature or future — are deliberately
        // preserved in DB so the mature-scan path (releaseMatureScheduledMessages)
        // remains the sole emit channel and the CLI ack remains the sole writer of
        // invoked_at.  See HAPI Bot R4: stamping a mature scheduled row here would
        // make the next mature-scan tick skip it (filter on invoked_at IS NULL) and
        // silently drop the user's prompt.
        //
        // Without this sweep for immediate rows, the floating bar would pin queued
        // rows after the CLI exits — there is no longer an ack path, so they would
        // stay queued forever.  The 5-second tick in syncEngine.expireInactive
        // emits scheduled rows when they mature, regardless of session end.
        // Shared Codex execution exit is suspension, not consumption. Its native
        // queue ledger proves which messages can be replayed on ordinary resume.
        // Never stamp pending/uncertain input as executed, including on archive.
        const sharedCodex = (sessionAccess.value.metadata as Metadata | null)?.capabilities?.concurrentClients
        if (data.reason !== 'cleared' && !sharedCodex) {
            try {
                onSweepImmediateQueued?.(data.sid, Date.now())
            } catch (err) {
                console.error('session-end sweep failed', err)
            }
        }

        for (const [key, dispatch] of dispatches) {
            if (dispatch.sid === data.sid) forgetDispatch(key)
        }
        onSessionEnd?.(data)
    })
}
