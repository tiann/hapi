import { LOCAL_TRANSCRIPT_PAGE_BYTES, type LocalTranscript, type LocalTranscriptSummary } from '@hapi/protocol/localTranscript'
import { MACHINE_CAPABILITIES } from '@hapi/protocol/runnerCapabilities'
import type { Machine, SyncEngine } from '../../../sync/syncEngine'
import { machineSupportsLocalSessionImport, type HubLocalSessionSource } from './sources'

export type FetchLocalSessionsResult =
    | { success: true; sessions: Array<LocalTranscriptSummary | LocalTranscript>; machineId: string }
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
    if (options.sessionIds && machineSupportsPagedImport(source, machine)) {
        return await fetchTranscriptsPaged({ ...options, sessionIds: options.sessionIds })
    }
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

function machineSupportsPagedImport(source: HubLocalSessionSource, machine: Machine): boolean {
    return machineSupportsLocalSessionImport(source, machine)
        && machine.metadata?.capabilities?.includes(MACHINE_CAPABILITIES.LocalSessionImportPaged) === true
}

/**
 * One session at a time, one byte-bounded page per RPC, so no single socket
 * frame grows with transcript size. Pages are stitched back into the same
 * full transcript the unpaged path returns.
 */
async function fetchTranscriptsPaged(options: {
    source: HubLocalSessionSource
    engine: SyncEngine
    machine: Machine
    cwd?: string | null
    sessionIds: string[]
}): Promise<FetchLocalSessionsResult> {
    const sessions: LocalTranscript[] = []
    for (const id of options.sessionIds) {
        const result = await fetchOneTranscriptPaged({ ...options, id })
        if (!result.success) return { ...result, machineId: options.machine.id }
        if (result.transcript) sessions.push(result.transcript)
    }
    return { success: true, sessions, machineId: options.machine.id }
}

async function fetchOneTranscriptPaged(options: {
    source: HubLocalSessionSource
    engine: SyncEngine
    machine: Machine
    cwd?: string | null
    id: string
}): Promise<{ success: true; transcript: LocalTranscript | null } | { success: false; error: string }> {
    let first: LocalTranscript | null = null
    const messages: LocalTranscript['messages'] = []
    let offset: number | null = 0
    while (offset !== null) {
        const result = await options.engine.listLocalSessionsForMachine(options.machine.id, {
            flavor: options.source.flavor,
            cwd: options.cwd ?? null,
            sessionIds: [options.id],
            page: { offset, maxBytes: LOCAL_TRANSCRIPT_PAGE_BYTES }
        })
        if (!result.success) return result
        const page = result.sessions.find((s): s is LocalTranscript => 'messages' in s && s.id === options.id)
        if (!page) return { success: true, transcript: first }
        first ??= page
        messages.push(...page.messages)
        const next = page.page?.nextOffset ?? null
        if (next !== null && next <= offset) return { success: false, error: `Transcript paging stalled for ${options.id}` }
        offset = next
    }
    if (!first) return { success: true, transcript: null }
    const { page: _page, ...rest } = first
    return { success: true, transcript: { ...rest, messages } }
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