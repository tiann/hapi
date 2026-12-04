import { AGENT_MESSAGE_PAYLOAD_TYPE, type ClientToServerEvents } from '@hapi/protocol'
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
import { endEventMatchesCurrentOwner } from '../../../sync/liveWorkByGeneration'

export { cliMetadataWaitingValid }

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Whether this stored message can open or settle transcript tool work.
 * Ordinary Claude text / system output cannot — skip the 200-row scan on
 * those (owner stamps stay for later reconciliation) (#2673).
 */
function messageCanAffectLiveToolWork(content: unknown): boolean {
    if (getToolCallId(content) !== null) return true
    const envelope = isRecord(content) ? content : null
    const payload = envelope && isRecord(envelope.content) ? envelope.content : envelope
    if (!isRecord(payload)) return false

    if (payload.type === AGENT_MESSAGE_PAYLOAD_TYPE && isRecord(payload.data)) {
        return payload.data.type === 'tool-call' || payload.data.type === 'tool-call-result'
    }

    if (payload.type === 'output' && isRecord(payload.data)) {
        const data = payload.data
        if (data.isMeta === true || data.isCompactSummary === true || data.isSidechain === true) {
            return false
        }
        if (data.type === 'result') return true
        const message = isRecord(data.message) ? data.message : null
        const blocks = Array.isArray(message?.content) ? message.content : null
        if (!blocks) return false
        if (data.type === 'assistant') {
            return blocks.some((block) => isRecord(block) && block.type === 'tool_use')
        }
        if (data.type === 'user') {
            return blocks.some((block) => isRecord(block) && block.type === 'tool_result')
        }
    }
    return false
}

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
    machineId?: string
    hostPid?: number
    processStartMarker?: string
    /** Stamped lifecycle-only end: skip authoritative generation clear (#2697). */
    omitGenerationExit?: boolean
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
    createdAt: z.number().optional(),
    reportingOwner: z.object({
        machineId: z.string().optional(),
        hostPid: z.number().int().positive().optional(),
        processStartMarker: z.string().optional(),
        runnerOwned: z.boolean().optional(),
    }).optional(),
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
    'groupLeaderId',
    'liveWorkByGeneration',
    'liveWorkGenerationExits',
    'unresolvedTurn',
    'backgroundWork',
    'transcriptGenerationBoundary',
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
    onBackgroundTasks?: (
        sessionId: string,
        tasks: BackgroundTask[],
        reported?: { machineId?: string; hostPid?: number; processStartMarker?: string },
    ) => void
    /**
     * Tool-call / tool-call-result from a stamped reporting worker. Latch or
     * settle that owner's transcriptOpenWork without crediting the row (#2658).
     */
    onReportedTranscriptToolWork?: (
        sessionId: string,
        open: boolean,
        reported: { machineId?: string; hostPid?: number; processStartMarker?: string; runnerOwned?: boolean },
        callIds?: { add?: string[]; retire?: string[] },
    ) => void
    onSessionActivity?: (sessionId: string, updatedAt: number) => void
    /** tiann/hapi#1820: any message is agent progress, either direction. */
    onAgentProgress?: (sessionId: string, at: number) => void
    /** Delegates session-end immediate-queue sweep to the MessageService layer. */
    onSweepImmediateQueued?: (sessionId: string, now: number) => void
    /** Drops the queued-thinking grace so synchronous CLI handlers (e.g. slash
     *  commands) don't leave the spinner stuck for the full grace window. */
    onMessagesConsumed?: (sessionId: string) => void
}

export function registerSessionHandlers(socket: CliSocketWithData, deps: SessionHandlersDeps): void {
    const { store, resolveSessionAccess, emitAccessError, onSessionAlive, onSessionReady, onSessionEnd, onWebappEvent, onBackgroundTasks, onReportedTranscriptToolWork, onSessionActivity, onAgentProgress, onSweepImmediateQueued, onMessagesConsumed } = deps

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

        const { sid, localId, createdAt, reportingOwner } = parsed.data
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
            onBackgroundTasks?.(sid, backgroundTasks, reportingOwner)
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
        const stored = callId !== null && !wasStored
            ? store.messages.upsertToolCallMessage(sid, content, callId, localId, createdAt)
            : store.messages.addMessageSweepingLiveSnapshots(sid, content, localId, undefined, createdAt)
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

        // Latch / settle transcriptOpenWork for the stamped reporting worker
        // so a late prior-generation tool call cannot credit the row (#2658).
        // Skip Claude text / other rows that cannot open or settle tool work —
        // owner stamps remain on the row for later reconciliation (#2673).
        if (onReportedTranscriptToolWork && messageCanAffectLiveToolWork(content)) {
            const metaOwner = (() => {
                if (!content || typeof content !== 'object' || !('meta' in content)) return null
                const meta = (content as { meta?: { reportingOwner?: unknown } }).meta
                const owner = meta?.reportingOwner
                if (!owner || typeof owner !== 'object') return null
                return owner as {
                    machineId?: string
                    hostPid?: number
                    processStartMarker?: string
                    runnerOwned?: boolean
                }
            })()
            const owner = reportingOwner ?? metaOwner
            if (owner) {
                const machineId = typeof owner.machineId === 'string' && owner.machineId.length > 0
                    ? owner.machineId
                    : undefined
                const hostPid = typeof owner.hostPid === 'number' && owner.hostPid > 0
                    ? owner.hostPid
                    : undefined
                const marker = typeof owner.processStartMarker === 'string'
                    && owner.processStartMarker.length > 0
                    ? owner.processStartMarker
                    : undefined
                if (machineId && hostPid && marker) {
                    const ownerKey = `${machineId}:${hostPid}:${marker}`
                    // Call-id scan: add open ids, retire settled/cancelled ids.
                    // Inconclusive must not blanket-clear — only matching ids
                    // retire so a concurrent aged-out call stays latched (#2673).
                    // Unstamped rows credit any owner; below the generation
                    // cutoff they belong to a prior worker, not the
                    // replacement. Prior owners keep their full history.
                    const boundary = (session.metadata as {
                        transcriptGenerationBoundary?: { ownerKey?: string; afterSeq?: number } | null
                    } | null | undefined)?.transcriptGenerationBoundary
                    const afterSeq = boundary?.ownerKey === ownerKey && typeof boundary.afterSeq === 'number'
                        ? boundary.afterSeq
                        : undefined
                    const detail = store.messages.scanLiveToolWorkDetail(sid, afterSeq, ownerKey)
                    const hasIdPatch = detail.openCallIds.length > 0 || detail.settledCallIds.length > 0
                    if (detail.status === 'inconclusive' && !hasIdPatch) {
                        // Leave durable bit alone.
                    } else if (hasIdPatch) {
                        onReportedTranscriptToolWork(
                            sid,
                            detail.openCallIds.length > 0 || detail.status === 'open',
                            {
                                machineId,
                                hostPid,
                                processStartMarker: marker,
                                runnerOwned: owner.runnerOwned,
                            },
                            { add: detail.openCallIds, retire: detail.settledCallIds },
                        )
                    } else if (detail.status !== 'inconclusive') {
                        onReportedTranscriptToolWork(sid, detail.status === 'open', {
                            machineId,
                            hostPid,
                            processStartMarker: marker,
                            runnerOwned: owner.runnerOwned,
                        })
                    }
                }
            }
        }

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

        // Do NOT hub-stamp unmarked requests with the current row's identity —
        // a late unmarked ask from A would be credited to B and cleared when B
        // exits (#2658). Ownership is CLI-stamped at the reporting process only.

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

    socket.on('messages-consumed', (data: { sid: string; localIds: string[]; clearQueuedThinkingGrace?: boolean; steered?: boolean }) => {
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
        const invokedAt = Date.now()
        let sessionUpdatedAt: number
        try {
            sessionUpdatedAt = store.recordMessagesConsumed(
                data.sid,
                localIds,
                invokedAt,
                sessionAccess.value.namespace
            )
        } catch (err) {
            console.error('recordMessagesConsumed failed', err)
            return
        }

        try {
            onSessionActivity?.(data.sid, sessionUpdatedAt)
        } catch (err) {
            console.error('onSessionActivity failed', err)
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
        onWebappEvent?.({ type: 'messages-consumed', sessionId: data.sid, localIds, invokedAt, ...(data.steered === true ? { steered: true } : {}) })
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
        onWebappEvent?.({ type: 'messages-indeterminate', sessionId: data.sid, localIds })
    })

    socket.on('messages-steer-state', (
        data: { sid: string; localIds: string[]; state: 'queued' | 'dispatching' },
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
            reply({ ok })
            if (ok) {
                onWebappEvent?.(data.state === 'queued'
                    ? { type: 'messages-requeued', sessionId: data.sid, localIds }
                    : { type: 'messages-indeterminate', sessionId: data.sid, localIds, dispatching: true })
            }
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

        // Same owner gate as session-child-exited / SyncEngine.handleSessionEnd:
        // a stamped late prior-worker end must not sweep queues or clear the
        // live replacement (#2658). It still reaches the engine, which records
        // that generation's authoritative exit before its own gate (#2697).
        if (!endEventMatchesCurrentOwner(sessionAccess.value, data)) {
            onSessionEnd?.(data)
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

        onSessionEnd?.(data)
    })
}
