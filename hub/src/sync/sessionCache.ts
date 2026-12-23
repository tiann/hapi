import { createHash, randomUUID } from 'node:crypto'
import { getFlavorForNativeIdField, getNativeIdDedupPolicy, getNativeIdentityBinding, getNativeSessionId, getNativeSessionIdField, isMachineScopedNativeIdField, isSameNativeIdDedupIdentity, mergeClaudeSessionIdHistory, mergeReadState, notifyBlockerKey, requestBlockerKey, resolveNativeIdDedupIdentity, resolveNativeIdForDedup, type NativeIdDedupIdentity, type NativeSessionIdField } from '@hapi/protocol'
import { SESSION_LIFECYCLE_IDLE, SESSION_LIFECYCLE_RUNNING } from '@hapi/protocol'
import type { ScratchlistAttachmentMetadata } from '@hapi/protocol'
import { AgentStateSchema, ExternalRefsSchema, MetadataSchema, SessionPatchSchema, TeamStateSchema } from '@hapi/protocol/schemas'
import type { BackgroundTask, CodexCollaborationMode, CopilotAgentMode, ExternalRef, PermissionMode, Session, SessionPatch } from '@hapi/protocol/types'
import type { SessionTurnEndReason, SessionTurnTrigger, Store, StoredMessage, StoredSession } from '../store'
import type { TransferSessionJobsResult } from '../store/sessionJobs'
import { clampAliveTime } from './aliveTime'
import { EventPublisher } from './eventPublisher'
import { extractTodoWriteTodosFromMessageContent, TodosSchema } from './todos'
import { InvalidExternalRefsError } from './externalRefErrors'
import { resolveSessionIdleTimeoutMs, shouldClearKeepaliveIdle, shouldMarkKeepaliveIdle } from './sessionIdle'
import {
    findCurrentMatchingNotifyMessageId,
    findMatchingNotifySummaryInMessages,
    findUniqueMatchingNotifyMessageId,
    isDeliveredOperatorReply,
    messageReceivedAt,
    operatorReplyDeliveredAt
} from './workGraphNotifyIngest'

/** Transcript window scanned for a newer operator reply when merging a
 *  notify signal (#1717). Matches the startup backfill's scan depth. */

export { InvalidExternalRefsError } from './externalRefErrors'

/** A blocked-ack request with no observed key, once the session already has
 *  a keyed dismissal on record (#1717 cold-review round 37). There is no
 *  honest way to infer what a keyless request means at that point: reusing
 *  the stale key set keeps the ack scoped to blockers that no longer exist,
 *  silently leaving a genuinely new one undismissed while the endpoint
 *  reports success. Thrown instead of guessed; the route maps this to 400. */
export class BlockedAckMissingKeyError extends Error {
    constructor(sessionId: string) {
        super(`Blocked-ack request for session ${sessionId} is missing a key, and this session already has a keyed dismissal — a key is required to dismiss a specific blocker rather than guessing at one.`)
        this.name = 'BlockedAckMissingKeyError'
    }
}

/** Footer dismissal whose captured projection revision is missing or no
 *  longer matches the live footer. Binding without that revision would hide
 *  a wait the operator never saw. The route maps this to 409 so the client
 *  can refresh the dialog. */
export class BlockedAckStaleProjectionError extends Error {
    constructor(sessionId: string) {
        super(`Blocked-ack request for session ${sessionId} targeted a notify footer that has since been replaced — refresh and dismiss the wait currently shown.`)
        this.name = 'BlockedAckStaleProjectionError'
    }
}

/** Display notes truncated by `clampNotifyNote` end with U+2026. */
export function isClippedDisplayNotifyNote(note: string | null | undefined): boolean {
    return typeof note === 'string' && note.includes('…')
}

/**
 * Unclamped action+summary identity for a notify footer occurrence.
 * Used when the display note is clipped and can no longer distinguish
 * distinct same-`at` footers (#2967).
 */
export function notifyFooterSourceKey(footer: {
    action?: string | null
    summary?: string | null
}): string {
    const action = typeof footer.action === 'string' ? footer.action.trim() : ''
    const summary = typeof footer.summary === 'string' ? footer.summary.trim() : ''
    return `${action}\n${summary}`
}

/**
 * Companion ack key binding `notify:<at>` to the footer occurrence that was
 * cleared. Fingerprint is opaque SHA-256 of `status\\nsourceKey` so:
 * - same-`at` siblings with different status/text cannot inherit a clear
 * - keys stay well under the 256-char wire/schema limit (#2967).
 */
export function notifyFooterAckFingerprint(status: string, sourceKey: string): string {
    const normalized = status.trim().toLowerCase()
    return createHash('sha256')
        .update(`${normalized}\n${sourceKey}`, 'utf8')
        .digest('hex')
}

export function notifyFooterAckBindingKey(
    at: number,
    status: string,
    sourceKey: string
): string {
    return `nfs:${at}:${notifyFooterAckFingerprint(status, sourceKey)}`
}

export function notifyFooterAckBindingPrefix(at: number): string {
    return `nfs:${at}:`
}

export function decodeNotifyFooterAckBindingKey(
    key: string
): { at: number; fingerprint: string } | null {
    const match = /^nfs:(\d+):([0-9a-f]{64})$/.exec(key)
    if (!match) return null
    return { at: Number(match[1]), fingerprint: match[2]! }
}

/**
 * Companion ack key binding `notify:<at>` to the transcript message that
 * was dismissed. Survives restart and distinguishes same-`at` siblings
 * whose clipped notes and even sourceKeys agree (#2998).
 */
export function notifyFooterOccurrenceAckKey(at: number, messageId: string): string {
    return `nfi:${at}:${messageId}`
}

/**
 * Client-visible dismissal keys. Occurrence metadata stays on the hub row.
 * When only metadata remains, publish a null acknowledgement rather than
 * those companion keys or an empty list: empty keys fall back to the
 * watermark and would hide a footer the operator never dismissed.
 */
export function clientVisibleBlockedAckKeys(
    keys: string[] | null | undefined
): string[] | null {
    if (!keys) return null
    return keys.filter((key) => !key.startsWith('nfs:') && !key.startsWith('nfi:'))
}

export function publishedSessionBlockedAck(
    stored: {
        blockedAckAt: number | null
        blockedAckReason?: string | null
        blockedAckKeys?: string[] | null
    } | null | undefined,
    fallbackReason: string = ''
): { at: number; reason: string; keys: string[] | null } | null {
    if (!stored || stored.blockedAckAt == null) return null
    const storedKeys = stored.blockedAckKeys ?? null
    const visible = clientVisibleBlockedAckKeys(storedKeys)
    if (storedKeys && storedKeys.length > 0 && (!visible || visible.length === 0)) {
        return null
    }
    return {
        at: stored.blockedAckAt,
        reason: stored.blockedAckReason ?? fallbackReason,
        keys: visible
    }
}

export function notifyFooterOccurrenceAckPrefix(at: number): string {
    return `nfi:${at}:`
}

export function decodeNotifyFooterOccurrenceAckKey(
    key: string
): { at: number; messageId: string } | null {
    const match = /^nfi:(\d+):(.+)$/.exec(key)
    if (!match) return null
    return { at: Number(match[1]), messageId: match[2]! }
}

/** Native identity that survives a Claude replay getting a new database row. */
export function notifyFooterNativeIdentity(
    message: { localId?: string | null; content: unknown } | null | undefined
): string | null {
    if (!message) return null
    if (typeof message.localId === 'string' && message.localId.length > 0) {
        return `local:${message.localId}`
    }
    const content = message.content
    if (!content || typeof content !== 'object') return null
    const wrapped = content as { content?: unknown; data?: unknown; uuid?: unknown }
    const inner = wrapped.content && typeof wrapped.content === 'object'
        ? wrapped.content as { data?: unknown; uuid?: unknown }
        : wrapped
    const data = inner.data && typeof inner.data === 'object'
        ? inner.data as { uuid?: unknown }
        : inner
    return typeof data.uuid === 'string' && data.uuid.length > 0
        ? `uuid:${data.uuid}`
        : null
}

/** Rewrite `nfi:<at>:<oldId>` onto the surviving copied row after a duplicate merge. */
export function remapNotifyOccurrenceAckKey(
    key: string,
    messageIdRemap: ReadonlyMap<string, string>,
    survivingAtByMessageId?: ReadonlyMap<string, number>
): string {
    const decoded = decodeNotifyFooterOccurrenceAckKey(key)
    if (!decoded) return key
    const nextId = messageIdRemap.get(decoded.messageId)
    if (!nextId) return key
    const nextAt = survivingAtByMessageId?.get(nextId) ?? decoded.at
    return notifyFooterOccurrenceAckKey(nextAt, nextId)
}

/**
 * True when `next` is the same footer occurrence as `prior` for ack retention.
 *
 * Agreeing {@link sourceKey} values (original action+summary) identify the
 * same occurrence across display-form changes: clipped notes, and legacy
 * action-only stores upgrading to joined action+summary. Missing keys fall
 * back to exact unclipped note match; clipped notes without keys fail closed
 * so a replacement beyond the clip boundary cannot inherit an auto-clear.
 */
export function isCompatibleNotifyFooterEvolution(
    prior: { status: string; note: string | null },
    next: { status: string; note: string | null },
    priorSourceKey?: string | null,
    nextSourceKey?: string | null
): boolean {
    if (prior.status !== next.status) return false
    if (priorSourceKey != null && nextSourceKey != null) {
        return priorSourceKey === nextSourceKey
    }
    if (isClippedDisplayNotifyNote(prior.note) || isClippedDisplayNotifyNote(next.note)) {
        return false
    }
    return (prior.note ?? null) === (next.note ?? null)
}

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

export type SessionMergeIdentityGuard = {
    plannedIdentity: NativeIdDedupIdentity
    sourceWasActive: boolean
}

type SessionMergeGuard = {
    sourceWasActive: boolean
    matchesIdentity: (metadata: NonNullable<Session['metadata']>) => boolean
}

type ScratchlistAttachmentEntrySnapshot = {
    entryId: string
    attachments: ScratchlistAttachmentMetadata[]
}

/** Scratchlist attachment files and the row ownership snapshot used to stage them. */
type StagedScratchlistAttachments = {
    moved: ScratchlistAttachmentEntrySnapshot[]
    donorEntries: ScratchlistAttachmentEntrySnapshot[]
    collisionEntryIds: string[]
}

/**
 * A DSH row is eligible for dedup only when the CLI attested the same native
 * id on the same machine as the row. A partial, stale or absent confirmation
 * fails closed so an unconfirmed row never absorbs another conversation.
 */
export function resolveConfirmedDshIdentity(
    metadata: NonNullable<Session['metadata']>
): { machineId: string; sessionId: string } | null {
    if (getNativeIdDedupPolicy(metadata.flavor) !== 'confirmed-dsh') return null
    const machineId = metadata.machineId
    const sessionId = getNativeSessionId(metadata, metadata.flavor)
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

    return changed ? merged : newMetadata
}

/**
 * Machine-scoped native ids are one conversation only when both rows carry the
 * same machine. Rows without a machine never match. An attached Codex
 * projection is never the same native thread.
 */
function isDistinctNativeIdentity(
    field: NativeSessionIdField,
    a: NonNullable<Session['metadata']>,
    b: NonNullable<Session['metadata']>
): boolean {
    // An attached projection is not an owned engine or another post-rewrite
    // view of the same native thread. Never merge their transcripts/queues.
    if (getNativeIdentityBinding(getFlavorForNativeIdField(field)) === 'codex-runtime' && a.codexRuntime?.bindingId !== b.codexRuntime?.bindingId) return true
    if (!isMachineScopedNativeIdField(field)) return false
    const machineA = typeof a.machineId === 'string' && a.machineId.length > 0 ? a.machineId : null
    const machineB = typeof b.machineId === 'string' && b.machineId.length > 0 ? b.machineId : null
    if (machineA === null || machineB === null) return true
    return machineA !== machineB
}

/**
 * Coalescing key for one dedup identity. Every policy uses the same tagged
 * tuple, field first, so keys of different fields or policies never collide;
 * machine and native ids may contain any delimiter.
 */
function nativeIdDedupKey(field: NativeSessionIdField, machineId: string | null, value: string): string {
    return JSON.stringify([field, machineId, value])
}

export class SessionCache {
    private readonly sessions: Map<string, Session> = new Map()
    private readonly lastBroadcastAtBySessionId: Map<string, number> = new Map()
    private readonly todoBackfillAttemptedSessionIds: Set<string> = new Set()
    private readonly deduplicateInProgress: Set<string> = new Set()
    private readonly deduplicatePending: Map<string, Set<string>> = new Map()
    private readonly pendingThinkingUntilBySessionId: Map<string, number> = new Map()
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
    private readonly maintenanceTurnSessionIds = new Set<string>()
    /**
     * Sessions currently inside a maintenance turn's full duration, not just
     * its rising edge (#1717 cold-review round 23). `maintenanceTurnSessionIds`
     * is consumed once, on the first `thinking` tick, so it cannot by itself
     * keep a LATER tick of the same turn (e.g. OpenCode's /compact reporting
     * `thinking: true` more than once while it runs) from confirming the
     * turn and hiding the stored footer the maintenance exemption already
     * protects from being cleared.
     */
    private readonly activeMaintenanceTurnSessionIds = new Set<string>()
    private readonly interruptedTurnSessionIds: Set<string> = new Set()
    /** Unclamped footer identity when display note is clipped (#2967). */
    private readonly lastNotifySourceKeys: Map<string, string> = new Map()
    /** Transcript message that produced the current lastNotify (#2998). */
    private readonly lastNotifyMessageIds: Map<string, string> = new Map()
    private readonly sessionIdleTimeoutMs: number = resolveSessionIdleTimeoutMs()
    /**
     * One value per hub process, identifying the generation `thinkingRevision`
     * resets within (#1717 cold-review round 29).
     *
     * `thinkingRevision` lives only in this cache's memory — a restart resets
     * every session's counter to 0, closing the common case (an idle tab's
     * cached revision is always higher than a fresh 0). But if ANY session's
     * counter advances past 0 before a reconnecting tab's first post-restart
     * list GET lands, that GET reports a small positive number which can
     * still lose to the tab's stale, much higher pre-restart value — the
     * zero-exception only ever covers the exact instant nothing has ticked
     * yet. `hubGeneration` lets a client detect "this response came from a
     * DIFFERENT process than the one my cached revision describes" and
     * discard that cached revision outright, regardless of its number.
     */
    readonly hubGeneration: string = randomUUID()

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
    rebuildTodosFromTranscript(sessionId: string, options?: { publish?: boolean }): void {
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
        if (options?.publish !== false) this.refreshSession(sessionId)
    }

    refreshSession(
        sessionId: string,
        metadataOverride?: { value: NonNullable<Session['metadata']>; version: number },
        storedSnapshot?: StoredSession
    ): Session | null {
        let stored = storedSnapshot ?? this.store.sessions.getSession(sessionId)
        if (!stored) {
            // Capture the namespace BEFORE the map delete: the event publisher
            // resolves namespaces from the live session map, so emitting after
            // deletion broadcasts without a namespace — and shouldSend drops
            // the event for every connection (ghost sessions on all clients).
            const cached = this.sessions.get(sessionId)
            const namespace = cached?.namespace
            const existed = this.sessions.delete(sessionId)
            this.pendingThinkingUntilBySessionId.delete(sessionId)
            this.activeMaintenanceTurnSessionIds.delete(sessionId)
            this.runtimeConfigUpdatedAtBySessionId.delete(sessionId)
            this.agentProgressAtBySessionId.delete(sessionId)
            this.lastNotifySourceKeys.delete(sessionId)
            this.lastNotifyMessageIds.delete(sessionId)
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

        const metadata = metadataOverride?.value ?? (() => {
            const parsed = MetadataSchema.safeParse(stored.metadata)
            return parsed.success ? parsed.data : null
        })()

        const agentState = (() => {
            const parsed = AgentStateSchema.safeParse(this.store.sessions.compactAnsweredRequestInputs(sessionId, stored.agentState))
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
            // Always THIS process's generation, never inherited from
            // `existing` — unlike `thinkingRevision`, there is nothing to
            // carry forward across a refresh within one process's lifetime,
            // and the whole point is that it must change across a restart
            // (#1717 cold-review round 30).
            hubGeneration: this.hubGeneration,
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
            metadataVersion: metadataOverride?.version ?? stored.metadataVersion,
            agentState,
            agentStateVersion: stored.agentStateVersion,
            thinking: existing?.thinking ?? false,
            thinkingAt: existing?.thinkingAt ?? 0,
            thinkingRevision: existing?.thinkingRevision ?? 0,
            thinkingConfirmed: existing?.thinkingConfirmed,
            activeTurnStartedAt: existing?.activeTurnStartedAt ?? null,
            backgroundTaskCount: existing?.backgroundTaskCount ?? 0,
            backgroundTasks: existing?.backgroundTasks ?? [],
            // Transient derived flag: survive a cache refresh, never persist.
            derivedToolWork: existing?.derivedToolWork ?? false,
            todos,
            teamState,
            todosUpdatedAt: stored.todosUpdatedAt ?? 0,
            teamStateUpdatedAt: stored.teamStateUpdatedAt ?? 0,
            blockedAck: publishedSessionBlockedAck(stored),
            notifyUpdatedAt: stored.lastNotifyUpdatedAt ?? 0,
            lastNotify: stored.lastNotifyStatus !== null && stored.lastNotifyAt !== null
                ? {
                    status: stored.lastNotifyStatus,
                    at: stored.lastNotifyAt,
                    note: stored.lastNotifyNote
                }
                : null,
            model: stored.model,
            modelReasoningEffort: stored.modelReasoningEffort,
            effort: stored.effort,
            serviceTier: stored.serviceTier,
            permissionMode: existing?.permissionMode ?? metadata?.preferredPermissionMode,
            collaborationMode: existing?.collaborationMode,
            copilotAgentMode: existing?.copilotAgentMode ?? metadata?.preferredCopilotAgentMode
        }

        this.sessions.set(sessionId, session)
        if (stored.lastNotifyMessageId) {
            this.lastNotifyMessageIds.set(sessionId, stored.lastNotifyMessageId)
        } else {
            this.lastNotifyMessageIds.delete(sessionId)
        }
        if (
            stored.lastNotifyMessageId
            && stored.lastNotifyStatus
            && stored.lastNotifyAt != null
            && this.store.messages.getMessageById(sessionId, stored.lastNotifyMessageId)
        ) {
            const recovered = this.recoverNotifySourceKeyFromMessage(
                sessionId,
                stored.lastNotifyMessageId,
                {
                    status: stored.lastNotifyStatus,
                    at: stored.lastNotifyAt,
                    note: stored.lastNotifyNote
                }
            )
            if (recovered) this.lastNotifySourceKeys.set(sessionId, recovered)
            else this.lastNotifySourceKeys.delete(sessionId)
        } else {
            this.lastNotifySourceKeys.delete(sessionId)
        }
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

    /**
     * Record the agent's latest `AGENT_NOTIFY_SUMMARY` footer (#1717).
     * Refreshes so SSE carries the new `lastNotify` to session lists.
     */
    setSessionLastNotify(
        sessionId: string,
        signal: {
            status: string
            at: number
            note: string | null
            receivedAt?: number | null
            /** Unclamped action+summary identity when display note may be clipped. */
            sourceKey?: string | null
            /** Transcript message that produced this footer (#2998). */
            messageId?: string | null
        },
        options?: {
            /** Incoming message id — excluded from prior-source recovery (#2967). */
            excludeMessageId?: string
        }
    ): void {
        const session = this.sessions.get(sessionId) ?? this.refreshSession(sessionId)
        if (!session) return
        // `clearSessionLastNotify` nulls `last_notify_at`, so the store's
        // timestamp-monotonic check has nothing left to compare against — and
        // Claude replays keep their original transcript timestamps. Without a
        // boundary, a delayed footer from before the operator's reply walks
        // straight back in and the row reappears as blocked.
        //
        // The boundary is persisted (`last_notify_cleared_at`) rather than read
        // from `activeTurnStartedAt`: that field resets when the agent goes
        // idle, so a footer arriving after the reply turn *ended* found both it
        // and `last_notify_at` null and was accepted. The persisted watermark
        // also survives a restart. The store enforces the same rules in SQL;
        // this is the in-memory fast path, and the two must agree.
        //
        // Each comparison stays inside ONE clock: the footer's hub arrival
        // against the delivery boundary (both hub), and the footer's author
        // time against the author time of the footer that delivery superseded
        // (both this runner).
        const stored = this.store.sessions.getSessionByNamespace(sessionId, session.namespace)
        const clearedAt = stored?.lastNotifyClearedAt ?? null
        if (signal.receivedAt != null && clearedAt !== null && signal.receivedAt < clearedAt) {
            return
        }
        if (signal.receivedAt == null && clearedAt !== null && signal.at < clearedAt) {
            return
        }
        const clearedAuthorAt = stored?.lastNotifyClearedAuthorAt ?? null
        if (clearedAuthorAt !== null && signal.at <= clearedAuthorAt) {
            return
        }
        // Store rejects a strictly older footer. Recovering occurrence
        // identity before that check made stale imported events decode the
        // whole transcript (#2998).
        const currentAt = stored?.lastNotifyAt ?? session.lastNotify?.at ?? null
        if (currentAt !== null && signal.at < currentAt) {
            return
        }
        const prior = session.lastNotify
        let priorSourceKey = this.lastNotifySourceKeys.get(sessionId) ?? null
        // After restart the in-memory map is empty — recover from transcript
        // so clipped / legacy action-only display forms can still match the
        // original footer. Never use the incoming row as the prior source.
        // A status change already rules out a match, so do not decode the
        // transcript for that. A stored row id is enough to read the prior
        // footer directly (#2998).
        if (
            priorSourceKey == null
            && prior
            && prior.at === signal.at
            && prior.status === signal.status
        ) {
            const notesDiffer = (prior.note ?? null) !== (signal.note ?? null)
            if (notesDiffer || isClippedDisplayNotifyNote(prior.note)) {
                const priorId = this.lastNotifyMessageIds.get(sessionId)
                    ?? stored?.lastNotifyMessageId
                    ?? null
                priorSourceKey = priorId
                    ? this.recoverNotifySourceKeyFromMessage(sessionId, priorId, prior)
                    : this.recoverNotifySourceKeyFromTranscript(
                        sessionId,
                        prior,
                        options?.excludeMessageId
                    )
                if (priorSourceKey) this.lastNotifySourceKeys.set(sessionId, priorSourceKey)
            }
        }
        const nextSourceKey = signal.sourceKey ?? null
        const nextMessageId = signal.messageId
            ?? options?.excludeMessageId
            ?? this.recoverNotifyMessageIdFromTranscript(sessionId, signal)
            ?? this.recoverCurrentNotifyMessageIdFromTranscript(sessionId, signal)
        const priorMessageId = this.lastNotifyMessageIds.get(sessionId)
            ?? stored?.lastNotifyMessageId
            ?? (prior && prior.at === signal.at
                ? this.recoverNotifyMessageIdFromTranscript(
                    sessionId,
                    prior,
                    options?.excludeMessageId
                ) ?? this.recoverCurrentNotifyMessageIdFromTranscript(
                    sessionId,
                    prior,
                    options?.excludeMessageId,
                    stored?.lastNotifyReceivedAt
                )
                : null)
        let sameOccurrence = prior != null
            && isCompatibleNotifyFooterEvolution(prior, signal, priorSourceKey, nextSourceKey)
        if (sameOccurrence && nextMessageId && priorMessageId !== nextMessageId) {
            const priorNative = priorMessageId
                ? notifyFooterNativeIdentity(
                    this.store.messages.getMessageById(sessionId, priorMessageId)
                )
                : null
            const nextNative = notifyFooterNativeIdentity(
                this.store.messages.getMessageById(sessionId, nextMessageId)
            )
            // A new database id is a replacement unless verified native
            // identity proves this is a replay. A missing prior row id is
            // not evidence the incoming row is the projected occurrence
            // (#2998).
            if (!priorNative || !nextNative || priorNative !== nextNative) {
                sameOccurrence = false
            }
        }
        // Persisted nfs binding is the occurrence identity that survives
        // restart (in-memory sourceKey map is empty). Equal display notes at
        // the same `at` must not look like a replay when the binding was for
        // a richer cleared footer (legacy action-only projection + recovered
        // summary) (#2967 Major).
        const ackKeys = stored?.blockedAckKeys ?? []
        const bindingPrefix = notifyFooterAckBindingPrefix(signal.at)
        const bindings = ackKeys
            .filter((entry) => entry.startsWith(bindingPrefix))
            .map(decodeNotifyFooterAckBindingKey)
            .filter((entry): entry is { at: number; fingerprint: string } => entry != null)
        // Companion keys from an earlier same-`at` dismissal survive a live
        // replacement so rewind can restore that row. They must not decide
        // whether a replay of the currently projected footer is a new
        // occurrence once the visible timestamp key is already gone (#2998).
        const activeTimestampDismissal = ackKeys.includes(notifyBlockerKey(signal.at))
        // Status or row mismatch already rules out a replay. A done footer
        // has no source key, so recovering one from the transcript here
        // decoded every over-cap same-`at` row on import (#2998).
        if (
            sameOccurrence
            && activeTimestampDismissal
            && bindings.length > 0
            && prior != null
            && prior.at === signal.at
        ) {
            const incomingSourceKey = nextSourceKey
                ?? (nextMessageId
                    ? this.recoverNotifySourceKeyFromMessage(sessionId, nextMessageId, signal)
                    : this.recoverNotifySourceKeyFromTranscript(
                        sessionId,
                        signal,
                        options?.excludeMessageId
                    ))
            if (incomingSourceKey) {
                const incomingFp = notifyFooterAckFingerprint(signal.status, incomingSourceKey)
                if (!bindings.some((entry) => entry.fingerprint === incomingFp)) {
                    sameOccurrence = false
                }
            }
        }
        const occurrenceBindings = ackKeys
            .map(decodeNotifyFooterOccurrenceAckKey)
            .filter((entry): entry is { at: number; messageId: string } =>
                entry != null && entry.at === signal.at
            )
        if (activeTimestampDismissal && occurrenceBindings.length > 0 && nextMessageId) {
            if (!occurrenceBindings.some((entry) => entry.messageId === nextMessageId)) {
                const nextNative = notifyFooterNativeIdentity(
                    this.store.messages.getMessageById(sessionId, nextMessageId)
                )
                const nativeReplay = nextNative != null && occurrenceBindings.some((entry) =>
                    notifyFooterNativeIdentity(
                        this.store.messages.getMessageById(sessionId, entry.messageId)
                    ) === nextNative
                )
                if (!nativeReplay) {
                    sameOccurrence = false
                }
            }
        }
        // Unchanged occurrence: skip the write + SSE fan-out. Clipped notes
        // require sourceKey agreement so a replacement beyond the clip cannot
        // look identical to the cleared footer.
        if (
            prior
            && sameOccurrence
            && prior.at >= signal.at
        ) {
            if (nextSourceKey) this.lastNotifySourceKeys.set(sessionId, nextSourceKey)
            // A verified Claude replay is the same occurrence. Keep the
            // persisted projection row id so a later dismissal still names
            // the copy a rewind can retain (#2998).
            const persistedMessageId = stored?.lastNotifyMessageId
                ?? this.lastNotifyMessageIds.get(sessionId)
                ?? null
            if (persistedMessageId) this.lastNotifyMessageIds.set(sessionId, persistedMessageId)
            else if (nextMessageId) this.lastNotifyMessageIds.set(sessionId, nextMessageId)
            return
        }
        // Same author `at` with a genuinely distinct footer is a replacement.
        // Timestamp-only ack keys would hide it after an auto-clear — drop just
        // that key.
        const sameAtReplacement = prior != null
            && prior.at === signal.at
            && !sameOccurrence
        const dismissedKey = notifyBlockerKey(signal.at)
        const leftoverDismissal = ackKeys.includes(dismissedKey)
            && nextMessageId != null
            && (
                (occurrenceBindings.length > 0
                    && !occurrenceBindings.some((entry) => entry.messageId === nextMessageId))
                || (occurrenceBindings.length === 0 && !sameOccurrence)
            )
        let wrote = false
        try {
            this.store.runInTransaction(() => {
                if (!this.store.sessions.setSessionLastNotify(
                    sessionId,
                    { ...signal, messageId: nextMessageId },
                    session.namespace
                )) {
                    return
                }
                wrote = true
                if (sameAtReplacement || leftoverDismissal) {
                    // Drop only the shared timestamp key so the replacement
                    // surfaces. Keep occurrence bindings for earlier same-`at`
                    // rows that still exist in the transcript (#2998).
                    if (!this.dropBlockedAckKey(
                        sessionId,
                        dismissedKey,
                        { retainOccurrenceBindings: true, publish: false }
                    )) {
                        throw new Error('notify replacement ack write failed')
                    }
                }
            })
        } catch {
            this.refreshSession(sessionId)
            return
        }
        if (!wrote) return
        this.applyLastNotifyToCache(session, signal)
        if (nextSourceKey) this.lastNotifySourceKeys.set(sessionId, nextSourceKey)
        else this.lastNotifySourceKeys.delete(sessionId)
        if (nextMessageId) this.lastNotifyMessageIds.set(sessionId, nextMessageId)
        else this.lastNotifyMessageIds.delete(sessionId)
    }

    /**
     * Rows that can identify a footer occurrence. The created_at index
     * fail-closes above 64 shared stamps (untimestamped imports), so an
     * empty result falls back to the retained transcript. Rewind already
     * pays that full read; dismiss is similarly rare (#2998).
     */
    private messagesForNotifyFooterRecovery(sessionId: string, at: number): StoredMessage[] {
        const byCreatedAt = this.store.messages.getMessagesByCreatedAt(sessionId, at)
        if (byCreatedAt.length > 0) return byCreatedAt
        return this.store.messages.getAllMessages(sessionId)
    }

    /** Recover the unique transcript row for this footer, or null if ambiguous. */
    private recoverNotifyMessageIdFromTranscript(
        sessionId: string,
        notify: { status: string; at: number; note: string | null },
        excludeMessageId?: string
    ): string | null {
        const messages = this.messagesForNotifyFooterRecovery(sessionId, notify.at)
        return findUniqueMatchingNotifyMessageId(
            messages,
            {
                status: notify.status,
                at: notify.at,
                note: notify.note
            },
            excludeMessageId
                ? { excludeMessageIds: new Set([excludeMessageId]) }
                : undefined
        )
    }

    /** Newest matching transcript row for the current projection (#2998). */
    private recoverCurrentNotifyMessageIdFromTranscript(
        sessionId: string,
        notify: { status: string; at: number; note: string | null },
        excludeMessageId?: string,
        receivedAt?: number | null
    ): string | null {
        const messages = this.messagesForNotifyFooterRecovery(sessionId, notify.at)
        return findCurrentMatchingNotifyMessageId(
            messages,
            {
                status: notify.status,
                at: notify.at,
                note: notify.note
            },
            {
                ...(excludeMessageId
                    ? { excludeMessageIds: new Set([excludeMessageId]) }
                    : {}),
                ...(receivedAt != null ? { receivedAt } : {})
            }
        )
    }

    /** Recover unclamped sourceKey from the transcript row matching this footer. */
    private recoverNotifySourceKeyFromTranscript(
        sessionId: string,
        notify: { status: string; at: number; note: string | null },
        excludeMessageId?: string,
        receivedAt?: number | null
    ): string | null {
        // Exact created_at match when the stamp is unique enough; otherwise
        // the retained transcript (#2967 / #2998).
        const recovered = this.messagesForNotifyFooterRecovery(sessionId, notify.at)
        const messages = receivedAt != null
            ? recovered.filter((message) => messageReceivedAt(message) === receivedAt)
            : recovered
        const footer = findMatchingNotifySummaryInMessages(
            messages,
            {
                status: notify.status,
                at: notify.at,
                note: notify.note
            },
            excludeMessageId
                ? { excludeMessageIds: new Set([excludeMessageId]) }
                : undefined
        )
        if (!footer) return null
        return notifyFooterSourceKey(footer)
    }

    /** Source key from one already-selected transcript row. */
    private recoverNotifySourceKeyFromMessage(
        sessionId: string,
        messageId: string,
        notify: { status: string; at: number; note: string | null }
    ): string | null {
        const message = this.store.messages.getMessageById(sessionId, messageId)
        if (!message) return null
        const footer = findMatchingNotifySummaryInMessages(
            [message],
            {
                status: notify.status,
                at: notify.at,
                note: notify.note
            }
        )
        if (!footer) return null
        return notifyFooterSourceKey(footer)
    }

    /**
     * Remove one acknowledgement key without clearing unrelated dismissals.
     * Used when a same-`at` footer replacement must not inherit a prior clear.
     */
    private dropBlockedAckKey(
        sessionId: string,
        key: string,
        options?: {
            retainOccurrenceBindings?: boolean
            survivingMessageIds?: ReadonlySet<string>
            publish?: boolean
        }
    ): boolean {
        return this.dropBlockedAckKeys(sessionId, [key], options)
    }

    /**
     * Drop several acknowledgement keys in one write and one broadcast.
     * A rewind that clears every visible footer used to emit a full session
     * per key and could exhaust the SSE in-flight budget (#2998).
     */
    private dropBlockedAckKeys(
        sessionId: string,
        keys: readonly string[],
        options?: {
            retainOccurrenceBindings?: boolean
            survivingMessageIds?: ReadonlySet<string>
            publish?: boolean
        }
    ): boolean {
        const session = this.sessions.get(sessionId)
        if (!session || keys.length === 0) return true
        const stored = this.store.sessions.getSessionByNamespace(sessionId, session.namespace)
        const existing = stored?.blockedAckKeys ?? []
        const dropKeys = new Set(keys)
        const notifyAts = new Set(
            keys
                .map((key) => /^notify:(\d+)$/.exec(key)?.[1])
                .filter((at): at is string => at != null)
                .map((at) => Number(at))
        )
        const retainBindings = options?.retainOccurrenceBindings === true
        const survivingMessageIds = options?.survivingMessageIds
        // Live same-at replacement keeps companion keys so a later rewind
        // can restore the earlier row. Rewind drops nfs always, and keeps
        // nfi only for rows that survived the truncate (#2998).
        const next = existing.filter((entry) => {
            if (dropKeys.has(entry)) return false
            for (const notifyAt of notifyAts) {
                const bindingPrefix = (!retainBindings || survivingMessageIds)
                    ? notifyFooterAckBindingPrefix(notifyAt)
                    : null
                const occurrencePrefix = !retainBindings
                    ? notifyFooterOccurrenceAckPrefix(notifyAt)
                    : null
                if (bindingPrefix && entry.startsWith(bindingPrefix)) return false
                if (retainBindings && survivingMessageIds) {
                    const decoded = decodeNotifyFooterOccurrenceAckKey(entry)
                    if (decoded && decoded.at === notifyAt) {
                        return survivingMessageIds.has(decoded.messageId)
                    }
                }
                if (occurrencePrefix && entry.startsWith(occurrencePrefix)) return false
            }
            return true
        })
        if (next.length === existing.length) return true
        if (next.length === 0) {
            if (!this.store.sessions.clearSessionBlockedAck(sessionId, session.namespace)) return false
            session.blockedAck = null
        } else {
            const at = stored?.blockedAckAt ?? Date.now()
            const reason = stored?.blockedAckReason ?? ''
            const livePendingKeys = new Set<string>()
            if (session.lastNotify) {
                livePendingKeys.add(notifyBlockerKey(session.lastNotify.at))
                const livePrefix = notifyFooterAckBindingPrefix(session.lastNotify.at)
                const liveOccurrencePrefix = notifyFooterOccurrenceAckPrefix(session.lastNotify.at)
                for (const entry of next) {
                    if (entry.startsWith(livePrefix) || entry.startsWith(liveOccurrencePrefix)) {
                        livePendingKeys.add(entry)
                    }
                }
            }
            for (const requestId of Object.keys(session.agentState?.requests ?? {})) {
                livePendingKeys.add(requestBlockerKey(requestId))
            }
            if (!this.store.sessions.setSessionBlockedAck(
                sessionId,
                { at, reason, keys: next, livePendingKeys },
                session.namespace
            )) {
                return false
            }
            const refreshed = this.store.sessions.getSessionByNamespace(sessionId, session.namespace)
            session.blockedAck = publishedSessionBlockedAck(refreshed, reason)
        }
        session.notifyUpdatedAt = this.readNotifyRevision(session)
        if (options?.publish === false) return true
        this.publisher.emit({ type: 'session-updated', sessionId: session.id, data: session })
        return true
    }

    /**
     * Put `notify:<at>` back when rewind restores a row whose occurrence
     * binding survived a same-timestamp replacement (#2998).
     */
    private restoreBlockedAckKey(
        sessionId: string,
        key: string,
        options?: { publish?: boolean }
    ): boolean {
        const session = this.sessions.get(sessionId)
        if (!session) return true
        const stored = this.store.sessions.getSessionByNamespace(sessionId, session.namespace)
        if (stored?.blockedAckAt == null) return true
        const existing = stored.blockedAckKeys ?? []
        if (existing.includes(key)) return true
        const keys = Array.from(new Set([...existing, key]))
        const livePendingKeys = new Set<string>()
        if (session.lastNotify) {
            livePendingKeys.add(notifyBlockerKey(session.lastNotify.at))
            const livePrefix = notifyFooterAckBindingPrefix(session.lastNotify.at)
            const liveOccurrencePrefix = notifyFooterOccurrenceAckPrefix(session.lastNotify.at)
            for (const entry of keys) {
                if (entry.startsWith(livePrefix) || entry.startsWith(liveOccurrencePrefix)) {
                    livePendingKeys.add(entry)
                }
            }
        }
        for (const requestId of Object.keys(session.agentState?.requests ?? {})) {
            livePendingKeys.add(requestBlockerKey(requestId))
        }
        if (!this.store.sessions.setSessionBlockedAck(
            sessionId,
            {
                at: stored.blockedAckAt,
                reason: stored.blockedAckReason ?? '',
                keys,
                livePendingKeys
            },
            session.namespace
        )) {
            return false
        }
        const refreshed = this.store.sessions.getSessionByNamespace(sessionId, session.namespace)
        session.blockedAck = publishedSessionBlockedAck(refreshed)
        session.notifyUpdatedAt = this.readNotifyRevision(session)
        if (options?.publish === false) return true
        this.publisher.emit({ type: 'session-updated', sessionId: session.id, data: session })
        return true
    }

    /** True when a restored rewind row is the dismissed occurrence. */
    private occurrenceBindingMatchesRestored(
        sessionId: string,
        restoredMessageId: string | null,
        occurrenceBindings: ReadonlyArray<{ at: number; messageId: string }>
    ): boolean {
        if (!restoredMessageId) return false
        if (occurrenceBindings.some((entry) => entry.messageId === restoredMessageId)) {
            return true
        }
        const restoredNative = notifyFooterNativeIdentity(
            this.store.messages.getMessageById(sessionId, restoredMessageId)
        )
        if (!restoredNative) return false
        return occurrenceBindings.some((entry) =>
            notifyFooterNativeIdentity(
                this.store.messages.getMessageById(sessionId, entry.messageId)
            ) === restoredNative
        )
    }

    /**
     * Record the operator's manual unblock (#1717). Returns the stored ack so
     * the caller can put the same values in the ledger event.
     *
     * @throws {BlockedAckMissingKeyError} when no key is supplied and the
     * session already has an existing keyed dismissal — see that class for
     * why this must reject rather than guess at the caller's intent.
     */
    setSessionBlockedAck(
        sessionId: string,
        reason: string,
        at: number = Date.now(),
        key?: string,
        observedNotifyUpdatedAt?: number
    ): {
        at: number
        reason: string
        keys?: string[] | null
    } | null {
        const session = this.sessions.get(sessionId) ?? this.refreshSession(sessionId)
        if (!session) return null
        if (key && !/^notify:\d+$/.test(key) && !key.startsWith('request:')) {
            throw new BlockedAckMissingKeyError(sessionId)
        }
        if (
            key?.startsWith('notify:')
            && (
                observedNotifyUpdatedAt == null
                || (session.notifyUpdatedAt ?? 0) !== observedNotifyUpdatedAt
            )
        ) {
            throw new BlockedAckStaleProjectionError(sessionId)
        }
        // Merge, never replace: dismissing a second prompt must not un-dismiss
        // the first. Deduped and bounded by the store.
        const existingKeys = this.store.sessions.getSessionByNamespace(sessionId, session.namespace)
            ?.blockedAckKeys ?? []
        // A reason-only call with no existing keys legitimately means the
        // old watermark semantics (dismiss everything up to `at`) — that
        // path is untouched below. But a reason-only call once keyed
        // dismissals already exist cannot be resolved by guessing: reusing
        // the stale key set silently keeps the ack in SCOPED mode, so a
        // genuinely new blocker (whose key is not in that set) stays
        // undismissed while the endpoint reports success (#1717 cold-review
        // round 37). Reject rather than silently reinterpret.
        if (!key && existingKeys.length > 0) {
            throw new BlockedAckMissingKeyError(sessionId)
        }
        // Watermark → keyed: when adding the first automatic footer key after
        // a keyless manual dismissal, preserve pending request dismissals the
        // watermark already covered so the web does not resurrect them.
        const preservedRequestKeys: string[] = []
        const watermarkAt = this.store.sessions.getSessionByNamespace(sessionId, session.namespace)
            ?.blockedAckAt ?? null
        if (key && existingKeys.length === 0 && watermarkAt != null) {
            // Match sessionSummary: absent createdAt falls back to updatedAt.
            const fallbackSince = session.updatedAt
            for (const [requestId, request] of Object.entries(session.agentState?.requests ?? {})) {
                const since = typeof request?.createdAt === 'number'
                    ? request.createdAt
                    : fallbackSince
                if (since <= watermarkAt) {
                    preservedRequestKeys.push(requestBlockerKey(requestId))
                }
            }
        }
        // Bind notify:<at> to status+sourceKey fingerprint when known so
        // rewind can tell same-`at` siblings apart (#2967 Major).
        const bindingKeys: string[] = []
        if (
            key
            && session.lastNotify
            && key === notifyBlockerKey(session.lastNotify.at)
        ) {
            const storedNotify = this.store.sessions.getSessionByNamespace(sessionId, session.namespace)
            const persistedMessageId = this.lastNotifyMessageIds.get(sessionId)
                ?? storedNotify?.lastNotifyMessageId
                ?? null
            const receivedAt = storedNotify?.lastNotifyReceivedAt
            // A persisted row id is enough to bind this dismissal. Falling
            // through to transcript recovery after a restart would decode an
            // over-cap import even though the occurrence is already known.
            const persistedRow = persistedMessageId
                ? this.store.messages.getMessageById(sessionId, persistedMessageId)
                : null
            const messageId = persistedRow ? persistedMessageId : null
            // Missing or dangling stored ids cannot establish the original
            // projected row. After a legacy merge the retained sibling can
            // be the sole receipt match and the derived winner even though
            // the operator dismissed a discarded footer. A fingerprint may
            // still bind when no row id was stored; a dangling id must not
            // recover a sibling (#2998).
            const sourceKey = this.lastNotifySourceKeys.get(sessionId)
                ?? (messageId
                    ? this.recoverNotifySourceKeyFromMessage(
                        sessionId,
                        messageId,
                        session.lastNotify
                    )
                    : (
                        persistedMessageId
                            ? null
                            : this.recoverNotifySourceKeyFromTranscript(
                                sessionId,
                                session.lastNotify,
                                undefined,
                                receivedAt
                            )
                    ))
            if (sourceKey) {
                bindingKeys.push(notifyFooterAckBindingKey(
                    session.lastNotify.at,
                    session.lastNotify.status,
                    sourceKey
                ))
            }
            if (messageId) {
                bindingKeys.push(notifyFooterOccurrenceAckKey(session.lastNotify.at, messageId))
            }
        }
        const keys = key
            ? Array.from(new Set([
                ...existingKeys,
                ...preservedRequestKeys,
                key,
                ...bindingKeys
            ]))
            : null
        // Keys the store's retention bound must never evict even if 64 newer
        // dismissals pile up: the current footer and every request the agent
        // is still parked on. Anything else is resolved or superseded and is
        // safe to drop first (cold-review round 21).
        const livePendingKeys = new Set<string>()
        if (session.lastNotify) {
            livePendingKeys.add(notifyBlockerKey(session.lastNotify.at))
            for (const entry of bindingKeys) livePendingKeys.add(entry)
            if (keys) {
                const livePrefix = notifyFooterAckBindingPrefix(session.lastNotify.at)
                const liveOccurrencePrefix = notifyFooterOccurrenceAckPrefix(session.lastNotify.at)
                for (const entry of keys) {
                    if (entry.startsWith(livePrefix) || entry.startsWith(liveOccurrencePrefix)) {
                        livePendingKeys.add(entry)
                    }
                }
            }
        }
        for (const requestId of Object.keys(session.agentState?.requests ?? {})) {
            livePendingKeys.add(requestBlockerKey(requestId))
        }
        if (!this.store.sessions.setSessionBlockedAck(
            sessionId,
            { at, reason, keys, livePendingKeys },
            session.namespace
        )) {
            return null
        }
        // Read the WHOLE acknowledgement back from the row, not just its
        // revision. SQLite bounds the key set; a long-lived session keeps
        // dismissal keys after their prompts resolve, so the 65th distinct
        // dismissal was trimmed to 64 in storage while the broadcast carried
        // all 65 — and the web rejected that session wholesale against the
        // 64-key schema limit, so other tabs silently missed the dismissal.
        // Publishing what was persisted keeps the wire inside its own schema
        // and keeps every tab agreeing with the row.
        const stored = this.store.sessions.getSessionByNamespace(sessionId, session.namespace)
        const published = publishedSessionBlockedAck(stored, reason)
        const ack = published
            ?? (stored?.blockedAckAt != null
                ? {
                    at: stored.blockedAckAt,
                    reason: stored.blockedAckReason ?? reason,
                    keys: clientVisibleBlockedAckKeys(stored.blockedAckKeys)
                }
                : { at, reason, keys: clientVisibleBlockedAckKeys(keys) })
        // In place + full-session emit, for the same reason as the notify
        // writes: refreshSession would discard in-memory runtime state.
        // Companion-only storage publishes null so an empty key list cannot
        // fall back to watermark semantics on other tabs.
        session.blockedAck = published
        // Read the revision BACK from the row rather than inventing one from
        // hub-now. SQLite versions the write using the blocker's observed
        // timestamp; broadcasting a now-based revision made a later refresh
        // look older than the SSE patch, and the browser rejected a dismissal
        // a merge had legitimately transferred.
        session.notifyUpdatedAt = this.readNotifyRevision(session)
        this.publisher.emit({ type: 'session-updated', sessionId: session.id, data: session })
        return ack
    }


    /**
     * Forget the stored footer — a new turn started, so the agent's last
     * self-report no longer describes the present.
     */
    /**
     * Replace the notify signal and its clear boundary in one write.
     *
     * Only for post-truncation reconciliation: after a rewind the retained
     * transcript is the truth, so this bypasses the monotonic and boundary
     * guards that protect the live path from out-of-order arrivals.
     */
    /**
     * True when the destination holds a blocker older than `ackAt` that its own
     * acknowledgement does not already cover — i.e. one a transferred watermark
     * would silence without the operator ever having seen it.
     */
    private hasUnacknowledgedBlockerBefore(
        stored: StoredSession,
        ackAt: number,
        namespace: string
    ): boolean {
        const ownAckAt = stored.blockedAckAt ?? null
        const covered = (at: number): boolean => ownAckAt !== null && at <= ownAckAt
        const notifyAt = stored.lastNotifyAt
        if (stored.lastNotifyStatus !== null && notifyAt !== null
            && notifyAt < ackAt && !covered(notifyAt)) {
            return true
        }
        const session = this.sessions.get(stored.id)
        const requests = session?.agentState?.requests
        if (!requests) return false
        for (const request of Object.values(requests)) {
            const since = typeof request.createdAt === 'number' ? request.createdAt : null
            if (since !== null && since < ackAt && !covered(since)) return true
        }
        return false
    }

    replaceNotifyAfterTruncate(
        sessionId: string,
        signal: { status: string; at: number; note: string | null; receivedAt?: number | null; messageId?: string | null } | null,
        boundaryAt: number = Date.now(),
        boundaryAuthorAt: number | null = null,
        options?: { publish?: boolean }
    ): void {
        const session = this.sessions.get(sessionId) ?? this.refreshSession(sessionId)
        if (!session) return
        const restoredMessageId = signal
            ? (signal.messageId !== undefined
                ? signal.messageId
                : this.recoverNotifyMessageIdFromTranscript(sessionId, signal))
            : null
        const persistedSignal = signal
            ? { ...signal, messageId: restoredMessageId }
            : null
        const previous = session.lastNotify
        let recovered: string | null = null
        try {
            this.store.runInTransaction(() => {
                if (!this.store.sessions.replaceNotifyAfterTruncate(
                    sessionId,
                    session.namespace,
                    persistedSignal,
                    boundaryAt,
                    boundaryAuthorAt
                )) {
                    throw new Error('notify rewind write failed')
                }
                if (!signal) {
                    // Rewind past the dismissed footer. `notify:<at>` must not
                    // survive to hide a later distinct footer at the same stamp.
                    const storedKeys = this.store.sessions.getSessionByNamespace(
                        sessionId,
                        session.namespace
                    )?.blockedAckKeys ?? []
                    const survivingMessageIds = new Set(
                        storedKeys
                            .map(decodeNotifyFooterOccurrenceAckKey)
                            .filter((entry): entry is { at: number; messageId: string } => entry != null)
                            .map((entry) => entry.messageId)
                            .filter((messageId) =>
                                this.store.messages.getMessageById(sessionId, messageId) != null
                            )
                    )
                    if (!this.dropBlockedAckKeys(
                        sessionId,
                        storedKeys.filter((key) => /^notify:\d+$/.test(key)),
                        {
                            retainOccurrenceBindings: true,
                            survivingMessageIds,
                            publish: false
                        }
                    )) {
                        throw new Error('notify rewind ack write failed')
                    }
                    return
                }
                // `notify:<at>` is shared across same-timestamp footers
                // (untimestamped imports). Drop when ownership of that key
                // cannot be tied to the restored wait: empty projection
                // (prompt cleared lastNotify), a different footer at the
                // same `at`, or a newer footer masking a same-at sibling
                // clear (A open + B cleared at T, then C at T2, rewind to A).
                // Occurrence bindings (`nfi:<at>:…`) decide when a restored
                // row is known. A text fingerprint cannot distinguish
                // identical same-`at` siblings, so an unbound dismissal
                // drops rather than hiding the restored footer (#2998).
                const key = notifyBlockerKey(signal.at)
                const storedKeys = this.store.sessions.getSessionByNamespace(
                    sessionId,
                    session.namespace
                )?.blockedAckKeys ?? []
                recovered = restoredMessageId
                    ? this.recoverNotifySourceKeyFromMessage(sessionId, restoredMessageId, {
                        status: signal.status,
                        at: signal.at,
                        note: signal.note
                    })
                    : this.recoverNotifySourceKeyFromTranscript(sessionId, {
                        status: signal.status,
                        at: signal.at,
                        note: signal.note
                    })
                const occurrenceBindings = storedKeys
                    .map(decodeNotifyFooterOccurrenceAckKey)
                    .filter((entry): entry is { at: number; messageId: string } =>
                        entry != null && entry.at === signal.at
                    )
                const survivingMessageIds = new Set(
                    occurrenceBindings
                        .map((entry) => entry.messageId)
                        .filter((messageId) =>
                            this.store.messages.getMessageById(sessionId, messageId) != null
                        )
                )
                const retainSurviving = {
                    retainOccurrenceBindings: true,
                    survivingMessageIds,
                    publish: false
                }
                const belongsToRestored = this.occurrenceBindingMatchesRestored(
                    sessionId,
                    restoredMessageId,
                    occurrenceBindings
                )
                let ackOk = true
                if (!storedKeys.includes(key) && belongsToRestored) {
                    ackOk = this.restoreBlockedAckKey(sessionId, key, { publish: false })
                } else if (storedKeys.includes(key)) {
                    const bindings = storedKeys
                        .map(decodeNotifyFooterAckBindingKey)
                        .filter((entry): entry is { at: number; fingerprint: string } =>
                            entry != null && entry.at === signal.at
                        )
                    if (occurrenceBindings.length > 0) {
                        if (!belongsToRestored) {
                            // Keep sibling occurrence bindings whose rows
                            // survived. A later rewind onto a dismissed
                            // same-`at` row still needs them (#2998).
                            ackOk = this.dropBlockedAckKey(sessionId, key, retainSurviving)
                        }
                    } else if (restoredMessageId != null) {
                        // A text fingerprint cannot tell identical same-`at`
                        // siblings apart. Preserve the dismissal only when a
                        // stored row binding names the restored occurrence.
                        ackOk = this.dropBlockedAckKey(sessionId, key, retainSurviving)
                    } else if (bindings.length > 0) {
                        const restoredFingerprint = recovered != null
                            ? notifyFooterAckFingerprint(signal.status, recovered)
                            : null
                        const fingerprintBelongs = restoredFingerprint != null
                            && bindings.some((entry) => entry.fingerprint === restoredFingerprint)
                        if (!fingerprintBelongs) {
                            ackOk = this.dropBlockedAckKey(sessionId, key, retainSurviving)
                        }
                    } else {
                        const sameProjectedFooter = !!previous
                            && previous.at === signal.at
                            && previous.status === signal.status
                            && (previous.note ?? null) === (signal.note ?? null)
                        const sameAtCollision = !!previous && previous.at === signal.at
                        if (!sameProjectedFooter && (!previous || sameAtCollision)) {
                            ackOk = this.dropBlockedAckKey(sessionId, key, { publish: false })
                        }
                    }
                }
                if (!ackOk) throw new Error('notify rewind ack write failed')
            })
        } catch (error) {
            // The transaction owner refreshes after commit or rollback.
            // Refreshing here would publish an outer rewind's uncommitted
            // metadata while a nested savepoint has already rolled back.
            throw error
        }
        // Rewind restores an earlier footer — drop any post-rewind sourceKey
        // (e.g. footer B) so replay of A cannot look like a replacement and
        // undo A's dismissal (#2967).
        this.lastNotifySourceKeys.delete(sessionId)
        this.lastNotifyMessageIds.delete(sessionId)
        if (recovered) this.lastNotifySourceKeys.set(sessionId, recovered)
        if (restoredMessageId) this.lastNotifyMessageIds.set(sessionId, restoredMessageId)
        if (options?.publish !== false) this.applyLastNotifyToCache(session, signal)
    }

    clearSessionLastNotify(sessionId: string, boundaryAt: number = Date.now()): void {
        const session = this.sessions.get(sessionId)
        if (!session) return
        // The boundary advances even when no footer is cached. A turn that
        // starts BEFORE the previous footer reaches the hub would otherwise
        // skip the write entirely, and that delayed pre-reply footer could
        // then arrive after the reply turn ended and be accepted — reviving a
        // blocker the operator had already answered.
        const cleared = this.store.sessions.clearSessionLastNotify(
            sessionId,
            session.namespace,
            boundaryAt
        )
        if (session.lastNotify && cleared) {
            this.lastNotifySourceKeys.delete(sessionId)
            this.lastNotifyMessageIds.delete(sessionId)
            this.applyLastNotifyToCache(session, null)
        } else if (cleared) {
            this.lastNotifySourceKeys.delete(sessionId)
            this.lastNotifyMessageIds.delete(sessionId)
            session.notifyUpdatedAt = this.readNotifyRevision(session)
        }
    }

    /**
     * Update `lastNotify` in place and broadcast the whole Session.
     *
     * Deliberately NOT `refreshSession`: that rebuilds from SQLite and would
     * discard in-memory runtime state, most damagingly the `updatedAt` bump
     * `markMessageQueued` / `applySessionPatch` just made in memory — the clear
     * runs on exactly those paths, so refreshing there broadcast a stale clock
     * and moved the session back down the list.
     *
     * A full Session rather than a SessionPatch because `SessionPatch` has no
     * `lastNotify` field; the web's full-session branch rebuilds the summary
     * via `toSessionSummary`, which does carry it.
     */
    private applyLastNotifyToCache(
        session: Session,
        signal: { status: string; at: number; note: string | null; sourceKey?: string | null } | null
    ): void {
        // Never put hub-only sourceKey on the Session wire/summary payload.
        session.lastNotify = signal
            ? { status: signal.status, at: signal.at, note: signal.note }
            : null
        // Bumped on every write INCLUDING a clear: without an ordering key a
        // delayed snapshot on the other SSE stream re-applies the pre-clear
        // state and the row flips back to blocked.
        //
        // Read BACK from the row, for the same reason the acknowledgement path
        // does. SQLite versions a clear off the *boundary* timestamp — which is
        // the answering message's clock, usually well in the past — so a
        // now-based revision invented here outruns the row. A merge clears the
        // footer, then transfers the dismissal, then re-emits from a refresh:
        // with a now-based revision that final, correct payload looked OLDER
        // than this patch and the browser rejected it, keeping the pre-merge
        // acknowledgement and re-blocking a row the operator had dismissed.
        session.notifyUpdatedAt = this.readNotifyRevision(session)
        this.publisher.emit({ type: 'session-updated', sessionId: session.id, data: session })
    }

    /**
     * Carry a dismissal from one session onto another (#1717).
     *
     * Public because more than one path merges sessions: the resume-id rotation
     * in `mergeSessionData`, and the Codex Desktop duplicate reconciliation,
     * which copies messages across and then deletes the source. That one did
     * not transfer the acknowledgement, so a dismissed footer copied into the
     * canonical session became its latest signal and showed up in Blocked
     * again — a dismissal the operator had already made, undone by a merge
     * they did not ask for. One implementation rather than two, because an
     * ack-merge rule duplicated is an ack-merge rule that drifts.
     */
    transferBlockedAck(
        fromSessionId: string,
        toSessionId: string,
        namespace: string,
        notifyKeyRemap?: ReadonlyMap<string, string>,
        // A caller committing this AFTER `fromSessionId` has already been
        // deleted (#1717 cold-review round 36) has nothing left to read
        // live — it must snapshot the source's ack before deletion and
        // pass it through here instead.
        sourceSnapshot?: { blockedAckAt: number | null; blockedAckKeys: string[] | null; blockedAckReason: string | null }
    ): void {
        const source = sourceSnapshot ?? this.store.sessions.getSessionByNamespace(fromSessionId, namespace)
        const sourceAckAt = source?.blockedAckAt ?? null
        if (!source || sourceAckAt === null) return
        const target = this.store.sessions.getSessionByNamespace(toSessionId, namespace)
        if (!target) return
        const targetAckAt = target.blockedAckAt ?? null
        // UNION the dismissal sets. Skipping the source entirely whenever the
        // destination had its own keyed acknowledgement meant each row having
        // dismissed a DIFFERENT request made the source's request block again
        // on the merged row — the merge unions the requests, so it has to
        // union what dismissed them.
        //
        // A source footer key is remapped to the SURVIVING occurrence's own
        // key first (#1717 cold-review round 25): an untimestamped Codex
        // footer can carry a different `createdAt` in two projections of the
        // same thread, so when the merge deduplicates it against an existing
        // canonical row, the raw source key no longer matches anything live
        // and the dismissal silently stops applying — the message-matching
        // caller (this function has no visibility into which row matched
        // which) is the only place that knows the remap.
        const remappedSourceKeys = (source.blockedAckKeys ?? [])
            .map((key) => notifyKeyRemap?.get(key) ?? key)
        const mergedKeys = Array.from(new Set([
            ...(target.blockedAckKeys ?? []),
            ...remappedSourceKeys
        ]))
        // Keyless acknowledgements (written before identities existed) still
        // carry across on the old watermark rule, so an upgrade does not
        // resurrect work the operator already dismissed.
        const transferKeyless = mergedKeys.length === 0
            && (targetAckAt === null || sourceAckAt > targetAckAt)
        if (mergedKeys.length === 0 && !transferKeyless) return
        const targetSession = this.sessions.get(toSessionId)
        const livePendingKeys = new Set<string>()
        if (targetSession?.lastNotify) {
            livePendingKeys.add(notifyBlockerKey(targetSession.lastNotify.at))
        }
        for (const requestId of Object.keys(targetSession?.agentState?.requests ?? {})) {
            livePendingKeys.add(requestBlockerKey(requestId))
        }
        this.store.sessions.setSessionBlockedAck(
            toSessionId,
            {
                at: Math.max(sourceAckAt, targetAckAt ?? 0),
                reason: (targetAckAt !== null && targetAckAt >= sourceAckAt)
                    ? (target.blockedAckReason ?? '')
                    : (source.blockedAckReason ?? ''),
                keys: mergedKeys.length > 0 ? mergedKeys : null,
                livePendingKeys
            },
            namespace
        )
    }

    /**
     * Did this delivered reply arrive after the footer it might answer (#1717)?
     *
     * Both sides are hub stamps: the reply's delivery time against the footer's
     * hub ARRIVAL. The footer's own timestamp is the runner's clock, and mixing
     * the two meant a runner running 30 seconds behind could have a merge or
     * rewind treat a turn's own initiating prompt as the answer to the footer
     * that turn ended on, removing a blocker still plainly visible in the
     * transcript. A position cannot serve either — see `messageReceivedAt`.
     */
    private replyAnswersFooter(reply: StoredMessage, footerReceivedAt: number): boolean {
        return operatorReplyDeliveredAt(reply) > footerReceivedAt
    }

    /**
     * The most recently delivered operator reply on a session, or null (#1717).
     *
     * Ordered by delivery time, which is the same key `replyAnswersFooter`
     * then compares against. Selecting on anything else let the two disagree:
     * a merge renumbers the destination's positions, so the highest `seq` is
     * not the latest reply, and the one picked as "latest" could be the one
     * that answers least. Scans every delivered row rather than a recency
     * window, because after a merge a bounded window can hold only destination
     * rows and miss the source reply that answered the blocker.
     */
    private latestDeliveredOperatorReply(sessionId: string): StoredMessage | null {
        let newest: StoredMessage | null = null
        for (const message of this.store.messages.getInvokedMessages(sessionId)) {
            if (!isDeliveredOperatorReply(message)) continue
            // Selected by the same key `replyAnswersFooter` then compares, and
            // by the same rule the transcript derivation uses — the two having
            // their own copies is how the merge path kept comparing a LOCAL
            // reply's runner clock against a footer's hub arrival (#1717).
            if (newest === null
                || operatorReplyDeliveredAt(message) > operatorReplyDeliveredAt(newest)) {
                newest = message
            }
        }
        return newest
    }

    /**
     * The notify revision as SQLite computed it — the single source of truth.
     *
     * Every in-memory broadcast must carry the row's value, or two independent
     * counters drift and the browser's ordering guard starts rejecting good
     * payloads. Falls back to a local bump only if the row vanished mid-merge.
     */
    private readNotifyRevision(session: Session): number {
        return this.store.sessions
            .getSessionByNamespace(session.id, session.namespace)?.lastNotifyUpdatedAt
            ?? ((session.notifyUpdatedAt ?? 0) + 1)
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
                thinking: session.thinking,
                thinkingAt: session.thinkingAt,
                thinkingRevision: session.thinkingRevision,
                hubGeneration: this.hubGeneration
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
        if (patch.thinking !== undefined || patch.thinkingConfirmed !== undefined) {
            this.bumpThinkingRevision(session)
        }
        if (patch.thinking !== undefined) session.thinking = patch.thinking
        if (patch.thinkingConfirmed !== undefined) {
            session.thinkingConfirmed = patch.thinkingConfirmed
        } else if (patch.thinking) {
            // No existing caller of this generic patch path sends
            // `thinkingConfirmed` explicitly, so without this a session
            // queued via `markMessageQueued` (thinkingConfirmed: false) and
            // then genuinely confirmed ONLY through this path — never through
            // `handleSessionAlive` — would stay unconfirmed forever. Same
            // maintenance exemption as the clear below (#1717 cold-review
            // round 23): a caller that never learned about this field must
            // not confirm a maintenance turn either.
            if (!wasThinking && this.maintenanceTurnSessionIds.has(session.id)) {
                this.activeMaintenanceTurnSessionIds.add(session.id)
            }
            session.thinkingConfirmed = !this.activeMaintenanceTurnSessionIds.has(session.id)
        }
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
        }
        if (patch.agentState !== undefined) {
            session.agentState = patch.agentState.value
            session.agentStateVersion = patch.agentState.version
        }
        if (patch.thinking === false) {
            this.forgetInterruptedTurn(session.id)
            this.activeMaintenanceTurnSessionIds.delete(session.id)
        }
        this.recordTurn(session, wasThinking, Date.now(), 'patch', 'idle')

        // #1717: last, because clearing re-seats the cached Session object and
        // would strand the in-place mutations above.
        if (!wasThinking && session.thinking) {
            // …unless this turn is maintenance. OpenCode can reach an idle
            // session with a scheduled /compact and then send thinking=true
            // before compaction starts: the maintenance acknowledgement
            // correctly preserved the footer, and this keepalive deleted it
            // anyway — so when compaction ended without a new status summary
            // the session stayed out of Blocked with nothing having answered
            // it. A turn the operator did not prompt does not invalidate the
            // agent's last self-report. Consumed once, so the NEXT genuine
            // prompt turn clears normally (#1717).
            if (!this.maintenanceTurnSessionIds.delete(session.id)) {
                this.clearSessionLastNotify(session.id)
            }
        }

        return true
    }

    // Monotonic, not wall-clock (#1717 cold-review round 27): `thinkingAt` is
    // the CLI's own clamped alive-report time, so two transitions processed
    // within the same clamped-to-"now" millisecond — a reconnect replaying
    // buffered ticks, clock skew, plain bad luck — can carry the identical
    // value, defeating a strict `>` ordering check on it. This counter
    // cannot collide: every call increments it regardless of what wall-clock
    // time reads.
    private bumpThinkingRevision(session: Session): void {
        session.thinkingRevision = (session.thinkingRevision ?? 0) + 1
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
    }): void {
        const t = clampAliveTime(payload.time)
        if (!t) return

        const session = this.sessions.get(payload.sid) ?? this.refreshSession(payload.sid)
        if (!session) return

        const wasActive = session.active
        const wasThinking = session.thinking
        const previousActiveTurnStartedAt = session.activeTurnStartedAt
        const previousThinkingConfirmed = session.thinkingConfirmed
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
        session.thinking = requestedThinking || preserveQueuedThinking
        session.thinkingAt = t
        this.bumpThinkingRevision(session)
        // A rising edge within a maintenance turn's one-shot exemption window
        // stays marked for the turn's whole duration, not just this tick —
        // OpenCode's /compact can report `thinking: true` more than once
        // while it runs, and `maintenanceTurnSessionIds` itself is consumed
        // (deleted) on the first tick below (#1717 cold-review round 23).
        if (!wasThinking && session.thinking && this.maintenanceTurnSessionIds.has(session.id)) {
            this.activeMaintenanceTurnSessionIds.add(session.id)
        }
        // The CLI's OWN report, not the hub's queue-grace override, is what
        // confirms a turn actually started (#1717 cold-review round 22) —
        // UNLESS this is a maintenance turn: the clear-exemption below already
        // keeps the stored footer from being cleared for one, so confirming
        // it here hid the footer anyway, and ending compaction made the SAME
        // unanswered blocker look newly arrived (#1717 cold-review round 23).
        if (requestedThinking) {
            // Queued hub prompts open as hub_prompt; CLI confirmation flips
            // thinkingConfirmed without a separate schema column (peer
            // confirmed_at deferred with peer auto-clear — #2992).
            session.thinkingConfirmed = !this.activeMaintenanceTurnSessionIds.has(session.id)
        }
        if (!requestedThinking && preserveQueuedThinking && hasUnconsumedPrompt) {
            session.activeTurnStartedAt = hubNow
        } else if (wasThinking && !session.thinking) {
            session.activeTurnStartedAt = null
            this.activeMaintenanceTurnSessionIds.delete(session.id)
        }
        if (requestedThinking || pendingThinkingUntil <= hubNow) {
            this.pendingThinkingUntilBySessionId.delete(session.id)
        }
        // The agent says it's idle: whatever it does next is a new turn.
        if (!requestedThinking) this.forgetInterruptedTurn(session.id)
        const resumedInterruptedTurn = this.recordTurn(session, wasThinking, hubNow, 'agent', 'idle')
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
        const thinkingConfirmedChanged = previousThinkingConfirmed !== session.thinkingConfirmed
        const shouldBroadcast = (!wasActive && session.active)
            || (wasThinking !== session.thinking)
            || turnBoundaryChanged
            || thinkingConfirmedChanged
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
                    thinkingAt: session.thinkingAt,
                    thinkingRevision: session.thinkingRevision,
                    hubGeneration: this.hubGeneration,
                    thinkingConfirmed: session.thinkingConfirmed,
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

        // #1717: a new turn invalidates the agent's last self-report — whatever
        // it said it was blocked on, it is now working. Done last because
        // `clearSessionLastNotify` re-seats the cached Session object, which
        // would strand the in-place mutations above.
        if (
            !wasThinking && session.thinking
            // The agent resuming a turn a hub restart left open is not a
            // NEW turn (#1717 cold-review round 32) — `recordTurn` just
            // above already recognized this exact rising edge as that
            // resume, not a fresh prompt, so nothing it reports should
            // invalidate whatever the session reported before the restart.
            && !resumedInterruptedTurn
        ) {
            // Same maintenance exemption as `applySessionPatch`: whichever
            // rising edge arrives first consumes the mark, so one maintenance
            // turn is protected and the next genuine prompt clears (#1717).
            if (!this.maintenanceTurnSessionIds.delete(session.id)) {
                this.clearSessionLastNotify(session.id)
            }
        }
    }

    /**
     * The next turn on this session is maintenance, not an answer (#1717).
     *
     * Set when the CLI acknowledges consuming a command rather than
     * delivering a prompt — OpenCode's /compact does this at dequeue time.
     * Consumed by the next thinking rising edge, so it protects exactly that
     * one turn and a genuine prompt afterwards still clears the footer.
     */
    markMaintenanceTurn(sessionId: string): void {
        const session = this.sessions.get(sessionId)
        // Sending a command like /compact through the ordinary queue path
        // (`markMessageQueued`) already flips `thinking` true, with no
        // rising edge left for the usual one-shot-mark consumption to catch
        // once this CLI acknowledgement arrives after it. Mark the turn as
        // maintenance immediately in that case and retroactively
        // un-confirm, or the next keepalive confirms the turn and hides the
        // footer the maintenance exemption exists to protect (#1717
        // cold-review round 24).
        if (session?.thinking) {
            this.activeMaintenanceTurnSessionIds.add(sessionId)
            session.thinkingConfirmed = false
            this.bumpThinkingRevision(session)
            return
        }
        this.maintenanceTurnSessionIds.add(sessionId)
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
        this.bumpThinkingRevision(session)
        if (!wasThinking) {
            session.activeTurnStartedAt = activeTurnStartedAt
            // This turn has only been QUEUED, not confirmed by the CLI — a
            // cancel before delivery never reaches a running agent at all
            // (#1717 cold-review round 22). Only stamped on the transition
            // into thinking: a reply queued mid-turn must not demote an
            // already-confirmed turn back to unconfirmed.
            session.thinkingConfirmed = false
                    }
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
                    thinkingAt: session.thinkingAt,
                    thinkingRevision: session.thinkingRevision,
                    hubGeneration: this.hubGeneration,
                    thinkingConfirmed: session.thinkingConfirmed,
                    activeTurnStartedAt: session.activeTurnStartedAt,
                    updatedAt: session.updatedAt
                } satisfies SessionPatch
            })
        }

        // #1717: the clear lives on CONFIRMED delivery
        // (`clearSessionLastNotifyOnDelivery`), not here. Queueing is
        // optimistic: an idempotent retry of an already-consumed message
        // reuses its row and starts no turn, and a prompt can be cancelled
        // before the agent ever sees it — both erased a live blocker from
        // here. The boundary still advances so a delayed footer cannot slip
        // in behind the reply.
        // The boundary is NOT advanced here any more. Queueing is optimistic:
        // a reply cancelled before delivery would otherwise leave a boundary
        // that rejects a footer the agent generated before the send, and the
        // unanswered blocker never reappears. Both the clear and the boundary
        // now move together on confirmed delivery.
    }

    /**
     * Persists a change of `thinking` as the start or end of a turn, so how
     * long agents worked survives a hub restart. Never throws: losing a turn
     * row must not break the keepalive path.
     *
     * Returns whether THIS transition was recognized as the agent resuming
     * a turn a hub restart left open, rather than starting a new one
     * (#1717 cold-review round 32) — callers that clear the session's
     * self-report on a rising edge need this: a turn resuming is not a
     * new turn, so nothing it already reported is invalidated by it.
     */
    private recordTurn(
        session: Session,
        wasThinking: boolean,
        at: number,
        trigger: SessionTurnTrigger,
        reason: SessionTurnEndReason
    ): boolean {
        if (wasThinking === session.thinking) return false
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
                return resumed
            }
            this.store.turns.close(session.id, at, reason)
        } catch (error) {
            console.warn('[SessionCache] Failed to record turn', { sessionId: session.id, error })
        }
        return false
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

    setBackgroundTasks(sessionId: string, tasks: BackgroundTask[]): void {
        const session = this.sessions.get(sessionId)
        if (!session) return
        const current = session.backgroundTasks ?? []
        if (tasks.length === current.length && tasks.every((task, index) =>
            task.id === current[index]?.id
            && task.description === current[index]?.description
            && task.callId === current[index]?.callId
        )) return

        session.backgroundTasks = tasks
        session.backgroundTaskCount = tasks.length
        this.recordAgentProgress(sessionId)
        this.publisher.emit({
            type: 'session-updated',
            sessionId,
            data: { backgroundTaskCount: tasks.length, backgroundTasks: tasks } satisfies SessionPatch
        })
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
     * transient work state.
     */
    noteDerivedWork(sessionId: string, open: boolean): void {
        const session = this.sessions.get(sessionId)
        if (!session) return
        if ((session.derivedToolWork ?? false) === open) return
        session.derivedToolWork = open
        this.publisher.emit({
            type: 'session-updated',
            sessionId,
            data: { derivedToolWork: open } satisfies SessionPatch
        })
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
        this.bumpThinkingRevision(session)
        session.activeTurnStartedAt = null
        this.recordTurn(session, wasThinking, t, 'agent', 'session_end')
        session.backgroundTaskCount = 0
        session.backgroundTasks = []
        session.derivedToolWork = false
        this.pendingThinkingUntilBySessionId.delete(session.id)
        this.activeMaintenanceTurnSessionIds.delete(session.id)

        this.publisher.emit({
            type: 'session-updated',
            sessionId: session.id,
            data: {
                active: false,
                activeAt: session.activeAt,
                thinking: false,
                thinkingAt: session.thinkingAt,
                thinkingRevision: session.thinkingRevision,
                hubGeneration: this.hubGeneration,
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
            this.bumpThinkingRevision(session)
            session.activeTurnStartedAt = null
            // The keepalive died, not the tasks: reset the transient work
            // state like handleSessionEnd does, or a session that expired
            // mid-background-work keeps its stale backgroundTaskCount (and
            // derived flag) forever — the row would render "waiting" for
            // hours after the process was gone.
            session.backgroundTaskCount = 0
            session.backgroundTasks = []
            session.derivedToolWork = false
            // The last keepalive is the last time the agent was known to be working.
            this.recordTurn(session, wasThinking, session.activeAt, 'agent', 'expired')
            this.pendingThinkingUntilBySessionId.delete(session.id)
            this.activeMaintenanceTurnSessionIds.delete(session.id)
            expired.push(session.id)
            this.publisher.emit({
                type: 'session-updated',
                sessionId: session.id,
                data: {
                    active: false,
                    thinking: false,
                    thinkingRevision: session.thinkingRevision,
                    hubGeneration: this.hubGeneration,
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
        this.activeMaintenanceTurnSessionIds.delete(sessionId)
        this.agentProgressAtBySessionId.delete(sessionId)
        this.attachedJobEmitVersion.delete(sessionId)
        this.lastNotifySourceKeys.delete(sessionId)
        this.lastNotifyMessageIds.delete(sessionId)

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

    /**
     * A raw-id merge must revalidate the identity that was live when the
     * merge started. The job redirect write may be newer than the stored
     * identity, so keep the live identity while taking the redirect fields
     * from the store.
     */
    private buildMergeMetadataOverride(
        sessionId: string,
        namespace: string
    ): { value: NonNullable<Session['metadata']>; version: number } | undefined {
        const session = this.sessions.get(sessionId)
        const stored = this.store.sessions.getSessionByNamespace(sessionId, namespace)
        if (!session?.metadata || !stored) return undefined

        const parsed = MetadataSchema.safeParse(stored.metadata)
        if (!parsed.success) return undefined

        const metadata = { ...session.metadata }
        const storedMetadata = parsed.data
        if (storedMetadata.jobsAcceptedFromSessionIds !== undefined) {
            metadata.jobsAcceptedFromSessionIds = storedMetadata.jobsAcceptedFromSessionIds
        } else {
            delete metadata.jobsAcceptedFromSessionIds
        }
        if (storedMetadata.jobsTransferredToSessionId !== undefined) {
            metadata.jobsTransferredToSessionId = storedMetadata.jobsTransferredToSessionId
        } else {
            delete metadata.jobsTransferredToSessionId
        }
        if (storedMetadata.jobKeyRedirects !== undefined) {
            metadata.jobKeyRedirects = storedMetadata.jobKeyRedirects
        } else {
            delete metadata.jobKeyRedirects
        }

        return {
            value: metadata,
            version: Math.max(session.metadataVersion, stored.metadataVersion)
        }
    }

    async mergeSessions(
        oldSessionId: string,
        newSessionId: string,
        namespace: string,
        identityGuard?: SessionMergeIdentityGuard
    ): Promise<void> {
        await this.mergeSessionData(oldSessionId, newSessionId, namespace, {
            deleteOldSession: true,
            identityGuard
        })
    }

    async mergeSessionHistory(
        oldSessionId: string,
        newSessionId: string,
        namespace: string,
        options: { mergeAgentState?: boolean; identityGuard?: SessionMergeIdentityGuard } = {}
    ): Promise<void> {
        await this.mergeSessionData(oldSessionId, newSessionId, namespace, {
            deleteOldSession: false,
            mergeAgentState: options.mergeAgentState ?? true,
            identityGuard: options.identityGuard
        })
    }

    private async mergeSessionData(
        oldSessionId: string,
        newSessionId: string,
        namespace: string,
        options: { deleteOldSession: boolean; mergeAgentState?: boolean; identityGuard?: SessionMergeIdentityGuard }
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
        const dshMergeGuard: SessionMergeGuard | null = sourceDshIdentity && targetDshIdentity
            && sourceDshIdentity.machineId === targetDshIdentity.machineId
            && sourceDshIdentity.sessionId === targetDshIdentity.sessionId
            ? {
                sourceWasActive: this.sessions.get(oldSessionId)?.active ?? false,
                matchesIdentity: (metadata) => matchesConfirmedDshIdentity(metadata, sourceDshIdentity)
            }
            : null
        const rawIdentityGuard = options.identityGuard
        const mergeGuard: SessionMergeGuard | null = rawIdentityGuard
            ? {
                sourceWasActive: rawIdentityGuard.sourceWasActive,
                matchesIdentity: (metadata) => isSameNativeIdDedupIdentity(
                    resolveNativeIdDedupIdentity(metadata),
                    rawIdentityGuard.plannedIdentity
                )
            }
            : dshMergeGuard

        if (!mergeGuard) {
            return this.mergeUnguardedSessionData(oldSessionId, newSessionId, namespace, options)
        }

        // Stage files before the ownership commit. Once the guard has been
        // revalidated, no await runs until SQLite has committed every row move.
        const stagedAttachments = await this.stageScratchlistAttachments(oldSessionId, newSessionId, namespace)
        if (!this.mergeGuardStillHolds(mergeGuard, oldSessionId, newSessionId)) {
            await this.restoreStagedScratchlistAttachments(
                stagedAttachments,
                oldSessionId,
                newSessionId,
                namespace
            )
            return
        }

        // Snapshot before transfer: if newSessionId previously redirected its
        // jobs to oldSessionId (A→B history, then B→A reclaim), clear that
        // stale outgoing pointer so the reclaimed owner resolves to itself.
        const targetWasRedirectedToSource =
            this.resolveAttachedJobSessionId(newSessionId, namespace) === oldSessionId
        let commit: {
            movedMessages: { moved: number; oldMaxSeq: number; newMaxSeq: number }
            movedScratchlist: { moved: number; collided: number }
            movedJobs: TransferSessionJobsResult
            sourceSnapshot: StoredSession | null
            targetSnapshot: StoredSession | null
            sourceMetadataOverride: { value: NonNullable<Session['metadata']>; version: number } | undefined
            targetMetadataOverride: { value: NonNullable<Session['metadata']>; version: number } | undefined
            groupSessionIds: string[]
            applyNotifyCacheUpdate: (() => void) | undefined
        } | null
        try {
            commit = this.store.runInTransaction(() => {
                if (!this.stagedScratchlistAttachmentsStillMatch(stagedAttachments, oldSessionId, newSessionId)) {
                    return null
                }
                const movedMessages = this.store.messages.mergeSessionMessages(oldSessionId, newSessionId)
                // mergeSessions deletes the source. mergeSessionHistory keeps it alive
                // with the original socket, so its notify chain must stay on that id.
                if (options.deleteOldSession) {
                    this.store.workGraph.reassignNotifySession(namespace, oldSessionId, newSessionId)
                }
                if (movedMessages.moved > 0) {
                    this.store.usage.transferSession(oldSessionId, newSessionId)
                }

                // tiann/hapi#920: transfer scratchlist rows BEFORE the
                // deleteSession() call below fires `ON DELETE CASCADE` on
                // `session_scratchlist.session_id`. Without this step every
                // dedup (#448 agent-id collision) and every resume-of-inactive
                // path (`syncEngine.resumeSession` -> here) silently destroys
                // the operator's per-session notes, contradicting the v2.0
                // promise that scratchlist survives reloads.
                const movedScratchlist = this.store.scratchlist.transfer(oldSessionId, newSessionId)
                const movedJobs = this.persistAttachedJobRedirects(
                    oldSessionId,
                    newSessionId,
                    namespace,
                    targetWasRedirectedToSource
                )
                const sourceMetadataOverride = options.identityGuard
                    ? this.buildMergeMetadataOverride(oldSessionId, namespace)
                    : undefined
                const targetMetadataOverride = options.identityGuard
                    ? this.buildMergeMetadataOverride(newSessionId, namespace)
                    : undefined
                const sourceSnapshot = this.store.sessions.getSessionByNamespace(oldSessionId, namespace)
                const targetSnapshot = this.store.sessions.getSessionByNamespace(newSessionId, namespace)
                // The staged files already live under the target's directory. Move
                // their rows and attachment paths in the same ownership transaction.
                if (movedScratchlist.moved > 0) {
                    for (const staged of stagedAttachments.moved) {
                        const entry = this.store.scratchlist.get(newSessionId, staged.entryId)
                        if (!entry) continue
                        if (staged.attachments.some((att, i) => att.path !== entry.attachments[i]?.path)) {
                            this.store.scratchlist.update(newSessionId, staged.entryId, { attachments: staged.attachments })
                        }
                    }
                }

                const groupSessionIds = this.transferSessionMetadataAndGroup(
                    oldSessionId,
                    newSessionId,
                    namespace,
                    options.deleteOldSession
                )
                const applyNotifyCacheUpdate = this.transferMergedSessionFields(
                    oldSessionId,
                    newSessionId,
                    namespace,
                    oldStored,
                    newStored,
                    options
                )

                if (options.deleteOldSession) {
                    // Deleting the row cascades to its turns; they're the new row's history now.
                    this.store.turns.transferSession(oldSessionId, newSessionId)
                    // Write the redirect before the row disappears so a concurrent
                    // lookup of the old id never observes "neither row nor redirect".
                    this.store.sessionRedirects.record(oldSessionId, newSessionId, namespace)
                    const deleted = this.store.sessions.deleteSession(oldSessionId, namespace)
                    if (!deleted) {
                        throw new Error('Failed to delete old session during merge')
                    }
                    // So do the receipts waiting on it, or on a session that messaged it.
                    this.store.sessionReceipts.transfer(oldSessionId, newSessionId)
                }

                return {
                    movedMessages,
                    movedScratchlist,
                    movedJobs,
                    sourceSnapshot,
                    targetSnapshot,
                    sourceMetadataOverride,
                    targetMetadataOverride,
                    groupSessionIds,
                    applyNotifyCacheUpdate
                }
            })
        } catch (error) {
            try {
                await this.restoreStagedScratchlistAttachments(
                    stagedAttachments,
                    oldSessionId,
                    newSessionId,
                    namespace
                )
            } catch (restoreError) {
                console.warn('[SessionCache] Failed to restore staged scratchlist attachments', {
                    error: restoreError,
                    sessionId: oldSessionId
                })
            }
            throw error
        }
        if (commit === null) {
            await this.restoreStagedScratchlistAttachments(
                stagedAttachments,
                oldSessionId,
                newSessionId,
                namespace
            )
            return
        }

        const {
            movedMessages,
            movedScratchlist,
            movedJobs,
            sourceSnapshot,
            targetSnapshot,
            sourceMetadataOverride,
            targetMetadataOverride,
            groupSessionIds,
            applyNotifyCacheUpdate
        } = commit

        this.syncReadState(newSessionId)
        if (!options.deleteOldSession) this.syncReadState(oldSessionId)
        if (movedMessages.moved > 0) {
            if (!options.deleteOldSession) {
                this.publisher.emit({ type: 'messages-invalidated', sessionId: oldSessionId, namespace })
            }
            this.publisher.emit({ type: 'messages-invalidated', sessionId: newSessionId, namespace })
        }

        // Publish the same intermediate cached states as the successful merge,
        // using snapshots taken before the later metadata and session writes.
        if (!options.deleteOldSession && sourceSnapshot) {
            this.refreshSession(oldSessionId, sourceMetadataOverride, sourceSnapshot)
        }
        this.refreshSession(newSessionId, targetMetadataOverride, targetSnapshot ?? undefined)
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
            this.emitScratchlistChanged(newSessionId)
        }
        if (!options.deleteOldSession && (movedScratchlist.moved > 0 || movedScratchlist.collided > 0)) {
            // A collision still removes the source row's losing entry.
            this.emitScratchlistChanged(oldSessionId)
        }
        for (const sessionId of groupSessionIds) {
            this.refreshSession(sessionId)
        }
        applyNotifyCacheUpdate?.()

        if (options.deleteOldSession) {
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
            // Footer key may already have moved to the destination; always
            // drop the source entry so deleted-session text does not linger.
            this.lastNotifySourceKeys.delete(oldSessionId)
            this.hooks.onSessionMergedAway?.(oldSessionId, newSessionId)
        } else {
            this.refreshSession(oldSessionId)
        }

        const refreshed = this.refreshSession(newSessionId)
        if (refreshed) {
            this.publisher.emit({ type: 'session-updated', sessionId: newSessionId, data: refreshed })
        }

        if (movedScratchlist.moved > 0 || movedScratchlist.collided > 0) {
            // Ownership is committed. A cleanup failure can leave only orphan files.
            try {
                await this.deleteScratchlistAttachmentDir(namespace, oldSessionId)
            } catch (error) {
                console.warn('[SessionCache] Failed to delete merged scratchlist attachments', {
                    error,
                    sessionId: oldSessionId
                })
            }
        }
    }

    private transferSessionMetadataAndGroup(
        oldSessionId: string,
        newSessionId: string,
        namespace: string,
        deleteOldSession: boolean
    ): string[] {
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
                { touchUpdatedAt: false, inheritTitleLockFrom: deleteOldSession ? oldSessionId : undefined }
            )
            if (result.result === 'success') { metadataTransferred = true; break }
            if (result.result === 'error') break
        }
        if (!metadataTransferred) throw new Error('Failed to preserve session metadata during merge')
        return deleteOldSession
            ? this.transferGroupMembership(oldSessionId, newSessionId, namespace)
            : []
    }

    /** Preserve the incremental merge ordering for callers without an identity guard. */
    private async mergeUnguardedSessionData(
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

        for (const sessionId of this.transferSessionMetadataAndGroup(
            oldSessionId,
            newSessionId,
            namespace,
            options.deleteOldSession
        )) {
            this.refreshSession(sessionId)
        }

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

        this.transferMergedSessionFields(
            oldSessionId,
            newSessionId,
            namespace,
            oldStored,
            newStored,
            options
        )?.()

        if (options.deleteOldSession) {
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
            // Footer key may already have moved to the destination; always
            // drop the source entry so deleted-session text does not linger.
            this.lastNotifySourceKeys.delete(oldSessionId)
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

    private transferMergedSessionFields(
        oldSessionId: string,
        newSessionId: string,
        namespace: string,
        oldStored: StoredSession,
        newStored: StoredSession,
        options: { deleteOldSession: boolean; mergeAgentState?: boolean; identityGuard?: SessionMergeIdentityGuard }
    ): (() => void) | undefined {
        let applyNotifyCacheUpdate: (() => void) | undefined

        // Merge from the *latest* target metadata (not the pre-transfer snapshot).
        // recordJobKeyRedirects already wrote onto the target; rebuilding from
        // stale newStored.metadata would drop jobKeyRedirects whenever the
        // source contributes name/summary/path/etc. Recomputing per attempt also
        // picks up a newer lastModelError that landed on newSessionId between the
        // initial read and this write (version-mismatch retry).
        for (let attempt = 0; attempt < 2; attempt += 1) {
            const latest = this.store.sessions.getSessionByNamespace(newSessionId, namespace)
            if (!latest) break
            const mergedMetadata = this.mergeSessionMetadata(oldStored.metadata, latest.metadata)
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

        // #1717: the acknowledgement has to follow the requests it silences.
        // The merge above moves the source's pending requests onto the target
        // with their original `createdAt`, so without the watermark a prompt
        // the operator already dismissed reads as newer-than-nothing and goes
        // straight back to blocking. Keep the later of the two acks, so a
        // genuinely newer request on either side still blocks.
        // The acknowledgement now carries the identity of the blocker it
        // covered, so a merge can transfer it without it swallowing anything
        // else: a destination ack cannot hide an incoming source footer, and a
        // source ack cannot hide an unanswered destination prompt. That is what
        // the previous timestamp-only watermark could not express, and why a
        // one-directional guard here was never going to be enough.
        //
        // Keyless acks (written before the identity existed) keep the old
        // watermark semantics, so the later of the two still wins for them.
        this.transferBlockedAck(oldSessionId, newSessionId, namespace)

        // The footer has to follow its transcript. `mergeSessionMessages` moves
        // the blocked turn onto the destination but replays no `message-added`,
        // so nothing re-derives the signal there — the conversation would keep
        // the unanswered footer in its history while dropping out of the
        // Blocked section entirely. Newest wins, matching the monotonic rule
        // the live writes use.
        // A source with NO footer is not "nothing to say": it may hold a
        // delivered reply that answered its own footer and, once merged, also
        // answers the destination's older one. Skipping reconciliation there
        // left the destination showing a blocker the combined transcript
        // answers.
        if (oldStored.lastNotifyStatus === null || oldStored.lastNotifyAt === null) {
            const target = this.store.sessions.getSessionByNamespace(newSessionId, namespace)
            const targetAt = target?.lastNotifyAt ?? null
            if (target && target.lastNotifyStatus !== null && targetAt !== null) {
                const newest = this.latestDeliveredOperatorReply(newSessionId)
                // Measured against the footer's HUB ARRIVAL, not its runner
                // timestamp and not a position: after the merge renumbering,
                // an EARLIER destination reply sits above every source row and
                // read as proof it had answered a later source footer.
                const targetReceivedAt = target.lastNotifyReceivedAt ?? targetAt
                if (newest !== null && this.replyAnswersFooter(newest, targetReceivedAt)) {
                    const cleared = this.store.sessions.clearSessionLastNotify(
                        newSessionId,
                        namespace,
                        operatorReplyDeliveredAt(newest)
                    )
                    if (cleared) {
                        applyNotifyCacheUpdate = () => {
                            const session = this.sessions.get(newSessionId)
                            if (!session) return
                            this.lastNotifySourceKeys.delete(newSessionId)
                            if (session.lastNotify) {
                                this.applyLastNotifyToCache(session, null)
                            } else {
                                session.notifyUpdatedAt = this.readNotifyRevision(session)
                            }
                        }
                    }
                }
            }
        }

        const oldNotifyAt = oldStored.lastNotifyAt
        if (oldStored.lastNotifyStatus !== null && oldNotifyAt !== null) {
            const latest = this.store.sessions.getSessionByNamespace(newSessionId, namespace)
            const targetNotifyAt = latest?.lastNotifyAt ?? null
            // A null on the destination is ambiguous: it can mean "never had a
            // footer", or "the operator already answered and markMessageQueued
            // cleared it". Copying in that second case resurrects a blocker
            // that was dealt with, so check the (already merged) transcript for
            // a delivered reply newer than the footer before carrying it over.
            // Mirrors the operator-reply boundary the startup backfill applies.
            const newestReply = this.latestDeliveredOperatorReply(newSessionId)
            const oldReceivedAt = oldStored.lastNotifyReceivedAt ?? oldNotifyAt
            const answeredSince = newestReply !== null
                && this.replyAnswersFooter(newestReply, oldReceivedAt)
            // Footer vs footer is a same-runner-clock comparison, so `at` is
            // the right key here even though the reply comparison above is not.
            if (latest && !answeredSince && (targetNotifyAt === null || oldNotifyAt > targetNotifyAt)) {
                const signal = {
                    status: oldStored.lastNotifyStatus,
                    at: oldNotifyAt,
                    note: oldStored.lastNotifyNote,
                    receivedAt: oldStored.lastNotifyReceivedAt,
                    messageId: oldStored.lastNotifyMessageId
                }
                if (this.store.sessions.setSessionLastNotify(newSessionId, signal, namespace)) {
                    const transferredSourceKey = this.lastNotifySourceKeys.get(oldSessionId) ?? null
                    applyNotifyCacheUpdate = () => {
                        const session = this.sessions.get(newSessionId)
                        if (session) this.applyLastNotifyToCache(session, signal)
                        // Dest may still cache a pre-merge footer identity —
                        // replace it with the transferred footer's key so a
                        // same-at replay cannot drop the moved dismissal (#2967).
                        this.lastNotifySourceKeys.delete(newSessionId)
                        if (transferredSourceKey) {
                            this.lastNotifySourceKeys.set(newSessionId, transferredSourceKey)
                        } else {
                            const recovered = this.recoverNotifySourceKeyFromTranscript(
                                newSessionId,
                                {
                                    status: signal.status,
                                    at: signal.at,
                                    note: signal.note
                                }
                            )
                            if (recovered) this.lastNotifySourceKeys.set(newSessionId, recovered)
                        }
                        this.lastNotifySourceKeys.delete(oldSessionId)
                    }
                }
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
        return applyNotifyCacheUpdate
    }

    /**
     * The identity a guarded merge planned for both rows, re-read from the
     * live cache: a reopen on either retained socket replaces its identity in
     * place while the merge waits on disk I/O.
     */
    private mergeGuardStillHolds(
        guard: SessionMergeGuard,
        oldSessionId: string,
        newSessionId: string
    ): boolean {
        const liveSource = this.sessions.get(oldSessionId)
        const liveTarget = this.sessions.get(newSessionId)
        if (!liveSource?.metadata || !liveTarget?.metadata) return false
        if (!guard.matchesIdentity(liveSource.metadata)) return false
        if (!guard.matchesIdentity(liveTarget.metadata)) return false
        if (liveSource.active !== guard.sourceWasActive) return false
        return true
    }

    /**
     * Move the donor's scratchlist attachment files to the target's directory
     * without moving the rows that own them. The rows are re-pointed only when
     * the ownership transaction commits; an aborted merge hands the files back.
     */
    private async stageScratchlistAttachments(
        oldSessionId: string,
        newSessionId: string,
        namespace: string
    ): Promise<StagedScratchlistAttachments> {
        const donorEntries = this.store.scratchlist
            .list(oldSessionId)
            .filter((entry) => entry.attachments.length > 0)
            .map((entry) => ({ entryId: entry.entryId, attachments: entry.attachments }))
        const staged: StagedScratchlistAttachments = {
            moved: [],
            donorEntries,
            collisionEntryIds: []
        }
        if (donorEntries.length === 0) return staged
        const { getHapiHomeDir, moveScratchlistAttachmentFilesForSession } = await import(
            '../scratchlistAttachments/storage'
        )
        const hapiHome = getHapiHomeDir()
        // The target's copy of a colliding entry wins; its file stays in the
        // donor's directory and is dropped together with it.
        const targetEntryIds = new Set(
            this.store.scratchlist.list(newSessionId).map((entry) => entry.entryId)
        )
        staged.collisionEntryIds = donorEntries
            .filter((entry) => targetEntryIds.has(entry.entryId))
            .map((entry) => entry.entryId)
        try {
            for (const entry of donorEntries) {
                if (targetEntryIds.has(entry.entryId)) continue
                const attachments = await moveScratchlistAttachmentFilesForSession(
                    hapiHome,
                    namespace,
                    oldSessionId,
                    newSessionId,
                    entry.attachments,
                )
                staged.moved.push({ entryId: entry.entryId, attachments })
            }
            return staged
        } catch (error) {
            try {
                await this.restoreStagedScratchlistAttachments(staged, oldSessionId, newSessionId, namespace)
            } catch (restoreError) {
                console.warn('[SessionCache] Failed to restore staged scratchlist attachments', {
                    error: restoreError,
                    sessionId: oldSessionId
                })
            }
            throw error
        }
    }

    /** Check the rows that owned the staged files before transferring any ownership. */
    private stagedScratchlistAttachmentsStillMatch(
        staged: StagedScratchlistAttachments,
        oldSessionId: string,
        newSessionId: string
    ): boolean {
        const plannedEntries = new Map(staged.donorEntries.map((entry) => [entry.entryId, entry.attachments]))
        const currentEntries = this.store.scratchlist
            .list(oldSessionId)
            .filter((entry) => entry.attachments.length > 0)
        if (currentEntries.length !== plannedEntries.size) return false
        for (const entry of currentEntries) {
            const planned = plannedEntries.get(entry.entryId)
            if (!planned || planned.length !== entry.attachments.length) return false
            if (entry.attachments.some((attachment, index) =>
                attachment.id !== planned[index]?.id || attachment.path !== planned[index]?.path
            )) {
                return false
            }
        }

        const targetEntryIds = new Set(
            this.store.scratchlist.list(newSessionId).map((entry) => entry.entryId)
        )
        const currentCollisionIds = staged.donorEntries
            .filter((entry) => targetEntryIds.has(entry.entryId))
            .map((entry) => entry.entryId)
        return currentCollisionIds.length === staged.collisionEntryIds.length
            && currentCollisionIds.every((entryId, index) => entryId === staged.collisionEntryIds[index])
    }

    /** Hand the staged attachment files back to the donor an aborted merge left behind. */
    private async restoreStagedScratchlistAttachments(
        staged: StagedScratchlistAttachments,
        oldSessionId: string,
        newSessionId: string,
        namespace: string
    ): Promise<void> {
        if (staged.moved.length === 0) return
        const { getHapiHomeDir, moveScratchlistAttachmentFilesForSession } = await import(
            '../scratchlistAttachments/storage'
        )
        const hapiHome = getHapiHomeDir()
        const failures: unknown[] = []
        for (const entry of staged.moved) {
            try {
                await moveScratchlistAttachmentFilesForSession(
                    hapiHome,
                    namespace,
                    newSessionId,
                    oldSessionId,
                    entry.attachments,
                )
            } catch (error) {
                failures.push(error)
            }
        }
        if (failures.length > 0) {
            throw new AggregateError(failures, 'Failed to restore staged scratchlist attachments')
        }
    }

    /** Drop the donor's scratchlist attachment directory once its files moved to the target. */
    private async deleteScratchlistAttachmentDir(namespace: string, sessionId: string): Promise<void> {
        const { getHapiHomeDir, deleteScratchlistSessionAttachmentDir } = await import(
            '../scratchlistAttachments/storage'
        )
        await deleteScratchlistSessionAttachmentDir(getHapiHomeDir(), namespace, sessionId)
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
    private transferGroupMembership(oldSessionId: string, newSessionId: string, namespace: string): string[] {
        const refreshedSessionIds: string[] = []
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
            refreshedSessionIds.push(newSessionId)
            newLeader = undefined
        } else if (!newLeader && oldLeader && oldLeader !== newSessionId) {
            this.setGroupLeader(newSessionId, oldLeader, namespace)
            refreshedSessionIds.push(newSessionId)
            newLeader = oldLeader
        }
        // Groups are two levels, so a member cannot take members along.
        if (newLeader) return refreshedSessionIds
        for (const session of this.store.sessions.getSessionsByNamespace(namespace)) {
            if (session.id !== newSessionId && leaderOf(session.metadata) === oldSessionId) {
                this.setGroupLeader(session.id, newSessionId, namespace)
                refreshedSessionIds.push(session.id)
            }
        }
        return refreshedSessionIds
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
    ): { field: NativeSessionIdField; value: string; dedupeKey: string; machineId?: string } | null {
        const scoped = (field: NativeSessionIdField, value: string) => {
            const machineScoped = isMachineScopedNativeIdField(field)
            return {
                field,
                value,
                dedupeKey: nativeIdDedupKey(field, machineScoped ? metadata.machineId ?? null : null, value),
                ...(machineScoped && metadata.machineId ? { machineId: metadata.machineId } : {})
            }
        }
        // A DSH row with an unconfirmed native id must not fall through to a
        // stale id from another engine.
        const policy = getNativeIdDedupPolicy(metadata.flavor)
        if (policy === 'confirmed-dsh') {
            const identity = resolveConfirmedDshIdentity(metadata)
            if (!identity) return null
            return {
                field: getNativeSessionIdField('dsh'),
                value: identity.sessionId,
                dedupeKey: nativeIdDedupKey(getNativeSessionIdField('dsh'), identity.machineId, identity.sessionId),
                machineId: identity.machineId
            }
        }
        const resolved = resolveNativeIdForDedup(metadata)
        return resolved ? scoped(resolved.field, resolved.value) : null
    }

    async deduplicateByAgentSessionId(sessionId: string): Promise<void> {
        const session = this.sessions.get(sessionId)
        if (!session?.metadata) return

        const agentId = this.extractAgentSessionId(session.metadata)
        if (!agentId) return
        // A machine-scoped row without a machine id cannot be matched to any
        // other row, so it must not enter a dedup pass at all.
        if (isMachineScopedNativeIdField(agentId.field) && !agentId.machineId) return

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
                const matchesAgentId = (meta: NonNullable<Session['metadata']>) => {
                    if (agentId.field === getNativeSessionIdField('dsh')) {
                        return agentId.machineId !== undefined
                            && matchesConfirmedDshIdentity(meta, { machineId: agentId.machineId, sessionId: agentId.value })
                    }
                    const candidate = this.extractAgentSessionId(meta)
                    return candidate?.field === agentId.field
                        && candidate.value === agentId.value
                        && candidate.machineId === agentId.machineId
                }
                if (currentSession?.metadata && matchesAgentId(currentSession.metadata)) {
                    candidates.push({ id: passSessionId, session: currentSession })
                }
                for (const [existingId, existing] of this.sessions) {
                    if (existingId === passSessionId) continue
                    if (existing.namespace !== passSession.namespace) continue
                    if (!existing.metadata) continue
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
                // The full raw identity (field, value, machine, binding) every
                // candidate shares, read before any merge awaits.
                const plannedIdentity = resolveNativeIdDedupIdentity(candidates[0].session.metadata)

                for (const { id } of candidates.slice(1)) {
                    if (id === targetId) continue
                    // An earlier merge awaited disk I/O. Re-read the cached rows
                    // before moving another transcript: either row may have been
                    // reopened or have published a different native id since.
                    const liveTarget = this.sessions.get(targetId)
                    const liveCandidate = this.sessions.get(id)
                    if (!liveTarget?.metadata || !liveCandidate?.metadata) continue
                    if (agentId.field !== getNativeSessionIdField('dsh')) {
                        if (plannedIdentity === null) continue
                        if (!isSameNativeIdDedupIdentity(resolveNativeIdDedupIdentity(liveTarget.metadata), plannedIdentity)) continue
                        if (!isSameNativeIdDedupIdentity(resolveNativeIdDedupIdentity(liveCandidate.metadata), plannedIdentity)) continue
                    } else {
                        if (agentId.machineId === undefined) continue
                        const liveIdentity = { machineId: agentId.machineId, sessionId: agentId.value }
                        if (!matchesConfirmedDshIdentity(liveTarget.metadata, liveIdentity)) continue
                        if (!matchesConfirmedDshIdentity(liveCandidate.metadata, liveIdentity)) continue
                        // Heartbeats mutate the cached row in place, so the
                        // sorted snapshot can never disagree with the live
                        // row. Any active source now owns a live socket.
                        if (liveCandidate.active) continue
                    }
                    const identityGuard = plannedIdentity === null
                        ? undefined
                        : { plannedIdentity, sourceWasActive: liveCandidate.active }
                    try {
                        const candidate = this.sessions.get(id)
                        if (candidate?.active) {
                            // Keep the live session record/socket intact, but move its already
                            // persisted history into the visible dedup target.  This preserves
                            // left-sidebar dedup while making resumed/restarted sessions show
                            // the full conversation history.
                            await this.mergeSessionHistory(id, targetId, targetNamespace, {
                                mergeAgentState: false,
                                identityGuard
                            })
                        } else {
                            await this.mergeSessions(id, targetId, targetNamespace, identityGuard)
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
