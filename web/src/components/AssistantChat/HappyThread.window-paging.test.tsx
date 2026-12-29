import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ComponentProps, PropsWithChildren, ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { restoreCodeWrapScroll } from '@/lib/code-wrap-scroll'
import { I18nProvider } from '@/lib/i18n-context'

const runtime = vi.hoisted(() => ({
    extras: { messagesVersion: 1, historyVersion: 0 },
    rows: [] as string[]
}))

vi.mock('@/hooks/queries/useMachines', () => ({
    useMachines: () => ({ machines: [] })
}))

vi.mock('@assistant-ui/react-markdown', async (importOriginal) => ({
    ...(await importOriginal<typeof import('@assistant-ui/react-markdown')>()),
    MarkdownTextPrimitive: () => <div data-test-message>reasoning text</div>
}))

vi.mock('@assistant-ui/react', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@assistant-ui/react')>()
    return {
        ...actual,
        useAuiState: (selector: (state: unknown) => unknown) => selector({ thread: { extras: runtime.extras } }),
        unstable_useThreadMessageIds: () => runtime.rows,
        ThreadPrimitive: {
            ...actual.ThreadPrimitive,
            Root: ({ children }: PropsWithChildren) => <div>{children}</div>,
            Viewport: ({ children }: PropsWithChildren) => children,
            // A joined reply is one row named after its first loaded part.
            Unstable_MessageById: ({ messageId }: { messageId: string }) => {
                const parts = messageId.split(' ')
                if (parts.length === 1) return <div id={`hapi-message-user-text:${messageId}`} data-test-message>{messageId}</div>
                const children: ReactNode[] = []
                for (let i = 0; i < parts.length; i += 1) {
                    const part = parts[i]!
                    const openPanel = part.match(/^open-reasoning@(\d+):/)
                    if (!part.startsWith('collapsed-reasoning:') && !openPanel) {
                        // One stored message can render several parts with the
                        // same source id, so the key carries the position too.
                        children.push(<MessagePart key={`${i}:${part}`} part={part} />)
                        continue
                    }
                    const prefix = openPanel ? openPanel[0]! : 'collapsed-reasoning:'
                    const ids: string[] = []
                    while (i < parts.length && parts[i]!.startsWith(prefix)) {
                        ids.push(parts[i]!.slice(prefix.length))
                        i += 1
                    }
                    i -= 1
                    children.push(
                        <ReasoningGroup
                            key={ids.join(' ')}
                            ids={ids}
                            collapsed={!openPanel}
                            scrollOffset={openPanel ? Number(openPanel[1]) : undefined}
                        />
                    )
                }
                return (
                    <div id={`hapi-message-agent-text:${parts[0]}`}>
                        {children}
                    </div>
                )
            }
        }
    }
})

import { HappyThread } from '@/components/AssistantChat/HappyThread'
import { Reasoning } from '@/components/assistant-ui/reasoning'
import { ToolGroupCard } from '@/components/ToolCard/ToolGroupCard'
import type { ToolCallBlock } from '@/chat/types'
import type { ToolGroupBlock } from '@/chat/toolGroups'
import type { ApiClient } from '@/api/client'
import type { Session } from '@/types/api'

function reasoningPart(id: string) {
    const props = {
        type: 'reasoning',
        text: 'reasoning text',
        status: { type: 'complete' },
        sourceMessageId: id
    } as ComponentProps<typeof Reasoning>
    return <Reasoning {...props} />
}

/**
 * A collapsed ReasoningGroup clips its parts with `max-h-0 overflow-hidden`.
 * An open one exposes a nested scroller whose content is offset by
 * `scrollOffset`, so inner parts can be scrolled above the panel's top.
 */
function ReasoningGroup({ ids, collapsed, scrollOffset }: {
    ids: string[]
    collapsed: boolean
    scrollOffset?: number
}) {
    return (
        <div
            className="aui-reasoning-group"
            data-test-collapsed={collapsed ? 'true' : undefined}
            data-test-panel-scroll={scrollOffset}
        >
            <button type="button">Reasoning</button>
            <div className={collapsed ? 'max-h-0 overflow-hidden' : undefined}>
                <div data-hapi-nested-scroll="true" className="aui-reasoning-scroll">
                    {ids.map((id) => <div key={id}>{reasoningPart(id)}</div>)}
                </div>
            </div>
        </div>
    )
}

/**
 * An expanded tool group rendered through the real ToolGroupCard, so its rows
 * carry the same tool-call anchors the real thread shows. The spec names the
 * tools in order; growing it appends rows and renames nothing else. A trailing
 * `@<id>` fixes the group's id, which survives a page that keeps its last tool.
 */
function ExpandedToolGroup({ spec, defaultOpen = true }: { spec: string; defaultOpen?: boolean }) {
    const [toolIds, groupId] = spec.split('@')
    const tools = toolIds!.split('+').map((id) => ({
        kind: 'tool-call',
        id,
        localId: null,
        createdAt: 1,
        invokedAt: null,
        tool: {
            id,
            name: 'Read',
            state: 'completed',
            input: { file_path: `/f-${id}` },
            createdAt: 1,
            startedAt: 1,
            completedAt: 2,
            execStartedAt: null,
            execCompletedAt: null,
            description: null,
            result: { content: 'done' },
            permission: undefined
        },
        children: []
    })) as ToolCallBlock[]
    const block: ToolGroupBlock = {
        kind: 'tool-group',
        id: `tool-group:${groupId ?? tools[0]!.id}`,
        createdAt: 1,
        invokedAt: null,
        firstToolId: tools[0]!.id,
        lastToolId: tools.at(-1)!.id,
        tools,
        defaultOpen,
        historyState: 'complete',
        needsOlderHistory: false,
        summary: {
            totalTools: tools.length,
            countsByKind: {
                mutation: 0,
                read: tools.length,
                command: 0,
                search: 0,
                web: 0,
                other: 0
            },
            fileTargets: [],
            commandTargets: [],
            searchTargets: [],
            urlTargets: [],
            otherTargets: [],
            errorCount: 0,
            runningCount: 0,
            pendingCount: 0
        }
    }
    return <ToolGroupCard block={block} metadata={null} />
}

/**
 * Render one part of a joined reply. Text and tool parts carry the singular
 * source marker their real components emit; a `reasoning:` part renders
 * through the real Reasoning component, exactly as the runtime hands it the
 * part's source message id. A `tool-group:` part renders the real expanded
 * ToolGroupCard with one row per named tool.
 */
function MessagePart({ part }: { part: string }) {
    if (part.startsWith('reasoning:')) {
        return reasoningPart(part.slice('reasoning:'.length))
    }
    if (part.startsWith('closed-tool-group:')) {
        return <ExpandedToolGroup spec={part.slice('closed-tool-group:'.length)} defaultOpen={false} />
    }
    if (part.startsWith('tool-group:')) {
        return <ExpandedToolGroup spec={part.slice('tool-group:'.length)} />
    }
    return <div data-hapi-source-message-id={part} data-test-message>{part}</div>
}

const ROW_HEIGHT = 100
const PANEL_HEIGHT = 200
const VIEWPORT_HEIGHT = 500
// Flow rows of the thread: message parts and, inside an expanded group, the
// real tool rows. querySelectorAll dedupes the list.
const FLOW_ROW_SELECTOR = [
    '[data-test-message]',
    '.happy-thread-messages [data-hapi-source-message-id^="tool-call:"]'
].join(', ')
const originals = {
    scrollTo: Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollTo'),
    scrollIntoView: Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView'),
    getBoundingClientRect: Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'getBoundingClientRect'),
    scrollTop: Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollTop')
}

type ThreadProps = ComponentProps<typeof HappyThread>

const messagesOf = (rowIds: string[]) => rowIds.flatMap((row) => row.split(' '))

/** Every message is 100px tall and the viewport shows five of them. */
function installLayout() {
    const viewportOf = (element: Element) => element.closest<HTMLElement>('.chat-scroll-y')
    const rect = (top: number, height: number) => ({
        top, bottom: top + height, height, left: 0, right: 800, width: 800, x: 0, y: top, toJSON: () => ({})
    }) as DOMRect
    // A collapsed reasoning group takes no height in the flow, yet its parts
    // still report their full unclipped rectangles stacked from the group top.
    const layoutOf = (viewport: HTMLElement) => {
        const messages = [...viewport.querySelectorAll(FLOW_ROW_SELECTOR)]
        const rects = new Map<Element, DOMRect>()
        const panels = new Map<Element, number>()
        const hiddenCounts = new Map<Element, number>()
        let flowIndex = 0
        for (const message of messages) {
            const panel = message.closest('.aui-reasoning-group[data-test-panel-scroll]')
            if (panel) {
                let panelTop = panels.get(panel)
                if (panelTop === undefined) {
                    panelTop = flowIndex * ROW_HEIGHT - viewport.scrollTop
                    panels.set(panel, panelTop)
                    flowIndex += PANEL_HEIGHT / ROW_HEIGHT
                }
                const hiddenIndex = hiddenCounts.get(panel) ?? 0
                hiddenCounts.set(panel, hiddenIndex + 1)
                const scrollOffset = panel.querySelector<HTMLElement>('[data-hapi-nested-scroll]')?.scrollTop ?? 0
                rects.set(message, rect(panelTop + hiddenIndex * ROW_HEIGHT - scrollOffset, ROW_HEIGHT))
                continue
            }
            const group = message.closest('.aui-reasoning-group[data-test-collapsed="true"]')
            if (group) {
                const hiddenIndex = hiddenCounts.get(group) ?? 0
                hiddenCounts.set(group, hiddenIndex + 1)
                rects.set(message, rect((flowIndex + hiddenIndex) * ROW_HEIGHT - viewport.scrollTop, ROW_HEIGHT))
            } else {
                rects.set(message, rect(flowIndex * ROW_HEIGHT - viewport.scrollTop, ROW_HEIGHT))
                flowIndex += 1
            }
        }
        return { messages, rects, panels, flowHeight: flowIndex * ROW_HEIGHT }
    }
    // An open reasoning panel scrolls its parts inside the nested scroller;
    // the initial offset comes from the row's `open-reasoning@<offset>:` parts.
    const scrollTops = new WeakMap<Element, number>()
    const maxScrollTop = (element: Element) => Math.max(
        0,
        element.querySelectorAll('[data-test-message]').length * ROW_HEIGHT - PANEL_HEIGHT
    )
    Object.defineProperty(HTMLElement.prototype, 'scrollTop', {
        configurable: true,
        get(this: HTMLElement) {
            const current = scrollTops.get(this)
            if (current !== undefined) return current
            const panel = this.closest('.aui-reasoning-group[data-test-panel-scroll]')
            const initial = panel ? Number(panel.getAttribute('data-test-panel-scroll')) : 0
            const value = Math.max(0, Math.min(initial, maxScrollTop(this)))
            scrollTops.set(this, value)
            return value
        },
        set(this: HTMLElement, value: number) {
            scrollTops.set(this, Math.max(0, Math.min(value, maxScrollTop(this))))
        }
    })
    HTMLElement.prototype.getBoundingClientRect = function getRect(this: HTMLElement) {
        const viewport = viewportOf(this)
        if (!viewport || viewport === this) return rect(0, VIEWPORT_HEIGHT)
        const { messages, rects, panels } = layoutOf(viewport)
        if (this.matches('.aui-reasoning-group, [data-hapi-nested-scroll]')) {
            const panel = this.closest('.aui-reasoning-group[data-test-panel-scroll]')
            const panelTop = panel ? panels.get(panel) : undefined
            if (panelTop !== undefined) return rect(panelTop, PANEL_HEIGHT)
            const parts = [...this.querySelectorAll('[data-hapi-reasoning-source-id]')]
                .map((part) => rects.get(part.querySelector('[data-test-message]')!))
                .filter((part): part is DOMRect => Boolean(part))
            if (parts.length === 0) return rect(-viewport.scrollTop, 1)
            const top = Math.min(...parts.map((part) => part.top))
            if (this.closest('.aui-reasoning-group')?.hasAttribute('data-test-collapsed')) {
                return rect(top, 0)
            }
            return rect(top, Math.max(...parts.map((part) => part.bottom)) - top)
        }
        const own = this.closest('.happy-thread-messages > *') ? messages.filter((message) => this.contains(message)) : []
        if (own.length > 0) return rect(rects.get(own[0]!)!.top, own.length * ROW_HEIGHT)
        return rect(-viewport.scrollTop, 1)
    }
    HTMLElement.prototype.scrollIntoView = function scrollIntoView(this: HTMLElement) {
        const viewport = viewportOf(this)
        if (viewport && viewport !== this) viewport.scrollTop += this.getBoundingClientRect().top
    }
    Object.defineProperty(HTMLElement.prototype, 'scrollTo', {
        configurable: true,
        writable: true,
        value(this: HTMLElement, options: ScrollToOptions) {
            this.scrollTop = options.top ?? 0
        }
    })
}

function installViewportGeometry(viewport: HTMLElement) {
    let top = 0
    Object.defineProperties(viewport, {
        clientHeight: { configurable: true, value: VIEWPORT_HEIGHT },
        scrollHeight: {
            configurable: true,
            get: () => {
                let flowIndex = 0
                const countedPanels = new Set<Element>()
                for (const message of viewport.querySelectorAll(FLOW_ROW_SELECTOR)) {
                    const panel = message.closest('.aui-reasoning-group[data-test-panel-scroll]')
                    if (panel) {
                        if (!countedPanels.has(panel)) {
                            countedPanels.add(panel)
                            flowIndex += PANEL_HEIGHT / ROW_HEIGHT
                        }
                    } else if (!message.closest('.aui-reasoning-group[data-test-collapsed="true"]')) {
                        flowIndex += 1
                    }
                }
                return flowIndex * ROW_HEIGHT
            }
        },
        scrollTop: {
            configurable: true,
            get: () => top,
            set: (value: number) => {
                top = Math.max(0, Math.min(value, viewport.scrollHeight - VIEWPORT_HEIGHT))
            }
        }
    })
}

function rows(from: number, to: number): string[] {
    return Array.from({ length: to - from + 1 }, (_, index) => `m${from + index}`)
}

function renderThread(initial: Partial<ThreadProps> = {}) {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const spies = {
        onViewModeChange: vi.fn(),
        onLoadMore: vi.fn<ThreadProps['onLoadMore']>().mockResolvedValue({ kind: 'stopped', reason: 'exhausted' }),
        onLoadNewer: vi.fn<NonNullable<ThreadProps['onLoadNewer']>>().mockResolvedValue(true),
        onLoadMessageContext: vi.fn<NonNullable<ThreadProps['onLoadMessageContext']>>().mockResolvedValue(true),
        onOutlineOpenChange: vi.fn(),
        onCancelLoadMore: vi.fn()
    }
    let current: Partial<ThreadProps> = initial
    const build = () => (
        <QueryClientProvider client={queryClient}>
            <I18nProvider>
                <HappyThread
                    api={{ getHubSettings: vi.fn().mockResolvedValue({}) } as unknown as ApiClient}
                    session={{ metadata: {} } as Session}
                    sessionId="window-paging-session"
                    metadata={null}
                    disabled={false}
                    onRefresh={vi.fn()}
                    isSyncingTail={false}
                    messagesWarning={null}
                    hasMoreMessages={true}
                    isLoadingMoreMessages={false}
                    unseenCount={0}
                    rawMessagesCount={runtime.rows.length}
                    normalizedMessagesCount={runtime.rows.length}
                    messagesVersion={runtime.extras.messagesVersion}
                    historyVersion={runtime.extras.historyVersion}
                    forceScrollToken={0}
                    outlineOpen={false}
                    outlineItems={[]}
                    {...spies}
                    {...current}
                />
            </I18nProvider>
        </QueryClientProvider>
    )
    const result = render(build())
    const viewport = result.container.querySelector<HTMLElement>('.chat-scroll-y')!
    installViewportGeometry(viewport)
    act(() => { vi.advanceTimersByTime(3_000) })
    const update = (props: Partial<ThreadProps>, nextRows?: string[]) => {
        current = { ...current, ...props }
        if (nextRows) {
            runtime.rows = nextRows
            runtime.extras = {
                messagesVersion: runtime.extras.messagesVersion + 1,
                historyVersion: runtime.extras.historyVersion + 1
            }
        }
        act(() => { result.rerender(build()) })
    }
    const scrollTo = (top: number) => {
        viewport.scrollTop = top
        fireEvent.scroll(viewport)
    }
    const topRow = () => messagesOf(runtime.rows)[Math.floor(viewport.scrollTop / ROW_HEIGHT)]
    return { ...result, ...spies, viewport, update, scrollTo, topRow }
}

beforeEach(() => {
    vi.useFakeTimers()
    runtime.extras = { messagesVersion: 1, historyVersion: 0 }
    runtime.rows = rows(1, 20)
    vi.stubGlobal('ResizeObserver', class {
        observe() {}
        disconnect() {}
    })
    installLayout()
})

afterEach(() => {
    cleanup()
    vi.clearAllTimers()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    for (const [name, descriptor] of Object.entries(originals)) {
        if (descriptor) Object.defineProperty(HTMLElement.prototype, name, descriptor)
        else Reflect.deleteProperty(HTMLElement.prototype, name)
    }
})

describe('reading down a window whose newest rows were trimmed', () => {
    it('asks for the next page at the bottom instead of resetting to the tail', async () => {
        const thread = renderThread()
        thread.scrollTo(700)
        thread.update({ hasMoreNewerMessages: true })
        thread.onViewModeChange.mockClear()

        thread.scrollTo(1_500)
        expect(thread.onLoadNewer).toHaveBeenCalledTimes(1)
        expect(thread.onViewModeChange).not.toHaveBeenCalledWith('tail')
        // The latest messages are not on screen, so the way back stays visible.
        expect(thread.queryByRole('button', { name: /scroll to bottom/i })).not.toBeNull()

        // The page lands: the reader keeps their row and is not dragged along.
        await act(async () => { await Promise.resolve() })
        const readingRow = thread.topRow()
        thread.update({}, rows(6, 30))
        expect(thread.topRow()).toBe(readingRow)
        fireEvent.scroll(thread.viewport)
        expect(thread.topRow()).toBe(readingRow)
        expect(thread.onLoadNewer).toHaveBeenCalledTimes(1)
    })

    it('returns to the tail at the bottom once nothing newer is left', () => {
        const thread = renderThread()
        thread.scrollTo(700)
        thread.update({ hasMoreNewerMessages: true })
        thread.update({ hasMoreNewerMessages: false }, rows(1, 30))
        thread.onViewModeChange.mockClear()

        thread.scrollTo(2_500)
        expect(thread.onLoadNewer).not.toHaveBeenCalled()
        expect(thread.onViewModeChange).toHaveBeenLastCalledWith('tail')
    })

    it('asks again for the page when the first request is refused at the bottom', async () => {
        const thread = renderThread()
        thread.scrollTo(700)
        thread.update({ hasMoreNewerMessages: true })
        thread.onLoadNewer.mockResolvedValueOnce(false)

        thread.scrollTo(1_500)
        expect(thread.onLoadNewer).toHaveBeenCalledTimes(1)
        // The reader is already at the bottom: no scroll event follows the
        // refused request, so the page must be asked for again.
        await act(async () => { await Promise.resolve() })
        await act(async () => { await vi.advanceTimersByTimeAsync(300) })
        expect(thread.onLoadNewer).toHaveBeenCalledTimes(2)
    })

    it.each([
        ['a refused forward page', true],
        ['no forward page', false]
    ])('does not return to the tail when an older page lands after %s', async (_, refused) => {
        const thread = renderThread()
        thread.onLoadMore.mockImplementation(async (onBeforeApply) => {
            onBeforeApply?.(1)
            return { kind: 'applied', historyVersion: 1, hasMore: true, addedRenderableCount: 10 }
        })
        if (refused) {
            thread.onLoadNewer.mockResolvedValue(false)
            thread.scrollTo(700)
            thread.update({ hasMoreNewerMessages: true })
            thread.scrollTo(1_500)
            await act(async () => { await vi.advanceTimersByTimeAsync(2_000) })
            expect(thread.onLoadNewer).toHaveBeenCalled()
            // The reader is back at the latest message by other means.
            thread.update({ hasMoreNewerMessages: false })
        }
        fireEvent.scroll(thread.viewport)
        thread.update({ outlineOpen: true })
        await act(async () => {
            fireEvent.click(thread.getByRole('button', { name: /load earlier/i }))
            await Promise.resolve()
        })
        expect(thread.onLoadMore).toHaveBeenCalledTimes(1)
        thread.onViewModeChange.mockClear()
        thread.update({}, rows(-9, 20))

        expect(thread.onViewModeChange).not.toHaveBeenCalledWith('tail')
    })

    it('resumes the tail when the last page adds nothing below the reader', async () => {
        const thread = renderThread()
        thread.scrollTo(700)
        thread.update({ hasMoreNewerMessages: true })
        thread.scrollTo(1_500)
        await act(async () => { await Promise.resolve() })
        thread.onViewModeChange.mockClear()

        // No scroll event can follow: the reader already sits at the bottom.
        thread.update({ hasMoreNewerMessages: false }, rows(1, 20))
        expect(thread.onViewModeChange).toHaveBeenLastCalledWith('tail')
    })

    it('does not page forward again on its own when loading earlier evicts the visible rows', async () => {
        const thread = renderThread({ outlineOpen: true })
        thread.onLoadMore.mockImplementation(async (onBeforeApply) => {
            onBeforeApply?.(1)
            return { kind: 'applied', historyVersion: 1, hasMore: true, addedRenderableCount: 10 }
        })
        // Load earlier while still at the bottom of the conversation.
        await act(async () => {
            fireEvent.click(thread.getByRole('button', { name: /load earlier/i }))
            await Promise.resolve()
        })
        expect(thread.onLoadMore).toHaveBeenCalledTimes(1)
        thread.update({ hasMoreNewerMessages: true }, rows(-9, 10))
        fireEvent.scroll(thread.viewport)

        expect(thread.onLoadNewer).not.toHaveBeenCalled()
        // One downward step is enough to continue towards the latest messages.
        thread.scrollTo(1_500)
        expect(thread.onLoadNewer).toHaveBeenCalledTimes(1)
    })

    it('waits for the reader when loading earlier leaves a window shorter than the viewport', async () => {
        const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
        // A long tool run folds into one card, so the loaded rows do not fill the viewport.
        runtime.rows = rows(8, 10)
        const thread = renderThread({ outlineOpen: true })
        const loadEarlier = async (historyVersion: number, nextRows: string[]) => {
            thread.onLoadMore.mockImplementationOnce(async (onBeforeApply) => {
                onBeforeApply?.(historyVersion)
                return { kind: 'applied', historyVersion, hasMore: true, addedRenderableCount: 10 }
            })
            await act(async () => {
                fireEvent.click(thread.getByRole('button', { name: /load earlier/i }))
                await Promise.resolve()
            })
            thread.update({ hasMoreNewerMessages: true }, nextRows)
            fireEvent.scroll(thread.viewport)
            await settle()
        }
        thread.onLoadMore.mockClear()

        await loadEarlier(1, rows(5, 7))
        await loadEarlier(2, rows(2, 4))
        expect(thread.onLoadMore).toHaveBeenCalledTimes(2)
        // Wrapping code moves the viewport without the reader scrolling.
        restoreCodeWrapScroll(thread.viewport, 1, -1)
        fireEvent.scroll(thread.viewport)
        expect(thread.onLoadNewer).not.toHaveBeenCalled()

        fireEvent.wheel(thread.viewport, { deltaY: 40 })
        expect(thread.onLoadNewer).toHaveBeenCalledTimes(1)
        await settle()
        thread.onLoadNewer.mockClear()

        // The reader is going down again: a page that still does not fill the
        // viewport asks for the next one without another gesture.
        thread.update({}, rows(5, 7))
        await settle()
        expect(thread.onLoadNewer).toHaveBeenCalled()
    })

    it('keeps filling a short window forward after an older page the reader did not ask for', async () => {
        const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
        const thread = renderThread()
        thread.onLoadMore.mockClear()
        thread.onLoadMore.mockImplementation(async (onBeforeApply) => {
            onBeforeApply?.(2)
            return { kind: 'applied', historyVersion: 2, hasMore: true, addedRenderableCount: 1 }
        })
        // The loaded rows no longer fill the viewport, so both ends are asked for.
        thread.update({ hasMoreNewerMessages: true }, rows(8, 10))
        await settle()
        expect(thread.onLoadMore).toHaveBeenCalledTimes(1)
        thread.onLoadNewer.mockClear()

        thread.update({}, rows(7, 10))
        await settle()
        expect(thread.onLoadNewer).toHaveBeenCalled()
    })

    it('pages forward when the reader stops a few pixels short of the bottom', () => {
        const thread = renderThread()
        thread.scrollTo(700)
        thread.update({ hasMoreNewerMessages: true })

        // Fractional scroll positions can end a few pixels short of the bottom.
        thread.scrollTo(1_497)
        expect(thread.onLoadNewer).toHaveBeenCalledTimes(1)
    })

    it('loads five hidden pages and the visible one without another gesture', async () => {
        const thread = renderThread()
        thread.scrollTo(700)
        thread.update({ hasMoreNewerMessages: true })
        thread.scrollTo(1_500)
        expect(thread.onLoadNewer).toHaveBeenCalledTimes(1)

        // Each landed page holds only collapsed reasoning, so it adds no
        // height: the reader stays at the end and no scroll event follows.
        const hiddenPage = (page: number) =>
            `collapsed-reasoning:${rows(page * 10 + 1, page * 10 + 10).join(' collapsed-reasoning:')}`
        for (let page = 1; page <= 5; page += 1) {
            await act(async () => { await Promise.resolve() })
            thread.update({}, [...rows(1, 20), hiddenPage(page)])
            await act(async () => { await vi.advanceTimersByTimeAsync(250) })
        }
        expect(thread.onLoadNewer).toHaveBeenCalledTimes(6)

        // The visible page lands for the sixth request and ends the chain:
        // nothing sits at the trigger any more.
        await act(async () => { await Promise.resolve() })
        thread.update({ hasMoreNewerMessages: false }, [...rows(1, 20), 'm-visible'])
        await act(async () => { await vi.advanceTimersByTimeAsync(250) })
        expect(thread.onLoadNewer).toHaveBeenCalledTimes(6)
    })

    it('stops forward paging after the consecutive-refusal budget is spent', async () => {
        const thread = renderThread()
        thread.scrollTo(700)
        thread.update({ hasMoreNewerMessages: true })
        thread.onLoadNewer.mockResolvedValue(false)
        thread.scrollTo(1_500)
        await act(async () => { await Promise.resolve() })
        expect(thread.onLoadNewer).toHaveBeenCalledTimes(1)

        await act(async () => { await vi.advanceTimersByTimeAsync(300) })
        expect(thread.onLoadNewer).toHaveBeenCalledTimes(2)
        await act(async () => { await vi.advanceTimersByTimeAsync(300) })
        expect(thread.onLoadNewer).toHaveBeenCalledTimes(3)

        await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
        expect(thread.onLoadNewer).toHaveBeenCalledTimes(3)
    })

    it('keeps the reading row when the page trims the start of the reply being read', async () => {
        runtime.rows = [rows(1, 18).join(' '), ...rows(19, 20)]
        const thread = renderThread()
        thread.scrollTo(700)
        thread.update({ hasMoreNewerMessages: true })
        thread.scrollTo(1_500)
        await act(async () => { await Promise.resolve() })
        expect(thread.topRow()).toBe('m16')

        thread.update({}, [rows(6, 18).join(' '), ...rows(19, 30)])
        expect(thread.topRow()).toBe('m16')
    })

    it.each([
        ['is renamed too', ''],
        ['keeps its id', '@group']
    ])('keeps the tool row under the reader when a page grows an expanded group that %s', async (_, groupId) => {
        const group = (reply: string, ids: string[]) => `${reply} tool-group:${ids.join('+')}${groupId}`
        runtime.rows = [group('m-reply', ['t1', 't2', 't3', 't4', 't5', 't6', 't7', 't8'])]
        const thread = renderThread()
        thread.update({ hasMoreNewerMessages: true })

        // The reader parks with the fourth tool row of the expanded group at
        // the viewport top, which is the end of the loaded rows.
        thread.scrollTo(400)
        expect(thread.onLoadNewer).toHaveBeenCalledTimes(1)
        const rowUnderReader = () => thread.viewport
            .querySelector<HTMLElement>('[data-hapi-source-message-id="tool-call:t4"]')!
        expect(rowUnderReader().getBoundingClientRect().top).toBe(0)

        // The page lands: the reply's first loaded part changed (the row is
        // renamed) and the group grew, so the row the reader was anchored to
        // is gone.
        await act(async () => { await Promise.resolve() })
        thread.update({}, [group('m-renamed', ['t0', 't1', 't2', 't3', 't4', 't5', 't6', 't7', 't8', 't9'])])

        expect(rowUnderReader().getBoundingClientRect().top).toBe(0)
    })
})

describe('a tool group the reader opened by hand', () => {
    const toggleOf = (thread: ReturnType<typeof renderThread>) =>
        thread.viewport.querySelector<HTMLButtonElement>('[data-testid="tool-group-card-header"] button')!

    it('keeps a hand-opened group open when a forward page renames its reply', async () => {
        runtime.rows = ['m-reply closed-tool-group:t1+t2+t3']
        const thread = renderThread()
        expect(toggleOf(thread).getAttribute('aria-expanded')).toBe('false')

        fireEvent.click(toggleOf(thread))
        expect(toggleOf(thread).getAttribute('aria-expanded')).toBe('true')

        // The page lands: the reply's first loaded part changed name, so the
        // cards remount; the tools themselves are unchanged.
        await act(async () => { await Promise.resolve() })
        thread.update({}, ['m-renamed closed-tool-group:t1+t2+t3'])
        expect(toggleOf(thread).getAttribute('aria-expanded')).toBe('true')
    })

    it('keeps a hand-opened group open when a page renames its reply and trims its first tools', async () => {
        runtime.rows = ['m-reply closed-tool-group:t1+t2+t3']
        const thread = renderThread()
        fireEvent.click(toggleOf(thread))
        expect(toggleOf(thread).getAttribute('aria-expanded')).toBe('true')

        thread.update({}, ['m-renamed closed-tool-group:t2+t3'])
        expect(toggleOf(thread).getAttribute('aria-expanded')).toBe('true')
    })

    it('keeps a hand-opened group open when its tools are trimmed in place', async () => {
        runtime.rows = ['m-reply closed-tool-group:t1+t2+t3']
        const thread = renderThread()
        fireEvent.click(toggleOf(thread))
        expect(toggleOf(thread).getAttribute('aria-expanded')).toBe('true')

        thread.update({}, ['m-reply closed-tool-group:t2+t3'])
        expect(toggleOf(thread).getAttribute('aria-expanded')).toBe('true')
    })

    it('keeps a hand-closed group closed when a page grows it', async () => {
        runtime.rows = ['m-reply tool-group:t1+t2']
        const thread = renderThread()
        expect(toggleOf(thread).getAttribute('aria-expanded')).toBe('true')

        fireEvent.click(toggleOf(thread))
        expect(toggleOf(thread).getAttribute('aria-expanded')).toBe('false')

        thread.update({}, ['m-renamed tool-group:t0+t1+t2+t3'])
        expect(toggleOf(thread).getAttribute('aria-expanded')).toBe('false')
    })

    it('keeps an untouched group on its default across the page', async () => {
        runtime.rows = ['m-reply closed-tool-group:t1+t2']
        const thread = renderThread()

        thread.update({}, ['m-renamed closed-tool-group:t1+t2'])
        expect(toggleOf(thread).getAttribute('aria-expanded')).toBe('false')
    })
})

describe('forward paging bookkeeping', () => {
    it('keeps the part on screen, not the start of the reply, when a page trims the window', () => {
        runtime.rows = [rows(1, 20).join(' ')]
        const thread = renderThread({ hasMoreNewerMessages: true })
        thread.scrollTo(700)
        thread.scrollTo(1_500)
        // The store keeps every row from this message on, so the first part of
        // a long reply would let the window grow with each page.
        expect(thread.onLoadNewer.mock.lastCall![0]!()).toBe('m16')
    })

    it('keeps the visible text ahead of reasoning scrolled out of sight in an open panel', () => {
        runtime.rows = [[
            ...rows(1, 16),
            ...rows(17, 20).map((id) => `open-reasoning@150:${id}`)
        ].join(' '), ...rows(21, 30)]
        const thread = renderThread({ hasMoreNewerMessages: true })
        thread.scrollTo(700)
        thread.scrollTo(2_300)
        expect(thread.onLoadNewer).toHaveBeenCalledTimes(1)
        thread.scrollTo(1_550)
        // The panel starts below the viewport top; parts scrolled above its
        // inner scroller must not replace the text the reader is on.
        expect(thread.onLoadNewer.mock.lastCall![0]!()).toBe('m16')
    })

    it('still uses a part of the panel when the panel starts above the viewport top', () => {
        runtime.rows = [[
            ...rows(1, 16),
            ...rows(17, 20).map((id) => `open-reasoning@100:${id}`)
        ].join(' '), ...rows(21, 30)]
        const thread = renderThread({ hasMoreNewerMessages: true })
        thread.scrollTo(700)
        thread.scrollTo(2_300)
        expect(thread.onLoadNewer).toHaveBeenCalledTimes(1)
        thread.scrollTo(1_650)
        // The panel itself crosses the viewport top, so a part of the panel
        // still bounds the trim rather than an earlier message.
        expect(thread.onLoadNewer.mock.lastCall![0]!()).toBe('m18')
    })

    it('stops following when the loaded rows end before the latest message', () => {
        const thread = renderThread()
        expect(thread.topRow()).toBe('m16')
        thread.update({ hasMoreNewerMessages: true })
        thread.update({}, rows(1, 25))
        expect(thread.topRow()).toBe('m16')
    })

    // At the end of the loaded rows none of these moves the viewport, so no
    // scroll event follows and the gesture itself has to ask.
    const swipe = (viewport: HTMLElement, from: number, to: number) => {
        fireEvent.touchStart(viewport, { touches: [{ clientX: 10, clientY: from }] })
        for (const y of [(from + to) / 2, to]) fireEvent.touchMove(viewport, { touches: [{ clientX: 10, clientY: y }] })
        fireEvent.touchEnd(viewport, { touches: [] })
    }
    const refusedAtTheEnd = async () => {
        const thread = renderThread()
        thread.onLoadNewer.mockResolvedValue(false)
        thread.scrollTo(700)
        thread.update({ hasMoreNewerMessages: true })
        thread.scrollTo(1_500)
        await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
        const automatic = thread.onLoadNewer.mock.calls.length
        await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
        expect(thread.onLoadNewer).toHaveBeenCalledTimes(automatic)

        return { ...thread, automatic }
    }

    it.each<[string, (viewport: HTMLElement) => void]>([
        ['a downward wheel', (viewport) => fireEvent.wheel(viewport, { deltaY: 50 })],
        ['Page Down', (viewport) => fireEvent.keyDown(viewport, { key: 'PageDown' })],
        ['Arrow Down', (viewport) => fireEvent.keyDown(viewport, { key: 'ArrowDown' })],
        ['End', (viewport) => fireEvent.keyDown(viewport, { key: 'End' })],
        ['Space', (viewport) => fireEvent.keyDown(viewport, { key: ' ' })],
        ['a swipe towards newer messages', (viewport) => swipe(viewport, 400, 300)]
    ])('asks again on %s once the automatic retries are used up', async (_, gesture) => {
        const thread = await refusedAtTheEnd()
        gesture(thread.viewport)
        expect(thread.onLoadNewer).toHaveBeenCalledTimes(thread.automatic + 1)
    })

    it.each<[string, (thread: { viewport: HTMLElement, scrollTo: (top: number) => void }) => void]>([
        ['Page Up', ({ viewport }) => fireEvent.keyDown(viewport, { key: 'PageUp' })],
        ['Shift and Space', ({ viewport }) => fireEvent.keyDown(viewport, { key: ' ', shiftKey: true })],
        ['Space on a button', ({ viewport }) => {
            const button = viewport.appendChild(document.createElement('button'))
            fireEvent.keyDown(button, { key: ' ' })
        }],
        ['a tap', ({ viewport }) => swipe(viewport, 400, 398)],
        ['a swipe towards older messages', ({ viewport }) => swipe(viewport, 300, 400)],
        ['Page Down away from the end', ({ viewport, scrollTo }) => {
            scrollTo(700)
            fireEvent.keyDown(viewport, { key: 'PageDown' })
        }],
        ['a swipe away from the end', ({ viewport, scrollTo }) => {
            scrollTo(700)
            swipe(viewport, 400, 300)
        }]
    ])('does not ask for a newer page on %s', async (_, gesture) => {
        const thread = await refusedAtTheEnd()
        gesture(thread)
        expect(thread.onLoadNewer).toHaveBeenCalledTimes(thread.automatic)
    })
})

describe('reading up into the start of a reply', () => {
    it('keeps the reading row when older parts join the reply and the newest rows are trimmed', async () => {
        runtime.rows = [rows(1, 12).join(' '), ...rows(13, 20)]
        const thread = renderThread({ outlineOpen: true })
        thread.onLoadMore.mockImplementation(async (onBeforeApply) => {
            onBeforeApply?.(1)
            return { kind: 'applied', historyVersion: 1, hasMore: true, addedRenderableCount: 10 }
        })
        thread.scrollTo(200)
        await act(async () => {
            fireEvent.click(thread.getByRole('button', { name: /load earlier/i }))
            await Promise.resolve()
        })
        expect(thread.topRow()).toBe('m3')

        // Ten older parts arrive, ten newest rows leave: the height is unchanged.
        thread.update({ hasMoreNewerMessages: true }, [rows(-9, 10).join(' ')])
        expect(thread.topRow()).toBe('m3')
    })
})

describe('reading a reply whose visible parts are only reasoning', () => {
    it('keeps the reading row when a page renames a reasoning-only reply that fills the viewport', async () => {
        // The reasoning-only reply is the whole window: no sibling row and no
        // tool/text marker can anchor the restore, only the reasoning parts.
        runtime.rows = [rows(1, 18).map((id) => `reasoning:${id}`).join(' ')]
        const thread = renderThread()
        thread.scrollTo(700)
        thread.update({ hasMoreNewerMessages: true })
        thread.scrollTo(1_400)
        expect(thread.onLoadNewer).toHaveBeenCalledTimes(1)
        await act(async () => { await Promise.resolve() })

        // The page trims the start of the reply, renaming its row.
        thread.update({}, [rows(6, 18).map((id) => `reasoning:${id}`).join(' '), ...rows(19, 30)])
        expect(thread.topRow()).toBe('reasoning:m14')
    })
})

describe('reading a reply with an open reasoning panel', () => {
    const scrollerOf = (viewport: HTMLElement) =>
        viewport.querySelector<HTMLElement>('[data-hapi-nested-scroll]')!
    const partOf = (viewport: HTMLElement, id: string) =>
        viewport.querySelector<HTMLElement>(`[data-hapi-reasoning-source-id="${id}"]`)!

    it('keeps the part visible in a scrolled panel on screen when a page renames its reply', () => {
        runtime.rows = [
            ...rows(1, 10),
            [...rows(11, 14), ...rows(15, 18).map((id) => `open-reasoning@0:${id}`)].join(' '),
            ...rows(19, 30)
        ]
        const thread = renderThread({ hasMoreNewerMessages: true })
        thread.scrollTo(1_000)
        thread.scrollTo(2_300)
        expect(thread.onLoadNewer).toHaveBeenCalledTimes(1)
        thread.scrollTo(1_000)
        // Scrolling the panel alone fires no scroll event on the viewport.
        scrollerOf(thread.viewport).scrollTop = 100
        thread.onLoadNewer.mock.lastCall![0]!()
        const panelTop = scrollerOf(thread.viewport).getBoundingClientRect().top
        const before = partOf(thread.viewport, 'm16').getBoundingClientRect().top

        // The page trims the reply's text, so the row is renamed and only the
        // panel remains from it.
        thread.update({}, [
            ...rows(1, 10),
            rows(15, 18).map((id) => `open-reasoning@0:${id}`).join(' '),
            ...rows(19, 30)
        ])

        expect(scrollerOf(thread.viewport).getBoundingClientRect().top).toBe(panelTop)
        expect(partOf(thread.viewport, 'm16').getBoundingClientRect().top).toBe(before)
        expect(scrollerOf(thread.viewport).scrollTop).toBe(100)
    })

    it('keeps the panel part in place when the outer viewport is restored through a text part', () => {
        runtime.rows = [
            [...rows(1, 16), ...rows(17, 20).map((id) => `open-reasoning@0:${id}`)].join(' '),
            ...rows(21, 30)
        ]
        const thread = renderThread({ hasMoreNewerMessages: true })
        thread.scrollTo(1_500)
        thread.scrollTo(2_300)
        expect(thread.onLoadNewer).toHaveBeenCalledTimes(1)
        thread.scrollTo(1_500)
        scrollerOf(thread.viewport).scrollTop = 100
        thread.onLoadNewer.mock.lastCall![0]!()
        const part = partOf(thread.viewport, 'm18')
        expect(part.getBoundingClientRect().top).toBe(100)

        // The page trims older parts of the reply but keeps text on screen.
        thread.update({}, [
            [...rows(11, 16), ...rows(17, 20).map((id) => `open-reasoning@0:${id}`)].join(' '),
            ...rows(21, 40)
        ])

        expect(partOf(thread.viewport, 'm18').getBoundingClientRect().top).toBe(100)
        expect(partOf(thread.viewport, 'm19').getBoundingClientRect().top).toBe(200)
        expect(scrollerOf(thread.viewport).scrollTop).toBe(100)
    })
})

describe('reading a reply with a collapsed reasoning group', () => {
    it('keeps the answer text in place when an older page prepends reasoning to the group and renames the row', async () => {
        runtime.rows = [...rows(1, 18), 'collapsed-reasoning:m19 m20', ...rows(21, 25)]
        const thread = renderThread({ outlineOpen: true })
        let respond!: () => void
        thread.onLoadMore.mockImplementation((onBeforeApply) => new Promise((resolve) => {
            respond = () => {
                onBeforeApply?.(1)
                resolve({ kind: 'applied', historyVersion: 1, hasMore: true, addedRenderableCount: 10 })
            }
        }))
        thread.scrollTo(1_800)
        const answerText = () => thread.viewport.querySelector<HTMLElement>('[data-hapi-source-message-id="m20"]')!
        expect(answerText().getBoundingClientRect().top).toBe(0)

        await act(async () => {
            fireEvent.click(thread.getByRole('button', { name: /load earlier/i }))
            await Promise.resolve()
        })
        expect(thread.onLoadMore).toHaveBeenCalledTimes(1)

        // Ten older rows and one more hidden reasoning part arrive; the reply's
        // row is named after its new first part.
        await act(async () => { respond() })
        thread.update({ hasMoreNewerMessages: true }, [
            ...rows(-9, 18),
            'collapsed-reasoning:m-9 collapsed-reasoning:m19 m20',
            ...rows(21, 25)
        ])
        expect(answerText().getBoundingClientRect().top).toBe(0)
    })
})

describe('reading a part of a stored message that shares its id with another part', () => {
    it.each([
        ['answer text after collapsed reasoning', 'collapsed-reasoning:m12', 1_100, 0],
        ['the second of two text parts', 'm12', 1_200, 1]
    ])('keeps %s in place when an older page renames the reply', async (_label, firstPart, top, index) => {
        runtime.rows = [[...rows(1, 11), firstPart, 'm12', ...rows(13, 18)].join(' ')]
        const thread = renderThread({ outlineOpen: true })
        let respond!: () => void
        thread.onLoadMore.mockImplementation((onBeforeApply) => new Promise((resolve) => {
            respond = () => {
                onBeforeApply?.(1)
                resolve({ kind: 'applied', historyVersion: 1, hasMore: true, addedRenderableCount: 10 })
            }
        }))
        const partBeingRead = () =>
            thread.viewport.querySelectorAll<HTMLElement>('[data-hapi-source-message-id="m12"]')[index]!
        thread.scrollTo(top)
        expect(partBeingRead().getBoundingClientRect().top).toBe(0)

        await act(async () => {
            fireEvent.click(thread.getByRole('button', { name: /load earlier/i }))
            await Promise.resolve()
        })
        expect(thread.onLoadMore).toHaveBeenCalledTimes(1)

        // Of everything on screen, only the part being read survives the page.
        await act(async () => { respond() })
        thread.update({ hasMoreNewerMessages: true }, [
            [...rows(-4, 11), firstPart, 'm12', ...rows(19, 30)].join(' ')
        ])
        expect(partBeingRead().getBoundingClientRect().top).toBe(0)
    })

    it('does not let a search mark inside a part become an anchor or shift the occurrence number', async () => {
        // The highlighter wraps a match inside the first same-id part; it can
        // be gone again by the time the page lands, so it must take no part
        // in the anchor identity.
        runtime.rows = [[...rows(1, 11), 'm12', 'm12', ...rows(13, 18)].join(' ')]
        const thread = renderThread({ outlineOpen: true })
        let respond!: () => void
        thread.onLoadMore.mockImplementation((onBeforeApply) => new Promise((resolve) => {
            respond = () => {
                onBeforeApply?.(1)
                resolve({ kind: 'applied', historyVersion: 1, hasMore: true, addedRenderableCount: 10 })
            }
        }))
        const parts = () => thread.viewport.querySelectorAll<HTMLElement>(
            '[data-hapi-source-message-id="m12"]:not([data-hapi-source-search-match])'
        )
        thread.scrollTo(1_200)
        const mark = document.createElement('mark')
        mark.setAttribute('data-hapi-source-search-match', 'true')
        mark.setAttribute('data-hapi-source-message-id', 'm12')
        mark.className = 'hapi-message-search-target'
        parts()[0]!.appendChild(mark)
        expect(parts()[1]!.getBoundingClientRect().top).toBe(0)

        await act(async () => {
            fireEvent.click(thread.getByRole('button', { name: /load earlier/i }))
            await Promise.resolve()
        })
        expect(thread.onLoadMore).toHaveBeenCalledTimes(1)

        // The search is gone by the time the page lands.
        mark.remove()
        await act(async () => { respond() })
        thread.update({ hasMoreNewerMessages: true }, [
            [...rows(-4, 11), 'm12', 'm12', ...rows(19, 30)].join(' ')
        ])
        expect(parts()[1]!.getBoundingClientRect().top).toBe(0)
    })
})

describe('jumping to an outline entry', () => {
    const item = (id: string) => ({
        id: `outline:user-text:${id}`,
        targetMessageId: `user-text:${id}`,
        kind: 'user' as const,
        label: `prompt ${id}`,
        createdAt: 1
    })
    const flush = () => act(async () => {
        await Promise.resolve()
        await Promise.resolve()
        await Promise.resolve()
    })
    const settle = async (ms: number) => {
        await act(async () => { await vi.advanceTimersByTimeAsync(ms) })
    }

    it('loads the context once and lands on the target without walking older pages', async () => {
        const thread = renderThread({ outlineOpen: true, outlineItems: [item('m-500')] })
        let contextLoaded!: (loaded: boolean) => void
        thread.onLoadMessageContext.mockImplementation(() => new Promise((resolve) => { contextLoaded = resolve }))

        fireEvent.click(thread.getByRole('button', { name: /prompt m-500/ }))
        await flush()
        expect(thread.onLoadMessageContext).toHaveBeenCalledExactlyOnceWith('m-500', expect.objectContaining({ isCurrent: expect.any(Function) }))
        expect(thread.getByTestId('search-target-status')).toBeInTheDocument()

        // A live update while the context is loading must not release the jump.
        thread.update({}, rows(1, 21))
        thread.update({ hasMoreNewerMessages: true }, rows(-520, -480))
        await act(async () => { contextLoaded(true) })
        await settle(2_000)

        expect(thread.topRow()).toBe('m-500')
        expect(thread.onLoadMessageContext).toHaveBeenCalledTimes(1)
        expect(thread.onLoadMore).not.toHaveBeenCalled()
        expect(thread.onOutlineOpenChange).toHaveBeenCalledWith(false)
        expect(thread.queryByTestId('search-target-status')).toBeNull()
    })

    it('does not re-enter tail mode from a programmatic scroll while the jump holds the viewport', async () => {
        const thread = renderThread({ outlineOpen: true, outlineItems: [item('m-500')] })
        thread.onViewModeChange.mockClear()
        let contextLoaded!: (loaded: boolean) => void
        thread.onLoadMessageContext.mockImplementation(() => new Promise((resolve) => { contextLoaded = resolve }))

        fireEvent.click(thread.getByRole('button', { name: /prompt m-500/ }))
        await flush()

        // Mounting the historical window can clamp the viewport to its bottom;
        // that programmatic scroll must not read as "the reader is at the tail".
        thread.update({}, rows(1, 21))
        thread.scrollTo(1_600)
        thread.update({ hasMoreNewerMessages: true }, rows(-520, -480))
        await act(async () => { contextLoaded(true) })
        await settle(2_000)

        expect(thread.onViewModeChange).not.toHaveBeenCalledWith('tail')
        expect(thread.topRow()).toBe('m-500')
    })

    it('scrolls straight to a target that is already rendered', async () => {
        const thread = renderThread({ outlineOpen: true, outlineItems: [item('m3')] })
        fireEvent.click(thread.getByRole('button', { name: /prompt m3/ }))
        await settle(2_000)

        expect(thread.topRow()).toBe('m3')
        expect(thread.onLoadMessageContext).not.toHaveBeenCalled()
        expect(thread.onViewModeChange).toHaveBeenLastCalledWith('history')
    })

    it('lands on a rendered row that is found through its source id wrapper', async () => {
        const thread = renderThread({ outlineOpen: true, outlineItems: [item('m3')] })
        // A grouped/joined card may render the source row under a different
        // DOM id while carrying the source message id as data, the same way
        // search resolves a rendered target.
        const row = thread.viewport.querySelector<HTMLElement>('#hapi-message-user-text\\:m3')!
        row.id = 'aui-row-3'
        row.setAttribute('data-hapi-source-message-ids', 'm3')
        fireEvent.click(thread.getByRole('button', { name: /prompt m3/ }))
        await settle(2_000)

        expect(thread.onLoadMessageContext).not.toHaveBeenCalled()
        expect(thread.topRow()).toBe('m3')
    })

    it('cancels a pending older load when landing on a rendered entry', async () => {
        const thread = renderThread({ outlineOpen: true, outlineItems: [item('m14')] })
        thread.onLoadMore.mockImplementation(() => new Promise(() => {}))
        fireEvent.click(thread.getByRole('button', { name: /load earlier/i }))
        await flush()
        expect(thread.onLoadMore).toHaveBeenCalledTimes(1)

        fireEvent.click(thread.getByRole('button', { name: /prompt m14/ }))
        // Longer than the realignment that follows a landing.
        await settle(3_000)
        expect(thread.topRow()).toBe('m14')
        expect(thread.queryByTestId('search-target-status')).toBeNull()
        expect(thread.onCancelLoadMore).toHaveBeenCalledTimes(1)
        expect(thread.onLoadMessageContext).not.toHaveBeenCalled()
    })

    it('cancels a pending context request when a rendered entry is selected', async () => {
        const thread = renderThread({ outlineOpen: true, outlineItems: [item('m-500'), item('m14')] })
        let contextLoaded!: (loaded: boolean) => void
        thread.onLoadMessageContext.mockImplementation(() => new Promise((resolve) => { contextLoaded = resolve }))

        fireEvent.click(thread.getByRole('button', { name: /prompt m-500/ }))
        await flush()
        expect(thread.onLoadMessageContext).toHaveBeenCalledExactlyOnceWith('m-500', expect.objectContaining({ isCurrent: expect.any(Function) }))
        thread.update({ isLoadingMoreMessages: true })

        fireEvent.click(thread.getByRole('button', { name: /prompt m14/ }))
        await settle(200)
        expect(thread.topRow()).toBe('m14')
        expect(thread.queryByTestId('search-target-status')).toBeNull()
        expect(thread.onCancelLoadMore).toHaveBeenCalledTimes(1)

        await act(async () => { contextLoaded(true) })
        await settle(200)
        expect(thread.topRow()).toBe('m14')
    })

    it('consumes a pending search jump without dismissing it when a rendered entry is selected', async () => {
        const onInitialTargetConsumed = vi.fn()
        const onSearchTargetDismissed = vi.fn()
        const thread = renderThread({
            outlineOpen: true,
            outlineItems: [item('m14')],
            onInitialTargetConsumed,
            onSearchTargetDismissed
        })
        let searchContextLoaded!: (loaded: boolean) => void
        thread.onLoadMessageContext.mockImplementationOnce(() => new Promise((resolve) => { searchContextLoaded = resolve }))
        thread.update({ initialTargetMessageId: 'm-500' })
        await flush()
        expect(thread.onLoadMessageContext).toHaveBeenCalledExactlyOnceWith('m-500', expect.objectContaining({ isCurrent: expect.any(Function) }))
        thread.update({ isLoadingMoreMessages: true })

        fireEvent.click(thread.getByRole('button', { name: /prompt m14/ }))
        // The route retains the target after consuming it, so
        // `skipInitialTailSync` stays on and no tail sync replaces the window.
        expect(onInitialTargetConsumed).toHaveBeenCalledTimes(1)
        expect(onSearchTargetDismissed).not.toHaveBeenCalled()
        await settle(200)

        expect(thread.topRow()).toBe('m14')
        expect(thread.queryByTestId('search-target-status')).toBeNull()
        expect(thread.onCancelLoadMore).toHaveBeenCalledTimes(1)

        // The false result of the cancelled search must not retry its context.
        await act(async () => { searchContextLoaded(false) })
        await settle(3_000)
        expect(thread.onLoadMessageContext).toHaveBeenCalledTimes(1)
        expect(thread.topRow()).toBe('m14')
    })

    it('keeps the locating status until an unloaded entry renders during a pending search', async () => {
        const onInitialTargetConsumed = vi.fn()
        const onSearchTargetDismissed = vi.fn()
        const thread = renderThread({
            outlineOpen: true,
            outlineItems: [item('m-600')],
            onInitialTargetConsumed,
            onSearchTargetDismissed
        })
        const finish: Array<(loaded: boolean) => void> = []
        thread.onLoadMessageContext.mockImplementation(() => new Promise((resolve) => { finish.push(resolve) }))
        thread.update({ initialTargetMessageId: 'm-500' })
        await flush()
        expect(thread.onLoadMessageContext).toHaveBeenCalledExactlyOnceWith('m-500', expect.objectContaining({ isCurrent: expect.any(Function) }))
        expect(thread.getByTestId('search-target-status')).toBeInTheDocument()

        fireEvent.click(thread.getByRole('button', { name: /prompt m-600/ }))
        expect(onInitialTargetConsumed).toHaveBeenCalledTimes(1)
        expect(onSearchTargetDismissed).not.toHaveBeenCalled()
        expect(thread.getByTestId('search-target-status')).toBeInTheDocument()

        thread.update({ isLoadingMoreMessages: true })
        await settle(200)
        expect(thread.onLoadMessageContext).toHaveBeenCalledTimes(2)
        expect(thread.onLoadMessageContext).toHaveBeenLastCalledWith('m-600', expect.objectContaining({ isCurrent: expect.any(Function) }))
        expect(thread.getByTestId('search-target-status')).toBeInTheDocument()

        // Once the entry's context is rendered, the locating status clears.
        thread.update({ isLoadingMoreMessages: false }, rows(-620, -580))
        await act(async () => { finish[1]!(true) })
        await settle(2_000)
        expect(thread.queryByTestId('search-target-status')).toBeNull()
        expect(thread.topRow()).toBe('m-600')
    })

    it('keeps a finished search target when selecting a rendered outline entry', async () => {
        const onSearchTargetDismissed = vi.fn()
        const thread = renderThread({
            outlineOpen: true,
            outlineItems: [item('m14')],
            initialTargetMessageId: 'm3',
            onSearchTargetDismissed
        })
        await settle(2_000)
        expect(thread.onLoadMessageContext).toHaveBeenCalledWith('m3', expect.objectContaining({ isCurrent: expect.any(Function) }))
        expect(thread.queryByTestId('search-target-status')).toBeNull()

        fireEvent.click(thread.getByRole('button', { name: /prompt m14/ }))
        await settle(2_000)
        expect(thread.topRow()).toBe('m14')
        expect(onSearchTargetDismissed).not.toHaveBeenCalled()
        expect(thread.onLoadMessageContext).toHaveBeenCalledTimes(1)

        // A loading flag change must not restart the finished search jump.
        thread.update({ isLoadingMoreMessages: true })
        await settle(200)
        thread.update({ isLoadingMoreMessages: false })
        await settle(10_000)
        expect(thread.topRow()).toBe('m14')
        expect(onSearchTargetDismissed).not.toHaveBeenCalled()
        expect(thread.onLoadMessageContext).toHaveBeenCalledTimes(1)
    })

    it('loads the context when an applied but unrendered page evicts a rendered entry', async () => {
        const thread = renderThread({ outlineOpen: true, outlineItems: [item('m14')] })
        let respond!: () => void
        thread.onLoadMore.mockImplementation((onBeforeApply) => new Promise((resolve) => {
            respond = () => {
                onBeforeApply?.(1)
                resolve({ kind: 'applied', historyVersion: 1, hasMore: true, addedRenderableCount: 10 })
            }
        }))
        thread.onLoadMessageContext.mockImplementation(async () => {
            thread.update({}, rows(8, 28))
            return true
        })
        fireEvent.click(thread.getByRole('button', { name: /load earlier/i }))
        await flush()
        expect(thread.onLoadMore).toHaveBeenCalledTimes(1)
        // The page is applied in the store, but the rows are not rendered yet.
        act(() => { thread.onLoadMore.mock.calls[0]![0]?.(1) })
        thread.update({ messagesVersion: 2 })

        fireEvent.click(thread.getByRole('button', { name: /prompt m14/ }))
        await settle(3_000)
        expect(thread.getByTestId('search-target-status')).toBeInTheDocument()
        expect(thread.onCancelLoadMore).not.toHaveBeenCalled()

        await act(async () => { respond() })
        thread.update({ hasMoreNewerMessages: true }, rows(-9, 10))
        await settle(200)
        await settle(3_000)
        expect(thread.onLoadMessageContext.mock.calls).toEqual([['m14', expect.objectContaining({ isCurrent: expect.any(Function) })]])
        expect(thread.topRow()).toBe('m14')
        expect(thread.queryByTestId('search-target-status')).toBeNull()
    })

    it('does not wait for a sync to land on a rendered entry', async () => {
        const thread = renderThread({ outlineOpen: true, outlineItems: [item('m3')], isSyncingTail: true })
        fireEvent.click(thread.getByRole('button', { name: /prompt m3/ }))
        await flush()
        expect(thread.topRow()).toBe('m3')
    })

    it('does not wait for the retry of a failed older load', async () => {
        const thread = renderThread({ outlineOpen: true, outlineItems: [item('m3')] })
        const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
        thread.onLoadMore.mockResolvedValue({ kind: 'failed', error: new Error('offline') })
        fireEvent.click(thread.getByRole('button', { name: /load earlier/i }))
        await flush()
        fireEvent.click(thread.getByRole('button', { name: /prompt m3/ }))
        await settle(200)
        expect(thread.topRow()).toBe('m3')

        // A retry now could evict the entry the reader just landed on.
        await settle(10_000)
        expect(thread.onLoadMore).toHaveBeenCalledTimes(1)
        consoleError.mockRestore()
    })

    it('lands on a rendered entry after a search jump replaced the messages', async () => {
        const onInitialTargetConsumed = vi.fn()
        const onSearchTargetDismissed = vi.fn()
        const thread = renderThread({
            outlineOpen: true,
            outlineItems: [item('m14')],
            onInitialTargetConsumed,
            onSearchTargetDismissed
        })
        const finish: Array<(loaded: boolean) => void> = []
        thread.onLoadMessageContext.mockImplementation(() => new Promise((resolve) => { finish.push(resolve) }))
        thread.update({ initialTargetMessageId: 'm-500' })
        await flush()
        // The store has the search context before the thread renders it.
        await act(async () => { finish[0]!(true) })
        thread.update({ messagesVersion: 2 })
        await settle(200)
        expect(thread.getByTestId('search-target-status')).toBeInTheDocument()

        fireEvent.click(thread.getByRole('button', { name: /prompt m14/ }))
        expect(onInitialTargetConsumed).toHaveBeenCalledTimes(1)
        expect(onSearchTargetDismissed).not.toHaveBeenCalled()
        await settle(200)

        thread.update({}, rows(-520, -480))
        await settle(200)
        expect(thread.onLoadMessageContext).toHaveBeenLastCalledWith('m14', expect.objectContaining({ isCurrent: expect.any(Function) }))
        thread.update({}, rows(8, 28))
        await act(async () => { finish[1]!(true) })
        await settle(10_000)
        expect(thread.topRow()).toBe('m14')
    })

    it('keeps only the last of two quick clicks', async () => {
        const thread = renderThread({ outlineOpen: true, outlineItems: [item('m-500'), item('m3')] })
        let contextLoaded!: (loaded: boolean) => void
        thread.onLoadMessageContext.mockImplementation(() => new Promise((resolve) => { contextLoaded = resolve }))

        fireEvent.click(thread.getByRole('button', { name: /prompt m-500/ }))
        await flush()
        fireEvent.click(thread.getByRole('button', { name: /prompt m3/ }))
        await act(async () => { contextLoaded(false) })
        await settle(3_000)

        expect(thread.topRow()).toBe('m3')
        expect(thread.onLoadMessageContext).toHaveBeenCalledTimes(1)
    })

    it('waits for the initial sync, then jumps', async () => {
        const thread = renderThread({ outlineOpen: true, outlineItems: [item('m-500')], isSyncingTail: true })
        fireEvent.click(thread.getByRole('button', { name: /prompt m-500/ }))
        await settle(1_000)
        expect(thread.onLoadMessageContext).not.toHaveBeenCalled()

        thread.onLoadMessageContext.mockImplementation(async () => {
            runtime.rows = rows(-520, -480)
            runtime.extras = { messagesVersion: 2, historyVersion: 1 }
            return true
        })
        thread.update({ isSyncingTail: false })
        await settle(200)
        thread.update({ hasMoreNewerMessages: true })
        await settle(2_000)
        expect(thread.onLoadMessageContext).toHaveBeenCalledTimes(1)
        expect(thread.topRow()).toBe('m-500')
    })

    it('is not pulled back by a search jump that lands while the click waits', async () => {
        const onInitialTargetConsumed = vi.fn()
        const onSearchTargetDismissed = vi.fn()
        const thread = renderThread({
            outlineOpen: true,
            outlineItems: [item('m-5')],
            onInitialTargetConsumed,
            onSearchTargetDismissed
        })
        const finish: Array<(loaded: boolean) => void> = []
        thread.onLoadMessageContext.mockImplementation(() => new Promise((resolve) => { finish.push(resolve) }))
        thread.update({ initialTargetMessageId: 'm2' })
        await flush()
        // The store has the search context before the thread renders it.
        thread.update({ messagesVersion: 2 })
        await act(async () => { finish[0]!(true) })

        fireEvent.click(thread.getByRole('button', { name: /prompt m-5/ }))
        expect(onInitialTargetConsumed).toHaveBeenCalledTimes(1)
        expect(onSearchTargetDismissed).not.toHaveBeenCalled()

        thread.update({}, rows(-3, 20))
        await settle(200)
        expect(thread.onLoadMessageContext).toHaveBeenLastCalledWith('m-5', expect.objectContaining({ isCurrent: expect.any(Function) }))

        // The entry's context still holds the search hit further down.
        thread.update({}, rows(-25, 15))
        await act(async () => { finish[1]!(true) })
        await settle(10_000)
        expect(thread.topRow()).toBe('m-5')
    })

    it('gives up after the bounded retries and hands the viewport back', async () => {
        const thread = renderThread({ outlineOpen: true, outlineItems: [item('gone')] })
        thread.onLoadMessageContext.mockResolvedValue(false)
        fireEvent.click(thread.getByRole('button', { name: /prompt gone/ }))
        await settle(2_000)

        expect(thread.onLoadMessageContext).toHaveBeenCalledTimes(4)
        expect(thread.queryByTestId('search-target-status')).toBeNull()
        // It was following the tail before the click, so it follows again.
        expect(thread.onViewModeChange).toHaveBeenLastCalledWith('tail')
        thread.update({}, rows(1, 21))
        expect(thread.topRow()).toBe('m17')
        thread.onViewModeChange.mockClear()
        thread.scrollTo(700)
        thread.scrollTo(1_600)
        expect(thread.onViewModeChange).toHaveBeenLastCalledWith('tail')
    })

    it('follows new replies after landing on an entry at the bottom', async () => {
        const thread = renderThread({ outlineOpen: true, outlineItems: [item('m19')] })
        thread.scrollTo(700)
        fireEvent.click(thread.getByRole('button', { name: /prompt m19/ }))
        await settle(50)
        // Too little follows the entry to put it at the top, so this is the bottom.
        expect(thread.topRow()).toBe('m16')
        fireEvent.scroll(thread.viewport)
        await settle(2_000)

        expect(thread.onViewModeChange).toHaveBeenLastCalledWith('tail')
        thread.update({}, rows(1, 21))
        expect(thread.topRow()).toBe('m17')
    })

    it('keeps following new replies when a message update lands during an outline landing', async () => {
        const thread = renderThread({
            outlineOpen: true,
            outlineItems: [item('m19')],
            initialTargetMessageId: 'm3'
        })
        await settle(2_000)
        expect(thread.queryByTestId('search-target-status')).toBeNull()

        fireEvent.click(thread.getByRole('button', { name: /prompt m19/ }))
        await settle(50)
        expect(thread.topRow()).toBe('m16')
        thread.onViewModeChange.mockClear()

        // A message update arrives while the outline landing still holds the viewport.
        thread.update({}, rows(1, 20))
        await settle(2_000)

        expect(thread.onViewModeChange).toHaveBeenLastCalledWith('tail')
        thread.update({}, rows(1, 21))
        expect(thread.topRow()).toBe('m17')
    })

    it('keeps following new replies when a message update lands after an outline landing hold', async () => {
        const thread = renderThread({
            outlineOpen: true,
            outlineItems: [item('m19')],
            initialTargetMessageId: 'm3'
        })
        await settle(2_000)
        fireEvent.click(thread.getByRole('button', { name: /prompt m19/ }))
        await settle(2_000)

        expect(thread.topRow()).toBe('m16')
        thread.update({}, rows(1, 21))
        expect(thread.topRow()).toBe('m17')
    })

    it('keeps following new replies when an update lands during an outline landing after a failed search', async () => {
        const onLoadMessageContext = vi.fn<NonNullable<ThreadProps['onLoadMessageContext']>>().mockResolvedValue(false)
        const onSearchTargetDismissed = vi.fn()
        const thread = renderThread({
            outlineOpen: true,
            outlineItems: [item('m19')],
            initialTargetMessageId: 'm-500',
            onLoadMessageContext,
            onSearchTargetDismissed
        })
        for (let attempt = 0; attempt < 4 && onLoadMessageContext.mock.calls.length < 4; attempt += 1) {
            await settle(100)
            await flush()
        }
        expect(onLoadMessageContext).toHaveBeenCalledTimes(4)
        expect(onSearchTargetDismissed).toHaveBeenCalledTimes(1)

        fireEvent.click(thread.getByRole('button', { name: /prompt m19/ }))
        await settle(50)
        expect(thread.topRow()).toBe('m16')
        thread.onViewModeChange.mockClear()

        thread.update({}, rows(1, 20))
        await settle(2_000)

        expect(thread.onViewModeChange).toHaveBeenLastCalledWith('tail')
        thread.update({}, rows(1, 21))
        expect(thread.topRow()).toBe('m17')
    })

    it('keeps the viewport on a finished search hit when messages change', async () => {
        const thread = renderThread({
            outlineOpen: true,
            initialTargetMessageId: 'm10'
        })
        await settle(2_000)
        expect(thread.topRow()).toBe('m8')
        thread.onViewModeChange.mockClear()

        thread.update({}, rows(1, 21))
        expect(thread.topRow()).toBe('m8')
        expect(thread.onViewModeChange).not.toHaveBeenCalledWith('tail')
    })

    it('keeps the entry in place when a forward page asked for earlier arrives', async () => {
        const thread = renderThread({ outlineOpen: true, outlineItems: [item('m12')] })
        let releaseForward!: (applied: boolean) => void
        thread.onLoadNewer.mockImplementationOnce(() => new Promise<boolean>((resolve) => { releaseForward = resolve }))
        thread.scrollTo(700)
        thread.update({ hasMoreNewerMessages: true })
        thread.scrollTo(1_500)
        expect(thread.onLoadNewer).toHaveBeenCalledTimes(1)
        // The running forward page keeps the store busy.
        thread.update({ isLoadingMoreMessages: true })

        const scrolls: ScrollIntoViewOptions[] = []
        const scrollIntoView = HTMLElement.prototype.scrollIntoView
        HTMLElement.prototype.scrollIntoView = function capture(this: HTMLElement, options?: ScrollIntoViewOptions) {
            if (options) scrolls.push(options)
            return scrollIntoView.call(this, options)
        }
        try {
            fireEvent.click(thread.getByRole('button', { name: /prompt m12/ }))
            await settle(2_000)
            expect(thread.topRow()).toBe('m12')
            expect(thread.queryByTestId('search-target-status')).toBeNull()
            expect(scrolls.at(-1)?.behavior).toBe('auto')

            // The page appends newer rows and trims ten older ones.
            thread.update({}, rows(11, 40))
            await act(async () => { releaseForward(true) })
            expect(thread.topRow()).toBe('m12')
        } finally {
            HTMLElement.prototype.scrollIntoView = scrollIntoView
        }
    })

    it('keeps smooth scrolling for a rendered entry without a forward page', async () => {
        const thread = renderThread({ outlineOpen: true, outlineItems: [item('m3')] })
        const scrolls: ScrollIntoViewOptions[] = []
        const scrollIntoView = HTMLElement.prototype.scrollIntoView
        HTMLElement.prototype.scrollIntoView = function capture(this: HTMLElement, options?: ScrollIntoViewOptions) {
            if (options) scrolls.push(options)
            return scrollIntoView.call(this, options)
        }
        try {
            fireEvent.click(thread.getByRole('button', { name: /prompt m3/ }))
            await settle(2_000)
            expect(thread.topRow()).toBe('m3')
            expect(scrolls.at(-1)?.behavior).toBe('smooth')
        } finally {
            HTMLElement.prototype.scrollIntoView = scrollIntoView
        }
    })

    it('gives way to a search jump', async () => {
        const thread = renderThread({ outlineOpen: true, outlineItems: [item('m-500')] })
        const finish: Array<(loaded: boolean) => void> = []
        thread.onLoadMessageContext.mockImplementation(() => new Promise((resolve) => { finish.push(resolve) }))
        fireEvent.click(thread.getByRole('button', { name: /prompt m-500/ }))
        await flush()
        // The outline context request is in flight while the store is busy.
        thread.update({ isLoadingMoreMessages: true, initialTargetMessageId: 'm10' })
        await flush()
        // Superseding the outline jump frees the store slot it owned.
        expect(thread.onCancelLoadMore).toHaveBeenCalledTimes(1)

        // The search starts its own request once the store slot is free,
        // before the stale outline response settles.
        thread.update({ isLoadingMoreMessages: false })
        await flush()
        expect(thread.onLoadMessageContext.mock.calls.map(([id]) => id)).toEqual(['m-500', 'm10'])

        // The stale outline response arrives late and must not win.
        thread.update({}, [...rows(-520, -480), ...rows(1, 20)])
        await act(async () => { finish[0]!(true) })
        await settle(200)
        expect(thread.topRow()).not.toBe('m-500')

        await act(async () => { finish[1]!(true) })
        await settle(10_000)
        expect(thread.onLoadMessageContext.mock.calls).toEqual([
            ['m-500', expect.objectContaining({ isCurrent: expect.any(Function) })],
            ['m10', expect.objectContaining({ isCurrent: expect.any(Function) })]
        ])
        expect(thread.topRow()).toBe('m8')
    })

    it.each([
        ['idle', false],
        ['busy with a sync', true]
    ])('does not return to the tail when a search jump starts right after landing, %s', async (_, isSyncingTail) => {
        const thread = renderThread({ outlineOpen: true, outlineItems: [item('m19')] })
        fireEvent.click(thread.getByRole('button', { name: /prompt m19/ }))
        await settle(500)
        thread.onLoadMessageContext.mockImplementation(() => new Promise(() => {}))
        thread.onViewModeChange.mockClear()
        thread.update({ initialTargetMessageId: 'm-500', isSyncingTail })
        await settle(3_000)
        expect(thread.onViewModeChange).not.toHaveBeenCalledWith('tail')
    })

    it('gives way to the button that returns to the latest message', async () => {
        const onJumpToTail = vi.fn()
        const thread = renderThread({ outlineOpen: true, outlineItems: [item('m-500')], onJumpToTail })
        thread.scrollTo(700)
        let contextLoaded!: (loaded: boolean) => void
        thread.onLoadMessageContext.mockImplementation(() => new Promise((resolve) => { contextLoaded = resolve }))
        fireEvent.click(thread.getByRole('button', { name: /prompt m-500/ }))
        await flush()

        fireEvent.click(thread.getByRole('button', { name: /scroll to bottom/i }))
        expect(onJumpToTail).toHaveBeenCalledTimes(1)
        expect(thread.queryByTestId('search-target-status')).toBeNull()
        thread.onViewModeChange.mockClear()
        await act(async () => { contextLoaded(false) })
        await settle(3_000)
        expect(thread.onLoadMessageContext).toHaveBeenCalledTimes(1)
        expect(thread.onViewModeChange).not.toHaveBeenCalledWith('history')
    })

    it('stops when the thread unmounts', async () => {
        const thread = renderThread({ outlineOpen: true, outlineItems: [item('m-500')], isSyncingTail: true })
        fireEvent.click(thread.getByRole('button', { name: /prompt m-500/ }))
        await flush()
        thread.unmount()
        thread.onViewModeChange.mockClear()
        await settle(20_000)
        expect(thread.onViewModeChange).not.toHaveBeenCalled()
    })

    it('marks an outline context load stale when another entry is clicked', async () => {
        const thread = renderThread({ outlineOpen: true, outlineItems: [item('m-500'), item('m14')] })
        let contextLoaded!: (loaded: boolean) => void
        thread.onLoadMessageContext.mockImplementation(() => new Promise((resolve) => { contextLoaded = resolve }))

        fireEvent.click(thread.getByRole('button', { name: /prompt m-500/ }))
        await flush()
        const options = thread.onLoadMessageContext.mock.calls[0]![1]
        expect(options?.isCurrent?.()).toBe(true)

        fireEvent.click(thread.getByRole('button', { name: /prompt m14/ }))
        expect(options?.isCurrent?.()).toBe(false)
        await settle(200)
        await act(async () => { contextLoaded(true) })
        await settle(200)
        expect(thread.topRow()).toBe('m14')
    })

    it('marks an outline context load stale when the latest-message button is used', async () => {
        const onJumpToTail = vi.fn()
        const thread = renderThread({ outlineOpen: true, outlineItems: [item('m-500')], onJumpToTail })
        thread.scrollTo(700)
        let contextLoaded!: (loaded: boolean) => void
        thread.onLoadMessageContext.mockImplementation(() => new Promise((resolve) => { contextLoaded = resolve }))

        fireEvent.click(thread.getByRole('button', { name: /prompt m-500/ }))
        await flush()
        const options = thread.onLoadMessageContext.mock.calls[0]![1]
        expect(options?.isCurrent?.()).toBe(true)

        fireEvent.click(thread.getByRole('button', { name: /scroll to bottom/i }))
        await flush()
        expect(options?.isCurrent?.()).toBe(false)
        await act(async () => { contextLoaded(false) })
        await settle(3_000)
        expect(thread.onLoadMessageContext).toHaveBeenCalledTimes(1)
    })

    it('marks a search context load stale when an outline click ends the search', async () => {
        const onInitialTargetConsumed = vi.fn()
        const onSearchTargetDismissed = vi.fn()
        const thread = renderThread({
            outlineOpen: true,
            outlineItems: [item('m14')],
            onInitialTargetConsumed,
            onSearchTargetDismissed
        })
        let contextLoaded!: (loaded: boolean) => void
        thread.onLoadMessageContext.mockImplementation(() => new Promise((resolve) => { contextLoaded = resolve }))
        thread.update({ initialTargetMessageId: 'm-500' })

        await flush()
        expect(thread.onLoadMessageContext).toHaveBeenCalledTimes(1)
        const options = thread.onLoadMessageContext.mock.calls[0]![1]
        expect(options?.isCurrent?.()).toBe(true)

        fireEvent.click(thread.getByRole('button', { name: /prompt m14/ }))
        expect(options?.isCurrent?.()).toBe(false)
        await settle(200)
        await act(async () => { contextLoaded(false) })
        await settle(3_000)
        expect(thread.onLoadMessageContext).toHaveBeenCalledTimes(1)
        expect(thread.topRow()).toBe('m14')
    })

    it.each<[string, (viewport: HTMLElement) => void]>([
        ['Page Down', (viewport) => fireEvent.keyDown(viewport, { key: 'PageDown' })],
        ['End', (viewport) => fireEvent.keyDown(viewport, { key: 'End' })],
        ['Shift and Space', (viewport) => fireEvent.keyDown(viewport, { key: ' ', shiftKey: true })]
    ])('keeps the reader position after an outline jump when %s cancels the realignment', async (_, gesture) => {
        const thread = renderThread({ outlineOpen: true, outlineItems: [item('m3')] })
        fireEvent.click(thread.getByRole('button', { name: /prompt m3/ }))
        await settle(50)
        expect(thread.topRow()).toBe('m3')

        thread.scrollTo(700)
        gesture(thread.viewport)
        await settle(2_000)
        expect(thread.topRow()).toBe('m8')
    })

    it('keeps the outline realignment when Space activates a focused button', async () => {
        const thread = renderThread({ outlineOpen: true, outlineItems: [item('m3')] })
        fireEvent.click(thread.getByRole('button', { name: /prompt m3/ }))
        await settle(50)
        expect(thread.topRow()).toBe('m3')

        thread.scrollTo(700)
        const button = thread.viewport.appendChild(document.createElement('button'))
        fireEvent.keyDown(button, { key: ' ' })
        await settle(2_000)
        expect(thread.topRow()).toBe('m3')
    })
})

describe('jumping to a search hit while a forward page is in flight', () => {
    const flush = () => act(async () => {
        await Promise.resolve()
        await Promise.resolve()
        await Promise.resolve()
    })
    const settle = async (ms: number) => {
        await act(async () => { await vi.advanceTimersByTimeAsync(ms) })
    }

    it('does not let the in-flight page drag the viewport off the landing target', async () => {
        const thread = renderThread()
        let releaseForward!: (applied: boolean) => void
        thread.onLoadNewer.mockImplementationOnce(() => new Promise<boolean>((resolve) => { releaseForward = resolve }))
        let contextLoaded!: (loaded: boolean) => void
        thread.onLoadMessageContext.mockImplementation(() => new Promise((resolve) => { contextLoaded = resolve }))

        // A forward page is requested and stays in flight.
        thread.scrollTo(700)
        thread.update({ hasMoreNewerMessages: true })
        thread.scrollTo(1_500)
        expect(thread.onLoadNewer).toHaveBeenCalledTimes(1)

        // A search-target jump starts while the page is in flight.
        thread.update({ initialTargetMessageId: 'm2' })
        await flush()
        expect(thread.onLoadMessageContext).toHaveBeenCalledWith('m2', expect.objectContaining({ isCurrent: expect.any(Function) }))

        // The search context replaces the window; the reader's previous row
        // survives inside it, ten rows further down.
        thread.update({}, [...rows(-9, 0), ...rows(1, 20)])
        // The jump owns the viewport: the stale forward anchor must not drag
        // the reader back to m16 while the context load is still settling.
        expect(thread.topRow()).toBe('m6')

        // The page settles after the jump and must restore nothing.
        await act(async () => { releaseForward(true) })
        await act(async () => { contextLoaded(true) })
        await settle(2_000)

        // The target landed, centered two rows below the top.
        expect(thread.topRow()).toBe('m0')
        expect(thread.onLoadNewer).toHaveBeenCalledTimes(1)
    })
})
