import { compareSessionsByOrderKeyDesc } from '@hapi/protocol'
import type { SessionSummary } from '@/types/api'
import { hasAgentForegroundWork, hasInProgressJobSession } from '@/lib/sessionInProgress'

/**
 * Session groups are two levels: a leader and the sessions it spawned
 * (`metadata.groupLeaderId`, written by the hub). The list nests members under
 * their leader instead of showing them as rows of their own.
 */
export type SessionGroupLayout = {
    /** Rows the list sections work with: ungrouped sessions and leaders. */
    topLevel: SessionSummary[]
    /** Members to nest under each leader, in the order of `visible`. */
    membersByLeader: Map<string, SessionSummary[]>
    leaderIdByMember: Map<string, string>
}

/**
 * @param known every session the sidebar may show, before search and filters
 * @param visible the sessions that passed the current filters
 * @param separateRowIds sessions shown independently in the Blocked section
 */
export function layoutSessionGroups(
    known: readonly SessionSummary[],
    visible: readonly SessionSummary[],
    separateRowIds?: ReadonlySet<string>
): SessionGroupLayout {
    const knownById = new Map(known.map(session => [session.id, session]))
    const includedIds = new Set(visible.map(session => session.id))
    const topLevel: SessionSummary[] = []
    const membersByLeader = new Map<string, SessionSummary[]>()
    const leaderIdByMember = new Map<string, string>()
    const containers: SessionSummary[] = []

    for (const session of visible) {
        const leader = resolveLeader(session, knownById)
        if (!leader) {
            topLevel.push(session)
            continue
        }
        leaderIdByMember.set(session.id, leader.id)
        // Only a member that will actually nest needs its filtered-out leader.
        if (!includedIds.has(leader.id) && !separateRowIds?.has(session.id)) {
            containers.push(leader)
            includedIds.add(leader.id)
        }
        const members = membersByLeader.get(leader.id)
        if (members) {
            members.push(session)
            continue
        }
        membersByLeader.set(leader.id, [session])
    }

    return { topLevel: [...topLevel, ...containers], membersByLeader, leaderIdByMember }
}

function resolveLeader(
    session: SessionSummary,
    knownById: Map<string, SessionSummary>
): SessionSummary | null {
    // A globally pinned member stays in the pinned section where it was put.
    if (session.globalPinned) return null
    const leaderId = session.metadata?.groupLeaderId
    if (!leaderId || leaderId === session.id) return null
    const leader = knownById.get(leaderId)
    // A deleted or hidden leader leaves the member as an ordinary row. A leader
    // that is itself a member would hide its own members, so it does not count.
    if (!leader || leader.metadata?.groupLeaderId) return null
    return leader
}

/** Every member of every leader, whatever the list currently shows. */
export function collectGroupMembers(sessions: readonly SessionSummary[]): Map<string, SessionSummary[]> {
    const membersByLeader = new Map<string, SessionSummary[]>()
    for (const session of sessions) {
        const leaderId = session.metadata?.groupLeaderId
        if (!leaderId || leaderId === session.id) continue
        const members = membersByLeader.get(leaderId)
        if (members) members.push(session)
        else membersByLeader.set(leaderId, [session])
    }
    return membersByLeader
}

/** What dissolving a group interrupts, counted over the sessions it would archive. */
export type GroupDissolveImpact = SessionGroupStatus & {
    /** Sessions in a worktree, where unmerged work is easy to leave behind. */
    worktree: number
}

export function summarizeGroupDissolve(
    sessions: readonly SessionSummary[],
    now = Date.now()
): GroupDissolveImpact {
    return {
        ...summarizeGroupMembers(sessions, () => false, now),
        worktree: sessions.filter(session => Boolean(session.metadata?.worktree)).length
    }
}

export type SessionGroupStatus = {
    /** Members waiting on an approval or an answer. */
    waiting: number
    working: number
    unread: number
}

export function summarizeGroupMembers(
    members: readonly SessionSummary[],
    isUnread: (session: SessionSummary) => boolean,
    now = Date.now()
): SessionGroupStatus {
    const status: SessionGroupStatus = { waiting: 0, working: 0, unread: 0 }
    for (const member of members) {
        if (member.active && (member.pendingRequestsCount ?? 0) > 0) {
            status.waiting += 1
        } else if (
            hasAgentForegroundWork(member)
            // Open tool calls between turns: the row shows these as working too.
            || (member.active && member.derivedToolWork === true)
            || hasInProgressJobSession(member, now)
        ) {
            status.working += 1
        }
        if (isUnread(member)) status.unread += 1
    }
    return status
}

export type GroupTarget = {
    session: SessionSummary
    memberCount: number
}

/**
 * Where a session can move: sessions that already lead a group first, newest
 * first within each part.
 */
export function listGroupTargets(
    sessions: readonly SessionSummary[],
    session: SessionSummary
): GroupTarget[] {
    const membersByLeader = collectGroupMembers(sessions)
    return sessions
        .filter(entry => entry.id !== session.id
            && entry.id !== session.metadata?.groupLeaderId
            && entry.metadata?.lifecycleState !== 'archived'
            && !entry.metadata?.groupLeaderId)
        .map(entry => ({ session: entry, memberCount: membersByLeader.get(entry.id)?.length ?? 0 }))
        .sort((a, b) => Number(b.memberCount > 0) - Number(a.memberCount > 0)
            || compareSessionsByOrderKeyDesc(a.session, b.session))
}
