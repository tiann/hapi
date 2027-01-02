import { focusQuestionAnswer } from '@/lib/focusQuestionAnswer'
import { useSelectedSessionSeen } from '@/hooks/useSelectedSessionSeen'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ThreadPrimitive, unstable_useThreadMessageIds, useAuiState } from '@assistant-ui/react'
import type { ComponentProps } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { ApiClient } from '@/api/client'
import type { HappyRuntimeExtras } from '@/lib/assistant-runtime'
import type { Session, SessionContentMatch, SessionMetadataSummary } from '@/types/api'
import type { ConversationOutlineItem } from '@/chat/outline'
import {
    findConversationMessageAnchor,
    findConversationMessageTextRange
} from '@/chat/outline'
import { formatMessageTimestampTitle, formatOutlineTimestamp } from '@/chat/presentation'
import {
    HappyChatProvider,
    type HappyChatContextValue,
    type OlderHistoryLoadResult
} from '@/components/AssistantChat/context'
import { LiveText } from '@/components/AssistantChat/LiveText'
import { HappyAssistantMessage } from '@/components/AssistantChat/messages/AssistantMessage'
import { HappyUserMessage } from '@/components/AssistantChat/messages/UserMessage'
import { HappySystemMessage } from '@/components/AssistantChat/messages/SystemMessage'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/Spinner'
import { getToolCardDisplayPresentation, useToolCardDisplayMode } from '@/hooks/useToolCardDisplayMode'
import { useTranslation } from '@/lib/use-translation'
import { CloseIcon } from '@/components/icons'
import { ShareTurnDialog } from '@/components/AssistantChat/ShareTurnDialog'
import { getSessionModelLabel } from '@/lib/sessionModelLabel'
import { getSessionTitle } from '@/lib/sessionTitle'
import { isFastServiceTier } from '@/components/AssistantChat/codexFastMode'
import type { OlderLoadOutcome } from '@/lib/message-window-store'
import { useSessionHeaderMetadata } from '@/hooks/useSessionHeaderMetadata'
import { useMachines } from '@/hooks/queries/useMachines'
import { useMachineLabels } from '@/hooks/useMachineLabels'
import { resolveSessionHeaderMachineLabel } from '@/components/SessionHeader'
import { getSessionProjectLabel, getSessionProjectPath } from '@/lib/sessionProjectLabel'
import { formatAbsoluteDateTime, formatRelativeTime } from '@/lib/relativeTime'
import { formatSessionHeaderTimestamp } from '@/lib/sessionHeaderTimestamp'
import { consumeCodeWrapScroll } from '@/lib/code-wrap-scroll'
import { getShareTurnReasoningLabel, selectShareTurnMetadata } from '@/lib/shareTurnMetadata'
import { useTransientScrollbar } from '@/hooks/useTransientScrollbar'
import { queryKeys } from '@/lib/query-keys'
import { useSessionInputTranslation } from '@/hooks/useSessionInputTranslation'
import { useMinuteTick } from '@/hooks/useMinuteTick'
import { matchesSearchQuery } from '@hapi/protocol'

type ScrollAnchor = {
    id: string
    topOffset: number
    /** Other messages on screen, for when the row itself is renamed. */
    fallbacks?: ScrollAnchor[]
    /** Last message that starts at or above the top edge of the viewport. */
    messageId?: string | null
    /** Offset of a reasoning part inside its nested scroller. */
    nestedTopOffset?: number
}

type PrependAnchorMetrics = {
    bottomOffset: number
    height: number
}

type PendingScrollRestore = {
    runId: number
    anchor: ScrollAnchor | null
    prependFirstCardMetrics: PrependAnchorMetrics | null
    scrollTop: number
    scrollHeight: number
    targetHistoryVersion: number | null
    preserveTail: boolean
}

type HistoryLoadSource = 'coverage' | 'user' | 'consumer'
type PullToLoadState = 'idle' | 'pulling' | 'ready'

type HistoryLoaderState = {
    runId: number
    phase: 'idle' | 'loading' | 'backoff' | 'awaiting-render'
    source: HistoryLoadSource | null
    failureCount: number
    autoPaused: boolean
}

type SearchTargetPhase = 'idle' | 'loading' | 'waiting-runtime' | 'waiting-render' | 'complete' | 'failed'

type ShareTurnState = {
    id: number
    snapshots: ShareTurnSnapshot[]
    sourceContentWidth: number | null
} | null

type ShareTurnSnapshot = {
    html: string
    text: string
    role?: 'user' | 'assistant'
}

type ChatCallback = (...args: never[]) => unknown

type StableChatCallbacks<T extends Record<string, ChatCallback | undefined>> = {
    [K in keyof T]: NonNullable<T[K]>
}

/** Keep wrapper identity stable and forward each call to the latest handler. */
export function useStableChatCallbacks<T extends Record<string, ChatCallback | undefined>>(
    callbacks: T
): StableChatCallbacks<T> {
    const latestRef = useRef(callbacks)
    latestRef.current = callbacks
    const wrappersRef = useRef<StableChatCallbacks<T> | null>(null)
    if (!wrappersRef.current) {
        const wrappers: Record<string, ChatCallback> = {}
        for (const key of Object.keys(callbacks)) {
            wrappers[key] = (...args: never[]) => {
                const handler = latestRef.current[key] as ChatCallback | undefined
                return handler ? handler(...args) : undefined
            }
        }
        wrappersRef.current = wrappers as StableChatCallbacks<T>
    }
    return wrappersRef.current
}

export function isNestedScrollEvent(event: Event): boolean {
    const target = event.target
    const element = typeof Element !== 'undefined' && target instanceof Element
        ? target
        : typeof Node !== 'undefined' && target instanceof Node
            ? target.parentElement
            : null
    return element?.closest('[data-hapi-nested-scroll="true"]') != null
}

function findNearestMessageElement(content: HTMLElement, clientY?: number): HTMLElement | null {
    const messages = Array.from(content.querySelectorAll('.happy-thread-messages > [id]'))
        .filter((element): element is HTMLElement => element instanceof HTMLElement)
    if (messages.length === 0) return null
    if (typeof clientY !== 'number' || !Number.isFinite(clientY)) {
        return messages[messages.length - 1] ?? null
    }

    let best: HTMLElement | null = null
    let bestDistance = Number.POSITIVE_INFINITY
    for (const message of messages) {
        const rect = message.getBoundingClientRect()
        const distance = clientY < rect.top
            ? rect.top - clientY
            : clientY > rect.bottom
                ? clientY - rect.bottom
                : 0
        if (distance < bestDistance) {
            best = message
            bestDistance = distance
        }
    }
    return best
}

export function prependMissingUserSnapshot(
    snapshots: ShareTurnSnapshot[],
    fallbackSnapshot?: ShareTurnSnapshot
): ShareTurnSnapshot[] {
    const hasUser = snapshots.some((snapshot) =>
        snapshot.role === 'user' || snapshot.html.includes('data-hapi-message-role="user"')
    )
    if (hasUser || fallbackSnapshot?.role !== 'user' || fallbackSnapshot.text.trim().length === 0) {
        return snapshots
    }
    return [fallbackSnapshot, ...snapshots]
}

const MESSAGE_ANCHOR_SELECTOR = '.happy-thread-messages > [id]'
const PAGING_ANCHOR_SELECTOR = [
    MESSAGE_ANCHOR_SELECTOR,
    '.happy-thread-messages [data-hapi-source-message-id]',
    '.happy-thread-messages [data-hapi-reasoning-source-id]'
].join(', ')
const SEARCH_TARGET_HIGHLIGHT_CLASS = 'hapi-message-search-target'
const PENDING_REQUEST_TARGET_HIGHLIGHT_CLASS = 'hapi-message-pending-target'
const SEARCH_TARGET_MATCH_ATTRIBUTE = 'data-hapi-source-search-match'
const SEARCH_TARGET_QUERY_RETRY_DELAY_MS = 75
const MAX_SEARCH_TARGET_QUERY_RETRIES = 80
const MAX_SEARCH_TARGET_CONTEXT_RETRIES = 3
const MAX_SEARCH_TARGET_RENDER_RETRIES = 120
// Longest wait for applied rows or a loaded context to render.
const OUTLINE_JUMP_WAIT_MS = MAX_SEARCH_TARGET_RENDER_RETRIES * SEARCH_TARGET_QUERY_RETRY_DELAY_MS
// Late layout (markdown, images) moves the target after the first scroll.
const OUTLINE_JUMP_REALIGN_DELAYS_MS = [250, 600, 1_200] as const
const MAX_QUESTION_FOCUS_RETRIES = 10
const SEARCH_TARGET_SCROLL_DELAYS_MS = [
    0, 16, 50, 120, 250, 500, 900, 1400, 2200, 3500, 5000, 7000,
    10_000, 15_000, 22_000, 30_000, 45_000
] as const
// Resume tail-following only once the user has actually reached the bottom.
// A wider proximity threshold makes a downward-reading user enter tail mode
// early; the next content/layout update then snaps the viewport to the end.
const AUTO_SCROLL_RESUME_THRESHOLD_PX = 1
const MANUAL_SCROLL_EPSILON_PX = 1
const INITIAL_SCROLL_SETTLE_MS = 1800
const INITIAL_SCROLL_SETTLE_DELAYS_MS = [0, 16, 50, 120, 250, 500, 900, 1400, 1800] as const
const HISTORY_PRELOAD_MARGIN_PX = 200
// Scrolling can stop a few pixels short of the exact bottom, so a window with
// newer rows asks for its next page this close to the end.
const FORWARD_PAGE_TRIGGER_PX = 4
// Overflow up to this is rounding: the window still cannot be scrolled.
const SHORT_WINDOW_SLACK_PX = 2
// A viewport that lands on the end of a trimmed window is parked this far off
// the bottom. It must stay above the trigger: restoring the position after
// "Load earlier" would otherwise page forward again on its own.
const TRIMMED_WINDOW_BOTTOM_GAP_PX = 8
// Bounded backoff for the same logical history load. A failed page leaves the
// viewport geometry unchanged, so no new scroll/resize signal is guaranteed.
const COVERAGE_FAILURE_RETRY_DELAY_MS = 1000
const MAX_COVERAGE_LOAD_RETRIES = 3
const FORWARD_PAGE_RETRY_DELAY_MS = 250
const MAX_FORWARD_PAGE_RETRIES = 3
// Show feedback early, but require a deliberate pull before release loads.
const TOP_PULL_FEEDBACK_PX = 16
const TOP_PULL_TRIGGER_PX = 64
// Silence between wheel events that marks the end of one upward gesture.
// Trackpads emit a burst per swipe; one signal is enough to restart a paused
// run after its bounded retry budget is exhausted.
const WHEEL_GESTURE_GAP_MS = 250
const POINTER_CANCEL_INTENT_WINDOW_MS = 750
const UPWARD_SCROLL_KEYS = new Set(['ArrowUp', 'PageUp', 'Home'])
const DOWNWARD_SCROLL_KEYS = new Set(['ArrowDown', 'PageDown', 'End', ' '])
// Finger travel that tells a swipe from a tap.
const FORWARD_SWIPE_PX = 16

export function getPullToLoadState(distancePx: number): PullToLoadState {
    if (distancePx >= TOP_PULL_TRIGGER_PX) {
        return 'ready'
    }
    if (distancePx >= TOP_PULL_FEEDBACK_PX) {
        return 'pulling'
    }
    return 'idle'
}

type ScrollIntent = {
    distanceFromBottom: number
    isNearBottom: boolean
    isScrollingUp: boolean
    isScrollingDown: boolean
}

export function getScrollIntent(params: {
    scrollTop: number
    scrollHeight: number
    clientHeight: number
    previousScrollTop: number
    thresholdPx?: number
}): ScrollIntent {
    const thresholdPx = params.thresholdPx ?? AUTO_SCROLL_RESUME_THRESHOLD_PX
    const distanceFromBottom = params.scrollHeight - params.scrollTop - params.clientHeight
    return {
        distanceFromBottom,
        isNearBottom: distanceFromBottom <= thresholdPx,
        isScrollingUp: params.scrollTop < params.previousScrollTop - MANUAL_SCROLL_EPSILON_PX,
        isScrollingDown: params.scrollTop > params.previousScrollTop + MANUAL_SCROLL_EPSILON_PX
    }
}

export function shouldShowScrollToBottomButton(intent: ScrollIntent): boolean {
    return !intent.isNearBottom
}

export function getScrollToBottomButtonVisibility(
    _wasVisible: boolean,
    intent: ScrollIntent
): boolean {
    return shouldShowScrollToBottomButton(intent)
}

export function shouldRenderScrollToBottomButton(
    isVisible: boolean,
    unseenCount: number
): boolean {
    return isVisible && unseenCount === 0
}

export function shouldCancelInitialScrollSettling(
    intent: ScrollIntent,
    hasExplicitUpwardIntent: boolean
): boolean {
    return hasExplicitUpwardIntent
        && intent.isScrollingUp
        && intent.distanceFromBottom > MANUAL_SCROLL_EPSILON_PX
}

/**
 * Recover the raw message id behind a scroll anchor so the store can protect
 * that row from trimming.
 *
 * Parsing the rendered DOM id is not enough: a streamed Pi assistant card
 * carries its *stream* id there, while the store matches canonical
 * `message.id` / `localId`. Prefer the source metadata the renderer already
 * emits, and fall back to the id only for kinds that embed a raw id.
 */
export function anchorMessageIdFromAnchor(anchor: ScrollAnchor | null): string | null {
    if (!anchor) return null
    // A row names a whole reply, whose first part can be far above the reader.
    if (anchor.messageId) return anchor.messageId

    const element = document.getElementById(anchor.id)
    if (element) {
        const own = element
            .closest('[data-hapi-source-message-id]')
            ?.getAttribute('data-hapi-source-message-id')
        if (own) return own

        for (const attribute of ['data-hapi-source-part-message-ids', 'data-hapi-source-message-ids']) {
            const ids = element.closest(`[${attribute}]`)?.getAttribute(attribute)
            const first = ids?.split(/\s+/).filter(Boolean)[0]
            if (first) return first
        }
    }

    const withoutPrefix = anchor.id.replace(/^hapi-message-/, '')
    const parts = withoutPrefix.split(':')
    return parts.length > 1 ? parts[1]! : null
}

export function captureScrollAnchor(viewport: HTMLElement, preferredId?: string | null): ScrollAnchor | null {
    const viewportRect = viewport.getBoundingClientRect()
    const preferred = preferredId ? document.getElementById(preferredId) : null
    if (preferred && viewport.contains(preferred) && preferred.matches(MESSAGE_ANCHOR_SELECTOR)) {
        const rect = preferred.getBoundingClientRect()
        // Message roots are non-overlapping flex-column rows. A row spanning
        // the viewport's top edge is therefore still the first visible row.
        if (rect.top <= viewportRect.top && rect.bottom > viewportRect.top && rect.top < viewportRect.bottom) {
            return { id: preferred.id, topOffset: rect.top - viewportRect.top }
        }
    }
    const messages = Array.from(viewport.querySelectorAll<HTMLElement>(MESSAGE_ANCHOR_SELECTOR))
    for (const message of messages) {
        const rect = message.getBoundingClientRect()
        if (rect.bottom > viewportRect.top && rect.top < viewportRect.bottom) {
            return {
                id: message.id,
                topOffset: rect.top - viewportRect.top
            }
        }
    }
    return null
}

/** Search marks carry a source id but follow the search, not paging. */
function isSearchMarkElement(element: HTMLElement): boolean {
    return element.hasAttribute(SEARCH_TARGET_MATCH_ATTRIBUTE)
}

/**
 * One element a paging anchor can attach to, in document order: a row, keyed
 * by its DOM id, or a rendered part of a stored message. One stored message
 * can render several parts with the same source id, so a part's key is built
 * from its kind (reasoning or not), its source id and its occurrence among
 * the parts with the same kind and id — capture and restore both derive it
 * from this one list, and a key is never a DOM id. Search marks are left out:
 * they come and go with the search, not with paging.
 */
function listPagingAnchors(
    viewport: HTMLElement
): Array<{ element: HTMLElement; key: string; sourceId: string | null }> {
    const occurrences = new Map<string, number>()
    const anchors: Array<{ element: HTMLElement; key: string; sourceId: string | null }> = []
    for (const element of viewport.querySelectorAll<HTMLElement>(PAGING_ANCHOR_SELECTOR)) {
        if (isSearchMarkElement(element)) continue
        const sourceId = element.getAttribute('data-hapi-source-message-id')
            ?? element.getAttribute('data-hapi-reasoning-source-id')
            ?? null
        if (sourceId === null) {
            if (element.id) anchors.push({ element, key: element.id, sourceId: null })
            continue
        }
        const kind = element.hasAttribute('data-hapi-reasoning-source-id') ? 'reasoning' : 'text'
        const counted = `${kind}\u0000${sourceId}`
        const occurrence = occurrences.get(counted) ?? 0
        occurrences.set(counted, occurrence + 1)
        anchors.push({ element, key: `${counted}\u0000${occurrence}`, sourceId })
    }
    return anchors
}

/**
 * A collapsed reasoning wrapper hides its parts with `max-h-0 overflow-hidden`
 * and an open one can scroll them out of view, while `getBoundingClientRect`
 * still reports their full unclipped size. Only parts inside both visible
 * containers can say where the reader is, and a part scrolled above its panel
 * must be clipped to the panel's top so it cannot displace the visible text as
 * the trim boundary.
 */
function reasoningPartClipping(
    element: HTMLElement,
    rect: DOMRect
): { visible: boolean; clippedTop: number } {
    let clippedTop = rect.top
    let visible = true
    for (const selector of ['.aui-reasoning-group', '[data-hapi-nested-scroll]']) {
        const containerRect = element.closest(selector)?.getBoundingClientRect()
        if (!containerRect) continue
        clippedTop = Math.max(clippedTop, containerRect.top)
        if (visible && !(
            rect.top < containerRect.bottom
            && rect.bottom > containerRect.top
            && rect.left < containerRect.right
            && rect.right > containerRect.left
        )) visible = false
    }
    return { visible, clippedTop }
}

/**
 * A reply is one row named after its first loaded part, so a page that trims or
 * prepends parts of that reply renames the row. Keep every visible part and row
 * on screen too: they still say where the reader is. A tool group that starts
 * above the viewport comes after the rows inside it, because a page can grow it
 * above them. Reasoning parts go last among the fallbacks because their panel
 * can scroll independently of the chat.
 */
function capturePagingAnchor(viewport: HTMLElement): ScrollAnchor | null {
    const anchor = captureScrollAnchor(viewport)
    if (!anchor) return null
    const viewportRect = viewport.getBoundingClientRect()
    const fallbacks: ScrollAnchor[] = []
    const groupFallbacks: ScrollAnchor[] = []
    const reasoningFallbacks: ScrollAnchor[] = []
    let messageId: string | null = null
    for (const { element, key, sourceId } of listPagingAnchors(viewport)) {
        if (sourceId === null && key === anchor.id) continue
        const rect = element.getBoundingClientRect()
        const isReasoning = element.hasAttribute('data-hapi-reasoning-source-id')
        const { visible, clippedTop } = isReasoning
            ? reasoningPartClipping(element, rect)
            : { visible: true, clippedTop: rect.top }
        if (visible && rect.top >= viewportRect.bottom) break
        // Rows and tool cards are not named after a stored message. A hidden
        // part still bounds how much a page may trim, but a reasoning part is
        // clipped by its panel so parts scrolled out of sight inside a panel
        // below the viewport cannot replace the text being read.
        if (clippedTop <= viewportRect.top
            && sourceId !== null
            && !sourceId.startsWith('tool-call:')
            && !sourceId.startsWith('tool-group:')
        ) {
            messageId = sourceId
        }
        if (visible && rect.bottom > viewportRect.top) {
            const fallback: ScrollAnchor = { id: key, topOffset: rect.top - viewportRect.top }
            if (isReasoning) {
                const scroller = element.closest<HTMLElement>('[data-hapi-nested-scroll]')
                if (scroller) {
                    fallback.nestedTopOffset = rect.top - scroller.getBoundingClientRect().top
                }
            }
            const startsAbove = sourceId?.startsWith('tool-group:') && fallback.topOffset < 0
            const target = isReasoning ? reasoningFallbacks : startsAbove ? groupFallbacks : fallbacks
            target.push(fallback)
        }
    }
    return { ...anchor, fallbacks: [...fallbacks, ...groupFallbacks, ...reasoningFallbacks], messageId }
}

function capturePrependFirstCardMetrics(
    viewport: HTMLElement,
    anchor: ScrollAnchor | null
): PrependAnchorMetrics | null {
    const firstMessage = viewport.querySelector<HTMLElement>(MESSAGE_ANCHOR_SELECTOR)
    if (!anchor || !firstMessage || firstMessage.id !== anchor.id) {
        return null
    }
    const viewportRect = viewport.getBoundingClientRect()
    const rect = firstMessage.getBoundingClientRect()
    return {
        bottomOffset: rect.bottom - viewportRect.top,
        height: rect.height
    }
}

/** Move the position an older page restores to where the reader is now. */
function rebasePendingScroll(pending: PendingScrollRestore, viewport: HTMLElement): void {
    const anchor = capturePagingAnchor(viewport)
    pending.anchor = anchor
    pending.prependFirstCardMetrics = capturePrependFirstCardMetrics(viewport, anchor)
    pending.scrollTop = viewport.scrollTop
    pending.scrollHeight = viewport.scrollHeight
}

function restoreAnchorWith(
    viewport: HTMLElement,
    anchor: ScrollAnchor,
    resolve: (id: string) => HTMLElement | null
): boolean {
    const target = resolve(anchor.id)
    if (!target || !viewport.contains(target)) {
        // Restore each scrolled panel before the outer viewport: a
        // non-reasoning fallback can still restore the outer viewport while
        // the reader has a scrolled panel and answer text on screen together.
        for (const fallback of anchor.fallbacks ?? []) {
            if (fallback.nestedTopOffset === undefined) continue
            const part = resolve(fallback.id)
            if (!part || !viewport.contains(part)) continue
            const scroller = part.closest<HTMLElement>('[data-hapi-nested-scroll]')
            if (!scroller) continue
            scroller.scrollTop += (part.getBoundingClientRect().top - scroller.getBoundingClientRect().top)
                - fallback.nestedTopOffset
        }
        return anchor.fallbacks?.some((fallback) => restoreAnchorWith(viewport, fallback, resolve)) ?? false
    }
    const viewportRect = viewport.getBoundingClientRect()
    const targetRect = target.getBoundingClientRect()
    viewport.scrollTop += targetRect.top - viewportRect.top - anchor.topOffset
    return true
}

export function restoreScrollAnchor(viewport: HTMLElement, anchor: ScrollAnchor): boolean {
    // The row happy path keeps its direct DOM id lookup; the key map is built
    // from the same list the capture reads, at most once per restore, so a
    // fallback walk does not scan the document again per anchor.
    let byKey: Map<string, HTMLElement> | null = null
    const resolve = (id: string): HTMLElement | null => {
        const byDomId = document.getElementById(id)
        if (byDomId) return byDomId
        byKey ??= new Map(listPagingAnchors(viewport).map(({ key, element }) => [key, element]))
        return byKey.get(id) ?? null
    }
    return restoreAnchorWith(viewport, anchor, resolve)
}

function createSearchMatchMarkerElement(sourceMessageId: string | null): HTMLElement {
    const marker = document.createElement('mark')
    marker.className = SEARCH_TARGET_HIGHLIGHT_CLASS
    marker.setAttribute(SEARCH_TARGET_MATCH_ATTRIBUTE, 'true')
    if (sourceMessageId) {
        marker.setAttribute('data-hapi-source-message-id', sourceMessageId)
    }
    return marker
}

function getSearchMatchTextSegments(range: Range): Array<{ node: Text; start: number; end: number }> {
    const segments: Array<{ node: Text; start: number; end: number }> = []
    const root = range.commonAncestorContainer.nodeType === Node.TEXT_NODE
        ? range.commonAncestorContainer.parentNode
        : range.commonAncestorContainer
    if (!root) return segments

    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    let current: Node | null
    while ((current = walker.nextNode())) {
        const node = current as Text
        if (!range.intersectsNode(node)) continue
        const start = node === range.startContainer ? range.startOffset : 0
        const end = node === range.endContainer ? range.endOffset : node.data.length
        if (end > start) segments.push({ node, start, end })
    }
    return segments
}

function createSearchMatchMarker(range: Range, sourceMessageId: string | null): HTMLElement | null {
    const marker = createSearchMatchMarkerElement(sourceMessageId)

    try {
        range.surroundContents(marker)
        return marker
    } catch {
        // Markdown can split one logical match across several text nodes,
        // such as `KV <strong>Cache</strong>`. Wrapping the entire range then
        // throws because it would partially contain the strong element. Wrap
        // each intersecting text segment instead so the matched text remains
        // visibly highlighted without disturbing the markdown structure.
        const markers: HTMLElement[] = []
        for (const segment of getSearchMatchTextSegments(range)) {
            const segmentMarker = createSearchMatchMarkerElement(sourceMessageId)
            const segmentRange = document.createRange()
            segmentRange.setStart(segment.node, segment.start)
            segmentRange.setEnd(segment.node, segment.end)
            try {
                segmentRange.surroundContents(segmentMarker)
                markers.push(segmentMarker)
            } catch {
                // Continue with other text nodes; a class-only card fallback
                // below still keeps the target visibly identifiable.
            }
        }
        if (markers.length > 0) return markers[0]!

        const fallback = range.commonAncestorContainer instanceof HTMLElement
            ? range.commonAncestorContainer
            : range.commonAncestorContainer.parentElement
        fallback?.classList.add(SEARCH_TARGET_HIGHLIGHT_CLASS)
        return fallback
    }
}

function isAtForwardPageTrigger(viewport: HTMLElement): boolean {
    return viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= FORWARD_PAGE_TRIGGER_PX
}

function findScrollableAncestor(element: HTMLElement): HTMLElement | null {
    let current = element.parentElement
    while (current) {
        const overflowY = window.getComputedStyle(current).overflowY
        if (
            current.scrollHeight > current.clientHeight + 1
            && (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay')
        ) {
            return current
        }
        current = current.parentElement
    }
    return null
}

function scrollSearchTargetIntoView(target: HTMLElement, preferredViewport?: HTMLElement | null): void {
    const viewport = preferredViewport ?? findScrollableAncestor(target)
    if (!viewport) {
        target.scrollIntoView({ block: 'center', behavior: 'smooth' })
        return
    }

    const targetRect = target.getBoundingClientRect()
    const viewportRect = viewport.getBoundingClientRect()
    const targetCenter = (targetRect.top + targetRect.bottom) / 2
    const viewportCenter = (viewportRect.top + viewportRect.bottom) / 2
    const maxScrollTop = Math.max(0, viewport.scrollHeight - viewport.clientHeight)
    const nextScrollTop = Math.min(
        maxScrollTop,
        Math.max(0, viewport.scrollTop + targetCenter - viewportCenter)
    )
    viewport.scrollTo({ top: nextScrollTop, behavior: 'smooth' })
}

function removeSearchMatchMarker(marker: HTMLElement, target: HTMLElement): void {
    if (marker === target) {
        marker.classList.remove(SEARCH_TARGET_HIGHLIGHT_CLASS)
        return
    }

    const parent = marker.parentNode
    if (!parent) return
    while (marker.firstChild) {
        parent.insertBefore(marker.firstChild, marker)
    }
    marker.remove()
    parent.normalize()
}

export function shouldLoadOlderForViewport(params: {
    scrollHeight: number
    clientHeight: number
    viewportTop: number
    sentinelTop: number
    sentinelBottom: number
    preloadMarginPx?: number
}): boolean {
    const preloadMarginPx = params.preloadMarginPx ?? HISTORY_PRELOAD_MARGIN_PX
    if (params.scrollHeight <= params.clientHeight + 1) {
        return true
    }
    return params.sentinelBottom >= params.viewportTop - preloadMarginPx
        && params.sentinelTop <= params.viewportTop + preloadMarginPx
}

export function getHistoryCoverageRetryDelay(deadline: number, now: number): number {
    return Math.max(0, deadline - now) + 16
}

const SCROLL_TO_BOTTOM_BUTTON_CLASS = 'absolute bottom-0 right-2 z-10 h-6 w-6 rounded-full border-[var(--app-border)] bg-[var(--app-secondary-bg)] px-0 text-[var(--app-fg)] hover:bg-[var(--app-bg)]'

function ScrollToBottomButton(props: { onClick: () => void; count?: number }) {
    const { t } = useTranslation()
    const hasCount = typeof props.count === 'number'
    const label = hasCount
        ? `${t('misc.newMessage', { n: props.count! })} — ${t('misc.scrollToBottom')}`
        : t('misc.scrollToBottom')
    const buttonClass = hasCount
        ? 'absolute bottom-0 right-2 z-10 h-6 w-6 rounded-full border-[var(--app-button)] bg-[var(--app-button)] px-0 text-[var(--app-button-text)] hover:opacity-90'
        : SCROLL_TO_BOTTOM_BUTTON_CLASS

    return (
        <Button
            variant="outline"
            type="button"
            onClick={props.onClick}
            aria-label={label}
            title={label}
            className={buttonClass}
        >
            {hasCount ? (
                <span className="translate-y-px text-[10px] font-semibold leading-none tabular-nums" aria-hidden="true">
                    {props.count! > 99 ? '99+' : props.count}
                </span>
            ) : (
                <svg
                    className="h-4 w-4 translate-y-px"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2.5"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                >
                    <path d="m6 9 6 6 6-6" />
                </svg>
            )}
        </Button>
    )
}

function NewMessagesIndicator(props: { count: number; onClick: () => void }) {
    if (props.count === 0) {
        return null
    }
    return <ScrollToBottomButton count={props.count} onClick={props.onClick} />
}

function MessageSkeleton() {
    const { t } = useTranslation()
    const rows = [
        { align: 'end', width: 'w-2/3', height: 'h-10' },
        { align: 'start', width: 'w-3/4', height: 'h-12' },
        { align: 'end', width: 'w-1/2', height: 'h-9' },
        { align: 'start', width: 'w-5/6', height: 'h-14' }
    ]

    return (
        <div role="status" aria-live="polite">
            <span className="sr-only">{t('misc.loadingMessages')}</span>
            <div className="space-y-3 animate-pulse">
                {rows.map((row, index) => (
                    <div key={`skeleton-${index}`} className={row.align === 'end' ? 'flex justify-end' : 'flex justify-start'}>
                        <div className={`${row.height} ${row.width} rounded-xl bg-[var(--app-subtle-bg)]`} />
                    </div>
                ))}
            </div>
        </div>
    )
}

const THREAD_MESSAGE_COMPONENTS = {
    UserMessage: HappyUserMessage,
    AssistantMessage: HappyAssistantMessage,
    SystemMessage: HappySystemMessage
} as const

type ThreadMessageComponents = ComponentProps<typeof ThreadPrimitive.Unstable_MessageById>['components']

/**
 * Render messages by stable id instead of their current array index.
 *
 * Rewind can replace a non-empty transcript with an empty one in a single
 * external-runtime update. Index-based providers may then ask assistant-ui
 * for message 0 while its lookup table is already empty. Stable id providers
 * unmount removed rows without consulting a stale index.
 */
export function ThreadMessagesById({ components }: { components: ThreadMessageComponents }) {
    const messageIds = unstable_useThreadMessageIds()

    return (
        <>
            {messageIds.map((messageId) => (
                <ThreadPrimitive.Unstable_MessageById
                    key={messageId}
                    messageId={messageId}
                    components={components}
                />
            ))}
        </>
    )
}

export function ConversationOutlinePanel(props: {
    items: readonly ConversationOutlineItem[]
    hasMoreMessages: boolean
    isLoadingMoreMessages: boolean
    onLoadMore: () => void
    onSelect: (item: ConversationOutlineItem) => void
    onClose: () => void
}) {
    const { t, locale } = useTranslation()
    const [searchQuery, setSearchQuery] = useState('')
    const normalizedSearchQuery = searchQuery.trim()
    const filteredItems = useMemo(() => {
        if (normalizedSearchQuery.length === 0) {
            return props.items
        }
        return props.items.filter((item) => (
            matchesSearchQuery(item.label, normalizedSearchQuery)
        ))
    }, [normalizedSearchQuery, props.items])

    return (
        <aside
            className="absolute inset-y-0 right-0 z-30 flex w-full max-w-[24rem] flex-col bg-[var(--app-bg)] shadow-2xl sm:w-[24rem]"
            aria-label={t('session.outline.title')}
        >
            <div aria-hidden="true" className="pointer-events-none absolute inset-y-0 -left-px w-px bg-[var(--app-border)]" />
            <div className="border-b border-[var(--app-border)] p-3">
                <div className="flex items-center gap-2">
                    <div className="relative min-w-0 flex-1">
                        <svg
                            xmlns="http://www.w3.org/2000/svg"
                            width="16"
                            height="16"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="2"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-[var(--app-hint)]"
                            aria-hidden="true"
                        >
                            <circle cx="11" cy="11" r="8" />
                            <path d="m21 21-4.3-4.3" />
                        </svg>
                        <input
                            type="search"
                            value={searchQuery}
                            onChange={(event) => setSearchQuery(event.target.value)}
                            placeholder={t('session.outline.searchPlaceholder')}
                            aria-label={t('session.outline.searchLabel')}
                            className="h-9 w-full rounded-md border border-[var(--app-border)] bg-[var(--app-bg)] py-2 pl-9 pr-3 text-sm text-[var(--app-fg)] outline-none placeholder:text-[var(--app-hint)] focus:border-[var(--app-link)] focus:ring-1 focus:ring-[var(--app-link)]"
                        />
                    </div>
                    {props.hasMoreMessages ? (
                        <Button
                            variant="outline"
                            onClick={props.onLoadMore}
                            disabled={props.isLoadingMoreMessages}
                            aria-busy={props.isLoadingMoreMessages}
                            aria-label={props.isLoadingMoreMessages ? t('misc.loading') : t('session.outline.loadOlder')}
                            title={props.isLoadingMoreMessages ? t('misc.loading') : t('session.outline.loadOlder')}
                            className="h-9 w-9 shrink-0 px-0"
                        >
                            {props.isLoadingMoreMessages ? (
                                <Spinner size="sm" label={null} className="text-current" />
                            ) : (
                                <span className="text-base leading-none" aria-hidden="true">↑</span>
                            )}
                        </Button>
                    ) : null}
                    <Button
                        variant="outline"
                        type="button"
                        onClick={props.onClose}
                        aria-label={t('button.close')}
                        title={t('button.close')}
                        className="h-9 w-9 shrink-0 px-0"
                    >
                        <CloseIcon className="h-4 w-4" />
                    </Button>
                </div>
                {normalizedSearchQuery.length > 0 ? (
                    <div className="mt-1.5 text-right text-xs text-[var(--app-hint)]" aria-live="polite">
                        {t('session.outline.searchResults', {
                            matched: filteredItems.length,
                            total: props.items.length
                        })}
                    </div>
                ) : null}
            </div>

            <div className="app-scroll-y min-h-0 flex-1 p-2">
                {props.items.length === 0 ? (
                    <div className="px-2 py-8 text-center text-sm text-[var(--app-hint)]">
                        {t('session.outline.empty')}
                    </div>
                ) : filteredItems.length === 0 ? (
                    <div className="px-2 py-8 text-center text-sm text-[var(--app-hint)]">
                        {t('session.outline.noSearchResults')}
                    </div>
                ) : (
                    <div className="space-y-1">
                        {filteredItems.map((item) => {
                            const createdAt = new Date(item.createdAt)
                            return (
                                <button
                                    key={item.id}
                                    type="button"
                                    onClick={() => props.onSelect(item)}
                                    className="group block w-full min-w-0 rounded-md px-2 py-2 text-left transition-colors hover:bg-[var(--app-subtle-bg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)]"
                                >
                                    <span className="flex min-w-0 items-center gap-2 text-[11px] font-medium tabular-nums text-[var(--app-hint)]">
                                        <span className="h-2 w-2 shrink-0 rounded-full bg-[var(--app-button)]" aria-hidden="true" />
                                        <time
                                            dateTime={createdAt.toISOString()}
                                            title={formatMessageTimestampTitle(createdAt)}
                                            className="truncate"
                                        >
                                            {formatOutlineTimestamp(createdAt, locale)}
                                        </time>
                                    </span>
                                    <span className="mt-0.5 line-clamp-2 pl-4 text-sm leading-snug text-[var(--app-fg)]">
                                        {item.label}
                                    </span>
                                </button>
                            )
                        })}
                    </div>
                )}
            </div>
        </aside>
    )
}

export function HappyThread(props: {
    api: ApiClient
    session: Session
    serviceTier?: string | null
    sessionId: string
    metadata: SessionMetadataSummary | null
    disabled: boolean
    allowInactiveFork?: boolean
    onRefresh: () => void
    onContinuePlan?: () => void
    onRetryMessage?: (localId: string) => void
    historyActionPending?: boolean
    onBranchConversation?: (messageLocalId?: string, messageId?: string) => void
    onForkConversation?: (messageLocalId?: string) => Promise<void>
    onRewindConversation?: (messageLocalId: string) => Promise<void>
    isLatestCompletedBoundary?: (messageId: string) => boolean
    assistantForkPoints?: ReadonlyMap<string, string>
    onViewModeChange: (mode: 'tail' | 'history') => void
    onJumpToTail?: () => void
    readThroughRevision?: number
    isSyncingTail: boolean
    /** Cached re-entry: rendering the persisted window while the authoritative latest-page fetch is in flight. */
    isCatchingUpFromCache?: boolean
    /**
     * Cached re-entry of a hydrated tail window (viewMode 'tail', no
     * requiresLatestReset): the rendered rows are the best available tail and
     * the initial bottom scroll must not wait for the authoritative fetch.
     */
    cachedTailFirstFrame?: boolean
    messagesWarning: string | null
    hasMoreMessages: boolean
    /** A context window still has messages between it and the session head. */
    hasMoreNewerMessages?: boolean
    isLoadingMoreMessages: boolean
    onLoadMore: (onBeforeApply?: (historyVersion: number) => boolean) => Promise<OlderLoadOutcome>
    /** Walk a context window one page forward; resolves to whether a page was applied. */
    onLoadNewer?: (resolvePreserveMessageId?: () => string | null) => Promise<boolean>
    onCancelLoadMore: () => void
    unseenCount: number
    rawMessagesCount: number
    normalizedMessagesCount: number
    messagesVersion: number
    historyVersion: number
    forceScrollToken: number
    outlineOpen: boolean
    outlineItems: readonly ConversationOutlineItem[]
    onOutlineOpenChange: (open: boolean) => void
    onOutlineItemClick?: (item: ConversationOutlineItem) => void
    initialTargetMessageId?: string
    initialTargetMessageQuery?: string
    targetHighlightKind?: 'search' | 'pending-request'
    targetQuestionFocusId?: string
    searchRequestId?: number
    onLoadMessageContext?: (messageId: string, options?: { isCurrent?: () => boolean }) => Promise<boolean>
    onInitialTargetConsumed?: () => void
    onSearchTargetDismissed?: () => void
}) {
    const { t, locale } = useTranslation()
    const { preferences: headerMetadata } = useSessionHeaderMetadata()
    const { machines } = useMachines(props.api, true)
    const machineLabelsById = useMachineLabels(machines)
    const [shareTurn, setShareTurn] = useState<ShareTurnState>(null)
    const shareDialogOpen = shareTurn !== null
    const getGeneratedMediaBlob = useCallback(
        (imageId: string) => props.api.getGeneratedImageBlob(props.sessionId, imageId),
        [props.api, props.sessionId]
    )
    const shareTitle = shareTurn ? getSessionTitle(props.session) : ''
    const shareRelativeTimeTick = useMinuteTick(headerMetadata.lastActive && shareDialogOpen)
    const shareMetadataItems = useMemo(() => {
        const agentFlavor = props.session.metadata?.flavor ?? null
        const agentLabel = agentFlavor?.trim() || null
        const machineLabel = resolveSessionHeaderMachineLabel(props.session, machineLabelsById)
        const projectPath = getSessionProjectPath(props.session.metadata)
        const projectLabel = projectPath ? getSessionProjectLabel(projectPath) : null
        const modelLabel = getSessionModelLabel(props.session)
        const reasoningLabel = getShareTurnReasoningLabel(
            agentFlavor,
            props.session.modelReasoningEffort,
            props.session.effort,
            headerMetadata.showLabels
        )
        const lastActiveAt = props.session.activeAt || props.session.updatedAt || props.session.createdAt
        const lastActiveLabel = lastActiveAt > 0 ? formatRelativeTime(lastActiveAt, t) : null
        const lastActiveAbsolute = lastActiveLabel ? formatAbsoluteDateTime(lastActiveAt) : null
        const createdAtLabel = formatSessionHeaderTimestamp(props.session.createdAt, locale)
        const updatedAtLabel = formatSessionHeaderTimestamp(props.session.updatedAt, locale)
        const worktreeBranch = props.session.metadata?.worktree?.branch?.trim() || null
        const showFastBadge = agentFlavor === 'codex'
            && isFastServiceTier(props.serviceTier ?? props.session.serviceTier)

        return selectShareTurnMetadata(headerMetadata, {
            agent: agentLabel ? { text: agentLabel, flavor: agentFlavor } : undefined,
            project: projectLabel ? {
                text: `${headerMetadata.showLabels ? `${t('session.item.project')}: ` : ''}${projectLabel}`,
            } : undefined,
            machine: machineLabel ? {
                text: `${headerMetadata.showLabels ? `${t('session.item.machine')}: ` : ''}${machineLabel}`,
            } : undefined,
            lastActive: lastActiveLabel ? { text: lastActiveLabel, title: lastActiveAbsolute } : undefined,
            model: modelLabel ? {
                text: `${headerMetadata.showLabels ? `${t(modelLabel.key)}: ` : ''}${modelLabel.value}`,
            } : undefined,
            reasoning: reasoningLabel ? { text: reasoningLabel } : undefined,
            fastMode: showFastBadge ? { text: 'fast' } : undefined,
            createdAt: createdAtLabel ? {
                text: `${headerMetadata.showLabels ? `${t('session.header.createdAt')}: ` : ''}${createdAtLabel}`,
            } : undefined,
            updatedAt: updatedAtLabel ? {
                text: `${headerMetadata.showLabels ? `${t('session.header.updatedAt')}: ` : ''}${updatedAtLabel}`,
            } : undefined,
            worktree: worktreeBranch ? {
                text: `${headerMetadata.showLabels ? `${t('session.item.worktree')}: ` : ''}${worktreeBranch}`,
            } : undefined,
        })
    }, [headerMetadata, locale, machineLabelsById, props.serviceTier, props.session, shareDialogOpen, shareRelativeTimeTick, t])
    const { toolCardDisplayMode } = useToolCardDisplayMode()
    const { terminalToolDisplayMode } = getToolCardDisplayPresentation(toolCardDisplayMode)
    const hubSettingsQuery = useQuery({
        queryKey: queryKeys.hubSettings,
        queryFn: async () => props.api.getHubSettings(),
        enabled: Boolean(props.api),
        staleTime: 30_000,
        refetchInterval: 30_000,
        retry: false,
    })
    const showSessionSummaryInChat = hubSettingsQuery.data?.sessionSummaryInChat === true
    const inputTranslation = useSessionInputTranslation(props.api, props.session)
    const targetSearchQuery = props.initialTargetMessageQuery?.trim() ?? ''
    const initialSearchTargetId = props.initialTargetMessageId?.trim() ?? ''
    const hasSearchTarget = Boolean(initialSearchTargetId && targetSearchQuery)
    const [activeSearchMatchId, setActiveSearchMatchId] = useState<string | null>(null)
    const activeSearchMatchRequestIdRef = useRef<number | undefined>(undefined)
    const sessionContentMatchesQuery = useQuery({
        queryKey: queryKeys.sessionContentSearch(props.sessionId, targetSearchQuery),
        queryFn: ({ signal }) => props.api.searchSessionContentMatches(
            props.sessionId,
            targetSearchQuery,
            500,
            signal
        ),
        enabled: hasSearchTarget,
        staleTime: 30_000,
        retry: false
    })
    const searchMatches: SessionContentMatch[] = sessionContentMatchesQuery.data?.matches ?? []
    const activeSearchTargetId = activeSearchMatchRequestIdRef.current === props.searchRequestId
        ? activeSearchMatchId ?? initialSearchTargetId
        : initialSearchTargetId
    const activeSearchMatchIndex = searchMatches.findIndex((match) => match.messageId === activeSearchTargetId)
    const searchMatchTotal = sessionContentMatchesQuery.data?.total ?? searchMatches.length
    const searchMatchTotalLabel = sessionContentMatchesQuery.isLoading
        ? '…'
        : searchMatchTotal > searchMatches.length
            ? `${searchMatches.length}+`
            : String(searchMatchTotal)
    const searchMatchCurrentLabel = activeSearchMatchIndex >= 0
        ? String(activeSearchMatchIndex + 1)
        : sessionContentMatchesQuery.isLoading
            ? '…'
            : '—'
    const runtimeExtras = useAuiState((s) => s.thread.extras) as HappyRuntimeExtras | undefined
    const appliedMessagesVersion = runtimeExtras?.messagesVersion ?? props.messagesVersion
    const appliedHistoryVersion = runtimeExtras?.historyVersion ?? props.historyVersion
    const viewportRef = useRef<HTMLDivElement | null>(null)
    useTransientScrollbar(viewportRef, 'right')
    const contentRef = useRef<HTMLDivElement | null>(null)
    const messagesRef = useRef<HTMLDivElement | null>(null)
    const [pullToLoadState, setPullToLoadState] = useState<PullToLoadState>('idle')
    const [searchTargetRetryVersion, setSearchTargetRetryVersion] = useState(0)
    const [isLocatingSearchTarget, setIsLocatingSearchTarget] = useState(false)
    const [showScrollToBottom, setShowScrollToBottom] = useState(false)
    const pullToLoadStateRef = useRef<PullToLoadState>('idle')
    const shareTurnIdRef = useRef(0)
    const topSentinelRef = useRef<HTMLDivElement | null>(null)
    const pendingScrollRef = useRef<PendingScrollRestore | null>(null)
    const isLoadingMoreRef = useRef(props.isLoadingMoreMessages)
    const hasMoreMessagesRef = useRef(props.hasMoreMessages)
    const isSyncingTailRef = useRef(props.isSyncingTail)
    const onLoadMoreRef = useRef(props.onLoadMore)
    const onCancelLoadMoreRef = useRef(props.onCancelLoadMore)
    const pendingLoadPromiseRef = useRef<Promise<OlderHistoryLoadResult> | null>(null)
    const pendingLoadResolveRef = useRef<((value: OlderHistoryLoadResult) => void) | null>(null)
    const coverageCheckTimerRef = useRef<number | null>(null)
    const failureRetryTimerRef = useRef<number | null>(null)
    const tailScrollInProgressRef = useRef(false)
    const historyLoaderRef = useRef<HistoryLoaderState>({
        runId: 0,
        phase: 'idle',
        source: null,
        failureCount: 0,
        autoPaused: false
    })

    useLayoutEffect(() => {
        const viewport = viewportRef.current
        if (!viewport) return

        const updateScrollbarGutter = () => {
            const supportsStableBothEdges = typeof CSS !== 'undefined'
                && typeof CSS.supports === 'function'
                && CSS.supports('scrollbar-gutter: stable both-edges')
            const gutter = supportsStableBothEdges
                ? Math.max(0, (viewport.offsetWidth - viewport.clientWidth) / 2)
                : 0
            viewport.style.setProperty('--chat-scroll-gutter-inline', `${gutter}px`)
        }

        updateScrollbarGutter()
        if (typeof ResizeObserver === 'undefined') return

        const observer = new ResizeObserver(updateScrollbarGutter)
        observer.observe(viewport)
        return () => observer.disconnect()
    }, [])
    const requestOlderRef = useRef<(source: HistoryLoadSource) => Promise<OlderHistoryLoadResult>>(
        () => Promise.resolve('transient-stop')
    )
    const startHistoryLoadAttemptRef = useRef<(runId: number) => void>(() => {})
    const needsViewportCoverageRef = useRef<(options?: { includePreloadMargin?: boolean }) => boolean>(() => false)
    const checkVisibleReceipt = useSelectedSessionSeen(props.sessionId,
        !props.isSyncingTail && !props.messagesWarning ? props.readThroughRevision : undefined,
        props.session.readState?.version, viewportRef, messagesRef)
    const atBottomRef = useRef(true)
    const onViewModeChangeRef = useRef(props.onViewModeChange)
    const forceScrollTokenRef = useRef(props.forceScrollToken)
    const lastScrollTopRef = useRef(0)
    const sessionIdRef = useRef(props.sessionId)
    const userCancelledInitialTailRef = useRef(false)
    const initialTargetMessageIdRef = useRef(Boolean(props.initialTargetMessageId?.trim()))
    initialTargetMessageIdRef.current = Boolean(props.initialTargetMessageId?.trim())
    const rawMessagesCountRef = useRef(props.rawMessagesCount)
    rawMessagesCountRef.current = props.rawMessagesCount
    const messagesVersionRef = useRef(props.messagesVersion)
    messagesVersionRef.current = props.messagesVersion
    const appliedMessagesVersionRef = useRef(appliedMessagesVersion)
    appliedMessagesVersionRef.current = appliedMessagesVersion
    const initialScrollSessionRef = useRef<string | null>(null)
    const initialScrollDeadlineRef = useRef(0)
    const initialScrollTimersRef = useRef<number[]>([])
    const searchTargetJumpRef = useRef<{
        messageId: string
        messageQuery?: string
        requestId?: number
        phase: SearchTargetPhase
    } | null>(null)
    // Keep automatic initial/tail reconciliation from reclaiming the viewport
    // after a historical search result has been applied. The lock is released
    // by an explicit jump to the latest messages or by a new session/target.
    const searchTargetHistoryLockRef = useRef(false)
    const hasMoreNewerRef = useRef(props.hasMoreNewerMessages === true)
    // A forward page can trim 200 rows off the old end of the window. Message
    // CSS disables browser scroll anchoring, so without restoring an anchor
    // the unchanged scrollTop lands ~200 messages later.
    const pendingForwardAnchorRef = useRef<ScrollAnchor | null>(null)
    const requestForwardPageRef = useRef<() => void>(() => {})
    const onLoadNewerRef = useRef(props.onLoadNewer)
    const loadingNewerRef = useRef(false)
    // The version of the last window made by an older page that the reader
    // asked for. While it is still the current one, only a gesture may page
    // forward from a short window.
    const olderPageVersionRef = useRef<number | null>(null)
    const historyVersionRef = useRef(props.historyVersion)
    const searchTargetInputKeyRef = useRef<string | null>(null)
    const searchTargetValidatedRequestKeyRef = useRef<string | null>(null)
    const searchTargetRetryTimerRef = useRef<number | null>(null)
    const searchTargetQueryRetryCountRef = useRef(0)
    const searchTargetContextRetryCountRef = useRef(0)
    const searchTargetRenderRetryCountRef = useRef(0)
    const questionFocusRetryCountRef = useRef(0)
    const searchTargetScrollTimersRef = useRef<number[]>([])
    const searchTargetScrollCleanupTimerRef = useRef<number | null>(null)
    const preserveSearchTargetScrollOnReleaseRef = useRef(false)
    // Each outline click takes the next run id; an older run that wakes up from
    // a request or timer sees a different id and drops its result.
    const outlineJumpRef = useRef({ runId: 0, active: false })
    const pendingRequestTargetCleanupTimerRef = useRef<number | null>(null)

    // Smart scroll state: enabled only while the user is intentionally at the bottom.
    const autoScrollEnabledRef = useRef(true)
    useLayoutEffect(() => {
        if (!props.initialTargetMessageId) return
        // A target jump owns the viewport immediately. A passive effect is too
        // late: ResizeObserver can fire after the smooth scroll starts and pin
        // the viewport back to the tail before the target effect disables it.
        searchTargetHistoryLockRef.current = true
        autoScrollEnabledRef.current = false
        atBottomRef.current = false
        tailScrollInProgressRef.current = false
    }, [props.initialTargetMessageId, props.searchRequestId, props.targetHighlightKind])
    useEffect(() => {
        onViewModeChangeRef.current = props.onViewModeChange
    }, [props.onViewModeChange])
    useEffect(() => () => {
        if (pendingRequestTargetCleanupTimerRef.current !== null) {
            window.clearTimeout(pendingRequestTargetCleanupTimerRef.current)
        }
    }, [])
    useEffect(() => {
        hasMoreMessagesRef.current = props.hasMoreMessages
    }, [props.hasMoreMessages])
    useLayoutEffect(() => {
        isSyncingTailRef.current = props.isSyncingTail
    }, [props.isSyncingTail])
    useLayoutEffect(() => {
        isLoadingMoreRef.current = props.isLoadingMoreMessages
    }, [props.isLoadingMoreMessages])

    useLayoutEffect(() => {
        historyVersionRef.current = props.historyVersion
    }, [props.historyVersion])

    // A window shorter than the viewport is at its top and its bottom at once,
    // so its position does not say which way the reader is going.
    const isForwardPagingPaused = useCallback((viewport: HTMLElement) => (
        olderPageVersionRef.current === historyVersionRef.current
        && viewport.scrollHeight - viewport.clientHeight <= SHORT_WINDOW_SLACK_PX
    ), [])

    useLayoutEffect(() => {
        hasMoreNewerRef.current = props.hasMoreNewerMessages === true
        if (props.hasMoreNewerMessages !== true) return
        // The loaded rows end before the latest message, so their bottom is not
        // the tail: following it would pull the reader through every page.
        autoScrollEnabledRef.current = false
        atBottomRef.current = false
        setShowScrollToBottom(true)
    }, [props.hasMoreNewerMessages])

    useEffect(() => {
        onLoadNewerRef.current = props.onLoadNewer
    }, [props.onLoadNewer])

    useEffect(() => {
        const requestForwardPage = (refusals: number) => {
            if (!hasMoreNewerRef.current || loadingNewerRef.current) return
            const load = onLoadNewerRef.current
            if (!load) return
            loadingNewerRef.current = true
            const viewport = viewportRef.current
            pendingForwardAnchorRef.current = viewport ? capturePagingAnchor(viewport) : null
            // Resolved when the page is applied, so a reader who scrolled
            // during the request keeps the row they are on rather than the
            // one they started from.
            let nextRefusals = refusals + 1
            void load(() => {
                const current = viewportRef.current
                if (pendingForwardAnchorRef.current && current) {
                    pendingForwardAnchorRef.current = capturePagingAnchor(current)
                }
                return anchorMessageIdFromAnchor(pendingForwardAnchorRef.current)
            })
                .then((applied) => {
                    // Nothing will consume the anchor of a refused page, and a
                    // later older page must not mistake it for its own.
                    if (!applied) pendingForwardAnchorRef.current = null
                    // A page that advanced the cursor restarts the budget, so
                    // only consecutive refusals can exhaust it.
                    nextRefusals = applied ? 0 : refusals + 1
                })
                .finally(() => {
                    loadingNewerRef.current = false
                    // A refused page (a sync was running, a live merge moved
                    // the cursor) changes nothing on screen, so a reader who is
                    // already at the end gets no scroll event to ask again.
                    if (nextRefusals >= MAX_FORWARD_PAGE_RETRIES) return
                    window.setTimeout(() => {
                        const current = viewportRef.current
                        if (current && isAtForwardPageTrigger(current) && !isForwardPagingPaused(current)) {
                            requestForwardPage(nextRefusals)
                        }
                    }, FORWARD_PAGE_RETRY_DELAY_MS)
                })
        }
        requestForwardPageRef.current = () => requestForwardPage(0)
    }, [isForwardPagingPaused])

    // A coalesced context (streamed cards, collapsed tool groups) can render
    // shorter than the viewport. Then scrollTop never moves, no scroll event
    // fires, and the reader is stranded with no way to ask for the next page.
    //
    // Keyed on the *applied* runtime version as well: replacing an overflowing
    // window with a short context would otherwise measure the previous DOM,
    // return, and never run again because nothing else changes. A resize
    // observer covers late layout shifts for the same reason.
    //
    // Not after an older page: that would discard the history the reader just
    // asked for.
    useEffect(() => {
        if (props.hasMoreNewerMessages !== true) return
        const viewport = viewportRef.current
        if (!viewport) return

        let frame = 0
        const check = () => {
            if (props.hasMoreNewerMessages !== true) return
            if (viewport.scrollHeight - viewport.clientHeight > SHORT_WINDOW_SLACK_PX) return
            if (isForwardPagingPaused(viewport)) return
            requestForwardPageRef.current()
        }
        const schedule = () => {
            cancelAnimationFrame(frame)
            frame = requestAnimationFrame(check)
        }

        schedule()
        const observer = new ResizeObserver(schedule)
        observer.observe(viewport)
        const content = viewport.firstElementChild
        if (content) observer.observe(content)

        return () => {
            cancelAnimationFrame(frame)
            observer.disconnect()
        }
    }, [
        props.hasMoreNewerMessages,
        props.historyVersion,
        props.messagesVersion,
        appliedHistoryVersion,
        isForwardPagingPaused
    ])
    useEffect(() => {
        onLoadMoreRef.current = props.onLoadMore
    }, [props.onLoadMore])
    useEffect(() => {
        onCancelLoadMoreRef.current = props.onCancelLoadMore
    }, [props.onCancelLoadMore])

    useLayoutEffect(() => {
        sessionIdRef.current = props.sessionId
    }, [props.sessionId])

    useLayoutEffect(() => {
        const inputKey = hasSearchTarget
            ? `${props.sessionId}\u0000${initialSearchTargetId}\u0000${targetSearchQuery}\u0000${props.searchRequestId ?? 0}`
            : null
        if (searchTargetInputKeyRef.current === inputKey) return
        searchTargetInputKeyRef.current = inputKey
        activeSearchMatchRequestIdRef.current = props.searchRequestId
        setActiveSearchMatchId(initialSearchTargetId || null)
    }, [hasSearchTarget, initialSearchTargetId, props.searchRequestId, props.sessionId, targetSearchQuery])

    const navigateSearchMatch = useCallback((direction: -1 | 1) => {
        if (searchMatches.length === 0) return
        const currentIndex = activeSearchMatchIndex >= 0 ? activeSearchMatchIndex : 0
        const nextIndex = (currentIndex + direction + searchMatches.length) % searchMatches.length
        const nextMatch = searchMatches[nextIndex]
        if (nextMatch) {
            activeSearchMatchRequestIdRef.current = props.searchRequestId
            // A single result still represents a useful navigation action:
            // clicking either arrow should re-center the current match after
            // the user has scrolled away. Reset the completed jump so the
            // normal locating path runs again even though the message id is
            // unchanged.
            if (searchMatches.length === 1 && nextMatch.messageId === activeSearchTargetId) {
                searchTargetJumpRef.current = null
                setSearchTargetRetryVersion((version) => version + 1)
            }
            setActiveSearchMatchId(nextMatch.messageId)
        }
    }, [activeSearchMatchIndex, activeSearchTargetId, props.searchRequestId, searchMatches])

    const isInitialScrollSettling = useCallback(() => {
        return initialScrollSessionRef.current === sessionIdRef.current && Date.now() < initialScrollDeadlineRef.current
    }, [])

    const hasBlockingScrollRestore = useCallback((): boolean => {
        const pending = pendingScrollRef.current
        if (!pending) {
            return false
        }
        return !pending.preserveTail || historyLoaderRef.current.phase === 'awaiting-render'
    }, [])

    const isAwaitingInitialTailCommit = useCallback((): boolean => {
        return initialScrollSessionRef.current !== sessionIdRef.current
            && !userCancelledInitialTailRef.current
            && !searchTargetHistoryLockRef.current
            && !initialTargetMessageIdRef.current
    }, [])

    const canBypassInitialSettlingForUncoveredTail = useCallback((): boolean => {
        const viewport = viewportRef.current
        if (!viewport || viewport.clientHeight <= 0) {
            return false
        }
        return !isSyncingTailRef.current
            && rawMessagesCountRef.current > 0
            && appliedMessagesVersionRef.current === messagesVersionRef.current
            && initialScrollSessionRef.current === sessionIdRef.current
            && autoScrollEnabledRef.current
            && atBottomRef.current
            && !searchTargetHistoryLockRef.current
            && viewport.scrollHeight <= viewport.clientHeight + 1
    }, [])

    const isReadyForAutomaticCoverage = useCallback((): boolean => {
        return !isSyncingTailRef.current
            && !isLoadingMoreRef.current
            && appliedMessagesVersionRef.current === messagesVersionRef.current
            && !(rawMessagesCountRef.current > 0 && isAwaitingInitialTailCommit())
    }, [isAwaitingInitialTailCommit])

    const clearInitialScrollTimers = useCallback(() => {
        for (const timer of initialScrollTimersRef.current) {
            window.clearTimeout(timer)
        }
        initialScrollTimersRef.current = []
    }, [])
    const clearSearchTargetScrollTimers = useCallback(() => {
        for (const timer of searchTargetScrollTimersRef.current) {
            window.clearTimeout(timer)
        }
        searchTargetScrollTimersRef.current = []
    }, [])
    const clearSearchTargetRetryTimer = useCallback(() => {
        if (searchTargetRetryTimerRef.current === null) return
        window.clearTimeout(searchTargetRetryTimerRef.current)
        searchTargetRetryTimerRef.current = null
    }, [])
    const scheduleSearchTargetRetry = useCallback((delay: number) => {
        if (searchTargetRetryTimerRef.current !== null) return
        searchTargetRetryTimerRef.current = window.setTimeout(() => {
            searchTargetRetryTimerRef.current = null
            setSearchTargetRetryVersion((version) => version + 1)
        }, delay)
    }, [])
    const clearSearchTargetMarker = useCallback(() => {
        const markers = Array.from(document.querySelectorAll<HTMLElement>(
            `[${SEARCH_TARGET_MATCH_ATTRIBUTE}="true"]`
        ))
        for (const marker of markers) {
            const parent = marker.parentElement
            if (parent) {
                removeSearchMatchMarker(marker, parent)
            }
        }
        // A message without a text-range match uses a class-only card
        // highlight. It has no marker attribute, so clean it up separately.
        for (const fallback of Array.from(document.querySelectorAll<HTMLElement>(
            `.${SEARCH_TARGET_HIGHLIGHT_CLASS}`
        ))) {
            fallback.classList.remove(SEARCH_TARGET_HIGHLIGHT_CLASS)
        }
    }, [])
    /** For a viewport already at the bottom, where no scroll event will resume following. */
    const resumeTailAtBottom = useCallback(() => {
        const viewport = viewportRef.current
        if (!viewport || hasMoreNewerRef.current || searchTargetHistoryLockRef.current) return
        if (viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight > AUTO_SCROLL_RESUME_THRESHOLD_PX) return
        setShowScrollToBottom(false)
        autoScrollEnabledRef.current = true
        atBottomRef.current = true
        onViewModeChangeRef.current('tail')
    }, [])
    const releaseSearchTargetHistoryLock = useCallback((options?: { preserveScrollTimers?: boolean }) => {
        clearSearchTargetRetryTimer()
        clearSearchTargetMarker()
        if (options?.preserveScrollTimers) {
            // Native smooth scrolling is cancelled when loading the target context
            // reflows the virtual message window. Keep both the viewport lock and
            // correction schedule briefly so late layout cannot reclaim the viewport.
            searchTargetHistoryLockRef.current = true
            if (searchTargetScrollCleanupTimerRef.current !== null) return
            searchTargetScrollCleanupTimerRef.current = window.setTimeout(() => {
                searchTargetHistoryLockRef.current = false
                clearSearchTargetScrollTimers()
                searchTargetScrollCleanupTimerRef.current = null
                // Reaching the bottom while the lock was held did not count.
                resumeTailAtBottom()
            }, 1_600)
            return
        }
        searchTargetHistoryLockRef.current = false
        if (searchTargetScrollCleanupTimerRef.current !== null) {
            window.clearTimeout(searchTargetScrollCleanupTimerRef.current)
            searchTargetScrollCleanupTimerRef.current = null
        }
        clearSearchTargetScrollTimers()
    }, [clearSearchTargetMarker, clearSearchTargetRetryTimer, clearSearchTargetScrollTimers, resumeTailAtBottom])
    const cancelOwnedContextPageLoad = useCallback(() => {
        if (isLoadingMoreRef.current && !loadingNewerRef.current) {
            onCancelLoadMoreRef.current()
            isLoadingMoreRef.current = false
        }
    }, [])

    const cancelOutlineJump = useCallback(() => {
        const wasActive = outlineJumpRef.current.active
        outlineJumpRef.current = { runId: outlineJumpRef.current.runId + 1, active: false }
        if (wasActive) setIsLocatingSearchTarget(false)
    }, [])
    const dismissSearchTarget = useCallback(() => {
        releaseSearchTargetHistoryLock()
        setActiveSearchMatchId(null)
        setIsLocatingSearchTarget(false)
        props.onSearchTargetDismissed?.()
    }, [props.onSearchTargetDismissed, releaseSearchTargetHistoryLock])
    const scheduleSearchTargetScroll = useCallback((
        targetMessageId: string,
        query: string | undefined,
        fallbackTarget: HTMLElement
    ) => {
        clearSearchTargetScrollTimers()
        searchTargetScrollTimersRef.current = SEARCH_TARGET_SCROLL_DELAYS_MS.map((delay) => window.setTimeout(() => {
            const targetAnchor = findConversationMessageAnchor(targetMessageId, query) ?? fallbackTarget
            let target = targetAnchor
            if (query) {
                const existingMarker = document.querySelector<HTMLElement>(
                    `[${SEARCH_TARGET_MATCH_ATTRIBUTE}="true"]`
                )
                const markerBelongsToTarget = existingMarker
                    && targetAnchor.contains(existingMarker)
                if (markerBelongsToTarget) {
                    target = existingMarker
                } else {
                    const range = findConversationMessageTextRange(targetAnchor, query)
                    if (range) {
                        target = createSearchMatchMarker(
                            range,
                            targetMessageId
                        ) ?? targetAnchor
                    }
                }
            }
            if (target.isConnected) {
                scrollSearchTargetIntoView(target, viewportRef.current)
            }
        }, delay))
    }, [clearSearchTargetScrollTimers])

    const clearCoverageCheckTimer = useCallback(() => {
        if (coverageCheckTimerRef.current !== null) {
            window.clearTimeout(coverageCheckTimerRef.current)
            coverageCheckTimerRef.current = null
        }
    }, [])

    const clearFailureRetryTimer = useCallback(() => {
        if (failureRetryTimerRef.current !== null) {
            window.clearTimeout(failureRetryTimerRef.current)
            failureRetryTimerRef.current = null
        }
    }, [])

    const settlePendingLoad = useCallback((result: OlderHistoryLoadResult) => {
        const resolve = pendingLoadResolveRef.current
        pendingLoadResolveRef.current = null
        pendingLoadPromiseRef.current = null
        resolve?.(result)
    }, [])

    const cancelActiveHistoryLoad = useCallback((options: { includeConsumer?: boolean } = {}) => {
        const state = historyLoaderRef.current
        // `awaiting-render` is pre-armed by onBeforeApply and published with an
        // immediate store notification, so browser input cannot observe the
        // old DOM after trimming. Only loading and backoff work is cancellable,
        // and consumer-started loads are skipped unless the caller opts in.
        if (
            (state.source === 'consumer' && !options.includeConsumer)
            || (state.phase !== 'loading' && state.phase !== 'backoff')
        ) {
            return
        }
        onCancelLoadMoreRef.current()
        isLoadingMoreRef.current = false
        pendingScrollRef.current = null
        clearCoverageCheckTimer()
        clearFailureRetryTimer()
        historyLoaderRef.current = {
            ...state,
            runId: state.runId + 1,
            phase: 'idle',
            source: null,
            failureCount: 0,
            autoPaused: true
        }
        settlePendingLoad('transient-stop')
    }, [clearCoverageCheckTimer, clearFailureRetryTimer, settlePendingLoad])

    // Track scroll position to toggle autoScroll (stable listener using refs)
    useEffect(() => {
        const viewport = viewportRef.current
        if (!viewport) return

        lastScrollTopRef.current = viewport.scrollTop

        const setAutoScrollMode = (enabled: boolean) => {
            if (autoScrollEnabledRef.current === enabled) {
                return
            }
            autoScrollEnabledRef.current = enabled
        }

        const setAtBottomMode = (atBottom: boolean) => {
            if (atBottom === atBottomRef.current) {
                return
            }
            if (atBottom && searchTargetHistoryLockRef.current) {
                // A clamped/programmatic scroll can look like the bottom was
                // reached while the historical search window is being mounted.
                // Do not let that transient event re-enter tail mode.
                atBottomRef.current = false
                return
            }
            atBottomRef.current = atBottom
            onViewModeChangeRef.current(atBottom ? 'tail' : 'history')
        }

        let pointerResumeActive = false
        let pointerResumeUntil = 0
        let pointerResumeLatched = false
        let keyboardResumeActive = false
        let lastWheelAt = 0
        let wheelIntentUntil = 0
        let wheelLatched = false

        const cancelSearchRecentering = () => {
            for (const timer of searchTargetScrollTimersRef.current) {
                window.clearTimeout(timer)
            }
            searchTargetScrollTimersRef.current = []
        }

        const hasExplicitUpwardIntent = (intent: ScrollIntent): boolean => {
            return intent.isScrollingUp && (
                pointerResumeActive
                || pointerResumeUntil >= Date.now()
                || keyboardResumeActive
                || wheelIntentUntil >= Date.now()
            )
        }

        const consumeExplicitUpwardIntent = (intent: ScrollIntent): boolean => {
            if (!hasExplicitUpwardIntent(intent)) {
                return false
            }
            if ((pointerResumeActive || pointerResumeUntil >= Date.now()) && !pointerResumeLatched) {
                pointerResumeLatched = true
                return true
            }
            if (keyboardResumeActive) {
                keyboardResumeActive = false
                return true
            }
            if (wheelIntentUntil >= Date.now() && !wheelLatched) {
                wheelLatched = true
                return true
            }
            return false
        }

        const handleScroll = () => {
            if (viewport.scrollTop > lastScrollTopRef.current) {
                keyboardResumeActive = false
            }
            const intent = getScrollIntent({
                scrollTop: viewport.scrollTop,
                scrollHeight: viewport.scrollHeight,
                clientHeight: viewport.clientHeight,
                previousScrollTop: lastScrollTopRef.current
            })
            // Keep the high-water mark across sub-epsilon (<=1px) upward steps so
            // gentle 120Hz trackpad or fractional Retina scrolls accumulate until
            // they exceed MANUAL_SCROLL_EPSILON_PX.
            if (viewport.scrollTop >= lastScrollTopRef.current || intent.isScrollingUp) {
                lastScrollTopRef.current = viewport.scrollTop
            }

            // A slow older-page request must not restore the position from
            // when it started after the user has already scrolled elsewhere.
            // Keep the pending baseline aligned with the latest visible row;
            // the eventual prepend will preserve that row instead.
            const pending = pendingScrollRef.current
            if (pending && historyLoaderRef.current.runId === pending.runId) {
                rebasePendingScroll(pending, viewport)
            }

            // Same hazard for a pending forward page: restoring the anchor
            // captured when the request started would drag the user back to
            // where they were before they scrolled away.
            if (pendingForwardAnchorRef.current) {
                pendingForwardAnchorRef.current = capturePagingAnchor(viewport)
            }

            // A wrap anchor can reach the end of the viewport without the
            // reader choosing to resume following the latest messages.
            if (consumeCodeWrapScroll(viewport)) {
                if (intent.isNearBottom && !isForwardPagingPaused(viewport)) {
                    requestForwardPageRef.current()
                }
                return
            }

            const needsCoverage = needsViewportCoverageRef.current()
            if (!needsCoverage) {
                // Older pages retain the oldest side of the bounded window.
                // Once the user reverses toward newer history, applying this
                // request could evict their new anchor. Invalidate it instead;
                // a later fresh approach can request the page again.
                cancelActiveHistoryLoad()
            }
            // Keep the keyboard/pointer intent armed while the user moves
            // through ordinary history. Consume it only when the viewport
            // actually reaches the preload area.
            const hadExplicitUpwardIntent = hasExplicitUpwardIntent(intent)
            const explicitUpwardIntent = needsCoverage && consumeExplicitUpwardIntent(intent)

            if (isInitialScrollSettling() || isAwaitingInitialTailCommit()) {
                if (shouldCancelInitialScrollSettling(intent, hadExplicitUpwardIntent)) {
                    userCancelledInitialTailRef.current = true
                    if (pending && historyLoaderRef.current.runId === pending.runId) {
                        pending.preserveTail = false
                    }
                    setShowScrollToBottom(shouldShowScrollToBottomButton(intent))
                    initialScrollDeadlineRef.current = 0
                    clearInitialScrollTimers()
                    setAutoScrollMode(false)
                    setAtBottomMode(false)
                    if (explicitUpwardIntent) {
                        void requestOlderRef.current('user')
                    }
                } else {
                    setShowScrollToBottom(false)
                    if (
                        autoScrollEnabledRef.current
                        && !searchTargetHistoryLockRef.current
                        && !hasBlockingScrollRestore()
                        && !intent.isNearBottom
                    ) {
                        viewport.scrollTo({ top: viewport.scrollHeight, behavior: 'instant' })
                        lastScrollTopRef.current = viewport.scrollTop
                    }
                }
                return
            }

            // Scroll position is the source of truth. The loader controller
            // decides whether this demand may start a request; programmatic
            // scroll events cannot bypass backoff or a paused coverage run.
            if (needsCoverage) {
                // A search jump owns the viewport while its historical window
                // is being displayed. Keep automatic resize/scroll events from
                // changing that window, but preserve an explicit user gesture.
                if (explicitUpwardIntent || !searchTargetHistoryLockRef.current) {
                    void requestOlderRef.current(explicitUpwardIntent ? 'user' : 'coverage')
                }
            }

            // Content growth and viewport resizes (mobile keyboard) move the
            // tail without any user gesture. While tail-follow is active, treat
            // a non-upward scroll as layout churn and re-pin to the newest
            // message instead of silently dropping out of tail mode.
            if (
                autoScrollEnabledRef.current
                && !searchTargetHistoryLockRef.current
                && !intent.isScrollingUp
                && viewport.scrollTop >= lastScrollTopRef.current
                && !tailScrollInProgressRef.current
                && !hasBlockingScrollRestore()
            ) {
                setShowScrollToBottom(false)
                setAutoScrollMode(true)
                setAtBottomMode(true)
                if (!intent.isNearBottom) {
                    viewport.scrollTo({ top: viewport.scrollHeight, behavior: 'instant' })
                    lastScrollTopRef.current = viewport.scrollTop
                }
                return
            }

            if (intent.isScrollingUp && intent.distanceFromBottom > MANUAL_SCROLL_EPSILON_PX) {
                if (pending && historyLoaderRef.current.runId === pending.runId) {
                    pending.preserveTail = false
                }
                tailScrollInProgressRef.current = false
                setShowScrollToBottom(shouldShowScrollToBottomButton(intent))
                setAutoScrollMode(false)
                setAtBottomMode(false)
                return
            }

            if (hasMoreNewerRef.current && isAtForwardPageTrigger(viewport)) {
                // End of the loaded rows, not of the conversation: read on by
                // position instead of replacing the window with the latest page.
                tailScrollInProgressRef.current = false
                setShowScrollToBottom(true)
                setAutoScrollMode(false)
                setAtBottomMode(false)
                if (!isForwardPagingPaused(viewport)) requestForwardPageRef.current()
                return
            }

            if (intent.isNearBottom) {
                tailScrollInProgressRef.current = false
                setShowScrollToBottom(false)
                setAutoScrollMode(true)
                setAtBottomMode(true)
                return
            }

            // An explicit jump-to-tail uses native smooth scrolling. Its
            // intermediate scroll events are still far from the bottom and
            // must not be mistaken for ordinary history browsing. Keep tail
            // mode armed until the animation arrives or the user reverses it.
            if (tailScrollInProgressRef.current) {
                setShowScrollToBottom(false)
                return
            }

            setShowScrollToBottom((wasVisible) => getScrollToBottomButtonVisibility(wasVisible, intent))
            setAutoScrollMode(false)
            setAtBottomMode(false)
        }

        // Gesture fallback: at scrollTop=0 no further scroll events fire. Give
        // touch users progressive feedback, then load only when they release
        // after crossing the threshold.
        let pullStartY: number | null = null
        let forwardSwipeStartY: number | null = null

        // At the end of the loaded rows a downward gesture moves nothing, so no
        // scroll event follows it. Ask here for a page that was refused earlier.
        const retryForwardPageAtEnd = () => {
            if (isAtForwardPageTrigger(viewport)) requestForwardPageRef.current()
        }

        const updatePullToLoadState = (state: PullToLoadState) => {
            if (pullToLoadStateRef.current === state) {
                return
            }
            pullToLoadStateRef.current = state
            setPullToLoadState(state)
        }

        const handleKeyDown = (event: KeyboardEvent) => {
            if (isNestedScrollEvent(event)) return
            if (!UPWARD_SCROLL_KEYS.has(event.key)) {
                keyboardResumeActive = false
            }
            const target = event.target
            if (
                event.defaultPrevented
                || event.repeat
                || event.altKey
                || event.ctrlKey
                || event.metaKey
                || target instanceof HTMLInputElement
                || target instanceof HTMLTextAreaElement
                || (target instanceof HTMLElement && target.isContentEditable)
            ) {
                return
            }
            if (DOWNWARD_SCROLL_KEYS.has(event.key)) {
                // Space also activates the focused control, and scrolls up with Shift.
                const isSpace = event.key === ' '
                const onFocusedControl = isSpace
                    && target instanceof Element
                    && target.closest('button, a, summary, select, [role="button"]') !== null
                const scrollsDown = !isSpace || (!event.shiftKey && !onFocusedControl)
                if (scrollsDown) {
                    cancelSearchRecentering()
                    retryForwardPageAtEnd()
                } else if (isSpace && event.shiftKey && !onFocusedControl) {
                    cancelSearchRecentering()
                }
                return
            }
            if (!UPWARD_SCROLL_KEYS.has(event.key)) return
            cancelSearchRecentering()
            // Native keyboard scrolling can outlive a fixed intent timeout.
            // Keep this gesture armed until consumed, completed, or cancelled.
            keyboardResumeActive = true
            if (needsViewportCoverageRef.current({ includePreloadMargin: true })) {
                keyboardResumeActive = false
                void requestOlderRef.current('user')
            }
        }

        const armPointerIntent = () => {
            keyboardResumeActive = false
            pointerResumeActive = true
            pointerResumeUntil = 0
            pointerResumeLatched = false
        }

        const handlePointerDown = (event: PointerEvent) => {
            if (isNestedScrollEvent(event) || event.button !== 0) {
                return
            }
            cancelSearchRecentering()
            armPointerIntent()
        }

        const isInsideViewport = (clientX: number, clientY: number) => {
            const rect = viewport.getBoundingClientRect()
            return clientX >= rect.left
                && clientX <= rect.right
                && clientY >= rect.top
                && clientY <= rect.bottom
        }

        // Native scrollbar interaction may bypass the viewport's own event
        // listeners. Capture pointer and mouse input at the window boundary,
        // then scope it back to the chat viewport by coordinates.
        const handleWindowPointerDown = (event: PointerEvent) => {
            if (isNestedScrollEvent(event)) return
            if (event.button === 0 && isInsideViewport(event.clientX, event.clientY)) {
                cancelSearchRecentering()
                armPointerIntent()
            }
        }

        const handleWindowMouseDown = (event: MouseEvent) => {
            if (isNestedScrollEvent(event)) return
            if (event.button === 0 && isInsideViewport(event.clientX, event.clientY)) {
                cancelSearchRecentering()
                armPointerIntent()
            }
        }

        const clearPointerIntent = () => {
            pointerResumeActive = false
            pointerResumeUntil = 0
            pointerResumeLatched = false
        }

        const handlePointerCancel = (event: PointerEvent) => {
            if (isNestedScrollEvent(event)) return
            const hadActivePointer = pointerResumeActive
            pointerResumeActive = false
            if (hadActivePointer && (event.pointerType === 'touch' || event.pointerType === 'pen')) {
                // Native panning cancels the pointer before some mobile browsers
                // dispatch the resulting scroll event. Retain that explicit input
                // briefly so initial bottom-settling cannot reclaim the viewport.
                pointerResumeUntil = Date.now() + POINTER_CANCEL_INTENT_WINDOW_MS
                return
            }
            pointerResumeUntil = 0
            pointerResumeLatched = false
        }

        const handleWheel = (event: WheelEvent) => {
            if (isNestedScrollEvent(event)) return
            cancelSearchRecentering()
            keyboardResumeActive = false
            if (event.deltaY >= 0) {
                wheelIntentUntil = 0
                if (event.deltaY > 0) retryForwardPageAtEnd()
                return
            }
            // One trigger per gesture: a trackpad swipe is a burst of wheel
            // events. Remember the gesture before the following scroll event
            // so an approach from outside the preload area is also classified
            // as explicit user intent.
            const now = Date.now()
            if (now - lastWheelAt > WHEEL_GESTURE_GAP_MS) {
                wheelLatched = false
            }
            lastWheelAt = now
            wheelIntentUntil = now + WHEEL_GESTURE_GAP_MS
            if (!needsViewportCoverageRef.current({ includePreloadMargin: true }) || wheelLatched) {
                return
            }
            wheelLatched = true
            void requestOlderRef.current('user')
        }

        const handleTouchStart = (event: TouchEvent) => {
            if (isNestedScrollEvent(event)) return
            cancelSearchRecentering()
            keyboardResumeActive = false
            updatePullToLoadState('idle')
            forwardSwipeStartY = event.touches.length === 1 && isAtForwardPageTrigger(viewport)
                ? event.touches[0]!.clientY
                : null
            pullStartY = (
                viewport.scrollTop <= 0
                && hasMoreMessagesRef.current
                && !isSyncingTailRef.current
                && !isLoadingMoreRef.current
                && !pendingLoadPromiseRef.current
            )
                ? event.touches[0]?.clientY ?? null
                : null
        }

        const handleTouchMove = (event: TouchEvent) => {
            if (isNestedScrollEvent(event)) return
            const touchY = event.touches[0]?.clientY
            if (forwardSwipeStartY !== null && touchY !== undefined && forwardSwipeStartY - touchY >= FORWARD_SWIPE_PX) {
                // One request per swipe.
                forwardSwipeStartY = null
                retryForwardPageAtEnd()
            }
            if (pullStartY === null) {
                return
            }
            if (viewport.scrollTop > 0) {
                pullStartY = null
                updatePullToLoadState('idle')
                return
            }
            if (touchY !== undefined) {
                updatePullToLoadState(getPullToLoadState(touchY - pullStartY))
            }
        }

        const handleTouchEnd = (event: TouchEvent) => {
            if (isNestedScrollEvent(event)) return
            const shouldLoad = pullStartY !== null
                && pullToLoadStateRef.current === 'ready'
                && viewport.scrollTop <= 0
            pullStartY = null
            updatePullToLoadState('idle')
            if (shouldLoad) {
                void requestOlderRef.current('user')
            }
        }

        const handleTouchCancel = (event: TouchEvent) => {
            if (isNestedScrollEvent(event)) return
            pullStartY = null
            updatePullToLoadState('idle')
        }

        const clearKeyboardIntent = () => {
            keyboardResumeActive = false
        }
        const handleScrollEnd = (event: Event) => {
            if (event.target !== viewport) return
            // Recheck the final geometry before retiring unconsumed demand.
            if (keyboardResumeActive && needsViewportCoverageRef.current({ includePreloadMargin: true })) {
                void requestOlderRef.current('user')
            }
            clearKeyboardIntent()
        }

        viewport.addEventListener('scroll', handleScroll, { passive: true })
        viewport.addEventListener('scrollend', handleScrollEnd)
        viewport.addEventListener('focusout', clearKeyboardIntent)
        viewport.addEventListener('keydown', handleKeyDown)
        viewport.addEventListener('pointerdown', handlePointerDown, { passive: true })
        viewport.addEventListener('wheel', handleWheel, { passive: true })
        viewport.addEventListener('touchstart', handleTouchStart, { passive: true })
        viewport.addEventListener('touchmove', handleTouchMove, { passive: true })
        viewport.addEventListener('touchend', handleTouchEnd, { passive: true })
        viewport.addEventListener('touchcancel', handleTouchCancel, { passive: true })
        window.addEventListener('pointerdown', handleWindowPointerDown, { capture: true, passive: true })
        window.addEventListener('mousedown', handleWindowMouseDown, { capture: true, passive: true })
        window.addEventListener('pointerup', clearPointerIntent, { passive: true })
        window.addEventListener('mouseup', clearPointerIntent, { passive: true })
        window.addEventListener('pointercancel', handlePointerCancel, { passive: true })
        window.addEventListener('blur', clearPointerIntent)
        window.addEventListener('blur', clearKeyboardIntent)
        return () => {
            viewport.removeEventListener('scroll', handleScroll)
            viewport.removeEventListener('scrollend', handleScrollEnd)
            viewport.removeEventListener('focusout', clearKeyboardIntent)
            viewport.removeEventListener('keydown', handleKeyDown)
            viewport.removeEventListener('pointerdown', handlePointerDown)
            viewport.removeEventListener('wheel', handleWheel)
            viewport.removeEventListener('touchstart', handleTouchStart)
            viewport.removeEventListener('touchmove', handleTouchMove)
            viewport.removeEventListener('touchend', handleTouchEnd)
            viewport.removeEventListener('touchcancel', handleTouchCancel)
            window.removeEventListener('pointerdown', handleWindowPointerDown, true)
            window.removeEventListener('mousedown', handleWindowMouseDown, true)
            window.removeEventListener('pointerup', clearPointerIntent)
            window.removeEventListener('mouseup', clearPointerIntent)
            window.removeEventListener('pointercancel', handlePointerCancel)
            window.removeEventListener('blur', clearPointerIntent)
            window.removeEventListener('blur', clearKeyboardIntent)
        }
    }, []) // Stable: no dependencies, reads from refs

    const scrollToBottomInstant = useCallback(() => {
        if (searchTargetHistoryLockRef.current) return
        const viewport = viewportRef.current
        setShowScrollToBottom(false)
        if (viewport) {
            viewport.scrollTo({ top: viewport.scrollHeight, behavior: 'instant' })
            lastScrollTopRef.current = viewport.scrollTop
            checkVisibleReceipt()
        }
    }, [checkVisibleReceipt])

    const scrollToBottomSmooth = useCallback(() => {
        const viewport = viewportRef.current
        const content = contentRef.current
        if (!viewport) {
            return
        }
        if (content && typeof content.scrollIntoView === 'function') {
            content.scrollIntoView({ block: 'end', behavior: 'smooth' })
        } else {
            viewport.scrollTo({ top: viewport.scrollHeight, behavior: 'smooth' })
        }
    }, [])

    const isFollowingTail = useCallback(() => tailScrollInProgressRef.current
        || (autoScrollEnabledRef.current && atBottomRef.current), [])

    const codeWrapScroll = useMemo(() => ({
        isFollowingTail,
        onReflow: () => {
            const viewport = viewportRef.current
            if (!viewport) return
            // Wrapping below the button can change the distance to the tail
            // without moving scrollTop, so no scroll event will refresh this.
            setShowScrollToBottom(
                viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight > AUTO_SCROLL_RESUME_THRESHOLD_PX
            )
        }
    }), [isFollowingTail])

    const handleNestedScrollFollowChange = useCallback((followLatest: boolean) => {
        if (!followLatest) {
            clearInitialScrollTimers()
        }
        autoScrollEnabledRef.current = followLatest && atBottomRef.current
    }, [clearInitialScrollTimers])

    // Scroll to bottom handler for the indicator button
    const scrollToBottom = useCallback(() => {
        userCancelledInitialTailRef.current = false
        cancelOutlineJump()
        if (activeSearchTargetId) {
            dismissSearchTarget()
        } else {
            releaseSearchTargetHistoryLock()
        }
        const viewport = viewportRef.current
        setShowScrollToBottom(false)
        if (viewport) {
            tailScrollInProgressRef.current = true
            // Match outline navigation's native smooth-scroll path. Keep
            // instant tail-following disabled until the smooth animation
            // reaches the bottom, otherwise a resize/state update can snap
            // the viewport there before the animation is visible.
            autoScrollEnabledRef.current = false
            scrollToBottomSmooth()
            lastScrollTopRef.current = viewport.scrollTop
        }
        autoScrollEnabledRef.current = true
        atBottomRef.current = true
        hasMoreNewerRef.current = false
        if (props.onJumpToTail) {
            // A historical search window can look like it is already at the
            // bottom after a clamped/programmatic scroll. Always use the
            // explicit tail transition so the bounded window is reconciled
            // with the server's latest messages before the next turn renders.
            props.onJumpToTail()
        } else {
            onViewModeChangeRef.current('tail')
        }
    }, [activeSearchTargetId, cancelOutlineJump, dismissSearchTarget, props.onJumpToTail, releaseSearchTargetHistoryLock, scrollToBottomSmooth])

    // Reset state when session changes
    useLayoutEffect(() => {
        const hasInitialSearchTarget = Boolean(props.initialTargetMessageId?.trim())
        userCancelledInitialTailRef.current = false
        searchTargetHistoryLockRef.current = false
        setShowScrollToBottom(false)
        autoScrollEnabledRef.current = true
        tailScrollInProgressRef.current = false
        lastScrollTopRef.current = viewportRef.current?.scrollTop ?? 0
        atBottomRef.current = true
        if (hasInitialSearchTarget) {
            autoScrollEnabledRef.current = false
            atBottomRef.current = false
        } else {
            onViewModeChangeRef.current('tail')
        }
        forceScrollTokenRef.current = props.forceScrollToken
        olderPageVersionRef.current = null
        pendingScrollRef.current = null
        pullToLoadStateRef.current = 'idle'
        setPullToLoadState('idle')
        historyLoaderRef.current = {
            runId: historyLoaderRef.current.runId + 1,
            phase: 'idle',
            source: null,
            failureCount: 0,
            autoPaused: false
        }
        initialScrollSessionRef.current = null
        initialScrollDeadlineRef.current = 0
        clearInitialScrollTimers()
        clearSearchTargetMarker()
        clearSearchTargetScrollTimers()
        clearCoverageCheckTimer()
        clearFailureRetryTimer()
        clearSearchTargetRetryTimer()
        searchTargetValidatedRequestKeyRef.current = null
        searchTargetQueryRetryCountRef.current = 0
        searchTargetContextRetryCountRef.current = 0
        searchTargetRenderRetryCountRef.current = 0
        settlePendingLoad('transient-stop')
    }, [
        props.sessionId,
        clearInitialScrollTimers,
        clearSearchTargetMarker,
        clearSearchTargetRetryTimer,
        clearSearchTargetScrollTimers,
        clearCoverageCheckTimer,
        clearFailureRetryTimer,
        settlePendingLoad
    ])

    useLayoutEffect(() => {
        // Cached re-entry fast path: a hydrated tail window (usable cursor
        // kept; not a retained history window — those carry
        // requiresLatestReset and keep the settle-first gate) already renders
        // the best available tail rows. Land the initial bottom scroll on the
        // first frame instead of waiting for the authoritative latest-page
        // fetch to settle (a 350-450ms network leg), which painted the top of
        // the window first and then jumped to the bottom. Search-target opens
        // and history/cold windows keep the original gate below.
        const cachedTailReady = props.cachedTailFirstFrame === true
        if (
            props.initialTargetMessageId?.trim()
            || searchTargetHistoryLockRef.current
            || initialScrollSessionRef.current === props.sessionId
            || (props.isSyncingTail && !cachedTailReady)
            || props.rawMessagesCount === 0
            || appliedMessagesVersion !== props.messagesVersion
            || hasBlockingScrollRestore()
        ) {
            return
        }

        initialScrollSessionRef.current = props.sessionId
        if (userCancelledInitialTailRef.current) {
            initialScrollDeadlineRef.current = 0
            clearInitialScrollTimers()
            return
        }
        autoScrollEnabledRef.current = true
        atBottomRef.current = true
        onViewModeChangeRef.current('tail')
        scrollToBottomInstant()

        initialScrollDeadlineRef.current = Date.now() + INITIAL_SCROLL_SETTLE_MS
        clearInitialScrollTimers()
        initialScrollTimersRef.current = INITIAL_SCROLL_SETTLE_DELAYS_MS.map((delay) => window.setTimeout(() => {
            if (
                initialScrollSessionRef.current !== props.sessionId
                || !autoScrollEnabledRef.current
                || searchTargetHistoryLockRef.current
                || hasBlockingScrollRestore()
            ) {
                return
            }
            scrollToBottomInstant()
        }, delay))
    }, [
        props.sessionId,
        props.initialTargetMessageId,
        props.isSyncingTail,
        props.cachedTailFirstFrame,
        props.rawMessagesCount,
        props.messagesVersion,
        appliedMessagesVersion,
        scrollToBottomInstant,
        clearInitialScrollTimers,
        hasBlockingScrollRestore
    ])

    useLayoutEffect(() => {
        const targetMessageId = activeSearchTargetId
        if (!targetMessageId) {
            // An outline jump holds the same lock while its context loads.
            if (outlineJumpRef.current.active) return
            const preserveScrollTimers = preserveSearchTargetScrollOnReleaseRef.current
                || searchTargetScrollCleanupTimerRef.current !== null
            preserveSearchTargetScrollOnReleaseRef.current = false
            releaseSearchTargetHistoryLock({ preserveScrollTimers })
            setIsLocatingSearchTarget(false)
            // The route target is cleared after a successful jump. Reset the
            // per-target phase so selecting the same search result later can
            // start a fresh jump instead of being stuck at `complete`.
            if (searchTargetJumpRef.current !== null) {
                searchTargetJumpRef.current = null
                searchTargetValidatedRequestKeyRef.current = null
                clearSearchTargetRetryTimer()
                searchTargetQueryRetryCountRef.current = 0
                searchTargetContextRetryCountRef.current = 0
                searchTargetRenderRetryCountRef.current = 0
            }
            return
        }
        const previous = searchTargetJumpRef.current
        if (
            previous
            && previous.messageId === targetMessageId
            && previous.messageQuery === targetSearchQuery
            && previous.requestId === props.searchRequestId
            && (previous.phase === 'complete' || previous.phase === 'failed')
        ) {
            // This jump is over. An outline landing may own the viewport now,
            // so leave the hold, its release timer and tail following alone.
            if (!outlineJumpRef.current.active) setIsLocatingSearchTarget(false)
            return
        }
        const searchRequestKey = `${props.sessionId}\u0000${props.searchRequestId ?? 0}\u0000${targetSearchQuery}`
        searchTargetHistoryLockRef.current = true
        // The hold left by an earlier landing must not end this one.
        if (searchTargetScrollCleanupTimerRef.current !== null) {
            window.clearTimeout(searchTargetScrollCleanupTimerRef.current)
            searchTargetScrollCleanupTimerRef.current = null
        }
        autoScrollEnabledRef.current = false
        atBottomRef.current = false
        // A new search target supersedes an in-flight outline jump even while
        // the store is busy loading that jump's context.
        if (outlineJumpRef.current.active) {
            cancelOwnedContextPageLoad()
            cancelOutlineJump()
        }
        if (
            props.isSyncingTail
            || props.isLoadingMoreMessages
            || (!targetMessageId && props.rawMessagesCount === 0)
        ) {
            setIsLocatingSearchTarget(true)
            return
        }

        if (
            !previous
            || previous.messageId !== targetMessageId
            || previous.messageQuery !== targetSearchQuery
            || previous.requestId !== props.searchRequestId
        ) {
            cancelOutlineJump()
            clearSearchTargetRetryTimer()
            clearSearchTargetMarker()
            clearSearchTargetScrollTimers()
            preserveSearchTargetScrollOnReleaseRef.current = false
            // Own the viewport like an outline jump: a forward page that was
            // in flight must not restore its pre-jump anchor into the window
            // this jump is about to load.
            pendingForwardAnchorRef.current = null
            searchTargetQueryRetryCountRef.current = 0
            searchTargetContextRetryCountRef.current = 0
            searchTargetRenderRetryCountRef.current = 0
            questionFocusRetryCountRef.current = 0
            searchTargetJumpRef.current = {
                messageId: targetMessageId,
                messageQuery: targetSearchQuery,
                requestId: props.searchRequestId,
                phase: 'idle'
            }
        }
        const jump = searchTargetJumpRef.current
        if (!jump) {
            setIsLocatingSearchTarget(false)
            return
        }
        if (jump.phase === 'complete' || jump.phase === 'failed') {
            if (!outlineJumpRef.current.active) setIsLocatingSearchTarget(false)
            return
        }
        setIsLocatingSearchTarget(true)
        if (jump.phase === 'loading') {
            return
        }

        // assistant-ui can still have the previous window's DOM mounted for
        // one or more renders after the message store publishes a new window.
        // Do not anchor a search target against that stale DOM: a tail
        // reconciliation can otherwise clear the route target before the
        // historical context is rendered, making the jump appear to work and
        // then snap back to the latest messages.
        if (
            appliedMessagesVersion !== props.messagesVersion
            || appliedHistoryVersion !== props.historyVersion
        ) {
            if (searchTargetRenderRetryCountRef.current >= MAX_SEARCH_TARGET_RENDER_RETRIES) {
                jump.phase = 'failed'
                dismissSearchTarget()
                return
            }
            if (jump.phase !== 'waiting-render') {
                jump.phase = 'waiting-runtime'
            }
            searchTargetRenderRetryCountRef.current += 1
            scheduleSearchTargetRetry(SEARCH_TARGET_QUERY_RETRY_DELAY_MS)
            return
        }

        // Even when a cached window already renders the target row, refresh
        // bounded server context once per search request so offline appends or
        // rewinds update epoch, snapshot head, and forward pagination cursors.
        const hasValidatedServerContext = !props.onLoadMessageContext
            || searchTargetValidatedRequestKeyRef.current === searchRequestKey
        // Pending requests can be synthesized from live agent state without a
        // stored transcript row. SessionChat has already validated that request,
        // so a rendered anchor is authoritative; only missing anchors need the
        // bounded server-context load for unloaded history.
        const canUseRenderedTarget = hasValidatedServerContext
            || props.targetHighlightKind === 'pending-request'
        const target = canUseRenderedTarget
            ? findConversationMessageAnchor(targetMessageId, targetSearchQuery)
            : null
        if (target instanceof HTMLElement) {
            const targetRange = targetSearchQuery
                ? findConversationMessageTextRange(target, targetSearchQuery)
                : null
            if (
                targetSearchQuery
                && !targetRange
                && searchTargetQueryRetryCountRef.current < MAX_SEARCH_TARGET_QUERY_RETRIES
            ) {
                searchTargetQueryRetryCountRef.current += 1
                scheduleSearchTargetRetry(SEARCH_TARGET_QUERY_RETRY_DELAY_MS)
                return
            }

            // A match can sit in a closed disclosure inside the message, a pending request in one around it.
            const revealed = targetRange?.startContainer.parentElement
                ?? (props.targetHighlightKind === 'pending-request' ? target : null)
            if (revealed) {
                let collapsed = revealed.closest<HTMLDetailsElement>('details')
                while (collapsed) {
                    collapsed.open = true
                    collapsed = collapsed.parentElement?.closest<HTMLDetailsElement>('details') ?? null
                }
            }
            const answer = props.targetQuestionFocusId ? focusQuestionAnswer(target, props.targetQuestionFocusId) : null
            if (props.targetQuestionFocusId && !answer && questionFocusRetryCountRef.current < MAX_QUESTION_FOCUS_RETRIES) {
                // The message anchor can be committed before its live answer form.
                questionFocusRetryCountRef.current += 1
                scheduleSearchTargetRetry(SEARCH_TARGET_QUERY_RETRY_DELAY_MS)
                return
            }

            clearSearchTargetRetryTimer()
            jump.phase = 'complete'
            setIsLocatingSearchTarget(false)
            searchTargetHistoryLockRef.current = true
            clearInitialScrollTimers()
            autoScrollEnabledRef.current = false
            atBottomRef.current = false
            onViewModeChangeRef.current('history')
            // A forward page asked for while the context was loading must not
            // drag the viewport away from the target once it settles.
            pendingForwardAnchorRef.current = null
            const matchMarker = targetRange
                ? createSearchMatchMarker(
                    targetRange,
                    targetMessageId
                )
                : null
            if (answer) {
                answer.scrollIntoView?.({ block: 'center' })
            } else {
                scrollSearchTargetIntoView(matchMarker ?? target, viewportRef.current)
                scheduleSearchTargetScroll(targetMessageId, targetSearchQuery, target)
            }
            if (!matchMarker) {
                if (props.targetHighlightKind === 'pending-request') {
                    for (const previous of Array.from(document.querySelectorAll<HTMLElement>(
                        `.${PENDING_REQUEST_TARGET_HIGHLIGHT_CLASS}`
                    ))) {
                        previous.classList.remove(PENDING_REQUEST_TARGET_HIGHLIGHT_CLASS)
                    }
                    void target.offsetWidth
                    target.classList.add(PENDING_REQUEST_TARGET_HIGHLIGHT_CLASS)
                    if (pendingRequestTargetCleanupTimerRef.current !== null) {
                        window.clearTimeout(pendingRequestTargetCleanupTimerRef.current)
                    }
                    pendingRequestTargetCleanupTimerRef.current = window.setTimeout(() => {
                        target.classList.remove(PENDING_REQUEST_TARGET_HIGHLIGHT_CLASS)
                        pendingRequestTargetCleanupTimerRef.current = null
                    }, 1_800)
                } else {
                    target.classList.add(SEARCH_TARGET_HIGHLIGHT_CLASS)
                }
            }
            preserveSearchTargetScrollOnReleaseRef.current = props.targetHighlightKind === 'pending-request'
            props.onInitialTargetConsumed?.()
            return
        }

        // The context response is committed to the message window before
        // assistant-ui has necessarily rendered its message components. Keep
        // the target alive and wait for a later runtime/version or DOM retry;
        // do not issue a second context request during this hand-off window.
        if (jump.phase === 'waiting-render') {
            if (searchTargetRenderRetryCountRef.current >= MAX_SEARCH_TARGET_RENDER_RETRIES) {
                jump.phase = 'failed'
                dismissSearchTarget()
                return
            }
            searchTargetRenderRetryCountRef.current += 1
            scheduleSearchTargetRetry(SEARCH_TARGET_QUERY_RETRY_DELAY_MS)
            return
        }

        if (!props.onLoadMessageContext) {
            jump.phase = 'failed'
            dismissSearchTarget()
            return
        }

        jump.phase = 'loading'
        setIsLocatingSearchTarget(true)
        const searchRequestId = props.searchRequestId
        void props.onLoadMessageContext(targetMessageId, {
            isCurrent: () => searchTargetJumpRef.current === jump && jump.phase === 'loading'
        }).then((loaded) => {
            const current = searchTargetJumpRef.current
            if (!current || current.messageId !== targetMessageId || current.requestId !== searchRequestId) return
            // An outline selection ends this jump by marking it complete; its
            // late false result must not restart the search context load.
            if (current.phase !== 'loading') return
            if (!loaded) {
                // A false result can be a transient busy/invalidated window.
                // Retry a few times while preserving the route target instead
                // of silently consuming it and leaving the user at the tail.
                if (searchTargetContextRetryCountRef.current < MAX_SEARCH_TARGET_CONTEXT_RETRIES) {
                    searchTargetContextRetryCountRef.current += 1
                    current.phase = 'idle'
                    scheduleSearchTargetRetry(SEARCH_TARGET_QUERY_RETRY_DELAY_MS)
                } else {
                    current.phase = 'failed'
                    dismissSearchTarget()
                }
                return
            }
            searchTargetValidatedRequestKeyRef.current = searchRequestKey
            current.phase = 'waiting-render'
            searchTargetRenderRetryCountRef.current = 0
            setSearchTargetRetryVersion((version) => version + 1)
        }).catch(() => {
            const current = searchTargetJumpRef.current
            if (!current || current.messageId !== targetMessageId || current.requestId !== searchRequestId) return
            if (current.phase !== 'loading') return
            if (searchTargetContextRetryCountRef.current < MAX_SEARCH_TARGET_CONTEXT_RETRIES) {
                searchTargetContextRetryCountRef.current += 1
                current.phase = 'idle'
                scheduleSearchTargetRetry(SEARCH_TARGET_QUERY_RETRY_DELAY_MS)
            } else {
                current.phase = 'failed'
                dismissSearchTarget()
            }
        })
    }, [
        activeSearchTargetId,
        cancelOutlineJump,
        cancelOwnedContextPageLoad,
        clearInitialScrollTimers,
        clearSearchTargetMarker,
        clearSearchTargetRetryTimer,
        clearSearchTargetScrollTimers,
        dismissSearchTarget,
        releaseSearchTargetHistoryLock,
        scheduleSearchTargetRetry,
        scheduleSearchTargetScroll,
        appliedHistoryVersion,
        appliedMessagesVersion,
        props.historyVersion,
        props.isLoadingMoreMessages,
        props.isSyncingTail,
        props.messagesVersion,
        props.onInitialTargetConsumed,
        props.onLoadMessageContext,
        props.rawMessagesCount,
        props.searchRequestId,
        props.targetQuestionFocusId,
        searchTargetRetryVersion,
        targetSearchQuery
    ])

    useEffect(() => {
        return () => {
            historyLoaderRef.current.runId += 1
            outlineJumpRef.current.runId += 1
            clearInitialScrollTimers()
            clearSearchTargetMarker()
            clearSearchTargetScrollTimers()
            clearCoverageCheckTimer()
            clearFailureRetryTimer()
            clearSearchTargetRetryTimer()
            settlePendingLoad('transient-stop')
        }
    }, [
        clearInitialScrollTimers,
        clearSearchTargetMarker,
        clearSearchTargetRetryTimer,
        clearSearchTargetScrollTimers,
        clearCoverageCheckTimer,
        clearFailureRetryTimer,
        settlePendingLoad
    ])

    useEffect(() => {
        if (forceScrollTokenRef.current === props.forceScrollToken) {
            return
        }
        forceScrollTokenRef.current = props.forceScrollToken
        scrollToBottom()
    }, [props.forceScrollToken, scrollToBottom])

    const needsViewportCoverage = useCallback((options?: { includePreloadMargin?: boolean }): boolean => {
        const viewport = viewportRef.current
        const sentinel = topSentinelRef.current
        if (!viewport || !sentinel || viewport.clientHeight <= 0) {
            return false
        }
        const isPinnedAtTail = autoScrollEnabledRef.current
            && atBottomRef.current
            && !searchTargetHistoryLockRef.current
            && viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= AUTO_SCROLL_RESUME_THRESHOLD_PX
        const includePreloadMargin = options?.includePreloadMargin ?? !isPinnedAtTail
        if (!includePreloadMargin) {
            return viewport.scrollHeight <= viewport.clientHeight + 1
        }
        const viewportRect = viewport.getBoundingClientRect()
        const sentinelRect = sentinel.getBoundingClientRect()
        return shouldLoadOlderForViewport({
            scrollHeight: viewport.scrollHeight,
            clientHeight: viewport.clientHeight,
            viewportTop: viewportRect.top,
            sentinelTop: sentinelRect.top,
            sentinelBottom: sentinelRect.bottom
        })
    }, [])
    needsViewportCoverageRef.current = needsViewportCoverage

    const scheduleCoverageAfterSettling = useCallback(() => {
        clearCoverageCheckTimer()
        if (historyLoaderRef.current.autoPaused) {
            return
        }
        const delay = getHistoryCoverageRetryDelay(initialScrollDeadlineRef.current, Date.now())
        coverageCheckTimerRef.current = window.setTimeout(() => {
            coverageCheckTimerRef.current = null
            if (
                !searchTargetHistoryLockRef.current
                && isReadyForAutomaticCoverage()
                && needsViewportCoverage()
            ) {
                void requestOlderRef.current('coverage')
            }
        }, delay)
    }, [clearCoverageCheckTimer, isReadyForAutomaticCoverage, needsViewportCoverage])

    const startHistoryLoadAttempt = useCallback((runId: number): void => {
        const state = historyLoaderRef.current
        if (state.runId !== runId || !pendingLoadPromiseRef.current) {
            return
        }
        const finishStoppedAttempt = (
            current: HistoryLoaderState,
            result: Exclude<OlderHistoryLoadResult, 'loaded'>,
            autoPaused = current.autoPaused
        ) => {
            clearFailureRetryTimer()
            pendingScrollRef.current = null
            historyLoaderRef.current = {
                ...current,
                phase: 'idle',
                source: null,
                failureCount: 0,
                autoPaused
            }
            settlePendingLoad(result)
            if (
                result === 'transient-stop'
                && !isSyncingTailRef.current
                && !isLoadingMoreRef.current
            ) {
                scheduleCoverageAfterSettling()
            }
        }

        if (state.source === 'coverage' && !isReadyForAutomaticCoverage()) {
            finishStoppedAttempt(state, 'transient-stop')
            return
        }
        const includePreloadMargin = state.source === 'user' ? true : undefined
        if (state.source !== 'consumer' && !needsViewportCoverage({ includePreloadMargin })) {
            finishStoppedAttempt(state, 'transient-stop')
            return
        }
        if (isSyncingTailRef.current || isLoadingMoreRef.current) {
            finishStoppedAttempt(state, 'transient-stop')
            return
        }
        if (!hasMoreMessagesRef.current) {
            finishStoppedAttempt(state, 'terminal-stop', true)
            return
        }

        const viewport = viewportRef.current
        if (!viewport) {
            finishStoppedAttempt(state, 'transient-stop')
            return
        }

        clearFailureRetryTimer()
        const distanceFromBottom = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight
        const preserveTail = state.source === 'coverage'
            && autoScrollEnabledRef.current
            && atBottomRef.current
            && !searchTargetHistoryLockRef.current
            && distanceFromBottom <= AUTO_SCROLL_RESUME_THRESHOLD_PX
        const anchor = capturePagingAnchor(viewport)
        pendingScrollRef.current = {
            runId,
            anchor,
            prependFirstCardMetrics: capturePrependFirstCardMetrics(viewport, anchor),
            scrollTop: viewport.scrollTop,
            scrollHeight: viewport.scrollHeight,
            targetHistoryVersion: null,
            preserveTail
        }
        if (!preserveTail) {
            autoScrollEnabledRef.current = false
        }
        historyLoaderRef.current = { ...state, phase: 'loading' }

        void (async () => {
            let outcome: OlderLoadOutcome
            try {
                outcome = await onLoadMoreRef.current((historyVersion) => {
                    const current = historyLoaderRef.current
                    const pending = pendingScrollRef.current
                    if (
                        current.runId !== runId
                        || !pendingLoadPromiseRef.current
                        || !pending
                        || pending.runId !== runId
                    ) {
                        return false
                    }
                    if (
                        current.source !== 'consumer'
                        && !needsViewportCoverage({ includePreloadMargin: current.source === 'user' ? true : undefined })
                    ) {
                        return false
                    }
                    // The rows on screen are still the old ones. Scrolling inside a
                    // reasoning panel does not reach the viewport's scroll handler,
                    // so read the position once more before they are replaced.
                    rebasePendingScroll(pending, viewport)
                    pending.targetHistoryVersion = historyVersion
                    if (current.source !== 'coverage') {
                        olderPageVersionRef.current = historyVersion
                    }
                    historyLoaderRef.current = { ...current, phase: 'awaiting-render' }
                    return true
                })
            } catch (error) {
                outcome = {
                    kind: 'failed',
                    error: error instanceof Error
                        ? error
                        : new Error('Failed to load older messages')
                }
            }

            const current = historyLoaderRef.current
            if (current.runId !== runId || !pendingLoadPromiseRef.current) {
                return
            }

            if (outcome.kind === 'applied') {
                const pending = pendingScrollRef.current
                if (!pending || pending.runId !== runId) {
                    finishStoppedAttempt(current, 'transient-stop')
                    return
                }
                pending.targetHistoryVersion = outcome.historyVersion
                historyLoaderRef.current = { ...current, phase: 'awaiting-render' }
                return
            }

            pendingScrollRef.current = null
            if (outcome.kind === 'failed') {
                const failureCount = current.failureCount + 1
                console.error('Failed to load older messages:', outcome.error)
                if (failureCount <= MAX_COVERAGE_LOAD_RETRIES) {
                    historyLoaderRef.current = {
                        ...current,
                        phase: 'backoff',
                        failureCount
                    }
                    const delay = COVERAGE_FAILURE_RETRY_DELAY_MS * failureCount
                    failureRetryTimerRef.current = window.setTimeout(() => {
                        failureRetryTimerRef.current = null
                        const retryState = historyLoaderRef.current
                        if (retryState.runId !== runId || retryState.phase !== 'backoff') {
                            return
                        }
                        startHistoryLoadAttemptRef.current(runId)
                    }, delay)
                    return
                }
                finishStoppedAttempt(current, 'terminal-stop', true)
                return
            }

            const terminalStop = outcome.reason === 'epoch-reset'
                || outcome.reason === 'exhausted'
                || outcome.reason === 'unavailable'
            finishStoppedAttempt(
                current,
                terminalStop ? 'terminal-stop' : 'transient-stop',
                terminalStop ? true : current.autoPaused
            )
        })()
    }, [
        clearFailureRetryTimer,
        isReadyForAutomaticCoverage,
        needsViewportCoverage,
        scheduleCoverageAfterSettling,
        settlePendingLoad
    ])
    startHistoryLoadAttemptRef.current = startHistoryLoadAttempt

    const requestOlder = useCallback((source: HistoryLoadSource): Promise<OlderHistoryLoadResult> => {
        const viewport = viewportRef.current
        const movedAwayFromBottom = viewport != null
            && viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight > AUTO_SCROLL_RESUME_THRESHOLD_PX
        const disableTailFollowingForUser = () => {
            initialScrollDeadlineRef.current = 0
            clearInitialScrollTimers()
            userCancelledInitialTailRef.current = true
            autoScrollEnabledRef.current = false
            if (pendingScrollRef.current && historyLoaderRef.current.runId === pendingScrollRef.current.runId) {
                pendingScrollRef.current.preserveTail = false
            }
        }

        if (source === 'user' && movedAwayFromBottom) {
            disableTailFollowingForUser()
        }

        if (pendingLoadPromiseRef.current) {
            if (source === 'user') {
                disableTailFollowingForUser()
            }
            return pendingLoadPromiseRef.current
        }

        let state = historyLoaderRef.current
        if (source === 'coverage') {
            if (state.autoPaused) {
                return Promise.resolve('terminal-stop')
            }
            if (
                !isReadyForAutomaticCoverage()
                || (isInitialScrollSettling() && !canBypassInitialSettlingForUncoveredTail())
                || !needsViewportCoverage()
            ) {
                return Promise.resolve('transient-stop')
            }
        } else {
            if (!hasMoreMessagesRef.current) {
                return Promise.resolve('terminal-stop')
            }
            if (source === 'user' && state.autoPaused) {
                state = { ...state, autoPaused: false }
                historyLoaderRef.current = state
            }
        }

        if (
            state.phase !== 'idle'
            || isSyncingTailRef.current
            || isLoadingMoreRef.current
            || !viewport
        ) {
            return Promise.resolve('transient-stop')
        }
        if (!hasMoreMessagesRef.current) {
            return Promise.resolve('terminal-stop')
        }

        if (source !== 'coverage') {
            // Explicit consumers must not be swallowed by the initial
            // scroll-to-bottom settling window once a load actually starts.
            if (source === 'user') {
                disableTailFollowingForUser()
            } else {
                initialScrollDeadlineRef.current = 0
                clearInitialScrollTimers()
            }
        }

        clearCoverageCheckTimer()
        clearFailureRetryTimer()
        const runId = state.runId + 1
        historyLoaderRef.current = {
            runId,
            phase: 'loading',
            source,
            failureCount: 0,
            autoPaused: source === 'user' ? false : state.autoPaused
        }
        const loadPromise = new Promise<OlderHistoryLoadResult>((resolve) => {
            pendingLoadResolveRef.current = resolve
        })
        pendingLoadPromiseRef.current = loadPromise
        startHistoryLoadAttemptRef.current(runId)
        return loadPromise
    }, [
        clearCoverageCheckTimer,
        clearFailureRetryTimer,
        clearInitialScrollTimers,
        isInitialScrollSettling,
        canBypassInitialSettlingForUncoveredTail,
        isReadyForAutomaticCoverage,
        needsViewportCoverage
    ])
    requestOlderRef.current = requestOlder

    const loadOlderFromConsumer = useCallback((): Promise<OlderHistoryLoadResult> => {
        return requestOlder('consumer')
    }, [requestOlder])

    const handleOutlineSelect = useCallback(async (item: ConversationOutlineItem) => {
        const runId = outlineJumpRef.current.runId + 1
        const isCurrent = () => outlineJumpRef.current.runId === runId
        const waitUntil = async (ready: () => boolean): Promise<boolean> => {
            const deadline = Date.now() + OUTLINE_JUMP_WAIT_MS
            while (isCurrent()) {
                if (ready()) return true
                if (Date.now() >= deadline) return false
                await new Promise((resolve) => window.setTimeout(resolve, SEARCH_TARGET_QUERY_RETRY_DELAY_MS))
            }
            return false
        }
        const messageId = item.targetMessageId.replace(/^user-text:/, '')
        const findTarget = () => findConversationMessageAnchor(messageId)
        // A load is over once already-applied rows are rendered.
        const isPageLoading = () => isLoadingMoreRef.current
            || pendingLoadPromiseRef.current !== null
            || appliedMessagesVersionRef.current !== messagesVersionRef.current
        const isIdle = () => !isSyncingTailRef.current && !isPageLoading()

        // Own the viewport like a search target: no tail pinning, automatic
        // coverage or anchor restore may move it while the jump is under way.
        // A running search ends the way a finished one does: the route keeps
        // its target, so the match bar stays and no tail sync replaces this
        // window. Dismissing the target would start one.
        const wasFollowingTail = isFollowingTail()
        const searchJump = searchTargetJumpRef.current
        const isSearchFinished = searchJump !== null
            && searchJump.messageId === activeSearchTargetId
            && searchJump.requestId === props.searchRequestId
            && (searchJump.phase === 'complete' || searchJump.phase === 'failed')
        if (activeSearchTargetId && !isSearchFinished) {
            searchTargetJumpRef.current = {
                messageId: activeSearchTargetId,
                messageQuery: targetSearchQuery,
                requestId: props.searchRequestId,
                phase: 'complete'
            }
            props.onInitialTargetConsumed?.()
        }
        releaseSearchTargetHistoryLock()
        cancelActiveHistoryLoad({ includeConsumer: true })
        // A context request flags `isLoadingMore` in the store without going
        // through historyLoaderRef, so cancelling the loader leaves it running.
        // Invalidate it unless a forward page owns the flag; that page's anchor
        // already protects where this jump lands.
        cancelOwnedContextPageLoad()
        clearInitialScrollTimers()
        initialScrollDeadlineRef.current = 0
        userCancelledInitialTailRef.current = true
        outlineJumpRef.current = { runId, active: true }
        searchTargetHistoryLockRef.current = true
        tailScrollInProgressRef.current = false
        autoScrollEnabledRef.current = false
        atBottomRef.current = false
        props.onOutlineItemClick?.(item)
        props.onOutlineOpenChange(false)

        let wasRendered = findTarget() !== null
        if (!wasRendered || appliedMessagesVersionRef.current !== messagesVersionRef.current) {
            setIsLocatingSearchTarget(true)
        }
        if (wasRendered) {
            // Only rows already applied to the store can still move the
            // entry: running pages were cancelled above, and a forward page
            // still in flight must not hold the jump. A sync is not waited
            // for: offline it may not settle, and one that replaces the
            // window moves the reader wherever they are.
            await waitUntil(() => appliedMessagesVersionRef.current === messagesVersionRef.current)
            wasRendered = findTarget() !== null
        }
        for (
            let attempt = 0;
            !findTarget() && props.onLoadMessageContext && attempt <= MAX_SEARCH_TARGET_CONTEXT_RETRIES;
            attempt += 1
        ) {
            if (!await waitUntil(isIdle)) break
            // The applied page may already have brought the target in.
            if (findTarget()) break
            onViewModeChangeRef.current('history')
            const loaded = await props.onLoadMessageContext(messageId, { isCurrent }).catch(() => false)
            if (!isCurrent()) return
            if (loaded) {
                await waitUntil(() => findTarget() !== null)
                break
            }
            await new Promise((resolve) => window.setTimeout(resolve, SEARCH_TARGET_QUERY_RETRY_DELAY_MS))
        }
        if (!isCurrent()) return
        outlineJumpRef.current.active = false
        setIsLocatingSearchTarget(false)

        if (!findTarget()) {
            releaseSearchTargetHistoryLock()
            if (wasFollowingTail) {
                autoScrollEnabledRef.current = true
                atBottomRef.current = true
                onViewModeChangeRef.current('tail')
                scrollToBottomInstant()
            }
            return
        }
        onViewModeChangeRef.current('history')
        // A smooth scroll has not moved yet while a forward page is still
        // loading, so the anchor captured right after aligning would hold the
        // place the reader left; land instantly instead.
        const align = () => findTarget()?.scrollIntoView({
            block: 'start',
            behavior: wasRendered && !loadingNewerRef.current ? 'smooth' : 'auto'
        })
        // Realignment timers left by a dismissed search jump would pull the
        // reader back to the search hit.
        clearSearchTargetScrollTimers()
        align()
        // A forward page still in flight must hold the place the jump landed
        // on, not the one it left.
        const viewport = viewportRef.current
        pendingForwardAnchorRef.current = loadingNewerRef.current && viewport ? capturePagingAnchor(viewport) : null
        // Reader input cancels these, exactly like search-target recentering.
        searchTargetScrollTimersRef.current = OUTLINE_JUMP_REALIGN_DELAYS_MS.map((delay) => window.setTimeout(align, delay))
        releaseSearchTargetHistoryLock({ preserveScrollTimers: true })
    }, [
        activeSearchTargetId,
        cancelActiveHistoryLoad,
        cancelOwnedContextPageLoad,
        clearInitialScrollTimers,
        clearSearchTargetScrollTimers,
        isFollowingTail,
        props.onInitialTargetConsumed,
        props.onLoadMessageContext,
        props.onOutlineItemClick,
        props.onOutlineOpenChange,
        props.searchRequestId,
        releaseSearchTargetHistoryLock,
        scrollToBottomInstant,
        targetSearchQuery
    ])

    useEffect(() => {
        if (searchTargetHistoryLockRef.current) {
            clearCoverageCheckTimer()
            return
        }
        if (
            !props.hasMoreMessages
            || props.isSyncingTail
            || props.isLoadingMoreMessages
            || appliedMessagesVersion !== props.messagesVersion
            || (props.rawMessagesCount > 0 && isAwaitingInitialTailCommit())
        ) {
            clearCoverageCheckTimer()
            return
        }
        if (!needsViewportCoverage()) {
            return
        }
        if (isInitialScrollSettling() && !canBypassInitialSettlingForUncoveredTail()) {
            scheduleCoverageAfterSettling()
            return
        }
        void requestOlderRef.current('coverage')
    }, [
        props.hasMoreMessages,
        props.isSyncingTail,
        props.isLoadingMoreMessages,
        props.rawMessagesCount,
        props.messagesVersion,
        appliedMessagesVersion,
        isAwaitingInitialTailCommit,
        isInitialScrollSettling,
        canBypassInitialSettlingForUncoveredTail,
        needsViewportCoverage,
        scheduleCoverageAfterSettling,
        clearCoverageCheckTimer
    ])

    useEffect(() => {
        // Width changes (opening/resizing/closing the files panel, dragging the
        // sidebar, resizing the window) rewrap every message, so the same
        // scrollTop shows a different message. Row-level scroll anchoring is
        // disabled (see index.css), and the tail-follow observer below only
        // handles a viewport pinned to the bottom. Remember the first visible
        // message while the user reads, and put it back after a width reflow.
        const content = contentRef.current
        const viewport = viewportRef.current
        if (!content || !viewport || typeof ResizeObserver === 'undefined') {
            return
        }

        // While the tail is followed the other observer pins the bottom, so
        // skip the per-message scan.
        // Besides the pixel offset, keep how far into the anchored message the
        // viewport top sits: the message itself rewraps too, so a reader deep
        // inside a long reply must land at the same relative spot in it.
        const captureReadingAnchor = (preferredId?: string | null): (ScrollAnchor & { height: number }) | null => {
            if (isFollowingTail()) return null
            const captured = captureScrollAnchor(viewport, preferredId)
            const element = captured ? document.getElementById(captured.id) : null
            return captured && element ? { ...captured, height: element.getBoundingClientRect().height } : null
        }
        let anchor = captureReadingAnchor()
        let lastWidth = content.getBoundingClientRect().width
        let frame: number | null = null
        const handleScroll = () => {
            if (frame !== null) return
            frame = requestAnimationFrame(() => {
                frame = null
                // Mid-drag, the width may already have changed again: leave the
                // pre-reflow anchor for the observer to restore first.
                if (content.getBoundingClientRect().width !== lastWidth) return
                anchor = captureReadingAnchor(anchor?.id)
            })
        }
        viewport.addEventListener('scroll', handleScroll, { passive: true })

        const observer = new ResizeObserver(() => {
            const width = content.getBoundingClientRect().width
            const widthChanged = width !== lastWidth
            lastWidth = width
            // A settled search result keeps its history lock, and its row is
            // the visible anchor, so it stays in view through the reflow too.
            if (widthChanged && anchor && !isFollowingTail() && !hasBlockingScrollRestore()) {
                const element = document.getElementById(anchor.id)
                const height = element?.getBoundingClientRect().height ?? 0
                const topOffset = anchor.topOffset < 0 && anchor.height > 0 && height > 0
                    ? anchor.topOffset * (height / anchor.height)
                    : anchor.topOffset
                restoreScrollAnchor(viewport, { id: anchor.id, topOffset })
            }
            anchor = captureReadingAnchor(anchor?.id)
        })
        observer.observe(content)
        return () => {
            observer.disconnect()
            viewport.removeEventListener('scroll', handleScroll)
            if (frame !== null) cancelAnimationFrame(frame)
        }
    }, [hasBlockingScrollRestore, isFollowingTail])

    useEffect(() => {
        const content = contentRef.current
        if (!content || typeof ResizeObserver === 'undefined') {
            return
        }

        const observer = new ResizeObserver(() => {
            // Message DOM can grow after messagesVersion commits (assistant-ui
            // updates its external runtime in an effect, then markdown/tool
            // content may resize). Keep a smooth tail jump aligned with the
            // newest content until it reaches the bottom; otherwise the
            // browser's original smooth-scroll target can become stale.
            if (tailScrollInProgressRef.current && !hasBlockingScrollRestore()) {
                scrollToBottomSmooth()
            } else if (
                autoScrollEnabledRef.current
                && atBottomRef.current
                && !searchTargetHistoryLockRef.current
                && !hasBlockingScrollRestore()
            ) {
                scrollToBottomInstant()
            }
            // Late content growth can leave the viewport near the top without
            // a scroll event. Submit demand through the same controller; an
            // in-flight load, backoff, or paused run remains exclusive.
            if (
                !searchTargetHistoryLockRef.current
                && !hasBlockingScrollRestore()
                && isReadyForAutomaticCoverage()
                && needsViewportCoverage()
            ) {
                if (isInitialScrollSettling() && !canBypassInitialSettlingForUncoveredTail()) {
                    scheduleCoverageAfterSettling()
                } else {
                    void requestOlderRef.current('coverage')
                }
            }
        })
        observer.observe(content)
        return () => observer.disconnect()
    }, [
        scrollToBottomInstant,
        scrollToBottomSmooth,
        isInitialScrollSettling,
        canBypassInitialSettlingForUncoveredTail,
        hasBlockingScrollRestore,
        isReadyForAutomaticCoverage,
        needsViewportCoverage,
        scheduleCoverageAfterSettling
    ])

    useLayoutEffect(() => {
        const forwardAnchor = pendingForwardAnchorRef.current
        if (forwardAnchor) {
            const forwardViewport = viewportRef.current
            if (forwardViewport && restoreScrollAnchor(forwardViewport, forwardAnchor)) {
                lastScrollTopRef.current = forwardViewport.scrollTop
            }
            pendingForwardAnchorRef.current = null
            // The last page can add nothing below the reader. They already sit
            // at the bottom, so no scroll event would resume tail-following.
            resumeTailAtBottom()
        }
    }, [appliedHistoryVersion, resumeTailAtBottom])

    useLayoutEffect(() => {
        const pending = pendingScrollRef.current
        const viewport = viewportRef.current
        if (!viewport) {
            return
        }
        if (pending) {
            if (
                pending.targetHistoryVersion === null
                || appliedHistoryVersion < pending.targetHistoryVersion
            ) {
                return
            }
            const shouldPreserveTail = pending.preserveTail
                && autoScrollEnabledRef.current
                && atBottomRef.current
                && !searchTargetHistoryLockRef.current
            if (shouldPreserveTail) {
                scrollToBottomInstant()
            } else {
                let restoredByAnchor = false
                if (pending.anchor) {
                    const target = document.getElementById(pending.anchor.id)
                    if (target && viewport.contains(target)) {
                        const metrics = pending.prependFirstCardMetrics
                        if (metrics && metrics.height > 0) {
                            const viewportRect = viewport.getBoundingClientRect()
                            const targetRect = target.getBoundingClientRect()
                            if (targetRect.height > metrics.height + 1) {
                                viewport.scrollTop += targetRect.bottom - viewportRect.top - metrics.bottomOffset
                                restoredByAnchor = true
                            }
                        }
                    }
                    if (!restoredByAnchor) {
                        restoredByAnchor = restoreScrollAnchor(viewport, pending.anchor)
                    }
                }
                if (!restoredByAnchor) {
                    const delta = viewport.scrollHeight - pending.scrollHeight
                    viewport.scrollTop = pending.scrollTop + delta
                }
                if (hasMoreNewerRef.current) {
                    // The rows below the reader (or the anchor itself) were
                    // trimmed. Landing exactly on the bottom would page forward
                    // at once and undo the page that was just asked for.
                    viewport.scrollTop = Math.min(
                        viewport.scrollTop,
                        viewport.scrollHeight - viewport.clientHeight - TRIMMED_WINDOW_BOTTOM_GAP_PX
                    )
                }
            }
            const loaderState = historyLoaderRef.current
            if (loaderState.runId !== pending.runId || loaderState.phase !== 'awaiting-render') {
                pendingScrollRef.current = null
                return
            }
            lastScrollTopRef.current = viewport.scrollTop
            pendingScrollRef.current = null
            clearFailureRetryTimer()
            historyLoaderRef.current = {
                ...loaderState,
                phase: 'idle',
                source: null,
                failureCount: 0,
                // A completed page always consumes automatic demand. The next
                // page requires renewed wheel/touch/keyboard/scrollbar intent;
                // render, resize, and scroll-restoration events cannot chain it.
                autoPaused: true
            }
            settlePendingLoad('loaded')
            return
        }
        if (
            !searchTargetHistoryLockRef.current
            && atBottomRef.current
            && autoScrollEnabledRef.current
            && !hasBlockingScrollRestore()
        ) {
            scrollToBottomInstant()
        }
    }, [
        appliedMessagesVersion,
        appliedHistoryVersion,
        scrollToBottomInstant,
        hasBlockingScrollRestore,
        settlePendingLoad,
        clearFailureRetryTimer
    ])

    const showSkeleton = props.isSyncingTail && props.rawMessagesCount === 0
    const handleShareTurn = useCallback((
        messageTarget: HTMLElement | string | null,
        clientY?: number,
        fallbackSnapshot?: ShareTurnSnapshot
    ) => {
        const content = contentRef.current
        if (!content) return
        const messageContainer = content.querySelector<HTMLElement>('.happy-thread-messages')
        const sourceContentWidth = messageContainer?.getBoundingClientRect().width
            ?? content.getBoundingClientRect().width

        let target: HTMLElement | null = typeof messageTarget === 'string'
            ? document.getElementById(messageTarget)
            : messageTarget
        if (!(target instanceof HTMLElement) || !content.contains(target)) {
            target = findNearestMessageElement(content, clientY)
        }
        if (!(target instanceof HTMLElement) || !content.contains(target)) {
            setShareTurn({
                id: ++shareTurnIdRef.current,
                snapshots: fallbackSnapshot ? [fallbackSnapshot] : [],
                sourceContentWidth: sourceContentWidth > 0 ? sourceContentWidth : null,
            })
            return
        }

        let start: Element | null = target
        while (start?.previousElementSibling && start.getAttribute('data-hapi-message-role') !== 'user') {
            start = start.previousElementSibling
        }
        if (!start || start.getAttribute('data-hapi-message-role') !== 'user') {
            start = target
        }

        const snapshots: ShareTurnSnapshot[] = []
        let current: Element | null = start
        while (current instanceof HTMLElement) {
            if (current !== start && current.getAttribute('data-hapi-message-role') === 'user') {
                break
            }
            const role = current.getAttribute('data-hapi-message-role')
            if (role === 'user' || role === 'assistant') {
                snapshots.push({
                    html: current.outerHTML,
                    text: (current.innerText || current.textContent || '').trim()
                })
            }
            current = current.nextElementSibling
        }

        if (snapshots.length === 0 && target instanceof HTMLElement) {
            snapshots.push({
                html: target.outerHTML,
                text: (target.innerText || target.textContent || '').trim()
            })
        }
        if (snapshots.length === 0 && fallbackSnapshot) {
            snapshots.push(fallbackSnapshot)
        }
        const completeSnapshots = prependMissingUserSnapshot(snapshots, fallbackSnapshot)

        setShareTurn({
            id: ++shareTurnIdRef.current,
            snapshots: completeSnapshots,
            sourceContentWidth: sourceContentWidth > 0 ? sourceContentWidth : null,
        })
    }, [props.session])

    const codexPlanProposalId = props.session.active && props.session.metadata?.capabilities?.concurrentClients
        ? props.session.agentState?.codexPlanProposalId : null
    const stableCallbacks = useStableChatCallbacks({
        onRefresh: props.onRefresh,
        onContinuePlan: props.onContinuePlan,
        onRetryMessage: props.onRetryMessage,
        onBranchConversation: props.onBranchConversation,
        onForkConversation: props.onForkConversation,
        onRewindConversation: props.onRewindConversation,
        onShareTurn: handleShareTurn,
        onNestedScrollFollowChange: handleNestedScrollFollowChange,
        loadOlderMessagesPreservingScroll: loadOlderFromConsumer
    })
    const chatContextValue = useMemo<HappyChatContextValue>(() => ({
        api: props.api,
        sessionId: props.sessionId,
        metadata: props.metadata,
        terminalToolDisplayMode,
        showSessionSummaryInChat,
        inputTranslationEnabled: inputTranslation.enabled,
        disabled: props.disabled,
        onRefresh: stableCallbacks.onRefresh,
        codexPlanProposalId,
        onContinuePlan: props.onContinuePlan ? stableCallbacks.onContinuePlan : undefined,
        onRetryMessage: props.onRetryMessage ? stableCallbacks.onRetryMessage : undefined,
        historyActionPending: props.historyActionPending,
        allowInactiveFork: props.allowInactiveFork,
        onBranchConversation: props.onBranchConversation ? stableCallbacks.onBranchConversation : undefined,
        onForkConversation: props.onForkConversation ? stableCallbacks.onForkConversation : undefined,
        onRewindConversation: props.onRewindConversation ? stableCallbacks.onRewindConversation : undefined,
        isLatestCompletedBoundary: props.isLatestCompletedBoundary,
        assistantForkPoints: props.assistantForkPoints,
        onShareTurn: stableCallbacks.onShareTurn,
        hasMoreMessages: props.hasMoreMessages,
        isSyncingTail: props.isSyncingTail,
        isLoadingMoreMessages: props.isLoadingMoreMessages,
        onNestedScrollFollowChange: stableCallbacks.onNestedScrollFollowChange,
        loadOlderMessagesPreservingScroll: stableCallbacks.loadOlderMessagesPreservingScroll
    }), [
        props.api, props.sessionId, props.metadata, terminalToolDisplayMode, showSessionSummaryInChat,
        inputTranslation.enabled, props.disabled, stableCallbacks, codexPlanProposalId,
        Boolean(props.onContinuePlan), Boolean(props.onRetryMessage), props.historyActionPending,
        props.allowInactiveFork, Boolean(props.onBranchConversation), Boolean(props.onForkConversation),
        Boolean(props.onRewindConversation), props.isLatestCompletedBoundary, props.assistantForkPoints,
        props.hasMoreMessages, props.isSyncingTail, props.isLoadingMoreMessages
    ])

    return (
        <HappyChatProvider codeWrapScroll={codeWrapScroll} value={chatContextValue}>
            <ThreadPrimitive.Root className="flex min-h-0 flex-1 flex-col relative">
                {hasSearchTarget ? (
                    <div
                        data-testid="search-match-navigation"
                        role="group"
                        aria-label={t('misc.searchMatchNavigation')}
                        className="pointer-events-auto absolute left-3 right-3 top-3 z-20 flex justify-center"
                    >
                        <div className="flex min-w-0 max-w-full items-center gap-1 rounded-full border border-[var(--app-border)] bg-[var(--app-bg)]/95 px-1.5 py-1 text-xs text-[var(--app-fg)] shadow-sm backdrop-blur">
                            <span className="min-w-0 max-w-[10rem] truncate px-1.5 text-[var(--app-hint)]" title={targetSearchQuery}>
                                “{targetSearchQuery}”
                            </span>
                            <span className="shrink-0 tabular-nums text-[var(--app-hint)]">
                                {t('misc.searchMatches', {
                                    current: searchMatchCurrentLabel,
                                    total: searchMatchTotalLabel
                                })}
                            </span>
                            <button
                                type="button"
                                aria-label={t('misc.previousSearchMatch')}
                                disabled={searchMatches.length === 0}
                                onClick={() => navigateSearchMatch(-1)}
                                className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-sm leading-none text-[var(--app-fg)] hover:bg-[var(--app-secondary-bg)] disabled:cursor-default disabled:opacity-35"
                            >
                                <span aria-hidden="true">↑</span>
                            </button>
                            <button
                                type="button"
                                aria-label={t('misc.nextSearchMatch')}
                                disabled={searchMatches.length === 0}
                                onClick={() => navigateSearchMatch(1)}
                                className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-sm leading-none text-[var(--app-fg)] hover:bg-[var(--app-secondary-bg)] disabled:cursor-default disabled:opacity-35"
                            >
                                <span aria-hidden="true">↓</span>
                            </button>
                            <button
                                type="button"
                                aria-label={t('misc.closeSearch')}
                                onClick={dismissSearchTarget}
                                className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[var(--app-hint)] hover:bg-[var(--app-secondary-bg)] hover:text-[var(--app-fg)]"
                            >
                                <CloseIcon className="h-3.5 w-3.5" />
                            </button>
                        </div>
                    </div>
                ) : null}
                {isLocatingSearchTarget ? (
                    <div
                        data-testid="search-target-status"
                        role="status"
                        aria-live="polite"
                        className={`pointer-events-none absolute left-1/2 z-20 flex -translate-x-1/2 items-center gap-1.5 rounded-full border border-[var(--app-border)] bg-[var(--app-bg)]/90 px-2.5 py-1 text-xs text-[var(--app-hint)] shadow-sm backdrop-blur ${hasSearchTarget ? 'top-12' : 'top-3'}`}
                    >
                        <Spinner size="sm" label={null} className="text-current" />
                        <span>{t('misc.locatingMessage')}</span>
                    </div>
                ) : props.isCatchingUpFromCache && props.rawMessagesCount > 0 ? (
                    <div
                        data-testid="tail-sync-status"
                        role="status"
                        aria-live="polite"
                        className={`pointer-events-none absolute left-1/2 z-20 flex -translate-x-1/2 items-center gap-1.5 rounded-full border border-[var(--app-border)] bg-[var(--app-bg)]/90 px-2.5 py-1 text-xs text-[var(--app-hint)] shadow-sm backdrop-blur ${hasSearchTarget ? 'top-12' : 'top-3'}`}
                    >
                        <Spinner size="sm" label={null} className="text-current" />
                        <span>{t('misc.syncingLatest')}</span>
                    </div>
                ) : !props.isSyncingTail && (
                    props.isLoadingMoreMessages || pullToLoadState !== 'idle'
                ) ? (
                    <div
                        role="status"
                        aria-live="polite"
                        className={`pointer-events-none absolute left-1/2 z-20 flex -translate-x-1/2 items-center gap-1.5 rounded-full border border-[var(--app-border)] bg-[var(--app-bg)]/90 px-2.5 py-1 text-xs text-[var(--app-hint)] shadow-sm backdrop-blur ${hasSearchTarget ? 'top-12' : 'top-3'}`}
                    >
                        {props.isLoadingMoreMessages ? (
                            <Spinner size="sm" label={null} className="text-current" />
                        ) : null}
                        <span>
                            {props.isLoadingMoreMessages
                                ? t('misc.loading')
                                : pullToLoadState === 'ready'
                                    ? t('misc.releaseToLoadOlder')
                                    : t('misc.pullToLoadOlder')}
                        </span>
                    </div>
                ) : null}
                <ThreadPrimitive.Viewport
                    asChild
                    autoScroll={false}
                    scrollToBottomOnInitialize={false}
                    scrollToBottomOnRunStart={false}
                    scrollToBottomOnThreadSwitch={false}
                >
                    <div
                        ref={viewportRef}
                        className="app-scroll-y chat-scroll-y scrollbar-auto-hide min-h-0 flex-1 overflow-x-hidden focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--app-link)]"
                        tabIndex={0}
                    >
                        <div ref={contentRef} className="chat-scroll-content mx-auto w-full max-w-content min-w-0 p-3">
                            <div ref={topSentinelRef} className="h-px w-full" aria-hidden="true" />
                            {showSkeleton ? (
                                <MessageSkeleton />
                            ) : (
                                <>
                                    {props.messagesWarning ? (
                                        <div className="mb-3 rounded-md bg-amber-500/10 p-2 text-xs">
                                            {props.messagesWarning}
                                        </div>
                                    ) : null}

                                    {import.meta.env.DEV && props.normalizedMessagesCount === 0 && props.rawMessagesCount > 0 ? (
                                        <div className="mb-2 rounded-md bg-amber-500/10 p-2 text-xs">
                                            Message normalization returned 0 items for {props.rawMessagesCount} messages (see `web/src/chat/normalize.ts`).
                                        </div>
                                    ) : null}
                                </>
                            )}
                            <div ref={messagesRef} className="happy-thread-messages flex flex-col gap-3">
                                <ThreadMessagesById components={THREAD_MESSAGE_COMPONENTS} />
                            </div>
                            <LiveText sessionId={props.sessionId} hidden={props.hasMoreNewerMessages} />
                        </div>
                    </div>
                </ThreadPrimitive.Viewport>
                <NewMessagesIndicator count={props.unseenCount} onClick={scrollToBottom} />
                {shouldRenderScrollToBottomButton(showScrollToBottom, props.unseenCount) ? (
                    <ScrollToBottomButton onClick={scrollToBottom} />
                ) : null}
                {props.outlineOpen ? (
                    <>
                        <button
                            type="button"
                            className="absolute inset-0 z-20 bg-black/20"
                            aria-label={t('session.outline.close')}
                            onClick={() => props.onOutlineOpenChange(false)}
                        />
                        <ConversationOutlinePanel
                            items={props.outlineItems}
                            hasMoreMessages={props.hasMoreMessages}
                            isLoadingMoreMessages={props.isLoadingMoreMessages}
                            onLoadMore={() => {
                                void loadOlderFromConsumer()
                            }}
                            onSelect={handleOutlineSelect}
                            onClose={() => props.onOutlineOpenChange(false)}
                        />
                    </>
                ) : null}
                <ShareTurnDialog
                    key={shareTurn?.id ?? 'closed'}
                    isOpen={shareTurn !== null}
                    title={shareTitle}
                    metadataItems={shareMetadataItems}
                    sourceSnapshots={shareTurn?.snapshots ?? []}
                    sourceContentWidth={shareTurn?.sourceContentWidth ?? null}
                    getGeneratedMediaBlob={getGeneratedMediaBlob}
                    onClose={() => setShareTurn(null)}
                />
            </ThreadPrimitive.Root>
        </HappyChatProvider>
    )
}
