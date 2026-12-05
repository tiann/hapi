import { computePendingRequests, type AgentState, type PendingRequest } from '@hapi/protocol'
import { resolveMessageTargetSessionId, type Store } from '../store'

/**
 * Group-member waiting notices: when a member session has been blocked on a
 * permission or question request for a while, the hub posts one short notice
 * into its group leader's session (waking the leader if inactive).
 *
 * The approval itself stays in the member's session — the leader only relays
 * which session the user needs to open and cannot answer the request.
 *
 * Deduplication needs no table: each notice is posted with a deterministic
 * `localId` (`hapi-member-waiting:<memberId>:<requestId>`), so looking that
 * up in the leader's transcript prevents a second notice, across hub restarts
 * and leader session merges too. In this process a notice also counts as
 * posted when its message is gone from the transcript, so one the user
 * cancelled from the queue is not posted again while the request stays pending.
 */

export const GROUP_MEMBER_WAITING_LOCAL_ID_PREFIX = 'hapi-member-waiting:'

/** How long a member's request must stay pending before notifying its leader. */
export const MEMBER_WAITING_NOTICE_DELAY_MS = 60_000

const RETRY_BASE_MS = 15_000
const RETRY_MAX_MS = 300_000

export function buildGroupMemberWaitingLocalId(memberSessionId: string, requestId: string): string {
    return `${GROUP_MEMBER_WAITING_LOCAL_ID_PREFIX}${memberSessionId}:${requestId}`
}

export function isGroupMemberWaitingLocalId(localId: string | null | undefined): boolean {
    return typeof localId === 'string' && localId.startsWith(GROUP_MEMBER_WAITING_LOCAL_ID_PREFIX)
}

export function formatGroupMemberWaitingMessage(options: {
    memberSessionId: string
    memberName: string
    request: Pick<PendingRequest, 'id' | 'kind' | 'tool'>
}): string {
    const link = `"[${options.memberName}](/sessions/${options.memberSessionId})"`
    const what = options.request.kind === 'input'
        ? `an answer (${options.request.tool})`
        : `permission for ${options.request.tool}`
    return `[hapi notice] Member ${link} has been waiting on ${what} (request ${options.request.id}). `
        + 'Check with inspect_peer whether it still is; if so, tell the user which session to open. '
        + 'You cannot answer it here.'
}

export type MemberWaitingSessionView = {
    id: string
    namespace: string
    active: boolean
    updatedAt: number
    metadata?: {
        name?: string | null
        groupLeaderId?: string | null
        lifecycleState?: string | null
        supersededBySessionId?: string | null
        opencodeClearOperation?: { replacementSessionId?: string; state?: string } | null
    } | null
    agentState?: AgentState | null
}

export type GroupMemberWaitingNoticeDeps = {
    store: Pick<Store, 'messages'>
    getSession: (sessionId: string) => MemberWaitingSessionView | null
    getSessions: () => readonly MemberWaitingSessionView[]
    /** Resume the leader if inactive; false when that could not be done right now. */
    wake: (sessionId: string) => Promise<boolean>
    sendMessage: (sessionId: string, payload: { text: string; localId: string }) => Promise<void>
    delayMs?: number
    now?: () => number
    log?: (message: string, detail: Record<string, unknown>) => void
}

type EligibleNotice = {
    member: MemberWaitingSessionView
    /** The session the member names as its leader. It is the one started when it is not running. */
    leader: MemberWaitingSessionView
    /** The session the notice lands in: the leader, or the replacement an OpenCode `/clear` continues it in. */
    target: MemberWaitingSessionView
    request: PendingRequest
    localId: string
}

function noticeKey(memberSessionId: string, requestId: string): string {
    return `${memberSessionId}:${requestId}`
}

export class GroupMemberWaitingNoticeService {
    private readonly firstSeenAt = new Map<string, number>()
    /**
     * (member, request) pairs this process has posted a notice for, whether or
     * not the message is still in the leader's transcript: one the user cancelled
     * from the queue, or a rewind removed, is not posted again while the request
     * stays pending.
     */
    private readonly posted = new Set<string>()
    private readonly retryAfter = new Map<string, number>()
    private readonly failures = new Map<string, number>()
    private readonly inFlight = new Set<string>()

    constructor(private readonly deps: GroupMemberWaitingNoticeDeps) {}

    private now(): number {
        return this.deps.now?.() ?? Date.now()
    }

    private delayMs(): number {
        return this.deps.delayMs ?? MEMBER_WAITING_NOTICE_DELAY_MS
    }

    /** Record newly-seen pending requests on one session and clear any that resolved. */
    observe(sessionId: string): void {
        const session = this.deps.getSession(sessionId)
        const now = this.now()
        const prefix = `${sessionId}:`
        if (!session || !session.active || !session.metadata?.groupLeaderId) {
            this.pruneWithPrefix(prefix)
            return
        }
        const pending = computePendingRequests(session.agentState, session.updatedAt, Number.MAX_SAFE_INTEGER)
        const liveKeys = new Set<string>()
        for (const req of pending) {
            const key = noticeKey(session.id, req.id)
            liveKeys.add(key)
            if (!this.firstSeenAt.has(key)) this.firstSeenAt.set(key, now)
            this.maybeDeliver(session, req, now)
        }
        for (const key of [...this.firstSeenAt.keys()]) {
            if (key.startsWith(prefix) && !liveKeys.has(key) && !this.inFlight.has(key)) {
                this.forgetKey(key)
            }
        }
    }

    /** Periodic scan (piggybacked on SyncEngine's 5s inactivity tick). */
    sweep(): void {
        const now = this.now()
        const liveKeys = new Set<string>()
        for (const session of this.deps.getSessions()) {
            if (!session.active) continue
            const leaderId = session.metadata?.groupLeaderId?.trim()
            if (!leaderId || leaderId === session.id) continue
            const pending = computePendingRequests(session.agentState, session.updatedAt, Number.MAX_SAFE_INTEGER)
            for (const req of pending) {
                const key = noticeKey(session.id, req.id)
                liveKeys.add(key)
                if (!this.firstSeenAt.has(key)) this.firstSeenAt.set(key, now)
                this.maybeDeliver(session, req, now)
            }
        }
        for (const key of [...this.firstSeenAt.keys()]) {
            if (!liveKeys.has(key) && !this.inFlight.has(key)) {
                this.forgetKey(key)
            }
        }
    }

    /** A machine came back online: clear retry backoff and scan immediately. */
    retryDeferred(): void {
        this.retryAfter.clear()
        this.failures.clear()
        this.sweep()
    }

    dispose(): void {
        this.firstSeenAt.clear()
        this.posted.clear()
        this.retryAfter.clear()
        this.failures.clear()
        this.inFlight.clear()
    }

    private pruneWithPrefix(prefix: string): void {
        for (const key of [...this.firstSeenAt.keys()]) {
            if (key.startsWith(prefix) && !this.inFlight.has(key)) {
                this.forgetKey(key)
            }
        }
    }

    private forgetKey(key: string): void {
        this.firstSeenAt.delete(key)
        this.posted.delete(key)
        this.retryAfter.delete(key)
        this.failures.delete(key)
    }

    private waitingSince(member: MemberWaitingSessionView, request: PendingRequest, key: string, now: number): number {
        const seenAt = this.firstSeenAt.get(key) ?? now
        const rawCreatedAt = member.agentState?.requests?.[request.id]?.createdAt
        if (typeof rawCreatedAt === 'number' && Number.isFinite(rawCreatedAt)) {
            return Math.min(rawCreatedAt, seenAt)
        }
        return seenAt
    }

    private maybeDeliver(member: MemberWaitingSessionView, request: PendingRequest, now: number): void {
        const key = noticeKey(member.id, request.id)
        if (this.inFlight.has(key) || this.posted.has(key)) return
        const retryAt = this.retryAfter.get(key)
        if (retryAt !== undefined && now < retryAt) return
        if (now - this.waitingSince(member, request, key, now) < this.delayMs()) return
        void this.deliver(member.id, request.id)
    }

    private resolveEligible(memberSessionId: string, requestId: string): EligibleNotice | null {
        const member = this.deps.getSession(memberSessionId)
        if (!member || !member.active) return null
        const leaderId = member.metadata?.groupLeaderId?.trim()
        if (!leaderId || leaderId === member.id) return null
        const leader = this.deps.getSession(leaderId)
        if (!leader || leader.namespace !== member.namespace) return null
        if (leader.metadata?.groupLeaderId) return null
        // An OpenCode `/clear` continues the leader in a replacement session, and that is where a message for
        // it lands. The notice is looked for and sent there, and read as archived or not there: the old row is
        // archived by the clear while the leader carries on.
        const targetId = resolveMessageTargetSessionId(leader.metadata, leader.id)
        const target = targetId === leader.id ? leader : this.deps.getSession(targetId)
        if (!target || target.metadata?.lifecycleState === 'archived') return null
        const pending = computePendingRequests(member.agentState, member.updatedAt, Number.MAX_SAFE_INTEGER)
        const request = pending.find((item) => item.id === requestId)
        if (!request) return null
        const localId = buildGroupMemberWaitingLocalId(member.id, request.id)
        if (this.deps.store.messages.lookupQueuedMessage(target.id, localId).status !== 'absent') return null
        return { member, leader, target, request, localId }
    }

    private recordBackoff(key: string, reason: string, memberSessionId: string, requestId: string): void {
        const count = (this.failures.get(key) ?? 0) + 1
        this.failures.set(key, count)
        const delay = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * (2 ** Math.min(count - 1, 5)))
        this.retryAfter.set(key, this.now() + delay)
        this.deps.log?.('[group-member-waiting-notice] delivery deferred', {
            memberSessionId,
            requestId,
            reason,
            retryInMs: delay
        })
    }

    private async deliver(memberSessionId: string, requestId: string): Promise<void> {
        const key = noticeKey(memberSessionId, requestId)
        if (this.inFlight.has(key)) return
        const initial = this.resolveEligible(memberSessionId, requestId)
        if (!initial) return

        this.inFlight.add(key)
        try {
            if (!initial.leader.active) {
                const woke = await this.deps.wake(initial.leader.id)
                if (!woke) {
                    this.deferOrFail(key, 'leader_not_active', memberSessionId, requestId)
                    return
                }
            }
            // Re-check after any await: the user may have answered the request meanwhile, the member may have
            // gone away, or the leader may have been replaced.
            const live = this.resolveEligible(memberSessionId, requestId)
            if (!live) return
            const memberName = live.member.metadata?.name?.trim() || live.member.id.slice(0, 8)
            const text = formatGroupMemberWaitingMessage({
                memberSessionId: live.member.id,
                memberName,
                request: live.request
            })
            await this.deps.sendMessage(live.target.id, { text, localId: live.localId })
            this.posted.add(key)
            this.retryAfter.delete(key)
            this.failures.delete(key)
        } catch (error) {
            this.deferOrFail(key, error instanceof Error ? error.message : String(error), memberSessionId, requestId)
        } finally {
            this.inFlight.delete(key)
        }
    }

    /**
     * A notice that could not go out is tried again later, unless the request was answered
     * meanwhile: then there is nothing left to try for, and nothing is kept for it.
     */
    private deferOrFail(key: string, reason: string, memberSessionId: string, requestId: string): void {
        const member = this.deps.getSession(memberSessionId)
        if (member?.agentState?.requests && requestId in member.agentState.requests) {
            this.recordBackoff(key, reason, memberSessionId, requestId)
        } else {
            this.forgetKey(key)
        }
    }
}
