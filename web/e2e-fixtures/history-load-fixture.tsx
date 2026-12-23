import { useMemo, useRef, useState } from 'react'
import ReactDOM from 'react-dom/client'
import { AssistantRuntimeProvider } from '@assistant-ui/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import '../src/index.css'
import type { ApiClient } from '../src/api/client'
import type { DecryptedMessage, MessagesResponse, Session } from '../src/types/api'
import { I18nProvider } from '../src/lib/i18n-context'
import { useMessages } from '../src/hooks/queries/useMessages'
import { normalizeDecryptedMessage } from '../src/chat/normalize'
import { reduceChatBlocks } from '../src/chat/reducer'
import { reconcileChatBlocks } from '../src/chat/reconcile'
import { buildVisibleChatBlocks } from '../src/chat/toolGroups'
import { isQueuedForInvocation } from '../src/lib/messages'
import { useHappyRuntime } from '../src/lib/assistant-runtime'
import { HappyThread } from '../src/components/AssistantChat/HappyThread'
import type { ChatBlock } from '../src/chat/types'
import { StatusBar } from '../src/components/AssistantChat/StatusBar'
import { getMessageWindowState, ingestIncomingMessages } from '../src/lib/message-window-store'
import { buildConversationOutline } from '../src/chat/outline'

// Drives the real message-window store + chat pipeline + HappyThread against a
// fake paginated message API, so e2e tests can exercise older-history loading
// without a hub. `window.__probe.requests` records every API call for
// assertions (e.g. "exactly one older page per top-approach").

const SESSION_ID = 'history-load-fixture'
const SWITCH_OVERFLOW_SESSION_ID = 'session-overflow-margin'
const SWITCH_SHORT_TAIL_SESSION_ID = 'session-short-tail'
const TOTAL_MESSAGES = 1200
const SWITCH_TOTAL_MESSAGES = 220
const BASE_AT = 1_700_000_000_000

type Probe = {
    requests: { sessionId?: string; direction: string; beforeSeq: number | null; limit: number | undefined; at: number }[]
    loadMore: () => Promise<unknown>
    refetch: () => Promise<void>
    appendChatMessage: (text?: string, streamId?: string) => void
    releaseLatest: () => void
    holdBefore: () => void
    releaseBefore: () => void
    windowState: () => {
        messageCount: number
        oldestSeq: number | null
        newestSeq: number | null
        isLoadingMore: boolean
    }
}

declare global {
    interface Window {
        __probe: Probe
    }
}

let releaseLatestResponse = () => {}
let latestResponseGate: Promise<void> | null = null
let beforeResponseGate: Promise<void> | null = null
let releaseBeforeResponse = () => {}

let currentActiveSessionId = SESSION_ID

window.__probe = {
    requests: [],
    loadMore: async () => {},
    refetch: async () => {},
    appendChatMessage: (text = 'New fixture message after wrap', streamId?: string) => {
        const message = createFixtureMessage(allMessages.length + 1, {
            role: 'agent',
            content: { type: 'codex', data: { type: 'message', message: text, id: streamId } },
        })
        allMessages.push(message)
        ingestIncomingMessages(currentActiveSessionId, [message])
    },
    releaseLatest: () => releaseLatestResponse(),
    holdBefore: () => {
        beforeResponseGate = new Promise<void>((resolve) => {
            releaseBeforeResponse = resolve
        })
    },
    releaseBefore: () => {
        beforeResponseGate = null
        releaseBeforeResponse()
    },
    windowState: () => {
        const state = getMessageWindowState(currentActiveSessionId)
        return {
            messageCount: state.messages.length,
            oldestSeq: state.oldestSeq,
            newestSeq: state.newestSeq,
            isLoadingMore: state.isLoadingMore
        }
    }
}

// Test knobs via query params:
// - ?shortPages=1  — `before` pages return 2 messages regardless of limit, so
//   one page is shorter than the preload margin and cannot push the top
//   sentinel out of the observed box (no intersection transition).
// - ?failBefore=N  — the first N `before` requests reject, mimicking a
//   transient network failure while the sentinel stays covered.
// - ?filteredOlder=1 — every row older than the initial tail page is an
//   agent meta row that normalizeDecryptedMessage filters out, so a loaded
//   page renders zero height and the sentinel cannot move.
// - ?epochBump=1 — `before` responses carry a newer epoch than the tail, so
//   every older-page request hits the store's deliberate epoch-mismatch stop
//   (reset + tail resync, typed terminal stop).
// - ?coldInitial=1 — honor the production cold-open latest-page size instead
//   of returning the legacy full 200-row page used by this fixture by default.
// - ?slowBefore=1 — add latency to older-page responses. Use holdBefore /
//   releaseBefore for tests that require a request to remain in flight.
// - ?cachedReentry=1 — hydrate one cached message before activation, so the
//   latest-tail refresh path can be tested independently from a cold window.
// - ?holdLatest=1 — hold the latest response until `window.__probe.releaseLatest`
//   is called, making the cached first paint observable.
// - ?navigationShell=1 — add a pinned header/composer and outline controls.
// - ?navigationMedia=1 — include generated-image previews in older history.
// - ?codeWrap=1 — include code blocks above and at a history reading position.
// - ?codeWrap=reasoning or compaction — put the target code block inside a nested chat panel.
// - ?codeWrap=reasoning-tail — a reasoning panel near the tail can become scrollable on wrap.
// - ?codeWrap=reasoning-tail-paused — wrap from a scrolled-up reasoning pane at the tail.
// - ?codeWrap=search-tail or search-forward — open a search result at the bottom of a bounded history window.
// - ?sessionSwitch=1 — render session-switch buttons between a preload-margin
//   overflow session and a short-tail collapsed-tools session while honoring
//   the production 20-row latest page size.
const fixtureParams = new URLSearchParams(window.location.search)
const navigationShell = fixtureParams.has('navigationShell')
const navigationMedia = fixtureParams.has('navigationMedia')
const codeWrap = fixtureParams.get('codeWrap')
const wrapSearchWindow = codeWrap === 'search-tail' || codeWrap === 'search-forward' || codeWrap === 'search-single'
const sessionSwitch = fixtureParams.has('sessionSwitch')
const shortPages = fixtureParams.has('shortPages')
const failBeforeCount = Number(fixtureParams.get('failBefore') ?? '0')
const filteredOlder = fixtureParams.has('filteredOlder')
const epochBump = fixtureParams.has('epochBump')
const codexStream = fixtureParams.has('codexStream')
const coldInitial = fixtureParams.has('coldInitial')
const slowBefore = fixtureParams.has('slowBefore')
const cachedReentry = fixtureParams.has('cachedReentry')
const holdLatest = fixtureParams.has('holdLatest')
if (sessionSwitch) {
    currentActiveSessionId = SWITCH_OVERFLOW_SESSION_ID
}
if (holdLatest) {
    latestResponseGate = new Promise<void>((resolve) => {
        releaseLatestResponse = resolve
    })
}
let beforeAttempts = 0

function createFixtureMessage(seq: number, content: DecryptedMessage['content']): DecryptedMessage {
    return {
        id: `m-${seq}`,
        seq,
        localId: null,
        content,
        createdAt: BASE_AT + seq,
        invokedAt: BASE_AT + seq
    } as DecryptedMessage
}

function buildOverflowMarginMessages(): DecryptedMessage[] {
    return Array.from({ length: SWITCH_TOTAL_MESSAGES }, (_, index) => {
        const seq = index + 1
        if (seq <= 200) {
            return createFixtureMessage(seq, {
                role: 'user',
                content: { type: 'text', text: `Overflow-margin older ${seq}` }
            })
        }
        if (seq <= 212) {
            if (seq % 2 === 1) {
                return createFixtureMessage(seq, {
                    role: 'agent',
                    content: {
                        type: 'codex',
                        data: {
                            type: 'tool-call',
                            callId: `ov-call-${seq}`,
                            name: 'Read',
                            input: { file_path: `/tmp/ov-${seq}.ts` }
                        }
                    }
                })
            }
            return createFixtureMessage(seq, {
                role: 'agent',
                content: {
                    type: 'codex',
                    data: {
                        type: 'tool-call-result',
                        callId: `ov-call-${seq - 1}`,
                        output: 'ok'
                    }
                }
            })
        }
        return createFixtureMessage(seq, {
            role: 'user',
            content: { type: 'text', text: `Overflow-margin message ${seq}` }
        })
    })
}

function buildShortTailMessages(): DecryptedMessage[] {
    return Array.from({ length: SWITCH_TOTAL_MESSAGES }, (_, index) => {
        const seq = index + 1
        if (seq <= 198) {
            return createFixtureMessage(seq, {
                role: 'user',
                content: { type: 'text', text: `Short-tail older ${seq}` }
            })
        }
        if (seq <= 218) {
            if (seq % 2 === 1) {
                return createFixtureMessage(seq, {
                    role: 'agent',
                    content: {
                        type: 'codex',
                        data: {
                            type: 'tool-call',
                            callId: `st-call-${seq}`,
                            name: 'Read',
                            input: { file_path: `/tmp/st-${seq}.ts` }
                        }
                    }
                })
            }
            return createFixtureMessage(seq, {
                role: 'agent',
                content: {
                    type: 'codex',
                    data: {
                        type: 'tool-call-result',
                        callId: `st-call-${seq - 1}`,
                        output: 'ok'
                    }
                }
            })
        }
        if (seq === 219) {
            return createFixtureMessage(seq, {
                role: 'agent',
                content: {
                    type: 'codex',
                    data: { type: 'message', message: 'Short-tail summary 219' }
                }
            })
        }
        return createFixtureMessage(seq, {
            role: 'agent',
            content: {
                type: 'codex',
                data: { type: 'message', message: 'Short-tail latest 220' }
            }
        })
    })
}

const sessionMessagesById: Record<string, DecryptedMessage[]> = sessionSwitch
    ? {
        [SWITCH_OVERFLOW_SESSION_ID]: buildOverflowMarginMessages(),
        [SWITCH_SHORT_TAIL_SESSION_ID]: buildShortTailMessages()
    }
    : {}

function codeWrapLines(count: number): string[] {
    return Array.from({ length: count }, (_, index) =>
        `row ${index + 1}: ${'checkpoint pending, review details before continuing; '.repeat(6).trim()}`
    )
}

const allMessages: DecryptedMessage[] = Array.from({ length: TOTAL_MESSAGES }, (_, index) => {
    const seq = index + 1
    if (fixtureParams.has('multipart') && seq === 1183) {
        const content = ['first', 'second'].map(label => ({ type: 'text', text: label + ' test'.repeat(60) }))
        return createFixtureMessage(seq, {
            role: 'agent',
            content: { type: 'output', data: { type: 'assistant', message: { content } } }
        })
    }
    if (fixtureParams.has('reasoningPrepend') && (seq === 1176 || seq === 1181
        || (seq === 1180 && fixtureParams.get('reasoningPrepend') === 'adjacent'))) {
        return createFixtureMessage(seq, {
            role: 'agent',
            content: { type: 'codex', data: { type: 'reasoning', message: 'Thought ' + seq } }
        })
    }
    if (codexStream && seq > TOTAL_MESSAGES - 25) {
        const id = fixtureParams.has('splitStream') && (seq === 1179 || seq === 1181) ? 'split' : undefined
        return createFixtureMessage(seq, {
            role: 'agent',
            content: { type: 'codex', data: { type: 'message', id, message: `Codex output ${seq} ${'test '.repeat(35)}` } }
        })
    }
    if (codeWrap === 'reasoning-tail-paused' && seq === TOTAL_MESSAGES - 3) {
        return createFixtureMessage(seq, {
            role: 'agent',
            content: { type: 'codex', data: { type: 'message', message: ['Earlier chat code', '', '```text', ...codeWrapLines(4), '```'].join('\n') } },
        })
    }
    if ((codeWrap === 'reasoning-tail' || codeWrap === 'reasoning-tail-paused') && seq === TOTAL_MESSAGES - 1) {
        return createFixtureMessage(seq, {
            role: 'agent',
            content: {
                type: 'codex',
                data: {
                    type: 'reasoning',
                    message: [
                        ...(codeWrap === 'reasoning-tail-paused' ? [] : ['Earlier reasoning code', '', '```text', ...codeWrapLines(2), '```', '']),
                        'Target reasoning code', '', '```text', 'target line', '```', '',
                        'Later reasoning code', '', '```text', ...codeWrapLines(codeWrap === 'reasoning-tail-paused' ? 20 : 3), '```',
                    ].join('\n')
                }
            }
        })
    }
    if ((codeWrap === 'reasoning' || codeWrap === 'compaction') && seq === 1150) {
        const text = [
            'Earlier nested code', '', '```text', ...codeWrapLines(6), '```', '',
            'Target nested code', '', '```text', 'target line', '```', '',
            ...Array.from({ length: 16 }, (_, index) => `Follow-up paragraph ${index + 1}\n`)
        ].join('\n')
        return createFixtureMessage(seq, {
            role: 'agent',
            content: {
                type: 'codex',
                data: codeWrap === 'compaction'
                    ? { type: 'compact-summary', summary: text }
                    : { type: 'reasoning', message: text },
            },
        })
    }
    if (wrapSearchWindow && (seq === 1199 || (seq === 1196 && codeWrap !== 'search-single'))) {
        const text = seq === 1199 ? 'Code block to keep in view' : 'Earlier search-window code block'
        return createFixtureMessage(seq, {
            role: 'agent',
            content: {
                type: 'codex',
                data: { type: 'message', message: [text, '', '```text', ...codeWrapLines(2), '```'].join('\n') },
            },
        })
    }
    if (codeWrap !== null && !wrapSearchWindow && (seq === 1130 || seq === 1140 || seq === 1150)) {
        const text = seq === 1150 ? 'Code block to keep in view' : `Earlier code block ${seq}`
        const lines = codeWrapLines(seq === 1150 ? 5 : 7)
        return createFixtureMessage(seq, {
            role: 'agent',
            content: {
                type: 'codex',
                data: { type: 'message', message: [text, '', '```text', ...lines, '```'].join('\n') },
            },
        })
    }
    const filtered = filteredOlder && seq <= TOTAL_MESSAGES - 200
    return {
        id: `m-${seq}`,
        seq,
        localId: null,
        content: navigationMedia && seq % 50 === 0 && seq < TOTAL_MESSAGES
            ? {
                role: 'agent',
                content: {
                    type: 'codex',
                    data: { type: 'generated-image', imageId: `img-${seq}`, fileName: `image-${seq}.svg`, mimeType: 'image/svg+xml' },
                },
            }
            : filtered
            ? { role: 'agent', content: { type: 'output', data: { isMeta: true } } }
            : { role: 'user', content: { type: 'text', text: `Fixture message ${seq}` } },
        createdAt: BASE_AT + seq,
        invokedAt: BASE_AT + seq
    } as DecryptedMessage
})

if (cachedReentry) {
    const cachedMessages = allMessages.slice(-200)
    const cachedOldest = cachedMessages[0]
    const cachedNewest = cachedMessages.at(-1)
    if (!cachedOldest || !cachedNewest) throw new Error('Expected cached fixture messages')
    const oldestPosition = positionOf(cachedOldest)
    const newestPosition = positionOf(cachedNewest)
    sessionStorage.setItem(`hapi:message-window:v2:${SESSION_ID}`, JSON.stringify({
        messages: cachedMessages,
        hasMore: true,
        oldestPositionAt: oldestPosition.at,
        oldestPositionSeq: oldestPosition.seq,
        newestPositionAt: newestPosition.at,
        newestPositionSeq: newestPosition.seq,
        epoch: 1
    }))
}

function positionOf(message: DecryptedMessage): { at: number; seq: number } {
    return { at: message.invokedAt ?? message.createdAt, seq: message.seq ?? 0 }
}

function pageFrom(messages: DecryptedMessage[], overrides: Partial<MessagesResponse['page']>): MessagesResponse['page'] {
    const oldest = messages[0] ?? null
    const newest = messages[messages.length - 1] ?? null
    return {
        direction: 'latest',
        limit: 200,
        epoch: 1,
        reset: false,
        nextBeforeSeq: oldest?.seq ?? null,
        nextBeforeAt: oldest ? positionOf(oldest).at : null,
        nextAfterSeq: newest?.seq ?? null,
        nextAfterAt: newest ? positionOf(newest).at : null,
        snapshotHeadSeq: newest?.seq ?? null,
        snapshotHeadAt: newest ? positionOf(newest).at : null,
        hasMore: false,
        ...overrides
    }
}

const fakeApi = {
    getHubSettings: async () => ({ sessionSummaryInChat: false }),
    getMachines: async () => ({ machines: [] }),
    getGeneratedImageBlob: async () => new Blob(['<svg xmlns="http://www.w3.org/2000/svg" width="240" height="160"><rect width="240" height="160" fill="lightblue"/></svg>'], { type: 'image/svg+xml' }),
    getMessages: async (requestedSessionId: string, query: {
        limit?: number
        beforeAt?: number | null
        beforeSeq?: number | null
        afterAt?: number | null
        afterSeq?: number | null
    }): Promise<MessagesResponse> => {
        const sourceMessages = sessionSwitch
            ? (sessionMessagesById[requestedSessionId] ?? [])
            : allMessages
        const requestedLimit = query.limit ?? 200
        let direction = 'latest'
        if (query.beforeSeq != null || query.beforeAt != null) direction = 'before'
        else if (query.afterSeq != null || query.afterAt != null) direction = 'after'
        const limit = direction === 'latest' && !coldInitial && !cachedReentry && !sessionSwitch ? 200 : requestedLimit
        const responseGate = direction === 'before' ? beforeResponseGate : null
        window.__probe.requests.push({
            sessionId: requestedSessionId,
            direction,
            beforeSeq: query.beforeSeq ?? null,
            limit: query.limit,
            at: Date.now()
        })
        // Small async delay to mimic latency. Some tests deliberately keep an
        // older request in flight while a normal tail synchronization runs.
        await new Promise((resolve) => setTimeout(
            resolve,
            direction === 'before' && slowBefore ? 500 : 50
        ))
        if (responseGate) await responseGate

        if (direction === 'latest' && latestResponseGate) {
            await latestResponseGate
        }

        if (direction === 'before') {
            beforeAttempts += 1
            if (beforeAttempts <= failBeforeCount) {
                throw new Error('fixture: forced before-page failure')
            }
            const cursorAt = query.beforeAt ?? Number.POSITIVE_INFINITY
            const cursorSeq = query.beforeSeq ?? Number.POSITIVE_INFINITY
            const older = sourceMessages.filter((message) => {
                const position = positionOf(message)
                return position.at < cursorAt || (position.at === cursorAt && position.seq < cursorSeq)
            })
            const pageMessages = shortPages ? older.slice(-2) : older.slice(-limit)
            const oldest = pageMessages[0] ?? null
            return {
                messages: pageMessages,
                page: pageFrom(pageMessages, {
                    direction: 'before',
                    limit,
                    epoch: epochBump ? 2 : 1,
                    hasMore: older.length > pageMessages.length,
                    nextBeforeSeq: oldest?.seq ?? null,
                    nextBeforeAt: oldest ? positionOf(oldest).at : null,
                    nextAfterSeq: null,
                    nextAfterAt: null,
                    snapshotHeadSeq: null,
                    snapshotHeadAt: null
                })
            }
        }

        const pageMessages = sourceMessages.slice(-limit)
        // After an epoch bump the "rewritten" tail renders taller rows, so
        // the reset changes content height — this is what re-fires the
        // ResizeObserver coverage re-check in the epoch-reset scenario.
        const rewritten = epochBump && beforeAttempts > 0
        return {
            messages: rewritten
                ? pageMessages.map((message) => ({
                    ...message,
                    content: {
                        role: 'user',
                        content: { type: 'text', text: `Fixture message ${message.seq} ${'x'.repeat(400)}` }
                    }
                }) as DecryptedMessage)
                : pageMessages,
            page: pageFrom(pageMessages, {
                direction: 'latest',
                limit,
                reset: true,
                hasMore: sourceMessages.length > pageMessages.length
            })
        }
    }
} as unknown as ApiClient

const fakeSession = {
    id: SESSION_ID,
    active: true,
    thinking: codexStream,
    agentState: null,
    metadata: { path: '/tmp/fixture', host: 'fixture' }
} as unknown as Session

const noopSend = () => {}
const noopAbort = async () => {}

function FixtureThreadSession(props: { activeSessionId: string }) {
    const { activeSessionId } = props
    const [outlineOpen, setOutlineOpen] = useState(false)
    const [forceScrollToken, setForceScrollToken] = useState(0)
    const {
        messages,
        warning,
        isSyncingTail,
        viewMode,
        isLoadingMore,
        hasMore,
        messagesVersion,
        historyVersion,
        loadMore,
        cancelLoadMore,
        refetch,
        setViewMode
    } = useMessages(fakeApi, activeSessionId)

    window.__probe.loadMore = loadMore
    window.__probe.refetch = refetch

    const blocksByIdRef = useRef<Map<string, ChatBlock>>(new Map())
    const activeSession = useMemo(
        () => ({ ...fakeSession, id: activeSessionId } as Session),
        [activeSessionId]
    )

    const normalizedMessages = useMemo(() => {
        const normalized = []
        for (const message of messages) {
            if (isQueuedForInvocation(message)) continue
            const next = normalizeDecryptedMessage(message)
            if (next) normalized.push(next)
        }
        return normalized
    }, [messages])

    const reduced = useMemo(() => reduceChatBlocks(normalizedMessages, null, {}), [normalizedMessages])
    const reconciled = useMemo(
        () => reconcileChatBlocks(reduced.blocks, blocksByIdRef.current),
        [reduced.blocks]
    )
    blocksByIdRef.current = reconciled.byId
    const visibleBlocks = useMemo(
        () => buildVisibleChatBlocks(reconciled.blocks, { hasMoreMessages: hasMore }),
        [reconciled.blocks, hasMore]
    )

    const runtime = useHappyRuntime({
        session: activeSession,
        blocks: visibleBlocks,
        viewMode,
        isSyncingTail,
        isLoadingMore,
        messagesVersion,
        historyVersion,
        isSending: false,
        onSendMessage: noopSend,
        onAbort: noopAbort
    })

    return (
        <AssistantRuntimeProvider runtime={runtime}>
            {codexStream ? (
                <div data-testid="status">
                    <StatusBar active thinking agentFlavor="codex" agentState={{ requests: {} }} />
                </div>
            ) : null}
            {navigationShell ? (
                <header data-testid="navigation-header" className="flex h-[76px] shrink-0 items-center p-3">
                    <button type="button" onClick={() => setOutlineOpen(true)}>Open history</button>
                    <button type="button" onClick={() => setForceScrollToken(value => value + 1)}>Latest messages</button>
                </header>
            ) : null}
            <HappyThread
                key={sessionSwitch ? `thread-${activeSessionId}` : undefined}
                api={fakeApi}
                session={activeSession}
                sessionId={activeSessionId}
                metadata={null}
                disabled={false}
                onRefresh={() => {}}
                onViewModeChange={setViewMode}
                isSyncingTail={isSyncingTail}
                messagesWarning={warning}
                hasMoreMessages={hasMore}
                isLoadingMoreMessages={isLoadingMore}
                onLoadMore={loadMore}
                onCancelLoadMore={cancelLoadMore}
                // This fixture drives HappyThread directly, bypassing the
                // SessionChat block reduction that computes the real count.
                unseenCount={0}
                rawMessagesCount={messages.length}
                normalizedMessagesCount={normalizedMessages.length}
                messagesVersion={messagesVersion}
                historyVersion={historyVersion}
                forceScrollToken={forceScrollToken}
                outlineOpen={navigationShell && outlineOpen}
                outlineItems={navigationShell ? buildConversationOutline(reconciled.blocks) : []}
                onOutlineOpenChange={setOutlineOpen}
                initialTargetMessageId={wrapSearchWindow ? 'm-1200' : undefined}
                hasMoreNewerMessages={wrapSearchWindow}
                onLoadNewer={codeWrap === 'search-forward' ? async () => {
                    // The initial search jump lands at the boundary. Only
                    // simulate a forward page after the later unwrap reaches it.
                    if (localStorage.getItem('hapi-code-wrap') === '1') return false
                    window.__probe.appendChatMessage('Newer fixture message from the forward page')
                    return true
                } : undefined}
            />
            {navigationShell ? (
                <footer data-testid="navigation-composer" className={`h-[150px] shrink-0 p-3 ${outlineOpen ? 'max-sm:hidden' : ''}`}>
                    <textarea aria-label="Fixture composer" className="w-full resize-none" />
                </footer>
            ) : null}
        </AssistantRuntimeProvider>
    )
}

function FixtureThread() {
    const [activeSessionId, setActiveSessionId] = useState(sessionSwitch ? SWITCH_OVERFLOW_SESSION_ID : SESSION_ID)
    currentActiveSessionId = activeSessionId

    return (
        <div className={navigationShell ? 'flex h-full min-h-0' : 'flex h-screen min-h-0 flex-col'}>
            {navigationShell ? (
                <aside className="hidden w-64 shrink-0 sm:block">Session sidebar</aside>
            ) : null}
            <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col">
                {sessionSwitch ? (
                    <header data-testid="session-switch-header" className="flex h-12 shrink-0 items-center gap-2 border-b p-2">
                        <button
                            type="button"
                            data-testid="switch-overflow-margin"
                            onClick={() => setActiveSessionId(SWITCH_OVERFLOW_SESSION_ID)}
                        >
                            Overflow margin
                        </button>
                        <button
                            type="button"
                            data-testid="switch-short-tail"
                            onClick={() => setActiveSessionId(SWITCH_SHORT_TAIL_SESSION_ID)}
                        >
                            Short tail
                        </button>
                    </header>
                ) : null}
                <FixtureThreadSession
                    key={sessionSwitch ? activeSessionId : 'default'}
                    activeSessionId={activeSessionId}
                />
            </div>
        </div>
    )
}

const queryClient = new QueryClient({
    defaultOptions: {
        queries: { retry: false }
    }
})

ReactDOM.createRoot(document.getElementById('root')!).render(
    <QueryClientProvider client={queryClient}>
        <I18nProvider>
            <FixtureThread />
        </I18nProvider>
    </QueryClientProvider>
)
