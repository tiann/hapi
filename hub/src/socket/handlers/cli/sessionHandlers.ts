import { agySteerOwnerKey, AgySteerAttemptSchema, type AgySteerAttempt, type ClientToServerEvents } from '@hapi/protocol'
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
import { DEFAULT_SESSION_IDLE_TIMEOUT_MS } from '../../../sync/sessionIdle'
import type { AccessErrorReason, AccessResult } from './types'
import { getConfiguration } from '../../../configuration'
import { stripExternalRefsWhenAwarenessDisabled, externalRefsInMetadataValid } from '../../../sync/externalRefsPolicy'
import { cliMetadataWaitingValid } from '../../../sync/waitingMetadataPolicy'

export { cliMetadataWaitingValid }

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
    agyOwner?: string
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
    'translateInput'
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
}

// Provisional steer placements are hub state, not socket state: a runner that
// reconnects before confirmation must keep the steer's spot in the timeline.
// Entries expire with the session idle window so an abandoned reservation
// cannot pin memory after its session is gone.
const PROVISIONAL_PLACEMENT_TTL_MS = DEFAULT_SESSION_IDLE_TIMEOUT_MS
type PlacementState = {
    floor: number
    expiresAt: number
    placements: Map<string, { placedAt: number; expiresAt: number }>
}
const provisionalPlacementSessions = new Map<string, PlacementState>()

function rememberProvisionalPlacement(sid: string, localIds: string[], placedAt: number, now: number): void {
    const expiresAt = now + PROVISIONAL_PLACEMENT_TTL_MS
    let state = provisionalPlacementSessions.get(sid)
    if (!state) {
        state = { floor: placedAt, expiresAt, placements: new Map() }
        provisionalPlacementSessions.set(sid, state)
    }
    state.floor = Math.max(state.floor, placedAt)
    state.expiresAt = expiresAt
    for (const localId of localIds) state.placements.set(localId, { placedAt, expiresAt })
}

export function getProvisionalPlacements(sid: string, localIds: string[], now = Date.now()): Map<string, number> {
    const state = provisionalPlacementSessions.get(sid)
    const positions = new Map<string, number>()
    if (!state) return positions
    for (const localId of localIds) {
        const entry = state.placements.get(localId)
        if (entry && entry.expiresAt > now) positions.set(localId, entry.placedAt)
    }
    return positions
}

function isCurrentAgySteerOwner(session: StoredSession, attempt: AgySteerAttempt): boolean {
    const metadata = session.metadata as Metadata | null
    return metadata?.flavor === 'agy' && metadata.lifecycleState !== 'archived' && agySteerOwnerKey(metadata) === attempt.owner
}

function pendingAgySteerAttempt(store: Store, sid: string, localId: string, attempt: AgySteerAttempt) {
    const current = store.messages.getAgySteerAttempt(sid, localId)
    return current?.pending && current.seq === attempt.seq && current.owner === attempt.owner ? current : null
}

export function forgetProvisionalPlacements(sid: string, localIds: string[]): void {
    const state = provisionalPlacementSessions.get(sid)
    if (!state) return
    for (const localId of localIds) state.placements.delete(localId)
}

export function clearProvisionalPlacements(sid: string): void {
    provisionalPlacementSessions.delete(sid)
}

export function pruneExpiredProvisionalPlacements(now = Date.now()): void {
    for (const [sid, state] of provisionalPlacementSessions) {
        for (const [localId, entry] of state.placements) {
            if (entry.expiresAt <= now) state.placements.delete(localId)
        }
        if (state.expiresAt <= now) provisionalPlacementSessions.delete(sid)
    }
}

export function getProvisionalPlacementSessionCount(): number {
    return [...provisionalPlacementSessions.values()].filter(state => state.placements.size > 0).length
}

export function registerSessionHandlers(socket: CliSocketWithData, deps: SessionHandlersDeps): void {
    const { store, resolveSessionAccess, emitAccessError, onSessionAlive, onSessionReady, onSessionEnd, onWebappEvent, onBackgroundTasks, onSessionActivity, onAgentProgress, onSweepImmediateQueued, onMessagesConsumed } = deps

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
        // Backdated history retains its origin timestamp.
        const sessionFloor = Math.max(provisionalPlacementSessions.get(sid)?.floor ?? 0, session.agySteerFloor ?? 0)
        const floor = createdAt === undefined && sessionFloor > 0 ? sessionFloor : undefined
        const stored = callId !== null && !wasStored
            ? store.messages.upsertToolCallMessage(sid, content, callId, localId, createdAt, floor)
            : store.messages.addMessageSweepingLiveSnapshots(sid, content, localId, undefined, createdAt, floor)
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
        const progressAt = stored.updated || floor !== undefined ? Date.now() : msg.createdAt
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
                invokedAt: msg.invokedAt,
                ...(msg.contentRevision ? { contentRevision: msg.contentRevision } : {})
            }
        })
    })

    const handleUpdateMetadata: UpdateMetadataHandler = (data, cb) => {
        const parsed = updateMetadataSchema.safeParse(data)
        if (!parsed.success) {
            cb({ result: 'error' })
            return
        }

        const { sid, metadata, expectedVersion } = parsed.data
        // Fresh resolve: preserveHubOwnedMetadata below merges against
        // sessionAccess.value.metadata, so the base must be the live row.
        // A memo-stale base would drop a concurrently-set hub-owned key or
        // resurrect a concurrently-cleared one in this very write.
        const sessionAccess = resolveSessionAccess(sid, { fresh: true })
        if (!sessionAccess.ok) {
            cb({ result: 'error', reason: sessionAccess.reason })
            return
        }

        const gatedMetadata = gateExternalRefs(metadata)
        if (!externalRefsInMetadataValid(gatedMetadata)) {
            cb({ result: 'error' })
            return
        }
        if (!cliMetadataWaitingValid(gatedMetadata)) {
            cb({ result: 'error' })
            return
        }

        const result = store.sessions.updateSessionMetadata(
            sid,
            preserveHubOwnedMetadata(gatedMetadata, sessionAccess.value.metadata),
            expectedVersion,
            sessionAccess.value.namespace
        )
        if (result.result === 'success') {
            cb({ result: 'success', version: result.version, metadata: result.value })
        } else if (result.result === 'version-mismatch') {
            cb({ result: 'version-mismatch', version: result.version, metadata: result.value })
        } else {
            cb({ result: 'error' })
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
        const parsed = updateStateSchema.safeParse(data)
        if (!parsed.success) {
            cb({ result: 'error' })
            return
        }

        const { sid, agentState, expectedVersion } = parsed.data
        const sessionAccess = resolveSessionAccess(sid)
        if (!sessionAccess.ok) {
            cb({ result: 'error', reason: sessionAccess.reason })
            return
        }

        const result = store.sessions.updateSessionAgentState(
            sid,
            agentState,
            expectedVersion,
            sessionAccess.value.namespace
        )
        if (result.result === 'success') {
            cb({ result: 'success', version: result.version, agentState: result.value })
        } else if (result.result === 'version-mismatch') {
            cb({ result: 'version-mismatch', version: result.version, agentState: result.value })
        } else {
            cb({ result: 'error' })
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

    socket.on('messages-consumed', data => {
        if (!data || typeof data.sid !== 'string' || !Array.isArray(data.localIds)) {
            return
        }
        let localIds = data.localIds.filter((id): id is string => typeof id === 'string')
        if (localIds.length === 0) {
            return
        }
        const sessionAccess = resolveSessionAccess(data.sid, data.attempt === undefined ? undefined : { fresh: true })
        if (!sessionAccess.ok) {
            emitAccessError('session', data.sid, sessionAccess.reason)
            return
        }
        const now = Date.now()
        const agy = (sessionAccess.value.metadata as Metadata | null)?.flavor === 'agy'
        let placements = getProvisionalPlacements(data.sid, localIds, now)
        if (data.attempt !== undefined) {
            const parsed = AgySteerAttemptSchema.safeParse(data.attempt)
            if (!parsed.success || localIds.length !== 1 || !isCurrentAgySteerOwner(sessionAccess.value, parsed.data)) return
            const attempt = pendingAgySteerAttempt(store, data.sid, localIds[0]!, parsed.data)
            if (!attempt) return
            placements = new Map()
            if (attempt.placedAt !== null && attempt.expiresAt !== null && attempt.expiresAt > now) {
                placements.set(localIds[0]!, attempt.placedAt)
            }
        } else if (agy) {
            localIds = localIds.filter(id => {
                const attempt = store.messages.getAgySteerAttempt(data.sid, id)
                return !attempt || (!attempt.pending && !data.steered)
            })
            if (localIds.length === 0) return
        }
        let settled: ReturnType<Store['recordMessagesConsumed']>
        try {
            settled = store.recordMessagesConsumed(
                data.sid, localIds, now, sessionAccess.value.namespace, placements,
                placements.size > 0 || data.attempt !== undefined || (agy && data.steered === true)
            )
        } catch (err) {
            console.error('recordMessagesConsumed failed', err)
            return
        }
        forgetProvisionalPlacements(data.sid, localIds)

        try {
            onSessionActivity?.(data.sid, settled.updatedAt)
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
        for (const [invokedAt, batch] of settled.consumed) {
            onWebappEvent?.({ type: 'messages-consumed', sessionId: data.sid, localIds: batch, invokedAt, ...(data.steered === true ? { steered: true } : {}) })
        }
        if (settled.invalidated) onWebappEvent?.({ type: 'messages-invalidated', sessionId: data.sid, queueOrderChanged: true })
    })

    socket.on('messages-provisional', data => {
        if (!data || typeof data.sid !== 'string' || !Array.isArray(data.localIds)
            || typeof data.placedAt !== 'number' || !Number.isFinite(data.placedAt)) {
            return
        }
        const localIds = data.localIds.filter((id): id is string => typeof id === 'string')
        if (localIds.length === 0) return
        const sessionAccess = resolveSessionAccess(data.sid, data.attempt === undefined ? undefined : { fresh: true })
        if (!sessionAccess.ok) {
            emitAccessError('session', data.sid, sessionAccess.reason)
            return
        }
        // Live-only status: the reservation stays uninvoked and recoverable.
        // The hub timeline at receipt is the placement; the runner-reported
        // time is not used because runner and hub clocks can differ.
        const now = Date.now()
        const existing = getProvisionalPlacements(data.sid, localIds, now)
        const parsed = data.attempt === undefined ? null : AgySteerAttemptSchema.safeParse(data.attempt)
        if (parsed && (!parsed.success || localIds.length !== 1 || !isCurrentAgySteerOwner(sessionAccess.value, parsed.data))) return
        const candidates = localIds.flatMap(localId => {
            if (existing.has(localId)) return []
            if (parsed?.success
                ? !pendingAgySteerAttempt(store, data.sid, localId, parsed.data)
                : store.messages.getAgySteerAttempt(data.sid, localId)) return []
            const row = store.messages.getMessageByLocalId(data.sid, localId)
            return row && row.invokedAt === null ? [{ localId, seq: row.seq }] : []
        })
        if (candidates.length === 0) return
        const head = store.messages.getNewestMessagePosition(data.sid, { transcriptOnly: true })
        let placedAt = Math.ceil(Math.max(
            now, provisionalPlacementSessions.get(data.sid)?.floor ?? 0, sessionAccess.value.agySteerFloor ?? 0, head?.at ?? 0
        ))
        if (head?.at === placedAt && candidates.some(candidate => candidate.seq <= head.seq)) placedAt++
        if (!Number.isSafeInteger(placedAt)) return
        const placedIds = candidates.map(candidate => candidate.localId)
        if (parsed?.success && !store.messages.placeAgySteerAttempt(
            data.sid, placedIds[0]!, parsed.data, placedAt, now + PROVISIONAL_PLACEMENT_TTL_MS
        )) return
        rememberProvisionalPlacement(data.sid, parsed?.success ? [] : placedIds, placedAt, now)
        onWebappEvent?.({
            type: 'messages-provisional',
            sessionId: data.sid,
            localIds: placedIds,
            placedAt
        })
    })

    socket.on('messages-indeterminate', (
        data,
        ack?: (response: { status: 'queued' | 'indeterminate' }) => void
    ) => {
        if (!data || typeof data.sid !== 'string' || !Array.isArray(data.localIds)) {
            return
        }
        const reply = data.preDispatch === true && typeof ack === 'function' ? ack : () => {}
        let localIds = data.localIds.filter((id): id is string => typeof id === 'string')
        if (localIds.length === 0) return
        const sessionAccess = resolveSessionAccess(data.sid, data.attempt === undefined ? undefined : { fresh: true })
        if (!sessionAccess.ok) {
            emitAccessError('session', data.sid, sessionAccess.reason)
            return
        }
        if (data.attempt !== undefined) {
            const parsed = AgySteerAttemptSchema.safeParse(data.attempt)
            if (!parsed.success || localIds.length !== 1 || !isCurrentAgySteerOwner(sessionAccess.value, parsed.data)) return
            const localId = localIds[0]!
            if (data.preDispatch === true) {
                const recorded = store.messages.getAgySteerAttempt(data.sid, localId)
                const sameAttempt = recorded?.owner === parsed.data.owner && recorded.seq === parsed.data.seq
                const state = store.messages.lookupQueuedMessage(data.sid, localId)
                // The original row is already queued when the dispatch request
                // never arrived. A recorded attempt still needs the fenced outcome.
                if ((!recorded || sameAttempt) && (state.status === 'queued' || state.status === 'indeterminate')) {
                    reply({ status: state.status })
                    return
                }
            }
            if (!pendingAgySteerAttempt(store, data.sid, localId, parsed.data)) return
            if (data.placementOnly === true) {
                if (store.messages.revokeAgySteerPlacement(data.sid, localIds[0]!, parsed.data)) {
                    onWebappEvent?.({
                        type: 'messages-indeterminate', sessionId: data.sid, localIds, dispatching: true, placementRevoked: true
                    })
                }
                return
            }
        } else if ((sessionAccess.value.metadata as Metadata | null)?.flavor === 'agy') {
            localIds = localIds.filter(id => !store.messages.getAgySteerAttempt(data.sid, id))
            if (localIds.length === 0) return
        }
        if (data.placementOnly === true) return
        try {
            store.recordMessagesIndeterminate(data.sid, localIds, sessionAccess.value.namespace)
        } catch (err) {
            console.error('recordMessagesIndeterminate failed', err)
            return
        }
        forgetProvisionalPlacements(data.sid, localIds)
        onWebappEvent?.({ type: 'messages-indeterminate', sessionId: data.sid, localIds })
        reply({ status: 'indeterminate' })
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
        const sessionAccess = resolveSessionAccess(data.sid, data.attempt === undefined ? undefined : { fresh: true })
        if (!sessionAccess.ok) {
            emitAccessError('session', data.sid, sessionAccess.reason)
            reply({ ok: false })
            return
        }
        try {
            if (data.attempt !== undefined) {
                const parsed = AgySteerAttemptSchema.safeParse(data.attempt)
                const id = localIds[0]!
                if (!parsed.success || localIds.length !== 1 || !isCurrentAgySteerOwner(sessionAccess.value, parsed.data)) {
                    reply({ ok: false })
                    return
                }
                if (data.state === 'dispatching') {
                    const result = store.messages.beginAgySteerAttempt(data.sid, id, parsed.data)
                    reply({ ok: result !== 'rejected' })
                    if (result === 'started') {
                        onWebappEvent?.({ type: 'messages-indeterminate', sessionId: data.sid, localIds, dispatching: true })
                    }
                    return
                }
                if (!pendingAgySteerAttempt(store, data.sid, id, parsed.data)) {
                    reply({ ok: false })
                    return
                }
            } else if ((sessionAccess.value.metadata as Metadata | null)?.flavor === 'agy'
                && localIds.some(id => store.messages.getAgySteerAttempt(data.sid, id))) {
                reply({ ok: false })
                return
            }
            const ok = store.recordSteerDeliveryState(
                data.sid,
                localIds,
                data.state,
                sessionAccess.value.namespace
            )
            reply({ ok })
            if (ok) {
                // A reaffirmed dispatch (for example after a reconnect) is not
                // a new attempt, so it keeps the steer's provisional placement.
                if (data.state === 'queued') forgetProvisionalPlacements(data.sid, localIds)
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
        if (data.agyOwner !== undefined && agySteerOwnerKey(sessionAccess.value.metadata as Metadata | null) !== data.agyOwner) return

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

        clearProvisionalPlacements(data.sid)
        onSessionEnd?.(data)
    })
}
