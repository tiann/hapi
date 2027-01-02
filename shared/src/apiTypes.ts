import { z } from 'zod'
import { ForkBoundarySchema } from './forkBoundary'
import {
    AttachmentMetadataSchema,
    CodexCollaborationModeSchema,
    CopilotAgentModeSchema,
    DecryptedMessageSchema,
    ExternalRefSchema,
    ExternalRefsSchema,
    MachineSchema,
    PermissionModeSchema,
    SessionSchema,
    MetadataSchema,
    OpenCodeRewindSchema
} from './schemas'
import { AgentFlavorSchema } from './modes'
import {
    PeerSpawnDefaultsSchema,
    ResolvedPeerSpawnDefaultsSchema
} from './peerSpawnDefaults'
import type {
    DecryptedMessage,
    Machine,
    Session
} from './schemas'
import { BLOCKED_ACK_REASON_MAX_CHARS } from './notifyAttention'
import type { SessionSummary } from './sessionSummary'

export const CreateOrLoadMachineRequestSchema = z.object({
    id: z.string().min(1),
    metadata: z.unknown(),
    runnerState: z.unknown().nullable().optional()
})

export type CreateOrLoadMachineRequest = z.infer<typeof CreateOrLoadMachineRequestSchema>

export const CreateOrLoadSessionRequestSchema = z.object({
    id: z.string().uuid().optional(),
    /**
     * When true with `id`, bind a hub-preallocated stub (overwrite tag/metadata)
     * instead of create/getOrCreate. Rejects non-stub rows (#1911 adopt).
     */
    adopt: z.boolean().optional(),
    tag: z.string().min(1),
    metadata: z.unknown(),
    agentState: z.unknown().nullable().optional(),
    model: z.string().optional(),
    modelReasoningEffort: z.string().optional(),
    effort: z.string().optional(),
    machine: CreateOrLoadMachineRequestSchema.optional()
}).superRefine((value, ctx) => {
    if (value.adopt === true && !value.id) {
        ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: 'adopt requires id',
            path: ['id'],
        })
    }
})

export type CreateOrLoadSessionRequest = z.infer<typeof CreateOrLoadSessionRequestSchema>

export const CliMessagesResponseSchema = z.object({
    messages: z.array(z.object({
        id: z.string(),
        seq: z.number(),
        createdAt: z.number(),
        localId: z.string().nullable().optional(),
        invokedAt: z.number().nullable().optional(),
        content: z.unknown()
    }))
})

export type CliMessagesResponse = z.infer<typeof CliMessagesResponseSchema>

/** Hub policy for agent-driven session titles (tiann/hapi#271). */
export const AgentTitlePolicySchema = z.enum(['allow_rename', 'name_once'])
export type AgentTitlePolicy = z.infer<typeof AgentTitlePolicySchema>

export const CreateSessionResponseSchema = z.object({
    session: SessionSchema,
    /** Hub opt-in for AGENT_NOTIFY_SUMMARY prompt injection (default off when omitted). */
    sessionSummaryContract: z.boolean().optional(),
    /** Hub opt-in: Cursor auto-bridge after transient model errors (default off). */
    autoBridgeTransientModelErrors: z.boolean().optional(),
    /**
     * Hub agent title policy. Default `allow_rename` when omitted (older hubs).
     * `name_once` lets agents set a title only while untitled, then locks.
     */
    agentTitlePolicy: AgentTitlePolicySchema.optional()
})

export type CreateSessionResponse = z.infer<typeof CreateSessionResponseSchema>

export const MessageDeliveryModeSchema = z.enum(['queue', 'steer'])
export type MessageDeliveryMode = z.infer<typeof MessageDeliveryModeSchema>

export const HubSettingsResponseSchema = z.object({
    sessionSummaryContract: z.boolean(),
    /** Show compact AGENT_NOTIFY_SUMMARY in chat (default off / hide). */
    sessionSummaryInChat: z.boolean(),
    autoBridgeTransientModelErrors: z.boolean(),
    /** Translate user prompts to English in sessions without an explicit per-session choice. */
    translateInputByDefault: z.boolean(),
    /** How a `deliveryMode: 'default'` message reaches a running turn. Absent on older hubs (queue). */
    followUpDefault: MessageDeliveryModeSchema.optional(),
    /** Agent title naming vs renaming policy (default allow_rename). */
    agentTitlePolicy: AgentTitlePolicySchema,
    peerSpawnDefaults: ResolvedPeerSpawnDefaultsSchema
})

export type HubSettingsResponse = z.infer<typeof HubSettingsResponseSchema>

export const UpdateHubSettingsRequestSchema = z
    .object({
        sessionSummaryContract: z.boolean().optional(),
        sessionSummaryInChat: z.boolean().optional(),
        autoBridgeTransientModelErrors: z.boolean().optional(),
        translateInputByDefault: z.boolean().optional(),
        followUpDefault: MessageDeliveryModeSchema.optional(),
        agentTitlePolicy: AgentTitlePolicySchema.optional(),
        peerSpawnDefaults: PeerSpawnDefaultsSchema.optional()
    })
    .refine(
        (data) =>
            data.sessionSummaryContract !== undefined
            || data.sessionSummaryInChat !== undefined
            || data.autoBridgeTransientModelErrors !== undefined
            || data.translateInputByDefault !== undefined
            || data.followUpDefault !== undefined
            || data.agentTitlePolicy !== undefined
            || data.peerSpawnDefaults !== undefined,
        { message: 'At least one hub setting field is required' }
    )

export type UpdateHubSettingsRequest = z.infer<typeof UpdateHubSettingsRequestSchema>

export const CreateMachineResponseSchema = z.object({
    machine: MachineSchema
})

export type CreateMachineResponse = z.infer<typeof CreateMachineResponseSchema>

export const GetSessionResponseSchema = CreateSessionResponseSchema
export type GetSessionResponse = CreateSessionResponse

export const ClearOpencodeSessionResponseSchema = z.object({
    ok: z.literal(true),
    sessionId: z.string()
})
export type ClearOpencodeSessionResponse = z.infer<typeof ClearOpencodeSessionResponseSchema>

export const ClearOpencodeSessionCallbackRequestSchema = z.object({
    replacementSessionId: z.string()
})
export type ClearOpencodeSessionCallbackRequest = z.infer<typeof ClearOpencodeSessionCallbackRequestSchema>

export type AuthResponse = {
    token: string
    user: {
        id: number
        username?: string
        firstName?: string
        lastName?: string
    }
}

export type SessionsResponse = {
    sessions: SessionSummary[]
    /** SSE position included in this snapshot's scheduled-message fields. */
    sessionScheduleCursor?: string
    /** Hub epoch milliseconds at response time, used to age job heartbeats. */
    serverTime?: number
    /** `hubGeneration`: see `SessionCache.hubGeneration` (#1717 cold-review round 29). */
    hubGeneration?: string
}
export type ScratchlistSessionIdsResponse = { sessionIds: string[] }
export type SessionContentMatch = {
    messageId: string
    role: 'user' | 'assistant'
    seq: number
    createdAt: number
    snippet: string
    truncated: boolean
}
export type SessionContentSearchResponse = {
    results: Array<{
        session: SessionSummary
        match: SessionContentMatch
    }>
    /** True when this query may miss content omitted by an indexing optimization. */
    hasPotentiallyIncompleteResults: boolean
}
export type SessionContentMatchesResponse = {
    matches: SessionContentMatch[]
    total: number
    /** True when this query may miss content omitted by an indexing optimization. */
    hasPotentiallyIncompleteResults: boolean
}
const PermissionDecisionResponseSchema = z.object({
    ok: z.literal(true),
    acknowledgement: z.object({ requestId: z.string(), instanceId: z.string() }).optional()
})
export type PermissionDecisionResponse = z.infer<typeof PermissionDecisionResponseSchema>

export function getPermissionDecisionAcknowledgement(response: unknown, requestId: string, instanceId: string | undefined) {
    if (!instanceId) return undefined
    const parsed = PermissionDecisionResponseSchema.safeParse(response)
    const acknowledgement = parsed.success ? parsed.data.acknowledgement : undefined
    return acknowledgement?.requestId === requestId && acknowledgement.instanceId === instanceId
        ? acknowledgement : undefined
}

export type SessionResponse = { session: Session }
export type MessagesResponse = {
    messages: DecryptedMessage[]
    page: {
        /** Readable revision covered by this tail snapshot; absent on history pages. */
        readThroughRevision?: number
        direction: 'latest' | 'before' | 'after'
        limit: number
        epoch: number
        /** Oldest epoch since which rows were only added behind the head, so its cursors still hold. Absent when that is `epoch`. */
        rewriteEpoch?: number
        reset: boolean
        nextBeforeSeq: number | null
        nextBeforeAt: number | null
        nextAfterSeq: number | null
        nextAfterAt: number | null
        snapshotHeadSeq: number | null
        snapshotHeadAt: number | null
        hasMore: boolean
        /** Total durable message rows for the session (all pages). */
        totalCount?: number
    }
}

/** A bounded history window centered on a message selected from search results. */
export type MessageContextResponse = {
    messages: DecryptedMessage[]
    targetMessageId: string
    page: {
        epoch: number
        nextBeforeSeq: number | null
        nextBeforeAt: number | null
        snapshotHeadSeq: number | null
        snapshotHeadAt: number | null
        hasMore: boolean
    }
}

export type MachinesResponse = { machines: Machine[] }

export type SpawnResponse =
    | { type: 'success'; sessionId: string }
    | {
        type: 'error'
        message: string
        code?: 'agent_unavailable' | 'runner_upgrade_required' | 'outside_workspace_roots'
        agent?: z.infer<typeof AgentFlavorSchema>
    }

export const SessionPermissionModeRequestSchema = z.object({
    mode: PermissionModeSchema
})

export type SessionPermissionModeRequest = z.infer<typeof SessionPermissionModeRequestSchema>

export const ResumeSessionRequestSchema = z.object({
    permissionMode: PermissionModeSchema.optional()
})

export type ResumeSessionRequest = z.infer<typeof ResumeSessionRequestSchema>

export const ReopenSessionResponseSchema = z.object({
    ok: z.literal(true),
    sessionId: z.string(),
    resumed: z.boolean(),
    cursorSessionProtocol: z.enum(['acp', 'stream-json']).optional()
})

export type ReopenSessionResponse = z.infer<typeof ReopenSessionResponseSchema>

export const ReopenSessionMissingMetadataResponseSchema = z.object({
    error: z.string(),
    missing: z.array(z.string()).nonempty()
})

export type ReopenSessionMissingMetadataResponse = z.infer<typeof ReopenSessionMissingMetadataResponseSchema>

export const CursorChatStoreStatusSchema = z.object({
    onDisk: z.boolean(),
    // 'empty': ACP thread dir exists but no store.db, i.e. no chat was ever persisted.
    store: z.enum(['legacy', 'acp', 'empty']).nullable()
})

export type CursorChatStoreStatus = z.infer<typeof CursorChatStoreStatusSchema>

/** Claude Code transcript probe (Cursor #841 spirit; tiann/hapi#1933). */
export const ClaudeTranscriptStatusSchema = z.object({
    onDisk: z.boolean()
})

export type ClaudeTranscriptStatus = z.infer<typeof ClaudeTranscriptStatusSchema>

/** CLI-authored import/projection meta. Closed Zod object — declare fields or they strip. */
export const CliImportedMessageMetaSchema = z.object({
    sentFrom: z.literal('cli'),
    // Optional Claude chain ids when a projected/imported user row carries them (#2853).
    uuid: z.string().optional(),
    parentUuid: z.string().nullable().optional()
})

export const CodexImportedMessageSchema = z.union([
    z.object({
        role: z.literal('user'),
        content: z.object({ type: z.literal('text'), text: z.string() }),
        meta: CliImportedMessageMetaSchema
    }),
    z.object({
        role: z.literal('agent'),
        content: z.object({ type: z.literal('codex'), data: z.unknown() }),
        meta: CliImportedMessageMetaSchema
    }),
    z.object({
        role: z.literal('agent'),
        content: z.object({ type: z.literal('event'), data: z.unknown() }),
        meta: CliImportedMessageMetaSchema
    })
])

export const CodexLocalSessionSummarySchema = z.object({
    id: z.string().min(1),
    title: z.string(),
    lastUserMessage: z.string().nullable().optional(),
    cwd: z.string().nullable().optional(),
    file: z.string().min(1),
    modifiedAt: z.number(),
    originator: z.string().nullable().optional(),
    cliVersion: z.string().nullable().optional(),
    source: z.string().nullable().optional(),
    threadSource: z.string().nullable().optional(),
    forkedFromId: z.string().nullable().optional()
})

export const CodexLocalSessionWithMessagesSchema = CodexLocalSessionSummarySchema.extend({
    messages: z.array(CodexImportedMessageSchema)
})

export const ListCodexSessionsRpcRequestSchema = z.object({
    cwd: z.string().nullable().optional(),
    sessionIds: z.array(z.string().min(1)).optional()
})

export const ListCodexSessionsRpcResponseSchema = z.union([
    z.object({ success: z.literal(true), sessions: z.array(z.union([CodexLocalSessionWithMessagesSchema, CodexLocalSessionSummarySchema])) }),
    z.object({ success: z.literal(false), error: z.string() })
])

export const ArchiveCodexSessionRpcRequestSchema = z.object({ sessionId: z.string().min(1) })
export const ArchiveCodexSessionRpcResponseSchema = z.union([
    z.object({ success: z.literal(true), archivedPath: z.string() }),
    z.object({ success: z.literal(false), error: z.string() })
])

export type ListCodexSessionsRpcRequest = z.infer<typeof ListCodexSessionsRpcRequestSchema>
export type ListCodexSessionsRpcResponse = z.infer<typeof ListCodexSessionsRpcResponseSchema>
export type ArchiveCodexSessionRpcRequest = z.infer<typeof ArchiveCodexSessionRpcRequestSchema>
export type ArchiveCodexSessionRpcResponse = z.infer<typeof ArchiveCodexSessionRpcResponseSchema>

export const PiImportedMessageContentSchema = CodexImportedMessageSchema

export const PiImportedMessageSchema = z.object({
    localId: z.string().min(1),
    entryId: z.string().min(1),
    parentEntryId: z.string().nullable().optional(),
    createdAt: z.number(),
    content: PiImportedMessageContentSchema
})

export const PiLocalSessionSummarySchema = z.object({
    id: z.string().min(1),
    title: z.string(),
    lastUserMessage: z.string().nullable().optional(),
    cwd: z.string().nullable().optional(),
    file: z.string().min(1),
    modifiedAt: z.number(),
    model: z.string().nullable().optional(),
    thinkingLevel: z.string().nullable().optional(),
    leafEntryId: z.string().nullable().optional(),
    messageCount: z.number().int().nonnegative()
})

export const PiLocalSessionWithMessagesSchema = PiLocalSessionSummarySchema.extend({
    messages: z.array(PiImportedMessageSchema),
    activeEntryIds: z.array(z.string().min(1))
})

export const ListPiSessionsRpcRequestSchema = z.object({
    cwd: z.string().nullable().optional(),
    sessionIds: z.array(z.string().min(1)).optional()
})

export const ListPiSessionsRpcResponseSchema = z.union([
    z.object({ success: z.literal(true), sessions: z.array(z.union([PiLocalSessionWithMessagesSchema, PiLocalSessionSummarySchema])) }),
    z.object({ success: z.literal(false), error: z.string() })
])

export type PiImportedMessageContent = z.infer<typeof PiImportedMessageContentSchema>
export type PiImportedMessage = z.infer<typeof PiImportedMessageSchema>
export type PiLocalSessionSummary = z.infer<typeof PiLocalSessionSummarySchema>
export type PiLocalSessionWithMessages = z.infer<typeof PiLocalSessionWithMessagesSchema>
export type ListPiSessionsRpcRequest = z.infer<typeof ListPiSessionsRpcRequestSchema>
export type ListPiSessionsRpcResponse = z.infer<typeof ListPiSessionsRpcResponseSchema>

export const OpencodeImportedMessageContentSchema = CodexImportedMessageSchema

export const OpencodeImportedMessageSchema = z.object({
    localId: z.string().min(1),
    createdAt: z.number(),
    content: OpencodeImportedMessageContentSchema
})

export const OpencodeLocalSessionSummarySchema = z.object({
    id: z.string().min(1),
    title: z.string(),
    lastUserMessage: z.string().nullable().optional(),
    cwd: z.string().nullable().optional(),
    file: z.string().min(1),
    modifiedAt: z.number(),
    /** v2 launch hint (D8): the model the session ran with. */
    model: z.string().nullable().optional()
})

export const OpencodeLocalSessionWithMessagesSchema = OpencodeLocalSessionSummarySchema.extend({
    messages: z.array(OpencodeImportedMessageSchema)
})

/**
 * One importable Claude transcript entry: the native uuid (stable across
 * session-id rotation), the entry timestamp and the HAPI message content the
 * live replay path would have sent (user text, or the raw entry as the
 * 'output' agent payload).
 */
export const ClaudeImportedMessageSchema = z.object({
    uuid: z.string().min(1),
    createdAt: z.number().optional(),
    content: z.union([
        z.object({
            role: z.literal('user'),
            content: z.object({ type: z.literal('text'), text: z.string() }),
            meta: CliImportedMessageMetaSchema
        }),
        z.object({
            role: z.literal('agent'),
            content: z.object({ type: z.literal('output'), data: z.unknown() }),
            meta: CliImportedMessageMetaSchema
        })
    ])
})

export const ClaudeLocalSessionSummarySchema = z.object({
    id: z.string().min(1),
    title: z.string(),
    lastUserMessage: z.string().nullable().optional(),
    cwd: z.string().nullable().optional(),
    file: z.string().min(1),
    modifiedAt: z.number(),
    messageCount: z.number().optional()
})

export const ClaudeLocalSessionWithMessagesSchema = ClaudeLocalSessionSummarySchema.extend({
    messages: z.array(ClaudeImportedMessageSchema)
})

export type ClaudeLocalSessionSummary = z.infer<typeof ClaudeLocalSessionSummarySchema>
export type ClaudeLocalSessionWithMessages = z.infer<typeof ClaudeLocalSessionWithMessagesSchema>

export const PrepareCursorImportRpcRequestSchema = z.object({
    uuid: z.string().min(1),
    workspacePath: z.string().nullable().optional()
})

export const PrepareCursorImportRpcResponseSchema = z.union([
    z.object({
        success: z.literal(true),
        uuid: z.string().min(1),
        sourceFormat: z.enum(['acp', 'legacy']),
        workspacePath: z.string().min(1),
        title: z.string(),
        hostName: z.string(),
        durationMs: z.number()
    }),
    z.object({
        success: z.literal(false),
        uuid: z.string().min(1),
        reason: z.string().min(1),
        message: z.string().min(1),
        durationMs: z.number()
    })
])

export type PrepareCursorImportRpcRequest = z.infer<typeof PrepareCursorImportRpcRequestSchema>
export type PrepareCursorImportRpcResponse = z.infer<typeof PrepareCursorImportRpcResponseSchema>

export const MAX_OPENCODE_SESSION_IMPORTS = 200

export const ListOpencodeSessionsRpcRequestSchema = z.object({
    cwd: z.string().nullable().optional(),
    sessionIds: z.array(z.string().min(1)).max(MAX_OPENCODE_SESSION_IMPORTS).optional()
})

export const ListOpencodeSessionsRpcResponseSchema = z.union([
    z.object({ success: z.literal(true), sessions: z.array(z.union([OpencodeLocalSessionWithMessagesSchema, OpencodeLocalSessionSummarySchema])) }),
    z.object({ success: z.literal(false), error: z.string() })
])

export type OpencodeImportedMessageContent = z.infer<typeof OpencodeImportedMessageContentSchema>
export type OpencodeImportedMessage = z.infer<typeof OpencodeImportedMessageSchema>
export type OpencodeLocalSessionSummary = z.infer<typeof OpencodeLocalSessionSummarySchema>
export type OpencodeLocalSessionWithMessages = z.infer<typeof OpencodeLocalSessionWithMessagesSchema>
export type ListOpencodeSessionsRpcRequest = z.infer<typeof ListOpencodeSessionsRpcRequestSchema>
export type ListOpencodeSessionsRpcResponse = z.infer<typeof ListOpencodeSessionsRpcResponseSchema>

export const SessionCollaborationModeRequestSchema = z.object({
    mode: CodexCollaborationModeSchema
})

export type SessionCollaborationModeRequest = z.infer<typeof SessionCollaborationModeRequestSchema>

export const SessionCopilotAgentModeRequestSchema = z.object({
    mode: CopilotAgentModeSchema
})

export type SessionCopilotAgentModeRequest = z.infer<typeof SessionCopilotAgentModeRequestSchema>

export const SessionModelRequestSchema = z.object({
    model: z.union([
        z.string().trim().min(1),
        z.object({
            provider: z.string().trim().min(1),
            modelId: z.string().trim().min(1),
        }),
    ]).nullable(),
    /** Effort to apply together with the model, e.g. cleared when the new model does not offer it. */
    effort: z.string().trim().min(1).nullable().optional()
})

export type SessionModelRequest = z.infer<typeof SessionModelRequestSchema>

export const SessionModelReasoningEffortRequestSchema = z.object({
    modelReasoningEffort: z.string().trim().min(1).nullable()
})

export type SessionModelReasoningEffortRequest = z.infer<typeof SessionModelReasoningEffortRequestSchema>

export const SessionEffortRequestSchema = z.object({
    effort: z.string().trim().min(1).nullable()
})

export type SessionEffortRequest = z.infer<typeof SessionEffortRequestSchema>

// Fast mode is an explicit two-way choice. `'standard'` (not `null`) is the
// stored sentinel for an explicit Fast-off so it stays distinct from
// "untouched" and survives restart/resume. Reject anything else so stray tier
// strings are never forwarded to the Codex app-server.
export const SessionServiceTierRequestSchema = z.object({
    serviceTier: z.enum(['fast', 'standard'])
})

export type SessionServiceTierRequest = z.infer<typeof SessionServiceTierRequestSchema>

/** Hub session display-name ceiling (`PATCH /api/sessions/:id`). */
export const SESSION_NAME_MAX_LENGTH = 255

export const RenameSessionRequestSchema = z.object({
    name: z.string().min(1).max(SESSION_NAME_MAX_LENGTH).optional(),
    titleLocked: z.boolean().optional(),
    translateInput: z.boolean().optional()
}).refine(value => value.name !== undefined || value.titleLocked !== undefined || value.translateInput !== undefined, {
    message: 'name, titleLocked, or translateInput is required'
})

export type RenameSessionRequest = z.infer<typeof RenameSessionRequestSchema>

export const UpdateSessionSummaryRequestSchema = z.object({
    text: z.string().trim().min(1).max(255),
    titleLocked: z.boolean().optional()
})

export type UpdateSessionSummaryRequest = z.infer<typeof UpdateSessionSummaryRequestSchema>

export const SessionTitleSuggestionResponseSchema = z.object({
    title: z.string().min(1).max(255)
})

export type SessionTitleSuggestionResponse = z.infer<typeof SessionTitleSuggestionResponseSchema>

export const SetSessionPinnedRequestSchema = z.object({
    mode: z.enum(['none', 'project', 'global'])
})

export type SetSessionPinnedRequest = z.infer<typeof SetSessionPinnedRequestSchema>

/** Manual unblock (#1717). Reason is required — see `SessionBlockedAck`. */
export const SetSessionBlockedAckRequestSchema = z.object({
    reason: z.string().trim().min(1).max(BLOCKED_ACK_REASON_MAX_CHARS),
    /** Timestamp of the blocker the operator was looking at when they opened
     *  the dialog. The watermark is set to this rather than to the hub's
     *  receive time, so a blocker that arrived while the dialog was open is
     *  not silently covered by a reason written for an earlier one.
     *  Optional: an older client omits it and keeps the previous behaviour. */
    observedAt: z.number().int().nonnegative().safe().optional(),
    /** Identity of that blocker, so the acknowledgement covers exactly it
     *  rather than everything older than its timestamp. */
    observedKey: z.string().max(256).optional()
})
export type SetSessionBlockedAckRequest = z.infer<typeof SetSessionBlockedAckRequestSchema>
export type SessionPinMode = SetSessionPinnedRequest['mode']

/**
 * POST /api/sessions/:id/group. `join` makes the session a member of
 * `leaderId`, `leave` makes it stand alone, `ungroup` releases its members.
 */
export const SessionGroupRequestSchema = z.discriminatedUnion('action', [
    z.object({ action: z.literal('join'), leaderId: z.string().min(1) }),
    z.object({ action: z.literal('leave') }),
    z.object({ action: z.literal('ungroup') })
])

export type SessionGroupRequest = z.infer<typeof SessionGroupRequestSchema>

export type SessionGroupErrorCode =
    | 'group_leader_not_found'
    | 'group_leader_invalid'
    | 'group_has_members'
    | 'group_update_failed'

/** `groupLeaderId` is set for `join` and `leave`, `released` for `ungroup`. */
export type SessionGroupResponse = {
    ok: true
    groupLeaderId?: string | null
    released?: number
}

/** POST /api/sessions/:id/archive */
export const ArchiveSessionRequestSchema = z.object({
    /**
     * Archive only while the session is still a member of this leader, or with
     * `null` while it is in no group and leads no running member.
     */
    groupLeaderId: z.string().min(1).nullable().optional()
})

/** 409 codes of an archive whose `groupLeaderId` no longer fits. */
export type ArchiveGroupErrorCode = 'group_changed' | 'group_members_running'

/**
 * An empty string clears the custom name, so unlike session rename there is no
 * `min(1)`: the machine falls back to its hostname. The length ceiling is
 * enforced after trimming, so it is not expressed here.
 */
export const RenameMachineRequestSchema = z.object({
    displayName: z.string()
})

export type RenameMachineRequest = z.infer<typeof RenameMachineRequestSchema>

export const MACHINE_DISPLAY_NAME_MAX_LENGTH = 64


/**
 * Scratchlist v2 (tiann/hapi#893) per-entry caps.
 *
 * `MAX_ENTRIES` (200) is a per-session ceiling: refuses to create entry
 * 201 on the hub. Mirrors `SCRATCHLIST_MAX_ENTRIES` in
 * `web/src/lib/scratchlist.ts` so the hub and web agree on the limit -
 * the web side has UX for the cap (disabled add button + atCap hint),
 * the hub side enforces it as a server-side guard against malicious /
 * runaway clients writing arbitrary amounts.
 *
 * `MAX_TEXT_LENGTH` (10_000) is the per-entry text cap. Mirrors
 * `SCRATCHLIST_MAX_TEXT_LENGTH`. The web side truncates rather than
 * rejects; the hub-side schema allows up to this length and rejects
 * anything longer with 400.
 */
export const SCRATCHLIST_MAX_ENTRIES = 200
export const SCRATCHLIST_MAX_TEXT_LENGTH = 10_000
/**
 * Hard cap on client-supplied entry id length. The id is persisted as
 * part of the SQLite primary key, so without a bound an authenticated
 * client could grow the table and its index with arbitrarily large
 * keys. 128 chars comfortably fits a UUID (36) plus any prefix scheme
 * we might layer on later.
 */
export const SCRATCHLIST_MAX_ENTRY_ID_LENGTH = 128

import { ScratchlistAttachmentsArraySchema } from './scratchlistAttachments'

export const ScratchlistEntryCreateRequestSchema = z.object({
    /**
     * Optional client-supplied entry id. Lets the web client preserve its
     * pre-v2 localStorage entry ids during migration so the optimistic-
     * update path doesn't have to re-key entries already in the React
     * tree. New entries created post-v2 can omit this and let the hub
     * generate one.
     */
    entryId: z.string().min(1).max(SCRATCHLIST_MAX_ENTRY_ID_LENGTH).optional(),
    text: z.string().max(SCRATCHLIST_MAX_TEXT_LENGTH).default(''),
    attachments: ScratchlistAttachmentsArraySchema.optional().default([]),
    /**
     * Optional client-supplied createdAt. Used by the migration path to
     * preserve the original timestamps from localStorage. New entries
     * omit this and let the hub stamp `Date.now()`.
     */
    createdAt: z.number().int().nonnegative().optional()
}).refine(
    (data) => data.text.trim().length > 0 || data.attachments.length > 0,
    { message: 'Scratchlist entry requires text or attachments', path: ['text'] }
)

export type ScratchlistEntryCreateRequest = z.infer<typeof ScratchlistEntryCreateRequestSchema>

export const ScratchlistEntryUpdateRequestSchema = z.object({
    text: z.string().max(SCRATCHLIST_MAX_TEXT_LENGTH).optional(),
    attachments: ScratchlistAttachmentsArraySchema.optional(),
}).refine(
    (data) => data.text !== undefined || data.attachments !== undefined,
    { message: 'Update requires text and/or attachments', path: ['text'] }
).refine(
    (data) => {
        // Attachments-only patch may clear the list (`[]`) while keeping text.
        if (data.text === undefined && data.attachments !== undefined) {
            return true
        }
        if (data.text !== undefined && data.attachments === undefined) {
            return data.text.trim().length > 0
        }
        if (data.text !== undefined && data.attachments !== undefined) {
            return data.text.trim().length > 0 || data.attachments.length > 0
        }
        return true
    },
    { message: 'Scratchlist entry requires non-empty text or attachments', path: ['text'] }
)

export type ScratchlistEntryUpdateRequest = z.infer<typeof ScratchlistEntryUpdateRequestSchema>

export const SetExternalRefsRequestSchema = z.object({
    externalRefs: ExternalRefsSchema
})

export type SetExternalRefsRequest = z.infer<typeof SetExternalRefsRequestSchema>

/** Atomic primary/secondary attach — hub merges against the latest metadata version. */
export const UpsertExternalRefRequestSchema = z.object({
    ref: ExternalRefSchema
})

export type UpsertExternalRefRequest = z.infer<typeof UpsertExternalRefRequestSchema>

export const FeaturesPatchRequestSchema = z.object({
    githubPrAwareness: z.boolean().optional()
}).refine((value) => value.githubPrAwareness !== undefined, {
    message: 'at least one feature flag is required'
})

export type FeaturesPatchRequest = z.infer<typeof FeaturesPatchRequestSchema>

/** Dismiss the model-error banner for a specific displayed error (by eventId). */
export const AcknowledgeModelErrorRequestSchema = z.object({
    eventId: z.string().min(1)
})

export type AcknowledgeModelErrorRequest = z.infer<typeof AcknowledgeModelErrorRequestSchema>

/** Bridge & retry for the specific displayed model error (by eventId). */
export const BridgeModelErrorRequestSchema = z.object({
    eventId: z.string().min(1)
})

export type BridgeModelErrorRequest = z.infer<typeof BridgeModelErrorRequestSchema>

/** Per-session legacy stream-json → ACP migrator request. See tiann/hapi#824. */
export const CursorMigrateToAcpRequestSchema = z.object({
    /** Skip removing the legacy ~/.cursor/chats source store.db even after verify passes. */
    keepSource: z.boolean().optional(),
    /** Allow migrating a session whose lifecycleState === 'running' by archiving it first. */
    forceArchiveRunning: z.boolean().optional(),
    /** Skip the verify-by-prompt step (session/load alone is run). */
    skipVerify: z.boolean().optional()
})

export type CursorMigrateToAcpRequest = z.infer<typeof CursorMigrateToAcpRequestSchema>

export type CursorMigrateOutcome =
    | { ok: true; sessionId: string; acpSessionId: string; replayNotifications: number; durationMs: number; lastUsedModelPreserved: string | null; sourceRemoved: boolean }
    | { ok: false; sessionId: string; reason: CursorMigrateRefusalReason; message: string; durationMs: number }

export type CursorMigrateRefusalReason =
    | 'not_cursor_session'
    | 'already_acp'
    | 'running_refused'
    | 'no_cursor_session_id'
    | 'no_legacy_store_on_disk'
    | 'target_already_exists'
    | 'verify_load_failed'
    | 'verify_prompt_failed'
    | 'metadata_write_failed'
    | 'archive_failed'
    | 'lock_release_timeout'
    | 'acp_transport_active'
    | 'session_resumed_during_migrate'
    | 'legacy_store_modified_during_migrate'
    | 'cross_host_session'
    | 'ambiguous_legacy_store'
    | 'size_mismatch'
    | 'internal_error'

export const LEGACY_SINGLE_UPLOAD_MAX_BYTES = 50 * 1024 * 1024
export const DEFAULT_MAX_UPLOAD_BYTES = 512 * 1024 * 1024
export const MAX_CONFIGURABLE_UPLOAD_BYTES = 10 * 1024 * 1024 * 1024
export const UPLOAD_CHUNK_MAX_BYTES = 8 * 1024 * 1024
export const DEFAULT_UPLOAD_CHUNK_BYTES = 4 * 1024 * 1024

export function resolveMaxUploadBytes(raw?: string | undefined): number {
    const trimmed = raw?.trim()
    if (!trimmed || !/^\d+$/.test(trimmed)) {
        return DEFAULT_MAX_UPLOAD_BYTES
    }
    const parsed = Number(trimmed)
    if (!Number.isSafeInteger(parsed) || parsed <= 0) {
        return DEFAULT_MAX_UPLOAD_BYTES
    }
    return Math.min(parsed, MAX_CONFIGURABLE_UPLOAD_BYTES)
}

export const UploadErrorCodeSchema = z.enum([
    'upload_too_large',
    'upload_chunk_too_large',
    'upload_not_found',
    'upload_conflict',
    'upload_invalid_chunk',
    'upload_size_mismatch',
    'upload_incomplete'
])

export type UploadErrorCode = z.infer<typeof UploadErrorCodeSchema>

export const UploadFileRequestSchema = z.object({
    filename: z.string().min(1).max(255),
    content: z.string().min(1),
    mimeType: z.string().min(1).max(255)
})

export type UploadFileRequest = z.infer<typeof UploadFileRequestSchema>

export const InitChunkedUploadRequestSchema = z.object({
    filename: z.string().min(1).max(255),
    size: z.number().int().min(0),
    mimeType: z.string().min(1).max(255)
})

export type InitChunkedUploadRequest = z.infer<typeof InitChunkedUploadRequestSchema>

export const DeleteUploadRequestSchema = z.object({
    path: z.string().min(1)
})

export type DeleteUploadRequest = z.infer<typeof DeleteUploadRequestSchema>

export const MessagesQuerySchema = z.object({
    limit: z.coerce.number().int().min(1).max(200).optional(),
    beforeSeq: z.coerce.number().int().min(1).optional(),
    beforeAt: z.coerce.number().int().min(0).optional(),
    afterSeq: z.coerce.number().int().min(1).optional(),
    afterAt: z.coerce.number().int().min(0).optional(),
    untilSeq: z.coerce.number().int().min(1).optional(),
    untilAt: z.coerce.number().int().min(0).optional(),
    epoch: z.coerce.number().int().min(0).optional(),
})
    .refine((data) => (data.beforeAt === undefined) === (data.beforeSeq === undefined), {
        message: 'beforeAt and beforeSeq must be provided together',
        path: ['beforeAt'],
    })
    .refine((data) => (data.afterAt === undefined) === (data.afterSeq === undefined), {
        message: 'afterAt and afterSeq must be provided together',
        path: ['afterAt'],
    })
    .refine((data) => (data.untilAt === undefined) === (data.untilSeq === undefined), {
        message: 'untilAt and untilSeq must be provided together',
        path: ['untilAt'],
    })
    .refine((data) => data.beforeAt === undefined || data.afterAt === undefined, {
        message: 'before and after cursors are mutually exclusive',
        path: ['afterAt'],
    })
    .refine((data) => data.untilAt === undefined || data.afterAt !== undefined, {
        message: 'until cursor requires an after cursor',
        path: ['untilAt'],
    })
    .refine((data) => data.epoch === undefined || data.afterAt !== undefined, {
        message: 'epoch requires an after cursor',
        path: ['epoch'],
    })

export type MessagesQuery = z.infer<typeof MessagesQuerySchema>


export const SendMessageRequestSchema = z.object({
    text: z.string(),
    localId: z.string().min(1).optional(),
    attachments: z.array(AttachmentMetadataSchema).optional(),
    scheduledAt: z.number().int().positive().nullable().optional(),
    /** `default` follows the hub's `followUpDefault`; omitted means queue. */
    deliveryMode: z.enum([...MessageDeliveryModeSchema.options, 'default']).optional()
}).refine(
    (data) => data.scheduledAt == null || typeof data.localId === 'string',
    { message: 'scheduledAt requires localId', path: ['localId'] }
).refine(
    (data) => data.scheduledAt == null || data.scheduledAt <= Date.now() + 7 * 24 * 60 * 60 * 1000,
    { message: 'scheduledAt must be within 7 days from now', path: ['scheduledAt'] }
).refine(
    (data) => data.scheduledAt == null || !data.attachments?.length,
    { message: 'scheduled messages with attachments are not supported', path: ['attachments'] }
).refine(
    (data) => data.scheduledAt == null || data.deliveryMode !== 'steer',
    { message: 'scheduled messages cannot use steer delivery', path: ['deliveryMode'] }
)

export type SendMessageRequest = z.infer<typeof SendMessageRequestSchema>

/** One path component: letters, digits, `.`, `_`, `-`; starts with a letter or digit, no trailing `.`. */
export const SAFE_WORKTREE_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,98}[A-Za-z0-9_-])?$/

/** Portable visible-history branch; native fork remains a separate operation. */
export const BranchConversationRequestSchema = z.object({
    requestId: z.uuid(),
    messageLocalId: z.string().min(1).optional(),
    messageId: z.string().min(1).optional(),
    boundary: z.enum(['before', 'after']).default('before'),
    agent: z.enum(['claude', 'codex', 'cursor']),
    model: z.string().trim().min(1).max(256).optional(),
    workspace: z.enum(['current', 'worktree']).default('current'),
    worktreeName: z.string().trim().regex(SAFE_WORKTREE_NAME, 'Worktree name may use letters, digits, ., _ and - and must start with a letter or digit').optional(),
    instruction: z.string().trim().min(1).max(16_000)
}).strict().refine(data => !(data.messageLocalId && data.messageId), {
    message: 'Specify only one branch boundary identifier', path: ['messageId']
})

export type BranchConversationRequest = z.infer<typeof BranchConversationRequestSchema>
export type BranchConversationResponse = { sessionId: string; warning?: string }

export const ForkConversationRequestSchema = z.object({
    messageLocalId: z.string().min(1).optional(),
    latestCompleted: z.boolean().optional(),
    /** Echo of the fork-preview boundary; absent keeps the legacy behavior. */
    boundary: ForkBoundarySchema.optional()
}).refine(value => !(value.messageLocalId && value.latestCompleted), { message: 'Choose one fork boundary mode' })

export type ForkConversationRequest = z.infer<typeof ForkConversationRequestSchema>

export type ForkConversationResponse = {
    sessionId: string
}

export const ImplementCodexPlanRequestSchema = z.object({
    planId: z.string().min(1)
})

export type ImplementCodexPlanRequest = z.infer<typeof ImplementCodexPlanRequestSchema>

export type ImplementCodexPlanResult = { ok: true } | {
    ok: false
    code: 'stale_plan' | 'unavailable' | 'indeterminate' | 'failed'
    error: string
}

export const RewindConversationRequestSchema = z.object({
    messageLocalId: z.string().min(1),
    /** Echo of the fork-preview boundary; absent keeps the legacy behavior. */
    boundary: ForkBoundarySchema.optional()
})

export type RewindConversationRequest = z.infer<typeof RewindConversationRequestSchema>

export type RewindConversationResponse = {
    success: true
}

/** CLI → hub RPC result for native fork (before HAPI child binding). */
export type ForkConversationRpcResult = {
    completedTurnId?: string
    nativeSessionId: string
    opencodeHistoryCheckpoint?: NonNullable<Session['metadata']>['opencodeHistoryCheckpoint']
    /** Shared runtimes bind the child themselves; hub must not spawn another engine. */
    sessionId?: string
    /** When true, hub must spawn with --fork-session (Claude). */
    forkSession?: boolean
    /** Claude fork at a message: resume the child truncated to this entry uuid. */
    resumeSessionAt?: string
}

/** Raw RPC response, including generic serialized handler failures. */
export type ForkConversationRpcResponse = ForkConversationRpcResult | {
    /** Serialized CLI handler failure returned through the generic RPC layer. */
    error: string
}

/** hub → CLI ask: where would this fork cut the native history right now? */
export type PreviewForkBoundaryRequest = {
    mode: 'current' | 'message' | 'latestCompleted'
    messageLocalId?: string
}

/** CLI answer for a shared-runtime fork preview; the hub cuts its kept tail
 *  at `cutBeforeLocalId` and confirm pins `nativeTurnId` as lastTurnId. */
export type PreviewForkBoundaryResult = {
    /** Inclusive native cutoff turn the fork would use. */
    nativeTurnId?: string
    /** First hub localId on the excluded side of the cut, when any. */
    cutBeforeLocalId?: string
}

/** Machine-scoped native history operation; never sends a source prompt. */
export const ForkArchivedCodexRequestSchema = z.object({
    operationId: z.string().uuid(),
    sourceSessionId: z.string().uuid(),
    sourceThreadId: z.string().min(1),
    directory: z.string().min(1),
    boundary: z.object({ localId: z.string().min(1), turnId: z.string().min(1) }).optional()
})
export type ForkArchivedCodexRequest = z.infer<typeof ForkArchivedCodexRequestSchema>
export type ForkArchivedCodexResponse = { nativeSessionId: string } | { error: string; rollbackSafe: boolean }

export type RewindConversationErrorCode =
    | 'ambiguous_native_boundary'
    | 'ambiguous_native_boundary_fork_safe'
    | 'boundary_moved'

export const OpenCodeRewindReportSchema = z.object({
    operation: OpenCodeRewindSchema,
    phase: z.enum(['prepared', 'applied', 'unknown', 'rejected']),
    sourceHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    prefixHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    unchanged: z.literal(true).optional(),
    checkpoint: MetadataSchema.shape.opencodeHistoryCheckpoint,
    indexes: z.record(z.string(), z.number().int().nonnegative()).optional()
})
export type OpenCodeRewindReport = z.infer<typeof OpenCodeRewindReportSchema>

export type RewindConversationRpcResult = {
    success: true
    /** Truncate HAPI transcript at/after this localId, then accept rehydrated history. */
    truncateFromLocalId: string
    messages?: Array<{
        content: unknown
        localId?: string | null
        createdAt?: number
        invokedAt?: number | null
    }>
} | {
    success: false
    error: string
    code?: RewindConversationErrorCode
    /** Native state is unchanged, cancelled, or was restored exactly. */
    outcome: 'rejected' | 'cancelled' | 'source_restored'
}

export const QueuedStateRequestSchema = z.object({
    localIds: z.array(z.string().min(1)).max(1000)
})

export type QueuedStateRequest = z.infer<typeof QueuedStateRequestSchema>

export type QueuedStateResponse = {
    queuedLocalIds: string[]
    indeterminateLocalIds?: string[]
    /** Subset of indeterminateLocalIds still awaiting delivery confirmation. */
    dispatchingLocalIds?: string[]
    invokedLocalMessages: Array<{
        localId: string
        invokedAt: number
    }>
}

export const SpawnSessionRequestSchema = z.object({
    directory: z.string().min(1),
    agent: AgentFlavorSchema.optional(),
    model: z.string().optional(),
    effort: z.string().optional(),
    modelReasoningEffort: z.string().optional(),
    yolo: z.boolean().optional(),
    permissionMode: PermissionModeSchema.optional(),
    sessionType: z.enum(['simple', 'worktree']).optional(),
    worktreeName: z.string().optional(),
    serviceTier: z.enum(['fast', 'standard']).optional(),
    collaborationMode: CodexCollaborationModeSchema.optional(),
    copilotAgentMode: CopilotAgentModeSchema.optional(),
    startingMode: z.enum(['remote', 'pty']).optional(),
    /** Session that asked for this spawn (spawn_peer). The hub derives the new
     *  session's group leader from it; an unknown id leaves the session ungrouped. */
    parentSessionId: z.string().min(1).optional()
})

export type SpawnSessionRequest = z.infer<typeof SpawnSessionRequestSchema>

export const MachineListDirectoryRequestSchema = z.object({
    path: z.string().min(1),
    includeHidden: z.boolean().optional()
})

export type MachineListDirectoryRequest = z.infer<typeof MachineListDirectoryRequestSchema>

export const MachinePathsExistsRequestSchema = z.object({
    paths: z.array(z.string().min(1)).max(1000)
})

export type MachinePathsExistsRequest = z.infer<typeof MachinePathsExistsRequestSchema>

export const AgentAvailabilityReasonSchema = z.enum(['not_found', 'invalid_configuration'])
export type AgentAvailabilityReason = z.infer<typeof AgentAvailabilityReasonSchema>

export const AgentAvailabilityEntrySchema = z.object({
    agent: AgentFlavorSchema,
    available: z.boolean(),
    reason: AgentAvailabilityReasonSchema.optional()
})
export type AgentAvailabilityEntry = z.infer<typeof AgentAvailabilityEntrySchema>

export const AgentAvailabilityResponseSchema = z.object({
    agents: z.array(AgentAvailabilityEntrySchema)
})
export type AgentAvailabilityResponse = z.infer<typeof AgentAvailabilityResponseSchema>

export const AgentQuotaStatusSchema = z.enum([
    'ok',
    'custom_provider',
    'unauthenticated',
    'unavailable',
    'error'
])
export type AgentQuotaStatus = z.infer<typeof AgentQuotaStatusSchema>

export const AgentQuotaBucketSchema = z.object({
    id: z.string(),
    label: z.string(),
    group: z.string().nullable().optional(),
    window: z.string().nullable().optional(),
    usedPercent: z.number().min(0).max(100),
    remainingPercent: z.number().min(0).max(100),
    resetsAt: z.number().nullable().optional()
})
export type AgentQuotaBucket = z.infer<typeof AgentQuotaBucketSchema>

export const AgentQuotaAccountSchema = z.object({
    agent: AgentFlavorSchema,
    available: z.boolean(),
    status: AgentQuotaStatusSchema,
    accountLabel: z.string().nullable().optional(),
    planLabel: z.string().nullable().optional(),
    creditsLabel: z.string().nullable().optional(),
    buckets: z.array(AgentQuotaBucketSchema),
    note: z.string().nullable().optional(),
    updatedAt: z.number()
})
export type AgentQuotaAccount = z.infer<typeof AgentQuotaAccountSchema>

export const AgentQuotasRequestSchema = z.object({
    refresh: z.boolean().optional()
})
export type AgentQuotasRequest = z.infer<typeof AgentQuotasRequestSchema>

export const AgentQuotasResponseSchema = z.object({
    accounts: z.array(AgentQuotaAccountSchema),
    fetchedAt: z.number()
})
export type AgentQuotasResponse = z.infer<typeof AgentQuotasResponseSchema>

export const UsageMachineQuotasEntrySchema = z.object({
    machineId: z.string(),
    machineName: z.string(),
    supported: z.boolean(),
    accounts: z.array(AgentQuotaAccountSchema),
    fetchedAt: z.number().nullable(),
    error: z.string().optional()
})
export type UsageMachineQuotasEntry = z.infer<typeof UsageMachineQuotasEntrySchema>

export const UsageQuotasResponseSchema = z.object({
    machines: z.array(UsageMachineQuotasEntrySchema),
    updatedAt: z.number()
})
export type UsageQuotasResponse = z.infer<typeof UsageQuotasResponseSchema>

export const AuthRequestSchema = z.union([
    z.object({ initData: z.string() }),
    z.object({ accessToken: z.string() }),
    // Refresh credential returned by POST /api/passkey/login/verify.
    z.object({ passkeySession: z.string() }),
    // Sign in from the Cf-Access-Jwt-Assertion header added by Cloudflare Access.
    z.object({ cloudflareAccess: z.literal(true) })
])

export type AuthRequest = z.infer<typeof AuthRequestSchema>

/**
 * WebAuthn `PublicKeyCredential` serialized with base64url fields
 * (`RegistrationResponseJSON` / `AuthenticationResponseJSON`). Only the
 * envelope is validated here; the hub verifies the payload cryptographically.
 */
export const PasskeyCredentialResponseSchema = z.object({
    id: z.string().min(1).max(1024),
    rawId: z.string().min(1).max(1024),
    type: z.literal('public-key'),
    response: z.looseObject({
        clientDataJSON: z.string().min(1)
    }),
    clientExtensionResults: z.record(z.string(), z.unknown()).default({}),
    // WebAuthn serializes an unknown attachment as null (e.g. Credential Manager).
    authenticatorAttachment: z.string().nullish()
})

/** Direct options/verify ceremonies are native-only. Browsers use the bridge. */
export const PasskeyOptionsRequestSchema = z.object({ client: z.literal('native') })
export type PasskeyOptionsRequest = z.infer<typeof PasskeyOptionsRequestSchema>

export const PasskeyBrowserStartRequestSchema = z.object({
    codeChallenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    state: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    callbackOrigin: z.string().url().max(2048),
    name: z.string().trim().max(64).optional()
}).strict()
export type PasskeyBrowserStartRequest = z.infer<typeof PasskeyBrowserStartRequestSchema>
export type PasskeyBrowserStartResponse = { url: string }
export const PasskeyBrowserExchangeRequestSchema = z.object({
    code: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    verifier: z.string().regex(/^[A-Za-z0-9_-]{43}$/)
}).strict()
export type PasskeyBrowserExchangeResponse =
    | { operation: 'register' }
    | { operation: 'login'; token: string; passkeySession: string }

export const PasskeyRegisterVerifyRequestSchema = z.object({
    response: PasskeyCredentialResponseSchema,
    name: z.string().trim().max(64).optional()
})
export type PasskeyRegisterVerifyRequest = z.infer<typeof PasskeyRegisterVerifyRequestSchema>

export const PasskeyLoginVerifyRequestSchema = z.object({
    response: PasskeyCredentialResponseSchema
})
export type PasskeyLoginVerifyRequest = z.infer<typeof PasskeyLoginVerifyRequestSchema>

export type PasskeySummary = {
    id: string
    name: string | null
    rpId: string
    createdAt: number
    lastUsedAt: number | null
    /** False once `CLI_API_TOKEN` has been rotated since registration. */
    valid: boolean
}

export type PasskeyListResponse = {
    passkeys: PasskeySummary[]
}

export type CommandResponse = {
    success: boolean
    stdout?: string
    stderr?: string
    exitCode?: number
    error?: string
}

export type GitCommandResponse = CommandResponse

export type FileReadFailureReason =
    | 'not-found'
    | 'too-large'
    | 'not-regular-file'
    | 'file-changed'
    | 'access-denied'
    | 'outside-workspace'
    | 'session-unavailable'
    | 'read-failed'

export type FileReadResponse = {
    success: boolean
    content?: string
    size?: number
    modified?: number
    error?: string
    reason?: FileReadFailureReason
}

export type GeneratedImageResponse = {
    success: boolean
    content?: string
    mimeType?: string
    fileName?: string
    error?: string
}

export type UploadFileResponse = {
    success: boolean
    path?: string
    error?: string
    code?: string
}

export type InitChunkedUploadResponse = {
    success: boolean
    uploadId?: string
    chunkSize?: number
    maxUploadBytes?: number
    error?: string
    code?: string
}

export type UploadChunkResponse = {
    success: boolean
    receivedBytes?: number
    error?: string
    code?: string
}

export type AbortChunkedUploadResponse = {
    success: boolean
    error?: string
    code?: string
}

export type DeleteUploadResponse = {
    success: boolean
    error?: string
}

export type DirectoryEntry = {
    name: string
    type: 'file' | 'directory' | 'other'
    size?: number
    modified?: number
}

export type ListDirectoryResponse = {
    success: boolean
    entries?: DirectoryEntry[]
    error?: string
}

export type RpcListDirectoryResponse = ListDirectoryResponse

export type FileMetadataEntry = {
    path: string
    type?: 'file' | 'directory' | 'other'
    size?: number
    modified?: number
}

export type StatFilesResponse = {
    success: boolean
    entries?: FileMetadataEntry[]
    error?: string
}

export type MachineDirectoryEntry = DirectoryEntry & {
    isGitRepo?: boolean
}

export type MachineListDirectoryResponse = {
    success: boolean
    entries?: MachineDirectoryEntry[]
    error?: string
}

export type PathExistsResponse = {
    exists: Record<string, boolean>
    /** Requested paths rejected by the runner's configured workspace roots. */
    outsideWorkspaceRoots?: string[]
}

export type MachinePathsExistsResponse = PathExistsResponse

/** Requests served by the long-lived runner for archived-session file access. */
export type WorkspaceReadFileRequest = {
    cwd: string
    path: string
    maxBytes?: number
}

export type WorkspaceListDirectoryRequest = {
    cwd: string
    path?: string
}

export type WorkspaceStatFilesRequest = {
    cwd: string
    paths: string[]
}

export type WorkspaceGitStatusRequest = {
    cwd: string
    timeout?: number
}

export type WorkspaceGitDiffNumstatRequest = {
    cwd: string
    staged?: boolean
    timeout?: number
}

export type WorkspaceGitDiffFileRequest = {
    cwd: string
    filePath: string
    staged?: boolean
    timeout?: number
}

export type WorkspaceRipgrepRequest = {
    cwd: string
    args: string[]
    fileSearch?: {
        query: string
        limit: number
    }
}

export type CodexModelSummary = {
    id: string
    displayName: string
    isDefault: boolean
    defaultReasoningEffort?: string | null
    defaultServiceTier?: string | null
    supportedReasoningEfforts?: string[]
    /** Service tier ids advertised for this model in the current auth/plan context (e.g. 'fast'). */
    serviceTiers?: string[]
}

export type CodexModelsResponse = {
    success: boolean
    models?: CodexModelSummary[]
    error?: string
}

export type ListCodexModelsResponse = CodexModelsResponse

export type OpencodeModelSummary = {
    modelId: string
    name?: string
}

export type OpencodeModelsResponse = {
    success: boolean
    availableModels?: OpencodeModelSummary[]
    /** CLI `agent --list-models` skus grouped under ACP wire bases for variant pickers. */
    cliModelSkus?: OpencodeModelSummary[]
    currentModelId?: string | null
    error?: string
}

export type ListOpencodeModelsResponse = OpencodeModelsResponse

/** Variant values keyed by `providerId/modelId` from the OpenCode server catalog. */
export type OpencodeModelVariantsResponse = {
    success: boolean
    variants?: Record<string, string[]>
    error?: string
}

export type GrokModelSummary = {
    modelId: string
    name?: string
    reasoningEfforts?: GrokReasoningEffortOption[]
}

export type DshModelSummary = {
    modelId: string
    name?: string
}

/**
 * DeepSeek Harness model discovery. Model ids are opaque ACP config-option
 * values — for dsh 0.2.x they are JSON-encoded `["provider","model"]` tuples —
 * and must be sent back verbatim when switching.
 */
export type DshModelsResponse = {
    success: boolean
    availableModels?: DshModelSummary[]
    currentModelId?: string | null
    error?: string
}
export type ListDshModelsResponse = DshModelsResponse

export type GrokReasoningEffortOption = {
    value: string
    name?: string
    isDefault?: boolean
}

export type GrokModelsResponse = {
    success: boolean
    availableModels?: GrokModelSummary[]
    currentModelId?: string | null
    autoPermissionModeSupported?: boolean
    error?: string
}
export type ListGrokModelsResponse = GrokModelsResponse

export type CopilotModelSummary = {
    modelId: string
    name?: string
}

export type CopilotModelsResponse = {
    success: boolean
    availableModels?: CopilotModelSummary[]
    currentModelId?: string | null
    error?: string
}

export type ListCopilotModelsResponse = CopilotModelsResponse

export type KimiModelSummary = {
    /** Kimi model alias as used by `--model` / `session/set_model`. */
    modelId: string
    name?: string
    provider?: string
}

export type KimiModelsResponse = {
    success: boolean
    availableModels?: KimiModelSummary[]
    currentModelId?: string | null
    error?: string
}

export type ListKimiModelsResponse = KimiModelsResponse

export type GrokReasoningEffortResponse = {
    success: boolean
    options?: GrokReasoningEffortOption[]
    currentValue?: string | null
    error?: string
}

/** Copilot's ACP `thought_level` option for the active model. */
export type CopilotReasoningEffortResponse = GrokReasoningEffortResponse

/** Kimi's ACP `thought_level` (`thinking`) option for the active model. */
export type KimiReasoningEffortResponse = GrokReasoningEffortResponse

export type OpencodeReasoningEffortOption = {
    value: string
    name?: string
}

export type OpencodeReasoningEffortResponse = {
    success: boolean
    options?: OpencodeReasoningEffortOption[]
    currentValue?: string | null
    /** Backend-side model the options belong to — lets clients detect a pending model switch. */
    currentModelId?: string | null
    /** Concrete backend model requested by the session, including a resolved Default selection. */
    targetModelId?: string | null
    error?: string
}

export type AgyModelSummary = {
    modelId: string
    name?: string
}

export type AgyModelsResponse = {
    success: boolean
    availableModels?: AgyModelSummary[]
    currentModelId?: string | null
    error?: string
}

export type ListAgyModelsResponse = AgyModelsResponse

export type CursorModelSummary = OpencodeModelSummary

export type CursorModelsResponse = OpencodeModelsResponse & {
    /**
     * True when ACP advertised Cursor's parameterized model picker: bare model bases
     * plus separate `fast` / `thought_level` config options. The ACP apply path
     * expresses variant CLI skus through those options, so variant rows stay valid
     * even when the catalog itself carries no bracket wire ids.
     */
    parameterized?: boolean
}

export type ListCursorModelsResponse = CursorModelsResponse

/** Maps thinking levels to provider-specific values. null = unsupported. */
export type PiThinkingLevelMap = Partial<Record<string, string | null>>

export type PiModelSummary = {
    provider: string
    modelId: string
    name?: string
    contextWindow?: number
    /** Whether the model supports reasoning/thinking */
    reasoning?: boolean
    /** Maps Pi thinking levels to provider values; null = unsupported level */
    thinkingLevelMap?: PiThinkingLevelMap
}

export type PiModelsResponse = {
    success: boolean
    availableModels?: PiModelSummary[]
    currentModelId?: string | null
    error?: string
}

export type ListPiModelsResponse = PiModelsResponse

/** One row of the `claude` CLI's own model picker, as reported by its `initialize` control response. */
export type ClaudeModelSummary = {
    /** What `claude --model` accepts: an alias that follows the family (`opus`) or a full model id. */
    value: string
    displayName?: string
    /** Effort levels the model accepts: `[]` = no effort control, undefined = unknown. */
    effortLevels?: string[]
}

export type ClaudeModelsResponse = {
    success: boolean
    availableModels?: ClaudeModelSummary[]
    error?: string
}

export type PiCommandSummary = {
    name: string
    description?: string
    source: 'extension' | 'prompt' | 'skill'
}

export type PiCommandsResponse = {
    success: boolean
    commands?: PiCommandSummary[]
    error?: string
}

export type SlashCommand = {
    name: string
    description?: string
    source: 'builtin' | 'user' | 'plugin' | 'project'
    content?: string
    pluginName?: string
}

export type SlashCommandsResponse = {
    success: boolean
    commands?: SlashCommand[]
    error?: string
}

export type SqliteStorageUsageResponse = {
    path: string
    databaseBytes: number
    walBytes: number
    shmBytes: number
    totalBytes: number
}

export type StorageUsageSession = {
    id: string
    title: string
    agent: string
    active: boolean
    lastUsedAt: number
    /** Stored message bytes. Indexes and search data are not included. */
    bytes: number
    /** A clean-up may delete it: archived, not pinned, no running job. */
    deletable: boolean
}

export type StorageCleanupStatus = {
    running: boolean
    /** Confirmed sessions, including any that the hub kept because they were used or pinned since. */
    total: number
    deleted: number
    failed: Array<{ id: string; title: string; error: string }>
}

export type StorageUsageResponse = {
    path: string
    totalBytes: number
    freeBytes: number | null
    /** Message sizes are measured in the background. */
    scan: 'running' | 'done' | 'failed'
    /** Null until the first measurement since the hub started has finished. */
    sessions: StorageUsageSession[] | null
    cleanup: StorageCleanupStatus | null
}

export type StorageCleanupRequest = {
    /** The sessions the user confirmed. */
    sessionIds: string[]
    /** Sessions used within this many days, by the hub's clock, are kept. */
    olderThanDays: number
}

export type UsageSummaryBucket = {
    key: string
    inputTokens: number
    outputTokens: number
    cacheReadTokens: number
    cacheCreationTokens: number
    totalTokens: number
    uncachedTokens: number
    requests: number
}

export type UsageSummaryResponse = {
    range: {
        from: number | null
        to: number | null
    }
    totals: {
        inputTokens: number
        outputTokens: number
        cacheReadTokens: number
        cacheCreationTokens: number
        totalTokens: number
        uncachedTokens: number
        requests: number
        sessions: number
    }
    daily: Array<UsageSummaryBucket & { key: string }>
    byAgent: UsageSummaryBucket[]
    byModel: UsageSummaryBucket[]
    updatedAt: number
}

/** A stretch an agent was working: from `thinking` turning on to it turning
 *  off. `end` is null while the turn is still going. */
export type AgentActivityTurn = {
    start: number
    end: number | null
    endReason: 'idle' | 'session_end' | 'expired' | 'hub_restart' | null
    startedBy: 'hub_prompt' | 'agent' | 'patch'
}

/** The agent waiting on the user inside a turn: a permission prompt or a
 *  question. `end` is null while it is still waiting. */
export type AgentActivityWait = {
    start: number
    end: number | null
    kind: 'permission' | 'input'
    tool: string
}

export type AgentActivitySession = {
    id: string
    flavor: string | null
    /** The agent's own session id (Claude session, Codex thread, ...). */
    agentSessionId: string | null
    machineId: string | null
    host: string | null
    machineName: string | null
    path: string | null
    title: string | null
    turns: AgentActivityTurn[]
    waits: AgentActivityWait[]
}

/** GET /api/activity: when agents in the caller's namespace were working. */
export type AgentActivityResponse = {
    since: number
    until: number
    generatedAt: number
    sessions: AgentActivitySession[]
}
