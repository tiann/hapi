/**
 * Keyword match + rank for POST /api/sessions/search (Layer 0 inventory).
 * v1: name, summary.text, promptTitle (displayed title fallbacks), path,
 * agentSessionId, and session id — not message body FTS.
 */

import { toSessionSummaryMetadata } from '@hapi/protocol'
import { normalizeDisplayedPeerTitle } from '@hapi/protocol/peerDisplayTitle'
import type { Session } from '../../sync/syncEngine'

export type SessionSearchFields = {
    id: string
    name: string
    /** metadata.summary.text — web/list title when name is unset (Claude native titles). */
    summaryText: string
    /** metadata.promptTitle — first-prompt title when name/summary are unset. */
    promptTitle: string
    path: string
    agentSessionId: string
}

const SCORE_EXACT_SESSION_ID = 1000
const SCORE_NAME = 400
const SCORE_PATH = 300
const SCORE_AGENT_SESSION_ID = 200
const SCORE_SESSION_ID = 100

export function normalizeSessionSearchQuery(raw: string): string {
    return raw.trim().toLowerCase()
}

export function sessionSearchFields(session: Session): SessionSearchFields {
    const meta = toSessionSummaryMetadata(session.metadata)
    return {
        id: session.id,
        name: (meta?.name ?? '').trim(),
        summaryText: (meta?.summary?.text ?? '').trim(),
        promptTitle: (meta?.promptTitle ?? '').trim(),
        path: (meta?.path ?? '').trim(),
        agentSessionId: (meta?.agentSessionId ?? '').trim(),
    }
}

function fieldContains(haystack: string, needle: string): boolean {
    // Empty needle matches every string via includes('') — reject after title
    // normalize strips a control-only query to ''.
    return needle.length > 0 && haystack.length > 0 && haystack.toLowerCase().includes(needle)
}

/**
 * Higher is better. Returns 0 when nothing matches.
 * Tie-break callers should use updatedAt after this score.
 */
export function scoreSessionSearchMatch(session: Session, normalizedQuery: string): number {
    if (!normalizedQuery) {
        return 0
    }
    const fields = sessionSearchFields(session)
    // Exact id beats any metadata mention of that id (limit 1 must return the
    // session itself, not a peer whose title/path copied the UUID).
    if (fields.id.toLowerCase() === normalizedQuery) {
        return SCORE_EXACT_SESSION_ID
    }
    let score = 0
    // name / summary.text / promptTitle are the displayed-title paths
    // (getSessionTitle / resolvePeerSessionLabel). Score them equally so quiet
    // Claude titles and first-prompt titles stay findable. Strip VT then collapse
    // whitespace to match dense/list rows; paths and IDs stay literal.
    const titleQuery = normalizeDisplayedPeerTitle(normalizedQuery)
    const nameHit = fieldContains(normalizeDisplayedPeerTitle(fields.name), titleQuery)
    const summaryHit = fieldContains(normalizeDisplayedPeerTitle(fields.summaryText), titleQuery)
    // promptTitle is only a display fallback (client contract / resolvePeerSessionLabel).
    // Once name or summary.text exists, do not leak matches from the original prompt.
    const promptTitleHit = !fields.name && !fields.summaryText
        && fieldContains(normalizeDisplayedPeerTitle(fields.promptTitle), titleQuery)
    if (nameHit || summaryHit || promptTitleHit) {
        score = Math.max(score, SCORE_NAME)
    } else if (!fields.name && !fields.summaryText && !fields.promptTitle && fields.path) {
        // Formatter falls back to basename(path) with the same display normalize.
        const pathLabel = fields.path.split(/[\\/]/).filter(Boolean).pop() ?? ''
        if (fieldContains(normalizeDisplayedPeerTitle(pathLabel), titleQuery)) {
            score = Math.max(score, SCORE_NAME)
        }
    }
    if (fieldContains(fields.path, normalizedQuery)) {
        score = Math.max(score, SCORE_PATH)
    }
    if (fieldContains(fields.agentSessionId, normalizedQuery)) {
        score = Math.max(score, SCORE_AGENT_SESSION_ID)
    }
    if (fieldContains(fields.id, normalizedQuery)) {
        score = Math.max(score, SCORE_SESSION_ID)
    }
    return score
}
