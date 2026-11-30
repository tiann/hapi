import { Hono } from 'hono'
import type { PermissionMode } from '@hapi/protocol/types'
import { isPermissionModeAllowedForFlavor } from '@hapi/protocol/modes'
import { MAX_LOCAL_SESSION_IMPORTS, type LocalTranscript } from '@hapi/protocol/localTranscript'
import type { CodexCollaborationMode } from '@hapi/protocol/types'
import type { SyncEngine } from '../../../sync/syncEngine'
import type { Store, StoredSession } from '../../../store'
import type { WebAppEnv } from '../../middleware/auth'
import {
    fetchLocalTranscriptSummaries,
    fetchLocalTranscriptsByIds,
    fetchPagedLocalTranscript
} from './fetchLocalTranscripts'
import { pickImportMachine } from './machinePick'
import {
    importLocalTranscript,
    type LocalImportLaunchConfig,
    type LocalImportOutcome
} from './importLocalTranscript'
import type { HubLocalSessionSource } from './sources'

/**
 * Generic local-session import routes. One list + one import
 * route pair per registered source; response items stay in the legacy shape
 * (flavor `extra` fields flattened, legacy result id key preserved).
 */

const IMPORT_STATES = ['importing', 'complete', 'failed', 'diverged'] as const

function asRecord(value: unknown): Record<string, unknown> | null {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown>
        : null
}

function importedSessionsByNativeId(options: {
    store: Store
    namespace: string
    source: HubLocalSessionSource
    machineId: string
}): Map<string, StoredSession> {
    const { store, namespace, source, machineId } = options
    const primaryKey = source.nativeIdKeys[0]
    const imported = new Map<string, StoredSession>()
    for (const session of store.sessions.getSessionsByNamespace(namespace)) {
        const metadata = asRecord(session.metadata)
        if (metadata?.flavor !== source.flavor || metadata.machineId !== machineId) continue
        const nativeId = metadata[primaryKey]
        if (typeof nativeId !== 'string' || imported.has(nativeId)) continue
        imported.set(nativeId, session)
    }
    return imported
}

function toListItem(options: {
    store: Store
    source: HubLocalSessionSource
    summary: Record<string, unknown>
    imported: StoredSession | null
}): Record<string, unknown> {
    const { store, source, summary, imported } = options
    const item: Record<string, unknown> = { ...summary }
    delete item.flavor
    delete item.launch
    const extra = asRecord(summary.extra)
    if (extra) {
        delete item.extra
        Object.assign(item, extra)
    }
    if (source.match.strategy === 'anchored' && imported) {
        item.hapiSessionId = imported.id
        const metadata = asRecord(imported.metadata)
        if (source.requireWorkingDirectory) {
            const savedPath = typeof metadata?.path === 'string' && metadata.path.trim()
                ? metadata.path.trim()
                : null
            if (savedPath) item.savedCwd = savedPath
        }
        const wasImported = source.importTimestampKey
            ? metadata?.[source.importTimestampKey] != null
            : false
        if (wasImported && !source.match.cursorKey && typeof summary.id === 'string') {
            const importPrefix = source.localIdPrefix ?? `${source.flavor}:${summary.id}:`
            if (store.messages.hasMessageOutsideLocalIdPrefix(imported.id, importPrefix)) {
                item.continuedInHapi = true
            }
        }
    }
    if (source.importStateKey && imported) {
        const state = asRecord(asRecord(imported.metadata)?.[source.importStateKey])?.state
        if (typeof state === 'string' && (IMPORT_STATES as readonly string[]).includes(state)) {
            item.importState = state
        }
    }
    return item
}

function extractLaunchConfig(body: Record<string, unknown>): {
    launch: LocalImportLaunchConfig
    validationError?: string
} {
    const launch: LocalImportLaunchConfig = {}
    const has = (key: string): boolean => Object.prototype.hasOwnProperty.call(body, key)
    // Property presence matters: applySessionConfig only resets a persisted
    // value when the key is present, so explicit nulls / 'default' must be
    // preserved to clear stale selections on re-import.
    if (has('model')) launch.model = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : null
    if (has('modelReasoningEffort')) {
        launch.modelReasoningEffort = typeof body.modelReasoningEffort === 'string' && body.modelReasoningEffort.trim()
            ? body.modelReasoningEffort.trim()
            : null
    }
    if (has('effort')) launch.effort = typeof body.effort === 'string' && body.effort.trim() ? body.effort.trim() : null
    if (has('permissionMode')) {
        launch.permissionMode = typeof body.permissionMode === 'string' && body.permissionMode.trim()
            ? body.permissionMode.trim() as PermissionMode
            : null
    }
    if (has('serviceTier')) {
        launch.serviceTier = body.serviceTier === null || body.serviceTier === undefined
            ? null
            : typeof body.serviceTier === 'string' ? body.serviceTier : undefined
        if (launch.serviceTier !== null && launch.serviceTier !== 'fast' && launch.serviceTier !== 'standard') {
            return { launch, validationError: 'Invalid serviceTier' }
        }
    }
    if (has('collaborationMode')) {
        launch.collaborationMode = typeof body.collaborationMode === 'string'
            ? body.collaborationMode as CodexCollaborationMode
            : null
    }
    return { launch }
}

export function createLocalSessionRoutes(options: {
    store: Store
    getSyncEngine: () => SyncEngine | null
    sources: readonly HubLocalSessionSource[]
}): Hono<WebAppEnv> {
    const app = new Hono<WebAppEnv>()

    for (const source of options.sources) {
        const listPath = `/${source.routeBase}/sessions`
        const importPath = `/${source.routeBase}/import-sessions`

        app.use(`/${source.routeBase}/*`, async (c, next) => {
            if (c.get('namespace') !== 'default') {
                return c.json({
                    success: false,
                    error: `${source.displayName} session import is not available outside the default namespace`,
                    sessions: []
                }, 403)
            }
            return next()
        })

        app.get(listPath, async (c) => {
            const namespace = c.get('namespace')
            const engine = options.getSyncEngine()
            const cwd = c.req.query('cwd')?.trim() || null
            const machine = pickImportMachine({
                engine,
                namespace,
                requestedMachineId: c.req.query('machineId')?.trim() || null,
                cwd
            })
            if (!engine || !machine) {
                return c.json({
                    success: false,
                    error: `No online machine available for ${source.displayName} history import`,
                    sessions: []
                }, 503)
            }
            const result = await fetchLocalTranscriptSummaries({ source, engine, machine, cwd })
            if (!result.success) {
                return c.json({ success: false, error: result.error, sessions: [], machineId: machine.id }, 503)
            }
            const annotate = source.match.strategy === 'anchored'
            const importedByNativeId = annotate
                ? importedSessionsByNativeId({ store: options.store, namespace, source, machineId: machine.id })
                : new Map<string, StoredSession>()
            const sessions = result.sessions.map((summary) => toListItem({
                store: options.store,
                source,
                summary: summary as unknown as Record<string, unknown>,
                imported: importedByNativeId.get(summary.id) ?? null
            }))
            return c.json({ success: true, sessions, machineId: machine.id })
        })

        app.post(importPath, async (c) => {
            const namespace = c.get('namespace')
            const body = asRecord(await c.req.json().catch(() => null)) ?? {}
            const rawSessionIds = Array.isArray(body.sessionIds) ? body.sessionIds : []
            const importLimit = source.importLimit ?? MAX_LOCAL_SESSION_IMPORTS
            if (rawSessionIds.length > importLimit) {
                return c.json({ success: false, error: `At most ${importLimit} ${source.displayName} sessions can be imported at once`, results: [] }, 400)
            }
            const sessionIds = rawSessionIds
                .filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
                .map((id) => id.trim())
            if (sessionIds.length === 0) {
                return c.json({ success: false, error: `No ${source.displayName} sessions selected`, results: [] }, 400)
            }
            const uniqueSessionIds = [...new Set(sessionIds)]
            const cwd = typeof body.cwd === 'string' && body.cwd.trim() ? body.cwd.trim() : null
            const engine = options.getSyncEngine()
            const machine = pickImportMachine({
                engine,
                namespace,
                requestedMachineId: typeof body.machineId === 'string' ? body.machineId.trim() : null,
                cwd
            })
            if (!engine || !machine) {
                return c.json({ success: false, error: `No online machine available for ${source.displayName} history import`, results: [] }, 503)
            }

            const { launch, validationError } = extractLaunchConfig(body)
            if (validationError) {
                return c.json({ success: false, error: validationError, results: [] }, 400)
            }
            if (launch.permissionMode !== undefined
                && launch.permissionMode !== null
                && !isPermissionModeAllowedForFlavor(launch.permissionMode, source.flavor)) {
                return c.json({ success: false, error: `Invalid permission mode for ${source.displayName} sessions`, results: [] }, 400)
            }

            const resultIdKey = source.legacy?.resultIdKey ?? `${source.flavor}SessionId`
            const requestMetadata = source.requestMetadata?.(body)
            const results: Array<LocalImportOutcome & Record<string, unknown>> = []

            if (source.pagedTranscriptFetch) {
                for (const sessionId of uniqueSessionIds) {
                    const paged = await fetchPagedLocalTranscript({
                        source,
                        engine,
                        machine,
                        cwd,
                        sessionId
                    })
                    if (!paged.success) {
                        if (uniqueSessionIds.length === 1 && results.length === 0 && !paged.error.includes('flushing')) {
                            return c.json({ success: false, error: paged.error, results: [], machineId: machine.id }, 503)
                        }
                        results.push({
                            sessionId,
                            [resultIdKey]: sessionId,
                            error: {
                                code: paged.error.includes('flushing') ? 'transcript_flushing' : 'import_failed',
                                message: paged.error
                            }
                        })
                        if (source.batch === 'stopOnFirstError') break
                        continue
                    }
                    if (!paged.transcript) {
                        results.push({
                            sessionId,
                            [resultIdKey]: sessionId,
                            error: { code: 'not_found', message: `${source.displayName} session transcript not found` }
                        })
                        if (source.batch === 'stopOnFirstError') break
                        continue
                    }
                    const outcome = await importLocalTranscript({
                        store: options.store,
                        engine,
                        namespace,
                        source,
                        transcript: paged.transcript,
                        machine,
                        request: {
                            launch,
                            requestMetadata,
                            ...(source.requireWorkingDirectory ? { fallbackCwd: cwd } : {})
                        }
                    })
                    results.push({ ...outcome, [resultIdKey]: outcome.sessionId })
                    if (source.batch === 'stopOnFirstError' && outcome.error) break
                }
                return c.json({ success: results.every((result) => !result.error), results, machineId: machine.id })
            }

            const fetched = await fetchLocalTranscriptsByIds({
                source,
                engine,
                machine,
                cwd,
                sessionIds: uniqueSessionIds
            })
            if (!fetched.success) {
                return c.json({ success: false, error: fetched.error, results: [], machineId: machine.id }, 503)
            }
            const transcripts = new Map(fetched.sessions
                .filter((session): session is LocalTranscript => 'messages' in session)
                .map((session) => [session.id, session]))
            for (const sessionId of uniqueSessionIds) {
                const transcript = transcripts.get(sessionId)
                if (!transcript) {
                    results.push({
                        sessionId,
                        [resultIdKey]: sessionId,
                        error: { code: 'not_found', message: `${source.displayName} session transcript not found` }
                    })
                    if (source.batch === 'stopOnFirstError') break
                    continue
                }
                const outcome = await importLocalTranscript({
                    store: options.store,
                    engine,
                    namespace,
                    source,
                    transcript,
                    machine,
                    request: {
                        launch,
                        requestMetadata,
                        ...(source.requireWorkingDirectory ? { fallbackCwd: cwd } : {})
                    }
                })
                results.push({ ...outcome, [resultIdKey]: outcome.sessionId })
                if (source.batch === 'stopOnFirstError' && outcome.error) break
            }
            return c.json({ success: results.every((result) => !result.error), results, machineId: machine.id })
        })
    }

    return app
}
