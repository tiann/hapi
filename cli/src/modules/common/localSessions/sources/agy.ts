import { createHash } from 'node:crypto'
import {
    agyToTranscript,
    agyToTranscriptSummary,
    DEFAULT_LOCAL_TRANSCRIPT_MAX_RESPONSE_BYTES,
    HARD_LOCAL_TRANSCRIPT_MAX_RESPONSE_BYTES,
    truncateOversizedMessageContent,
    type LocalTranscript,
    type LocalTranscriptSummary
} from '@hapi/protocol/localTranscript'
import type { AgyLocalSessionSummary, AgyLocalSessionWithMessages } from '@hapi/protocol/apiTypes'
import { needsStreamJson } from '@/agy/legacyStreamJson/agyVersion'
import { listLocalAgySessionSummaries, listLocalAgySessionsWithMessagesByIds } from '../../agySessions'
import type { CliLocalSessionSource, LocalSessionSourceListItem } from '../types'

/** Reserve for Socket.IO / Engine.IO acknowledgment framing (`43<ackId>[...]`). */
const RPC_ACK_FRAMING_RESERVE_BYTES = 1024
const ACP_SUPPORT_CACHE_TTL_MS = 60_000

let cachedAcpSupport: { supported: boolean; checkedAt: number } | null = null

export function resetAgyAcpSupportCache(): void {
    cachedAcpSupport = null
}

async function resolveAgyAcpResumeSupported(
    probe?: () => Promise<boolean>
): Promise<boolean> {
    if (probe) return await probe()
    const now = Date.now()
    if (cachedAcpSupport && now - cachedAcpSupport.checkedAt < ACP_SUPPORT_CACHE_TTL_MS) {
        return cachedAcpSupport.supported
    }
    const result = await needsStreamJson()
    const supported = !result.streamJson
    cachedAcpSupport = { supported, checkedAt: now }
    return supported
}

/**
 * Exact wire size of `payload` after `RpcHandlerManager` JSON-serializes the
 * response object to a string and Socket.IO JSON-encodes that string inside the
 * acknowledgment array frame, plus framing reserve.
 */
export function measureEncodedRpcAckBytes(payload: unknown): number {
    const innerJson = JSON.stringify(payload)
    return Buffer.byteLength(JSON.stringify(innerJson), 'utf8') + RPC_ACK_FRAMING_RESERVE_BYTES
}

function measureEscapedMessageDeltaBytes(message: LocalTranscript['messages'][number]): number {
    const innerJson = JSON.stringify(message)
    // Subtract the outer quotes added by JSON.stringify(string): inside the
    // outer string literal, characters concatenate additively.
    return Buffer.byteLength(JSON.stringify(innerJson), 'utf8') - 2
}

function toItem(session: AgyLocalSessionSummary | AgyLocalSessionWithMessages): LocalSessionSourceListItem {
    return 'messages' in session
        ? agyToTranscript(session as AgyLocalSessionWithMessages)
        : agyToTranscriptSummary(session as AgyLocalSessionSummary)
}

function computeAgyTranscriptRevision(transcript: LocalTranscript): string {
    return createHash('sha256')
        .update(JSON.stringify({
            id: transcript.id,
            extra: transcript.extra ?? null,
            messages: transcript.messages
        }))
        .digest('hex')
}

export function sliceAgyTranscriptPage(
    transcript: LocalTranscript,
    messageOffset: number,
    maxResponseBytes: number
): LocalTranscript {
    const effectiveLimit = Math.max(1, Math.min(maxResponseBytes, HARD_LOCAL_TRANSCRIPT_MAX_RESPONSE_BYTES))
    const totalMessages = transcript.messages.length
    const start = Math.min(Math.max(0, Math.trunc(messageOffset)), totalMessages)
    const transcriptRevision = computeAgyTranscriptRevision(transcript)
    const {
        nextMessageOffset: _ignoredNext,
        totalMessages: _ignoredTotal,
        transcriptRevision: _ignoredRevision,
        ...baseTranscript
    } = transcript
    if (start === 0 && totalMessages === 0) {
        return {
            ...baseTranscript,
            messages: [],
            transcriptRevision
        }
    }

    const shellTranscript: LocalTranscript = {
        ...baseTranscript,
        messages: [],
        nextMessageOffset: totalMessages,
        totalMessages,
        transcriptRevision
    }
    let usedBytes = measureEncodedRpcAckBytes({ success: true, sessions: [shellTranscript] })
    const pageMessages: LocalTranscript['messages'] = []
    let cursor = start

    while (cursor < totalMessages) {
        const rawMessage = transcript.messages[cursor]!
        let candidateMessage = rawMessage
        let escapedEntryBytes = measureEscapedMessageDeltaBytes(candidateMessage)
        // Comma between array elements in inner JSON -> 1 unescaped byte in outer JSON string.
        const commaBytes = pageMessages.length > 0 ? 1 : 0

        if (pageMessages.length > 0 && usedBytes + commaBytes + escapedEntryBytes > effectiveLimit) {
            break
        }

        if (pageMessages.length === 0 && usedBytes + escapedEntryBytes > effectiveLimit) {
            const truncatedContent = truncateOversizedMessageContent(rawMessage.content)
            candidateMessage = truncatedContent === rawMessage.content
                ? rawMessage
                : { ...rawMessage, content: truncatedContent as typeof rawMessage.content }
            escapedEntryBytes = measureEscapedMessageDeltaBytes(candidateMessage)
            if (usedBytes + escapedEntryBytes > HARD_LOCAL_TRANSCRIPT_MAX_RESPONSE_BYTES || usedBytes + escapedEntryBytes > effectiveLimit) {
                return {
                    ...baseTranscript,
                    extra: {
                        ...(baseTranscript.extra ?? {}),
                        importError: 'Antigravity transcript message exceeds maximum RPC payload limit'
                    },
                    messages: [],
                    transcriptRevision
                }
            }
        }

        pageMessages.push(candidateMessage)
        usedBytes += commaBytes + escapedEntryBytes
        cursor += 1
    }

    if (cursor < totalMessages) {
        return {
            ...baseTranscript,
            messages: pageMessages,
            nextMessageOffset: cursor,
            totalMessages,
            transcriptRevision
        }
    }
    if (start > 0) {
        return {
            ...baseTranscript,
            messages: pageMessages,
            totalMessages,
            transcriptRevision
        }
    }
    return {
        ...baseTranscript,
        messages: pageMessages,
        transcriptRevision
    }
}

export function createAgyLocalSessionSource(deps?: {
    probeAcpSupported?: () => Promise<boolean>
    listSummaries?: typeof listLocalAgySessionSummaries
    listWithMessagesByIds?: typeof listLocalAgySessionsWithMessagesByIds
}): CliLocalSessionSource {
    const readSummaries = deps?.listSummaries ?? listLocalAgySessionSummaries
    const readWithMessagesByIds = deps?.listWithMessagesByIds ?? listLocalAgySessionsWithMessagesByIds
    return {
        flavor: 'agy',
        list: async ({ sessionIds, messageOffset, maxResponseBytes, isSessionWithinWorkspaceRoots }) => {
            if (!sessionIds) {
                const [sessions, acpResumeSupported] = await Promise.all([
                    readSummaries(
                        isSessionWithinWorkspaceRoots
                            ? { isWithinWorkspaceRoots: isSessionWithinWorkspaceRoots }
                            : undefined
                    ),
                    resolveAgyAcpResumeSupported(deps?.probeAcpSupported)
                ])
                return sessions.map((session) => toItem({
                    ...session,
                    acpResumeSupported
                })) as LocalTranscriptSummary[]
            }
            const effectiveMaxBytes = Math.max(
                1,
                Math.min(maxResponseBytes ?? DEFAULT_LOCAL_TRANSCRIPT_MAX_RESPONSE_BYTES, HARD_LOCAL_TRANSCRIPT_MAX_RESPONSE_BYTES)
            )
            if (sessionIds.length === 1) {
                const sessions = await readWithMessagesByIds(new Set(sessionIds))
                if (sessions.length === 0) return []
                const fullTranscript = toItem(sessions[0]!) as LocalTranscript
                return [sliceAgyTranscriptPage(fullTranscript, messageOffset ?? 0, effectiveMaxBytes)]
            }
            if (messageOffset !== undefined && messageOffset > 0) {
                throw new Error('messageOffset requires a single sessionId')
            }
            const sessions = await readWithMessagesByIds(new Set(sessionIds))
            const transcripts = sessions.map((session) => toItem(session)) as LocalTranscript[]
            if (measureEncodedRpcAckBytes({ success: true, sessions: transcripts }) > effectiveMaxBytes) {
                throw new Error('Requested Antigravity transcripts exceed response byte limit; fetch each session individually in pages')
            }
            return transcripts
        }
    }
}

export const agyLocalSessionSource: CliLocalSessionSource = createAgyLocalSessionSource()
