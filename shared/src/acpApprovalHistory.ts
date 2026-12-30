import type { AgentState } from './schemas'

type CompletedRequests = NonNullable<AgentState['completedRequests']>

/**
 * Automatic approvals kept in agent state. They used to stay forever, each with
 * the tool's full input, and the whole agent state goes to the hub on every
 * change: one long always-proceed session reached 9,102 of them (14.8 MB), which
 * the hub validated, stored and broadcast again for every tool call. The tool
 * call's own message already carries its input. Requests the user answered are
 * all kept.
 */
export const AUTO_APPROVAL_HISTORY_LIMIT = 200

// An automatic approval completes the moment it is created; a request the user
// answered completes later.
function isAutoApproval(entry: CompletedRequests[string]): boolean {
    return entry.status === 'approved'
        && entry.answers === undefined
        && entry.createdAt != null
        && entry.createdAt === entry.completedAt
}

// Call only on a fresh map (a parsed snapshot or the CLI's next state).
export function trimAcpApprovalHistory(completed: CompletedRequests): void {
    const automatic = Object.keys(completed).filter((key) => isAutoApproval(completed[key]!))
    if (automatic.length > AUTO_APPROVAL_HISTORY_LIMIT) {
        automatic.sort((a, b) => completed[a]!.completedAt! - completed[b]!.completedAt!)
        for (const key of automatic.splice(0, automatic.length - AUTO_APPROVAL_HISTORY_LIMIT)) {
            delete completed[key]
        }
    }
    // Older clients retained the full tool inputs even for the newest approvals.
    for (const key of automatic) {
        const entry = completed[key]!
        if (entry.arguments !== null) completed[key] = { ...entry, arguments: null }
    }
}
