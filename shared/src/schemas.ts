import { z } from 'zod'
import { SessionReadStateSchema } from './sessionReadState'
import { COPILOT_AGENT_MODES, type CopilotAgentMode } from './copilotModes'
import { CODEX_COLLABORATION_MODES, PERMISSION_MODES } from './modes'
import { AgentConfigDescriptorSchema } from './agentConfig'
import { getGitHubIssueUrlForRepo, githubIssueIdentityKey, githubPrIdentityKey, isValidGitHubHost } from './projectRegistry'

export const PermissionModeSchema = z.enum(PERMISSION_MODES)
export const CodexCollaborationModeSchema = z.enum(CODEX_COLLABORATION_MODES)
/** Accept legacy `fleet` (was briefly a peer mode) and coerce to interactive. */
export const CopilotAgentModeSchema = z.union([
    z.enum(COPILOT_AGENT_MODES),
    z.literal('fleet').transform((): CopilotAgentMode => 'interactive'),
])
export const SessionEndReasonSchema = z.enum(['completed', 'terminated', 'error', 'handoff', 'cleared'])
/** OpenCode-only durable operation. No native identity change or filesystem rewind. */
export const OpenCodeRewindSchema = z.object({
    operationId: z.string().min(1), nativeSessionId: z.string().min(1), workerId: z.string().min(1),
    workerPid: z.number().int().positive().optional(), workerStartMarker: z.string().min(1).optional(),
    requestedLocalId: z.string().min(1), nativeMessageId: z.string().min(1),
    cutoffSeq: z.number().int().positive(), sourceEpoch: z.number().int().nonnegative(),
    sourceMaxSeq: z.number().int().nonnegative(), reservationVersion: z.number().int().nonnegative(),
    sourceTranscriptHash: z.string().regex(/^[a-f0-9]{64}$/),
    phase: z.enum(['reserved', 'prepared', 'unknown', 'committed', 'rejected']),
    sourceHash: z.string().optional(), prefixHash: z.string().optional()
})
export type OpenCodeRewindOperation = z.infer<typeof OpenCodeRewindSchema>
export type SessionEndReason = z.infer<typeof SessionEndReasonSchema>

const MetadataSummarySchema = z.object({
    text: z.string(),
    updatedAt: z.number()
})

const ConversationHistoryCapabilitiesSchema = z.object({
    forkCurrent: z.boolean().optional(),
    forkLatestCompleted: z.boolean().optional(),
    forkAtMessage: z.boolean().optional(),
    rewindToMessage: z.boolean().optional(),
    /** Runner answers fork-preview boundary questions for this session. */
    forkPreview: z.boolean().optional()
})

// Written to an archived OpenCode source before the runner is asked to spawn.
// The stable replacement id makes retrying a lost RPC acknowledgement safe.
export const OpencodeClearOperationSchema = z.object({
    replacementSessionId: z.string(),
    state: z.enum(['reserved', 'abort-needed', 'cleanup-confirmed', 'finalizing', 'pending', 'failed', 'completed', 'aborted']),
    updatedAt: z.number(),
    error: z.string().optional()
})
export type OpencodeClearOperation = z.infer<typeof OpencodeClearOperationSchema>

const SessionCapabilitiesSchema = z.object({
    concurrentClients: z.boolean().optional(),
    terminal: z.boolean().optional(),
    /** Claude runner keeps an automatic steer queued while a decision is open. */
    automaticSteer: z.boolean().optional(),
    conversationHistory: ConversationHistoryCapabilitiesSchema.optional()
})

export type ConversationHistoryCapabilities = z.infer<typeof ConversationHistoryCapabilitiesSchema>

export const WorktreeMetadataSchema = z.object({
    basePath: z.string(),
    branch: z.string(),
    name: z.string(),
    worktreePath: z.string().optional(),
    createdAt: z.number().optional()
})

export type WorktreeMetadata = z.infer<typeof WorktreeMetadataSchema>

/** owner/name — GitHub-style repo slug (no leading slash, exactly one slash). */
export const GithubRepoSlugSchema = z.string()
    .max(140, 'owner/name is too long')
    .regex(
        /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/,
        'expected owner/name'
    )

/**
 * Structured link from a HAPI session to an external contribution surface.
 * v1: GitHub pull requests only. Do not parse session titles for this identity.
 * tiann/hapi#1160 / #1163.
 *
 * Optional forge snapshot fields are GitHub-shaped facts only. Babysit / Meta
 * vocabulary lives in estate display config (`pr-chip-display.json`), not here.
 */

/** PR open/closed/merged/draft as reported by GitHub (cached). */
export const GithubPrOpenStateSchema = z.enum(['open', 'closed', 'merged', 'draft'])
export type GithubPrOpenState = z.infer<typeof GithubPrOpenStateSchema>

/** CI / status-check rollup (cached). */
export const GithubPrChecksSchema = z.enum(['pass', 'fail', 'pending', 'none', 'unknown'])
export type GithubPrChecks = z.infer<typeof GithubPrChecksSchema>

/**
 * Merge readiness subset of GitHub `mergeStateStatus` (cached).
 * Not a babysit disposition — estate codes overlay presentation.
 */
export const GithubPrMergeSchema = z.enum([
    'clean',
    'conflicting',
    'blocked',
    'behind',
    'unstable',
    'draft',
    'unknown'
])
export type GithubPrMerge = z.infer<typeof GithubPrMergeSchema>

export const GithubPrExternalRefSchema = z.object({
    kind: z.literal('github_pr'),
    repo: GithubRepoSlugSchema,
    number: z.number().int().positive(),
    url: z.string().url(),
    role: z.enum(['primary', 'secondary']),
    // Optional provenance. Absent source reads as trusted ('user') for pre-#1162 refs.
    source: z.enum(['agent', 'user', 'inferred']).optional(),
    linkedAt: z.number().int().positive().optional(),
    // Optional cached forge snapshot. Not live GitHub; browser never queries.
    openState: GithubPrOpenStateSchema.optional(),
    checks: GithubPrChecksSchema.optional(),
    merge: GithubPrMergeSchema.optional(),
    statusCheckedAt: z.number().int().positive().optional(),
    // Opaque estate classifier code; only pr-chip-display estateCodes interpret it.
    estateCode: z.string().min(1).max(64).optional()
}).superRefine((ref, ctx) => {
    let parsed: URL
    try {
        parsed = new URL(ref.url)
    } catch {
        ctx.addIssue({
            code: 'custom',
            path: ['url'],
            message: 'expected GitHub PR URL matching repo and number'
        })
        return
    }
    const pathOk = parsed.pathname === `/${ref.repo}/pull/${ref.number}`
        || parsed.pathname === `/${ref.repo}/pull/${ref.number}/`
    if (parsed.protocol !== 'https:' || !isValidGitHubHost(parsed.hostname) || !pathOk) {
        ctx.addIssue({
            code: 'custom',
            path: ['url'],
            message: 'expected GitHub PR URL matching repo and number'
        })
    }
})

export type GithubPrExternalRef = z.infer<typeof GithubPrExternalRefSchema>

/**
 * A plain GitHub issue link (hapi#235/#238) — a session attached to an issue
 * it's working, not a pull request. Distinct kind (not a looser github_pr)
 * so chip rendering and identity never confuse the two even when they share
 * owner/repo#N against the same host.
 */
export const GithubIssueExternalRefSchema = z.object({
    kind: z.literal('github_issue'),
    repo: GithubRepoSlugSchema,
    number: z.number().int().positive(),
    url: z.string().url(),
    // Required (unlike github_pr's optional linkedAt): every live writer
    // (sessionCache.linkIssue, applyLinkIssue) always sets it, and
    // getLinkedGithubIssue (web/src/lib/externalRefs.ts) relies on it being
    // present to pick the most-recently-linked issue after a merge appends
    // refs out of link order.
    linkedAt: z.number().int().positive()
}).superRefine((ref, ctx) => {
    let parsed: URL
    try {
        parsed = new URL(ref.url)
    } catch {
        ctx.addIssue({
            code: 'custom',
            path: ['url'],
            message: 'expected GitHub issue URL matching repo and number'
        })
        return
    }
    const pathOk = parsed.pathname === `/${ref.repo}/issues/${ref.number}`
        || parsed.pathname === `/${ref.repo}/issues/${ref.number}/`
    // Userinfo (`https://github.com@evil.example/...`) parses fine via `new
    // URL()` — `evil.example` is the real host, `github.com` is just a
    // discarded username component — but renders in IssueRefChip as a
    // trustworthy-looking link to a host it doesn't actually point at. No
    // host allowlist backstops this for issues (see below), so check this
    // explicitly rather than relying on an allowlist rejecting the real host.
    if (parsed.username || parsed.password) {
        ctx.addIssue({
            code: 'custom',
            path: ['url'],
            message: 'expected GitHub issue URL matching repo and number'
        })
        return
    }
    // No isValidGitHubHost allowlist check here, unlike GithubPrExternalRefSchema
    // (operator decision, hapi#238): a GHE board's host is already validated by
    // the board-add host allowlist (getAllowedBoardHosts) before any item from
    // it reaches this path, and the result is only ever stored as display data,
    // never used to shell out `gh` against the host — no SSRF-class exposure to
    // gate here the way the PR link-by-URL flow needs to.
    if (parsed.protocol !== 'https:' || !pathOk) {
        ctx.addIssue({
            code: 'custom',
            path: ['url'],
            message: 'expected GitHub issue URL matching repo and number'
        })
    }
})

export type GithubIssueExternalRef = z.infer<typeof GithubIssueExternalRefSchema>

export const ExternalRefSchema = z.discriminatedUnion('kind', [
    GithubIssueExternalRefSchema,
    GithubPrExternalRefSchema
])
export type ExternalRef = z.infer<typeof ExternalRefSchema>

export const MAX_EXTERNAL_REFS = 32

/** Array boundary: at most one github_pr with role primary; bounded count; no duplicate identity (PR or issue). */
export const ExternalRefsSchema = z.array(ExternalRefSchema)
    .max(MAX_EXTERNAL_REFS, `at most ${MAX_EXTERNAL_REFS} external refs are allowed`)
    .superRefine((refs, ctx) => {
    if (refs.filter((ref) => ref.kind === 'github_pr' && ref.role === 'primary').length > 1) {
        ctx.addIssue({
            code: 'custom',
            message: 'at most one primary GitHub PR is allowed'
        })
    }
    const identities = new Set<string>()
    refs.forEach((ref, index) => {
        const key = ref.kind === 'github_pr'
            ? githubPrIdentityKey(ref.repo, ref.number, ref.url)
            : githubIssueIdentityKey(ref.repo, ref.number, ref.url)
        if (identities.has(key)) {
            ctx.addIssue({
                code: 'custom',
                path: [index],
                message: 'duplicate external ref identity'
            })
        }
        identities.add(key)
    })
})
export type ExternalRefs = z.infer<typeof ExternalRefsSchema>

/**
 * Parses an `unknown` value (raw, possibly attacker- or bug-controlled
 * metadata) into a validated `ExternalRef[]`, silently dropping any element
 * that doesn't parse — never throwing, never returning a malformed element
 * (Codex review, hapi#238). Every call site that reads `metadata.externalRefs`
 * off a stored or incoming session row before passing it to identity-
 * comparing helpers (which assume every element is a valid, kind-tagged ref)
 * must go through this rather than an unchecked
 * `Array.isArray(...) ? (value as ExternalRef[]) : []` cast — a cast confirms
 * the value is *an* array, never that its elements are valid refs, and a
 * single malformed one (legacy row, out-of-band writer, generic
 * `update-metadata` socket path with `z.unknown()` metadata) can crash a
 * caller that assumes `.kind`/`.repo`/`.number` are present. This only
 * enforces per-element shape — the array-level constraints above (max count,
 * one primary PR, no duplicate identity) still apply to the cleaned result
 * via `ExternalRefsSchema` at the normal parse call sites.
 */
export function toValidExternalRefs(value: unknown): ExternalRef[] {
    if (!Array.isArray(value)) return []
    return value.flatMap(item => {
        const result = ExternalRefSchema.safeParse(item)
        return result.success ? [result.data] : []
    })
}

/**
 * Accepts the full GitHub issue URL (any configured host — GHE boards are a
 * real board-feature use case, e.g. a view-scoped `lhs.ghe.com` board) and
 * the `owner/repo#N` shorthand, with an optional `host:` prefix for a non-
 * github.com issue (`owner/repo#N` alone still defaults to github.com) —
 * `hapi link-issue <url|[host:]owner/repo#N>`, hapi#235/#238. Before the
 * `host:` prefix existed, shorthand had no way to express a GHE issue at
 * all and always resolved to github.com regardless, risking a confidently-
 * wrong link for anyone guessing at syntax for a GHE item (design-consult
 * review). No `isValidGitHubHost` allowlist check, unlike
 * `GithubPrExternalRefSchema` (operator decision, hapi#238): the result is
 * only ever stored as display data in `metadata.externalRefs`, never used
 * to shell out `gh` against the host, so there's no SSRF-class exposure to
 * gate the way the PR link-by-URL flow needs to — and a board's own host is
 * already validated by the board-add host allowlist before any item from it
 * reaches this path.
 *
 * Lives in `shared/` (not hub-only) so both the hub REST route and the MCP
 * tool's socket-based write path (which never touches that route) validate
 * identically instead of maintaining two copies of the same regex.
 */
function finishIssueMatch(host: string, repo: string, numberRaw: string): { url: string; repo: string; number: number } | null {
    const number = Number(numberRaw)
    if (!Number.isFinite(number) || number <= 0) return null
    return { url: getGitHubIssueUrlForRepo(repo, number, host), repo, number }
}

// GitHub owner/org and repo names are only ever letters, digits, hyphens,
// underscores, and periods — never URL delimiters. A loose `[^/\s#]+` class
// would let an input like `owner/repo?tab=x#12` capture "repo?tab=x" as the
// repo component, producing a malformed URL a browser mis-resolves (Codex
// review).
const ISSUE_GH_NAME_SEGMENT = '[A-Za-z0-9_.-]+'
// Hostname characters plus an optional `:port` — not a loose "anything but a
// path/fragment delimiter" class, which would also accept `?`/`=`/`@` and
// open a delimiter-injection / host-confusion gap (Codex review). The
// captured text is still re-checked against isValidGitHubHost above; this
// regex only bounds what *can* be captured as a host.
const ISSUE_URL_HOST_SEGMENT = '[A-Za-z0-9.-]+(?::\\d+)?'
const ISSUE_URL_RE = new RegExp(`^(?:https?:\\/\\/)?(${ISSUE_URL_HOST_SEGMENT})\\/(${ISSUE_GH_NAME_SEGMENT}\\/${ISSUE_GH_NAME_SEGMENT})\\/issues\\/(\\d+)\\/?(?:[/?#].*)?$`, 'i')
// Optional `host:` prefix (design-consult review, hapi#238): the shorthand
// originally had no way to express a GHE host at all, always resolving to
// github.com regardless — a session guessing at syntax for a GHE item could
// end up with a confidently-wrong link.
const ISSUE_SHORTHAND_RE = new RegExp(`^(?:(${ISSUE_URL_HOST_SEGMENT}):)?(${ISSUE_GH_NAME_SEGMENT}\\/${ISSUE_GH_NAME_SEGMENT})#(\\d+)$`)

export function parseIssueUrl(input: string): { url: string; repo: string; number: number } | null {
    const trimmed = input.trim()

    const urlMatch = ISSUE_URL_RE.exec(trimmed)
    if (urlMatch) {
        const [, host, repo, numberRaw] = urlMatch
        return finishIssueMatch(host!.toLowerCase(), repo!, numberRaw!)
    }

    const shorthandMatch = ISSUE_SHORTHAND_RE.exec(trimmed)
    if (shorthandMatch) {
        const [, host, repo, numberRaw] = shorthandMatch
        return finishIssueMatch((host ?? 'github.com').toLowerCase(), repo!, numberRaw!)
    }

    return null
}

/**
 * Generic kind-aware identity/merge helpers for mixed issue+PR ref arrays —
 * distinct from GithubPrExternalRefSchema-only identity (githubPrIdentityKey)
 * since a session can carry both an issue and a PR ref, and a per-field
 * reconcile (reconcileExternalRefs below) needs to compare arbitrary
 * ExternalRef elements regardless of kind.
 */
function externalRefIdentityKey(ref: ExternalRef): string {
    return ref.kind === 'github_pr'
        ? githubPrIdentityKey(ref.repo, ref.number, ref.url)
        : githubIssueIdentityKey(ref.repo, ref.number, ref.url)
}

function sameExternalRefIdentity(a: ExternalRef, b: ExternalRef): boolean {
    return externalRefIdentityKey(a) === externalRefIdentityKey(b)
}

/**
 * Upserts by kind+host+case-insensitive-repo+number. Shared by the hub's
 * direct write path (`sessionCache.linkIssue`) and the CLI/MCP socket write
 * path (`applyLinkIssue`) so both agree on what counts as a duplicate.
 */
export function upsertExternalRef(existing: ExternalRef[], ref: ExternalRef): ExternalRef[] {
    const withoutMatch = existing.filter(candidate => !sameExternalRefIdentity(candidate, ref))
    return [...withoutMatch, ref]
}

/**
 * Unions two ref arrays by the same identity, preferring `base`'s entry on a
 * collision — used when merging a resumed session's metadata into its
 * replacement (hapi#238 Codex review: mergeSessionMetadata carried over
 * name/summary/worktree/path/host but not externalRefs, silently dropping
 * issue/PR links whenever the source session was deleted post-merge).
 * `base` is the surviving/new session's refs; anything `incoming`-only (the
 * about-to-be-deleted old session's) is appended.
 */
export function mergeExternalRefs(base: ExternalRef[], incoming: ExternalRef[]): ExternalRef[] {
    let result = base
    for (const ref of incoming) {
        if (!result.some(existing => sameExternalRefIdentity(existing, ref))) {
            result = [...result, ref]
        }
    }
    return result
}

// Ordered, not combined into one number: `linkedAt` is the primary clock (an
// actual re-link always bumps it and must win regardless of any other
// field), `statusCheckedAt` is a secondary tiebreaker (github_pr only) for
// the common case where neither side's `linkedAt` changed at all.
function refFreshnessKey(ref: ExternalRef): readonly [number, number] {
    const record = ref as unknown as Record<string, unknown>
    const linkedAt = typeof record.linkedAt === 'number' ? record.linkedAt : -Infinity
    const statusCheckedAt = typeof record.statusCheckedAt === 'number' ? record.statusCheckedAt : -Infinity
    return [linkedAt, statusCheckedAt]
}

function isFresherRef(candidate: readonly [number, number], current: readonly [number, number]): boolean {
    if (candidate[0] !== current[0]) return candidate[0] > current[0]
    return candidate[1] > current[1]
}

/**
 * Field-level reconciliation for a ref identity present on both sides —
 * distinct from `mergeExternalRefs`' identity-only union, where "prefer
 * base unconditionally" is intentional. Built for `hub/src/store/sessions.ts`'s
 * sparse-write carry-forward, where `next` can be built from a stale local
 * cache that doesn't know about a field-level update (e.g. a `github_pr`
 * chip's `status`/`statusCheckedAt`) already applied directly to `prior` by
 * out-of-band tooling. Reconciles per-identity by `refFreshnessKey`
 * (`linkedAt` then `statusCheckedAt`) — the side with the fresher key wins;
 * a genuine tie keeps `prior`'s entry, the already-persisted state.
 */
export function reconcileExternalRefs(prior: ExternalRef[], next: ExternalRef[]): ExternalRef[] {
    const result = [...prior]
    for (const nextRef of next) {
        const idx = result.findIndex(existing => sameExternalRefIdentity(existing, nextRef))
        if (idx === -1) {
            result.push(nextRef)
            continue
        }
        if (isFresherRef(refFreshnessKey(nextRef), refFreshnessKey(result[idx]!))) {
            result[idx] = nextRef
        }
    }
    return result
}

/**
 * Keeps only the `cap` freshest entries (same linkedAt/statusCheckedAt key
 * `reconcileExternalRefs` uses for per-identity ties) — for a caller that
 * has already committed to completing a write when a union exceeds the cap
 * (hub/src/sync/sessionCache.ts: a deleting session merge whose other side
 * effects already moved, so rejecting the write outright is no longer safe
 * — review finding, tiann/hapi#2147, follow-up). Rejecting the whole union
 * at that point would silently lose whichever entry just landed, almost
 * always the freshest one in the set; trimming the stalest entries instead
 * keeps exactly the one most recently acknowledged.
 */
export function trimExternalRefsToCap(refs: ExternalRef[], cap: number): ExternalRef[] {
    if (refs.length <= cap) return refs
    return [...refs]
        .sort((a, b) => {
            const aKey = refFreshnessKey(a)
            const bKey = refFreshnessKey(b)
            if (aKey[0] !== bKey[0]) return bKey[0] - aKey[0]
            return bKey[1] - aKey[1]
        })
        .slice(0, cap)
}

/**
 * Field-level merge for a generic metadata write (`hub/src/store/sessions.ts`'s
 * mergeContributionFields) — distinct from `reconcileExternalRefs`' union,
 * where prior-only identities survive. Here `next` is the base: an explicit
 * write that legitimately replaces its own ref set must win outright for any
 * identity it omits (same "explicit keys always win" invariant every other
 * carry-forward tier in that file honors), not have an unrelated prior ref
 * silently resurrected alongside it. Only for an identity `next` actually
 * mentions does `prior`'s freshness get a say — guarding against a stale
 * write (built from a cache snapshot that predates an out-of-band Meta
 * status-script update) rolling back that fresher field-level change.
 */
export function mergeContributionRefs(prior: ExternalRef[], next: ExternalRef[]): ExternalRef[] {
    return next.map(nextRef => {
        const priorMatch = prior.find(existing => sameExternalRefIdentity(existing, nextRef))
        if (priorMatch && isFresherRef(refFreshnessKey(priorMatch), refFreshnessKey(nextRef))) {
            return priorMatch
        }
        return nextRef
    })
}

export const MetadataSchema = z.object({
    path: z.string(),
    host: z.string(),
    version: z.string().optional(),
    name: z.string().optional(),
    titleLocked: z.boolean().optional(),
    os: z.string().optional(),
    // Set when the title was chosen via the hapi change_title MCP tool. ACP
    // native session-title sync must not overwrite it, including after
    // launcher recreation or session resume.
    acpManualTitle: z.boolean().optional(),
    summary: MetadataSummarySchema.optional(),
    // Hub-owned marker: the automatic first-turn title fallback has been
    // attempted for this session. It prevents silent retries after failures.
    titleSuggestionAutoAttemptedAt: z.number().int().positive().optional(),
    // Hub-owned lifecycle snapshot used to recognize a first turn after restart.
    titleSuggestionTurn: z.object({ first: z.boolean(), completed: z.boolean() }).optional(),
    // Hub-owned provisional title from the first user prompt. Shown only until
    // `name` or `summary` exists; it never blocks generated/native titles.
    promptTitle: z.string().optional(),
    // Hub-owned per-session toggle: translate user prompts to English before
    // they reach the agent (falls back to the original text on failure).
    translateInput: z.boolean().optional(),
    machineId: z.string().optional(),
    claudeSessionId: z.string().optional(),
    // Earlier Claude session ids of this HAPI session (Claude rotates the id on
    // some resumes / local↔remote switches). Lets a resume by an older Claude
    // id find the same HAPI session instead of minting a duplicate.
    claudeSessionIdHistory: z.array(z.string()).optional(),
    // Parent HAPI session id when this session was created by message-level fork
    // (`claude --resume <id> --fork-session`). Lets the web list mark the new
    // session as a branch of `<id>` instead of an unrelated duplicate.
    forkedFrom: z.string().optional(),
    // Hub-owned: id of the session that leads this session's group. Set when a
    // session is created by spawn_peer. Groups are exactly two levels: a member
    // spawned by another member records that member's leader, never the member.
    groupLeaderId: z.string().optional(),
    // Portable branches carry visible reference context, never native session ids.
    conversationBranch: z.object({
        sourceSessionId: z.string(),
        messageLocalId: z.string().optional(),
        messageId: z.string().optional(),
        boundary: z.enum(['before', 'after']),
        mode: z.literal('visible-text'),
        requestFingerprint: z.string(),
        state: z.enum(['launching', 'started', 'uncertain']),
        createdAt: z.number(),
        messageCount: z.number().int().nonnegative(),
        workspace: z.enum(['current', 'worktree'])
    }).optional(),
    codexSessionId: z.string().optional(),
    // A bridge to an externally owned app-server, never an owned cold-resume target.
    codexRuntime: z.object({
        kind: z.literal('attached'),
        bindingId: z.string().uuid(),
        state: z.enum(['attached', 'detached', 'unavailable', 'history-changed'])
    }).optional(),
    // 原始 Codex thread id。导入 Codex 历史后，HAPI 会 fork 出自己的续写 thread；
    // codexSessionId 保存 fork 后的 thread，codexSourceSessionId 保留来源 thread 便于同步/展示。
    codexSourceSessionId: z.string().optional(),
    codexImportedAt: z.number().nullable().optional(),
    geminiSessionId: z.string().optional(),
    opencodeSessionId: z.string().optional(),
    grokSessionId: z.string().optional(),
    agySessionId: z.string().optional(),
    /** Set while an agy session runs on `agy acp`; absent otherwise. */
    agyProtocol: z.literal('acp').optional(),
    cursorSessionId: z.string().optional(),
    cursorSessionProtocol: z.enum(['acp', 'stream-json']).optional(),
    // Drives the web `CursorMigrationBanner`:
    //   'in_progress' = legacy-to-ACP transplant currently running; banner shows spinner + "Upgrading..."
    //   'ambiguous'   = migrator refused to transplant (ambiguous source drawer OR size mismatch);
    //                   banner switches to "Manual review needed" until the operator resolves on disk.
    //   undefined     = no migration in flight; banner hidden.
    // tiann/hapi#873.
    cursorMigrationState: z.enum(['in_progress', 'ambiguous']).optional(),
    kimiSessionId: z.string().optional(),
    copilotSessionId: z.string().optional(),
    piSessionId: z.string().optional(),
    // Native DeepSeek Harness ACP session id. Current DSH ACP profiles
    // resume persisted sessions through the non-standard `session/resume`.
    dshSessionId: z.string().optional(),
    // Per-launch CLI attestation: ACP actually opened this native id on this
    // machine. Reopens and older CLIs drop it, so hub dedup only ever sees an
    // id confirmed for the current launch. A malformed value must not make the
    // hub discard the rest of the session metadata.
    dshConfirmedNativeId: z.object({
        machineId: z.string().min(1),
        sessionId: z.string().min(1)
    }).optional().catch(undefined),
    piResumeAttempt: z.object({
        state: z.enum(['resuming', 'terminating', 'quarantined']),
        machineId: z.string(),
        startedAt: z.number(),
        childSessionId: z.string().optional(),
        archiveSnapshot: z.object({
            lifecycleState: z.string().optional(),
            lifecycleStateSince: z.number().optional(),
            archivedBy: z.string().optional(),
            archiveReason: z.string().optional(),
        }).optional(),
    }).optional(),
    ptyResumeAttempt: z.object({
        state: z.enum(['resuming', 'quarantined']),
        machineId: z.string(),
        startedAt: z.number(),
        // Same durability as piResumeAttempt: clear-before-spawn +
        // rollbackSafe:false quarantine must not lose archive fields (#1911).
        archiveSnapshot: z.object({
            lifecycleState: z.string().optional(),
            lifecycleStateSince: z.number().optional(),
            archivedBy: z.string().optional(),
            archiveReason: z.string().optional(),
        }).optional(),
    }).optional(),
    tools: z.array(z.string()).optional(),
    slashCommands: z.array(z.string()).optional(),
    homeDir: z.string().optional(),
    happyHomeDir: z.string().optional(),
    happyLibDir: z.string().optional(),
    happyToolsDir: z.string().optional(),
    startedFromRunner: z.boolean().optional(),
    hostPid: z.number().optional(),
    // Start marker of the reporting CLI process (cli getProcessStartMarker):
    // lets the runner refuse to adopt a late webhook whose PID has since been
    // reused by another process.
    hostStartMarker: z.string().optional(),
    hapiMcpUrl: z.string().url().optional(),
    startedBy: z.enum(['runner', 'terminal']).optional(),
    // 'running' | 'idle' | 'archived' (see shared/src/sessionLifecycle.ts).
    // 'idle' is written by the hub's keepalive-idle reconciler (tiann/hapi#1820)
    // and reverts to 'running' on the next agent progress.
    lifecycleState: z.string().optional(),
    lifecycleStateSince: z.number().optional(),
    // Opt out of keepalive-idle reconciliation for sessions that are meant to
    // sit quiet indefinitely (operator holding pens, sessions owning work the
    // hub cannot see). Never reconciled to 'idle' while true.
    idleReconcileExempt: z.boolean().optional(),
    // Externally blocked work distinct from turn-scoped `thinking` (#2020):
    // waiting on CI, a vendor, or a peer reply. Hub-visible so keepalive-idle
    // reconcile (and any future destroy-state callers) cannot treat the row as
    // an idle ghost between polls. Set/clear via MCP `session_waiting` or
    // CLI update-metadata (`ApiSession.setWaiting` / `clearWaiting`).
    waiting: z.object({
        since: z.number(),
        reason: z.string().optional(),
    }).nullable().optional(),
    archivedBy: z.string().optional(),
    archiveReason: z.string().optional(),
    // Set only after a completed fresh-session clear. The source row remains
    // archived; web clients use this durable link to follow the replacement.
    supersededBySessionId: z.string().optional(),
    // After session merge/dedup transfers session_jobs: the target remembers
    // which source ids it absorbed (so job REST can follow a deleted
    // pre-merge $HAPI_SESSION_ID), and a kept-alive source points at the
    // post-merge owner. Must be declared here — SessionCache.refreshSession
    // parses via MetadataSchema and strips unknown keys (tiann/hapi#1404).
    // Hub-owned: CLI update-metadata cannot forge/erase (HUB_OWNED_METADATA_KEYS).
    jobsAcceptedFromSessionIds: z.array(z.string()).optional(),
    jobsTransferredToSessionId: z.string().optional(),
    // When merge remaps a live source job key (same-key dual-running), map
    // `${fromSessionId}/${fromKey}` → toKey on the post-merge owner so
    // pre-merge supervisors keep PATCHing the right row.
    jobKeyRedirects: z.record(z.string(), z.string()).optional(),
    // Durable in-progress state for runner-backed OpenCode /clear.
    opencodeClearOperation: OpencodeClearOperationSchema.optional(),
    preferredPermissionMode: PermissionModeSchema.optional(),
    preferredCopilotAgentMode: CopilotAgentModeSchema.optional(),
    flavor: z.string().nullish(),
    // Launch mode, surfaced so the web can show the agent-terminal toggle only
    // for PTY sessions (a 'remote'/SDK session has no agent PTY to view).
    startingMode: z.enum(['local', 'remote', 'pty']).nullish(),
    capabilities: SessionCapabilitiesSchema.optional(),
    conversationHistoryPoints: z.record(z.string(), z.literal(true)).optional(),
    // Native locators for historical fork/rewind (e.g. Grok prompt indexes).
    // Kept separately from the boolean UI markers above.
    conversationHistoryIndexes: z.record(z.string(), z.number().int().nonnegative()).optional(),
    opencodeHistoryCheckpoint: z.object({
        sessionId: z.string().min(1),
        messageIds: z.array(z.string().min(1)),
        userMessageIds: z.array(z.string().min(1)),
        // Present even when empty once local publication tracking is enabled.
        localMessageIds: z.array(z.string().min(1)).optional(),
        localPublicationPending: z.literal(true).optional()
    }).optional(),
    // Hub-owned until the child's first validated session-ready is committed.
    opencodeForkPending: z.literal(true).optional(),
    opencodeWorkerId: z.string().optional(),
    opencodeWorkerProcess: z.object({ workerId: z.string().min(1), pid: z.number().int().positive(),
        startMarker: z.string().min(1) }).optional(),
    opencodeRewind: OpenCodeRewindSchema.optional(),
    // Codex localId → turnId mapping (durable across runner relaunches).
    conversationHistoryTurns: z.record(z.string(), z.string().min(1)).optional(),
    // Codex thread id → turn ids the pre-shared launcher stored without stable
    // replay ids. History replay skips them. A map without the root thread
    // still awaits its one-time capture.
    codexLegacyTurns: z.record(z.string(), z.array(z.string().min(1))).optional(),
    // Pi localId → append-only session entry id mapping. Pi entry ids are the
    // only stable native boundary accepted by its fork API.
    conversationHistoryEntryIds: z.record(z.string(), z.string().min(1)).optional(),
    // Durable re-arm record for Claude's native rewind (--resume-session-at,
    // v2.1.223+). Presence means the native branch is still pending: the hub
    // already truncated at rewind-RPC success, and the CLI derives the
    // boundary flag on every spawn until the dropped turns leave the native
    // active chain. History RPCs (fork/rewind) must refuse while this is set.
    // A malformed value (e.g. an older shape written by a previous hub) parses
    // as undefined instead of failing MetadataSchema: the hub would otherwise
    // drop the whole session metadata (flavor, machine, path, lifecycle).
    claudeRewind: z.object({
        targetLocalId: z.string().min(1),
        truncateFromLocalId: z.string().min(1),
        keepBoundary: z.string().min(1),
        droppedPrompts: z.array(z.string().min(1)),
        // Hub-owned confirmation that the transcript cut for this intent was
        // applied. The CLI's native proof (the re-parented post-rewind input)
        // only clears the intent once this marker is visible, so a lost RPC
        // reply leaves the intent in place for the hub's timeout/reconnect
        // reconcile instead of stranding the transcript mismatched.
        hubCutApplied: z.boolean().optional(),
        // Newest transcript seq at dispatch (echoed by the CLI from the RPC
        // payload): the hub's cut never deletes rows created after it. Absent
        // on intents written by an older CLI or hub, which cut unbounded.
        discardedThroughSeq: z.number().int().nonnegative().optional()
    }).optional().catch(undefined),
    // Latest Pi append-log entry observed by HAPI. Import uses it as the
    // incremental cursor so native history already streamed live is not copied twice.
    piHistoryLeafEntryId: z.string().optional(),
    piImportState: z.object({
        state: z.enum(['importing', 'complete', 'failed', 'diverged']),
        machineId: z.string(),
        piSessionId: z.string(),
        sourceFile: z.string(),
        startedAt: z.number(),
        updatedAt: z.number(),
        leafEntryId: z.string().nullable().optional(),
        error: z.string().optional()
    }).optional(),
    // Set when native rewind succeeded but HAPI truncate/hydrate failed.
    conversationHistoryDiverged: z.boolean().optional(),
    // Durable cold-fork reservation: retries reuse the same native/Hub child.
    codexArchivedFork: z.object({
        operationId: z.string().uuid(), childSessionId: z.string().uuid(),
        boundaryLocalId: z.string().optional(), boundaryTurnId: z.string().optional(),
        nativeSessionId: z.string().optional(), spawnAttempted: z.boolean().optional()
    }).optional(),
    // A timed-out resume can still activate later; retain until native ready or proven stopped.
    codexResumePending: z.object({ machineId: z.string(), nativeSessionId: z.string() }).optional(),
    worktree: WorktreeMetadataSchema.optional(),
    // Cached Pi model list — written by CLI, read by web (inactive session fallback).
    // Minimal shape: each entry must have modelId; other fields (provider, name, etc.) pass through.
    piAvailableModels: z.array(z.object({ modelId: z.string() }).passthrough()).optional(),
    // Pi-selected model with provider identity. The legacy `session.model`
    // field stores only modelId (shared across all flavors); this preserves
    // the provider so web can resolve the exact model when two providers
    // share a modelId.
    piSelectedModel: z.object({ provider: z.string(), modelId: z.string() }).nullable().optional(),
    // Structured session↔contribution links (e.g. GitHub PRs/issues). tiann/hapi#1160.
    //
    // Preprocessed through toValidExternalRefs rather than validated as a
    // plain ExternalRefsSchema.optional() (Codex review, hapi#238): a bare
    // array schema fails the entire MetadataSchema.safeParse over a single
    // malformed element, nulling out `session.metadata` wholesale (title,
    // flavor, path, host, resume tokens) at every downstream parse call
    // site — not just dropping the one bad ref.
    externalRefs: z.preprocess(
        value => (value === undefined ? undefined : toValidExternalRefs(value)),
        ExternalRefsSchema.optional()
    ),
    lastModelError: z.object({
        /** Stable identity for this error event (not wall-clock order). */
        eventId: z.string().min(1),
        kind: z.string(),
        transient: z.boolean(),
        rawSnippet: z.string(),
        /** Display / telemetry timestamp only — not used for notify/ack identity. */
        atTs: z.number(),
        priorAssistantClaimsDone: z.boolean(),
        lastUserMessage: z.string().optional(),
        bridgedForEventId: z.string().optional(),
        retriedAndFailed: z.boolean().optional(),
        /**
         * Set when a non-bridge user turn starts after this error was recorded.
         * Blocks Bridge so a later retry cannot replay work the newer turn already handled.
         */
        supersededByUserTurn: z.boolean().optional(),
        /**
         * Explicit false blocks Bridge (idle stderr after a successful turn).
         * Omitted / true keeps the existing transient gate.
         */
        bridgeable: z.boolean().optional(),
        acknowledgedAt: z.number().optional(),
        /** Hub-owned: successful push/FCM/Telegram delivery watermark. */
        notifiedAt: z.number().optional()
    }).optional()
})

export type Metadata = z.infer<typeof MetadataSchema>

export const AgentStateRequestSchema = z.object({
    tool: z.string(),
    // Correlation only; replies use the request map key, never this tool id.
    toolCallId: z.string().optional(),
    arguments: z.unknown(),
    createdAt: z.number().nullish()
})

export type AgentStateRequest = z.infer<typeof AgentStateRequestSchema>

export const AgentStateCompletedRequestSchema = z.object({
    tool: z.string(),
    toolCallId: z.string().optional(),
    arguments: z.unknown(),
    createdAt: z.number().nullish(),
    completedAt: z.number().nullish(),
    status: z.enum(['canceled', 'denied', 'approved', 'resolved']),
    reason: z.string().optional(),
    mode: z.string().optional(),
    decision: z.enum(['approved', 'approved_for_session', 'denied', 'abort']).optional(),
    allowTools: z.array(z.string()).optional(),
    // Flat format: Record<string, string[]> (AskUserQuestion)
    // Nested format: Record<string, { answers: string[] }> (request_user_input)
    answers: z.union([
        z.record(z.string(), z.array(z.string())),
        z.record(z.string(), z.object({ answers: z.array(z.string()) }))
    ]).optional()
})

export type AgentStateCompletedRequest = z.infer<typeof AgentStateCompletedRequestSchema>

export const AgentStateSchema = z.object({
    controlledByUser: z.boolean().nullish(),
    // Current actionable shared Codex proposal; content remains in the transcript.
    codexPlanProposalId: z.string().nullish(),
    // Observed dequeue during live context compaction; not a consumption ACK.
    codexCompactionPendingMessageIds: z.array(z.string()).nullish(),
    // True while the CLI is delivering a queued message into the active turn
    // (Steer). Surfaced so the web can reflect the inject in progress.
    steeringActive: z.boolean().nullish(),
    // The mode the session was started in. Persisted so reopen/resume can
    // re-spawn in the same mode — notably 'pty', which has no agent terminal
    // otherwise (a reopened PTY session would silently fall back to 'remote').
    startingMode: z.enum(['local', 'remote', 'pty']).nullish(),
    requests: z.record(z.string(), AgentStateRequestSchema).nullish(),
    completedRequests: z.record(z.string(), AgentStateCompletedRequestSchema).nullish()
})

export type AgentState = z.infer<typeof AgentStateSchema>

export const TodoItemSchema = z.object({
    content: z.string(),
    status: z.enum(['pending', 'in_progress', 'completed']),
    priority: z.enum(['high', 'medium', 'low']).optional().default('medium'),
    id: z.string().optional().default(''),
    activeForm: z.string().optional()
})

export type TodoItem = z.infer<typeof TodoItemSchema>

export const TodosSchema = z.array(TodoItemSchema)

export const TeamMemberSchema = z.object({
    name: z.string(),
    agentType: z.string().optional(),
    status: z.enum(['active', 'idle', 'shutdown']).optional()
})

export type TeamMember = z.infer<typeof TeamMemberSchema>

export const TeamTaskSchema = z.object({
    id: z.string(),
    title: z.string(),
    description: z.string().optional(),
    status: z.enum(['pending', 'in_progress', 'completed', 'blocked']).optional(),
    owner: z.string().optional()
})

export type TeamTask = z.infer<typeof TeamTaskSchema>

export const TeamMessageSchema = z.object({
    from: z.string(),
    to: z.string(),
    summary: z.string(),
    type: z.enum(['message', 'broadcast', 'shutdown_request', 'shutdown_response']),
    timestamp: z.number()
})

export type TeamMessage = z.infer<typeof TeamMessageSchema>

export const TeamStateSchema = z.object({
    teamName: z.string(),
    description: z.string().optional(),
    members: z.array(TeamMemberSchema).optional(),
    tasks: z.array(TeamTaskSchema).optional(),
    messages: z.array(TeamMessageSchema).optional(),
    updatedAt: z.number().optional()
})

export type TeamState = z.infer<typeof TeamStateSchema>

export const ThreadGoalStatusSchema = z.enum([
    'active',
    'paused',
    'budgetLimited',
    'complete',
    'blocked',
    'usageLimited'
])
export type ThreadGoalStatus = z.infer<typeof ThreadGoalStatusSchema>

export const ThreadGoalSchema = z.object({
    threadId: z.string(),
    objective: z.string(),
    status: ThreadGoalStatusSchema,
    tokenBudget: z.number().nullable().optional(),
    tokensUsed: z.number().optional().default(0),
    timeUsedSeconds: z.number().optional().default(0),
    createdAt: z.number().optional().default(0),
    updatedAt: z.number().optional().default(0)
})

export type ThreadGoal = z.infer<typeof ThreadGoalSchema>

export const AttachmentMetadataSchema = z.object({
    id: z.string(),
    filename: z.string(),
    mimeType: z.string(),
    size: z.number(),
    path: z.string(),
    previewUrl: z.string().optional()
})

export type AttachmentMetadata = z.infer<typeof AttachmentMetadataSchema>

export const DecryptedMessageSchema = z.object({
    contentRevision: z.number().int().nonnegative().safe().optional(),
    id: z.string(),
    seq: z.number().nullable(),
    localId: z.string().nullable(),
    content: z.unknown(),
    createdAt: z.number(),
    invokedAt: z.number().nullable().optional(),
    scheduledAt: z.number().nullable().optional(),
    // The agent was sent the steer but its final outcome could not be proven.
    // The row stays uninvoked and requires an explicit user resolution.
    deliveryState: z.literal('indeterminate').optional(),
    // A live dispatch is still unconfirmed, but is not an invitation to resend.
    deliveryPending: z.literal(true).optional(),
    // Live signal via messages-consumed (steered:true); not persisted by the hub.
    steered: z.boolean().optional()
})

export type DecryptedMessage = z.infer<typeof DecryptedMessageSchema>

// One entry of Claude's `system/background_tasks_changed` snapshot.
export const BackgroundTaskSchema = z.object({
    id: z.string(),
    type: z.string(),
    description: z.string()
})

export type BackgroundTask = z.infer<typeof BackgroundTaskSchema>

export const SessionSchema = z.object({
    contentRevision: z.number().int().nonnegative().safe().optional(),
    readState: SessionReadStateSchema.optional(),
    lastUserMessageAt: z.number().optional(),
    hasConversationContent: z.boolean().optional(),
    id: z.string(),
    namespace: z.string(),
    seq: z.number(),
    createdAt: z.number(),
    updatedAt: z.number(),
    pinned: z.boolean().optional(),
    globalPinned: z.boolean().optional(),
    active: z.boolean(),
    // Hub may still emit null for legacy SQLite rows; keep output type number.
    activeAt: z.number().nullish().transform((value) => value ?? 0),
    metadata: MetadataSchema.nullable(),
    metadataVersion: z.number(),
    agentState: AgentStateSchema.nullable(),
    agentStateVersion: z.number(),
    thinking: z.boolean(),
    thinkingAt: z.number(),
    activeTurnStartedAt: z.number().nullable().optional(),
    backgroundTaskCount: z.number().optional(),
    backgroundTasks: z.array(BackgroundTaskSchema).optional(),
    // Hub-derived "open tool work exists in the transcript tail" signal
    // (work-scoped liveness). Transient — never persisted, recomputed by the
    // hub's inactivity tick; covers autonomous rounds the CLI's turn-scoped
    // `thinking` flag misses.
    derivedToolWork: z.boolean().optional(),
    todos: TodosSchema.optional(),
    teamState: TeamStateSchema.optional(),
    // Watermarks for structured SSE patches (PR #897). Dual EventSource
    // connections can deliver todos/teamState out of order; caches reject
    // stale patches with version <= these fields. Optional so older
    // full-session payloads and hand-built Session literals stay valid.
    todosUpdatedAt: z.number().optional(),
    teamStateUpdatedAt: z.number().optional(),
    model: z.string().nullable().optional().default(null),
    modelReasoningEffort: z.string().nullable().optional().default(null),
    effort: z.string().nullable().optional().default(null),
    serviceTier: z.string().nullable().optional().default(null),
    permissionMode: PermissionModeSchema.optional(),
    collaborationMode: CodexCollaborationModeSchema.optional(),
    copilotAgentMode: CopilotAgentModeSchema.optional()
})

export type Session = z.infer<typeof SessionSchema>

// Versioned wrappers mirror the socket.io `update-session` broadcast shape so
// metadata/agentState always travel as an atomic (version, value) pair — the
// version is the only safe way for downstream caches to reject stale patches.
const VersionedMetadataPatchSchema = z.object({
    version: z.number(),
    value: MetadataSchema.nullable()
})

const VersionedAgentStatePatchSchema = z.object({
    version: z.number(),
    value: AgentStateSchema.nullable()
})

// Same dual-SSE race as metadata/agentState: global + session EventSources
// have no shared order. Version = store `todos_updated_at` /
// `team_state_updated_at`. Normal TodoWrite / team writes stamp message
// `createdAt`; rewind/fork `replaceSessionTodos` ratchets the watermark
// so a lagged pre-rewind patch cannot resurrect deleted todos.
const VersionedTodosPatchSchema = z.object({
    version: z.number(),
    value: TodosSchema
})

const VersionedTeamStatePatchSchema = z.object({
    version: z.number(),
    // `null` value = TeamDelete clear. Discriminator remains "key present".
    value: TeamStateSchema.nullable()
})

/** Opt-in long-running work owned by a session (tiann/hapi#1404). */
export const AttachedJobStatusSchema = z.enum(['running', 'completed', 'failed'])

export const AttachedJobSchema = z.object({
    key: z.string().min(1).max(128),
    label: z.string().min(1).max(200),
    status: AttachedJobStatusSchema,
    done: z.number().nonnegative().optional(),
    total: z.number().positive().optional(),
    remaining: z.number().nonnegative().optional(),
    unit: z.string().min(1).max(64).optional(),
    detail: z.string().max(500).optional(),
    /** Opaque run generation — supervisors CAS against this on PATCH. */
    runId: z.string().min(1).max(64).optional(),
    /**
     * Opt-in (tiann/hapi#1489): when the job hits completed/failed, hub resumes
     * the owning session and posts a wake prompt. Default off.
     */
    wakeOnTerminal: z.boolean().optional(),
    /** Optional prescription text appended to the hub wake message. */
    wakePrompt: z.string().max(2000).optional(),
    /** In list / primary projections, the newest heartbeat across running jobs. */
    latestRunningHeartbeatAt: z.number().optional(),
    heartbeatAt: z.number(),
    startedAt: z.number(),
    updatedAt: z.number()
}).strict()

export type AttachedJob = z.infer<typeof AttachedJobSchema>
export type AttachedJobStatus = z.infer<typeof AttachedJobStatusSchema>

export const AttachedJobUpsertSchema = z.object({
    label: z.string().min(1).max(200),
    status: AttachedJobStatusSchema.optional().default('running'),
    done: z.number().nonnegative().optional(),
    total: z.number().positive().optional(),
    remaining: z.number().nonnegative().optional(),
    unit: z.string().min(1).max(64).optional(),
    detail: z.string().max(500).optional(),
    startedAt: z.number().optional(),
    /** Supervisor-owned generation; hub mints one when omitted. */
    runId: z.string().min(1).max(64).optional(),
    /**
     * Atomic generation precondition for supervised registration.
     * - omitted: ordinary upsert (foreground / legacy)
     * - null: key must be absent
     * - string: existing runId must equal this value; a fresh running row still
     *   rejects a different runId (no live-meter takeover)
     * A delayed/cancelled PUT cannot replace a newer generation even after it
     * becomes terminal. Stale or terminal rows with a matching runId may be
     * reclaimed.
     */
    replaceFromRunId: z.union([z.string().min(1).max(64), z.null()]).optional(),
    /** Opt-in job-complete wake (#1489). Default off when omitted. */
    wakeOnTerminal: z.boolean().optional(),
    wakePrompt: z.string().max(2000).optional()
}).strict()

export type AttachedJobUpsert = z.infer<typeof AttachedJobUpsertSchema>

/** Progress/heartbeat only — no startedAt (use PUT upsert with explicit startedAt to correct). */
export const AttachedJobPatchSchema = z.object({
    label: z.string().min(1).max(200).optional(),
    status: AttachedJobStatusSchema.optional(),
    done: z.number().nonnegative().nullable().optional(),
    total: z.number().positive().nullable().optional(),
    remaining: z.number().nonnegative().nullable().optional(),
    unit: z.string().min(1).max(64).nullable().optional(),
    detail: z.string().max(500).nullable().optional(),
    /**
     * Run generation fence. Supervisors that stamped runId on PUT must send the
     * same value so a stale process cannot mutate a newer key-reuse run.
     * Date.now()/startedAt is not unique enough for concurrent supervisors.
     */
    expectedRunId: z.string().min(1).max(64).optional(),
    wakeOnTerminal: z.boolean().optional(),
    wakePrompt: z.string().max(2000).nullable().optional()
}).strict()

export type AttachedJobPatch = z.infer<typeof AttachedJobPatchSchema>

// Dual SSE (global + per-session) has no shared delivery order. Version is a
// monotonic per-session emit watermark (not primary.updatedAt — primary
// switches can go backwards). Lagged heartbeats cannot resurrect a clear.
const VersionedAttachedJobPatchSchema = z.object({
    version: z.number(),
    value: AttachedJobSchema.nullable()
})

export const SessionPatchSchema = z.object({
    contentRevision: z.number().int().nonnegative().safe().optional(),
    readState: SessionReadStateSchema.optional(),
    lastUserMessageAt: z.number().optional(),
    active: z.boolean().optional(),
    thinking: z.boolean().optional(),
    activeTurnStartedAt: z.number().nullable().optional(),
    activeAt: z.number().optional(),
    updatedAt: z.number().optional(),
    // Structured-patch fields for the second half of #884. Letting the four
    // hub-side emit-sites in cli/sessionHandlers.ts (todos, teamState,
    // metadata, agentState writes) carry their delta means the web client's
    // SSE handler can patch the cache in place instead of falling through to
    // the invalidation fallback that triggers per-session REST refetches.
    // Versioned wrappers for metadata/agentState mirror the socket.io
    // `update-session` broadcast shape — the version field is the only safe
    // way for downstream caches to reject stale patches.
    metadata: VersionedMetadataPatchSchema.optional(),
    agentState: VersionedAgentStatePatchSchema.optional(),
    todos: VersionedTodosPatchSchema.optional(),
    teamState: VersionedTeamStatePatchSchema.optional(),
    model: z.string().nullable().optional(),
    modelReasoningEffort: z.string().nullable().optional(),
    effort: z.string().nullable().optional(),
    serviceTier: z.string().nullable().optional(),
    permissionMode: PermissionModeSchema.optional(),
    collaborationMode: CodexCollaborationModeSchema.optional(),
    copilotAgentMode: CopilotAgentModeSchema.optional(),
    backgroundTaskCount: z.number().optional(),
    backgroundTasks: z.array(BackgroundTaskSchema).optional(),
    // Hub-derived open-tool-work signal (see SessionSchema). Emitted by the
    // hub's derived-work sweep so list rows can render a working state for
    // autonomous rounds that carry no `thinking` flag.
    derivedToolWork: z.boolean().optional(),
    // tiann/hapi#893 (scratchlist v2). Bumped whenever any entry on the
    // session_scratchlist table mutates. Web client uses the change as a
    // trigger to refetch the entries query - the timestamp itself is the
    // signal, not the payload. Keep this minimal: per the operator's 80/20
    // ruling, scratchlist mutations are rare relative to keep-alive
    // patches, so a fresh event type would be overkill.
    scratchlistUpdatedAt: z.number().optional(),
    // tiann/hapi#1404 — session-attached long-running jobs. Unlike
    // scratchlist (watermark → refetch), the list row needs the progress
    // payload inline. Versioned like todos so dual-SSE reorder is safe.
    attachedJob: VersionedAttachedJobPatchSchema.optional()
}).strict()

export type SessionPatch = z.infer<typeof SessionPatchSchema>

// tiann/hapi#893: per-session scratchlist entries (operator notes /
// drafts / parking-lot ideas). Hub-side typed-table source of truth;
// web treats localStorage as offline cache only. Single-user notes -
// no collaborative edit semantics (no version field, no conflict
// resolution beyond last-write-wins).
export const ScratchlistEntrySchema = z.object({
    entryId: z.string().min(1),
    text: z.string(),
    createdAt: z.number(),
    updatedAt: z.number(),
    attachments: z.array(z.object({
        id: z.string(),
        filename: z.string(),
        mimeType: z.string(),
        size: z.number(),
        path: z.string(),
    })).optional().default([])
})

export type ScratchlistEntry = z.infer<typeof ScratchlistEntrySchema>

export const ScratchlistEntriesResponseSchema = z.object({
    entries: z.array(ScratchlistEntrySchema)
})

export type ScratchlistEntriesResponse = z.infer<typeof ScratchlistEntriesResponseSchema>

export const MachineMetadataSchema = z.object({
    host: z.string(),
    platform: z.string(),
    happyCliVersion: z.string(),
    displayName: z.string().optional(),
    homeDir: z.string().optional(),
    happyHomeDir: z.string().optional(),
    happyLibDir: z.string().optional(),
    workspaceRoots: z.array(z.string()).optional(),
    /** Machine-scoped RPC capability ids this runner registers (see runnerCapabilities). */
    capabilities: z.array(z.string()).optional(),
    /** CLI binary/package mtime when this runner process started. */
    startedCliMtimeMs: z.number().optional(),
    /** Current on-disk CLI binary/package mtime (may differ after upgrade). */
    installedCliMtimeMs: z.number().optional(),
    /**
     * Runner is under systemd/pm2 (HAPI_RUNNER_SUPERVISED=1). Banner Restart
     * may stop-runner; unsupervised detached runners must not use that path.
     */
    supervisedRestart: z.boolean().optional(),
})

export type MachineMetadata = z.infer<typeof MachineMetadataSchema>

export const RunnerStateSchema = z.object({
    status: z.union([z.enum(['running', 'shutting-down']), z.string()]),
    pid: z.number().optional(),
    httpPort: z.number().optional(),
    startedAt: z.number().optional(),
    capabilities: z.object({
        codexSharedRuntime: z.literal(true).optional(),
        piExistingSessionResume: z.literal(true).optional(),
        agentConfigs: z.array(AgentConfigDescriptorSchema).optional()
    }).optional(),
    shutdownRequestedAt: z.number().optional(),
    shutdownSource: z.union([z.enum(['mobile-app', 'cli', 'os-signal', 'unknown']), z.string()]).optional(),
    lastSpawnError: z.object({
        message: z.string(),
        pid: z.number().optional(),
        exitCode: z.number().nullable().optional(),
        signal: z.string().nullable().optional(),
        at: z.number()
    }).nullable().optional()
})

export type RunnerState = z.infer<typeof RunnerStateSchema>

export const MachineHealthSchema = z.object({
    collectedAt: z.number(),
    cpuCount: z.number().int().positive().optional(),
    load1m: z.number().nonnegative().optional(),
    cpuPercent: z.number().min(0).max(100).optional(),
    memoryPercent: z.number().min(0).max(100).optional(),
    uptimeSeconds: z.number().nonnegative().optional(),
    /** Filesystem holding the runner user's home (where workspaces/uploads live), like `df`. */
    diskTotalBytes: z.number().nonnegative().optional(),
    diskUsedBytes: z.number().nonnegative().optional(),
    /** Space available to unprivileged users (`df` "Avail"). */
    diskAvailableBytes: z.number().nonnegative().optional()
}).strict()

export type MachineHealth = z.infer<typeof MachineHealthSchema>

export const MachineSchema = z.object({
    id: z.string(),
    namespace: z.string(),
    seq: z.number(),
    createdAt: z.number(),
    updatedAt: z.number(),
    active: z.boolean(),
    activeAt: z.number(),
    metadata: MachineMetadataSchema.nullable(),
    metadataVersion: z.number(),
    runnerState: RunnerStateSchema.nullable(),
    runnerStateVersion: z.number(),
    health: MachineHealthSchema.nullable().optional()
})

export type Machine = z.infer<typeof MachineSchema>

export const MachinePatchSchema = z.object({
    active: z.boolean().optional(),
    activeAt: z.number().optional(),
    updatedAt: z.number().optional()
}).strict()

export type MachinePatch = z.infer<typeof MachinePatchSchema>

export const SessionUpdatedDataSchema = z.union([SessionSchema, SessionPatchSchema])
export type SessionUpdatedData = z.infer<typeof SessionUpdatedDataSchema>

export const MachineUpdatedDataSchema = z.union([MachineSchema, MachinePatchSchema, z.null()])
export type MachineUpdatedData = z.infer<typeof MachineUpdatedDataSchema>

const SessionEventBaseSchema = z.object({
    namespace: z.string().optional()
})

const SessionChangedSchema = SessionEventBaseSchema.extend({
    sessionId: z.string()
})

const MachineChangedSchema = SessionEventBaseSchema.extend({
    machineId: z.string()
})

export const SyncEventSchema = z.discriminatedUnion('type', [
    SessionChangedSchema.extend({
        type: z.literal('session-added'),
        data: z.unknown().optional()
    }),
    SessionChangedSchema.extend({
        type: z.literal('session-updated'),
        data: SessionUpdatedDataSchema.optional()
    }),
    SessionEventBaseSchema.extend({
        type: z.literal('session-removed'),
        sessionId: z.string()
    }),
    SessionChangedSchema.extend({
        type: z.literal('message-received'),
        message: DecryptedMessageSchema
    }),
    SessionChangedSchema.extend({
        type: z.literal('messages-invalidated'),
        reason: z.literal('rewind').optional(),
        truncateFromLocalId: z.string().min(1).optional()
    }),
    SessionChangedSchema.extend({
        type: z.literal('scheduled-matured')
    }),
    SessionChangedSchema.extend({
        type: z.literal('session-ended'),
        reason: SessionEndReasonSchema.optional()
    }),
    MachineChangedSchema.extend({
        type: z.literal('machine-updated'),
        data: MachineUpdatedDataSchema.optional()
    }),
    /**
     * The machine re-checked `agy models` in the background and the listing
     * changed. Carries no catalog: clients refetch the machine's agy-models
     * route, which answers from the machine's cache.
     */
    MachineChangedSchema.extend({
        type: z.literal('machine-agy-models-updated')
    }),
    SessionEventBaseSchema.extend({
        type: z.literal('toast'),
        data: z.object({
            title: z.string(),
            body: z.string(),
            sessionId: z.string(),
            url: z.string()
        })
    }),
    SessionChangedSchema.extend({
        type: z.literal('messages-consumed'),
        localIds: z.array(z.string()),
        invokedAt: z.number(),
        // True when messages were steered into an active turn (not a normal queue drain).
        steered: z.boolean().optional()
    }),
    SessionChangedSchema.extend({
        type: z.literal('messages-indeterminate'),
        localIds: z.array(z.string()),
        // Older clients conservatively retain the unresolved row.
        dispatching: z.literal(true).optional()
    }),
    SessionChangedSchema.extend({
        type: z.literal('messages-requeued'),
        localIds: z.array(z.string())
    }),
    SessionChangedSchema.extend({
        type: z.literal('message-cancelled'),
        messageId: z.string(),
        localId: z.string().optional()
    }),
    SessionEventBaseSchema.extend({
        type: z.literal('heartbeat'),
        data: z.object({
            timestamp: z.number()
        }).optional()
    }),
    SessionEventBaseSchema.extend({
        type: z.literal('connection-changed'),
        data: z.object({
            status: z.string(),
            subscriptionId: z.string().optional(),
            /**
             * Reconnect verdict. 'ok' means the hub replayed every event the
             * client missed (sent right after this one), so the client can skip
             * its full refetch. 'gap' (or absence, on older hubs) means the
             * client must resync from REST.
             */
            resume: z.enum(['ok', 'gap']).optional()
        }).optional()
    })
])

export type SyncEvent = z.infer<typeof SyncEventSchema>

export const CancelMessageResponseSchema = z.discriminatedUnion('status', [
    z.object({ status: z.literal('cancelled'), localId: z.string().nullable() }),
    z.object({ status: z.literal('invoked'), message: DecryptedMessageSchema }),
    // The row is inside an async steer: not removed, but not consumed either.
    z.object({ status: z.literal('busy'), localId: z.string() }),
])

export type CancelMessageResponse = z.infer<typeof CancelMessageResponseSchema>

export const SteerQueuedMessageResponseSchema = z.discriminatedUnion('status', [
    z.object({ status: z.literal('steered'), localId: z.string() }),
    z.object({ status: z.literal('invoked'), message: DecryptedMessageSchema }),
    z.object({ status: z.literal('failed'), error: z.string(), localId: z.string().nullable() }),
])

export type SteerQueuedMessageResponse = z.infer<typeof SteerQueuedMessageResponseSchema>
