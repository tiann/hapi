/**
 * Variant A blocker-reference parser (#2966 / #2967).
 *
 * Extracts resolvable blocker references from AGENT_NOTIFY_SUMMARY prose
 * (action / summary / note) without a schema change. Fail-closed by design:
 * bare issue/PR numbers are ignored unless a linked externalRef uniquely
 * qualifies them — the census's "#192" vs "#1922" mis-cite is exactly why.
 *
 * Unqualified bare numbers that appear inside a wait clause become
 * {@link UnresolvedBlockerReference} so the evaluator keeps the badge
 * (partial qualification must not clear a multi-item wait).
 *
 * ## Auto-clear eligibility (complete match)
 *
 * Extraction alone does not authorize clearance. {@link selectAutoClearableBlockerReferences}
 * requires a **complete match** of a **single** explicitly stated GitHub or
 * peer dependency: residual prose after the cite must be supported wait
 * scaffolding only. Unrecognised text is unverifiable by definition — not a
 * gap in a phrase whitelist. Multi-dependency waits and any additional
 * free-form condition keep the badge.
 *
 * ## Canonical prose
 *
 * All matching runs on {@link canonicalizeBlockerProbeText} output (trim +
 * collapse whitespace). Predicate windows and complete-match residuals share
 * that form so padding cannot hide a merge verb from one path while the
 * other still accepts the wait.
 */

/**
 * Single normalisation step for blocker probe prose. Call before cite
 * extraction and predicate matching — do not special-case whitespace inside
 * individual regexes.
 */
export function canonicalizeBlockerProbeText(text: string): string {
    return text.replace(/\s+/g, ' ').trim()
}

import type { ExternalRef } from '@hapi/protocol/types'

const SESSION_UUID_RE =
    /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi
const SESSIONS_PATH_RE =
    /\/sessions\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/gi

/** Full github.com PR / issue URLs only — other hosts stay unresolved (V1). */
const GITHUB_URL_RE =
    /https?:\/\/(?:www\.)?github\.com\/([^/\s]+)\/([^/\s]+)\/(pull|issues)\/(\d+)\b/gi

/**
 * PR/issue URLs on non-github.com hosts (GHES, github.example, …).
 * Captured so wait clauses can keep them as unresolved conditions.
 */
const NON_GITHUB_PR_URL_RE =
    /https?:\/\/(?!(?:www\.)?github\.com\/)[^\s<>\]]+\/(?:pulls?|issues)\/(\d+)\b/gi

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
    /**
     * Prose named a pull request (`PR #N`, `/pull/N`). A closed ordinary
     * issue must not satisfy these waits.
     */
    requiresPullRequest?: boolean
}

export type SessionBlockerReference = {
    kind: 'session'
    sessionId: string
}

/**
 * A wait-clause cite we cannot resolve (e.g. bare `#43` with no unique linked
 * PR). The evaluator treats these as `unknown` so a sibling that *can* resolve
 * never clears the footer alone.
 */
export type UnresolvedBlockerReference = {
    kind: 'unresolved'
    reason: 'unqualified_bare' | 'unsupported_host' | 'unverifiable_condition'
    number: number
    /** Match offset — uniqueness when the same bare number appears twice. */
    at: number
}

export type BlockerReference =
    | GithubBlockerReference
    | SessionBlockerReference
    | UnresolvedBlockerReference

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

function unresolvedKey(ref: UnresolvedBlockerReference): string {
    return `unresolved:#${ref.number}@${ref.at}`
}

export function blockerReferenceKey(ref: BlockerReference): string {
    if (ref.kind === 'github') return githubKey(ref)
    if (ref.kind === 'session') return sessionKey(ref)
    return unresolvedKey(ref)
}

/**
 * True when `[start, end)` lies inside an unclosed `(...)` span.
 * Annotation / smuggled-condition parentheticals are handled by the
 * complete-match residual gate — cite extraction must not invent a second
 * dependency from `(#2966)` or similar.
 */
function isInsideParenthetical(text: string, start: number, end: number): boolean {
    const before = text.slice(0, start)
    const lastOpen = before.lastIndexOf('(')
    if (lastOpen < 0) return false
    const lastClose = before.lastIndexOf(')')
    if (lastClose > lastOpen) return false
    return text.slice(end).includes(')')
}

function pushUnique(out: BlockerReference[], seen: Set<string>, ref: BlockerReference): void {
    const key = blockerReferenceKey(ref)
    const existing = out.find((item) => blockerReferenceKey(item) === key)
    if (existing) {
        // Upgrade a prior hit if this occurrence carries a stronger merge / PR cue.
        if (ref.kind === 'github' && existing.kind === 'github') {
            if (ref.requiresMerge && !existing.requiresMerge) {
                existing.requiresMerge = true
            }
            if (ref.requiresPullRequest && !existing.requiresPullRequest) {
                existing.requiresPullRequest = true
            }
            if (existing.requiresMerge) existing.requiresPullRequest = true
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

type LinkedGithubPr = {
    owner: string
    repo: string
    number: number
    /** Parsed forge host from the URL (github.com or GHES). */
    host: string
}

function linkedGithubPrsFromExternalRefs(
    refs: readonly ExternalRef[] | null | undefined
): LinkedGithubPr[] {
    if (!refs?.length) return []
    const out: LinkedGithubPr[] = []
    for (const ref of refs) {
        if (ref.kind !== 'github_pr') continue
        let host = 'github.com'
        try {
            host = new URL(ref.url).hostname.toLowerCase()
        } catch {
            continue
        }
        if (host === 'www.github.com') host = 'github.com'
        const parsed = parseOwnerRepo(ref.repo)
        if (!parsed) continue
        if (!Number.isInteger(ref.number) || ref.number <= 0) continue
        out.push({
            owner: parsed.owner,
            repo: parsed.repo,
            number: ref.number,
            host
        })
    }
    return out
}

/**
 * Qualify a bare `#N` against linked external refs.
 *
 * Number uniqueness is checked across **all** forge hosts first (host is part
 * of PR identity). Only then may a sole github.com match become an anonymous
 * Variant A lookup — a sole GHES match stays unresolved.
 */
function qualifyBareNumber(
    number: number,
    linked: readonly LinkedGithubPr[]
): GithubBlockerReference | null {
    const matches = linked.filter((ref) => ref.number === number)
    if (matches.length !== 1) return null
    const sole = matches[0]!
    if (sole.host !== 'github.com') return null
    // Linked identity came from a github_pr externalRef — require PR metadata
    // so a mistyped link that points at a closed ordinary issue cannot clear.
    return {
        kind: 'github',
        owner: sole.owner,
        repo: sole.repo,
        number: sole.number,
        host: 'github.com',
        requiresPullRequest: true
    }
}

/** True when a linked non-github.com PR shares this owner/repo#N identity. */
function ownerRepoNumberTouchesNonGithubHost(
    owner: string,
    repo: string,
    number: number,
    linked: readonly LinkedGithubPr[]
): boolean {
    const ownerLower = owner.toLowerCase()
    const repoLower = repo.toLowerCase()
    return linked.some(
        (ref) =>
            ref.number === number
            && ref.owner.toLowerCase() === ownerLower
            && ref.repo.toLowerCase() === repoLower
            && ref.host !== 'github.com'
    )
}

/**
 * Slice of prose after a cite belonging to *this* clause only — cut before the
 * next conjunction / next cite so "to merge" on #43 cannot stick to #42.
 */
export function clauseWindowAfter(text: string, matchEnd: number, maxLen = 72): string {
    const rest = text.slice(matchEnd, Math.min(text.length, matchEnd + maxLen))
    const cut = rest.search(
        /\s+and\s+|\s+or\s+|,\s*(?:[A-Za-z0-9_.-]+\/|#)|(?:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\s*#)|(?:https?:\/\/)|(?:\/sessions\/)|(?:#\s*\d+)/i
    )
    return cut >= 0 ? rest.slice(0, cut) : rest
}

/**
 * True when prose treats a cite as the *condition for proceeding*.
 * Contextual mentions ("Context in …") stay non-dependencies.
 * Operator-action waits ("Waiting for operator approval on #42") keep the
 * cite as subject matter, not the clearance condition.
 */
export function refIsDependencyCondition(
    text: string,
    matchStart: number,
    matchEnd: number
): boolean {
    const before = text.slice(Math.max(0, matchStart - 80), matchStart)
    const after = clauseWindowAfter(text, matchEnd)
    const beforeTail = before.slice(-48)

    if (/\b(context(?:\s+in)?|see(?:\s+also)?|related(?:\s+to)?|for\s+context|fyi)\b/i.test(beforeTail)) {
        return false
    }

    // Operator action is the wait object — the cite is only the topic.
    if (
        /\b(operator\s+approval|approval\s+on|waiting\s+for\s+operator|needs?\s+operator|blocked_on_operator|human\s+(?:approval|input|decision))\b/i
            .test(before)
    ) {
        return false
    }

    if (/\b(waiting(?:\s+on|\s+for)?|blocked(?:\s+(?:on|until))?|depends\s+on|until|once|when)\b/i.test(before)) {
        return true
    }
    if (
        /\b(must\s+be\s+merged|to\s+merge|merges?\b|be\s+merged|to\s+close|before\s+(?:I|we|it|rollout|continu|merge)|so\s+(?:I|we)\s+can|finishing|finish)\b/i
            .test(after)
    ) {
        return true
    }
    return false
}

/** @deprecated Prefer {@link refIsDependencyCondition}. */
export function githubRefIsDependencyCondition(
    text: string,
    matchStart: number,
    matchEnd: number
): boolean {
    return refIsDependencyCondition(text, matchStart, matchEnd)
}

function hasMergeVerb(fragment: string): boolean {
    return (
        // merge / merges / merging / merged — same clearance predicate
        /\bmerg(?:e|es|ing|ed)\b/i.test(fragment)
        || /\bto\s+merge\b/i.test(fragment)
        || /\bmust\s+be\s+merged\b/i.test(fragment)
        || /\bbe\s+merged\b/i.test(fragment)
        // "to land" / "lands" / "landing" / "landed" means the change reached
        // the target branch — closed-unmerged must not clear (#2967).
        || /\bland(?:s|ing|ed)?\b/i.test(fragment)
        || /\bto\s+land\b/i.test(fragment)
    )
}

function hasCloseVerb(fragment: string): boolean {
    return /\b(?:to\s+)?clos(?:e|es|ed|ing)\b/i.test(fragment)
}

/**
 * Ambiguous GitHub completion cues (`finish`, `complete`, `done`) that are
 * not merge/land/close. Anonymous item state cannot tell "work finished"
 * from "closed unmerged" — keep these ineligible for auto-clear (#2967).
 */
export function githubRefHasAmbiguousCompletionPredicate(
    text: string,
    matchStart: number,
    matchEnd: number
): boolean {
    const after = clauseWindowAfter(text, matchEnd)
    const before = text.slice(Math.max(0, matchStart - 72), matchStart)
    if (hasMergeVerb(after) || hasMergeVerb(before)) return false
    if (hasCloseVerb(after) || hasCloseVerb(before)) return false
    // Suffix (`to finish`) and prefix (`Depends on finishing …`, `Waiting to
    // complete …`) — every accepted position for these cues is ineligible.
    return (
        /\b(?:to\s+)?(?:finish(?:ing)?|complete|done)\b/i.test(after)
        || /\b(?:finish(?:ing)?|complete|done)\b/i.test(before)
    )
}

/**
 * One cite token in a coordinated list — must match the same shapes
 * {@link parseBlockerReferences} extracts (`owner/repo#N`, URL, `PR #N`, bare `#N`).
 */
const SHARED_LIST_CITE =
    '(?:[A-Za-z0-9_.-]+\\/[A-Za-z0-9_.-]+\\s*#\\s*(?:PR\\s*)?\\d+|https?:\\/\\/\\S+\\/(?:pulls?|issues)\\/\\d+|(?:PRs?|pull\\s*requests?|issues?)\\s*#\\s*\\d+|#\\s*\\d+)'

/**
 * Trailing verb after a coordinated cite list: `A and B to merge`,
 * `A, B, and C to merge`. Only matches when this cite's own clause window
 * has no verb (so mixed `A to close and B to merge` does not leak merge onto A).
 * Ambiguous list scopes fail closed (no shared predicate).
 */
function sharedListTrailingFragment(text: string, matchEnd: number): string | null {
    // Own clause must not already carry a verb. Pure list separators (`,`)
    // left by clauseWindowAfter cutting at the next `and` cite are empty.
    const own = clauseWindowAfter(text, matchEnd).trim()
    if (own.length > 0 && !/^,+$/.test(own)) return null
    const rest = text.slice(matchEnd)
    // Comma / Oxford-comma / and between cites, then a trailing predicate.
    const shared = rest.match(
        new RegExp(
            `^(?:(?:\\s*,\\s*(?:and\\s+)?|\\s+and\\s+)${SHARED_LIST_CITE})+(\\s+.+)$`,
            'i'
        )
    )
    return shared?.[1] ?? null
}

function sharedListMergePredicate(text: string, matchEnd: number): boolean {
    const trailing = sharedListTrailingFragment(text, matchEnd)
    return Boolean(trailing && hasMergeVerb(trailing))
}

/**
 * Sibling wait conditions the hub cannot verify (operator sign-off, human
 * approval, …). When present beside resolvable cites, keep an unresolved
 * entry so closing the cite alone cannot hide the badge.
 */
const UNVERIFIABLE_OPERATOR_CONDITION_RE =
    /\b(?:and|,)\s+(?:the\s+)?(?:operator(?:'s)?\s+sign[- ]?off|operator\s+sign[- ]?off|operator\s+approval(?!\s+on\b)|human\s+(?:approval|sign[- ]?off|decision|input)|manual\s+(?:approval|sign[- ]?off))\b/gi

/** Free-standing approval / sign-off phrases (e.g. a joined summary line). */
const UNVERIFIABLE_APPROVAL_PHRASE_RE =
    /\b(?:requires?\s+(?:(?:production|manual|human|operator)\s+)?approval|production\s+approval|operator(?:'s)?\s+sign[- ]?off|human\s+(?:approval|sign[- ]?off|decision))\b/gi

function collectUnverifiableOperatorConditions(text: string): UnresolvedBlockerReference[] {
    const out: UnresolvedBlockerReference[] = []
    const seenAt = new Set<number>()
    const pushAt = (index: number) => {
        if (seenAt.has(index)) return
        seenAt.add(index)
        out.push({
            kind: 'unresolved',
            reason: 'unverifiable_condition',
            // No GitHub number — uniqueness via `at`.
            number: 0,
            at: index
        })
    }

    UNVERIFIABLE_OPERATOR_CONDITION_RE.lastIndex = 0
    for (const match of text.matchAll(UNVERIFIABLE_OPERATOR_CONDITION_RE)) {
        const index = match.index ?? 0
        // Only treat as a wait sibling when the surrounding prose is a wait clause.
        const before = text.slice(Math.max(0, index - 80), index)
        if (!/\b(waiting(?:\s+on|\s+for)?|blocked(?:\s+(?:on|until))?|depends\s+on|until)\b/i.test(before)) {
            continue
        }
        pushAt(index)
    }

    // Joined action+summary (or a multi-sentence note) can put an approval
    // condition on its own line without an "and" conjunction.
    UNVERIFIABLE_APPROVAL_PHRASE_RE.lastIndex = 0
    for (const match of text.matchAll(UNVERIFIABLE_APPROVAL_PHRASE_RE)) {
        pushAt(match.index ?? 0)
    }

    return out
}

/**
 * True when prose near a GitHub cite states that merge (not mere close) is
 * the clearance condition. Verb is bound to this cite's clause window, or to
 * a shared trailing predicate on a coordinated list (`#42 and #43 to merge`).
 *
 * Default is **false** (bare cites clear on close). Unrecognised *predicate*
 * residue is not handled here — see {@link githubRefHasUnclassifiedPredicate}
 * which routes to `unverifiable_condition` so "nothing" is not doing double
 * duty for "no predicate" and "predicate I failed to classify" (#2966).
 */
export function githubRefRequiresMerge(
    text: string,
    matchStart: number,
    matchEnd: number
): boolean {
    const after = clauseWindowAfter(text, matchEnd)
    if (hasMergeVerb(after)) return true
    if (sharedListMergePredicate(text, matchEnd)) return true
    const before = text.slice(Math.max(0, matchStart - 72), matchStart)
    // Prefix form (`Waiting to land …`, `Depends on … merge …`) must use the
    // same merge/land predicate as the suffix form — not merge-verbs alone.
    if (
        /\b(until|when|after|once|waiting(?:\s+on|\s+for)?|blocked(?:\s+until|\s+on)?|depends\s+on)\b/i
            .test(before)
        && hasMergeVerb(before)
        && !/\bclos(?:e|es|ed|ing)\b/i.test(after)
    ) {
        return true
    }
    return false
}

/**
 * Keep letters/numbers of any script; strip everything else (punct, symbols,
 * marks, format/ZWJ, VS16). A P/S/Z deny-list left invisible residue on ❤️ /
 * 👨‍👩‍👧 and false-unverifiable bare cites (#2966). One helper — two copies is
 * how the `landed` dual-vocab hole started.
 */
function stripNonLetterNumberResidue(fragment: string): string {
    return fragment.replace(/[^\p{L}\p{N}]+/gu, ' ')
}

/**
 * Strip wait-cue / cite-type scaffolding and bare-cite noise from a clause
 * window. Non-empty residue means a clearance predicate was stated beside
 * the cite. Sibling URL / slug cites in the before-window must not count as
 * predicate text (e.g. `Waiting on <url> and owner/repo#N`).
 *
 * Politeness / punctuation / emoji are noise on bare cites — leaving them
 * would collapse the bare-cite majority into `unverifiable_condition` (#2966).
 */
function stripWaitScaffoldingResidue(fragment: string): string {
    return stripNonLetterNumberResidue(
        fragment
            .replace(/https?:\/\/\S+/gi, ' ')
            .replace(
                /\b[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\s*#\s*(?:PR\s*)?\d+)?\b/gi,
                ' '
            )
            .replace(/\/sessions\/[0-9a-f-]{36}/gi, ' ')
            .replace(
                /\b(waiting(?:\s+on|\s+for)?|blocked(?:\s+(?:on|until))?|depends\s+on|until|once|when|after|retry\s+once)\b/gi,
                ' '
            )
            .replace(/\b(?:upstream\s+)?(?:prs?|pull\s*requests?|issues?)\b/gi, ' ')
            .replace(/\b(?:peer|session)\b/gi, ' ')
            .replace(/\b(?:and|or)\b/gi, ' ')
            .replace(/\b(?:please|thanks|thank\s+you|thx|ty)\b/gi, ' ')
    ).trim()
}

/**
 * Residual prose for complete-match: same L/N residue strip as the
 * unclassified predicate check so trailing `.` / politeness / ZWJ emoji
 * cannot fail the scaffolding allow-list on an otherwise bare cite, while
 * CJK residue still fails the English scaffolding allow-list (keep the badge).
 */
function normalizeCompleteMatchResidual(residual: string): string {
    return stripNonLetterNumberResidue(
        residual.replace(/\b(?:please|thanks|thank\s+you|thx|ty)\b/gi, ' ')
    )
        .replace(/\s+/g, ' ')
        .trim()
}

/**
 * True when the cite's clause windows still contain predicate residue after
 * wait scaffolding is stripped, and that residue was not classified as
 * merge, close, or ambiguous completion. Routes to `unverifiable_condition`
 * so bare cites (empty residue) keep clear-on-close while "ships" / drifted
 * inflections cannot false-clear (#2966).
 */
export function githubRefHasUnclassifiedPredicate(
    text: string,
    matchStart: number,
    matchEnd: number
): boolean {
    const after = clauseWindowAfter(text, matchEnd)
    const before = text.slice(Math.max(0, matchStart - 72), matchStart)
    if (hasMergeVerb(after) || hasMergeVerb(before) || sharedListMergePredicate(text, matchEnd)) {
        return false
    }
    if (hasCloseVerb(after) || hasCloseVerb(before)) return false
    if (githubRefHasAmbiguousCompletionPredicate(text, matchStart, matchEnd)) {
        return false
    }
    const afterResidue = stripWaitScaffoldingResidue(after)
    const beforeResidue = stripWaitScaffoldingResidue(before)
    if (afterResidue.length > 0 || beforeResidue.length > 0) return true
    const shared = sharedListTrailingFragment(text, matchEnd)
    if (shared && stripWaitScaffoldingResidue(shared).length > 0) return true
    return false
}

function githubRefRequiresPullRequest(
    text: string,
    matchStart: number,
    matchEnd: number,
    urlKind?: string
): boolean {
    if (urlKind === 'pull') return true
    const before = text.slice(Math.max(0, matchStart - 48), matchStart)
    if (/\b(PRs?|pull\s*requests?)\b/i.test(before)) return true
    // Inline shorthand: `owner/repo#PR 42` / `#PR 42` — the PR marker sits
    // inside the cite span, not in the prefix window before it.
    return /#\s*PR\s*\d+/i.test(text.slice(matchStart, matchEnd))
}

function maybeGithubDependency(
    text: string,
    matchStart: number,
    matchEnd: number,
    ref: GithubBlockerReference,
    urlKind?: string
): GithubBlockerReference | UnresolvedBlockerReference | null {
    if (!refIsDependencyCondition(text, matchStart, matchEnd)) return null
    // finish/complete/done without merge/close — GitHub item state cannot
    // distinguish "work finished" from closed-unmerged (#2967).
    if (githubRefHasAmbiguousCompletionPredicate(text, matchStart, matchEnd)) {
        return {
            kind: 'unresolved',
            reason: 'unverifiable_condition',
            number: ref.number,
            at: matchStart
        }
    }
    // Predicate stated but not classified (ships / hits main / drifted
    // inflection) — same outlet as ambiguous completion. Bare cites have
    // empty residue and fall through to clear-on-close (#2966).
    if (githubRefHasUnclassifiedPredicate(text, matchStart, matchEnd)) {
        return {
            kind: 'unresolved',
            reason: 'unverifiable_condition',
            number: ref.number,
            at: matchStart
        }
    }
    const requiresMerge = githubRefRequiresMerge(text, matchStart, matchEnd) || undefined
    const requiresPullRequest =
        ref.requiresPullRequest === true
        || requiresMerge
        || githubRefRequiresPullRequest(text, matchStart, matchEnd, urlKind)
        || undefined
    return {
        ...ref,
        requiresMerge,
        requiresPullRequest: requiresPullRequest || undefined
    }
}

function maybeSessionDependency(
    text: string,
    matchStart: number,
    matchEnd: number,
    sessionId: string
): SessionBlockerReference | null {
    if (!refIsDependencyCondition(text, matchStart, matchEnd)) return null
    // Peer dependency cues also accept "peer" / "session" immediately before.
    const before = text.slice(Math.max(0, matchStart - 80), matchStart)
    const after = clauseWindowAfter(text, matchEnd)
    const hasPeerCue = /\b(peer|session|waiting(?:\s+on|\s+for)?|blocked(?:\s+(?:on|until))?|depends\s+on)\b/i
        .test(before)
        || /\b(finishing|finish|done|complete)\b/i.test(after)
    if (!hasPeerCue && !/\b(waiting|blocked|depends|until)\b/i.test(before)) {
        // refIsDependencyCondition already true from a generic wait cue — OK.
    }
    return { kind: 'session', sessionId }
}

/**
 * Parse resolvable blocker references from notify prose.
 *
 * Returns `[]` when nothing is safely resolvable — callers must leave the
 * session status alone rather than guess. Unqualified bare numbers inside a
 * wait clause become `unresolved` entries (not dropped).
 */
export function parseBlockerReferences(
    text: string,
    options: ParseBlockerReferencesOptions = {}
): BlockerReference[] {
    if (typeof text !== 'string' || text.trim().length === 0) return []
    text = canonicalizeBlockerProbeText(text)
    if (text.length === 0) return []

    const out: BlockerReference[] = []
    const seen = new Set<string>()
    const linked = linkedGithubPrsFromExternalRefs(options.externalRefs)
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
        const urlKind = match[3]
        const number = Number(match[4])
        if (!owner || !repo || !Number.isInteger(number) || number <= 0) continue
        const index = match.index ?? 0
        const end = index + match[0].length
        if (isInsideParenthetical(text, index, end)) continue
        claim(index, end)
        const dep = maybeGithubDependency(text, index, end, {
            kind: 'github',
            owner,
            repo,
            number,
            host: 'github.com'
        }, urlKind)
        if (dep) pushUnique(out, seen, dep)
    }

    // Non-github.com PR/issue URLs in a wait clause → unresolved (do not drop).
    NON_GITHUB_PR_URL_RE.lastIndex = 0
    for (const match of text.matchAll(NON_GITHUB_PR_URL_RE)) {
        const number = Number(match[1])
        if (!Number.isInteger(number) || number <= 0) continue
        const index = match.index ?? 0
        const end = index + match[0].length
        if (isClaimed(index, end)) continue
        if (isInsideParenthetical(text, index, end)) continue
        claim(index, end)
        if (!refIsDependencyCondition(text, index, end)) continue
        pushUnique(out, seen, {
            kind: 'unresolved',
            reason: 'unsupported_host',
            number,
            at: index
        })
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
        if (isInsideParenthetical(text, index, end)) continue
        claim(index, end)
        // Host is part of PR identity: a linked GHES PR at this slug#N makes
        // github.com shorthand ambiguous (or non-public-only). Explicit
        // github.com URLs are handled above and already claimed.
        if (ownerRepoNumberTouchesNonGithubHost(parsed.owner, parsed.repo, number, linked)) {
            pushUnique(out, seen, {
                kind: 'unresolved',
                reason: 'unqualified_bare',
                number,
                at: index
            })
            continue
        }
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
        const end = index + match[0].length
        if (isInsideParenthetical(text, index, end)) continue
        claim(index, end)
        const dep = maybeSessionDependency(text, index, end, sessionId)
        if (dep) pushUnique(out, seen, dep)
    }

    // Bare UUIDs only when the surrounding prose clearly names a session
    // dependency — otherwise commit hashes / random ids would false-clear.
    SESSION_UUID_RE.lastIndex = 0
    for (const match of text.matchAll(SESSION_UUID_RE)) {
        const sessionId = match[0]?.toLowerCase()
        if (!sessionId || sessionId === selfId) continue
        const index = match.index ?? 0
        if (isClaimed(index, index + match[0].length)) continue
        const end = index + match[0].length
        if (isInsideParenthetical(text, index, end)) continue
        if (!refIsDependencyCondition(text, index, end)) continue
        const before = text.slice(Math.max(0, index - 48), index).toLowerCase()
        const sessionCue = /\b(session|peer|waiting on|blocked on|depends on|\/sessions\/)\b/.test(before)
            || /\bsession\b/.test(before)
        if (!sessionCue) continue
        claim(index, end)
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
        if (isInsideParenthetical(text, claimStart, end)) continue
        if (!refIsDependencyCondition(text, claimStart, end)) continue
        claim(claimStart, end)
        // Explicit "issue #N" must not resolve against a linked github_pr —
        // the number can collide across repos while the issue stays open.
        const kindPrefix = `${match[1] ?? ''}${match[2] ?? ''}`.toLowerCase()
        if (/\bissues?\b/.test(kindPrefix)) {
            pushUnique(out, seen, {
                kind: 'unresolved',
                reason: 'unqualified_bare',
                number,
                at: claimStart
            })
            continue
        }
        const qualified = qualifyBareNumber(number, linked)
        if (!qualified) {
            // Wait clause named this number but we cannot verify it — keep as
            // unknown so a sibling resolved cite cannot clear alone.
            pushUnique(out, seen, {
                kind: 'unresolved',
                reason: 'unqualified_bare',
                number,
                at: claimStart
            })
            continue
        }
        const dep = maybeGithubDependency(text, claimStart, end, qualified)
        if (dep) pushUnique(out, seen, dep)
    }

    // Unverifiable sibling conditions ("… and operator sign-off") keep the
    // badge even when every cite resolves.
    if (out.some((ref) => ref.kind === 'github' || ref.kind === 'session')) {
        for (const unverifiable of collectUnverifiableOperatorConditions(text)) {
            pushUnique(out, seen, unverifiable)
        }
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
 * Locate the prose span that named this dependency cite.
 * Returns null when the cite cannot be found (should not clear).
 */
function findDependencyCiteSpan(
    text: string,
    ref: GithubBlockerReference | SessionBlockerReference
): { start: number; end: number } | null {
    if (ref.kind === 'session') {
        const path = `/sessions/${ref.sessionId}`
        const pathAt = text.toLowerCase().indexOf(path)
        if (pathAt >= 0) return { start: pathAt, end: pathAt + path.length }
        const bareAt = text.toLowerCase().indexOf(ref.sessionId)
        if (bareAt >= 0) return { start: bareAt, end: bareAt + ref.sessionId.length }
        return null
    }

    const owner = ref.owner.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const repo = ref.repo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

    const urlRe = new RegExp(
        `https?:\\/\\/(?:www\\.)?github\\.com\\/${owner}\\/${repo}\\/(?:pull|issues)\\/${ref.number}\\b`,
        'i'
    )
    const urlMatch = urlRe.exec(text)
    if (urlMatch && urlMatch.index != null) {
        return { start: urlMatch.index, end: urlMatch.index + urlMatch[0].length }
    }

    const slugRe = new RegExp(
        `\\b${owner}\\/${repo}\\s*#\\s*(?:PR\\s*)?${ref.number}\\b`,
        'i'
    )
    const slugMatch = slugRe.exec(text)
    if (slugMatch && slugMatch.index != null) {
        return { start: slugMatch.index, end: slugMatch.index + slugMatch[0].length }
    }

    // Bare / prefixed #N (linked externalRefs path). Claim from `#` so a
    // leading whitespace/opener is not treated as cite text.
    const bareRe = new RegExp(
        `(?:(?:^|[\\s([{])(?:(?:PRs?|pull\\s*requests?|issues?)\\s*)?#\\s*|\\b(?:PRs?|pull\\s*requests?|issues?)\\s+#\\s*)${ref.number}\\b`,
        'i'
    )
    const bareMatch = bareRe.exec(text)
    if (bareMatch && bareMatch.index != null) {
        const hashOffset = bareMatch[0].search(/#/)
        const start = hashOffset >= 0 ? bareMatch.index + hashOffset : bareMatch.index
        return { start, end: bareMatch.index + bareMatch[0].length }
    }
    return null
}

/**
 * Any parenthetical is an unverified residual condition. Annotation
 * allowlists (`(#N)`, bare tags, even `Lane A`) repeatedly smuggled waits;
 * one rule — no parentheses in a complete match — ends that treadmill.
 */
function rejectIfParenthetical(text: string): boolean {
    return /\([^)]*\)/.test(text)
}

/**
 * Residual prose after removing the single cite must be only supported wait
 * scaffolding (cues that introduce the cite / merge predicate). Anything else
 * is an unverified condition — keep the badge.
 *
 * Peer waits that name specific work (`finishing the rebase`) are not
 * generic session-completion waits: Variant A cannot verify that work, so
 * they stay out of the scaffolding set.
 */
const SUPPORTED_SINGLE_WAIT_SCAFFOLDING_RE =
    /^(?:waiting(?:\s+on|\s+for)?|blocked(?:\s+(?:on|until))?|depends\s+on|until|once|when|retry\s+once)(?:\s+(?:upstream\s+)?(?:prs?|pull\s*requests?|issues?))?(?:\s+peer|\s+session)?(?:\s+(?:to\s+)?(?:merg(?:e|es|ing|ed)|land(?:s|ing|ed)?|close|finish(?:ing)?|done|complete|be\s+merged|must\s+be\s+merged))?\.?$|^(?:(?:to\s+)?(?:merg(?:e|es|ing|ed)|must\s+be\s+merged|be\s+merged|land(?:s|ing|ed)?))\.?$/i

/**
 * Merge / land / close predicates are GitHub clearance conditions. A peer
 * `done` footer cannot verify them — keep those waits for Variant B.
 */
const PEER_UNVERIFIED_PREDICATE_RE =
    /\b(?:merge|merges|merged|merging|land|lands|landed|landing|close|closes|closed|closing|be\s+merged|must\s+be\s+merged)\b/i

export function isCompleteSingleDependencyWait(
    text: string,
    ref: GithubBlockerReference | SessionBlockerReference
): boolean {
    text = canonicalizeBlockerProbeText(text)
    if (rejectIfParenthetical(text)) return false
    const span = findDependencyCiteSpan(text, ref)
    if (!span) return false
    const residual = normalizeCompleteMatchResidual(
        `${text.slice(0, span.start)} ${text.slice(span.end)}`
    )
    if (residual.length === 0) return false
    if (!SUPPORTED_SINGLE_WAIT_SCAFFOLDING_RE.test(residual)) return false
    // Second pass over the *closed* scaffolding vocabulary — the allow-list
    // admits no free text, so this only partitions enumerated predicates
    // (merge/land/close) away from peer completion, rather than filtering
    // arbitrary prose.
    if (ref.kind === 'session' && PEER_UNVERIFIED_PREDICATE_RE.test(residual)) {
        return false
    }
    return true
}

/**
 * Refs eligible for Variant A auto-clear: exactly one GitHub dependency, and
 * the whole probe is a complete match of supported scaffolding around that
 * cite. Returns `[]` (keep the badge) for multi-dep waits, unresolved
 * siblings, peer session waits, or any unrecognised residual condition.
 *
 * Peer auto-clear is deferred (#2992): timestamps + delivery cannot prove the
 * completion belongs to the work the waiter cited. Peer waits stay
 * manual-acknowledgement-only — not offered for auto-clear, so they are not
 * silent forever-waits created by the sweep.
 */
export function selectAutoClearableBlockerReferences(
    text: string,
    options: ParseBlockerReferencesOptions = {}
): BlockerReference[] {
    const refs = parseBlockerReferences(text, options)
    if (refs.length === 0) return []
    if (refs.some((ref) => ref.kind === 'unresolved')) return []
    // GitHub only until #2992 supplies a durable completion↔work link.
    const clearable = refs.filter(
        (ref): ref is GithubBlockerReference => ref.kind === 'github'
    )
    if (clearable.length !== 1) return []
    const sole = clearable[0]!
    if (!isCompleteSingleDependencyWait(text, sole)) return []
    return [sole]
}

/**
 * `clampNotifyNote` appends U+2026 when the stored display note was truncated.
 * Parsing a clipped note can invent the wrong `#N` (e.g. `#192…` → `#192`).
 */
export function isClippedNotifyNote(note: string | null | undefined): boolean {
    return typeof note === 'string' && note.includes('…')
}
