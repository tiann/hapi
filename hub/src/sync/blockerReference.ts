/**
 * Variant A blocker-reference parser (#2966).
 *
 * Extracts resolvable blocker references from AGENT_NOTIFY_SUMMARY prose
 * (action / summary / note) without a schema change. Fail-closed by design:
 * bare issue/PR numbers are ignored unless a linked externalRef uniquely
 * qualifies them — the census's "#192" vs "#1922" mis-cite is exactly why.
 */

import type { ExternalRef } from '@hapi/protocol/types'

const SESSION_UUID_RE =
    /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi
const SESSIONS_PATH_RE =
    /\/sessions\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/gi

/** Full github.com PR / issue URLs only — other hosts stay unresolved (V1). */
const GITHUB_URL_RE =
    /https?:\/\/(?:www\.)?github\.com\/([^/\s]+)\/([^/\s]+)\/(pull|issues)\/(\d+)\b/gi

/** `owner/repo#123` and `owner/repo#PR 123`. */
const OWNER_REPO_HASH_RE =
    /\b([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\s*#\s*(?:PR\s*)?(\d+)\b/gi

/**
 * Bare `#123` / `PR #123` / `issue #123`.
 *
 * Leading `\b` before an optional-absent prefix fails for whitespace + `#`
 * (both non-word chars → no boundary). Accept start-of-string / whitespace /
 * opener punctuation, or a word-bounded kind prefix, before `#N`.
 */
const BARE_HASH_RE =
    /(?:(?:^|[\s([{])(?:(PRs?|pull\s*requests?|issues?)\s*)?#\s*|(\b(?:PRs?|pull\s*requests?|issues?)\s+)#\s*)(\d+)\b/gi

export type GithubBlockerReference = {
    kind: 'github'
    owner: string
    repo: string
    number: number
    host: 'github.com'
    /**
     * Prose stated a merge condition ("until … merges", "to merge"). Closed
     * without merge evidence must not clear these.
     */
    requiresMerge?: boolean
}

export type SessionBlockerReference = {
    kind: 'session'
    sessionId: string
}

export type BlockerReference = GithubBlockerReference | SessionBlockerReference

export type ParseBlockerReferencesOptions = {
    /** Linked session chips — used only to qualify otherwise-bare `#N`. */
    externalRefs?: readonly ExternalRef[] | null
    /** Drop a self-reference when the blocked session quotes its own id. */
    selfSessionId?: string | null
}

function githubKey(ref: GithubBlockerReference): string {
    return `github:github.com:${ref.owner.toLowerCase()}/${ref.repo.toLowerCase()}#${ref.number}`
}

function sessionKey(ref: SessionBlockerReference): string {
    return `session:${ref.sessionId.toLowerCase()}`
}

export function blockerReferenceKey(ref: BlockerReference): string {
    return ref.kind === 'github' ? githubKey(ref) : sessionKey(ref)
}

function pushUnique(out: BlockerReference[], seen: Set<string>, ref: BlockerReference): void {
    const key = blockerReferenceKey(ref)
    const existing = out.find((item) => blockerReferenceKey(item) === key)
    if (existing) {
        // Upgrade a prior hit if this occurrence carries a stronger merge cue.
        if (
            ref.kind === 'github'
            && existing.kind === 'github'
            && ref.requiresMerge
            && !existing.requiresMerge
        ) {
            existing.requiresMerge = true
        }
        return
    }
    seen.add(key)
    out.push(ref)
}

function parseOwnerRepo(slug: string): { owner: string; repo: string } | null {
    const parts = slug.split('/')
    if (parts.length !== 2) return null
    const owner = parts[0]?.trim()
    const repo = parts[1]?.trim()
    if (!owner || !repo) return null
    if (owner.includes('..') || repo.includes('..')) return null
    return { owner, repo }
}

function githubRefsFromExternalRefs(
    refs: readonly ExternalRef[] | null | undefined
): GithubBlockerReference[] {
    if (!refs?.length) return []
    const out: GithubBlockerReference[] = []
    for (const ref of refs) {
        if (ref.kind !== 'github_pr') continue
        // Variant A only auto-checks github.com; GHES stays fail-closed.
        let host = 'github.com'
        try {
            host = new URL(ref.url).hostname.toLowerCase()
        } catch {
            continue
        }
        if (host !== 'github.com' && host !== 'www.github.com') continue
        const parsed = parseOwnerRepo(ref.repo)
        if (!parsed) continue
        if (!Number.isInteger(ref.number) || ref.number <= 0) continue
        out.push({
            kind: 'github',
            owner: parsed.owner,
            repo: parsed.repo,
            number: ref.number,
            host: 'github.com'
        })
    }
    return out
}

/**
 * Qualify a bare `#N` against linked external refs.
 * Fail closed unless exactly one linked github.com PR shares that number.
 */
function qualifyBareNumber(
    number: number,
    linked: readonly GithubBlockerReference[]
): GithubBlockerReference | null {
    const matches = linked.filter((ref) => ref.number === number)
    if (matches.length !== 1) return null
    return matches[0]!
}

/**
 * True when prose treats the GitHub cite as the *condition for proceeding*
 * (wait / blocked-on / must-merge / …). Contextual mentions ("Context in
 * acme/app#42") stay non-dependencies — closing them must not clear the footer.
 */
export function githubRefIsDependencyCondition(
    text: string,
    matchStart: number,
    matchEnd: number
): boolean {
    const before = text.slice(Math.max(0, matchStart - 80), matchStart)
    const after = text.slice(matchEnd, Math.min(text.length, matchEnd + 72))
    const beforeTail = before.slice(-48)

    // Explicitly contextual — not a wait condition.
    if (/\b(context(?:\s+in)?|see(?:\s+also)?|related(?:\s+to)?|for\s+context|fyi)\b/i.test(beforeTail)) {
        return false
    }

    if (/\b(waiting(?:\s+on|\s+for)?|blocked(?:\s+(?:on|until))?|depends\s+on|until|once|when)\b/i.test(before)) {
        return true
    }
    // Condition stated after the cite: "acme/app#42 must be merged before…"
    if (
        /\b(must\s+be\s+merged|to\s+merge|merges?\b|be\s+merged|before\s+(?:I|we|it|rollout|continu|merge)|so\s+(?:I|we)\s+can)\b/i
            .test(after)
    ) {
        return true
    }
    return false
}

/**
 * True when prose near a GitHub cite states that merge (not mere close) is
 * the clearance condition.
 *
 * Covers both "until … merges" (cue before) and "… must be merged" (cue after).
 */
export function githubRefRequiresMerge(
    text: string,
    matchStart: number,
    matchEnd: number
): boolean {
    const after = text.slice(matchEnd, Math.min(text.length, matchEnd + 72))
    if (
        /\bmerges?\b/i.test(after)
        || /\bto\s+merge\b/i.test(after)
        || /\bmust\s+be\s+merged\b/i.test(after)
        || /\bbe\s+merged\b/i.test(after)
        || /\bmerged\b/i.test(after)
    ) {
        return true
    }
    const before = text.slice(Math.max(0, matchStart - 72), matchStart)
    if (
        /\b(until|when|after|once|waiting(?:\s+on|\s+for)?|blocked(?:\s+until|\s+on)?)\b/i.test(before)
        && /\bmerg(?:e|es|ed|ing)\b/i.test(before + after)
    ) {
        return true
    }
    return false
}

function maybeGithubDependency(
    text: string,
    matchStart: number,
    matchEnd: number,
    ref: GithubBlockerReference
): GithubBlockerReference | null {
    if (!githubRefIsDependencyCondition(text, matchStart, matchEnd)) return null
    return {
        ...ref,
        requiresMerge: githubRefRequiresMerge(text, matchStart, matchEnd) || undefined
    }
}

/**
 * Parse resolvable blocker references from notify prose.
 *
 * Returns `[]` when nothing is safely resolvable — callers must leave the
 * session status alone rather than guess.
 */
export function parseBlockerReferences(
    text: string,
    options: ParseBlockerReferencesOptions = {}
): BlockerReference[] {
    if (typeof text !== 'string' || text.trim().length === 0) return []

    const out: BlockerReference[] = []
    const seen = new Set<string>()
    const linked = githubRefsFromExternalRefs(options.externalRefs)
    const selfId = options.selfSessionId?.toLowerCase() ?? null

    // Mark spans already claimed by a fully-qualified match so a bare `#N`
    // inside `owner/repo#N` or a URL is not double-parsed as unqualified.
    const claimedRanges: Array<{ start: number; end: number }> = []
    const claim = (start: number, end: number) => {
        claimedRanges.push({ start, end })
    }
    const isClaimed = (start: number, end: number) =>
        claimedRanges.some((range) => start < range.end && end > range.start)

    GITHUB_URL_RE.lastIndex = 0
    for (const match of text.matchAll(GITHUB_URL_RE)) {
        const owner = match[1]
        const repo = match[2]
        const number = Number(match[4])
        if (!owner || !repo || !Number.isInteger(number) || number <= 0) continue
        const index = match.index ?? 0
        const end = index + match[0].length
        claim(index, end)
        const dep = maybeGithubDependency(text, index, end, {
            kind: 'github',
            owner,
            repo,
            number,
            host: 'github.com'
        })
        if (dep) pushUnique(out, seen, dep)
    }

    OWNER_REPO_HASH_RE.lastIndex = 0
    for (const match of text.matchAll(OWNER_REPO_HASH_RE)) {
        const slug = match[1]
        const number = Number(match[2])
        if (!slug || !Number.isInteger(number) || number <= 0) continue
        const parsed = parseOwnerRepo(slug)
        if (!parsed) continue
        const index = match.index ?? 0
        if (isClaimed(index, index + match[0].length)) continue
        const end = index + match[0].length
        claim(index, end)
        const dep = maybeGithubDependency(text, index, end, {
            kind: 'github',
            owner: parsed.owner,
            repo: parsed.repo,
            number,
            host: 'github.com'
        })
        if (dep) pushUnique(out, seen, dep)
    }

    SESSIONS_PATH_RE.lastIndex = 0
    for (const match of text.matchAll(SESSIONS_PATH_RE)) {
        const sessionId = match[1]?.toLowerCase()
        if (!sessionId || sessionId === selfId) continue
        const index = match.index ?? 0
        claim(index, index + match[0].length)
        pushUnique(out, seen, { kind: 'session', sessionId })
    }

    // Bare UUIDs only when the surrounding prose clearly names a session
    // dependency — otherwise commit hashes / random ids would false-clear.
    SESSION_UUID_RE.lastIndex = 0
    for (const match of text.matchAll(SESSION_UUID_RE)) {
        const sessionId = match[0]?.toLowerCase()
        if (!sessionId || sessionId === selfId) continue
        const index = match.index ?? 0
        if (isClaimed(index, index + match[0].length)) continue
        const before = text.slice(Math.max(0, index - 48), index).toLowerCase()
        const sessionCue = /\b(session|peer|waiting on|blocked on|depends on|\/sessions\/)\b/.test(before)
            || /\bsession\b/.test(before)
        if (!sessionCue) continue
        claim(index, index + match[0].length)
        pushUnique(out, seen, { kind: 'session', sessionId })
    }

    BARE_HASH_RE.lastIndex = 0
    for (const match of text.matchAll(BARE_HASH_RE)) {
        const number = Number(match[3])
        if (!Number.isInteger(number) || number <= 0) continue
        const index = match.index ?? 0
        // Leading whitespace / opener is part of the match — claim the `#…`
        // span so we do not block overlapping owner/repo cites incorrectly.
        const hashOffset = match[0].search(/#/)
        const claimStart = hashOffset >= 0 ? index + hashOffset : index
        const end = index + match[0].length
        if (isClaimed(claimStart, end)) continue
        const qualified = qualifyBareNumber(number, linked)
        if (!qualified) continue
        claim(claimStart, end)
        const dep = maybeGithubDependency(text, claimStart, end, qualified)
        if (dep) pushUnique(out, seen, dep)
    }

    return out
}

/**
 * Probe text for a blocked session: notify note first, then any caller-supplied
 * extras (e.g. latest work_ad action/summary). Joined so one parse covers all.
 */
export function collectBlockerProbeText(
    parts: Array<string | null | undefined>
): string {
    return parts
        .map((part) => (typeof part === 'string' ? part.trim() : ''))
        .filter((part) => part.length > 0)
        .join('\n')
}

/**
 * `clampNotifyNote` appends U+2026 when the stored display note was truncated.
 * Parsing a clipped note can invent the wrong `#N` (e.g. `#192…` → `#192`).
 */
export function isClippedNotifyNote(note: string | null | undefined): boolean {
    return typeof note === 'string' && note.includes('…')
}
