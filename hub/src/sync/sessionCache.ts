import { mergeClaudeSessionIdHistory, mergeReadState } from '@hapi/protocol'
import { SESSION_LIFECYCLE_IDLE, SESSION_LIFECYCLE_RUNNING } from '@hapi/protocol'
import { AgentStateSchema, ExternalRefsSchema, MetadataSchema, SessionPatchSchema, TeamStateSchema } from '@hapi/protocol/schemas'
import type { BackgroundTask, CodexCollaborationMode, CopilotAgentMode, ExternalRef, PermissionMode, Session, SessionPatch } from '@hapi/protocol/types'
import type { SessionTurnEndReason, SessionTurnTrigger, Store } from '../store'
import type { TransferSessionJobsResult } from '../store/sessionJobs'
import { clampAliveTime } from './aliveTime'
import { EventPublisher } from './eventPublisher'
import { extractTodoWriteTodosFromMessageContent, TodosSchema } from './todos'
import { InvalidExternalRefsError } from './externalRefErrors'
import {
    childExitMayClearGeneration,
    entryRegistersDescendants,
    generationEntryHasWork,
    isRunnerOwnedSession,
    liveWorkOwnerKey,
    MAX_LIVE_WORK_GENERATION_EXITS,
    projectLegacyLiveWork,
    resolveLiveWorkGenerationExits,
    type LiveWorkByGeneration,
    type LiveWorkGenerationEntry,
    type LiveWorkGenerationExitRecord,
} from './liveWorkByGeneration'
import { resolveSessionIdleTimeoutMs, shouldClearKeepaliveIdle, shouldMarkKeepaliveIdle } from './sessionIdle'

export { InvalidExternalRefsError } from './externalRefErrors'

const QUEUED_MESSAGE_THINKING_GRACE_MS = 15_000
// A turn the hub closed when it restarted is picked up again if the agent
// carries on with it this soon after the restart, instead of starting a new one.
const TURN_RECOVERY_WINDOW_MS = 10 * 60_000
// tiann/hapi#919: metadata writers (renameSession, clearSessionArchiveMetadata,
// restoreSessionArchiveMetadata) retry on version-mismatch with a fresh cache
// snapshot. Cap retries so genuine concurrent contention still surfaces to the
// HTTP caller as 409 instead of spinning forever.
const METADATA_RETRY_ATTEMPTS = 5
type RuntimeConfigKey = 'permissionMode' | 'model' | 'modelReasoningEffort' | 'effort' | 'serviceTier' | 'collaborationMode' | 'copilotAgentMode'
type AgentSessionIdField = 'dshSessionId' | 'codexSessionId' | 'claudeSessionId' | 'geminiSessionId' | 'opencodeSessionId' | 'grokSessionId' | 'cursorSessionId' | 'piSessionId' | 'agySessionId' | 'copilotSessionId'

/**
 * A DSH row is eligible for dedup only when the CLI attested the same native
 * id on the same machine as the row. A partial, stale or absent confirmation
 * fails closed so an unconfirmed row never absorbs another conversation.
 */
export function resolveConfirmedDshIdentity(
    metadata: NonNullable<Session['metadata']>
): { machineId: string; sessionId: string } | null {
    if (metadata.flavor !== 'dsh') return null
    const machineId = metadata.machineId
    const sessionId = metadata.dshSessionId
    if (typeof machineId !== 'string' || machineId.length === 0) return null
    if (typeof sessionId !== 'string' || sessionId.length === 0) return null
    if (metadata.dshConfirmedNativeId?.machineId !== machineId) return null
    if (metadata.dshConfirmedNativeId?.sessionId !== sessionId) return null
    return { machineId, sessionId }
}

/**
 * Compare machine and session separately: a colon-joined key cannot tell
 * `(runner:west, thread)` from `(runner, west:thread)` apart.
 */
export function matchesConfirmedDshIdentity(
    metadata: NonNullable<Session['metadata']>,
    identity: { machineId: string; sessionId: string }
): boolean {
    const current = resolveConfirmedDshIdentity(metadata)
    return current?.machineId === identity.machineId && current?.sessionId === identity.sessionId
}

/**
 * Metadata merge used when consolidating an old session row into a replacement
 * (resume/reopen). Carry forward display/contribution fields the new row omitted.
 * Explicit keys on `newMetadata` always win — including empty `externalRefs: []`.
 * tiann/hapi#1160 / PR #1161.
 */
export function mergeSessionMetadataForSessionMerge(
    oldMetadata: unknown | null,
    newMetadata: unknown | null
): unknown | null {
    if (!oldMetadata || typeof oldMetadata !== 'object') {
        return newMetadata
    }
    if (!newMetadata || typeof newMetadata !== 'object') {
        return oldMetadata
    }

    const oldObj = oldMetadata as Record<string, unknown>
    const newObj = newMetadata as Record<string, unknown>
    const merged: Record<string, unknown> = { ...newObj }
    let changed = false

    if (typeof oldObj.name === 'string' && typeof newObj.name !== 'string') {
        merged.name = oldObj.name
        changed = true
    }

    if (typeof oldObj.titleSuggestionAutoAttemptedAt === 'number'
        && typeof newObj.titleSuggestionAutoAttemptedAt !== 'number') {
        merged.titleSuggestionAutoAttemptedAt = oldObj.titleSuggestionAutoAttemptedAt
        changed = true
    }

    if (oldObj.titleSuggestionTurn && !newObj.titleSuggestionTurn) {
        merged.titleSuggestionTurn = oldObj.titleSuggestionTurn
        changed = true
    }

    if (typeof oldObj.promptTitle === 'string' && typeof newObj.promptTitle !== 'string') {
        merged.promptTitle = oldObj.promptTitle
        changed = true
    }

    if (typeof oldObj.translateInput === 'boolean' && typeof newObj.translateInput !== 'boolean') {
        merged.translateInput = oldObj.translateInput
        changed = true
    }

    const oldSummary = oldObj.summary as { text?: unknown; updatedAt?: unknown } | undefined
    const newSummary = newObj.summary as { text?: unknown; updatedAt?: unknown } | undefined
    const oldUpdatedAt = typeof oldSummary?.updatedAt === 'number' ? oldSummary.updatedAt : null
    const newUpdatedAt = typeof newSummary?.updatedAt === 'number' ? newSummary.updatedAt : null
    if (oldUpdatedAt !== null && (newUpdatedAt === null || oldUpdatedAt > newUpdatedAt)) {
        merged.summary = oldSummary
        changed = true
    }

    if (oldObj.worktree && !newObj.worktree) {
        merged.worktree = oldObj.worktree
        changed = true
    }

    if (typeof oldObj.path === 'string' && typeof newObj.path !== 'string') {
        merged.path = oldObj.path
        changed = true
    }
    if (typeof oldObj.host === 'string' && typeof newObj.host !== 'string') {
        merged.host = oldObj.host
        changed = true
    }
    if (typeof oldObj.preferredPermissionMode === 'string' && typeof newObj.preferredPermissionMode !== 'string') {
        merged.preferredPermissionMode = oldObj.preferredPermissionMode
        changed = true
    }
    if (typeof oldObj.preferredCopilotAgentMode === 'string' && typeof newObj.preferredCopilotAgentMode !== 'string') {
        merged.preferredCopilotAgentMode = oldObj.preferredCopilotAgentMode
        changed = true
    }

    // Preserve structured PR links when the replacement row never set them.
    if (Array.isArray(oldObj.externalRefs) && !Object.prototype.hasOwnProperty.call(newObj, 'externalRefs')) {
        merged.externalRefs = oldObj.externalRefs
        changed = true
    }

    const claudeHistory = mergeClaudeSessionIdHistory(oldObj, newObj)
    if (claudeHistory) {
        merged.claudeSessionIdHistory = claudeHistory
        changed = true
    }

    // Preserve durable model-error alert state across resume/dedup row merges.
    // Identity is eventId (wall-clock atTs is display-only and can go
    // backwards after NTP/sleep). Carry old when new has none; when both
    // share an eventId, merge hub watermarks.
    type ModelErrorState = {
        eventId?: string
        atTs?: number
        acknowledgedAt?: number
        notifiedAt?: number
        [key: string]: unknown
    }
    const oldError = oldObj.lastModelError as ModelErrorState | undefined
    const newError = newObj.lastModelError as ModelErrorState | undefined
    const oldId = typeof oldError?.eventId === 'string' ? oldError.eventId : null
    const newId = typeof newError?.eventId === 'string' ? newError.eventId : null
    if (oldError && oldId && !newError) {
        merged.lastModelError = oldError
        changed = true
    } else if (oldError && newError && oldId && newId && oldId === newId) {
        merged.lastModelError = {
            ...oldError,
            ...newError,
            acknowledgedAt: newError.acknowledgedAt ?? oldError.acknowledgedAt,
            notifiedAt: newError.notifiedAt ?? oldError.notifiedAt,
            bridgedForEventId: newError.bridgedForEventId ?? oldError.bridgedForEventId,
            retriedAndFailed: newError.retriedAndFailed === true || oldError.retriedAndFailed === true,
            supersededByUserTurn: newError.supersededByUserTurn === true
                || oldError.supersededByUserTurn === true,
            bridgeable: newError.bridgeable === false || oldError.bridgeable === false
                ? false
                : (newError.bridgeable ?? oldError.bridgeable),
            lastUserMessage: newError.lastUserMessage ?? oldError.lastUserMessage
        }
        changed = true
    }

    // Live-work stays out of early / history-only metadata merges. A deleting
    // merge transfers fresh snapshots immediately before source deletion
    // (transferSourceLiveWorkOntoDest) so idle reports during I/O cannot
    // leave a stale first-merge copy blocking Archive (#2658).

    return changed ? merged : newMetadata
}

/** Union two generation maps by owner; work bits OR across both sides. */
export function unionLiveWorkByGeneration(
    left: LiveWorkByGeneration,
    right: LiveWorkByGeneration,
): LiveWorkByGeneration {
    const out: LiveWorkByGeneration = { ...left }
    for (const [key, rightEntry] of Object.entries(right)) {
        const leftEntry = out[key]
        if (!leftEntry) {
            out[key] = rightEntry
            continue
        }
        out[key] = unionLiveWorkEntries(leftEntry, rightEntry)
    }
    return out
}

/**
 * Final pre-delete live-work transfer (#2658): destination-only owners stay;
 * overlapping owners union fresh source with destination; source-cleared keys
 * drop only when the destination entry still matches the initial source copy.
 */
export function transferSourceLiveWorkOntoDest(
    destMap: LiveWorkByGeneration,
    sourceMap: LiveWorkByGeneration,
    sourceOwnerKeys: ReadonlySet<string>,
    initialSourceMap: LiveWorkByGeneration = {},
): LiveWorkByGeneration {
    const out: LiveWorkByGeneration = { ...destMap }
    const mergeOwner = (
        source: LiveWorkGenerationEntry,
        dest: LiveWorkGenerationEntry | undefined,
    ): LiveWorkGenerationEntry => {
        // Source is authoritative for unresolvedTurn (settlement during I/O).
        // Background tasks union so destination-only work survives.
        const tasksById = new Map<string, NonNullable<LiveWorkGenerationEntry['backgroundTasks']>[number]>()
        for (const task of dest?.backgroundTasks ?? []) tasksById.set(task.id, task)
        for (const task of source.backgroundTasks ?? []) tasksById.set(task.id, task)
        const tasks = [...tasksById.values()]
        return {
            machineId: source.machineId || dest?.machineId || '',
            ...(typeof (source.hostPid ?? dest?.hostPid) === 'number'
                ? { hostPid: (source.hostPid ?? dest?.hostPid) as number }
                : {}),
            ...(source.hostStartMarker || dest?.hostStartMarker
                ? { hostStartMarker: source.hostStartMarker ?? dest?.hostStartMarker }
                : {}),
            since: Math.min(source.since, dest?.since ?? source.since),
            // Union turns — source settlement must not erase a dest-reported turn.
            ...(source.unresolvedTurn || dest?.unresolvedTurn
                ? { unresolvedTurn: true as const }
                : {}),
            ...(source.transcriptOpenWork || dest?.transcriptOpenWork
                || (source.openToolCallIds?.length ?? 0) > 0
                || (dest?.openToolCallIds?.length ?? 0) > 0
                ? { transcriptOpenWork: true as const }
                : {}),
            ...(() => {
                const ids = new Set<string>([
                    ...(source.openToolCallIds ?? []),
                    ...(dest?.openToolCallIds ?? []),
                ])
                return ids.size > 0 ? { openToolCallIds: [...ids] } : {}
            })(),
            ...(tasks.length > 0 ? { backgroundTasks: tasks } : {}),
            ...(source.descendantsRegistered || dest?.descendantsRegistered
                || entryRegistersDescendants(source)
                || (dest ? entryRegistersDescendants(dest) : false)
                ? { descendantsRegistered: true as const }
                : {}),
        }
    }
    for (const key of sourceOwnerKeys) {
        if (sourceMap[key]) {
            const merged = mergeOwner(sourceMap[key], out[key])
            if (generationEntryHasWork(merged)) out[key] = merged
            else delete out[key]
        }
        // Source key gone: keep dest. Early merge no longer copies live-work, so
        // "equals initial" is not proof of a stale source residue (#2658).
    }
    for (const [key, entry] of Object.entries(sourceMap)) {
        if (!sourceOwnerKeys.has(key)) {
            const merged = mergeOwner(entry, out[key])
            if (generationEntryHasWork(merged)) out[key] = merged
            else delete out[key]
        }
    }
    return out
}

function unionLiveWorkEntries(
    a: LiveWorkGenerationEntry,
    b: LiveWorkGenerationEntry,
): LiveWorkGenerationEntry {
    const tasksById = new Map<string, NonNullable<LiveWorkGenerationEntry['backgroundTasks']>[number]>()
    for (const task of a.backgroundTasks ?? []) tasksById.set(task.id, task)
    for (const task of b.backgroundTasks ?? []) tasksById.set(task.id, task)
    const tasks = [...tasksById.values()]
    return {
        machineId: a.machineId || b.machineId,
        ...(typeof (a.hostPid ?? b.hostPid) === 'number'
            ? { hostPid: (a.hostPid ?? b.hostPid) as number }
            : {}),
        ...(a.hostStartMarker || b.hostStartMarker
            ? { hostStartMarker: a.hostStartMarker ?? b.hostStartMarker }
            : {}),
        since: Math.min(a.since, b.since),
        ...(a.unresolvedTurn || b.unresolvedTurn ? { unresolvedTurn: true as const } : {}),
        ...(a.transcriptOpenWork || b.transcriptOpenWork
            || (a.openToolCallIds?.length ?? 0) > 0
            || (b.openToolCallIds?.length ?? 0) > 0
            ? { transcriptOpenWork: true as const }
            : {}),
        ...(() => {
            const ids = new Set<string>([
                ...(a.openToolCallIds ?? []),
                ...(b.openToolCallIds ?? []),
            ])
            return ids.size > 0 ? { openToolCallIds: [...ids] } : {}
        })(),
        ...(tasks.length > 0 ? { backgroundTasks: tasks } : {}),
        ...(a.descendantsRegistered || b.descendantsRegistered
            || entryRegistersDescendants(a)
            || entryRegistersDescendants(b)
            ? { descendantsRegistered: true as const }
            : {}),
    }
}

/**
 * Codex and Claude keep their native session files on one machine, and
 * local-session import binds a HAPI session to the machine it read the
 * transcript from. Two sessions recorded on different machines are
 * therefore separate conversations even when the native ids collide
 * (copied or shared agent homes): dedup must not merge one into the other.
 * Cursor follows the same machine boundary. Rows without a machine keep the
 * id-only match. Pi and OpenCode are scoped strictly by their dedupe key
 * instead.
 */
function isDistinctNativeIdentity(
    field: string,
    a: NonNullable<Session['metadata']>,
    b: NonNullable<Session['metadata']>
): boolean {
    // An attached projection is not an owned engine or another post-rewrite
    // view of the same native thread. Never merge their transcripts/queues.
    if (field === 'codexSessionId' && a.codexRuntime?.bindingId !== b.codexRuntime?.bindingId) return true
    if (field !== 'codexSessionId' && field !== 'claudeSessionId' && field !== 'cursorSessionId') return false
    return typeof a.machineId === 'string'
        && typeof b.machineId === 'string'
        && a.machineId !== b.machineId
}

export class SessionCache {
    private readonly sessions: Map<string, Session> = new Map()
    private readonly lastBroadcastAtBySessionId: Map<string, number> = new Map()
    private readonly todoBackfillAttemptedSessionIds: Set<string> = new Set()
    private readonly deduplicateInProgress: Set<string> = new Set()
    private readonly deduplicatePending: Map<string, Set<string>> = new Map()
    private readonly pendingThinkingUntilBySessionId: Map<string, number> = new Map()
    /** Owner key that last set `session.thinking` via an attributed keepalive. */
    private readonly thinkingOwnerBySessionId: Map<string, string> = new Map()
    /** Owner key that last set row-wide backgroundTasks via an attributed snapshot. */
    private readonly backgroundOwnerBySessionId: Map<string, string> = new Map()
    /** Per-owner transient background snapshots (row-wide is derived from these). */
    private readonly backgroundTasksByOwnerBySessionId: Map<string, Map<string, BackgroundTask[]>> = new Map()
    /** Markerless (terminal / legacy) snapshot; merged with byOwner, never erased by it. */
    private readonly unattributedBackgroundTasksBySessionId: Map<string, BackgroundTask[]> = new Map()
    /** Hub time of the last nonempty unattributed background snapshot (BACKGROUND_STALE_MS). */
    private readonly unattributedBackgroundReportedAtBySessionId: Map<string, number> = new Map()
    /** Current-generation owner credited for transcript-derived tool work. */
    private readonly derivedWorkOwnerBySessionId: Map<string, string> = new Map()
    /** Last attributed row generation (machine:pid:marker) for transcript bounds. */
    private readonly rowGenerationOwnerBySessionId: Map<string, string> = new Map()
    /** Runner provenance for each noted row generation (latch uses prior, not current). */
    private readonly rowGenerationRunnerOwnedByOwnerKey: Map<string, boolean> = new Map()
    /**
     * Max message seq observed when the row's *current* generation changed.
     * Transcript tool-work at or below this seq belongs to a prior owner (#2658).
     */
    private readonly transcriptGenerationBoundarySeqBySessionId: Map<string, number> = new Map()
    /** Per-owner transient thinking bits (row-wide thinking is derived). */
    private readonly thinkingByOwnerBySessionId: Map<string, boolean> = new Map()
    /** Thinking reported without a full owner identity (markerless terminal). */
    private readonly unattributedThinkingBySessionId: Set<string> = new Set()
    /** Hub time of the last unattributed thinking=true (THINKING_STALE_MS expiry). */
    private readonly unattributedThinkingAtBySessionId: Map<string, number> = new Map()
    /** Last time each owner reported thinking=true (stale terminal retirement). */
    private readonly thinkingReportedAtByOwner: Map<string, number> = new Map()
    /** Last time each owner reported a nonempty background snapshot. */
    private readonly backgroundReportedAtByOwner: Map<string, number> = new Map()
    private readonly runtimeConfigUpdatedAtBySessionId: Map<string, Partial<Record<RuntimeConfigKey, number>>> = new Map()
    /**
     * Last time the hub saw real agent progress per session (tiann/hapi#1820).
     * Deliberately NOT bumped by `session-alive`: keepalives are exactly the
     * signal this clock has to be immune to. Seeded lazily from `updatedAt`,
     * so a hub restart re-derives it from the last human turn on disk.
     */
    private readonly agentProgressAtBySessionId: Map<string, number> = new Map()
    /**
     * Sessions whose turn the previous hub process left open. It continues if
     * the agent reports thinking before the hub sees it idle or a new prompt
     * arrives; see `recordTurn`.
     */
    private readonly interruptedTurnSessionIds: Set<string> = new Set()
    private readonly sessionIdleTimeoutMs: number = resolveSessionIdleTimeoutMs()

    constructor(
        private readonly store: Store,
        private readonly publisher: EventPublisher,
        private readonly hooks: {
            /** Fires after a merge deletes a session row. Dedup collisions and
             *  resume-id rotation both land in `mergeSessionData`, so this is
             *  the single notification point; owners keyed on the removed id
             *  (e.g. the hub's enumeration cache) release their entries here. */
            onSessionMergedAway?: (oldSessionId: string, newSessionId: string) => void
        } = {}
    ) {
    }

    /**
     * Closes turns the previous hub process left open; `thinking` starts out
     * false here, so nothing else would. Call once at startup.
     */
    closeTurnsLeftOpen(now: number = Date.now()): void {
        try {
            for (const sessionId of this.store.turns.closeDangling(now, TURN_RECOVERY_WINDOW_MS)) {
                this.interruptedTurnSessionIds.add(sessionId)
            }
        } catch (error) {
            console.warn('[SessionCache] Failed to close turns left open', { error })
        }
    }

    getSessions(): Session[] {
        return Array.from(this.sessions.values())
    }

    getSessionsByNamespace(namespace: string): Session[] {
        return this.getSessions().filter((session) => session.namespace === namespace)
    }

    getSession(sessionId: string): Session | undefined {
        return this.sessions.get(sessionId)
    }

    getSessionByNamespace(sessionId: string, namespace: string): Session | undefined {
        const session = this.sessions.get(sessionId)
        if (!session || session.namespace !== namespace) {
            return undefined
        }
        return session
    }

    resolveSessionAccess(
        sessionId: string,
        namespace: string
    ): { ok: true; sessionId: string; session: Session } | { ok: false; reason: 'not-found' | 'access-denied' } {
        const session = this.sessions.get(sessionId) ?? this.refreshSession(sessionId)
        if (session) {
            if (session.namespace !== namespace) {
                return { ok: false, reason: 'access-denied' }
            }
            return { ok: true, sessionId, session }
        }

        return { ok: false, reason: 'not-found' }
    }

    /**
     * Boundary variant of `resolveSessionAccess` for ids supplied by clients
     * (web/native routes, CLI REST): a merged-away id follows its durable
     * redirect to the surviving row, so links, peer references and
     * reopen-by-id keep working after a merge. Callers must continue with the
     * returned `sessionId`. Internal paths (sockets, job ownership) keep the
     * strict lookup so a stale process cannot write into the survivor.
     * Redirect rows are namespace-scoped, so this never crosses namespaces.
     */
    resolveSessionAccessFollowingRedirects(
        sessionId: string,
        namespace: string
    ): { ok: true; sessionId: string; session: Session } | { ok: false; reason: 'not-found' | 'access-denied' } {
        const direct = this.resolveSessionAccess(sessionId, namespace)
        if (direct.ok || direct.reason === 'access-denied') {
            return direct
        }
        const redirectedId = this.store.sessionRedirects.resolve(sessionId, namespace)
        if (!redirectedId || redirectedId === sessionId) {
            return direct
        }
        const target = this.resolveSessionAccess(redirectedId, namespace)
        return target.ok ? target : direct
    }

    getActiveSessions(): Session[] {
        return this.getSessions().filter((session) => session.active)
    }

    getOrCreateSession(
        tag: string,
        metadata: unknown,
        agentState: unknown,
        namespace: string,
        model?: string,
        effort?: string,
        modelReasoningEffort?: string,
        requestedId?: string
    ): Session {
        const stored = this.store.sessions.getOrCreateSession(
            tag,
            metadata,
            agentState,
            namespace,
            model,
            effort,
            modelReasoningEffort,
            requestedId
        )
        return this.refreshSession(stored.id) ?? (() => { throw new Error('Failed to load session') })()
    }

    adoptPreallocatedSession(
        id: string,
        tag: string,
        metadata: unknown,
        agentState: unknown,
        namespace: string,
        model?: string,
        effort?: string,
        modelReasoningEffort?: string
    ): Session {
        const stored = this.store.sessions.adoptPreallocatedSession(
            id,
            tag,
            metadata,
            agentState,
            namespace,
            model,
            effort,
            modelReasoningEffort
        )
        return this.refreshSession(stored.id) ?? (() => { throw new Error('Failed to load adopted session') })()
    }

    /**
     * After fork hydrate / rewind truncate, re-scan the transcript for the
     * latest TodoWrite (or clear todos). Bypasses the one-shot backfill flag
     * and the normal `setSessionTodos` monotonic guard. Watermark still
     * ratchets inside `replaceSessionTodos` — do not pass the remaining
     * message's older `createdAt` as the SSE version.
     */
    rebuildTodosFromTranscript(sessionId: string): void {
        const stored = this.store.sessions.getSession(sessionId)
        if (!stored) return

        this.todoBackfillAttemptedSessionIds.delete(sessionId)
        const messages = this.store.messages.getAllMessages(sessionId)
        let foundTodos: unknown | null = null
        for (let i = messages.length - 1; i >= 0; i -= 1) {
            const message = messages[i]
            if (!message) continue
            const todos = extractTodoWriteTodosFromMessageContent(message.content)
            if (todos) {
                foundTodos = todos
                break
            }
        }
        this.store.sessions.replaceSessionTodos(
            sessionId,
            foundTodos,
            stored.namespace
        )
        this.todoBackfillAttemptedSessionIds.add(sessionId)
        this.refreshSession(sessionId)
    }

    refreshSession(sessionId: string): Session | null {
        let stored = this.store.sessions.getSession(sessionId)
        if (!stored) {
            // Capture the namespace BEFORE the map delete: the event publisher
            // resolves namespaces from the live session map, so emitting after
            // deletion broadcasts without a namespace — and shouldSend drops
            // the event for every connection (ghost sessions on all clients).
            const cached = this.sessions.get(sessionId)
            const namespace = cached?.namespace
            const existed = this.sessions.delete(sessionId)
            this.pendingThinkingUntilBySessionId.delete(sessionId)
            this.runtimeConfigUpdatedAtBySessionId.delete(sessionId)
            this.agentProgressAtBySessionId.delete(sessionId)
            if (existed) {
                this.publisher.emit({ type: 'session-removed', sessionId, namespace })
            }
            return null
        }

        const existing = this.sessions.get(sessionId)

        if (stored.todos === null && !this.todoBackfillAttemptedSessionIds.has(sessionId)) {
            this.todoBackfillAttemptedSessionIds.add(sessionId)
            const messages = this.store.messages.getMessages(sessionId, 200)
            for (let i = messages.length - 1; i >= 0; i -= 1) {
                const message = messages[i]
                const todos = extractTodoWriteTodosFromMessageContent(message.content)
                if (todos) {
                    const updated = this.store.sessions.setSessionTodos(sessionId, todos, message.createdAt, stored.namespace)
                    if (updated) {
                        stored = this.store.sessions.getSession(sessionId) ?? stored
                    }
                    break
                }
            }
        }

        const metadata = (() => {
            const parsed = MetadataSchema.safeParse(stored.metadata)
            return parsed.success ? parsed.data : null
        })()

        const agentState = (() => {
            const parsed = AgentStateSchema.safeParse(stored.agentState)
            return parsed.success ? parsed.data : null
        })()

        const todos = (() => {
            if (stored.todos === null) return undefined
            const parsed = TodosSchema.safeParse(stored.todos)
            return parsed.success ? parsed.data : undefined
        })()

        const teamState = (() => {
            if (stored.teamState === null || stored.teamState === undefined) return undefined
            const parsed = TeamStateSchema.safeParse(stored.teamState)
            return parsed.success ? parsed.data : undefined
        })()

        const session: Session = {
            hasConversationContent: this.store.messages.hasConversationContent(sessionId),
            id: stored.id,
            namespace: stored.namespace,
            seq: stored.seq,
            createdAt: stored.createdAt,
            updatedAt: stored.updatedAt,
            contentRevision: stored.contentRevision,
            readState: stored.readState,
            lastUserMessageAt: stored.lastUserMessageAt,
            pinned: stored.pinned,
            globalPinned: stored.globalPinned,
            active: existing?.active ?? stored.active,
            // Legacy / idle rows may still have active_at NULL in SQLite.
            // Public Session.activeAt is always a number for CLI Zod parse.
            activeAt: existing?.activeAt
                ?? stored.activeAt
                ?? stored.updatedAt
                ?? stored.createdAt
                ?? 0,
            metadata,
            metadataVersion: stored.metadataVersion,
            agentState,
            agentStateVersion: stored.agentStateVersion,
            thinking: existing?.thinking ?? false,
            thinkingAt: existing?.thinkingAt ?? 0,
            activeTurnStartedAt: existing?.activeTurnStartedAt ?? null,
            backgroundTaskCount: existing?.backgroundTaskCount ?? 0,
            backgroundTasks: existing?.backgroundTasks ?? [],
            // Transient derived flag: survive a cache refresh, never persist.
            derivedToolWork: existing?.derivedToolWork ?? false,
            todos,
            teamState,
            todosUpdatedAt: stored.todosUpdatedAt ?? 0,
            teamStateUpdatedAt: stored.teamStateUpdatedAt ?? 0,
            model: stored.model,
            modelReasoningEffort: stored.modelReasoningEffort,
            effort: stored.effort,
            serviceTier: stored.serviceTier,
            permissionMode: existing?.permissionMode ?? metadata?.preferredPermissionMode,
            collaborationMode: existing?.collaborationMode,
            copilotAgentMode: existing?.copilotAgentMode ?? metadata?.preferredCopilotAgentMode
        }

        this.sessions.set(sessionId, session)
        // Restore persisted cutoff before noting the current owner so a hub
        // restart cannot re-attribute a prior owner's open tool call (#2658).
        this.restoreTranscriptGenerationBoundary(sessionId)
        // Advance transcript boundary when metadata identity changes (resume
        // registration) before the replacement publishes tool calls (#2658).
        const rowOwner = this.currentRowOwnerKey(session)
        if (rowOwner) this.noteRowGenerationOwner(sessionId, rowOwner)
        this.publisher.emit({ type: existing ? 'session-updated' : 'session-added', sessionId, data: session })
        return session
    }

    refreshConversationContent(sessionId: string): void {
        const session = this.sessions.get(sessionId)
        const hasContent = this.store.messages.hasConversationContent(sessionId)
        if (session && session.hasConversationContent !== hasContent) {
            session.hasConversationContent = hasContent
            this.publisher.emit({ type: 'session-updated', sessionId, data: { ...session } })
        }
    }

    reloadAll(): void {
        const sessions = this.store.sessions.getSessions()
        for (const session of sessions) {
            this.refreshSession(session.id)
        }
    }

    setSessionPinned(sessionId: string, pinned: boolean): void {
        this.setSessionPinMode(sessionId, pinned ? 'project' : 'none')
    }

    setSessionPinMode(sessionId: string, mode: 'none' | 'project' | 'global'): void {
        const session = this.sessions.get(sessionId) ?? this.refreshSession(sessionId)
        if (!session) throw new Error('Session not found')
        this.store.sessions.setSessionPinMode(sessionId, mode, session.namespace)
        this.refreshSession(sessionId)
    }

    markSessionActive(sessionId: string, time: number = Date.now()): void {
        const t = clampAliveTime(time) ?? Date.now()
        const session = this.sessions.get(sessionId) ?? this.refreshSession(sessionId)
        if (!session) return

        const wasActive = session.active
        session.active = true
        session.activeAt = Math.max(session.activeAt, t)

        this.lastBroadcastAtBySessionId.set(session.id, Date.now())
        this.publisher.emit({
            type: 'session-updated',
            sessionId: session.id,
            namespace: session.namespace,
            data: {
                active: true,
                activeAt: session.activeAt,
                thinking: session.thinking
            } satisfies SessionPatch
        })

        if (!wasActive) {
            this.refreshSession(sessionId)
        }
    }

    /**
     * Apply a structured patch to the cached Session in place.
     *
     * Returns `true` if the patch parsed, carried at least one field, and a
     * Session was present to update. Returns `false` when:
     *   - the patch data fails SessionPatchSchema (caller falls back to
     *     refreshSession),
     *   - the patch is the empty object `{}` — the web client's
     *     `getSessionPatch` rejects empty payloads and would fall through to
     *     REST invalidation, so we route empty events through the legacy
     *     refresh path instead (caller falls back to refreshSession),
     *   - the session is not in the cache (caller falls back to refreshSession
     *     so the DB read can hydrate it),
     *   - the patch's namespace hint disagrees with the cached session
     *     namespace (cross-namespace event, caller skips).
     *
     * Companion to syncEngine.handleRealtimeEvent. Closes the second half of
     * #884 by giving the four no-data emit-sites in cli/sessionHandlers.ts a
     * way to propagate their delta straight through to SSE without a DB
     * re-read or full-Session broadcast.
     */
    applySessionPatch(sessionId: string, data: unknown, namespace?: string): boolean {
        const parsed = SessionPatchSchema.safeParse(data)
        if (!parsed.success) {
            return false
        }

        // Empty patch ({}): forward would hit the web-side fallback that
        // triggers a REST refetch. Let the caller fall back to refreshSession
        // so the existing full-Session broadcast path keeps the cache
        // coherent.
        if (Object.keys(parsed.data).length === 0) {
            return false
        }

        const session = this.sessions.get(sessionId)
        if (!session) {
            return false
        }

        if (namespace && session.namespace !== namespace) {
            return false
        }

        const patch = parsed.data
        const wasThinking = session.thinking

        if (patch.active !== undefined) session.active = patch.active
        if (patch.thinking !== undefined) session.thinking = patch.thinking
        if (patch.activeAt !== undefined) session.activeAt = patch.activeAt
        if (patch.contentRevision !== undefined) session.contentRevision = Math.max(session.contentRevision ?? 0, patch.contentRevision)
        if (patch.readState) session.readState = mergeReadState(session.readState, patch.readState)
        if (patch.updatedAt !== undefined) session.updatedAt = Math.max(session.updatedAt, patch.updatedAt)
        if (patch.lastUserMessageAt !== undefined) {
            session.lastUserMessageAt = Math.max(session.lastUserMessageAt ?? 0, patch.lastUserMessageAt)
        }
        if (patch.model !== undefined) session.model = patch.model
        if (patch.modelReasoningEffort !== undefined) session.modelReasoningEffort = patch.modelReasoningEffort
        if (patch.effort !== undefined) session.effort = patch.effort
        if (Object.prototype.hasOwnProperty.call(patch, 'serviceTier')) {
            session.serviceTier = patch.serviceTier ?? null
        }
        if (patch.permissionMode !== undefined) session.permissionMode = patch.permissionMode
        if (patch.collaborationMode !== undefined) session.collaborationMode = patch.collaborationMode
        if (patch.backgroundTaskCount !== undefined) session.backgroundTaskCount = patch.backgroundTaskCount
        if (patch.backgroundTasks !== undefined) session.backgroundTasks = patch.backgroundTasks
        if (patch.derivedToolWork !== undefined) session.derivedToolWork = patch.derivedToolWork
        if (patch.todos !== undefined) {
            session.todos = patch.todos.value
            session.todosUpdatedAt = patch.todos.version
        }
        // Versioned teamState: key present + value null = TeamDelete clear.
        if (patch.teamState !== undefined) {
            session.teamState = patch.teamState.value ?? undefined
            session.teamStateUpdatedAt = patch.teamState.version
        }
        if (patch.metadata !== undefined) {
            session.metadata = patch.metadata.value
            session.metadataVersion = patch.metadata.version
            // Metadata identity can flip on resume before the first keepalive —
            // bound transcript work now so a later heartbeat cutoff cannot
            // swallow tool calls that already landed (#2658).
            const rowOwner = this.currentRowOwnerKey(session)
            if (rowOwner) this.noteRowGenerationOwner(sessionId, rowOwner)
        }
        if (patch.agentState !== undefined) {
            session.agentState = patch.agentState.value
            session.agentStateVersion = patch.agentState.version
        }
        if (patch.thinking === false) this.forgetInterruptedTurn(session.id)
        this.recordTurn(session, wasThinking, Date.now(), 'patch', 'idle')

        return true
    }

    handleSessionAlive(payload: {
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
        machineId?: string
        hostPid?: number
        processStartMarker?: string
        runnerOwned?: boolean
    }): void {
        const t = clampAliveTime(payload.time)
        if (!t) return

        const session = this.sessions.get(payload.sid) ?? this.refreshSession(payload.sid)
        if (!session) return

        const wasActive = session.active
        const wasThinking = session.thinking
        const previousActiveTurnStartedAt = session.activeTurnStartedAt
        const previousPermissionMode = session.permissionMode
        const previousModel = session.model
        const previousModelReasoningEffort = session.modelReasoningEffort
        const previousEffort = session.effort
        const previousServiceTier = session.serviceTier
        const previousCollaborationMode = session.collaborationMode
        const previousCopilotAgentMode = session.copilotAgentMode
        const pendingThinkingUntil = this.pendingThinkingUntilBySessionId.get(session.id) ?? 0
        const requestedThinking = Boolean(payload.thinking)
        const hubNow = Date.now()
        const preserveQueuedThinking = !requestedThinking && pendingThinkingUntil > hubNow
        const hasUnconsumedPrompt = preserveQueuedThinking
            && this.store.messages.getImmediateQueuedLocalMessages(session.id).length > 0

        session.active = true
        session.activeAt = Math.max(session.activeAt, hubNow)
        // Track which owner last set thinking so a verified prior-gen exit can
        // clear a stale latch without wiping B (#2658).
        const reportedOwnerKey = (
            typeof payload.machineId === 'string' && payload.machineId.length > 0
            && typeof payload.hostPid === 'number' && payload.hostPid > 0
            && typeof payload.processStartMarker === 'string' && payload.processStartMarker.length > 0
        )
            ? liveWorkOwnerKey({
                machineId: payload.machineId,
                hostPid: payload.hostPid,
                hostStartMarker: payload.processStartMarker,
            })
            : undefined
        const currentKey = this.currentRowOwnerKey(session)
        const ownerMapKey = (owner: string) => session.id + '\0' + owner
        // Retire owner thinking bits that have not been refreshed (crashed
        // terminal A while B keeps the row online — including when bootstrap
        // omits hostStartMarker so currentKey is unset) (#2658).
        const THINKING_STALE_MS = 300_000
        for (const [key, at] of [...this.thinkingReportedAtByOwner.entries()]) {
            if (!key.startsWith(session.id + '\0')) continue
            if (hubNow - at <= THINKING_STALE_MS) continue
            this.thinkingReportedAtByOwner.delete(key)
            this.thinkingByOwnerBySessionId.delete(key)
            const owner = key.slice((session.id + '\0').length)
            if (this.thinkingOwnerBySessionId.get(session.id) === owner) {
                this.thinkingOwnerBySessionId.delete(session.id)
            }
        }
        // Markerless / unattributed thinking uses the same stale clock so a
        // replacement that keeps the row active cannot retain it forever (#2658).
        const unattrAt = this.unattributedThinkingAtBySessionId.get(session.id)
        if (unattrAt !== undefined && hubNow - unattrAt > THINKING_STALE_MS) {
            this.unattributedThinkingBySessionId.delete(session.id)
            this.unattributedThinkingAtBySessionId.delete(session.id)
        }
        // Same clock for departed terminal background snapshots — heartbeat
        // path, not only when another reporter emits a bg snapshot (#2658).
        const BACKGROUND_STALE_MS = 300_000
        const byOwnerBg = this.backgroundTasksByOwnerBySessionId.get(session.id)
        if (reportedOwnerKey && byOwnerBg?.get(reportedOwnerKey)?.length) {
            // Every attributed heartbeat refreshes liveness for this reporter's
            // tasks — membership need not change (AGY) (#2658).
            this.backgroundReportedAtByOwner.set(ownerMapKey(reportedOwnerKey), hubNow)
        }
        let bgChanged = false
        if (byOwnerBg) {
            for (const [owner, tasks] of [...byOwnerBg.entries()]) {
                if (tasks.length === 0) continue
                if (reportedOwnerKey && owner === reportedOwnerKey) continue
                const at = this.backgroundReportedAtByOwner.get(session.id + '\0' + owner)
                if (at !== undefined && hubNow - at <= BACKGROUND_STALE_MS) continue
                byOwnerBg.delete(owner)
                this.backgroundReportedAtByOwner.delete(session.id + '\0' + owner)
                bgChanged = true
            }
            if (byOwnerBg.size === 0) this.backgroundTasksByOwnerBySessionId.delete(session.id)
        }
        // Markerless terminal bg must expire while a replacement keeps the row
        // active — same clock as attributed owners (#2659 / main parity).
        const unattrBgAt = this.unattributedBackgroundReportedAtBySessionId.get(session.id)
        if (unattrBgAt !== undefined && hubNow - unattrBgAt > BACKGROUND_STALE_MS) {
            if (this.unattributedBackgroundTasksBySessionId.delete(session.id)) bgChanged = true
            this.unattributedBackgroundReportedAtBySessionId.delete(session.id)
        }
        if (bgChanged) this.recomputeRowWideBackgroundTasks(session.id)
        if (reportedOwnerKey) {
            this.noteRowGenerationOwner(
                session.id,
                reportedOwnerKey,
                payload.runnerOwned === true
                    || (payload.runnerOwned !== false && isRunnerOwnedSession(session)),
            )
            this.thinkingByOwnerBySessionId.set(ownerMapKey(reportedOwnerKey), requestedThinking)
            if (requestedThinking) {
                this.thinkingOwnerBySessionId.set(session.id, reportedOwnerKey)
                this.thinkingReportedAtByOwner.set(ownerMapKey(reportedOwnerKey), hubNow)
                // Do not clear markerless thinking — a late attributed report
                // must not erase an unattributed replacement's bit (#2658).
            } else if (this.thinkingOwnerBySessionId.get(session.id) === reportedOwnerKey) {
                this.thinkingOwnerBySessionId.delete(session.id)
                this.thinkingReportedAtByOwner.delete(ownerMapKey(reportedOwnerKey))
            }
            // Idle updates only this reporter's bit. Other owners (including a
            // prior terminal with no durable latch) keep theirs until their own
            // idle, stale expiry, or verified exit (#2658).
        } else if (requestedThinking) {
            this.thinkingOwnerBySessionId.delete(session.id)
            this.unattributedThinkingBySessionId.add(session.id)
            this.unattributedThinkingAtBySessionId.set(session.id, hubNow)
        } else {
            this.unattributedThinkingBySessionId.delete(session.id)
            this.unattributedThinkingAtBySessionId.delete(session.id)
        }
        // Row-wide thinking: any owner still thinking, unattributed, or hub grace.
        // A prior owner's idle must not clear a replacement's thinking bit.
        const anyOwnerThinking = [...this.thinkingByOwnerBySessionId.entries()]
            .some(([key, thinking]) => key.startsWith(session.id + '\0') && thinking)
        session.thinking = requestedThinking
            || anyOwnerThinking
            || this.unattributedThinkingBySessionId.has(session.id)
            || preserveQueuedThinking
        session.thinkingAt = t
        if (!requestedThinking && preserveQueuedThinking && hasUnconsumedPrompt) {
            session.activeTurnStartedAt = hubNow
        } else if (wasThinking && !session.thinking) {
            session.activeTurnStartedAt = null
        }
        // Never let a prior-generation thinking heartbeat cancel hub grace.
        // Grace clears on consumption (clearQueuedThinkingGrace), expiry, or
        // when the *current* row owner reports thinking (delivery started).
        if (pendingThinkingUntil <= hubNow) {
            this.pendingThinkingUntilBySessionId.delete(session.id)
        } else if (requestedThinking && reportedOwnerKey && currentKey && reportedOwnerKey === currentKey) {
            this.pendingThinkingUntilBySessionId.delete(session.id)
        }
        // Durable owner latch survives heartbeat expiry (#2658). Bound to the
        // reporting worker — never the current row's marker/machine alone.
        const reported = {
            machineId: payload.machineId,
            hostPid: payload.hostPid,
            processStartMarker: payload.processStartMarker,
            runnerOwned: payload.runnerOwned,
        }
        // Only worker-reported thinking owns a turn latch. Queued-prompt grace
        // must not attribute unresolvedTurn to an idle heartbeat's owner.
        if (requestedThinking) {
            this.setUnresolvedTurn(session.id, true, reported)
        } else if (!preserveQueuedThinking) {
            this.setUnresolvedTurn(session.id, false, reported)
        }
        // The agent says it's idle: whatever it does next is a new turn.
        if (!requestedThinking) this.forgetInterruptedTurn(session.id)
        this.recordTurn(session, wasThinking, hubNow, 'agent', 'idle')
        if (payload.permissionMode !== undefined && !this.isStaleRuntimeKeepAlive(session.id, 'permissionMode', t)) {
            session.permissionMode = payload.permissionMode
            this.persistPreferredPermissionMode(session, payload.permissionMode)
        }
        if (payload.model !== undefined && !this.isStaleRuntimeKeepAlive(session.id, 'model', t)) {
            if (payload.model !== session.model) {
                this.store.sessions.setSessionModel(payload.sid, payload.model, session.namespace, {
                    touchUpdatedAt: false
                })
            }
            session.model = payload.model
        }
        if (payload.modelReasoningEffort !== undefined && !this.isStaleRuntimeKeepAlive(session.id, 'modelReasoningEffort', t)) {
            if (payload.modelReasoningEffort !== session.modelReasoningEffort) {
                this.store.sessions.setSessionModelReasoningEffort(payload.sid, payload.modelReasoningEffort, session.namespace, {
                    touchUpdatedAt: false
                })
            }
            session.modelReasoningEffort = payload.modelReasoningEffort
        }
        if (payload.effort !== undefined && !this.isStaleRuntimeKeepAlive(session.id, 'effort', t)) {
            if (payload.effort !== session.effort) {
                this.store.sessions.setSessionEffort(payload.sid, payload.effort, session.namespace, {
                    touchUpdatedAt: false
                })
            }
            session.effort = payload.effort
        }
        if (payload.serviceTier !== undefined && !this.isStaleRuntimeKeepAlive(session.id, 'serviceTier', t)) {
            if (payload.serviceTier !== session.serviceTier) {
                this.store.sessions.setSessionServiceTier(payload.sid, payload.serviceTier, session.namespace, {
                    touchUpdatedAt: false
                })
            }
            session.serviceTier = payload.serviceTier
        }
        if (payload.collaborationMode !== undefined && !this.isStaleRuntimeKeepAlive(session.id, 'collaborationMode', t)) {
            session.collaborationMode = payload.collaborationMode
        }
        if (payload.copilotAgentMode !== undefined && !this.isStaleRuntimeKeepAlive(session.id, 'copilotAgentMode', t)) {
            session.copilotAgentMode = payload.copilotAgentMode
            this.persistPreferredCopilotAgentMode(session, payload.copilotAgentMode)
        }

        const now = Date.now()
        const lastBroadcastAt = this.lastBroadcastAtBySessionId.get(session.id) ?? 0
        const modeChanged = previousPermissionMode !== session.permissionMode
            || previousModel !== session.model
            || previousModelReasoningEffort !== session.modelReasoningEffort
            || previousEffort !== session.effort
            || previousServiceTier !== session.serviceTier
            || previousCollaborationMode !== session.collaborationMode
            || previousCopilotAgentMode !== session.copilotAgentMode
        const turnBoundaryChanged = previousActiveTurnStartedAt !== session.activeTurnStartedAt
        const shouldBroadcast = (!wasActive && session.active)
            || (wasThinking !== session.thinking)
            || turnBoundaryChanged
            || modeChanged
            || (now - lastBroadcastAt > 60_000)

        if (shouldBroadcast) {
            this.lastBroadcastAtBySessionId.set(session.id, now)
            this.publisher.emit({
                type: 'session-updated',
                sessionId: session.id,
                data: {
                    active: true,
                    activeAt: session.activeAt,
                    thinking: session.thinking,
                    activeTurnStartedAt: session.activeTurnStartedAt,
                    permissionMode: session.permissionMode,
                    model: session.model,
                    modelReasoningEffort: session.modelReasoningEffort,
                    effort: session.effort,
                    serviceTier: session.serviceTier,
                    collaborationMode: session.collaborationMode,
                    copilotAgentMode: session.copilotAgentMode
                } satisfies SessionPatch
            })
        }
    }

    /**
     * Drop the queued-message thinking grace timer for a session.
     *
     * `markMessageQueued` sets a 15s grace during which we keep `thinking=true`
     * even if the CLI sends `keepAlive(thinking=false)` — that grace exists to
     * cover the gap between the user POSTing a prompt and the CLI starting to
     * stream. Sessions that handle the message synchronously (e.g. slash
     * commands intercepted in `onUserMessage`) never call onThinkingChange and
     * would otherwise leave the spinner stuck for the full grace window. The
     * messages-consumed socket event signals the CLI has finished its
     * synchronous handling, so it's safe to drop the grace.
     */
    clearQueuedThinkingGrace(sessionId: string): void {
        this.pendingThinkingUntilBySessionId.delete(sessionId)
    }

    markMessageQueued(
        sessionId: string,
        time: number = Date.now(),
        activeTurnStartedAt: number = time
    ): void {
        const session = this.sessions.get(sessionId) ?? this.refreshSession(sessionId)
        if (!session) return
        if (!session.active) return

        const nextTime = clampAliveTime(time) ?? Date.now()
        const wasThinking = session.thinking
        const previousUpdatedAt = session.updatedAt

        session.thinking = true
        session.thinkingAt = nextTime
        if (!wasThinking) session.activeTurnStartedAt = activeTurnStartedAt
        // Hub owns the queue guard — a verified worker exit must not clear it.
        this.thinkingOwnerBySessionId.delete(session.id)
        this.recordTurn(session, wasThinking, session.activeTurnStartedAt ?? nextTime, 'hub_prompt', 'idle')
        session.updatedAt = Math.max(session.updatedAt, nextTime)
        this.pendingThinkingUntilBySessionId.set(session.id, nextTime + QUEUED_MESSAGE_THINKING_GRACE_MS)
        this.recordAgentProgress(session.id, nextTime)

        if (!wasThinking || session.updatedAt !== previousUpdatedAt) {
            this.lastBroadcastAtBySessionId.set(session.id, Date.now())
            this.publisher.emit({
                type: 'session-updated',
                sessionId: session.id,
                data: {
                    thinking: true,
                    activeTurnStartedAt: session.activeTurnStartedAt,
                    updatedAt: session.updatedAt
                } satisfies SessionPatch
            })
        }
    }

    /**
     * Persists a change of `thinking` as the start or end of a turn, so how
     * long agents worked survives a hub restart. Never throws: losing a turn
     * row must not break the keepalive path.
     */
    private recordTurn(
        session: Session,
        wasThinking: boolean,
        at: number,
        trigger: SessionTurnTrigger,
        reason: SessionTurnEndReason
    ): void {
        if (wasThinking === session.thinking) return
        try {
            if (session.thinking) {
                // Only the agent itself carrying on continues an interrupted
                // turn; a new prompt starts a new one.
                const resumed = trigger === 'agent'
                    && this.interruptedTurnSessionIds.has(session.id)
                    && this.store.turns.resumeInterrupted(session.id, at)
                this.forgetInterruptedTurn(session.id)
                if (!resumed) {
                    this.store.turns.open(session.id, session.namespace, at, trigger)
                }
            } else {
                this.store.turns.close(session.id, at, reason)
            }
        } catch (error) {
            console.warn('[SessionCache] Failed to record turn', { sessionId: session.id, error })
        }
    }

    /** The turn a restart interrupted can no longer continue. */
    private forgetInterruptedTurn(sessionId: string): void {
        if (!this.interruptedTurnSessionIds.delete(sessionId)) return
        try {
            this.store.turns.abandonRecovery(sessionId)
        } catch (error) {
            console.warn('[SessionCache] Failed to drop turn recovery', { sessionId, error })
        }
    }

    setBackgroundTasks(
        sessionId: string,
        tasks: BackgroundTask[],
        reported?: {
            machineId?: string
            hostPid?: number
            processStartMarker?: string
            runnerOwned?: boolean
        },
    ): void {
        const session = this.sessions.get(sessionId)
        if (!session) return
        const bgOwnerKey = (
            typeof reported?.machineId === 'string' && reported.machineId.length > 0
            && typeof reported?.hostPid === 'number' && reported.hostPid > 0
            && typeof reported?.processStartMarker === 'string' && reported.processStartMarker.length > 0
        )
            ? liveWorkOwnerKey({
                machineId: reported.machineId,
                hostPid: reported.hostPid,
                hostStartMarker: reported.processStartMarker,
            })
            : undefined
        if (bgOwnerKey) {
            this.noteRowGenerationOwner(sessionId, bgOwnerKey)
        }

        // Durable latch is always owner-scoped (#2658).
        if (reported) {
            this.upsertReportedGenerationLiveWork(sessionId, { backgroundTasks: tasks }, reported)
        }

        // Transient snapshots stay per-owner so a late nonempty report from A
        // cannot wipe B's still-running tasks (#2658).
        if (bgOwnerKey) {
            const ownerMapKey = sessionId + '\0' + bgOwnerKey
            const hubNow = Date.now()
            const BACKGROUND_STALE_MS = 300_000
            // Retire departed terminal reporters whose nonempty snapshot was
            // never cleared — a replacement keeping the row active must not
            // strand Archive on a dead owner's tasks (#2658).
            let byOwner = this.backgroundTasksByOwnerBySessionId.get(sessionId)
            if (byOwner) {
                for (const [owner, ownerTasks] of [...byOwner.entries()]) {
                    if (owner === bgOwnerKey) continue
                    if (ownerTasks.length === 0) continue
                    const at = this.backgroundReportedAtByOwner.get(sessionId + '\0' + owner)
                    if (at !== undefined && hubNow - at <= BACKGROUND_STALE_MS) continue
                    byOwner.delete(owner)
                    this.backgroundReportedAtByOwner.delete(sessionId + '\0' + owner)
                }
                if (byOwner.size === 0) {
                    this.backgroundTasksByOwnerBySessionId.delete(sessionId)
                    byOwner = undefined
                }
            }
            if (!byOwner) {
                byOwner = new Map()
                this.backgroundTasksByOwnerBySessionId.set(sessionId, byOwner)
            }
            if (tasks.length > 0) {
                byOwner.set(bgOwnerKey, tasks)
                this.backgroundReportedAtByOwner.set(ownerMapKey, hubNow)
            } else {
                byOwner.delete(bgOwnerKey)
                this.backgroundReportedAtByOwner.delete(ownerMapKey)
                if (byOwner.size === 0) this.backgroundTasksByOwnerBySessionId.delete(sessionId)
            }
            this.backgroundOwnerBySessionId.set(sessionId, bgOwnerKey)
            this.recomputeRowWideBackgroundTasks(sessionId)
            return
        }

        // Unattributed snapshot: its own slot, so a later attributed snapshot
        // from another reporter cannot erase it (and vice versa) (#2659).
        this.backgroundOwnerBySessionId.delete(sessionId)
        if (tasks.length > 0) {
            this.unattributedBackgroundTasksBySessionId.set(sessionId, tasks)
            this.unattributedBackgroundReportedAtBySessionId.set(sessionId, Date.now())
        } else {
            this.unattributedBackgroundTasksBySessionId.delete(sessionId)
            this.unattributedBackgroundReportedAtBySessionId.delete(sessionId)
        }
        this.recomputeRowWideBackgroundTasks(sessionId)
    }

    private recomputeRowWideBackgroundTasks(sessionId: string): void {
        const session = this.sessions.get(sessionId)
        if (!session) return
        const byOwner = this.backgroundTasksByOwnerBySessionId.get(sessionId)
        const merged: BackgroundTask[] = []
        if (byOwner) {
            for (const tasks of byOwner.values()) {
                merged.push(...tasks)
            }
        }
        merged.push(...(this.unattributedBackgroundTasksBySessionId.get(sessionId) ?? []))
        const current = session.backgroundTasks ?? []
        if (merged.length === current.length && merged.every((task, index) =>
            task.id === current[index]?.id && task.description === current[index]?.description
        )) {
            return
        }
        session.backgroundTasks = merged
        session.backgroundTaskCount = merged.length
        this.recordAgentProgress(sessionId)
        this.publisher.emit({
            type: 'session-updated',
            sessionId,
            data: { backgroundTaskCount: merged.length, backgroundTasks: merged } satisfies SessionPatch
        })
    }

    /**
     * Persist / clear the reporting worker's unresolved-turn bit in
     * `liveWorkByGeneration` (#2658). Only mutates that owner — never the
     * current row's marker alone. No-op for terminal / missing identity.
     */
    setUnresolvedTurn(
        sessionId: string,
        unresolved: boolean,
        reported?: {
            machineId?: string
            hostPid?: number
            processStartMarker?: string
            runnerOwned?: boolean
        },
    ): void {
        this.upsertReportedGenerationLiveWork(sessionId, { unresolvedTurn: unresolved }, reported)
    }

    /**
     * Drop pending permission/input requests owned by a verified-exited worker
     * (#2658). Requires full owner identity (machineId+hostPid+marker) — marker
     * alone can collide across PIDs on Unix. Partial/legacy stamps are preserved
     * (fail closed — never wipe an unverified owner).
     */
    clearPendingAgentRequestsForOwner(
        sessionId: string,
        verified: { machineId: string; hostPid: number; hostStartMarker: string },
    ): void {
        const session = this.sessions.get(sessionId)
        if (!session?.agentState) return
        if (
            typeof verified.machineId !== 'string' || verified.machineId.length === 0
            || typeof verified.hostPid !== 'number' || verified.hostPid <= 0
            || typeof verified.hostStartMarker !== 'string' || verified.hostStartMarker.length === 0
        ) {
            return
        }
        const requests = session.agentState.requests
        if (!requests || Object.keys(requests).length === 0) return
        const nextRequests: NonNullable<typeof requests> = {}
        let removed = false
        for (const [id, request] of Object.entries(requests)) {
            const matches = request.machineId === verified.machineId
                && request.hostPid === verified.hostPid
                && request.hostStartMarker === verified.hostStartMarker
            if (matches) {
                removed = true
                continue
            }
            nextRequests[id] = request
        }
        if (!removed) return
        this.writeAgentStateRequests(sessionId, nextRequests)
    }

    /**
     * Drop permission/input asks that lack a full owner stamp after confirmed
     * Windows Runner Stop/Kill (merge-base parity — main has no stamps) (#2659).
     */
    clearUnstampedPendingAgentRequests(sessionId: string): void {
        const session = this.sessions.get(sessionId)
        if (!session?.agentState?.requests) return
        const nextRequests: NonNullable<NonNullable<Session['agentState']>['requests']> = {}
        let removed = false
        for (const [id, request] of Object.entries(session.agentState.requests)) {
            const stamped = typeof request.machineId === 'string' && request.machineId.length > 0
                && typeof request.hostPid === 'number' && request.hostPid > 0
                && typeof request.hostStartMarker === 'string' && request.hostStartMarker.length > 0
            if (!stamped) {
                removed = true
                continue
            }
            nextRequests[id] = request
        }
        if (!removed) return
        this.writeAgentStateRequests(sessionId, nextRequests)
    }

    private writeAgentStateRequests(
        sessionId: string,
        nextRequests: NonNullable<NonNullable<Session['agentState']>['requests']>,
    ): void {
        const session = this.sessions.get(sessionId)
        if (!session?.agentState) return
        const next = { ...session.agentState, requests: nextRequests }
        const result = this.store.sessions.updateSessionAgentState(
            sessionId,
            next,
            session.agentStateVersion,
            session.namespace,
        )
        if (result.result === 'success') {
            session.agentState = result.value as typeof session.agentState
            session.agentStateVersion = result.version
            this.publisher.emit({
                type: 'session-updated',
                sessionId,
                data: {
                    agentState: { version: result.version, value: session.agentState },
                },
            })
        }
    }

    /**
     * After a verified owner exit, drop row-wide thinking only when that owner
     * was the last attributed reporter (#2658). Preserves B's thinking.
     */
    clearTransientThinkingForOwner(sessionId: string, ownerKey: string): void {
        const session = this.sessions.get(sessionId)
        if (!session) return
        this.thinkingByOwnerBySessionId.delete(sessionId + '\0' + ownerKey)
        if (this.thinkingOwnerBySessionId.get(sessionId) === ownerKey) {
            this.thinkingOwnerBySessionId.delete(sessionId)
        }
        // Queued-prompt grace / unattributed thinking / other owners survive.
        if (this.hasQueuedPromptWork(sessionId)) {
            session.thinking = true
            return
        }
        if (this.unattributedThinkingBySessionId.has(sessionId)) {
            session.thinking = true
            return
        }
        const anyOwnerThinking = [...this.thinkingByOwnerBySessionId.entries()]
            .some(([key, thinking]) => key.startsWith(sessionId + '\0') && thinking)
        if (anyOwnerThinking) {
            session.thinking = true
            return
        }
        if (!session.thinking) return
        session.thinking = false
        session.thinkingAt = Date.now()
        session.activeTurnStartedAt = null
        this.publisher.emit({
            type: 'session-updated',
            sessionId,
            data: { thinking: false, thinkingAt: session.thinkingAt, activeTurnStartedAt: null },
        })
    }

    /**
     * Hub-side queued-prompt grace that must block Archive independently of
     * worker thinking ownership (#2658). Intentional: only the grace window,
     * not every uninvoked localId (those are delivery state, not live work).
     */
    hasQueuedPromptWork(sessionId: string): boolean {
        return (this.pendingThinkingUntilBySessionId.get(sessionId) ?? 0) > Date.now()
    }

    clearTransientBackgroundForOwner(sessionId: string, ownerKey: string): void {
        const session = this.sessions.get(sessionId)
        if (!session) return
        this.backgroundReportedAtByOwner.delete(sessionId + '\0' + ownerKey)
        const byOwner = this.backgroundTasksByOwnerBySessionId.get(sessionId)
        if (byOwner) {
            byOwner.delete(ownerKey)
            if (byOwner.size === 0) this.backgroundTasksByOwnerBySessionId.delete(sessionId)
            if (this.backgroundOwnerBySessionId.get(sessionId) === ownerKey) {
                const remaining = byOwner.size > 0 ? [...byOwner.keys()].at(-1) : undefined
                if (remaining) this.backgroundOwnerBySessionId.set(sessionId, remaining)
                else this.backgroundOwnerBySessionId.delete(sessionId)
            }
            // Recompute even when the remaining set is empty — otherwise a
            // sole reporter's verified exit leaves a stale row-wide count
            // that still blocks Archive (#2658).
            this.recomputeRowWideBackgroundTasks(sessionId)
            return
        }
        if (this.backgroundOwnerBySessionId.get(sessionId) !== ownerKey) {
            // Other owners may still hold the last-reporter slot after A's
            // empty snapshot; only clear row-wide when this owner was the
            // sole unattributed holder.
            if (this.backgroundTasksByOwnerBySessionId.get(sessionId)?.size) {
                this.recomputeRowWideBackgroundTasks(sessionId)
            }
            return
        }
        this.backgroundOwnerBySessionId.delete(sessionId)
        // Keep the unattributed slot — it does not belong to this owner.
        if (this.unattributedBackgroundTasksBySessionId.has(sessionId)) {
            this.recomputeRowWideBackgroundTasks(sessionId)
            return
        }
        if ((session.backgroundTaskCount ?? 0) === 0 && !(session.backgroundTasks?.length)) return
        session.backgroundTasks = []
        session.backgroundTaskCount = 0
        this.publisher.emit({
            type: 'session-updated',
            sessionId,
            data: { backgroundTaskCount: 0, backgroundTasks: [] },
        })
    }

    /**
     * Sole clear path for a generation's live work (#2697): a stamped
     * session-end for exactly this owner, or a wrapper child-exit only when
     * no descendants were registered for that generation. Persists the exit
     * record first so a hub restart or a late in-flight report cannot
     * resurrect the latch, then drops that owner's durable entry, pending
     * requests and transient thinking / background / derived bits. Never
     * touches another owner. No-op without full identity.
     */
    recordAuthoritativeGenerationExit(
        sessionId: string,
        owner: { machineId: string; hostPid: number; hostStartMarker: string },
        source: LiveWorkGenerationExitRecord['source'],
    ): void {
        if (
            typeof owner.machineId !== 'string' || owner.machineId.length === 0
            || typeof owner.hostPid !== 'number' || owner.hostPid <= 0
            || typeof owner.hostStartMarker !== 'string' || owner.hostStartMarker.length === 0
        ) {
            return
        }
        const session = this.sessions.get(sessionId)
        if (!session?.metadata) return
        const ownerKey = liveWorkOwnerKey(owner)
        // Wrapper exit ≠ generation-bound completion when descendants exist.
        if (source === 'child-exit' && !childExitMayClearGeneration(session, ownerKey)) return
        const exits = resolveLiveWorkGenerationExits(session)
        if (!exits[ownerKey]) {
            exits[ownerKey] = { at: Date.now(), source }
            const keys = Object.keys(exits)
            if (keys.length > MAX_LIVE_WORK_GENERATION_EXITS) {
                keys.sort((a, b) => exits[a]!.at - exits[b]!.at)
                for (const key of keys.slice(0, keys.length - MAX_LIVE_WORK_GENERATION_EXITS)) {
                    delete exits[key]
                }
            }
            const metaResult = this.store.sessions.updateSessionMetadata(
                sessionId,
                { ...session.metadata, liveWorkGenerationExits: exits },
                session.metadataVersion,
                session.namespace,
                { touchUpdatedAt: false },
            )
            if (metaResult.result === 'success') {
                session.metadata = metaResult.value as typeof session.metadata
                session.metadataVersion = metaResult.version
            }
        }
        this.clearGenerationLiveWork(sessionId, ownerKey)
        this.clearPendingAgentRequestsForOwner(sessionId, owner)
        this.clearTransientThinkingForOwner(sessionId, ownerKey)
        this.clearTransientBackgroundForOwner(sessionId, ownerKey)
        this.clearDerivedWorkForOwner(sessionId, ownerKey)
    }

    /** True once an authoritative exit was recorded for this owner (#2697). */
    hasAuthoritativeGenerationExit(sessionId: string, ownerKey: string): boolean {
        const session = this.sessions.get(sessionId)
        return ownerKey in resolveLiveWorkGenerationExits(session)
    }

    /**
     * Drop one owner's durable live-work entry. Callers: the authoritative
     * exit path above, and Archive's Windows platform-scope fall-through.
     */
    clearGenerationLiveWork(sessionId: string, ownerKey: string): void {
        const session = this.sessions.get(sessionId)
        if (!session?.metadata || ownerKey.length === 0) return
        const map = {
            ...projectLegacyLiveWork(session.metadata),
        }
        if (!(ownerKey in map)) return
        delete map[ownerKey]
        // Hub-owned fields: `undefined` carries prior forward; `null` clears.
        const metadata = {
            ...session.metadata,
            liveWorkByGeneration: Object.keys(map).length > 0 ? map : null,
            // Stop projecting stale single-slot leftovers after keyed clear.
            unresolvedTurn: null,
            backgroundWork: null,
        }
        const metaResult = this.store.sessions.updateSessionMetadata(
            sessionId,
            metadata,
            session.metadataVersion,
            session.namespace,
            { touchUpdatedAt: false },
        )
        if (metaResult.result === 'success') {
            session.metadata = metaResult.value as typeof session.metadata
            session.metadataVersion = metaResult.version
        }
    }

    /**
     * Upsert durable live-work for the reporting worker only (#2658).
     * Runner provenance comes from the report (frozen CLI construct) — not the
     * current row's startedBy after a terminal resume. Full owner identity
     * required; otherwise leave transient thinking/backgroundTasks alone.
     */
    private upsertReportedGenerationLiveWork(
        sessionId: string,
        patch: {
            unresolvedTurn?: boolean
            transcriptOpenWork?: boolean
            /** Call ids to add to the outstanding set (#2673). */
            addToolCallIds?: string[]
            /** Call ids to retire from the outstanding set (#2673). */
            retireToolCallIds?: string[]
            backgroundTasks?: BackgroundTask[]
        },
        reported?: {
            machineId?: string
            hostPid?: number
            processStartMarker?: string
            runnerOwned?: boolean
        },
    ): void {
        const session = this.sessions.get(sessionId)
        if (!session?.metadata) return

        // Owner identity comes only from the report — never from the current
        // row (replacement can change machineId / hostPid / marker).
        const machineId = typeof reported?.machineId === 'string' && reported.machineId.length > 0
            ? reported.machineId
            : ''
        const hostPid = typeof reported?.hostPid === 'number' && reported.hostPid > 0
            ? reported.hostPid
            : undefined
        const marker = typeof reported?.processStartMarker === 'string'
            && reported.processStartMarker.length > 0
            ? reported.processStartMarker
            : undefined
        // Without a full owner identity, refuse durable write/clear so a late
        // unmarked heartbeat cannot steal or erase another generation.
        if (machineId.length === 0 || typeof hostPid !== 'number' || !marker) return

        const ownerKey = liveWorkOwnerKey({ machineId, hostPid, hostStartMarker: marker })
        // An exited generation cannot start new work; its in-flight reports may
        // still land after the exit event on another socket (#2697).
        if (ownerKey in resolveLiveWorkGenerationExits(session)) return
        const map = projectLegacyLiveWork(session.metadata)
        const existing = map[ownerKey]
        // Reporter provenance from the process, not the current row's startedBy.
        // Explicit terminal reporters never write durable; runner reporters and
        // legacy CLIs on a still-runner row (or updating an existing entry) may.
        if (reported?.runnerOwned === false) return
        const reporterIsRunner = reported?.runnerOwned === true
            || isRunnerOwnedSession(session)
            || existing !== undefined
        if (!reporterIsRunner) return
        const nextTasks = patch.backgroundTasks !== undefined
            ? patch.backgroundTasks
            : existing?.backgroundTasks
        const nextUnresolved = patch.unresolvedTurn !== undefined
            ? patch.unresolvedTurn
            : existing?.unresolvedTurn === true
        const callIds = new Set<string>(existing?.openToolCallIds ?? [])
        for (const id of patch.addToolCallIds ?? []) {
            if (id.length > 0) callIds.add(id)
        }
        for (const id of patch.retireToolCallIds ?? []) {
            callIds.delete(id)
        }
        // Idle thinking must not clear transcript-open work (#2658). Call-id
        // tracking is authoritative when present (#2673).
        const hasCallIds = callIds.size > 0
        const nextTranscriptOpen = hasCallIds
            ? true
            : patch.transcriptOpenWork !== undefined
                ? patch.transcriptOpenWork
                : (patch.addToolCallIds !== undefined || patch.retireToolCallIds !== undefined)
                    ? false
                    : existing?.transcriptOpenWork === true
        const stickyDescendants = existing?.descendantsRegistered === true
            || entryRegistersDescendants({
                transcriptOpenWork: nextTranscriptOpen,
                openToolCallIds: hasCallIds ? [...callIds] : undefined,
                backgroundTasks: nextTasks && nextTasks.length > 0 ? nextTasks : undefined,
            })
        const entry = {
            machineId,
            hostPid,
            hostStartMarker: marker,
            since: existing?.since ?? Date.now(),
            ...(nextUnresolved ? { unresolvedTurn: true as const } : {}),
            ...(nextTranscriptOpen ? { transcriptOpenWork: true as const } : {}),
            ...(hasCallIds ? { openToolCallIds: [...callIds] } : {}),
            ...(nextTasks && nextTasks.length > 0 ? { backgroundTasks: nextTasks } : {}),
            ...(stickyDescendants ? { descendantsRegistered: true as const } : {}),
        }
        const nextHasWork = generationEntryHasWork(entry)
        const existingHasWork = generationEntryHasWork(existing)
        // Skip metadata write when the owner latch is unchanged (heartbeat churn).
        if (nextHasWork && existingHasWork
            && existing?.unresolvedTurn === entry.unresolvedTurn
            && existing?.transcriptOpenWork === entry.transcriptOpenWork
            && existing?.descendantsRegistered === entry.descendantsRegistered
            && JSON.stringify(existing?.openToolCallIds ?? []) === JSON.stringify(entry.openToolCallIds ?? [])
            && JSON.stringify(existing?.backgroundTasks ?? []) === JSON.stringify(entry.backgroundTasks ?? [])) {
            return
        }
        if (!nextHasWork && !existingHasWork && !(ownerKey in map)) return
        if (!nextHasWork) {
            delete map[ownerKey]
        } else {
            map[ownerKey] = entry
        }
        // Hub-owned fields: `undefined` carries prior forward; `null` clears.
        const metadata = {
            ...session.metadata,
            liveWorkByGeneration: Object.keys(map).length > 0 ? map : null,
            unresolvedTurn: null,
            backgroundWork: null,
        }
        const metaResult = this.store.sessions.updateSessionMetadata(
            sessionId,
            metadata,
            session.metadataVersion,
            session.namespace,
            { touchUpdatedAt: false },
        )
        if (metaResult.result === 'success') {
            session.metadata = metaResult.value as typeof session.metadata
            session.metadataVersion = metaResult.version
        }
    }

    /**
     * When the *current row* worker generation changes, bound later transcript
     * scans by message seq so prior-owner tool calls cannot credit the
     * replacement. Late reports from a prior owner must not move the cutoff (#2658).
     */
    noteRowGenerationOwner(
        sessionId: string,
        ownerKey: string,
        runnerOwned?: boolean,
    ): void {
        if (ownerKey.length === 0) return
        const session = this.sessions.get(sessionId)
        const currentKey = this.currentRowOwnerKey(session)
        const previous = this.rowGenerationOwnerBySessionId.get(sessionId)
        // Only the row's current identity may advance the boundary / become
        // the tracked generation. Prior-owner heartbeats are ignored here.
        if (currentKey && ownerKey !== currentKey) return
        // Terminal bootstrap may omit hostStartMarker — without a registered
        // currentKey, a late prior-worker report must not advance the cutoff
        // past the terminal's open tool call (#2658).
        if (!currentKey) {
            const metaMachine = typeof session?.metadata?.machineId === 'string'
                ? session.metadata.machineId
                : undefined
            const metaPid = typeof session?.metadata?.hostPid === 'number'
                ? session.metadata.hostPid
                : undefined
            const parts = ownerKey.split(':')
            const reportMachine = parts[0]
            const reportPid = Number(parts[1])
            if (!metaMachine || !metaPid
                || reportMachine !== metaMachine
                || !Number.isFinite(reportPid)
                || reportPid !== metaPid) {
                return
            }
            // Same machine+pid but no registered marker on the row: track the
            // reporter for bookkeeping only — never move the transcript cutoff.
            this.rowGenerationOwnerBySessionId.set(sessionId, ownerKey)
            if (runnerOwned !== undefined) {
                this.rowGenerationRunnerOwnedByOwnerKey.set(ownerKey, runnerOwned)
            } else if (!this.rowGenerationRunnerOwnedByOwnerKey.has(ownerKey)) {
                this.rowGenerationRunnerOwnedByOwnerKey.set(ownerKey, isRunnerOwnedSession(session))
            }
            return
        }
        if (previous && previous !== ownerKey) {
            // Cutoff would hide prior-gen tool calls from derivedToolWork.
            // Latch them onto the previous owner with THAT owner's provenance
            // — not the replacement row's runner/terminal status (#2658).
            // Respect the departing generation's existing boundary so an older
            // unsettled call is not re-latched onto the middle owner (#2658).
            const priorBoundary = this.transcriptGenerationBoundarySeqBySessionId.get(sessionId)
            // Scope to the departing owner so a late third-party stamped call
            // is not latched onto the middle generation (#2658).
            if (this.store.messages.getLiveToolWork(sessionId, priorBoundary, previous)) {
                const parts = previous.split(':')
                if (parts.length >= 3) {
                    const hostPid = Number(parts[1])
                    const hostStartMarker = parts.slice(2).join(':')
                    if (parts[0] && Number.isFinite(hostPid) && hostPid > 0 && hostStartMarker) {
                        const priorRunnerOwned = this.rowGenerationRunnerOwnedByOwnerKey.get(previous)
                        this.upsertReportedGenerationLiveWork(
                            sessionId,
                            { transcriptOpenWork: true },
                            {
                                machineId: parts[0],
                                hostPid,
                                processStartMarker: hostStartMarker,
                                runnerOwned: priorRunnerOwned === true,
                            },
                        )
                    }
                }
            }
            const afterSeq = this.store.messages.getMaxSeq(sessionId)
            this.transcriptGenerationBoundarySeqBySessionId.set(sessionId, afterSeq)
            this.persistTranscriptGenerationBoundary(sessionId, ownerKey, afterSeq)
        }
        this.rowGenerationOwnerBySessionId.set(sessionId, ownerKey)
        if (runnerOwned !== undefined) {
            this.rowGenerationRunnerOwnedByOwnerKey.set(ownerKey, runnerOwned)
        } else if (!this.rowGenerationRunnerOwnedByOwnerKey.has(ownerKey)) {
            this.rowGenerationRunnerOwnedByOwnerKey.set(ownerKey, isRunnerOwnedSession(session))
        }
    }

    private persistTranscriptGenerationBoundary(
        sessionId: string,
        ownerKey: string,
        afterSeq: number,
    ): void {
        const session = this.sessions.get(sessionId)
        if (!session?.metadata) return
        const metadata = {
            ...session.metadata,
            transcriptGenerationBoundary: { ownerKey, afterSeq },
        }
        const metaResult = this.store.sessions.updateSessionMetadata(
            sessionId,
            metadata,
            session.metadataVersion,
            session.namespace,
            { touchUpdatedAt: false },
        )
        if (metaResult.result === 'success') {
            session.metadata = metaResult.value as typeof session.metadata
            session.metadataVersion = metaResult.version
        }
    }

    /** Restore in-memory transcript cutoff after hub restart / cache load. */
    private restoreTranscriptGenerationBoundary(sessionId: string): void {
        const session = this.sessions.get(sessionId)
        const boundary = session?.metadata?.transcriptGenerationBoundary as
            | { ownerKey?: string; afterSeq?: number }
            | null
            | undefined
        if (!boundary || typeof boundary.ownerKey !== 'string' || boundary.ownerKey.length === 0) return
        if (typeof boundary.afterSeq !== 'number' || !Number.isFinite(boundary.afterSeq)) return
        this.transcriptGenerationBoundarySeqBySessionId.set(sessionId, boundary.afterSeq)
        this.rowGenerationOwnerBySessionId.set(sessionId, boundary.ownerKey)
    }

    private currentRowOwnerKey(session: Session | undefined): string | undefined {
        if (!session?.metadata) return undefined
        const machineId = typeof session.metadata.machineId === 'string' && session.metadata.machineId.length > 0
            ? session.metadata.machineId
            : undefined
        const hostPid = typeof session.metadata.hostPid === 'number' && session.metadata.hostPid > 0
            ? session.metadata.hostPid
            : undefined
        const marker = typeof session.metadata.hostStartMarker === 'string'
            && session.metadata.hostStartMarker.length > 0
            ? session.metadata.hostStartMarker
            : undefined
        if (!machineId || !hostPid || !marker) return undefined
        return liveWorkOwnerKey({ machineId, hostPid, hostStartMarker: marker })
    }

    /** Messages strictly after this seq may credit the current generation. */
    getTranscriptGenerationBoundarySeq(sessionId: string): number | undefined {
        return this.transcriptGenerationBoundarySeqBySessionId.get(sessionId)
    }

    /**
     * Record the transcript-derived "open tool work" flag (work-scoped
     * liveness). Mirrors setBackgroundTasks: a transient in-memory Session
     * flag plus a session-updated broadcast, and a no-op when nothing
     * changed so the sweep's every-tick calls stay quiet.
     *
     * Set by the SyncEngine's derived-work sweep for connected sessions
     * whose `thinking` is false and no background task is declared, yet
     * whose tail holds a tool call that never settled — the autonomous
     * round case. Cleared on session end / expiry alongside the other
     * transient work state. Attribution follows the current row generation;
     * the sweep must pass a generation boundary so prior-owner calls do not
     * credit a replacement (#2658).
     */
    noteDerivedWork(sessionId: string, open: boolean): void {
        const session = this.sessions.get(sessionId)
        if (!session) return
        const machineId = typeof session.metadata?.machineId === 'string'
            && session.metadata.machineId.length > 0
            ? session.metadata.machineId
            : undefined
        const hostPid = typeof session.metadata?.hostPid === 'number' && session.metadata.hostPid > 0
            ? session.metadata.hostPid
            : undefined
        const marker = typeof session.metadata?.hostStartMarker === 'string'
            && session.metadata.hostStartMarker.length > 0
            ? session.metadata.hostStartMarker
            : undefined
        if (open) {
            if (machineId && hostPid && marker) {
                const ownerKey = liveWorkOwnerKey({ machineId, hostPid, hostStartMarker: marker })
                this.noteRowGenerationOwner(sessionId, ownerKey)
                this.derivedWorkOwnerBySessionId.set(sessionId, ownerKey)
                // Durable before heartbeat expiry can wipe the transient flag (#2658).
                this.upsertReportedGenerationLiveWork(
                    sessionId,
                    { transcriptOpenWork: true },
                    {
                        machineId,
                        hostPid,
                        processStartMarker: marker,
                        runnerOwned: isRunnerOwnedSession(session),
                    },
                )
            } else {
                this.derivedWorkOwnerBySessionId.delete(sessionId)
            }
        } else {
            this.derivedWorkOwnerBySessionId.delete(sessionId)
            // Transient display flag only. Durable transcriptOpenWork clears on
            // verified owner exit or an owner-scoped settlement scan — not when
            // thinking/background flips the sweep off mid-call (#2658).
        }
        if ((session.derivedToolWork ?? false) === open) return
        session.derivedToolWork = open
        this.publisher.emit({
            type: 'session-updated',
            sessionId,
            data: { derivedToolWork: open } satisfies SessionPatch
        })
    }

    /**
     * Latch or clear transcriptOpenWork for the worker that reported the tool
     * traffic — not the current row identity (#2658 / #2673).
     *
     * Prefer call-id sets: add open ids, retire settled/cancelled ids. A bare
     * `open=false` clears the whole latch (legacy / turn-settled).
     */
    noteReportedTranscriptToolWork(
        sessionId: string,
        open: boolean,
        reported: {
            machineId?: string
            hostPid?: number
            processStartMarker?: string
            runnerOwned?: boolean
        },
        callIds?: { add?: string[]; retire?: string[] },
    ): void {
        const machineId = typeof reported.machineId === 'string' && reported.machineId.length > 0
            ? reported.machineId
            : undefined
        const hostPid = typeof reported.hostPid === 'number' && reported.hostPid > 0
            ? reported.hostPid
            : undefined
        const marker = typeof reported.processStartMarker === 'string'
            && reported.processStartMarker.length > 0
            ? reported.processStartMarker
            : undefined
        if (!machineId || !hostPid || !marker) return
        const ownerKey = liveWorkOwnerKey({ machineId, hostPid, hostStartMarker: marker })
        const hasIdPatch = (callIds?.add?.length ?? 0) > 0 || (callIds?.retire?.length ?? 0) > 0
        if (hasIdPatch) {
            this.upsertReportedGenerationLiveWork(
                sessionId,
                {
                    addToolCallIds: callIds?.add,
                    retireToolCallIds: callIds?.retire,
                    // Only force-clear the boolean when retiring and nothing
                    // remains; upsert derives transcriptOpenWork from ids.
                    ...(open ? {} : { transcriptOpenWork: false }),
                },
                {
                    machineId,
                    hostPid,
                    processStartMarker: marker,
                    runnerOwned: reported.runnerOwned === true,
                },
            )
            return
        }
        if (open) {
            this.upsertReportedGenerationLiveWork(
                sessionId,
                { transcriptOpenWork: true },
                {
                    machineId,
                    hostPid,
                    processStartMarker: marker,
                    runnerOwned: reported.runnerOwned === true,
                },
            )
            return
        }
        this.clearTranscriptOpenWorkForOwner(sessionId, ownerKey)
    }

    /**
     * Drop one owner's transcriptOpenWork once an owner-scoped scan confirms
     * settlement. Idle thinking must not call this (#2658). Never clears a
     * different owner's latched bit.
     */
    clearTranscriptOpenWorkForOwner(sessionId: string, ownerKey: string): void {
        if (ownerKey.length === 0) return
        const session = this.sessions.get(sessionId)
        if (!session?.metadata) return
        const map = { ...projectLegacyLiveWork(session.metadata) }
        const entry = map[ownerKey]
        if (!entry?.transcriptOpenWork && !(entry?.openToolCallIds?.length)) return
        const rest: LiveWorkGenerationEntry = { ...entry }
        delete rest.transcriptOpenWork
        delete rest.openToolCallIds
        if (generationEntryHasWork(rest)) map[ownerKey] = rest
        else delete map[ownerKey]
        const metadata = {
            ...session.metadata,
            liveWorkByGeneration: Object.keys(map).length > 0 ? map : null,
            unresolvedTurn: null,
            backgroundWork: null,
        }
        const metaResult = this.store.sessions.updateSessionMetadata(
            sessionId,
            metadata,
            session.metadataVersion,
            session.namespace,
            { touchUpdatedAt: false },
        )
        if (metaResult.result === 'success') {
            session.metadata = metaResult.value as typeof session.metadata
            session.metadataVersion = metaResult.version
        }
    }

    clearDerivedWorkForOwner(sessionId: string, ownerKey: string): void {
        const session = this.sessions.get(sessionId)
        if (!session) return
        if (this.derivedWorkOwnerBySessionId.get(sessionId) !== ownerKey) return
        this.derivedWorkOwnerBySessionId.delete(sessionId)
        if (session.derivedToolWork !== true) return
        session.derivedToolWork = false
        this.publisher.emit({
            type: 'session-updated',
            sessionId,
            data: { derivedToolWork: false } satisfies SessionPatch
        })
    }

    /**
     * Drop the transient derivedToolWork bit only when its recorded owner is
     * in `verifiedOwners`. Unattributed / other-owner bits stay — a live
     * terminal's open call must not be cleared because a prior runner exited.
     */
    clearDerivedWorkForVerifiedOwners(sessionId: string, verifiedOwners: ReadonlySet<string>): void {
        if (verifiedOwners.size === 0) return
        const session = this.sessions.get(sessionId)
        if (!session || session.derivedToolWork !== true) return
        const owner = this.derivedWorkOwnerBySessionId.get(sessionId)
        if (owner === undefined || !verifiedOwners.has(owner)) return
        this.derivedWorkOwnerBySessionId.delete(sessionId)
        session.derivedToolWork = false
        this.publisher.emit({
            type: 'session-updated',
            sessionId,
            data: { derivedToolWork: false } satisfies SessionPatch
        })
    }

    /**
     * Terminal sessions: retire pending asks after the CLI socket is gone so
     * they cannot permanently 409 Archive. Runner-owned asks stay on the
     * probe path (#2658).
     */
    clearTerminalPendingRequests(sessionId: string): void {
        const session = this.sessions.get(sessionId)
        if (!session?.agentState) return
        if (isRunnerOwnedSession(session)) return
        const requests = session.agentState.requests
        if (!requests || Object.keys(requests).length === 0) return
        const nextRequests: NonNullable<typeof requests> = {}
        let removed = false
        for (const [id, request] of Object.entries(requests)) {
            if (request.runnerOwned === true) {
                nextRequests[id] = request
                continue
            }
            removed = true
        }
        if (!removed) return
        const next = { ...session.agentState, requests: nextRequests }
        const result = this.store.sessions.updateSessionAgentState(
            sessionId,
            next,
            session.agentStateVersion,
            session.namespace,
        )
        if (result.result === 'success') {
            session.agentState = result.value as typeof session.agentState
            session.agentStateVersion = result.version
            this.publisher.emit({
                type: 'session-updated',
                sessionId,
                data: {
                    agentState: { version: result.version, value: session.agentState },
                },
            })
        }
    }

    refreshLastUserMessageAt(sessionId: string): void {
        const stored = this.store.sessions.getSession(sessionId)
        if (stored?.lastUserMessageAt === undefined) return
        const session = this.sessions.get(sessionId)
        if (!session) {
            this.refreshSession(sessionId)
            return
        }
        if (stored.lastUserMessageAt <= (session.lastUserMessageAt ?? -Infinity)) return
        session.lastUserMessageAt = stored.lastUserMessageAt
        this.publisher.emit({
            type: 'session-updated',
            sessionId,
            namespace: session.namespace,
            data: { lastUserMessageAt: session.lastUserMessageAt } satisfies SessionPatch
        })
    }

    syncReadState(sessionId: string): void {
        const stored = this.store.sessions.getSession(sessionId)
        const session = this.sessions.get(sessionId)
        if (!stored || !session) return
        if (session.contentRevision === stored.contentRevision
            && session.readState?.version === stored.readState?.version) return
        session.contentRevision = stored.contentRevision
        session.readState = stored.readState
        this.publisher.emit({ type: 'session-updated', sessionId, namespace: session.namespace,
            data: { contentRevision: session.contentRevision, readState: session.readState } })
    }

    recordSessionActivity(sessionId: string, updatedAt: number): void {
        if (!Number.isFinite(updatedAt)) {
            return
        }

        const stored = this.store.sessions.getSession(sessionId)
        if (!stored) {
            return
        }

        const nextUpdatedAt = Math.max(stored.updatedAt, updatedAt)
        this.recordAgentProgress(sessionId, nextUpdatedAt)
        const touched = this.store.sessions.touchSessionUpdatedAt(sessionId, nextUpdatedAt, stored.namespace)
        const session = this.sessions.get(sessionId)

        if (!session) {
            if (touched) {
                this.refreshSession(sessionId)
            }
            return
        }

        if (nextUpdatedAt <= session.updatedAt && !touched) {
            return
        }

        session.updatedAt = Math.max(session.updatedAt, nextUpdatedAt)
        this.publisher.emit({
            type: 'session-updated',
            sessionId,
            namespace: session.namespace,
            data: { updatedAt: session.updatedAt } satisfies SessionPatch
        })
    }

    /**
     * tiann/hapi#1820: record real agent progress (a message in either
     * direction, a queued prompt, a background task starting). This is the
     * clock `reconcileKeepaliveIdle` reads — `session-alive` must never reach
     * it, otherwise a heartbeating-but-dead session looks healthy forever.
     *
     * Pure bookkeeping on purpose: the lifecycle write is left to the tick so
     * this is safe to call from anywhere holding a cached Session reference
     * (`refreshSession` replaces the cached object).
     */
    recordAgentProgress(sessionId: string, at: number = Date.now()): void {
        if (!Number.isFinite(at)) return
        const previous = this.agentProgressAtBySessionId.get(sessionId) ?? 0
        if (at > previous) {
            this.agentProgressAtBySessionId.set(sessionId, at)
        }
    }

    /**
     * A cold cache (hub restart) has observed no progress of its own, so seed
     * it once from disk.
     *
     * `updatedAt` alone is not enough: assistant messages deliberately do not
     * move it, so a session that was streaming output a minute before the
     * restart would read as hours idle and get marked on the very next tick.
     * The newest stored message is the durable record of that output.
     *
     * `updatedAt` stays a floor on top of the seed, because todos / teamState
     * / agentState writes bump it without routing through
     * `recordAgentProgress`.
     */
    private getAgentProgressAt(session: Session): number {
        let observed = this.agentProgressAtBySessionId.get(session.id)
        if (observed === undefined) {
            observed = this.store.messages.getNewestMessagePosition(session.id)?.at ?? 0
            this.agentProgressAtBySessionId.set(session.id, observed)
        }
        return Math.max(observed, session.updatedAt)
    }

    /**
     * tiann/hapi#1820: reconcile `lifecycleState` for sessions that only the
     * keepalive is keeping alive. Runs on the existing inactivity tick.
     *
     * `active` is deliberately left alone: the CLI socket really is up, and
     * flipping `active` would make `resumeSession` spawn a second agent
     * against a live process (and would unlock dedup-merge / delete on it).
     * What changes is the honest agent-health signal, which operators, the
     * session list and downstream tooling can act on.
     *
     * Returns the session ids newly marked `idle`.
     */
    reconcileKeepaliveIdle(now: number = Date.now(), timeoutMs: number = this.sessionIdleTimeoutMs): string[] {
        if (timeoutMs <= 0) return []

        const marked: string[] = []
        // Snapshot: a lifecycle write refreshes the cached Session in place.
        for (const session of Array.from(this.sessions.values())) {
            const progressAt = this.getAgentProgressAt(session)
            if (shouldClearKeepaliveIdle(session, progressAt, now, timeoutMs)) {
                this.writeLifecycleState(session.id, SESSION_LIFECYCLE_RUNNING)
                continue
            }
            if (!shouldMarkKeepaliveIdle(session, progressAt, now, timeoutMs)) {
                continue
            }
            if (this.writeLifecycleState(session.id, SESSION_LIFECYCLE_IDLE)) {
                marked.push(session.id)
            }
        }
        return marked
    }

    /**
     * Swap `metadata.lifecycleState` between `running` and `idle`, retrying on
     * version-mismatch like the other hub-side metadata writers. Best effort:
     * a session whose CLI is concurrently rewriting metadata just gets
     * reconciled on a later tick.
     */
    private writeLifecycleState(sessionId: string, next: typeof SESSION_LIFECYCLE_RUNNING | typeof SESSION_LIFECYCLE_IDLE): boolean {
        for (let attempt = 0; attempt < METADATA_RETRY_ATTEMPTS; attempt += 1) {
            const session = this.sessions.get(sessionId)
            const current = session?.metadata
            if (!session || !current) return false
            if (current.lifecycleState === next) return false
            // Only the running <-> idle pair is ours; never step on `archived`
            // or any CLI-authored state.
            const expected = next === SESSION_LIFECYCLE_IDLE ? SESSION_LIFECYCLE_RUNNING : SESSION_LIFECYCLE_IDLE
            if (current.lifecycleState !== expected) return false

            const result = this.store.sessions.updateSessionMetadata(
                sessionId,
                { ...current, lifecycleState: next, lifecycleStateSince: Date.now() },
                session.metadataVersion,
                session.namespace,
                { touchUpdatedAt: false }
            )
            if (result.result === 'error') return false
            // refreshSession re-reads the row and broadcasts the full session,
            // so clients pick up the new lifecycleState without a second emit.
            this.refreshSession(sessionId)
            if (result.result === 'success') return true
        }
        return false
    }

    /**
     * tiann/hapi#893 (scratchlist v2): emit a `session-updated` SSE patch
     * carrying `scratchlistUpdatedAt` so other clients viewing the same
     * session refetch the entries query. Called by `SyncEngine` after
     * any successful scratchlist mutation. The timestamp is the trigger,
     * not the payload - clients use it as a change-detection token and
     * pull entries via the dedicated REST query.
     *
     * Per operator decision (see brief): piggyback on `session-updated`
     * rather than introduce a new event type, because scratchlist
     * mutations are exceedingly rare relative to keep-alive patches.
     *
     * Resolves the namespace from the in-memory session map (or the DB
     * row as a fallback) so the SSE manager can scope the broadcast
     * correctly even if the cache is cold.
     */
    emitScratchlistChanged(sessionId: string, updatedAt: number = Date.now()): void {
        const cached = this.sessions.get(sessionId)
        const namespace = cached?.namespace
            ?? this.store.sessions.getSession(sessionId)?.namespace
        if (!namespace) return
        this.publisher.emit({
            type: 'session-updated',
            sessionId,
            namespace,
            data: { scratchlistUpdatedAt: updatedAt } satisfies SessionPatch
        })
    }

    /**
     * tiann/hapi#1404 — emit primary attached job (or null) so session-list
     * caches update inline without a dedicated refetch.
     */
    /** Monotonic watermark per session — shared by REST list snapshots and SSE
     *  emits so equal-ms terminal patches are not rejected after a refetch. */
    private attachedJobEmitVersion = new Map<string, number>()

    allocateAttachedJobVersion(sessionId: string): number {
        const prev = this.attachedJobEmitVersion.get(sessionId) ?? 0
        const version = Math.max(Date.now(), prev + 1)
        this.attachedJobEmitVersion.set(sessionId, version)
        return version
    }

    emitAttachedJobChanged(
        sessionId: string,
        attachedJob: import('@hapi/protocol').AttachedJob | null
    ): void {
        const cached = this.sessions.get(sessionId)
        const namespace = cached?.namespace
            ?? this.store.sessions.getSession(sessionId)?.namespace
        if (!namespace) return
        const version = this.allocateAttachedJobVersion(sessionId)
        this.publisher.emit({
            type: 'session-updated',
            sessionId,
            namespace,
            data: {
                attachedJob: { version, value: attachedJob }
            } satisfies SessionPatch
        })
    }

    handleSessionEnd(payload: { sid: string; time: number }): void {
        const t = clampAliveTime(payload.time) ?? Date.now()

        const session = this.sessions.get(payload.sid) ?? this.refreshSession(payload.sid)
        if (!session) return
        this.forgetInterruptedTurn(session.id)

        if (!session.active && !session.thinking) {
            return
        }

        const wasThinking = session.thinking
        session.active = false
        // The end time comes from the CLI host's clock, keepalives from the
        // hub's; persist, cache and publish the later of the two, so a reloaded
        // cache keeps the stop time clients ordered by.
        session.activeAt = Math.max(session.activeAt, t)
        this.store.sessions.setSessionActive(session.id, false, session.activeAt, session.namespace)
        session.thinking = false
        session.thinkingAt = t
        session.activeTurnStartedAt = null
        this.recordTurn(session, wasThinking, t, 'agent', 'session_end')
        session.backgroundTaskCount = 0
        session.backgroundTasks = []
        session.derivedToolWork = false
        this.backgroundTasksByOwnerBySessionId.delete(session.id)
        this.unattributedBackgroundTasksBySessionId.delete(session.id)
        this.unattributedBackgroundReportedAtBySessionId.delete(session.id)
        this.backgroundOwnerBySessionId.delete(session.id)
        this.thinkingOwnerBySessionId.delete(session.id)
        this.unattributedThinkingBySessionId.delete(session.id)
        this.unattributedThinkingAtBySessionId.delete(session.id)
        for (const key of [...this.thinkingByOwnerBySessionId.keys()]) {
            if (key.startsWith(session.id + '\0')) this.thinkingByOwnerBySessionId.delete(key)
        }
        for (const key of [...this.thinkingReportedAtByOwner.keys()]) {
            if (key.startsWith(session.id + '\0')) this.thinkingReportedAtByOwner.delete(key)
        }
        for (const key of [...this.backgroundReportedAtByOwner.keys()]) {
            if (key.startsWith(session.id + '\0')) this.backgroundReportedAtByOwner.delete(key)
        }
        this.derivedWorkOwnerBySessionId.delete(session.id)
        this.pendingThinkingUntilBySessionId.delete(session.id)

        this.publisher.emit({
            type: 'session-updated',
            sessionId: session.id,
            data: {
                active: false,
                activeAt: session.activeAt,
                thinking: false,
                activeTurnStartedAt: null,
                backgroundTaskCount: 0,
                backgroundTasks: [],
                derivedToolWork: false
            } satisfies SessionPatch
        })
    }

    expireInactive(now: number = Date.now()): string[] {
        const sessionTimeoutMs = 30_000
        // Thinking sessions get a longer offline grace: turns routinely outlive brief
        // transport blackouts on the runner host (outbound messages are buffered and
        // flushed on reconnect), so expiring them on the plain keepalive timeout flips
        // sessions offline mid-turn only for them to come back the moment the socket
        // reconnects. Bounded so a genuinely dead process still expires.
        const thinkingSessionTimeoutMs = 300_000
        const expired: string[] = []

        for (const session of this.sessions.values()) {
            if (!session.active) continue
            const timeoutMs = session.thinking ? thinkingSessionTimeoutMs : sessionTimeoutMs
            if (now - session.activeAt <= timeoutMs) continue
            const wasThinking = session.thinking
            session.active = false
            // Persist the last keepalive, the value the cache and the inactive
            // patch carry, not the sweep time: a reloaded cache must keep the
            // same stop time, or stopped rows reorder after a hub restart.
            this.store.sessions.setSessionActive(session.id, false, session.activeAt, session.namespace)
            session.thinking = false
            session.activeTurnStartedAt = null
            // The keepalive died, not the tasks: reset the transient work
            // state like handleSessionEnd does, or a session that expired
            // mid-background-work keeps its stale backgroundTaskCount (and
            // derived flag) forever — the row would render "waiting" for
            // hours after the process was gone.
            session.backgroundTaskCount = 0
            session.backgroundTasks = []
            session.derivedToolWork = false
            // Drop transient per-owner maps; durable evidence stays in metadata.
            this.backgroundTasksByOwnerBySessionId.delete(session.id)
            this.unattributedBackgroundTasksBySessionId.delete(session.id)
            this.unattributedBackgroundReportedAtBySessionId.delete(session.id)
            this.backgroundOwnerBySessionId.delete(session.id)
            this.thinkingOwnerBySessionId.delete(session.id)
            this.unattributedThinkingBySessionId.delete(session.id)
            this.unattributedThinkingAtBySessionId.delete(session.id)
            for (const key of [...this.thinkingByOwnerBySessionId.keys()]) {
                if (key.startsWith(session.id + '\0')) this.thinkingByOwnerBySessionId.delete(key)
            }
            for (const key of [...this.thinkingReportedAtByOwner.keys()]) {
                if (key.startsWith(session.id + '\0')) this.thinkingReportedAtByOwner.delete(key)
            }
            for (const key of [...this.backgroundReportedAtByOwner.keys()]) {
                if (key.startsWith(session.id + '\0')) this.backgroundReportedAtByOwner.delete(key)
            }
            this.derivedWorkOwnerBySessionId.delete(session.id)
            // The last keepalive is the last time the agent was known to be working.
            this.recordTurn(session, wasThinking, session.activeAt, 'agent', 'expired')
            this.pendingThinkingUntilBySessionId.delete(session.id)
            expired.push(session.id)
            this.publisher.emit({
                type: 'session-updated',
                sessionId: session.id,
                data: {
                    active: false,
                    thinking: false,
                    activeTurnStartedAt: null,
                    // The last keepalive: when the session stopped, for clients
                    // that only saw an older activeAt.
                    activeAt: session.activeAt,
                    backgroundTaskCount: 0,
                    backgroundTasks: [],
                    derivedToolWork: false
                } satisfies SessionPatch
            })
        }

        return expired
    }

    applySessionConfig(
        sessionId: string,
        config: {
            permissionMode?: PermissionMode
            model?: { provider: string; modelId: string } | string | null
            modelReasoningEffort?: string | null
            effort?: string | null
            serviceTier?: string | null
            collaborationMode?: CodexCollaborationMode
            copilotAgentMode?: CopilotAgentMode
        }
    ): void {
        const session = this.sessions.get(sessionId) ?? this.refreshSession(sessionId)
        if (!session) {
            return
        }

        const appliedAt = Date.now()
        if (config.permissionMode !== undefined) {
            session.permissionMode = config.permissionMode
            this.persistPreferredPermissionMode(session, config.permissionMode)
            this.markRuntimeConfigUpdated(sessionId, 'permissionMode', appliedAt)
        }
        if (config.model !== undefined) {
            const modelValue = config.model
            // Normalize object form { provider, modelId } to plain string for DB storage
            const piModelObject = modelValue !== null && typeof modelValue === 'object'
                ? modelValue
                : null
            const normalizedModel: string | null = piModelObject ? piModelObject.modelId : modelValue as string | null
            if (normalizedModel !== session.model) {
                const updated = this.store.sessions.setSessionModel(sessionId, normalizedModel, session.namespace, {
                    touchUpdatedAt: false
                })
                if (!updated) {
                    throw new Error('Failed to update session model')
                }
            }
            session.model = normalizedModel
            // Pi requires provider + modelId to uniquely identify a model.
            // Persist the provider-qualified form in metadata so web can
            // resolve the exact model even when two providers share a modelId.
            if (session.metadata?.flavor === 'pi') {
                this.persistPiSelectedModel(session, piModelObject)
            }
            this.markRuntimeConfigUpdated(sessionId, 'model', appliedAt)
        }
        if (config.modelReasoningEffort !== undefined) {
            if (config.modelReasoningEffort !== session.modelReasoningEffort) {
                const updated = this.store.sessions.setSessionModelReasoningEffort(sessionId, config.modelReasoningEffort, session.namespace, {
                    touchUpdatedAt: false
                })
                if (!updated) {
                    throw new Error('Failed to update session model reasoning effort')
                }
            }
            session.modelReasoningEffort = config.modelReasoningEffort
            this.markRuntimeConfigUpdated(sessionId, 'modelReasoningEffort', appliedAt)
        }
        if (config.effort !== undefined) {
            if (config.effort !== session.effort) {
                const updated = this.store.sessions.setSessionEffort(sessionId, config.effort, session.namespace, {
                    touchUpdatedAt: false
                })
                if (!updated) {
                    throw new Error('Failed to update session effort')
                }
            }
            session.effort = config.effort
            this.markRuntimeConfigUpdated(sessionId, 'effort', appliedAt)
        }
        if (config.serviceTier !== undefined) {
            if (config.serviceTier !== session.serviceTier) {
                const updated = this.store.sessions.setSessionServiceTier(sessionId, config.serviceTier, session.namespace, {
                    touchUpdatedAt: false
                })
                if (!updated) {
                    throw new Error('Failed to update session service tier')
                }
            }
            session.serviceTier = config.serviceTier
            this.markRuntimeConfigUpdated(sessionId, 'serviceTier', appliedAt)
        }
        if (config.collaborationMode !== undefined) {
            session.collaborationMode = config.collaborationMode
            this.markRuntimeConfigUpdated(sessionId, 'collaborationMode', appliedAt)
        }
        if (config.copilotAgentMode !== undefined) {
            session.copilotAgentMode = config.copilotAgentMode
            this.persistPreferredCopilotAgentMode(session, config.copilotAgentMode)
            this.markRuntimeConfigUpdated(sessionId, 'copilotAgentMode', appliedAt)
        }

        this.publisher.emit({ type: 'session-updated', sessionId, data: session })
    }

    private markRuntimeConfigUpdated(
        sessionId: string,
        key: RuntimeConfigKey,
        at: number
    ): void {
        const existing = this.runtimeConfigUpdatedAtBySessionId.get(sessionId) ?? {}
        existing[key] = at
        this.runtimeConfigUpdatedAtBySessionId.set(sessionId, existing)
    }

    private isStaleRuntimeKeepAlive(
        sessionId: string,
        key: RuntimeConfigKey,
        payloadTime: number
    ): boolean {
        const updatedAt = this.runtimeConfigUpdatedAtBySessionId.get(sessionId)?.[key]
        return updatedAt !== undefined && payloadTime < updatedAt
    }

    /**
     * tiann/hapi#916: hub-side write of the archive-metadata fields normally
     * authored by the CLI's `archiveAndClose`. Called by `syncEngine.archiveSession`
     * when the kill-RPC fails because the CLI is unreachable (e.g. the
     * hub-restart cascade already killed it). Without this, the route would
     * either 500 (pre-fix) or silently return ok=true while leaving
     * `lifecycleState=running` on disk — both confuse the operator.
     *
     * Idempotent: if `lifecycleState` is already `archived` we return without
     * touching the row to avoid resetting `lifecycleStateSince`. Best-effort:
     * if every retry hits `version-mismatch` (genuine contention) the original
     * `archiveSession` flow still marks the session inactive in cache via
     * `handleSessionEnd`, just without flipping the persisted lifecycle.
     */
    markSessionArchivedFromHub(sessionId: string, reason: string): void {
        for (let attempt = 0; attempt < METADATA_RETRY_ATTEMPTS; attempt += 1) {
            const session = this.sessions.get(sessionId) ?? this.refreshSession(sessionId)
            if (!session) return
            const current = session.metadata
            if (!current) return
            if (current.lifecycleState === 'archived') {
                return
            }

            const next: Record<string, unknown> = {
                ...current,
                lifecycleState: 'archived',
                lifecycleStateSince: Date.now(),
                archivedBy: 'hub',
                archiveReason: reason
            }

            const result = this.store.sessions.updateSessionMetadata(
                sessionId,
                next,
                session.metadataVersion,
                session.namespace,
                { touchUpdatedAt: false }
            )

            if (result.result === 'error') {
                // tiann/hapi#916 review feedback: persistence failure must
                // surface so the route returns 5xx. Silently returning here
                // would let `/archive` claim success while the row stays
                // unarchived in the DB.
                throw new Error('Failed to archive session metadata from hub')
            }

            if (result.result === 'success') {
                this.refreshSession(sessionId)
                return
            }

            this.refreshSession(sessionId)
        }

        // tiann/hapi#916 review feedback: exhausted retries means we never
        // got a successful write. Match the renameSession / mergeSessions
        // contract and surface this as an error so non-RPC failures stay
        // 5xx per the issue's acceptance criteria.
        throw new Error('Session was modified concurrently while archiving from hub')
    }

    async renameSession(sessionId: string, name: string | undefined, titleLocked?: boolean): Promise<void> {
        // tiann/hapi#919: retry-with-refresh on version-mismatch instead of
        // throwing on the first contention. Mirrors the good pattern in
        // mergeSessions (~L780) and in syncEngine's metadata helpers. Without
        // this, a stale cache snapshot produces forever-409 on PATCH /sessions/:id
        // until some unrelated event triggers a refresh.
        for (let attempt = 0; attempt < METADATA_RETRY_ATTEMPTS; attempt += 1) {
            const session = this.sessions.get(sessionId) ?? this.refreshSession(sessionId)
            if (!session) {
                throw new Error('Session not found')
            }

            const currentMetadata = session.metadata ?? { path: '', host: '' }
            const newMetadata = name === undefined ? { ...currentMetadata } : { ...currentMetadata, name }

            const result = this.store.sessions.updateSessionMetadata(
                sessionId,
                newMetadata,
                session.metadataVersion,
                session.namespace,
                { touchUpdatedAt: false, allowTitleUpdate: true, titleLocked }
            )

            if (result.result === 'error') {
                throw new Error('Failed to update session metadata')
            }

            if (result.result === 'success') {
                this.refreshSession(sessionId)
                return
            }

            this.refreshSession(sessionId)
        }

        throw new Error('Session was modified concurrently. Please try again.')
    }

    /** Hub-owned per-session toggle; written as an explicit boolean so `false` survives carry-forward. */
    async setSessionTranslateInput(sessionId: string, enabled: boolean): Promise<void> {
        for (let attempt = 0; attempt < METADATA_RETRY_ATTEMPTS; attempt += 1) {
            const session = this.sessions.get(sessionId) ?? this.refreshSession(sessionId)
            if (!session) {
                throw new Error('Session not found')
            }

            // Same as mutateSessionExternalRefs: write over the stored blob, never
            // the `{ path, host }` fallback a schema-invalid cache entry would give.
            const stored = this.store.sessions.getSessionByNamespace(sessionId, session.namespace)
            const storedMetadata = stored?.metadata
            if (!stored || typeof storedMetadata !== 'object' || storedMetadata === null || Array.isArray(storedMetadata)) {
                throw new Error('Cannot update translation setting while session metadata is invalid')
            }
            const currentMetadata = storedMetadata as Record<string, unknown>
            if (currentMetadata.translateInput === enabled) return

            const result = this.store.sessions.updateSessionMetadata(
                sessionId,
                { ...currentMetadata, translateInput: enabled },
                stored.metadataVersion,
                session.namespace,
                { touchUpdatedAt: false, preservePreallocation: true }
            )

            if (result.result === 'error') {
                throw new Error('Failed to update session metadata')
            }
            if (result.result === 'success') {
                this.refreshSession(sessionId)
                return
            }
            this.refreshSession(sessionId)
        }

        throw new Error('Session was modified concurrently. Please try again.')
    }

    async setSessionExternalRefs(sessionId: string, externalRefs: ExternalRef[]): Promise<void> {
        await this.mutateSessionExternalRefs(sessionId, () => externalRefs)
    }

    /**
     * Apply a pure transform to the latest externalRefs inside the metadata-version
     * retry loop so concurrent health/classifier updates are not clobbered by a
     * stale client-side snapshot.
     */
    async mutateSessionExternalRefs(
        sessionId: string,
        mutate: (current: ExternalRef[]) => ExternalRef[]
    ): Promise<ExternalRef[]> {
        // tiann/hapi#1162: same metadata-version retry contract as renameSession.
        for (let attempt = 0; attempt < METADATA_RETRY_ATTEMPTS; attempt += 1) {
            const session = this.sessions.get(sessionId) ?? this.refreshSession(sessionId)
            if (!session) {
                throw new Error('Session not found')
            }

            // Prefer the on-disk blob over the cache. refreshSession nulls
            // metadata when MetadataSchema fails; spreading `{ path: '', host: '' }`
            // would then wipe name/summary/worktree/etc. on link/unlink.
            const stored = this.store.sessions.getSessionByNamespace(sessionId, session.namespace)
            const storedMetadata = stored?.metadata
            if (
                !stored
                || typeof storedMetadata !== 'object'
                || storedMetadata === null
                || Array.isArray(storedMetadata)
            ) {
                throw new Error('Cannot update external refs while session metadata is invalid')
            }
            const currentMetadata = storedMetadata as Record<string, unknown>
            const currentRefs = Array.isArray(currentMetadata.externalRefs)
                ? currentMetadata.externalRefs as ExternalRef[]
                : []
            const parsedRefs = ExternalRefsSchema.safeParse(mutate(currentRefs))
            if (!parsedRefs.success) {
                throw new InvalidExternalRefsError(
                    parsedRefs.error.issues[0]?.message ?? 'Invalid external refs'
                )
            }
            const externalRefs = parsedRefs.data
            const newMetadata = { ...currentMetadata, externalRefs }

            const result = this.store.sessions.updateSessionMetadata(
                sessionId,
                newMetadata,
                stored.metadataVersion,
                session.namespace,
                // Hub-authored PR attach must not release the machine-spawn stub
                // tag; adoptPreallocatedSession still needs it after the write.
                { touchUpdatedAt: false, preservePreallocation: true }
            )

            if (result.result === 'error') {
                throw new Error('Failed to update session metadata')
            }

            if (result.result === 'success') {
                this.refreshSession(sessionId)
                return externalRefs
            }

            this.refreshSession(sessionId)
        }

        throw new Error('Session was modified concurrently. Please try again.')
    }

    async updateSessionSummary(sessionId: string, text: string, titleLocked?: boolean): Promise<void> {
        // Keep the generated/native title separate from metadata.name. A
        // manually chosen name must continue to win in the Web title helper,
        // while the summary remains available as the agent-authored fallback.
        for (let attempt = 0; attempt < METADATA_RETRY_ATTEMPTS; attempt += 1) {
            const session = this.sessions.get(sessionId) ?? this.refreshSession(sessionId)
            if (!session) {
                throw new Error('Session not found')
            }

            const currentMetadata = session.metadata ?? { path: '', host: '' }
            const newMetadata = {
                ...currentMetadata,
                summary: {
                    text,
                    updatedAt: Date.now()
                }
            }

            const result = this.store.sessions.updateSessionMetadata(
                sessionId,
                newMetadata,
                session.metadataVersion,
                session.namespace,
                { touchUpdatedAt: false, allowTitleUpdate: true, titleLocked }
            )

            if (result.result === 'error') {
                throw new Error('Failed to update session metadata')
            }

            if (result.result === 'success') {
                this.refreshSession(sessionId)
                return
            }

            this.refreshSession(sessionId)
        }

        throw new Error('Session was modified concurrently. Please try again.')
    }

    /** Preserve the observed turn identity across a Hub restart. */
    updateAutomaticTitleTurn(sessionId: string, turn: { first: boolean; completed: boolean }): boolean {
        for (let attempt = 0; attempt < METADATA_RETRY_ATTEMPTS; attempt += 1) {
            const session = this.sessions.get(sessionId) ?? this.refreshSession(sessionId)
            if (!session) return false
            const result = this.store.sessions.updateSessionMetadata(
                sessionId,
                { ...(session.metadata ?? { path: '', host: '' }), titleSuggestionTurn: turn },
                session.metadataVersion,
                session.namespace,
                { touchUpdatedAt: false }
            )
            if (result.result === 'error') return false
            if (result.result === 'success') {
                this.refreshSession(sessionId)
                return true
            }
            this.refreshSession(sessionId)
        }
        return false
    }

    /**
     * Atomically reserve the one automatic first-turn title attempt.
     * The Hub-owned marker survives sparse CLI updates and provider failure.
     */
    claimAutomaticTitleAttempt(sessionId: string, attemptedAt: number = Date.now()): boolean {
        for (let attempt = 0; attempt < METADATA_RETRY_ATTEMPTS; attempt += 1) {
            const session = this.sessions.get(sessionId) ?? this.refreshSession(sessionId)
            if (!session) return false

            const metadata = session.metadata
            if (metadata?.name?.trim() || metadata?.summary?.text?.trim() || metadata?.titleSuggestionAutoAttemptedAt !== undefined) {
                return false
            }

            const result = this.store.sessions.updateSessionMetadata(
                sessionId,
                { ...(metadata ?? { path: '', host: '' }), titleSuggestionAutoAttemptedAt: attemptedAt },
                session.metadataVersion,
                session.namespace,
                { touchUpdatedAt: false }
            )

            if (result.result === 'error') return false
            if (result.result === 'success') {
                this.refreshSession(sessionId)
                return true
            }

            this.refreshSession(sessionId)
        }

        return false
    }

    /**
     * Persist an automatic title only while the session is still untitled.
     * A manual/native title that arrives while the provider is in flight wins.
     */
    async updateAutomaticSessionSummary(sessionId: string, text: string): Promise<boolean> {
        for (let attempt = 0; attempt < METADATA_RETRY_ATTEMPTS; attempt += 1) {
            const session = this.sessions.get(sessionId) ?? this.refreshSession(sessionId)
            if (!session) return false

            const metadata = session.metadata
            if (metadata?.name?.trim() || metadata?.summary?.text?.trim()) {
                return false
            }

            const nextMetadata = { ...(metadata ?? { path: '', host: '' }) }
            if (typeof nextMetadata.name === 'string' && !nextMetadata.name.trim()) {
                delete nextMetadata.name
            }

            const result = this.store.sessions.updateSessionMetadata(
                sessionId,
                { ...nextMetadata, summary: { text, updatedAt: Date.now() } },
                session.metadataVersion,
                session.namespace,
                { touchUpdatedAt: false }
            )

            if (result.result === 'error') return false
            if (result.result === 'success') {
                this.refreshSession(sessionId)
                return true
            }

            this.refreshSession(sessionId)
        }

        return false
    }

    /**
     * Persist the first prompt as a display-only title while the session is
     * untitled. It lives outside `summary`, so later title sources still apply.
     */
    updatePromptTitle(sessionId: string, text: string): boolean {
        for (let attempt = 0; attempt < METADATA_RETRY_ATTEMPTS; attempt += 1) {
            const session = this.sessions.get(sessionId) ?? this.refreshSession(sessionId)
            if (!session?.metadata) return false

            const metadata = session.metadata
            if (metadata.name?.trim() || metadata.summary?.text?.trim() || metadata.promptTitle) {
                return false
            }

            const result = this.store.sessions.updateSessionMetadata(
                sessionId,
                { ...metadata, promptTitle: text },
                session.metadataVersion,
                session.namespace,
                { touchUpdatedAt: false }
            )

            if (result.result === 'error') return false
            if (result.result === 'success') {
                const parsed = MetadataSchema.safeParse(result.value)
                if (!parsed.success) {
                    this.refreshSession(sessionId)
                    return true
                }
                // A metadata-only patch: this runs while a prompt is being
                // accepted, so a full snapshot would race the thinking patch.
                session.metadata = parsed.data
                session.metadataVersion = result.version
                this.publisher.emit({
                    type: 'session-updated',
                    sessionId,
                    namespace: session.namespace,
                    data: { metadata: { version: result.version, value: parsed.data } } satisfies SessionPatch
                })
                return true
            }

            this.refreshSession(sessionId)
        }

        return false
    }

    async markModelErrorBridged(sessionId: string, eventId: string): Promise<void> {
        const session = this.sessions.get(sessionId) ?? this.refreshSession(sessionId)
        if (!session) {
            throw new Error('Session not found')
        }

        const currentMetadata = session.metadata ?? { path: '', host: '' }
        const currentError = currentMetadata.lastModelError
        if (!currentError || currentError.eventId !== eventId) {
            return
        }
        if (currentError.bridgedForEventId === eventId) {
            return
        }

        const newMetadata = {
            ...currentMetadata,
            lastModelError: {
                ...currentError,
                bridgedForEventId: eventId
            }
        }

        const result = this.store.sessions.updateSessionMetadata(
            sessionId,
            newMetadata,
            session.metadataVersion,
            session.namespace,
            { touchUpdatedAt: false }
        )

        if (result.result === 'error') {
            throw new Error('Failed to update session metadata')
        }

        if (result.result === 'version-mismatch') {
            throw new Error('Session was modified concurrently. Please try again.')
        }

        this.refreshSession(sessionId)
    }

    async acknowledgeModelError(sessionId: string, eventId: string): Promise<void> {
        // Bind dismiss to the error the client actually showed. If a newer
        // lastModelError replaced it between render and click, refuse so we
        // don't silently ack the unseen error (banner/dot would vanish).
        // Identity is eventId (not wall-clock atTs). Retry version-mismatch
        // (CLI metadata race) like markModelErrorNotified.
        for (let attempt = 0; attempt < METADATA_RETRY_ATTEMPTS; attempt += 1) {
            const session = this.sessions.get(sessionId) ?? this.refreshSession(sessionId)
            if (!session) {
                throw new Error('Session not found')
            }

            const currentMetadata = session.metadata ?? { path: '', host: '' }
            const currentError = currentMetadata.lastModelError
            if (!currentError) {
                return
            }
            if (currentError.eventId !== eventId) {
                throw new Error('Model error changed; refresh before acknowledging.')
            }
            if (typeof currentError.acknowledgedAt === 'number') {
                return
            }

            const result = this.store.sessions.updateSessionMetadata(
                sessionId,
                {
                    ...currentMetadata,
                    lastModelError: {
                        ...currentError,
                        acknowledgedAt: Date.now()
                    }
                },
                session.metadataVersion,
                session.namespace,
                { touchUpdatedAt: false }
            )

            if (result.result === 'success') {
                this.refreshSession(sessionId)
                return
            }
            if (result.result === 'error') {
                throw new Error('Failed to update session metadata')
            }

            this.refreshSession(sessionId)
        }

        throw new Error('Session was modified concurrently. Please try again.')
    }

    /**
     * Persist delivery watermark on lastModelError so hub restarts do not
     * re-page the same unacknowledged eventId (in-memory Map alone is lost).
     * No-ops when the error changed under us — a different eventId owns the page.
     * Retries on version-mismatch (same pattern as renameSession / #919).
     */
    async markModelErrorNotified(sessionId: string, eventId: string): Promise<void> {
        for (let attempt = 0; attempt < METADATA_RETRY_ATTEMPTS; attempt += 1) {
            const session = this.sessions.get(sessionId) ?? this.refreshSession(sessionId)
            if (!session) {
                return
            }

            const currentMetadata = session.metadata ?? { path: '', host: '' }
            const currentError = currentMetadata.lastModelError
            if (!currentError || currentError.eventId !== eventId) {
                return
            }
            if (typeof currentError.notifiedAt === 'number') {
                return
            }

            const result = this.store.sessions.updateSessionMetadata(
                sessionId,
                {
                    ...currentMetadata,
                    lastModelError: {
                        ...currentError,
                        notifiedAt: Date.now()
                    }
                },
                session.metadataVersion,
                session.namespace,
                { touchUpdatedAt: false }
            )

            if (result.result === 'success') {
                this.refreshSession(sessionId)
                return
            }
            if (result.result === 'error') {
                throw new Error('Failed to persist model-error notification')
            }

            this.refreshSession(sessionId)
        }

        throw new Error('Model-error notification metadata stayed contended')
    }

    /**
     * Clear archive-related metadata on an archived session so it can be resumed.
     * - Removes `lifecycleState`, `archivedBy`, `archiveReason`, and stamps
     *   `lifecycleStateSince` so subsequent CLI lifecycle writes still win on time.
     * - For Cursor sessions that pre-date #799 (no `cursorSessionProtocol` set, but a
     *   `cursorSessionId` exists) defaults the protocol to `stream-json` so routing
     *   reaches the legacy launcher instead of the new ACP path.
     *
     * Returns the protocol that was applied (or already present) for cursor sessions,
     * or `undefined` for other flavors. Throws on version mismatch / store error.
     * No-op when metadata is null (callers should pre-check).
     */
    async clearSessionArchiveMetadata(sessionId: string): Promise<{ cursorSessionProtocol?: 'acp' | 'stream-json' }> {
        // tiann/hapi#919: retry-with-refresh on version-mismatch. The reopen
        // flow runs this on every archived-session resume — a stale snapshot
        // here used to forever-409 the only reopen affordance.
        for (let attempt = 0; attempt < METADATA_RETRY_ATTEMPTS; attempt += 1) {
            const session = this.sessions.get(sessionId) ?? this.refreshSession(sessionId)
            if (!session) {
                throw new Error('Session not found')
            }

            const currentMetadata = session.metadata
            if (!currentMetadata) {
                throw new Error('Session metadata missing')
            }

            const next: Record<string, unknown> = { ...currentMetadata }
            delete next.lifecycleState
            delete next.archivedBy
            delete next.archiveReason
            next.lifecycleStateSince = Date.now()

            let cursorSessionProtocol: 'acp' | 'stream-json' | undefined
            if (currentMetadata.flavor === 'cursor') {
                const existing = currentMetadata.cursorSessionProtocol
                if (existing === 'acp' || existing === 'stream-json') {
                    cursorSessionProtocol = existing
                } else if (currentMetadata.cursorSessionId) {
                    // Pre-#799 default: presence of cursorSessionId without protocol means stream-json.
                    cursorSessionProtocol = 'stream-json'
                    next.cursorSessionProtocol = 'stream-json'
                }
            }

            const result = this.store.sessions.updateSessionMetadata(
                sessionId,
                next,
                session.metadataVersion,
                session.namespace,
                // #1911 M1: store rejects un-archive unless hub reopen opts in.
                { touchUpdatedAt: false, allowUnarchive: true }
            )

            if (result.result === 'error') {
                throw new Error('Failed to update session metadata')
            }

            if (result.result === 'success') {
                this.refreshSession(sessionId)
                return cursorSessionProtocol ? { cursorSessionProtocol } : {}
            }

            this.refreshSession(sessionId)
        }

        throw new Error('Session was modified concurrently. Please try again.')
    }

    /**
     * Restore archive-related metadata fields that were captured before a reopen attempt.
     * Used when `resumeSession` fails after `clearSessionArchiveMetadata` already ran so the
     * session does not drift into a "not archived, not active" zombie state.
     *
     * Restores the four archive fields **exactly**: if a field was present in the snapshot
     * it is written, if it was absent it is deleted (covering the case where
     * `clearSessionArchiveMetadata` stamped a fresh `lifecycleStateSince` on a row that did
     * not have one originally). Other concurrent edits (e.g. a rename in flight) are
     * preserved. Returns silently if the session is gone or its metadata is unset; throws
     * on version mismatch so the caller can decide whether to retry.
     */
    async restoreSessionArchiveMetadata(
        sessionId: string,
        snapshot: {
            lifecycleState?: string
            archivedBy?: string
            archiveReason?: string
            lifecycleStateSince?: number
        }
    ): Promise<void> {
        // tiann/hapi#919: retry-with-refresh on version-mismatch. This is the
        // /reopen rollback path — if it fails the session is left in a
        // half-cleared archive state, so making it robust to a stale snapshot
        // matters more here than for the other two.
        for (let attempt = 0; attempt < METADATA_RETRY_ATTEMPTS; attempt += 1) {
            const session = this.sessions.get(sessionId) ?? this.refreshSession(sessionId)
            if (!session) return
            const current = session.metadata
            if (!current) return

            const next: Record<string, unknown> = { ...current }
            if (snapshot.lifecycleState !== undefined) {
                next.lifecycleState = snapshot.lifecycleState
            } else {
                delete next.lifecycleState
            }
            if (snapshot.archivedBy !== undefined) {
                next.archivedBy = snapshot.archivedBy
            } else {
                delete next.archivedBy
            }
            if (snapshot.archiveReason !== undefined) {
                next.archiveReason = snapshot.archiveReason
            } else {
                delete next.archiveReason
            }
            if (snapshot.lifecycleStateSince !== undefined) {
                next.lifecycleStateSince = snapshot.lifecycleStateSince
            } else {
                delete next.lifecycleStateSince
            }

            const result = this.store.sessions.updateSessionMetadata(
                sessionId,
                next,
                session.metadataVersion,
                session.namespace,
                { touchUpdatedAt: false }
            )

            if (result.result === 'error') {
                throw new Error('Failed to restore archive metadata')
            }

            if (result.result === 'success') {
                this.refreshSession(sessionId)
                return
            }

            this.refreshSession(sessionId)
        }

        throw new Error('Session was modified concurrently during reopen rollback')
    }

    async deleteSession(sessionId: string): Promise<void> {
        const session = this.sessions.get(sessionId)
        if (!session) {
            throw new Error('Session not found')
        }

        if (session.active) {
            throw new Error('Cannot delete active session')
        }

        if (this.store.sessionJobs.getPrimaryRunning(sessionId)) {
            throw new Error(
                'Cannot delete a session while an attached job is running. Complete or clear it first.'
            )
        }

        const scratchlistAttachments = this.store.scratchlist
            .list(sessionId)
            .flatMap((entry) => entry.attachments)

        const deleted = this.store.sessions.deleteSession(sessionId, session.namespace)
        if (!deleted) {
            throw new Error('Failed to delete session')
        }
        // Explicit delete ends the conversation; ids merged into it must not
        // resolve to a different row later.
        this.store.sessionRedirects.deleteTargeting(sessionId, session.namespace)

        this.sessions.delete(sessionId)
        this.lastBroadcastAtBySessionId.delete(sessionId)
        this.todoBackfillAttemptedSessionIds.delete(sessionId)
        this.pendingThinkingUntilBySessionId.delete(sessionId)
        this.agentProgressAtBySessionId.delete(sessionId)
        this.attachedJobEmitVersion.delete(sessionId)

        void import('../scratchlistAttachments/storage').then(async ({
            deleteScratchlistAttachmentFiles,
            deleteScratchlistSessionAttachmentDir,
            getHapiHomeDir,
        }) => {
            const hapiHome = getHapiHomeDir()
            await deleteScratchlistAttachmentFiles(hapiHome, scratchlistAttachments)
            await deleteScratchlistSessionAttachmentDir(hapiHome, session.namespace, sessionId)
        })

        this.publisher.emit({ type: 'session-removed', sessionId, namespace: session.namespace })
    }

    /**
     * Move outliving jobs + install owner/key redirects without deleting either
     * session. Used by Codex duplicate consolidation before a hard delete.
     */
    transferAttachedJobs(fromSessionId: string, toSessionId: string, namespace: string): void {
        if (fromSessionId === toSessionId) return
        // If the target previously transferred *to* the source (A→B then B→A),
        // clear the target's stale outgoing pointer before installing the
        // source→target redirect. Otherwise resolve(target) keeps hopping to
        // the emptied/deleted donor.
        const targetWasRedirectedToSource =
            this.resolveAttachedJobSessionId(toSessionId, namespace) === fromSessionId
        const movedJobs = this.persistAttachedJobRedirects(
            fromSessionId,
            toSessionId,
            namespace,
            targetWasRedirectedToSource
        )
        this.refreshSession(fromSessionId)
        this.refreshSession(toSessionId)
        if (movedJobs.moved > 0 || movedJobs.collided > 0) {
            this.emitAttachedJobChanged(
                toSessionId,
                this.store.sessionJobs.getPrimaryRunning(toSessionId)
            )
            this.emitAttachedJobChanged(
                fromSessionId,
                this.store.sessionJobs.getPrimaryRunning(fromSessionId)
            )
        }
    }

    async mergeSessions(oldSessionId: string, newSessionId: string, namespace: string): Promise<void> {
        await this.mergeSessionData(oldSessionId, newSessionId, namespace, { deleteOldSession: true })
    }

    async mergeSessionHistory(
        oldSessionId: string,
        newSessionId: string,
        namespace: string,
        options: { mergeAgentState?: boolean } = {}
    ): Promise<void> {
        await this.mergeSessionData(oldSessionId, newSessionId, namespace, {
            deleteOldSession: false,
            mergeAgentState: options.mergeAgentState ?? true
        })
    }

    private async mergeSessionData(
        oldSessionId: string,
        newSessionId: string,
        namespace: string,
        options: { deleteOldSession: boolean; mergeAgentState?: boolean }
    ): Promise<void> {
        if (oldSessionId === newSessionId) {
            return
        }

        const oldStored = this.store.sessions.getSessionByNamespace(oldSessionId, namespace)
        const newStored = this.store.sessions.getSessionByNamespace(newSessionId, namespace)
        if (!oldStored || !newStored) {
            throw new Error('Session not found for merge')
        }

        const oldParsedMetadata = MetadataSchema.safeParse(oldStored.metadata)
        const newParsedMetadata = MetadataSchema.safeParse(newStored.metadata)
        const sourceDshIdentity = oldParsedMetadata.success ? resolveConfirmedDshIdentity(oldParsedMetadata.data) : null
        const targetDshIdentity = newParsedMetadata.success ? resolveConfirmedDshIdentity(newParsedMetadata.data) : null
        const dshMergeGuard = sourceDshIdentity && targetDshIdentity
            && sourceDshIdentity.machineId === targetDshIdentity.machineId
            && sourceDshIdentity.sessionId === targetDshIdentity.sessionId
            ? {
                identity: sourceDshIdentity,
                sourceWasActive: this.sessions.get(oldSessionId)?.active ?? false
            }
            : null

        // A resume/dedup may replace the row. Transfer title ownership before
        // moving data, preserving fresh source/destination metadata on retries.
        let metadataTransferred = false
        for (let attempt = 0; attempt < METADATA_RETRY_ATTEMPTS; attempt += 1) {
            const source = this.store.sessions.getSessionByNamespace(oldSessionId, namespace)
            const latest = this.store.sessions.getSessionByNamespace(newSessionId, namespace)
            if (!source || !latest) break
            const result = this.store.sessions.updateSessionMetadata(
                newSessionId,
                this.mergeSessionMetadata(source.metadata, latest.metadata),
                latest.metadataVersion,
                namespace,
                { touchUpdatedAt: false, inheritTitleLockFrom: options.deleteOldSession ? oldSessionId : undefined }
            )
            if (result.result === 'success') { metadataTransferred = true; break }
            if (result.result === 'error') break
        }
        if (!metadataTransferred) throw new Error('Failed to preserve session metadata during merge')
        if (options.deleteOldSession) this.transferGroupMembership(oldSessionId, newSessionId, namespace)

        const movedMessages = this.store.messages.mergeSessionMessages(oldSessionId, newSessionId)
        this.syncReadState(newSessionId)
        if (!options.deleteOldSession) this.syncReadState(oldSessionId)
        // mergeSessions deletes the source. mergeSessionHistory keeps it alive
        // with the original socket, so its notify chain must stay on that id.
        if (options.deleteOldSession) {
            this.store.workGraph.reassignNotifySession(namespace, oldSessionId, newSessionId)
        }
        if (movedMessages.moved > 0) {
            this.store.usage.transferSession(oldSessionId, newSessionId)
            if (!options.deleteOldSession) {
                this.publisher.emit({ type: 'messages-invalidated', sessionId: oldSessionId, namespace })
            }
            this.publisher.emit({ type: 'messages-invalidated', sessionId: newSessionId, namespace })
        }

        // tiann/hapi#920: transfer scratchlist rows BEFORE the
        // deleteSession() call below fires `ON DELETE CASCADE` on
        // `session_scratchlist.session_id`. Without this step every
        // dedup (#448 agent-id collision) and every resume-of-inactive
        // path (`syncEngine.resumeSession` -> here) silently destroys
        // the operator's per-session notes, contradicting the v2.0
        // promise that scratchlist survives reloads.
        const movedScratchlist = this.store.scratchlist.transfer(oldSessionId, newSessionId)
        // Snapshot before transfer: if newSessionId previously redirected its
        // jobs to oldSessionId (A→B history, then B→A reclaim), clear that
        // stale outgoing pointer so the reclaimed owner resolves to itself.
        const targetWasRedirectedToSource =
            this.resolveAttachedJobSessionId(newSessionId, namespace) === oldSessionId
        const movedJobs = this.persistAttachedJobRedirects(
            oldSessionId,
            newSessionId,
            namespace,
            targetWasRedirectedToSource
        )
        // Redirect metadata is in SQLite now, but resolveAttachedJobSessionId
        // still reads the in-memory SessionCache. Refresh before any await
        // (scratchlist attachment I/O) so a concurrent heartbeat/terminal
        // PATCH via the pre-merge $HAPI_SESSION_ID follows the pointer instead
        // of 404ing on the emptied source row.
        this.refreshSession(oldSessionId)
        this.refreshSession(newSessionId)
        // Source transfer pointer + acceptor list landed in the same SQLite
        // commit as the row move. Merge can still spend time on scratchlist
        // attachment I/O; retained $HAPI_SESSION_ID follows the pointer.
        if (movedJobs.moved > 0 || movedJobs.collided > 0) {
            this.emitAttachedJobChanged(
                newSessionId,
                this.store.sessionJobs.getPrimaryRunning(newSessionId)
            )
            if (!options.deleteOldSession) {
                this.emitAttachedJobChanged(
                    oldSessionId,
                    this.store.sessionJobs.getPrimaryRunning(oldSessionId)
                )
            }
        }
        if (movedScratchlist.moved > 0) {
            // Attachment hub paths embed the old session id. Re-key files +
            // metadata so quota/resolve stay correct on the consolidated id.
            const {
                getHapiHomeDir,
                moveScratchlistAttachmentFilesForSession,
                deleteScratchlistSessionAttachmentDir,
            } = await import('../scratchlistAttachments/storage')
            const hapiHome = getHapiHomeDir()
            for (const entry of this.store.scratchlist.list(newSessionId)) {
                if (entry.attachments.length === 0) continue
                const attachments = await moveScratchlistAttachmentFilesForSession(
                    hapiHome,
                    namespace,
                    oldSessionId,
                    newSessionId,
                    entry.attachments,
                )
                if (attachments.some((att, i) => att.path !== entry.attachments[i]?.path)) {
                    this.store.scratchlist.update(newSessionId, entry.entryId, { attachments })
                }
            }
            // Collided SQL losers + orphan uploads still under the old dir.
            await deleteScratchlistSessionAttachmentDir(hapiHome, namespace, oldSessionId)
            // Rows landed on the consolidated session - invalidate so
            // any client on the new id refetches.
            this.emitScratchlistChanged(newSessionId)
        } else if (movedScratchlist.collided > 0) {
            // Every old entry lost the PK race — drop leftover hub blobs.
            const { getHapiHomeDir, deleteScratchlistSessionAttachmentDir } = await import(
                '../scratchlistAttachments/storage'
            )
            await deleteScratchlistSessionAttachmentDir(getHapiHomeDir(), namespace, oldSessionId)
        }
        if (!options.deleteOldSession && (movedScratchlist.moved > 0 || movedScratchlist.collided > 0)) {
            // HAPI Bot PR #896: when every old entry collides (moved=0,
            // collided>0) the transfer still deletes rows from the
            // still-alive old session. Emit even when moved=0 so web
            // clients viewing the old id drop stale cache entries that
            // would 404 on edit/delete.
            this.emitScratchlistChanged(oldSessionId)
        }

        if (dshMergeGuard) {
            // Attachment I/O yielded after the caller's identity check. A
            // reopen on either retained socket replaces its confirmation in
            // place; moving more state or deleting the source would then
            // destroy a different conversation.
            const liveSource = this.sessions.get(oldSessionId)
            const liveTarget = this.sessions.get(newSessionId)
            if (!liveSource?.metadata || !liveTarget?.metadata) return
            if (!matchesConfirmedDshIdentity(liveSource.metadata, dshMergeGuard.identity)) return
            if (!matchesConfirmedDshIdentity(liveTarget.metadata, dshMergeGuard.identity)) return
            if (liveSource.active !== dshMergeGuard.sourceWasActive) return
        }

        // Merge from the *latest* target metadata (not the pre-transfer snapshot).
        // recordJobKeyRedirects already wrote onto the target; rebuilding from
        // stale newStored.metadata would drop jobKeyRedirects whenever the
        // source contributes name/summary/path/etc. Recomputing per attempt also
        // picks up a newer lastModelError that landed on newSessionId between the
        // initial read and this write (version-mismatch retry).
        for (let attempt = 0; attempt < 2; attempt += 1) {
            const latest = this.store.sessions.getSessionByNamespace(newSessionId, namespace)
            // Re-read the source each attempt so work reported during async
            // scratchlist I/O is not dropped when we later delete the row.
            const latestOld = this.store.sessions.getSessionByNamespace(oldSessionId, namespace)
            if (!latest) break
            const mergedMetadata = this.mergeSessionMetadata(
                latestOld?.metadata ?? oldStored.metadata,
                latest.metadata,
            )
            if (mergedMetadata === null || mergedMetadata === latest.metadata) break
            const result = this.store.sessions.updateSessionMetadata(
                newSessionId,
                mergedMetadata,
                latest.metadataVersion,
                namespace,
                { touchUpdatedAt: false }
            )
            if (result.result === 'success') {
                break
            }
            if (result.result === 'error') {
                break
            }
        }

        // Acceptor list AFTER metadata merge (writing before clobbers when
        // mergeSessionMetadata rebuilds from the stale pre-merge snapshot).
        // Source transfer pointer was installed immediately after job transfer.
        this.recordJobsAcceptedFromSession(newSessionId, oldSessionId, namespace)
        if (newStored.model === null && oldStored.model !== null) {
            const updated = this.store.sessions.setSessionModel(newSessionId, oldStored.model, namespace, {
                touchUpdatedAt: false
            })
            if (!updated) {
                throw new Error('Failed to preserve session model during merge')
            }
        }

        if (newStored.modelReasoningEffort === null && oldStored.modelReasoningEffort !== null) {
            const updated = this.store.sessions.setSessionModelReasoningEffort(newSessionId, oldStored.modelReasoningEffort, namespace, {
                touchUpdatedAt: false
            })
            if (!updated) {
                throw new Error('Failed to preserve session model reasoning effort during merge')
            }
        }

        if (newStored.effort === null && oldStored.effort !== null) {
            const updated = this.store.sessions.setSessionEffort(newSessionId, oldStored.effort, namespace, {
                touchUpdatedAt: false
            })
            if (!updated) {
                throw new Error('Failed to preserve session effort during merge')
            }
        }

        if (newStored.serviceTier === null && oldStored.serviceTier !== null) {
            const updated = this.store.sessions.setSessionServiceTier(newSessionId, oldStored.serviceTier, namespace, {
                touchUpdatedAt: false
            })
            if (!updated) {
                throw new Error('Failed to preserve session service tier during merge')
            }
        }

        const latestSource = this.store.sessions.getSessionByNamespace(oldSessionId, namespace)
        const latestSourceMode = latestSource?.globalPinned
            ? 'global' as const
            : latestSource?.pinned
                ? 'project' as const
                : 'none' as const
        if (latestSourceMode !== 'none') {
            const latest = this.store.sessions.getSessionByNamespace(newSessionId, namespace)
            if (!latest) {
                throw new Error('Session not found for merge')
            }
            const latestMode = latest.globalPinned ? 'global' : latest.pinned ? 'project' : 'none'
            // Prefer the stronger pin: global > project > none. Never downgrade a
            // concurrently (or already) global-pinned target to project-only.
            const desiredMode =
                latestSourceMode === 'global' || latestMode === 'global'
                    ? 'global' as const
                    : latestSourceMode === 'project' || latestMode === 'project'
                        ? 'project' as const
                        : 'none' as const
            if (desiredMode !== latestMode) {
                const updated = this.store.sessions.setSessionPinMode(newSessionId, desiredMode, namespace)
                const now = this.store.sessions.getSessionByNamespace(newSessionId, namespace)
                const nowMode = now?.globalPinned ? 'global' : now?.pinned ? 'project' : 'none'
                if (!updated && nowMode !== desiredMode) {
                    throw new Error('Failed to preserve session pin during merge')
                }
            }
        }

        if (oldStored.todos !== null && oldStored.todosUpdatedAt !== null) {
            this.store.sessions.setSessionTodos(
                newSessionId,
                oldStored.todos,
                oldStored.todosUpdatedAt,
                namespace
            )
        }

        // Merge agentState: union requests/completedRequests from both sessions so pending
        // approvals on inactive duplicates are not lost. Active duplicates keep their
        // own agentState because permission approve/deny RPCs are routed by session id.
        // Read the latest target state right before writing to avoid overwriting live updates.
        if ((options.mergeAgentState ?? true) && oldStored.agentState !== null) {
            for (let attempt = 0; attempt < 2; attempt += 1) {
                const latest = this.store.sessions.getSessionByNamespace(newSessionId, namespace)
                if (!latest) break
                const mergedAgentState = this.mergeAgentState(oldStored.agentState, latest.agentState)
                if (mergedAgentState === null || mergedAgentState === latest.agentState) break
                const result = this.store.sessions.updateSessionAgentState(
                    newSessionId,
                    mergedAgentState,
                    latest.agentStateVersion,
                    namespace
                )
                if (result.result !== 'version-mismatch') break
                // version-mismatch: retry with fresh snapshot
            }
        }

        if (oldStored.teamState !== null && oldStored.teamStateUpdatedAt !== null) {
            this.store.sessions.setSessionTeamState(
                newSessionId,
                oldStored.teamState,
                oldStored.teamStateUpdatedAt,
                namespace
            )
        }

        if (options.deleteOldSession) {
            // Final live-work transfer from fresh snapshots immediately before
            // delete. Source owners are replaced by the fresh source map so an
            // idle report during scratchlist I/O cannot leave a stale first-merge
            // copy blocking Archive; destination-only owners are preserved (#2658).
            const freshOld = this.store.sessions.getSessionByNamespace(oldSessionId, namespace)
            const freshNew = this.store.sessions.getSessionByNamespace(newSessionId, namespace)
            if (freshOld && freshNew) {
                const initialSourceMap = projectLegacyLiveWork(oldStored.metadata as Session['metadata'])
                const sourceMap = projectLegacyLiveWork(freshOld.metadata as Session['metadata'])
                const destMap = projectLegacyLiveWork(freshNew.metadata as Session['metadata'])
                const sourceKeys = new Set([
                    ...Object.keys(initialSourceMap),
                    ...Object.keys(sourceMap),
                ])
                const transferred = transferSourceLiveWorkOntoDest(
                    destMap,
                    sourceMap,
                    sourceKeys,
                    initialSourceMap,
                )
                const prevJson = JSON.stringify(
                    (freshNew.metadata as { liveWorkByGeneration?: unknown } | null)?.liveWorkByGeneration ?? null,
                )
                const nextValue = Object.keys(transferred).length > 0 ? transferred : null
                const nextJson = JSON.stringify(nextValue)
                if (prevJson !== nextJson) {
                    const transferMeta = {
                        ...(freshNew.metadata && typeof freshNew.metadata === 'object'
                            ? freshNew.metadata as Record<string, unknown>
                            : {}),
                        liveWorkByGeneration: nextValue,
                    }
                    const transfer = this.store.sessions.updateSessionMetadata(
                        newSessionId,
                        transferMeta,
                        freshNew.metadataVersion,
                        namespace,
                        { touchUpdatedAt: false },
                    )
                    if (transfer.result !== 'success') {
                        throw new Error('Failed to transfer live-work during merge')
                    }
                }
            }

            // Deleting the row cascades to its turns; they're the new row's history now.
            this.store.turns.transferSession(oldSessionId, newSessionId)
            // Write the redirect before the row disappears so a concurrent
            // lookup of the old id never observes "neither row nor redirect".
            this.store.sessionRedirects.record(oldSessionId, newSessionId, namespace)
            const deleted = this.store.sessions.deleteSession(oldSessionId, namespace)
            if (!deleted) {
                throw new Error('Failed to delete old session during merge')
            }

            const existed = this.sessions.delete(oldSessionId)
            if (existed) {
                this.publisher.emit({ type: 'session-removed', sessionId: oldSessionId, namespace })
            }
            this.lastBroadcastAtBySessionId.delete(oldSessionId)
            this.todoBackfillAttemptedSessionIds.delete(oldSessionId)
            // The merged history is the new row's progress too — carry the
            // clock over so a resume-rotated id does not start out stale.
            const oldProgressAt = this.agentProgressAtBySessionId.get(oldSessionId)
            if (oldProgressAt !== undefined) {
                this.recordAgentProgress(newSessionId, oldProgressAt)
            }
            this.agentProgressAtBySessionId.delete(oldSessionId)
            this.attachedJobEmitVersion.delete(oldSessionId)
            // So do the receipts waiting on it, or on a session that messaged it.
            this.store.sessionReceipts.transfer(oldSessionId, newSessionId)
            this.hooks.onSessionMergedAway?.(oldSessionId, newSessionId)
        } else {
            this.refreshSession(oldSessionId)
        }

        const refreshed = this.refreshSession(newSessionId)
        if (refreshed) {
            this.publisher.emit({ type: 'session-updated', sessionId: newSessionId, data: refreshed })
        }
    }

    /**
     * Move job rows and write owner/key redirects in one SQLite commit.
     * A crash or failed metadata write after `sessionJobs.transfer()` used to
     * leave the supervisor on the old `$HAPI_SESSION_ID` hitting an emptied
     * source (404 / frozen meter). In-memory refresh happens after commit.
     */
    private persistAttachedJobRedirects(
        fromSessionId: string,
        toSessionId: string,
        namespace: string,
        targetWasRedirectedToSource: boolean
    ): TransferSessionJobsResult {
        return this.store.runInTransaction(() => {
            const moved = this.store.sessionJobs.transfer(fromSessionId, toSessionId)
            if (
                targetWasRedirectedToSource
                && !this.clearJobsTransferredToSession(toSessionId, namespace)
            ) {
                throw new Error('Failed to persist attached-job redirects')
            }
            if (
                !this.recordJobsTransferredToSession(fromSessionId, toSessionId, namespace)
                || !this.recordJobKeyRedirects(
                    toSessionId,
                    fromSessionId,
                    moved.keyRedirects,
                    namespace
                )
                || !this.recordJobsAcceptedFromSession(toSessionId, fromSessionId, namespace)
            ) {
                throw new Error('Failed to persist attached-job redirects')
            }
            return moved
        })
    }

    /**
     * Target session remembers it absorbed jobs from `fromSessionId` so job
     * REST routes can follow `$HAPI_SESSION_ID` after the source row is deleted.
     */
    private recordJobsAcceptedFromSession(
        toSessionId: string,
        fromSessionId: string,
        namespace: string
    ): boolean {
        for (let attempt = 0; attempt < 2; attempt += 1) {
            const latest = this.store.sessions.getSessionByNamespace(toSessionId, namespace)
            if (!latest) return false
            const meta = (latest.metadata && typeof latest.metadata === 'object'
                ? { ...(latest.metadata as Record<string, unknown>) }
                : {}) as Record<string, unknown>
            const prev = Array.isArray(meta.jobsAcceptedFromSessionIds)
                ? meta.jobsAcceptedFromSessionIds.filter((id): id is string => typeof id === 'string')
                : []
            // Preserve A→B→C ancestry: when B already accepted jobs from A and
            // now merges into C, clients still holding A's HAPI_SESSION_ID must
            // resolve through C after B is deleted.
            const fromMeta = this.store.sessions
                .getSessionByNamespace(fromSessionId, namespace)
                ?.metadata as Record<string, unknown> | null | undefined
            const inheritedRaw = fromMeta?.jobsAcceptedFromSessionIds
            const inherited = Array.isArray(inheritedRaw)
                ? inheritedRaw.filter((id): id is string => typeof id === 'string')
                : []
            const next = [...new Set([...prev, ...inherited, fromSessionId])]
            if (
                next.length === prev.length
                && next.every((id) => prev.includes(id))
            ) {
                return true
            }
            meta.jobsAcceptedFromSessionIds = next
            const result = this.store.sessions.updateSessionMetadata(
                toSessionId,
                meta,
                latest.metadataVersion,
                namespace,
                { touchUpdatedAt: false }
            )
            if (result.result === 'success') return true
            if (result.result !== 'version-mismatch') return false
        }
        return false
    }

    /** Source session (kept alive) points job APIs at the post-merge owner. */
    private recordJobsTransferredToSession(
        fromSessionId: string,
        toSessionId: string,
        namespace: string
    ): boolean {
        for (let attempt = 0; attempt < 2; attempt += 1) {
            const latest = this.store.sessions.getSessionByNamespace(fromSessionId, namespace)
            if (!latest) return false
            const meta = (latest.metadata && typeof latest.metadata === 'object'
                ? { ...(latest.metadata as Record<string, unknown>) }
                : {}) as Record<string, unknown>
            if (meta.jobsTransferredToSessionId === toSessionId) return true
            meta.jobsTransferredToSessionId = toSessionId
            const result = this.store.sessions.updateSessionMetadata(
                fromSessionId,
                meta,
                latest.metadataVersion,
                namespace,
                { touchUpdatedAt: false }
            )
            if (result.result === 'success') return true
            if (result.result !== 'version-mismatch') return false
        }
        return false
    }

    /** Drop a stale outgoing job-owner redirect when this session becomes canonical again. */
    private clearJobsTransferredToSession(sessionId: string, namespace: string): boolean {
        for (let attempt = 0; attempt < 2; attempt += 1) {
            const latest = this.store.sessions.getSessionByNamespace(sessionId, namespace)
            if (!latest) return false
            const meta = (latest.metadata && typeof latest.metadata === 'object'
                ? { ...(latest.metadata as Record<string, unknown>) }
                : {}) as Record<string, unknown>
            if (typeof meta.jobsTransferredToSessionId !== 'string') return true
            delete meta.jobsTransferredToSessionId
            const result = this.store.sessions.updateSessionMetadata(
                sessionId,
                meta,
                latest.metadataVersion,
                namespace,
                { touchUpdatedAt: false }
            )
            if (result.result === 'success') return true
            if (result.result !== 'version-mismatch') return false
        }
        return false
    }

    /**
     * Persist key remaps from dual-running same-key merges, and inherit any
     * redirects the source already held (A→B→C).
     */
    private recordJobKeyRedirects(
        toSessionId: string,
        fromSessionId: string,
        redirects: Array<{ fromKey: string; toKey: string }>,
        namespace: string,
        inheritSourceRedirects = true
    ): boolean {
        for (let attempt = 0; attempt < 2; attempt += 1) {
            const latest = this.store.sessions.getSessionByNamespace(toSessionId, namespace)
            if (!latest) return false
            const meta = (latest.metadata && typeof latest.metadata === 'object'
                ? { ...(latest.metadata as Record<string, unknown>) }
                : {}) as Record<string, unknown>
            const prevRaw = meta.jobKeyRedirects
            const next: Record<string, string> = {}
            if (prevRaw && typeof prevRaw === 'object' && !Array.isArray(prevRaw)) {
                for (const [k, v] of Object.entries(prevRaw as Record<string, unknown>)) {
                    if (typeof v === 'string' && v.trim()) next[k] = v
                }
            }
            // Compose inherited A→B redirects through this merge's remaps so an
            // A→B→C chain where the intermediate remapped key collides again on
            // C does not leave A pointing at C's unrelated live job.
            // Late PUT registration must NOT inherit: fromSessionId is the
            // requested id and may still hold stale pre-composition maps that
            // would overwrite C's composed A/batch→batch.<B> entry.
            // Same trap on a second B→C cleanup merge with empty currentRemaps:
            // retained B still holds A/batch→batch; do not clobber C's composed
            // mapping unless this merge actually remaps that intermediate key.
            if (inheritSourceRedirects) {
                const fromMeta = this.store.sessions
                    .getSessionByNamespace(fromSessionId, namespace)
                    ?.metadata as Record<string, unknown> | null | undefined
                const currentRemaps = new Map(
                    redirects.map(({ fromKey, toKey }) => [fromKey, toKey])
                )
                const inheritedRaw = fromMeta?.jobKeyRedirects
                if (inheritedRaw && typeof inheritedRaw === 'object' && !Array.isArray(inheritedRaw)) {
                    for (const [k, v] of Object.entries(inheritedRaw as Record<string, unknown>)) {
                        if (typeof v !== 'string' || !v.trim()) continue
                        const composed = currentRemaps.get(v)
                        if (composed !== undefined) {
                            next[k] = composed
                        } else if (!(k in next)) {
                            next[k] = v
                        }
                    }
                }
            }
            for (const { fromKey, toKey } of redirects) {
                next[`${fromSessionId}/${fromKey}`] = toKey
            }
            const prevKeys = Object.keys(
                prevRaw && typeof prevRaw === 'object' && !Array.isArray(prevRaw)
                    ? (prevRaw as Record<string, unknown>)
                    : {}
            )
            const nextKeys = Object.keys(next)
            const unchanged =
                prevKeys.length === nextKeys.length
                && nextKeys.every((k) => (prevRaw as Record<string, unknown> | undefined)?.[k] === next[k])
            if (unchanged) return true
            if (nextKeys.length === 0) {
                delete meta.jobKeyRedirects
            } else {
                meta.jobKeyRedirects = next
            }
            const result = this.store.sessions.updateSessionMetadata(
                toSessionId,
                meta,
                latest.metadataVersion,
                namespace,
                { touchUpdatedAt: false }
            )
            if (result.result === 'success') return true
            if (result.result !== 'version-mismatch') return false
        }
        return false
    }

    /**
     * Follow job-owner redirects after session merge/dedup / OpenCode /clear so
     * agents that still hold the pre-merge `$HAPI_SESSION_ID` can heartbeat.
     * Cycle detection (not a hop cap): each /clear retains the archived source,
     * so a long-lived supervisor can accumulate more than five replacements.
     */
    resolveAttachedJobSessionId(sessionId: string, namespace: string): string {
        let current = sessionId
        const visited = new Set<string>()
        while (!visited.has(current)) {
            visited.add(current)
            const access = this.resolveSessionAccess(current, namespace)
            if (access.ok) {
                const meta = access.session.metadata as Record<string, unknown> | null | undefined
                const next =
                    (typeof meta?.jobsTransferredToSessionId === 'string'
                        && meta.jobsTransferredToSessionId.trim())
                    || (typeof meta?.supersededBySessionId === 'string'
                        && meta.supersededBySessionId.trim())
                    || ''
                if (next && next !== current) {
                    current = next
                    continue
                }
                return current
            }
            // Source row may already be deleted — find who accepted its jobs.
            const acceptor = this.findSessionThatAcceptedJobsFrom(current, namespace)
            if (acceptor && acceptor !== current) {
                current = acceptor
                continue
            }
            return current
        }
        return current
    }

    private findSessionThatAcceptedJobsFrom(fromSessionId: string, namespace: string): string | null {
        for (const session of this.getSessions()) {
            if (session.namespace !== namespace) continue
            const meta = session.metadata as Record<string, unknown> | null | undefined
            const accepted = meta?.jobsAcceptedFromSessionIds
            if (!Array.isArray(accepted)) continue
            if (accepted.some((id) => id === fromSessionId)) {
                return session.id
            }
        }
        return null
    }

    /**
     * Map a pre-merge job key onto the post-merge owner key when dual-running
     * same-key merge remapped the source row.
     */
    resolveAttachedJobKey(
        requestedSessionId: string,
        ownerSessionId: string,
        jobKey: string,
        namespace: string
    ): string {
        return this.lookupExplicitJobKeyRedirect(
            requestedSessionId,
            ownerSessionId,
            jobKey,
            namespace
        ) ?? jobKey
    }

    /**
     * Explicit `jobKeyRedirects` entry for this requested session/key, including
     * identity maps (`A/batch → batch`) from no-collision transfers. Distinguishes
     * "mapped to itself" from "no mapping recorded".
     */
    private lookupExplicitJobKeyRedirect(
        requestedSessionId: string,
        ownerSessionId: string,
        jobKey: string,
        namespace: string
    ): string | undefined {
        const access = this.resolveSessionAccess(ownerSessionId, namespace)
        if (!access.ok) return undefined
        const meta = access.session.metadata as Record<string, unknown> | null | undefined
        const redirects = meta?.jobKeyRedirects
        if (!redirects || typeof redirects !== 'object' || Array.isArray(redirects)) {
            return undefined
        }
        const mapped = (redirects as Record<string, unknown>)[`${requestedSessionId}/${jobKey}`]
        return typeof mapped === 'string' && mapped.trim() ? mapped : undefined
    }

    /**
     * Resolve the owner key for a PUT that may arrive via a merged-away session
     * id. When merge recorded no key redirect (source had no row yet) but the
     * owner already has a different running generation at that key, allocate a
     * remap + persist jobKeyRedirects so the late registration cannot overwrite
     * the target's live meter (HAPI Bot Major on #1424).
     */
    resolveAttachedJobKeyForUpsert(
        requestedSessionId: string,
        ownerSessionId: string,
        jobKey: string,
        namespace: string,
        incomingRunId: string | undefined
    ): string {
        // Honor any explicit redirect — including identity maps from a
        // collision-free transfer — before the late-registration remap path.
        // Otherwise a corrective `job set` without runId reallocates a second key.
        const explicit = this.lookupExplicitJobKeyRedirect(
            requestedSessionId,
            ownerSessionId,
            jobKey,
            namespace
        )
        if (explicit !== undefined) return explicit
        if (requestedSessionId === ownerSessionId) return jobKey

        const allocated = this.store.runInTransaction(() => {
            // Re-read redirect inside the txn in case a concurrent merge wrote one.
            const again = this.lookupExplicitJobKeyRedirect(
                requestedSessionId,
                ownerSessionId,
                jobKey,
                namespace
            )
            if (again !== undefined) return again

            const existing = this.store.sessionJobs.get(ownerSessionId, jobKey)
            const persistIdentity = (): string => {
                // Free-key / same-generation returns still need an explicit
                // A/batch→batch map so a later B→C collision remap can compose
                // inherited redirects (empty A→B, late register, then B→C).
                // inheritSourceRedirects=false: do not reimport the requested
                // session's stale maps onto the owner after a chained merge.
                if (
                    !this.recordJobKeyRedirects(
                        ownerSessionId,
                        requestedSessionId,
                        [{ fromKey: jobKey, toKey: jobKey }],
                        namespace,
                        false
                    )
                ) {
                    throw new Error('Failed to persist late job-key redirect')
                }
                return jobKey
            }
            if (!existing || existing.status !== 'running') {
                return persistIdentity()
            }
            // Same supervised generation may correct via redirected session id.
            if (
                incomingRunId !== undefined
                && existing.runId === incomingRunId
            ) {
                return persistIdentity()
            }

            const toKey = this.store.sessionJobs.allocateRemappedKey(
                ownerSessionId,
                requestedSessionId,
                jobKey
            )
            if (
                !this.recordJobKeyRedirects(
                    ownerSessionId,
                    requestedSessionId,
                    [{ fromKey: jobKey, toKey }],
                    namespace,
                    false
                )
            ) {
                throw new Error('Failed to persist late job-key redirect')
            }
            return toKey
        })
        this.refreshSession(ownerSessionId)
        return allocated
    }

    /**
     * Session groups name their leader by row id. When a merge replaces a row
     * (resume, dedup), the group follows the surviving row: a replaced member
     * stays in its group, and a replaced leader keeps its members.
     */
    private transferGroupMembership(oldSessionId: string, newSessionId: string, namespace: string): void {
        const leaderOf = (metadata: unknown): string | undefined => {
            const leader = (metadata as { groupLeaderId?: unknown } | null)?.groupLeaderId
            return typeof leader === 'string' && leader ? leader : undefined
        }
        const stored = (sessionId: string) => this.store.sessions.getSessionByNamespace(sessionId, namespace)
        const oldLeader = leaderOf(stored(oldSessionId)?.metadata)
        let newLeader = leaderOf(stored(newSessionId)?.metadata)
        if (newLeader === oldSessionId) {
            // A member takes over from its leader and leads the group itself.
            this.setGroupLeader(newSessionId, null, namespace)
            newLeader = undefined
        } else if (!newLeader && oldLeader && oldLeader !== newSessionId) {
            this.setGroupLeader(newSessionId, oldLeader, namespace)
            newLeader = oldLeader
        }
        // Groups are two levels, so a member cannot take members along.
        if (newLeader) return
        for (const session of this.store.sessions.getSessionsByNamespace(namespace)) {
            if (session.id !== newSessionId && leaderOf(session.metadata) === oldSessionId) {
                this.setGroupLeader(session.id, newSessionId, namespace)
            }
        }
    }

    private setGroupLeader(sessionId: string, groupLeaderId: string | null, namespace: string): void {
        for (let attempt = 0; attempt < METADATA_RETRY_ATTEMPTS; attempt += 1) {
            const stored = this.store.sessions.getSessionByNamespace(sessionId, namespace)
            const metadata = stored?.metadata
            if (!stored || typeof metadata !== 'object' || metadata === null || Array.isArray(metadata)) return
            const result = this.store.sessions.updateSessionMetadata(
                sessionId,
                // `null` is the store's explicit-clear sentinel for carried fields.
                { ...metadata, groupLeaderId },
                stored.metadataVersion,
                namespace,
                { touchUpdatedAt: false, preservePreallocation: true }
            )
            if (result.result !== 'version-mismatch') break
        }
        this.refreshSession(sessionId)
    }

    private mergeSessionMetadata(oldMetadata: unknown | null, newMetadata: unknown | null): unknown | null {
        return mergeSessionMetadataForSessionMerge(oldMetadata, newMetadata)
    }

    private persistPreferredPermissionMode(session: Session, permissionMode: PermissionMode): void {
        const currentMetadata = session.metadata
        if (!currentMetadata || currentMetadata.preferredPermissionMode === permissionMode) {
            return
        }

        const nextMetadata = { ...currentMetadata, preferredPermissionMode: permissionMode }
        const result = this.store.sessions.updateSessionMetadata(
            session.id,
            nextMetadata,
            session.metadataVersion,
            session.namespace,
            { touchUpdatedAt: false }
        )

        if (result.result === 'error') {
            return
        }

        const parsed = MetadataSchema.safeParse(result.value)
        if (!parsed.success) {
            return
        }

        session.metadata = parsed.data
        session.metadataVersion = result.version
    }

    private persistPreferredCopilotAgentMode(session: Session, copilotAgentMode: CopilotAgentMode): void {
        const currentMetadata = session.metadata
        if (!currentMetadata || currentMetadata.preferredCopilotAgentMode === copilotAgentMode) {
            return
        }

        const nextMetadata = { ...currentMetadata, preferredCopilotAgentMode: copilotAgentMode }
        const result = this.store.sessions.updateSessionMetadata(
            session.id,
            nextMetadata,
            session.metadataVersion,
            session.namespace,
            { touchUpdatedAt: false }
        )

        if (result.result === 'error') {
            return
        }

        const parsed = MetadataSchema.safeParse(result.value)
        if (!parsed.success) {
            return
        }

        session.metadata = parsed.data
        session.metadataVersion = result.version
    }

    private persistPiSelectedModel(session: Session, piSelected: { provider: string; modelId: string } | null): void {
        const currentMetadata = session.metadata
        if (!currentMetadata || currentMetadata.piSelectedModel === piSelected) {
            return
        }

        const nextMetadata = { ...currentMetadata, piSelectedModel: piSelected }
        const result = this.store.sessions.updateSessionMetadata(
            session.id,
            nextMetadata,
            session.metadataVersion,
            session.namespace,
            { touchUpdatedAt: false }
        )

        if (result.result === 'error') {
            return
        }

        const parsed = MetadataSchema.safeParse(result.value)
        if (!parsed.success) {
            return
        }

        session.metadata = parsed.data
        session.metadataVersion = result.version
    }

    private mergeAgentState(oldState: unknown | null, newState: unknown | null): unknown | null {
        if (oldState === null) return newState
        if (newState === null) return oldState

        const oldObj = oldState as Record<string, unknown>
        const newObj = newState as Record<string, unknown>

        const completedRequests = {
            ...((oldObj.completedRequests as Record<string, unknown> | undefined) ?? {}),
            ...((newObj.completedRequests as Record<string, unknown> | undefined) ?? {})
        }
        // Filter out requests that are already completed to avoid resurrecting them as pending
        const completedIds = new Set(Object.keys(completedRequests))
        const requests = Object.fromEntries(
            Object.entries({
                ...((oldObj.requests as Record<string, unknown> | undefined) ?? {}),
                ...((newObj.requests as Record<string, unknown> | undefined) ?? {})
            }).filter(([id]) => !completedIds.has(id))
        )

        return { ...oldObj, ...newObj, requests, completedRequests }
    }

    private extractAgentSessionId(
        metadata: NonNullable<Session['metadata']>
    ): { field: AgentSessionIdField; value: string; dedupeKey: string; machineId?: string } | null {
        const scoped = (field: AgentSessionIdField, value: string) => {
            const machineScoped = field === 'piSessionId' || field === 'opencodeSessionId'
            return {
                field,
                value,
                dedupeKey: machineScoped ? `${field}:${metadata.machineId ?? 'unscoped'}:${value}` : `${field}:${value}`,
                ...(machineScoped && metadata.machineId ? { machineId: metadata.machineId } : {})
            }
        }
        // A DSH row with an unconfirmed native id must not fall through to a
        // stale id from another engine.
        if (metadata.flavor === 'dsh') {
            const identity = resolveConfirmedDshIdentity(metadata)
            if (!identity) return null
            return {
                field: 'dshSessionId',
                value: identity.sessionId,
                dedupeKey: JSON.stringify([identity.machineId, identity.sessionId]),
                machineId: identity.machineId
            }
        }
        if (metadata.codexSessionId) return scoped('codexSessionId', metadata.codexSessionId)
        if (metadata.claudeSessionId) return scoped('claudeSessionId', metadata.claudeSessionId)
        if (metadata.geminiSessionId) return scoped('geminiSessionId', metadata.geminiSessionId)
        if (metadata.opencodeSessionId) return scoped('opencodeSessionId', metadata.opencodeSessionId)
        if (metadata.grokSessionId) return scoped('grokSessionId', metadata.grokSessionId)
        if (metadata.cursorSessionId) return scoped('cursorSessionId', metadata.cursorSessionId)
        if (metadata.piSessionId) return scoped('piSessionId', metadata.piSessionId)
        if (metadata.agySessionId) return scoped('agySessionId', metadata.agySessionId)
        if (metadata.copilotSessionId) return scoped('copilotSessionId', metadata.copilotSessionId)
        return null
    }

    async deduplicateByAgentSessionId(sessionId: string): Promise<void> {
        const session = this.sessions.get(sessionId)
        if (!session?.metadata) return

        const agentId = this.extractAgentSessionId(session.metadata)
        if (!agentId) return

        // Guard: if another dedup for this agent ID is already in progress,
        // coalesce this trigger and run one more pass afterwards. This matters
        // for active duplicates: a session can become inactive while the first
        // pass is only allowed to move history, and the follow-up pass should
        // then be allowed to delete the inactive duplicate record. The pass
        // re-runs from each session that asked: Codex and Claude candidates
        // are filtered by the triggering session's machine, so a trigger from
        // another machine needs its own pass.
        if (this.deduplicateInProgress.has(agentId.dedupeKey)) {
            const pending = this.deduplicatePending.get(agentId.dedupeKey) ?? new Set<string>()
            pending.add(sessionId)
            this.deduplicatePending.set(agentId.dedupeKey, pending)
            return
        }
        this.deduplicateInProgress.add(agentId.dedupeKey)

        let passSessionId = sessionId
        const queued: string[] = []
        const takeNextPass = (): boolean => {
            const pending = this.deduplicatePending.get(agentId.dedupeKey)
            this.deduplicatePending.delete(agentId.dedupeKey)
            for (const id of pending ?? []) {
                if (!queued.includes(id)) queued.push(id)
            }
            while (queued.length > 0) {
                const next = queued.shift()!
                const nextSession = this.sessions.get(next)
                if (nextSession?.metadata && this.extractAgentSessionId(nextSession.metadata)?.dedupeKey === agentId.dedupeKey) {
                    passSessionId = next
                    return true
                }
            }
            return false
        }

        try {
            do {
                const currentSession = this.sessions.get(passSessionId)
                const passSession = currentSession ?? session
                const passMetadata = currentSession?.metadata ?? session.metadata
                const candidates: { id: string; session: Session }[] = []
                const machineScoped = agentId.field === 'piSessionId' || agentId.field === 'opencodeSessionId'
                const matchesAgentId = (meta: NonNullable<Session['metadata']>) => {
                    if (agentId.field === 'dshSessionId') {
                        return agentId.machineId !== undefined
                            && matchesConfirmedDshIdentity(meta, { machineId: agentId.machineId, sessionId: agentId.value })
                    }
                    return meta[agentId.field] === agentId.value
                        && (!machineScoped || meta.machineId === agentId.machineId)
                }
                if (currentSession?.metadata && matchesAgentId(currentSession.metadata)) {
                    candidates.push({ id: passSessionId, session: currentSession })
                }
                for (const [existingId, existing] of this.sessions) {
                    if (existingId === passSessionId) continue
                    if (existing.namespace !== passSession.namespace) continue
                    if (!existing.metadata) continue
                    // A DSH key only matches another DSH row; foreign engine ids
                    // left on a DSH row must not pull unrelated rows into a merge.
                    if (agentId.field !== 'dshSessionId' && existing.metadata.flavor === 'dsh') continue
                    if (!matchesAgentId(existing.metadata)) continue
                    if (isDistinctNativeIdentity(agentId.field, passMetadata, existing.metadata)) continue
                    candidates.push({ id: existingId, session: existing })
                }

                if (candidates.length <= 1) continue

                const activeCandidates = candidates.filter(({ session }) => session.active)
                if (activeCandidates.length > 1) {
                    // Do not move history between two live session ids. The web may
                    // intentionally keep the currently selected duplicate visible,
                    // and the hub does not know which active duplicate that is.
                    continue
                }

                // Keep the same canonical session the sidebar is likely to show:
                // active sessions win, then the most recently updated session wins.
                // If timestamps tie, prefer the session that triggered this dedup run
                // so callers can intentionally preserve the visible/resumed session.
                candidates.sort((a, b) => {
                    if (a.session.active !== b.session.active) return a.session.active ? -1 : 1
                    const updatedDelta = b.session.updatedAt - a.session.updatedAt
                    if (updatedDelta !== 0) return updatedDelta
                    if (a.id === passSessionId) return -1
                    if (b.id === passSessionId) return 1
                    return b.session.activeAt - a.session.activeAt
                })
                const targetId = candidates[0].id
                const targetNamespace = candidates[0].session.namespace

                for (const { id } of candidates.slice(1)) {
                    if (id === targetId) continue
                    if (agentId.field === 'dshSessionId') {
                        // An earlier merge awaited disk I/O. Re-read the cached
                        // rows before moving another transcript: either row may
                        // have been reopened with a different confirmation.
                        const liveTarget = this.sessions.get(targetId)
                        const liveCandidate = this.sessions.get(id)
                        if (!liveTarget?.metadata || !liveCandidate?.metadata) continue
                        if (agentId.machineId === undefined) continue
                        const liveIdentity = { machineId: agentId.machineId, sessionId: agentId.value }
                        if (!matchesConfirmedDshIdentity(liveTarget.metadata, liveIdentity)) continue
                        if (!matchesConfirmedDshIdentity(liveCandidate.metadata, liveIdentity)) continue
                        // Heartbeats mutate the cached row in place, so the
                        // sorted snapshot can never disagree with the live
                        // row. Any active source now owns a live socket.
                        if (liveCandidate.active) continue
                    }
                    try {
                        const candidate = this.sessions.get(id)
                        if (candidate?.active) {
                            // Keep the live session record/socket intact, but move its already
                            // persisted history into the visible dedup target.  This preserves
                            // left-sidebar dedup while making resumed/restarted sessions show
                            // the full conversation history.
                            await this.mergeSessionHistory(id, targetId, targetNamespace, {
                                mergeAgentState: false
                            })
                        } else {
                            await this.mergeSessions(id, targetId, targetNamespace)
                        }
                    } catch {
                        // best-effort: duplicate remains if merge fails
                    }
                }
            } while (takeNextPass())
        } finally {
            this.deduplicateInProgress.delete(agentId.dedupeKey)
            this.deduplicatePending.delete(agentId.dedupeKey)
        }
    }
}
