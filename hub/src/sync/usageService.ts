import { setImmediate as yieldToEventLoop } from 'node:timers/promises'
import type { UsageSummaryBucket, UsageSummaryResponse } from '@hapi/protocol/apiTypes'
import type { StoredMessage, StoredSession } from '../store'
import type { UsageEvent } from '../store/usage'
import type { Store } from '../store'

type RecordValue = Record<string, unknown>

function asRecord(value: unknown): RecordValue | null {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? value as RecordValue
        : null
}

function asCount(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0
        ? Math.floor(value)
        : null
}

function firstCount(record: RecordValue, ...keys: string[]): number {
    for (const key of keys) {
        const value = asCount(record[key])
        if (value !== null) return value
    }
    return 0
}

function normalizeInputTokens(
    data: RecordValue,
    inputTokens: number,
    cacheReadTokens: number,
    cacheCreationTokens: number,
    legacySemantics: 'includes-cache' | 'excludes-cache'
): number {
    // v1 generic usage messages make their input contract self-describing.
    // Unknown/missing metadata intentionally falls back to the historical
    // provider shape so already persisted transcripts remain readable.
    const declaredSemantics = data.usageSchema === 'hapi.usage.v1'
        && (data.inputTokenSemantics === 'includes-cache' || data.inputTokenSemantics === 'excludes-cache')
        ? data.inputTokenSemantics
        : null
    const semantics = declaredSemantics ?? legacySemantics
    return semantics === 'excludes-cache'
        ? inputTokens + cacheReadTokens + cacheCreationTokens
        : inputTokens
}

function sessionAgent(session: StoredSession): string {
    const metadata = asRecord(session.metadata)
    const flavor = metadata?.flavor
    return typeof flavor === 'string' && flavor.trim() ? flavor.trim() : 'unknown'
}

function sessionModel(session: StoredSession): string | null {
    return typeof session.model === 'string' && session.model.trim() ? session.model.trim() : null
}

function parseUsageEvent(session: StoredSession, message: StoredMessage): UsageEvent | null {
    const envelope = asRecord(message.content)
    if (envelope?.role !== 'agent') return null

    const payload = asRecord(envelope.content)
    if (!payload) return null
    const data = asRecord(payload.data)
    if (!data) return null

    // Claude stream-json/SDK messages. A stream emits several updates for one
    // assistant message, so the provider's message id is the stable upsert key.
    if (payload.type === 'output' && data.type === 'assistant') {
        const assistant = asRecord(data.message)
        const usage = asRecord(assistant?.usage)
        if (!usage) return null
        const inputTokens = firstCount(usage, 'input_tokens', 'inputTokens')
        const outputTokens = firstCount(usage, 'output_tokens', 'outputTokens')
        const cacheReadTokens = firstCount(usage, 'cache_read_input_tokens', 'cacheReadTokens', 'cachedInputTokens')
        const cacheCreationTokens = firstCount(usage, 'cache_creation_input_tokens', 'cacheCreationTokens', 'cacheWriteInputTokens')
        if (inputTokens + outputTokens + cacheReadTokens + cacheCreationTokens <= 0) return null
        const providerId = typeof assistant?.id === 'string' ? assistant.id : message.id
        const model = typeof assistant?.model === 'string' && assistant.model.trim()
            ? assistant.model.trim()
            : null
        return {
            sessionId: session.id,
            sourceKey: `claude|${providerId}`,
            sourceSeq: message.seq,
            createdAt: message.createdAt,
            agent: 'claude',
            model,
            kind: 'delta',
            inputTokens: normalizeInputTokens(data, inputTokens, cacheReadTokens, cacheCreationTokens, 'excludes-cache'),
            outputTokens,
            cacheReadTokens,
            cacheCreationTokens,
            lastInputTokens: null,
            lastOutputTokens: null,
            lastCacheReadTokens: null,
            lastCacheCreationTokens: null
        }
    }

    // Codex forwards cumulative thread totals plus the most recent request.
    // ACP-compatible backends wrap per-request usage in `total`, so only Codex
    // should be diffed as a cumulative stream.
    if (data.type === 'token_count' || data.type === 'usage') {
        if (data.hapiUsageScope === 'imported-history') return null
        const info = asRecord(data.info) ?? data
        const agent = sessionAgent(session)
        const explicitThreadId = typeof data.threadId === 'string'
            ? data.threadId
            : typeof data.thread_id === 'string'
                ? data.thread_id
                : null
        const metadata = asRecord(session.metadata)
        const hasImportedCodexHistory = typeof metadata?.codexSourceSessionId === 'string'
            || metadata?.lifecycleState === 'imported'
        if (agent === 'codex' && explicitThreadId === null && hasImportedCodexHistory) {
            return null
        }
        const cumulativeTotal = agent === 'codex'
            ? asRecord(info.total)
                ?? asRecord(info.total_token_usage)
                ?? asRecord(info.totalTokenUsage)
            : null
        const last = asRecord(info.last)
            ?? asRecord(info.last_token_usage)
            ?? asRecord(info.lastTokenUsage)
            ?? (data.type === 'usage' ? info : null)
        const total = cumulativeTotal ?? (agent === 'codex' ? last : asRecord(info.total) ?? info)
        if (!total) return null
        const rawInputTokens = firstCount(total, 'inputTokens', 'input_tokens')
        const outputTokens = firstCount(total, 'outputTokens', 'output_tokens')
        const cacheReadTokens = firstCount(total, 'cachedInputTokens', 'cached_input_tokens', 'cacheReadTokens', 'cache_read_input_tokens')
        const cacheCreationTokens = firstCount(total, 'cacheWriteInputTokens', 'cache_write_input_tokens', 'cacheCreationTokens', 'cache_creation_input_tokens')
        if (rawInputTokens + outputTokens + cacheReadTokens + cacheCreationTokens <= 0) return null
        const threadId = explicitThreadId ?? session.id
        const scope = typeof data.scopeRole === 'string'
            ? data.scopeRole
            : typeof data.scope_role === 'string'
                ? data.scope_role
                : 'parent'
        const isCumulative = cumulativeTotal !== null
        const turnId = typeof data.turnId === 'string'
            ? data.turnId
            : typeof data.turn_id === 'string'
                ? data.turn_id
                : ''
        const model = typeof data.model === 'string' && data.model.trim()
            ? data.model.trim()
            : null
        // Codex/Kimi provider formats have always reported inclusive input.
        // Imported Pi usage is known-inclusive, and for generic ACP an own
        // `model` property is the only strong provenance for the unmarked
        // inclusive wire introduced with the usage dashboard. Older ambiguous
        // payloads are conservatively treated as cache-exclusive.
        const legacyInputSemantics = agent === 'codex'
            || agent === 'kimi'
            || (agent === 'pi' && message.localId?.startsWith('pi:'))
            || Object.prototype.hasOwnProperty.call(data, 'model')
            ? 'includes-cache'
            : 'excludes-cache'
        const inputTokens = normalizeInputTokens(
            data,
            rawInputTokens,
            cacheReadTokens,
            cacheCreationTokens,
            legacyInputSemantics
        )
        const lastOutputTokens = last ? firstCount(last, 'outputTokens', 'output_tokens') : null
        const lastCacheReadTokens = last
            ? firstCount(last, 'cachedInputTokens', 'cached_input_tokens', 'cacheReadTokens', 'cache_read_input_tokens')
            : null
        const lastCacheCreationTokens = last
            ? firstCount(last, 'cacheWriteInputTokens', 'cache_write_input_tokens', 'cacheCreationTokens', 'cache_creation_input_tokens')
            : null
        const lastInputTokens = last
            ? normalizeInputTokens(
                data,
                firstCount(last, 'inputTokens', 'input_tokens'),
                lastCacheReadTokens ?? 0,
                lastCacheCreationTokens ?? 0,
                legacyInputSemantics
            )
            : null
        return {
            sessionId: session.id,
            sourceKey: isCumulative
                ? [
                    'cumulative',
                    threadId,
                    scope,
                    turnId,
                    inputTokens,
                    outputTokens,
                    cacheReadTokens,
                    cacheCreationTokens
                ].join('|')
                : `delta|${message.id}`,
            sourceSeq: message.seq,
            createdAt: message.createdAt,
            agent,
            model,
            kind: isCumulative ? 'cumulative' : 'delta',
            inputTokens,
            outputTokens,
            cacheReadTokens,
            cacheCreationTokens,
            lastInputTokens,
            lastOutputTokens,
            lastCacheReadTokens,
            lastCacheCreationTokens
        }
    }

    // Antigravity (agy) emits per-turn round-summary payloads rather than token_count.
    if (data.type === 'round-summary') {
        const summary = asRecord(data.summary)
        if (summary?.provider === 'agy') {
            const agyUsage = asRecord(summary.agy_usage)
            if (!agyUsage) return null
            const inputTokens = firstCount(agyUsage, 'input_tokens', 'inputTokens')
            const outputTokens = firstCount(agyUsage, 'output_tokens', 'outputTokens')
            const cacheReadTokens = firstCount(agyUsage, 'cache_read_tokens', 'cacheReadTokens')
            if (inputTokens + outputTokens + cacheReadTokens <= 0) return null
            const model = typeof summary.model === 'string' && summary.model.trim()
                ? summary.model.trim()
                : null
            return {
                sessionId: session.id,
                sourceKey: `delta|${message.id}`,
                sourceSeq: message.seq,
                createdAt: message.createdAt,
                agent: 'agy',
                model,
                kind: 'delta',
                inputTokens: inputTokens + cacheReadTokens,
                outputTokens,
                cacheReadTokens,
                cacheCreationTokens: 0,
                lastInputTokens: null,
                lastOutputTokens: null,
                lastCacheReadTokens: null,
                lastCacheCreationTokens: null
            }
        }
    }

    return null
}

const USAGE_SCAN_PAGE_SIZE = 64

async function collectUsageEvents(store: Store, namespace: string): Promise<void> {
    const sessionIds = store.sessions.getSessionsByNamespace(namespace).map(session => session.id)
    for (const sessionId of sessionIds) {
        // A preceding transcript can take time to scan. Read the fallback
        // model with this transcript's epoch and sequence, rather than earlier.
        let session = store.sessions.getSessionByNamespace(sessionId, namespace)
        const scanState = store.usage.getScanStates([sessionId]).get(sessionId)
        while (session) {
            const messageEpoch = store.messages.getMessageEpoch(session.id)
            const rewriteEpoch = store.messages.getMessageRewriteEpoch(session.id, messageEpoch)
            const replaceEvents = !scanState || scanState.messageEpoch !== messageEpoch
            const afterSeq = replaceEvents ? 0 : scanState.lastSeq
            const throughSeq = store.messages.getMaxSeq(session.id)
            if (!replaceEvents && afterSeq >= throughSeq) break
            const events = new Map<string, UsageEvent>()
            const fallbackModel = sessionModel(session)
            let lastSeq = afterSeq
            while (lastSeq < throughSeq) {
                const messages = store.messages.getMessagesPage(session.id, lastSeq, USAGE_SCAN_PAGE_SIZE)
                const firstMessage = messages[0]
                if (!firstMessage || firstMessage.seq > throughSeq) break
                for (const message of messages) {
                    if (message.seq > throughSeq) break
                    lastSeq = message.seq
                    const event = parseUsageEvent(session, message)
                    if (!event) continue
                    const existingEvent = events.get(event.sourceKey)
                    const explicitModel = event.model
                    event.model = explicitModel
                        ?? existingEvent?.model
                        ?? store.usage.getEventModel(session.id, event.sourceKey)
                        ?? fallbackModel
                    if (event.kind === 'delta' || !existingEvent) {
                        events.set(event.sourceKey, event)
                    } else if (explicitModel !== null) {
                        // A replay may add model metadata missing from the original snapshot.
                        existingEvent.model = explicitModel
                    }
                }
                if (lastSeq === throughSeq) break
                await yieldToEventLoop()
                const currentEpoch = store.messages.getMessageEpoch(session.id)
                if (store.messages.getMessageRewriteEpoch(session.id, currentEpoch) !== rewriteEpoch) break
            }

            // Rewinds and merges can change the transcript while the scan yields.
            // Publish the rows and cursor together, only for the epoch we scanned.
            const currentSession = store.sessions.getSessionByNamespace(session.id, namespace)
            const currentEpoch = store.messages.getMessageEpoch(session.id)
            if (store.messages.getMessageRewriteEpoch(session.id, currentEpoch) !== rewriteEpoch) {
                session = currentSession
                continue
            }
            if (currentSession && (lastSeq > afterSeq || replaceEvents)) {
                store.usage.recordScan(session.id, currentEpoch, lastSeq, [...events.values()], replaceEvents)
            }
            break
        }
        await yieldToEventLoop()
    }
}

const usageScans = new WeakMap<Store, Map<string, Promise<void>>>()

function refreshUsageIndex(store: Store, namespace: string): Promise<void> {
    let activeScans = usageScans.get(store)
    if (!activeScans) {
        activeScans = new Map()
        usageScans.set(store, activeScans)
    }
    const activeScan = activeScans.get(namespace)
    if (activeScan) return activeScan

    const scans = activeScans
    const scan = collectUsageEvents(store, namespace).finally(() => scans.delete(namespace))
    activeScans.set(namespace, scan)
    return scan
}

type UsageScanTarget = {
    rewriteEpoch: number
    throughSeq: number
}

function snapshotUsageTarget(store: Store, sessionId: string): UsageScanTarget {
    return {
        rewriteEpoch: store.messages.getMessageRewriteEpoch(sessionId, store.messages.getMessageEpoch(sessionId)),
        throughSeq: store.messages.getMaxSeq(sessionId)
    }
}

function usageIndexCoversTargets(store: Store, namespace: string, targets: Map<string, UsageScanTarget>): boolean {
    const scanStates = store.usage.getScanStates([...targets.keys()])
    let transcriptChanged = false
    let covered = true
    for (const [sessionId, target] of targets) {
        const messageEpoch = store.messages.getMessageEpoch(sessionId)
        const rewriteEpoch = store.messages.getMessageRewriteEpoch(sessionId, messageEpoch)
        if (target.rewriteEpoch !== rewriteEpoch) {
            // A rewrite replaces the sequence range this request needs.
            // Ordinary appends do not extend the original target.
            target.rewriteEpoch = rewriteEpoch
            target.throughSeq = store.messages.getMaxSeq(sessionId)
            transcriptChanged = true
        }
        const indexed = scanStates.get(sessionId)
        if (indexed?.messageEpoch === messageEpoch && indexed.lastSeq >= target.throughSeq) continue
        if (!store.sessions.getSessionByNamespace(sessionId, namespace)) {
            targets.delete(sessionId)
            transcriptChanged = true
            continue
        }
        covered = false
    }

    if (transcriptChanged) {
        // A merge can move history to a newly created session before the
        // source is deleted or its redirect is recorded.
        for (const { id } of store.sessions.getSessionsByNamespace(namespace)) {
            if (targets.has(id)) continue
            targets.set(id, snapshotUsageTarget(store, id))
            covered = false
        }
    }

    return covered
}

type Totals = Omit<UsageSummaryBucket, 'key'>

function emptyTotals(): Totals {
    return {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        totalTokens: 0,
        uncachedTokens: 0,
        requests: 0
    }
}

function addTotals(target: Totals, inputTokens: number, outputTokens: number, cacheReadTokens: number, cacheCreationTokens: number): void {
    target.inputTokens += inputTokens
    target.outputTokens += outputTokens
    target.cacheReadTokens += cacheReadTokens
    target.cacheCreationTokens += cacheCreationTokens
    // Codex/Kimi inputTokens already includes cached input. Claude's raw
    // input_tokens excludes cache fields and is normalized before this call.
    target.totalTokens += inputTokens + outputTokens
    target.uncachedTokens += Math.max(0, inputTokens - cacheReadTokens) + outputTokens
    target.requests += 1
}

type UsageSnapshot = [number, number, number, number]

function cumulativeSnapshotDelta(
    current: UsageSnapshot,
    previous: UsageSnapshot | null,
    last: UsageSnapshot | null
): UsageSnapshot {
    // A provider reset applies to the entire snapshot. Mixing a `last` value
    // for one regressed counter with deltas from the old baseline for the other
    // counters invents a request that never existed.
    const reset = previous === null || current.some((value, index) => value < previous[index])
    if (reset) return last ?? current
    return current.map((value, index) => value - previous[index]) as UsageSnapshot
}

function toBucket(key: string, totals: Totals): UsageSummaryBucket {
    return { key, ...totals }
}

function createDayFormatter(timeZone: string): Intl.DateTimeFormat {
    return new Intl.DateTimeFormat('en-CA', {
        timeZone,
        calendar: 'iso8601',
        numberingSystem: 'latn',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
    })
}

function dayKey(timestamp: number, formatter: Intl.DateTimeFormat): string {
    const parts = formatter.formatToParts(new Date(timestamp))
    const year = parts.find((part) => part.type === 'year')?.value
    const month = parts.find((part) => part.type === 'month')?.value
    const day = parts.find((part) => part.type === 'day')?.value
    if (!year || !month || !day) throw new Error('Failed to format usage day')
    return `${year}-${month}-${day}`
}

export async function getUsageSummary(
    store: Store,
    namespace: string,
    range: string | undefined,
    timeZone: string = 'UTC'
): Promise<UsageSummaryResponse> {
    // Existing databases backfill lazily. Concurrent range or time-zone
    // requests share that work because they all use the same per-session index.
    const targets = new Map(store.sessions.getSessionsByNamespace(namespace).map(({ id }) => (
        [id, snapshotUsageTarget(store, id)] as const
    )))
    do {
        await refreshUsageIndex(store, namespace)
        // A shared scan may have started before this request, or a transcript
        // may have been rewritten after its rows were committed.
    } while (!usageIndexCoversTargets(store, namespace, targets))

    const now = Date.now()
    const days = range === '30d' ? 30 : range === 'all' ? null : 7
    const from = days === null ? null : now - days * 24 * 60 * 60 * 1000
    const isInRange = (event: UsageEvent) => (from === null || event.createdAt >= from) && event.createdAt <= now

    const totals = emptyTotals()
    const daily = new Map<string, Totals>()
    const byAgent = new Map<string, Totals>()
    const byModel = new Map<string, Totals>()
    const sessionsWithUsage = new Set<string>()
    const cumulativePrevious = new Map<string, UsageSnapshot>()
    const cumulativeFingerprints = new Set<string>()
    const dayFormatter = createDayFormatter(timeZone)

    for (const event of store.usage.iterateCurrentEvents(namespace)) {
        let inputTokens = event.inputTokens
        let outputTokens = event.outputTokens
        let cacheReadTokens = event.cacheReadTokens
        let cacheCreationTokens = event.cacheCreationTokens
        let duplicateCumulativeEvent = false
        if (event.kind === 'cumulative') {
            const sourceParts = event.sourceKey.split('|')
            const streamKey = sourceParts.slice(0, 3).join('|')
            const previous = cumulativePrevious.get(streamKey) ?? null
            const current: UsageSnapshot = [
                event.inputTokens,
                event.outputTokens,
                event.cacheReadTokens,
                event.cacheCreationTokens
            ]
            const last: UsageSnapshot | null = event.lastInputTokens !== null
                && event.lastOutputTokens !== null
                && event.lastCacheReadTokens !== null
                && event.lastCacheCreationTokens !== null
                ? [
                    event.lastInputTokens,
                    event.lastOutputTokens,
                    event.lastCacheReadTokens,
                    event.lastCacheCreationTokens
                ]
                : null
            const delta = cumulativeSnapshotDelta(current, previous, last)
            inputTokens = delta[0]
            outputTokens = delta[1]
            cacheReadTokens = delta[2]
            cacheCreationTokens = delta[3]
            cumulativePrevious.set(streamKey, current)
            const turnId = sourceParts[3]
            if (turnId) {
                const fingerprint = [
                    event.sessionId,
                    turnId,
                    event.inputTokens,
                    event.outputTokens,
                    event.cacheReadTokens,
                    event.cacheCreationTokens,
                    event.lastInputTokens,
                    event.lastOutputTokens,
                    event.lastCacheReadTokens,
                    event.lastCacheCreationTokens
                ].join('|')
                duplicateCumulativeEvent = cumulativeFingerprints.has(fingerprint)
                cumulativeFingerprints.add(fingerprint)
            }
        }
        if (duplicateCumulativeEvent || !isInRange(event) || inputTokens + outputTokens + cacheReadTokens + cacheCreationTokens <= 0) continue
        // Cache reads and writes partition processed input. Preserve the
        // request and its primary token counts when a provider emits an
        // impossible partition, but conservatively decline to credit either
        // cache bucket because their split is not trustworthy.
        if (cacheReadTokens + cacheCreationTokens > inputTokens) {
            cacheReadTokens = 0
            cacheCreationTokens = 0
        }
        addTotals(totals, inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens)
        const eventDayKey = dayKey(event.createdAt, dayFormatter)
        const dailyTotals = daily.get(eventDayKey) ?? emptyTotals()
        addTotals(dailyTotals, inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens)
        daily.set(eventDayKey, dailyTotals)
        const agentTotals = byAgent.get(event.agent) ?? emptyTotals()
        addTotals(agentTotals, inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens)
        byAgent.set(event.agent, agentTotals)
        const modelKey = event.model ?? 'unknown'
        const modelTotals = byModel.get(modelKey) ?? emptyTotals()
        addTotals(modelTotals, inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens)
        byModel.set(modelKey, modelTotals)
        sessionsWithUsage.add(event.sessionId)
    }

    const sortBuckets = (values: Map<string, Totals>): UsageSummaryBucket[] => Array.from(values.entries())
        .map(([key, value]) => toBucket(key, value))
        .sort((a, b) => b.totalTokens - a.totalTokens)

    return {
        range: { from, to: now },
        totals: { ...totals, sessions: sessionsWithUsage.size },
        daily: Array.from(daily.entries())
            .map(([key, value]) => toBucket(key, value))
            .sort((a, b) => a.key.localeCompare(b.key)),
        byAgent: sortBuckets(byAgent),
        byModel: sortBuckets(byModel),
        updatedAt: now
    }
}
