import { useCallback, useLayoutEffect, useMemo, useRef } from 'react'
import type React from 'react'
import type { AppendMessage, AttachmentAdapter, ThreadMessageLike } from '@assistant-ui/react'
import { useExternalMessageConverter, useExternalStoreRuntime } from '@assistant-ui/react'
import type { PendingSchedule } from '@/components/AssistantChat/ScheduleTimePicker'
import { resolvePendingSchedule } from '@/components/AssistantChat/ScheduleTimePicker'
import {
    consumeComposerSendIntent,
    type ComposerSendIntent,
} from '@/lib/messageDelivery'
import { isObject, safeStringify } from '@hapi/protocol'
import { renderEventLabel } from '@/chat/presentation'
import type { ChatBlock, CliOutputBlock, CodexReview, RoundSummary, UsageData } from '@/chat/types'
import type { AgentEvent, ToolCallBlock } from '@/chat/types'
import type { ToolGroupBlock, VisibleChatBlock } from '@/chat/toolGroups'
import { visibleBlockRole } from '@/chat/toolGroups'
import type { AttachmentMetadata, MessageStatus as HappyMessageStatus, Session } from '@/types/api'
import { orderItemsById } from '@/lib/attachmentOrder'

/**
 * Aggregated metadata for a multi-turn response group, surfaced on the
 * group's first visible block so the `@assistant-ui/react` converter
 * preserves it after joining adjacent assistant messages.
 */
export type AggregatedAssistantMeta = {
    usage?: UsageData
    model: string | null
    invokedAt: number | null
    durationMs: undefined
    turnCount: number
    roundSummary?: RoundSummary
}

export type HappyChatMessageMetadata = {
    kind: 'user' | 'assistant' | 'tool' | 'event' | 'cli-output' | 'codex-review' | 'compact-summary' | 'system-note'
    status?: HappyMessageStatus
    localId?: string | null
    sourceMessageId?: string
    isTranscriptEcho?: boolean
    originalText?: string
    /** What the user typed when the hub translated the prompt; message text is the English sent. */
    translatedFrom?: string
    /** The hub's translation provider failed, so the original text reached the agent. */
    translationFailed?: boolean
    toolCallId?: string
    event?: AgentEvent
    source?: CliOutputBlock['source']
    attachments?: AttachmentMetadata[]
    invokedAt?: number | null
    steered?: boolean
    durationMs?: number
    usage?: UsageData
    model?: string | null
    roundSummary?: RoundSummary
    review?: CodexReview
    /**
     * Distinct turn count when this block carries an aggregated response
     * group footer. Single-turn blocks omit this field so the existing
     * per-message footer is rendered unchanged.
     */
    turnCount?: number
    /** Raw HAPI message ids represented by this rendered assistant-ui card. */
    sourceMessageIds?: string[]
}

// Part components are indexed inside a joined card. Keep only the presentation
// state of surviving blocks, including when their first raw source changes.
export type FragmentState = { displayedText?: string; reasoningOpen?: boolean }

export type HappyRuntimeExtras = Readonly<{
    cardKeys?: ReadonlyMap<string, string>
    fragments?: ReadonlyMap<string, FragmentState>
    messagesVersion: number
    historyVersion: number
}>

function formatCodexReviewText(review: CodexReview): string {
    const lines = ['Codex review']
    if (review.overallCorrectness) {
        lines.push(`Overall: ${review.overallCorrectness}`)
    }
    if (review.overallExplanation) {
        lines.push('', review.overallExplanation)
    }
    if (review.findings.length > 0) {
        lines.push('', 'Findings:')
        for (const finding of review.findings) {
            const priority = finding.priority === null ? '' : `[P${finding.priority}] `
            const location = finding.filePath
                ? ` (${finding.filePath}${finding.lineStart === null ? '' : `:${finding.lineStart}${finding.lineEnd !== null && finding.lineEnd !== finding.lineStart ? `-${finding.lineEnd}` : ''}`})`
                : ''
            lines.push(`- ${priority}${finding.title}${location}`)
            lines.push(`  ${finding.body}`)
        }
    }
    return lines.join('\n')
}


export function getBlockPresentationTimestamp(block: VisibleChatBlock): number {
    if (visibleBlockRole(block) === 'user') {
        return block.invokedAt ?? block.createdAt
    }
    if (block.kind === 'tool-group') {
        return block.tools.reduce(
            (latest, tool) => Math.max(latest, tool.tool.completedAt ?? tool.createdAt),
            block.createdAt
        )
    }
    if (block.kind === 'tool-call') {
        return Math.max(block.createdAt, block.tool.completedAt ?? block.createdAt)
    }
    return block.createdAt
}

/**
 * `@assistant-ui/react` joins adjacent assistant-role blocks into one card and
 * takes its timestamp from the first block. Use the response's final activity
 * time so prepending an older page cannot change an existing card's timestamp.
 */
export function getResponseGroupTimestamps(
    blocks: readonly VisibleChatBlock[]
): Map<VisibleChatBlock, number> {
    const timestamps = new Map<VisibleChatBlock, number>()
    let first: VisibleChatBlock | null = null
    let latestTimestamp = 0

    const flush = () => {
        if (first) timestamps.set(first, latestTimestamp)
        first = null
    }

    for (const block of blocks) {
        if (visibleBlockRole(block) !== 'assistant') {
            flush()
            continue
        }
        const timestamp = getBlockPresentationTimestamp(block)
        if (!first) {
            first = block
            latestTimestamp = timestamp
        } else {
            latestTimestamp = Math.max(latestTimestamp, timestamp)
        }
    }
    flush()
    return timestamps
}

type TurnSource = {
    localId: string | null
    invokedAt: number | null
    durationMs: number | undefined
    model: string | null
    usage: UsageData | undefined
    createdAt: number
}

// Return one turn source per claude-SDK message that the visible block
// represents. `tool-group` is a derived view: `buildVisibleChatBlocks` merges
// adjacent eligible tool-calls without checking that they share a turn, so
// each underlying tool-call contributes its own source. Other assistant-role
// kinds map to a single source.
function turnSourcesFromBlock(block: VisibleChatBlock): TurnSource[] {
    if (block.kind === 'tool-group') {
        return block.tools.map((tool) => ({
            localId: tool.localId,
            invokedAt: tool.invokedAt ?? null,
            durationMs: tool.durationMs,
            model: tool.model ?? null,
            usage: tool.usage,
            createdAt: tool.createdAt
        }))
    }
    if (
        block.kind === 'agent-text'
        || block.kind === 'agent-reasoning'
        || block.kind === 'cli-output'
        || block.kind === 'tool-call'
    ) {
        return [{
            localId: block.localId,
            invokedAt: block.invokedAt ?? null,
            durationMs: block.durationMs,
            model: block.model ?? null,
            usage: block.usage,
            createdAt: block.createdAt
        }]
    }
    return []
}

/**
 * Fallback turn key for environments where the CLI does not stamp a
 * non-null `localId` on each turn's blocks (e.g. claude code spawn
 * sessions today). The key combines `(model, usage totals, createdAt)`:
 * the reducer copies `msg.createdAt` onto every derived `ChatBlock`, so
 * blocks from the same SDK message share createdAt and collapse to one
 * turn, while blocks from different SDK messages stay distinct even
 * when their `(model, usage)` happens to coincide. Limitation: two SDK
 * messages stamped at the same wall-clock millisecond would still
 * collide, but the hub stamp resolution makes that vanishingly rare.
 */
function turnFingerprint(
    model: string | null,
    usage: UsageData | undefined,
    createdAt: number
): string {
    if (!usage) return `m=${model ?? ''}|u=|c=${createdAt}`
    return [
        `m=${model ?? ''}`,
        `i=${usage.input_tokens}`,
        `o=${usage.output_tokens}`,
        `cc=${usage.cache_creation_input_tokens ?? ''}`,
        `cr=${usage.cache_read_input_tokens ?? ''}`,
        `t=${usage.service_tier ?? ''}`,
        `c=${createdAt}`
    ].join('|')
}

/**
 * Sum two optional token counters. Returns `undefined` only when both
 * operands are absent; an explicit `0` on either side participates in
 * the sum (so a `0 + 0` total stays `0` instead of collapsing to
 * `undefined` via JavaScript's falsy `||`).
 */
function sumOptional(a: number | undefined, b: number | undefined): number | undefined {
    if (a === undefined && b === undefined) return undefined
    return (a ?? 0) + (b ?? 0)
}

function addUsage(target: UsageData, addend: UsageData): UsageData {
    return {
        input_tokens: target.input_tokens + addend.input_tokens,
        output_tokens: target.output_tokens + addend.output_tokens,
        cache_creation_input_tokens: sumOptional(
            target.cache_creation_input_tokens,
            addend.cache_creation_input_tokens
        ),
        cache_read_input_tokens: sumOptional(
            target.cache_read_input_tokens,
            addend.cache_read_input_tokens
        ),
        // service_tier dedup follows the rule documented in the plan: pick
        // the first turn's tier when the group is mixed. We keep it on the
        // target so downstream label logic sees a stable value.
        service_tier: target.service_tier
    }
}

/**
 * Walk the visible block list, identify response groups (runs of
 * assistant-role blocks separated by user-text / agent-event /
 * user-source cli-output boundaries), and return a map keyed by the
 * id of each group's first visible block whose value is the summed
 * metadata for that group. Only groups spanning two or more distinct
 * turns produce an entry so single-turn cards remain byte-for-byte
 * unchanged at the call site.
 */
export function aggregateResponseGroups(
    blocks: readonly VisibleChatBlock[]
): Map<string, AggregatedAssistantMeta> {
    const aggregates = new Map<string, AggregatedAssistantMeta>()
    let groupFirstBlockId: string | null = null
    // Ordering-based turn dedup: we compare each block's turn key against
    // the immediately previous turn's key. A `Set` of all seen keys would
    // collapse a third turn whose `(model, usage)` fingerprint happens to
    // match a non-adjacent earlier turn — claude code spawn sessions
    // legitimately produce repeated fingerprints when token totals
    // coincide, and merging them under-counts the visible turn count.
    let prevTurnKey: string | null = null
    const seenModels: string[] = []
    let groupInvokedAt: number | null = null
    let groupUsage: UsageData | undefined
    let groupTurnCount = 0
    let groupRoundSummary: RoundSummary | undefined
    let groupStartedAt: number | null = null
    let groupCompletedAt: number | null = null
    let latestUserInvokedAt: number | null = null

    const flush = () => {
        const roundSummary = groupRoundSummary
            && groupRoundSummary.provider === 'codex'
            && groupRoundSummary.durationMs === undefined
            && groupStartedAt !== null
            && groupCompletedAt !== null
            ? {
                ...groupRoundSummary,
                durationMs: Math.max(0, groupCompletedAt - groupStartedAt)
            }
            : groupRoundSummary
        if (groupFirstBlockId !== null && (groupTurnCount >= 2 || groupRoundSummary)) {
            const joinedModel = seenModels.length > 0 ? seenModels.join(', ') : null
            aggregates.set(groupFirstBlockId, {
                usage: groupUsage,
                model: joinedModel,
                invokedAt: groupInvokedAt,
                durationMs: undefined,
                turnCount: groupTurnCount,
                roundSummary
            })
        }
        groupFirstBlockId = null
        prevTurnKey = null
        seenModels.length = 0
        groupInvokedAt = null
        groupUsage = undefined
        groupTurnCount = 0
        groupRoundSummary = undefined
        groupStartedAt = null
        groupCompletedAt = null
    }

    for (const block of blocks) {
        const role = visibleBlockRole(block)
        if (role !== 'assistant') {
            // Boundary: close the open group, if any.
            flush()
            if (block.kind === 'user-text') {
                latestUserInvokedAt = block.invokedAt ?? null
            }
            continue
        }

        if (groupFirstBlockId === null) {
            groupFirstBlockId = block.id
            groupStartedAt = latestUserInvokedAt
        }
        groupCompletedAt = Math.max(groupCompletedAt ?? 0, getBlockPresentationTimestamp(block))

        const roundSummary = block.kind === 'tool-group'
            ? block.roundSummary
            : block.kind === 'user-text' || block.kind === 'agent-event'
                ? undefined
                : block.roundSummary
        groupRoundSummary ??= roundSummary

        for (const turn of turnSourcesFromBlock(block)) {
            // Prefer the CLI-stamped `localId` when present. When it is null
            // (today's claude code spawn flow) fall back to a fingerprint
            // built from `(model, usage totals, createdAt)` — see
            // `turnFingerprint` for the createdAt rationale.
            const turnKey = turn.localId !== null
                ? `id:${turn.localId}`
                : `fp:${turnFingerprint(turn.model, turn.usage, turn.createdAt)}`

            // Skip blocks with no turn signal at all (no localId, no usage,
            // no model) so they don't inflate the turn count.
            if (turn.localId === null && !turn.usage && !turn.model) continue

            // Only the immediately previous turn's key dedups — see prevTurnKey
            // comment above. Non-adjacent matches keep their separate counts.
            if (turnKey === prevTurnKey) continue
            prevTurnKey = turnKey

            groupTurnCount += 1
            if (turn.invokedAt != null && (groupInvokedAt === null || turn.invokedAt < groupInvokedAt)) {
                groupInvokedAt = turn.invokedAt
            }
            if (turn.model && !seenModels.includes(turn.model)) {
                seenModels.push(turn.model)
            }
            if (turn.usage) {
                groupUsage = groupUsage ? addUsage(groupUsage, turn.usage) : { ...turn.usage }
            }
        }
    }

    flush()
    return aggregates
}

export type BlockWithThreadMessageId = {
    block: VisibleChatBlock
    threadMessageId: string
    /**
     * Timestamp the rendered card carries: the response group's final
     * activity time when this block heads a group, otherwise the block's
     * own presentation time.
     */
    groupTimestamp: number
    /** Aggregated group metadata when this block heads a multi-turn response group. */
    aggregate?: AggregatedAssistantMeta
    /** Raw HAPI message ids represented by the rendered card for this block. */
    sourceMessageIds?: string[]
}

/**
 * Group-derived conversion inputs computed once per block list. They are
 * carried on each wrapper so the converter callback stays a pure function
 * of its wrapper argument.
 */
export type BlockConversionInputs = {
    responseGroupTimestamps: Map<VisibleChatBlock, number>
    aggregates: Map<string, AggregatedAssistantMeta>
    sourceMessageIdsByBlock: Map<VisibleChatBlock, string[]>
}

/**
 * Structural equality for plain JSON-like values: primitives by value,
 * arrays by entries, plain objects by key set and recursive values. Used
 * for group-derived inputs so a field later added to `UsageData` or
 * `RoundSummary` participates instead of being silently ignored.
 */
function isStructurallyEqual(a: unknown, b: unknown): boolean {
    if (a === b) return true
    if (typeof a !== 'object' || a === null || typeof b !== 'object' || b === null) return false
    if (Array.isArray(a) || Array.isArray(b)) {
        return Array.isArray(a)
            && Array.isArray(b)
            && a.length === b.length
            && a.every((item, index) => isStructurallyEqual(item, b[index]))
    }
    const aRecord = a as Record<string, unknown>
    const bRecord = b as Record<string, unknown>
    const aKeys = Object.keys(aRecord)
    return aKeys.length === Object.keys(bRecord).length
        && aKeys.every((key) => key in bRecord && isStructurallyEqual(aRecord[key], bRecord[key]))
}

/**
 * Stable, unique IDs for assistant-ui's MessageRepository: `${kind}:${block.id}`,
 * suffixing `~1`, `~2`, … on repeats. Each wrapper carries the group-derived
 * conversion inputs, and the cache is reused only when the block reference,
 * id and every derived value are unchanged, so changed values reconvert.
 */
export function assignThreadMessageIdsWithStableWrappers(
    blocks: readonly VisibleChatBlock[],
    wrapperCache: WeakMap<VisibleChatBlock, BlockWithThreadMessageId>,
    conversionInputs?: BlockConversionInputs
): BlockWithThreadMessageId[] {
    const seen = new Map<string, number>()
    return blocks.map((block) => {
        const base = `${block.kind}:${block.id}`
        const occurrence = seen.get(base) ?? 0
        seen.set(base, occurrence + 1)
        const threadMessageId = occurrence === 0 ? base : `${base}~${occurrence}`
        const groupTimestamp = conversionInputs?.responseGroupTimestamps.get(block)
            ?? getBlockPresentationTimestamp(block)
        const aggregate = conversionInputs?.aggregates.get(block.id)
        const sourceMessageIds = conversionInputs?.sourceMessageIdsByBlock.get(block)
        const cached = wrapperCache.get(block)
        if (
            cached?.threadMessageId === threadMessageId
            && cached.groupTimestamp === groupTimestamp
            && isStructurallyEqual(cached.aggregate, aggregate)
            && isStructurallyEqual(cached.sourceMessageIds, sourceMessageIds)
        ) {
            return cached
        }
        const next: BlockWithThreadMessageId = {
            block,
            threadMessageId,
            groupTimestamp,
            aggregate,
            sourceMessageIds
        }
        wrapperCache.set(block, next)
        return next
    })
}

export function assignThreadMessageIds(
    blocks: readonly VisibleChatBlock[]
): BlockWithThreadMessageId[] {
    return assignThreadMessageIdsWithStableWrappers(blocks, new WeakMap())
}

type AssistantCards = {
    cardKeys: Map<string, string>
    fragments: Map<string, FragmentState>
}

// assistant-ui joins adjacent assistant blocks and keys parts by index. Either
// end of the window can move, so inherit from the first surviving block.
export function reconcileAssistantCards(rows: readonly BlockWithThreadMessageId[], previous: AssistantCards | null): AssistantCards {
    const cardKeys = new Map<string, string>()
    const fragments = new Map<string, FragmentState>()
    const used = new Set<string>()
    let start = 0
    while (start < rows.length) {
        const first = rows[start]!
        if (visibleBlockRole(first.block) !== 'assistant') {
            start++
            continue
        }
        let end = start
        let inherited: string | undefined
        while (end < rows.length && visibleBlockRole(rows[end]!.block) === 'assistant') {
            inherited ??= previous?.cardKeys.get(rows[end]!.threadMessageId)
            end++
        }
        // After a split only the first group may reuse the old card.
        let key = inherited && !used.has(inherited) ? inherited : first.threadMessageId
        while (used.has(key)) key = `split:${key}`
        used.add(key)
        for (let i = start; i < end; i++) {
            const { block, threadMessageId } = rows[i]!
            cardKeys.set(threadMessageId, key)
            if (block.kind === 'agent-text' || block.kind === 'agent-reasoning') {
                fragments.set(threadMessageId, previous?.fragments.get(threadMessageId) ?? {})
            }
        }
        start = end
    }
    return { cardKeys, fragments }
}

function getSourceMessageIdsForBlock(block: VisibleChatBlock): string[] {
    if (
        block.kind === 'agent-text'
        || block.kind === 'agent-reasoning'
    ) {
        if (block.sourceMessageIds && block.sourceMessageIds.length > 0) {
            return block.sourceMessageIds
        }
        const separator = block.id.lastIndexOf(':')
        return [separator > 0 ? block.id.slice(0, separator) : block.id]
    }

    if (block.kind === 'codex-review' || block.kind === 'generated-image') {
        const separator = block.id.lastIndexOf(':')
        return [separator > 0 ? block.id.slice(0, separator) : block.id]
    }

    if (
        block.kind === 'user-text'
        || block.kind === 'agent-event'
        || block.kind === 'cli-output'
    ) {
        return [block.id]
    }

    // Tool-call ids are native tool ids rather than HAPI message ids. A
    // neighboring text/reasoning block still contributes its source id to an
    // assistant-ui joined card, which covers the common search-hit path.
    return []
}

type SourceAwareTextMessagePart = {
    fragmentId?: string
    type: 'text'
    text: string
    sourceMessageId?: string
    sourceMessageIds?: string[]
}

type SourceAwareReasoningMessagePart = {
    fragmentId: string
    type: 'reasoning'
    text: string
    sourceMessageId?: string
    sourceMessageIds?: string[]
}

// A block that kept both its live and terminal rows carries several source
// ids. Exposing only the first leaves a search hit on any later id to fall
// back to the group-wide marker, which then matches the first occurrence
// anywhere in the joined reply (tiann/hapi#1598 review).
function createTextMessagePart(block: VisibleChatBlock, text: string, fragmentId?: string): SourceAwareTextMessagePart {
    const sourceMessageIds = getSourceMessageIdsForBlock(block)
    const sourceMessageId = sourceMessageIds[0]
    return {
        type: 'text',
        text,
        ...(fragmentId ? { fragmentId } : {}),
        ...(sourceMessageId ? { sourceMessageId } : {}),
        ...(sourceMessageIds.length > 0 ? { sourceMessageIds } : {})
    }
}

function createReasoningMessagePart(block: VisibleChatBlock, text: string, fragmentId: string): SourceAwareReasoningMessagePart {
    const sourceMessageIds = getSourceMessageIdsForBlock(block)
    const sourceMessageId = sourceMessageIds[0]
    return {
        type: 'reasoning',
        text,
        fragmentId,
        ...(sourceMessageId ? { sourceMessageId } : {}),
        ...(sourceMessageIds.length > 0 ? { sourceMessageIds } : {})
    }
}

function mergeUniqueMessageIds(target: string[], ids: readonly string[]): void {
    for (const id of ids) {
        if (id && !target.includes(id)) target.push(id)
    }
}

/**
 * Returns the array already held by this response group's wrappers when its
 * ordered ids are unchanged, keeping one array instance per stable group so
 * per-block wrapper reuse checks compare by identity. Entries are keyed by
 * every group member, so a replaced member (a late round summary rewriting
 * the first block, for example) still finds the array the surviving members'
 * wrappers hold instead of minting a content-equal duplicate that later
 * updates would rescan entry by entry.
 */
function reuseUnchangedGroupSourceIds(
    cache: WeakMap<VisibleChatBlock, string[]> | undefined,
    group: readonly VisibleChatBlock[],
    mergedIds: string[]
): string[] {
    if (!cache) return mergedIds
    let compared: string[] | undefined
    for (const member of group) {
        const candidate = cache.get(member)
        if (!candidate || candidate === compared) continue
        compared = candidate
        if (
            candidate.length === mergedIds.length
            && candidate.every((id, index) => id === mergedIds[index])
        ) {
            for (const groupMember of group) {
                cache.set(groupMember, candidate)
            }
            return candidate
        }
    }
    for (const member of group) {
        cache.set(member, mergedIds)
    }
    return mergedIds
}

/**
 * Assistant-ui joins adjacent assistant messages into one rendered card.
 * Preserve the raw ids represented by that whole group on the first card so
 * a search hit can still locate the card after the join. The optional cache
 * keeps one array instance per response group across block-list rebuilds
 * while a group's ordered ids stay the same, regardless of which member
 * objects the surrounding block list replaces.
 */
export function buildSourceMessageIdsByBlock(
    blocks: readonly VisibleChatBlock[],
    groupSourceIdsCache?: WeakMap<VisibleChatBlock, string[]>
): Map<VisibleChatBlock, string[]> {
    const sourceIdsByBlock = new Map<VisibleChatBlock, string[]>()

    for (let index = 0; index < blocks.length; index += 1) {
        const block = blocks[index]
        if (visibleBlockRole(block) !== 'assistant') {
            sourceIdsByBlock.set(block, getSourceMessageIdsForBlock(block))
            continue
        }

        const group: VisibleChatBlock[] = [block]
        let cursor = index + 1
        while (cursor < blocks.length && visibleBlockRole(blocks[cursor]!) === 'assistant') {
            group.push(blocks[cursor]!)
            cursor += 1
        }

        const mergedIds: string[] = []
        for (const groupBlock of group) {
            mergeUniqueMessageIds(mergedIds, getSourceMessageIdsForBlock(groupBlock))
        }
        const sourceIds = reuseUnchangedGroupSourceIds(groupSourceIdsCache, group, mergedIds)
        for (const groupBlock of group) {
            sourceIdsByBlock.set(groupBlock, sourceIds)
        }
        index = cursor - 1
    }

    return sourceIdsByBlock
}

/**
 * Finds the latest conversation-history boundary that is safe to fork.
 * While the main agent is running, every block from the latest invoked user
 * message onward belongs to the active turn and must not become a transient
 * "completed" boundary as streaming events reshape the visible block list.
 */
export function findLatestCompletedBoundaryId(
    blocks: readonly VisibleChatBlock[],
    isRunning: boolean,
    activeTurnStartedAt: number | null
): string | null {
    const assigned = assignThreadMessageIds(blocks)
    let limit = assigned.length

    if (isRunning) {
        const activeTurnStart = activeTurnStartedAt === null
            ? assigned.findLastIndex(({ block }) => (
                visibleBlockRole(block) === 'user' && block.invokedAt != null
            ))
            : assigned.findIndex(({ block }) => (
                visibleBlockRole(block) === 'user'
                && (block.invokedAt ?? block.createdAt) >= activeTurnStartedAt
            ))
        if (activeTurnStart >= 0) {
            limit = activeTurnStart
        } else if (activeTurnStartedAt === null) {
            return null
        } else {
            const firstActiveBlock = assigned.findIndex(({ block }) => (
                (block.invokedAt ?? block.createdAt) >= activeTurnStartedAt
            ))
            if (firstActiveBlock >= 0) {
                limit = firstActiveBlock
            }
        }
    }

    let candidate: string | null = null
    let previousRole: ReturnType<typeof visibleBlockRole> | null = null
    for (let index = 0; index < limit; index += 1) {
        const { block, threadMessageId } = assigned[index]
        const role = visibleBlockRole(block)
        if (
            (role === 'user' && block.invokedAt != null)
            || (role === 'assistant' && previousRole !== 'assistant')
        ) {
            candidate = threadMessageId
        }
        previousRole = role
    }
    return candidate
}

function getAssistantBlockSignatures(blocks: readonly VisibleChatBlock[]): string[] {
    return blocks
        .filter((block) => visibleBlockRole(block) === 'assistant')
        .map((block) => {
            const text = 'text' in block ? block.text : ''
            const toolCount = block.kind === 'tool-group' ? block.tools.length : 0
            const textMarker = text.length <= 64 ? text : `${text.length}:${text.slice(-32)}`
            return `${block.id}:${getBlockPresentationTimestamp(block)}:${textMarker}:${toolCount}`
        })
}

function haveSameAssistantBlockSignatures(
    first: readonly string[],
    second: readonly string[]
): boolean {
    return first.length === second.length
        && first.every((value, index) => value === second[index])
}

function isOlderAssistantHistoryPrepended(
    current: readonly string[],
    baseline: readonly string[]
): boolean {
    if (baseline.length === 0 || current.length <= baseline.length) return false
    const suffixStart = current.length - baseline.length
    return baseline.every((value, index) => current[suffixStart + index] === value)
}

function containsActiveAssistantOutput(
    blocks: readonly VisibleChatBlock[],
    activeTurnStartedAt: number | null
): boolean {
    return activeTurnStartedAt !== null
        && blocks.some((block) => (
            visibleBlockRole(block) === 'assistant'
            && getBlockPresentationTimestamp(block) >= activeTurnStartedAt
        ))
}

/** HAPI-injected notices (job wakes) must not render as operator input. */
function isSystemNoteMeta(meta: unknown): boolean {
    if (!meta || typeof meta !== 'object') return false
    return (meta as { sentFrom?: unknown }).sentFrom === 'hapi-system'
}

function toThreadMessageLike(
    block: VisibleChatBlock,
    threadMessageId: string,
    timestamp: number
): ThreadMessageLike {
    if (block.kind === 'user-text') {
        return {
            role: 'user',
            id: threadMessageId,
            createdAt: new Date(timestamp),
            content: [createTextMessagePart(block, block.text)],
            metadata: {
                custom: {
                    kind: 'user',
                    status: block.status,
                    localId: block.localId,
                    sourceMessageId: block.id,
                    isTranscriptEcho: isObject(block.meta) && block.meta.isTranscriptEcho === true,
                    originalText: block.originalText,
                    attachments: block.attachments,
                    invokedAt: block.invokedAt,
                    steered: block.steered,
                    ...(isObject(block.meta) && typeof block.meta.translatedFrom === 'string'
                        ? { translatedFrom: block.meta.translatedFrom }
                        : {}),
                    ...(isObject(block.meta) && block.meta.translationFailed === true
                        ? { translationFailed: true }
                        : {}),
                    ...(isSystemNoteMeta(block.meta) ? { kind: 'system-note' as const } : {})
                } satisfies HappyChatMessageMetadata
            }
        }
    }

    if (block.kind === 'agent-text') {
        return {
            role: 'assistant',
            id: threadMessageId,
            createdAt: new Date(timestamp),
            content: [createTextMessagePart(block, block.text, threadMessageId)],
            metadata: {
                custom: {
                    kind: 'assistant',
                    invokedAt: block.invokedAt,
                    durationMs: block.durationMs,
                    usage: block.usage,
                    model: block.model
                } satisfies HappyChatMessageMetadata
            }
        }
    }

    if (block.kind === 'generated-image') {
        return {
            role: 'assistant',
            id: threadMessageId,
            createdAt: new Date(timestamp),
            content: [{
                type: 'tool-call',
                toolCallId: block.id,
                toolName: 'GeneratedImage',
                argsText: '',
                artifact: block
            }],
            metadata: {
                custom: {
                    kind: 'tool',
                    toolCallId: block.id,
                    invokedAt: block.invokedAt ?? null
                } satisfies HappyChatMessageMetadata
            }
        }
    }

    if (block.kind === 'display-links') {
        return {
            role: 'assistant',
            id: threadMessageId,
            createdAt: new Date(timestamp),
            content: [{
                type: 'tool-call',
                toolCallId: block.id,
                toolName: 'DisplayLinks',
                argsText: '',
                artifact: block
            }],
            metadata: {
                custom: {
                    kind: 'tool',
                    toolCallId: block.id,
                    invokedAt: block.invokedAt ?? null
                } satisfies HappyChatMessageMetadata
            }
        }
    }

    if (block.kind === 'agent-reasoning') {
        return {
            role: 'assistant',
            id: threadMessageId,
            createdAt: new Date(timestamp),
            content: [createReasoningMessagePart(block, block.text, threadMessageId)],
            metadata: {
                custom: {
                    kind: 'assistant',
                    invokedAt: block.invokedAt,
                    durationMs: block.durationMs,
                    usage: block.usage,
                    model: block.model
                } satisfies HappyChatMessageMetadata
            }
        }
    }

    if (block.kind === 'codex-review') {
        return {
            role: 'assistant',
            id: threadMessageId,
            createdAt: new Date(timestamp),
            content: [createTextMessagePart(block, formatCodexReviewText(block.review))],
            metadata: {
                custom: {
                    kind: 'codex-review',
                    invokedAt: block.invokedAt,
                    durationMs: block.durationMs,
                    usage: block.usage,
                    model: block.model,
                    review: block.review
                } satisfies HappyChatMessageMetadata
            }
        }
    }

    if (block.kind === 'agent-event') {
        // Pi compaction summaries carry a real payload; surface them as a
        // dedicated system message so the chat can render an independent
        // block instead of a small status line.
        if (block.event.type === 'compact-summary' && typeof block.event.summary === 'string') {
            return {
                role: 'system',
                id: threadMessageId,
                createdAt: new Date(timestamp),
                content: [{ type: 'text', text: block.event.summary }],
                metadata: {
                    custom: {
                        kind: 'compact-summary',
                        event: block.event,
                        invokedAt: block.invokedAt,
                        model: block.model
                    } satisfies HappyChatMessageMetadata
                }
            }
        }
        return {
            role: 'system',
            id: threadMessageId,
            createdAt: new Date(timestamp),
            content: [createTextMessagePart(block, renderEventLabel(block.event))],
            metadata: {
                custom: {
                    kind: 'event',
                    event: block.event,
                    invokedAt: block.invokedAt,
                    model: block.model
                } satisfies HappyChatMessageMetadata
            }
        }
    }

    if (block.kind === 'cli-output') {
        return {
            role: block.source === 'user' ? 'user' : 'assistant',
            id: threadMessageId,
            createdAt: new Date(timestamp),
            content: [createTextMessagePart(block, block.text)],
            metadata: {
                custom: {
                    kind: 'cli-output',
                    source: block.source,
                    invokedAt: block.invokedAt,
                    durationMs: block.durationMs,
                    usage: block.usage,
                    model: block.model
                } satisfies HappyChatMessageMetadata
            }
        }
    }

    if (block.kind === 'tool-group') {
        const groupBlock: ToolGroupBlock = block
        return {
            role: 'assistant',
            id: threadMessageId,
            createdAt: new Date(timestamp),
            content: [{
                type: 'tool-call',
                toolCallId: groupBlock.id,
                toolName: 'ToolGroup',
                argsText: '',
                artifact: groupBlock
            }],
            metadata: {
                custom: {
                    kind: 'tool',
                    toolCallId: groupBlock.id,
                    invokedAt: groupBlock.invokedAt ?? null
                } satisfies HappyChatMessageMetadata
            }
        }
    }

    const toolBlock: ToolCallBlock = block
    const inputText = safeStringify(toolBlock.tool.input)

    return {
        role: 'assistant',
        id: threadMessageId,
        createdAt: new Date(timestamp),
        content: [{
            type: 'tool-call',
            toolCallId: toolBlock.id,
            toolName: toolBlock.tool.name,
            argsText: inputText,
            result: toolBlock.tool.result,
            isError: toolBlock.tool.state === 'error',
            artifact: toolBlock
        }],
        metadata: {
            custom: {
                kind: 'tool',
                toolCallId: toolBlock.id,
                invokedAt: toolBlock.invokedAt,
                durationMs: toolBlock.durationMs,
                usage: toolBlock.usage,
                model: toolBlock.model
            } satisfies HappyChatMessageMetadata
        }
    }
}

type TextMessagePart = { type: 'text'; text: string }

function getTextFromParts(parts: readonly { type: string }[] | undefined): string {
    if (!parts) return ''

    return parts
        .filter((part): part is TextMessagePart => part.type === 'text' && typeof (part as TextMessagePart).text === 'string')
        .map((part) => part.text)
        .join('\n')
        .trim()
}

type ExtractedAttachmentMetadata = { __attachmentMetadata: AttachmentMetadata }

function isAttachmentMetadataJson(text: string): ExtractedAttachmentMetadata | null {
    try {
        const parsed = JSON.parse(text) as unknown
        if (parsed && typeof parsed === 'object' && '__attachmentMetadata' in parsed) {
            return parsed as ExtractedAttachmentMetadata
        }
        return null
    } catch {
        return null
    }
}

function extractMessageContent(message: AppendMessage): { text: string; attachments: AttachmentMetadata[] } {
    if (message.role !== 'user') return { text: '', attachments: [] }

    // Extract attachments from attachment content
    const attachments: AttachmentMetadata[] = []
    const otherAttachmentTexts: string[] = []

    const attachmentParts = message.attachments?.flatMap((attachment) => attachment.content ?? []) ?? []
    for (const part of attachmentParts) {
        if (part.type === 'text' && typeof (part as TextMessagePart).text === 'string') {
            const textPart = part as TextMessagePart
            const extracted = isAttachmentMetadataJson(textPart.text)
            if (extracted) {
                attachments.push(extracted.__attachmentMetadata)
            } else {
                otherAttachmentTexts.push(textPart.text)
            }
        }
    }

    const contentText = getTextFromParts(message.content)
    const text = [otherAttachmentTexts.join('\n'), contentText]
        .filter((value) => value.length > 0)
        .join('\n\n')
        .trim()

    return { text, attachments }
}

export function useHappyRuntime(props: {
    session: Session
    blocks: readonly VisibleChatBlock[]
    messagesVersion: number
    historyVersion: number
    viewMode?: 'tail' | 'history'
    isSyncingTail?: boolean
    isLoadingMore?: boolean
    isSending: boolean
    isRunning?: boolean
    onSendMessage: (
        text: string,
        attachments?: AttachmentMetadata[],
        scheduledAt?: number | null,
        intent?: ComposerSendIntent,
    ) => void
    attachmentOrderRef?: React.MutableRefObject<string[]>
    onAbort: () => Promise<void>
    attachmentAdapter?: AttachmentAdapter
    allowSendWhenInactive?: boolean
    pendingScheduleRef?: React.RefObject<PendingSchedule | null>
    /**
     * Shared one-shot ref with HappyComposer. The composer marks the next
     * `api.composer().send()`; this adapter consumes and resets the mark as
     * soon as assistant-ui emits the corresponding AppendMessage.
     */
    pendingSendIntentRef?: React.MutableRefObject<ComposerSendIntent>
}) {
    const isRunning = props.isRunning ?? props.session.thinking
    const activeTurnStartedAt = props.session.activeTurnStartedAt ?? null
    const hydratingWindow = props.viewMode === 'history'
        || props.isSyncingTail === true
        || props.isLoadingMore === true
    const assistantBlockSignatures = useMemo(
        () => getAssistantBlockSignatures(props.blocks),
        [props.blocks]
    )
    const hasActiveAssistantOutput = containsActiveAssistantOutput(props.blocks, activeTurnStartedAt)
    const awaitingInitialSnapshot = isRunning && props.blocks.length === 0
    const runningHandoffRef = useRef({
        sessionId: props.session.id,
        wasRunning: isRunning,
        historyVersion: props.historyVersion,
        assistantBlockSignatures: isRunning ? assistantBlockSignatures : null,
        awaitingExistingRunHydration: awaitingInitialSnapshot,
        wasHydratingWindow: hydratingWindow,
        // A running session can mount before its first message page arrives.
        // Treat that first non-empty snapshot as hydration, not as new stream
        // output, so a resumed reasoning part cannot start from an empty view.
        hasObservedAssistantBlocks: !isRunning || !awaitingInitialSnapshot
    })
    // assistant-ui derives the last message's status from the thread-level
    // isRunning flag. On a send, that flag can become true before the new
    // assistant block is visible, so keep the previous materialized response
    // complete until the block list proves that the new turn has produced
    // output. Reset the baseline when the viewed session changes so switching
    // from one running session to another gets the same protection.
    const runningHandoff = runningHandoffRef.current
    if (runningHandoff.sessionId !== props.session.id) {
        runningHandoff.sessionId = props.session.id
        runningHandoff.wasRunning = isRunning
        runningHandoff.historyVersion = props.historyVersion
        runningHandoff.assistantBlockSignatures = isRunning ? assistantBlockSignatures : null
        runningHandoff.awaitingExistingRunHydration = awaitingInitialSnapshot
        runningHandoff.wasHydratingWindow = hydratingWindow
        runningHandoff.hasObservedAssistantBlocks = !isRunning || !awaitingInitialSnapshot
    } else if (!isRunning) {
        runningHandoff.historyVersion = props.historyVersion
        runningHandoff.assistantBlockSignatures = null
        runningHandoff.awaitingExistingRunHydration = false
    } else if (!runningHandoff.wasRunning) {
        runningHandoff.historyVersion = props.historyVersion
        runningHandoff.assistantBlockSignatures = hasActiveAssistantOutput
            ? null
            : assistantBlockSignatures
        runningHandoff.awaitingExistingRunHydration = false
        runningHandoff.hasObservedAssistantBlocks = props.blocks.length > 0
    } else if (runningHandoff.historyVersion !== props.historyVersion) {
        // A bounded older-history prepend can drop the previous tail, so the
        // new signature list is not necessarily a suffix of the old one.
        runningHandoff.historyVersion = props.historyVersion
        if (runningHandoff.assistantBlockSignatures !== null) {
            runningHandoff.assistantBlockSignatures = assistantBlockSignatures
            runningHandoff.hasObservedAssistantBlocks = props.blocks.length > 0
        }
    } else if (hydratingWindow || runningHandoff.wasHydratingWindow) {
        if (runningHandoff.assistantBlockSignatures !== null) {
            runningHandoff.assistantBlockSignatures = assistantBlockSignatures
            runningHandoff.hasObservedAssistantBlocks = props.blocks.length > 0
        }
    } else if (!runningHandoff.hasObservedAssistantBlocks && props.blocks.length > 0) {
        runningHandoff.assistantBlockSignatures = (
            runningHandoff.awaitingExistingRunHydration || !hasActiveAssistantOutput
        )
            ? assistantBlockSignatures
            : null
        runningHandoff.awaitingExistingRunHydration = false
        runningHandoff.hasObservedAssistantBlocks = true
    } else if (
        runningHandoff.assistantBlockSignatures !== null
        && !haveSameAssistantBlockSignatures(
            runningHandoff.assistantBlockSignatures,
            assistantBlockSignatures
        )
    ) {
        if (isOlderAssistantHistoryPrepended(
            assistantBlockSignatures,
            runningHandoff.assistantBlockSignatures
        )) {
            runningHandoff.assistantBlockSignatures = assistantBlockSignatures
        } else {
            runningHandoff.assistantBlockSignatures = null
        }
    }
    runningHandoff.wasRunning = isRunning
    runningHandoff.wasHydratingWindow = hydratingWindow

    const waitingForAssistantOutput = isRunning
        && runningHandoff.assistantBlockSignatures !== null
        && haveSameAssistantBlockSignatures(
            runningHandoff.assistantBlockSignatures,
            assistantBlockSignatures
        )
    const isRunningForMessages = isRunning && !waitingForAssistantOutput

    // Compute response-group derived values once per block list so the
    // wrapper assignment below can carry them on each block's wrapper. The
    // aggregate is keyed by the group's first visible block id. The cache
    // keeps one source-id array instance per unchanged group so the wrapper
    // reuse check compares arrays by identity instead of rescanning their
    // entries for every block in the group.
    const groupSourceIdsCacheRef = useRef(new WeakMap<VisibleChatBlock, string[]>())
    const sourceMessageIdsByBlock = useMemo(
        () => buildSourceMessageIdsByBlock(props.blocks, groupSourceIdsCacheRef.current),
        [props.blocks]
    )

    const aggregates = useMemo(
        () => aggregateResponseGroups(props.blocks),
        [props.blocks]
    )
    const responseGroupTimestamps = useMemo(
        () => getResponseGroupTimestamps(props.blocks),
        [props.blocks]
    )

    const threadIdWrapperCacheRef = useRef(
        new WeakMap<VisibleChatBlock, BlockWithThreadMessageId>()
    )
    const blocksWithThreadIds = useMemo(
        () => assignThreadMessageIdsWithStableWrappers(
            props.blocks,
            threadIdWrapperCacheRef.current,
            { aggregates, responseGroupTimestamps, sourceMessageIdsByBlock }
        ),
        [props.blocks, aggregates, responseGroupTimestamps, sourceMessageIdsByBlock]
    )

    // The converter is a pure function of its wrapper: response-group
    // derived values (final group timestamp, aggregate, merged source ids)
    // are computed per block list and carried on the wrapper, and a wrapper
    // is replaced whenever any of them changes. Keeping the callback
    // identity stable lets assistant-ui reuse converted results for
    // untouched rows while rows whose derived values changed are
    // reconverted with fresh data.
    const convertBlock = useCallback(
        ({ block, threadMessageId, groupTimestamp, aggregate, sourceMessageIds }: BlockWithThreadMessageId): ThreadMessageLike => {
            const message = toThreadMessageLike(block, threadMessageId, groupTimestamp)
            if (!aggregate && (!sourceMessageIds || sourceMessageIds.length === 0)) return message
            const existing = message.metadata?.custom as HappyChatMessageMetadata | undefined
            return {
                ...message,
                metadata: {
                    ...message.metadata,
                    custom: {
                        ...(existing ?? { kind: 'assistant' }),
                        ...(aggregate ? {
                            usage: aggregate.usage,
                            model: aggregate.model,
                            invokedAt: aggregate.invokedAt,
                            durationMs: aggregate.durationMs,
                            turnCount: aggregate.turnCount,
                            roundSummary: aggregate.roundSummary
                        } : {}),
                        ...(sourceMessageIds && sourceMessageIds.length > 0 ? { sourceMessageIds } : {})
                    } satisfies HappyChatMessageMetadata
                }
            }
        },
        []
    )

    // Use cached message converter for performance optimization
    // This prevents re-converting all messages on every render
    const convertedMessages = useExternalMessageConverter<BlockWithThreadMessageId>({
        callback: convertBlock,
        messages: blocksWithThreadIds,
        isRunning: isRunningForMessages,
    })

    const onNew = useCallback(async (message: AppendMessage) => {
        const intent = consumeComposerSendIntent(props.pendingSendIntentRef)
        // Reset before any early return so an empty submission, extraction
        // failure, or downstream exception cannot leak an explicit queue
        // gesture into the next ordinary send.
        const { text, attachments } = extractMessageContent(message)
        const orderedAttachments = orderItemsById(
            attachments,
            props.attachmentOrderRef?.current ?? [],
        )
        if (!text && orderedAttachments.length === 0) return
        // Resolve pendingSchedule at send time (Date.now()) so preset-type schedules
        // ("5 minutes from now") are relative to the actual send action, not the
        // moment the user clicked the preset button.
        const sendNow = Date.now()
        const scheduledAt = resolvePendingSchedule(props.pendingScheduleRef?.current ?? null, sendNow)
        props.onSendMessage(
            text,
            orderedAttachments.length > 0 ? orderedAttachments : undefined,
            scheduledAt,
            intent,
        )
    }, [props.attachmentOrderRef, props.onSendMessage, props.pendingScheduleRef, props.pendingSendIntentRef])

    const onCancel = useCallback(async () => {
        await props.onAbort()
    }, [props.onAbort])

    const previousCards = useRef<AssistantCards | null>(null)
    const cards = useMemo(
        () => reconcileAssistantCards(blocksWithThreadIds, previousCards.current),
        [blocksWithThreadIds]
    )
    useLayoutEffect(() => { previousCards.current = cards }, [cards])

    const extras = useMemo<HappyRuntimeExtras>(() => ({
        cardKeys: cards.cardKeys,
        fragments: cards.fragments,
        messagesVersion: props.messagesVersion,
        historyVersion: props.historyVersion
    }), [cards, props.messagesVersion, props.historyVersion])

    // Memoize the adapter to avoid recreating on every render
    // useExternalStoreRuntime may use adapter identity for subscriptions
    const adapter = useMemo(() => ({
        isDisabled: props.isSending || (!props.session.active && !props.allowSendWhenInactive),
        isRunning,
        messages: convertedMessages,
        extras,
        onNew,
        onCancel,
        adapters: props.attachmentAdapter ? { attachments: props.attachmentAdapter } : undefined,
        unstable_capabilities: { copy: true }
    }), [
        props.session.active,
        props.isSending,
        props.allowSendWhenInactive,
        isRunning,
        convertedMessages,
        extras,
        onNew,
        onCancel,
        props.attachmentAdapter
    ])

    // Note: pendingScheduleRef is intentionally not in the deps above.
    // The ref is read at send time inside onNew (not at render time), so changes
    // to pendingSchedule do not need to invalidate the adapter or re-run onNew.

    return useExternalStoreRuntime(adapter)
}
