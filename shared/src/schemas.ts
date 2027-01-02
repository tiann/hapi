import { z } from 'zod'
import { SessionReadStateSchema } from './sessionReadState'
import { COPILOT_AGENT_MODES, type CopilotAgentMode } from './copilotModes'
import { CODEX_COLLABORATION_MODES, PERMISSION_MODES } from './modes'
import { AgentConfigDescriptorSchema } from './agentConfig'
import { githubPrIdentityKey, isValidGitHubHost } from './projectRegistry'
import { SUPPORTED_LIVE_DISMISSAL_CAP } from './sessionSummary'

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
    error: z.string().optional(),
    abortInvalidationPending: z.literal(true).optional()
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
    /** Cursor made this worktree itself: the session's `path` stays at the base checkout. */
    cursorNative: z.boolean().optional(),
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

/** Expand with more kinds via discriminatedUnion when needed. */
export const ExternalRefSchema = GithubPrExternalRefSchema
export type ExternalRef = z.infer<typeof ExternalRefSchema>

export const MAX_EXTERNAL_REFS = 32

/** Array boundary: at most one github_pr with role primary; bounded count. */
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
        const key = githubPrIdentityKey(ref.repo, ref.number, ref.url)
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

export const MetadataSchema = z.object({
    path: z.string(),
    // Opaque, machine-scoped grouping key for the repo `path` belongs to —
    // CLI-computed at write time via git's own common-directory identity
    // (identical whether the session's directory is a repo's primary
    // checkout or any linked worktree of it). NEVER a display value:
    // despite being path-shaped (it is frequently a real but unremarkable
    // directory like a repo's own `.git`), it is not a project directory a
    // user should ever see — `path`/`worktree.basePath` already carry the
    // logical spelling Copy Path / New Session and any UI label must keep
    // showing. Compare it for equality only. Deliberately git-repository-only:
    // populated only when git's common directory actually resolves, and
    // absent — never a realpath()-of-`path` substitute — for a plain,
    // non-git directory, a discovery failure, or a session whose metadata
    // predates the field. Grouping falls back to the existing path-based
    // heuristic for any row where it's absent. tiann/hapi#2978.
    //
    // This is git's own raw subprocess output, re-anchored but not
    // otherwise sanitized — it may contain any byte legal in a filename,
    // including embedded newlines or other control characters (confirmed
    // by direct repro: a crafted commondir file can make git report a
    // common directory whose path contains one). Harmless today only
    // because nothing reads this field for display yet; a future
    // consumer (the sidebar grouping work this field exists for) must
    // NOT assume it is line-oriented or safe to render as-is — compare
    // it for byte equality only, same as every other consumer does now.
    canonicalProjectKey: z.string().optional(),
    host: z.string(),
    version: z.string().optional(),
    name: z.string().optional(),
    titleLocked: z.boolean().optional(),
    /** #372: why the padlock is set — user toggle vs name_once policy auto-lock. */
    titleLockSource: z.enum(['user', 'name_once']).optional(),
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
    // Fresh SessionStart persisted this id before Claude wrote a usable
    // transcript. Hub reopen must start without a resume token until the
    // first turn materializes the conversation.
    claudeAwaitingTranscript: z.boolean().optional(),
    // Unmaterialized Claude fork: hub reopen must recreate --resume <source>
    // --fork-session until the child writes its first transcript.
    claudePendingForkSourceId: z.string().optional(),
    claudePendingForkResumeAt: z.string().optional(),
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
    /** Set when a new Grok chat was created on a unified Grok Build alias; absent means `grok`. */
    grokCommand: z.enum(['agent', 'cursor-agent']).optional(),
    agySessionId: z.string().optional(),
    /** Set while an agy session runs on `agy acp`; absent otherwise. */
    agyProtocol: z.literal('acp').optional(),
    /** Mode ids advertised by agy ACP `session/new`/`session/load`/`session/resume`; gates agy-only modes such as `auto`. */
    agyAvailableModes: z.array(z.string()).optional(),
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
    /** Durable shell display-links loopback; survives MCP bridge handoffs. */
    hapiDisplayLinksUrl: z.string().url().optional(),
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
    /** CLI binary/package mtime this process started from; compare with its runner's (tiann/hapi#2057). */
    startedCliMtimeMs: z.number().optional(),
    /** Replies this process itself is watching for (`replyVia: caller`); the watch dies with it. */
    peerReplyWaits: z.number().optional(),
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
    // Structured session↔contribution links (e.g. GitHub PRs). tiann/hapi#1160.
    externalRefs: ExternalRefsSchema.optional(),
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

/**
 * One answer to a pending permission request. The CLI builds the list, already in
 * display order; clients show it as is and reply with the chosen `id`.
 */
export const PermissionOptionSchema = z.object({
    id: z.string().min(1),
    // Reply route: 'allow' uses /approve, the others use /deny.
    kind: z.enum(['allow', 'deny', 'abort']),
    // The agent's own wording, or English text when `action` is set.
    label: z.string(),
    // Set when HAPI words the option, so that clients can translate it. A client
    // that does not know the value shows `label`.
    action: z.string().optional(),
    // How long the answer lasts. 'permanent' outlives the session.
    scope: z.enum(['once', 'session', 'permanent']).optional(),
    // What 'allow_rules' covers, for example `npm run *`.
    rules: z.array(z.string()).optional()
})

export type PermissionOption = z.infer<typeof PermissionOptionSchema>

/** `action` values that clients translate. */
export type PermissionOptionAction =
    | 'allow'
    | 'allow_rules'
    | 'allow_same_request'
    | 'allow_edits'
    | 'deny'
    | 'abort'

export const AgentStateRequestSchema = z.object({
    tool: z.string(),
    // Correlation only; replies use the request map key, never this tool id.
    toolCallId: z.string().optional(),
    // The same Codex async question can be issued again when native history is replayed.
    instanceId: z.string().optional(),
    arguments: z.unknown(),
    // The producer matched this input to an observed transcript tool call.
    inputInTranscript: z.boolean().optional(),
    // Absent from older CLIs and for questions; clients then use their built-in buttons.
    options: z.array(PermissionOptionSchema).optional(),
    createdAt: z.number().nullish()
})

export type AgentStateRequest = z.infer<typeof AgentStateRequestSchema>

export const AgentStateCompletedRequestSchema = z.object({
    tool: z.string(),
    toolCallId: z.string().optional(),
    arguments: z.unknown(),
    // The producer matched this input to an observed transcript tool call.
    inputInTranscript: z.boolean().optional(),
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
    // Pi extension setStatus/setWidget output, keyed by extension key. Absent
    // unless an extension has published something.
    piExtensionUi: z.object({
        status: z.record(z.string(), z.string()).nullish(),
        widgets: z.record(z.string(), z.object({
            lines: z.array(z.string()),
            placement: z.enum(['aboveEditor', 'belowEditor'])
        })).nullish()
    }).nullish(),
    // Status lines of Claude Code plugins, keyed by plugin name. Absent unless
    // a plugin shows one.
    claudePluginStatus: z.record(z.string(), z.string()).nullish(),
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

/** Last `AGENT_NOTIFY_SUMMARY` footer the agent emitted (see `notifyAttention`). */
export const SessionNotifySignalSchema = z.object({
    status: z.string(),
    at: z.number(),
    note: z.string().nullable().default(null)
})

/** Operator's manual unblock acknowledgement (#1717). */
export const SessionBlockedAckSchema = z.object({
    at: z.number(),
    reason: z.string(),
    // Bounded by SUPPORTED_LIVE_DISMISSAL_CAP (#1717 cold-review rounds
    // 22-24): a key must stay dismissed-but-live for as long as its request
    // (or the current footer) is tracked at all, and `AgentState.requests`
    // has no enforced limit, so this is a generous practical ceiling, not a
    // derived one — a cap tied to an unrelated preview limit rejected a
    // full-session snapshot at 202 genuinely live dismissals.
    keys: z.array(z.string().max(256)).max(SUPPORTED_LIVE_DISMISSAL_CAP).nullish()
})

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
    /** When the HUB received this message, vs `createdAt`'s runner clock
     *  (#1717). The blocked clear boundary is a hub stamp, so only this can be
     *  ordered against it. Optional: older hubs and senders omit it. */
    receivedAt: z.number().nullable().optional(),
    invokedAt: z.number().nullable().optional(),
    scheduledAt: z.number().nullable().optional(),
    // The agent was sent the steer but its final outcome could not be proven.
    // The row stays uninvoked and requires an explicit user resolution.
    deliveryState: z.literal('indeterminate').optional(),
    // A live dispatch is still unconfirmed, but is not an invitation to resend.
    deliveryPending: z.literal(true).optional(),
    // Live signal via messages-consumed (steered:true); not part of messages read from the hub.
    steered: z.boolean().optional()
})

export type DecryptedMessage = z.infer<typeof DecryptedMessageSchema>

// One entry of Claude's `system/background_tasks_changed` snapshot.
export const BackgroundTaskSchema = z.object({
    id: z.string(),
    type: z.string(),
    description: z.string(),
    callId: z.string().optional()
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
    // Monotonic hub-issued counter, bumped on every `thinking`/
    // `thinkingConfirmed` transition (#1717 cold-review round 27). `thinkingAt`
    // is the CLI's clamped alive-report time, not a hub-issued revision — two
    // transitions processed within the same clamped-to-"now" millisecond (a
    // CLI reconnect replaying buffered ticks, or plain bad luck) can carry
    // the SAME `thinkingAt`, which a strict `>` ordering check cannot then
    // tell apart. This counter can't collide: it increments once per
    // transition regardless of wall-clock resolution. Optional so an older
    // hub's objects (reconstructed before this field existed) still parse;
    // defaults to 0 wherever read.
    thinkingRevision: z.number().optional(),
    // One value per hub process (#1717 cold-review round 30); see
    // `SessionCache.hubGeneration`. `thinkingRevision` resets to 0 on a
    // restart, but a restarted hub's counter can tick past 0 again before a
    // reconnecting client's first update lands — the zero-exception alone
    // only covers the instant nothing has ticked yet. This lets a client
    // detect "this came from a different process" directly, regardless of
    // what the revision number itself reads.
    hubGeneration: z.string().optional(),
    // False only during the hub's optimistic queue-to-delivery grace window
    // (#1717 cold-review round 22): `markMessageQueued` sets `thinking: true`
    // before the CLI has confirmed it ever saw the prompt, so a reply
    // cancelled in that window never genuinely started a turn. Absent on
    // older hubs and once the CLI confirms, so a client that ignores it keeps
    // today's behaviour.
    thinkingConfirmed: z.boolean().optional(),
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
    /** Last agent notify footer. Drives the session list's blocked chrome;
     *  nullish on hubs that have not seen a footer for this session yet. */
    lastNotify: SessionNotifySignalSchema.nullish(),
    /** Operator dismissed blocked chrome up to this point; newer blockers still
     *  count. See `SessionBlockedAck`. */
    blockedAck: SessionBlockedAckSchema.nullish(),
    /** Monotonic watermark for `lastNotify` / `blockedAck` (#1717). Both ride
     *  full-session snapshots on two SSE streams, so a client needs an ordering
     *  key to reject a stale snapshot that would revive a cleared blocker. */
    notifyUpdatedAt: z.number().int().nonnegative().safe().optional(),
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
    thinkingConfirmed: z.boolean().optional(),
    thinkingAt: z.number().optional(),
    // Monotonic ordering value for `thinking`/`thinkingConfirmed` (#1717
    // cold-review round 27); see `Session.thinkingRevision`. A wall-clock
    // `thinkingAt` cannot order two transitions that land in the same
    // clamped-to-"now" millisecond — this hub-issued counter always can.
    thinkingRevision: z.number().optional(),
    // See `Session.hubGeneration` (#1717 cold-review round 30).
    hubGeneration: z.string().optional(),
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

export const SessionScheduleSchema = z.object({
    futureScheduledMessageCount: z.number().int().nonnegative(),
    nextScheduledAt: z.number().nullable()
})
export type SessionSchedule = z.infer<typeof SessionScheduleSchema>

const SessionScheduleChangedSchema = SessionChangedSchema.extend({
    sessionSchedule: SessionScheduleSchema.optional()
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
    SessionScheduleChangedSchema.extend({
        type: z.literal('message-received'),
        message: DecryptedMessageSchema
    }),
    SessionChangedSchema.extend({
        type: z.literal('messages-invalidated'),
        reason: z.literal('rewind').optional(),
        truncateFromLocalId: z.string().min(1).optional()
    }),
    SessionScheduleChangedSchema.extend({
        type: z.literal('scheduled-matured')
    }),
    SessionScheduleChangedSchema.extend({
        type: z.literal('session-schedule-updated')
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
    SessionScheduleChangedSchema.extend({
        type: z.literal('messages-consumed'),
        localIds: z.array(z.string()),
        invokedAt: z.number(),
        // True when messages were steered into an active turn (not a normal queue drain).
        steered: z.boolean().optional()
    }),
    SessionScheduleChangedSchema.extend({
        type: z.literal('messages-indeterminate'),
        localIds: z.array(z.string()),
        // Older clients conservatively retain the unresolved row.
        dispatching: z.literal(true).optional()
    }),
    SessionScheduleChangedSchema.extend({
        type: z.literal('messages-requeued'),
        localIds: z.array(z.string())
    }),
    SessionScheduleChangedSchema.extend({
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

type SessionScheduleEvent = Extract<SyncEvent, { sessionSchedule?: SessionSchedule }>
type ScheduledMessageReceived = Extract<SessionScheduleEvent, { type: 'message-received' }> & {
    message: { scheduledAt: number }
}

export function affectsSessionSchedule(
    event: SyncEvent
): event is Exclude<SessionScheduleEvent, { type: 'message-received' }> | ScheduledMessageReceived {
    switch (event.type) {
        case 'message-received':
            return event.message.scheduledAt != null
        case 'messages-consumed':
        case 'messages-indeterminate':
        case 'messages-requeued':
        case 'message-cancelled':
        case 'scheduled-matured':
        case 'session-schedule-updated':
            return true
        default:
            return false
    }
}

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

/**
 * One stretch of a turn split by steers, carried as `segments` on the turn's
 * single stats record. A value the agent does not report is absent.
 */
export const RoundSegmentSchema = z.object({
    /** The message that opened this segment; absent on the first one. */
    steer_local_id: z.string().optional(),
    duration_ms: z.number().nonnegative(),
    /** Prompt tokens, cache included. */
    input_tokens: z.number().int().nonnegative().optional(),
    /** Generated tokens, reasoning included. */
    output_tokens: z.number().int().nonnegative().optional(),
    generation_ms: z.number().int().positive().optional(),
    generation_output_tokens: z.number().int().positive().optional()
})

export type RoundSegment = z.infer<typeof RoundSegmentSchema>
