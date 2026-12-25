import {
    AgentStateSchema,
    AttachmentMetadataSchema,
    MachineMetadataSchema,
    MetadataSchema,
    RunnerStateSchema
} from '@hapi/protocol/schemas'
import {
    ClearOpencodeSessionResponseSchema,
    ClearOpencodeSessionCallbackRequestSchema,
    CliMessagesResponseSchema,
    CreateMachineResponseSchema,
    CreateSessionResponseSchema,
    GetSessionResponseSchema,
    LocalHandoffResponseSchema,
    LocalResumeTargetResponseSchema,
    LocalResumeTargetByAgentResponseSchema,
    LocalResumePrepareResponseSchema,
    ResumableSessionsResponseSchema,
    type ClearOpencodeSessionResponse,
    type ClearOpencodeSessionCallbackRequest,
    type CliMessagesResponse,
    type CreateMachineResponse,
    type CreateSessionResponse,
    type GetSessionResponse
} from '@hapi/protocol'
import type { CodexCollaborationMode, Machine, MachineMetadata, PermissionMode, RunnerState } from '@hapi/protocol/types'
import { z } from 'zod'
import { UsageSchema } from '@/claude/types'

export type Usage = z.infer<typeof UsageSchema>

export type {
    AgentState,
    AttachmentMetadata,
    CodexCollaborationMode,
    Machine,
    MachineMetadata,
    Metadata,
    RunnerState,
    Session
} from '@hapi/protocol/types'
export type SessionPermissionMode = PermissionMode
export type SessionCollaborationMode = CodexCollaborationMode
export type SessionModel = string | null
export type SessionModelReasoningEffort = string | null
export type SessionEffort = string | null

export { AgentStateSchema, AttachmentMetadataSchema, MachineMetadataSchema, MetadataSchema, RunnerStateSchema }

export {
    ClearOpencodeSessionCallbackRequestSchema,
    ClearOpencodeSessionResponseSchema,
    CliMessagesResponseSchema,
    CreateMachineResponseSchema,
    CreateSessionResponseSchema,
    GetSessionResponseSchema,
    LocalHandoffResponseSchema,
    LocalResumeTargetResponseSchema,
    LocalResumeTargetByAgentResponseSchema,
    LocalResumePrepareResponseSchema,
    ResumableSessionsResponseSchema
}

export type {
    ClearOpencodeSessionCallbackRequest,
    ClearOpencodeSessionResponse,
    CliMessagesResponse,
    CreateMachineResponse,
    CreateSessionResponse,
    GetSessionResponse
}

export const MessageMetaSchema = z.object({
    sentFrom: z.string().optional(),
    // Shared Codex queue mirrors are replayable input, not transcript echoes.
    isNativeQueuedMessage: z.boolean().optional(),
    // Claude jsonl echoes the remote (web/telegram) prompt as a second user row.
    // Hub notify ingest skips these so they do not consume a work_ad cause slot.
    isTranscriptEcho: z.boolean().optional(),
    // Marks a v2-storage backfilled tool-call/result row: the CLI sends
    // these as `backfill-tool-call` pairs (the hub fences the pair while an
    // OpenCode rewind is pending), and the marker stays on the stored rows
    // as their provenance. Declared like the other keys — Zod would strip
    // undeclared ones.
    isBackfilledToolCall: z.boolean().optional(),
    // Native Claude transcript chain ids for projected external user rows.
    // Zod object schemas strip unknown keys, so these must be declared or
    // sendClaudeSessionMessage cannot preserve them for cold resume (#2853).
    uuid: z.string().optional(),
    parentUuid: z.string().nullable().optional(),
    // Queue remains the default for existing clients. Pi-aware callers may
    // explicitly request native steering while a turn is streaming.
    deliveryMode: z.enum(['queue', 'steer']).optional(),
    fallbackModel: z.string().nullable().optional(),
    customSystemPrompt: z.string().nullable().optional(),
    appendSystemPrompt: z.string().nullable().optional(),
    allowedTools: z.array(z.string()).nullable().optional(),
    disallowedTools: z.array(z.string()).nullable().optional()
})

export type MessageMeta = z.infer<typeof MessageMetaSchema>

export const UserMessageSchema = z.object({
    role: z.literal('user'),
    content: z.object({
        type: z.literal('text'),
        text: z.string(),
        attachments: z.array(AttachmentMetadataSchema).optional()
    }),
    localKey: z.string().optional(),
    meta: MessageMetaSchema.optional()
})

export type UserMessage = z.infer<typeof UserMessageSchema>

export const AgentMessageSchema = z.object({
    role: z.literal('agent'),
    content: z.object({
        type: z.literal('output'),
        data: z.unknown()
    }),
    meta: MessageMetaSchema.optional()
})

export type AgentMessage = z.infer<typeof AgentMessageSchema>

export const MessageContentSchema = z.union([UserMessageSchema, AgentMessageSchema])

export type MessageContent = z.infer<typeof MessageContentSchema>
