import {
    DEFAULT_LOCAL_TRANSCRIPT_MAX_RESPONSE_BYTES,
    type ListLocalSessionsRpcResponse,
    type LocalTranscript,
    type LocalTranscriptSummary
} from '@hapi/protocol/localTranscript'
import type { Machine, SyncEngine } from '../../../sync/syncEngine'
import { machineSupportsLocalSessionImport, type HubLocalSessionSource } from './sources'

const MAX_LOCAL_TRANSCRIPT_PAGES = 1000

export type FetchLocalSessionsResult =
    | { success: true; sessions: Array<LocalTranscriptSummary | LocalTranscript>; machineId: string }
    | { success: false; error: string; machineId?: string }

export type FetchPagedLocalTranscriptResult =
    | { success: true; transcript: LocalTranscript | null; machineId: string }
    | { success: false; error: string; machineId?: string }

/**
 * Fetch local-session lists for one source through the machine.
 *
 * - Runners advertising `local-session-import` answer the single
 *   ListLocalSessions RPC with normalized transcripts.
 * - Older runners fall back to the source's legacy per-flavor RPC; raw rows
 *   are converted with the descriptor's toTranscript so both paths converge
 *   on the same normalized shape.
 */
export async function fetchLocalSessions(options: {
    source: HubLocalSessionSource
    engine: SyncEngine
    machine: Machine
    cwd?: string | null
    /** Null -> summaries; otherwise transcripts for exactly these ids. */
    sessionIds?: string[] | null
}): Promise<FetchLocalSessionsResult> {
    const { source, engine, machine } = options
    if (machineSupportsLocalSessionImport(source, machine)) {
        const result = await engine.listLocalSessionsForMachine(machine.id, {
            flavor: source.flavor,
            cwd: options.cwd ?? null,
            sessionIds: options.sessionIds ?? null
        })
        if (!result.success) {
            return { success: false, error: result.error, machineId: machine.id }
        }
        return { success: true, sessions: [...result.sessions], machineId: machine.id }
    }

    const legacy = source.legacy
    if (!legacy) {
        return {
            success: false,
            error: `${source.displayName} runner does not support local history import`,
            machineId: machine.id
        }
    }
    const result = await legacy.fetch({
        engine,
        machineId: machine.id,
        cwd: options.cwd ?? null,
        sessionIds: options.sessionIds ?? null
    })
    if (!result.success) {
        return { success: false, error: result.error, machineId: machine.id }
    }
    return {
        success: true,
        sessions: result.sessions.map((raw) => legacy.toTranscript(raw)),
        machineId: machine.id
    }
}

/** Summaries for import list routes. */
export async function fetchLocalTranscriptSummaries(options: {
    source: HubLocalSessionSource
    engine: SyncEngine
    machine: Machine
    cwd?: string | null
}): Promise<FetchLocalSessionsResult> {
    const result = await fetchLocalSessions({ ...options, sessionIds: null })
    if (!result.success) return result
    return {
        ...result,
        sessions: result.sessions.filter((session): session is LocalTranscriptSummary => !('messages' in session))
    }
}

/** Fetch one full transcript cleanly across byte-bounded RPC pages when supported. */
export async function fetchPagedLocalTranscript(options: {
    source: HubLocalSessionSource
    engine: SyncEngine
    machine: Machine
    cwd?: string | null
    sessionId: string
    maxResponseBytes?: number
}): Promise<FetchPagedLocalTranscriptResult> {
    const { source, engine, machine } = options
    if (!machineSupportsLocalSessionImport(source, machine)) {
        const single = await fetchLocalSessions({
            source,
            engine,
            machine,
            cwd: options.cwd ?? null,
            sessionIds: [options.sessionId]
        })
        if (!single.success) {
            return { success: false, error: single.error, machineId: machine.id }
        }
        const found = single.sessions.find(
            (session): session is LocalTranscript => 'messages' in session && session.id === options.sessionId
        ) ?? null
        return { success: true, transcript: found, machineId: machine.id }
    }

    let messageOffset = 0
    let baseTranscript: LocalTranscript | null = null
    const accumulatedMessages: LocalTranscript['messages'] = []
    const seenMessageIds = new Set<string>()
    const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_LOCAL_TRANSCRIPT_MAX_RESPONSE_BYTES

    for (let pageIndex = 0; pageIndex < MAX_LOCAL_TRANSCRIPT_PAGES; pageIndex += 1) {
        let result: ListLocalSessionsRpcResponse
        try {
            result = await engine.listLocalSessionsForMachine(machine.id, {
                flavor: source.flavor,
                cwd: options.cwd ?? null,
                sessionIds: [options.sessionId],
                ...(messageOffset > 0 ? { messageOffset } : {}),
                maxResponseBytes
            })
        } catch (error) {
            return {
                success: false,
                error: error instanceof Error ? error.message : `Failed to fetch ${source.displayName} transcript`,
                machineId: machine.id
            }
        }
        if (!result.success) {
            return { success: false, error: result.error, machineId: machine.id }
        }
        const page = result.sessions.find(
            (session): session is LocalTranscript => 'messages' in session && session.id === options.sessionId
        )
        if (!page) {
            if (baseTranscript) {
                return {
                    success: false,
                    error: `${source.displayName} transcript disappeared while paging`,
                    machineId: machine.id
                }
            }
            return { success: true, transcript: null, machineId: machine.id }
        }
        if (pageIndex > 0 && typeof page.extra?.importError === 'string' && page.extra.importError.trim()) {
            return {
                success: false,
                error: page.extra.importError.trim(),
                machineId: machine.id
            }
        }
        if (!baseTranscript) {
            baseTranscript = page
        } else if (baseTranscript.transcriptRevision !== page.transcriptRevision) {
            return {
                success: false,
                error: `${source.displayName} transcript changed while paging messages`,
                machineId: machine.id
            }
        }
        if (
            baseTranscript.totalMessages !== undefined
            && page.totalMessages !== undefined
            && page.totalMessages < baseTranscript.totalMessages
        ) {
            return {
                success: false,
                error: `${source.displayName} transcript changed while paging messages`,
                machineId: machine.id
            }
        }
        if (page.nextMessageOffset !== undefined && page.messages.length === 0) {
            return {
                success: false,
                error: `Invalid pagination page while fetching ${source.displayName} transcript`,
                machineId: machine.id
            }
        }
        for (const msg of page.messages) {
            if (seenMessageIds.has(msg.id)) {
                return {
                    success: false,
                    error: `${source.displayName} transcript changed while paging messages`,
                    machineId: machine.id
                }
            }
            seenMessageIds.add(msg.id)
            accumulatedMessages.push(msg)
        }
        if (page.nextMessageOffset === undefined) {
            if (
                baseTranscript.totalMessages !== undefined
                && accumulatedMessages.length < baseTranscript.totalMessages
            ) {
                return {
                    success: false,
                    error: `${source.displayName} transcript changed while paging messages`,
                    machineId: machine.id
                }
            }
            const { nextMessageOffset: _next, totalMessages: _total, transcriptRevision: _rev, ...rest } = baseTranscript
            return {
                success: true,
                transcript: {
                    ...rest,
                    messages: accumulatedMessages
                },
                machineId: machine.id
            }
        }
        if (page.nextMessageOffset <= messageOffset) {
            return {
                success: false,
                error: `Non-advancing pagination offset while fetching ${source.displayName} transcript`,
                machineId: machine.id
            }
        }
        messageOffset = page.nextMessageOffset
    }

    return {
        success: false,
        error: `${source.displayName} transcript exceeded maximum page count (${MAX_LOCAL_TRANSCRIPT_PAGES})`,
        machineId: machine.id
    }
}

/** Full transcripts for the ids an import is about to persist. */
export async function fetchLocalTranscriptsByIds(options: {
    source: HubLocalSessionSource
    engine: SyncEngine
    machine: Machine
    cwd?: string | null
    sessionIds: string[]
}): Promise<FetchLocalSessionsResult> {
    const result = await fetchLocalSessions({ ...options, sessionIds: options.sessionIds })
    if (!result.success) return result
    return {
        ...result,
        sessions: result.sessions.filter((session): session is LocalTranscript => 'messages' in session)
    }
}
