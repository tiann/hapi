import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useState, type ComponentProps } from 'react'
import { I18nProvider } from '@/lib/i18n-context'
import {
    ConversationOutlinePanel,
    anchorMessageIdFromAnchor,
    captureScrollAnchor,
    getHistoryCoverageRetryDelay,
    getPullToLoadState,
    getScrollIntent,
    getScrollToBottomButtonVisibility,
    isNestedScrollEvent,
    locateOutlineTargetMessage,
    prependMissingUserSnapshot,
    restoreScrollAnchor,
    shouldLoadOlderForViewport,
    shouldCancelInitialScrollSettling,
    shouldRenderScrollToBottomButton,
    shouldShowScrollToBottomButton,
    ThreadMessagesById,
} from '@/components/AssistantChat/HappyThread'
import { AssistantRuntimeProvider, useExternalStoreRuntime } from '@assistant-ui/react'
import type { ThreadMessageLike } from '@assistant-ui/react'
import type { ConversationOutlineItem } from '@/chat/outline'

const outlineItems: ConversationOutlineItem[] = [
    {
        id: 'outline:user-text:m1',
        targetMessageId: 'user-text:m1',
        kind: 'user',
        label: 'Implement the panel',
        createdAt: 1000
    },
    {
        id: 'outline:user-text:m2',
        targetMessageId: 'user-text:m2',
        kind: 'user',
        label: 'Second user prompt',
        createdAt: 2000
    }
]

describe('nested scroll event ownership', () => {
    it('recognizes events from a nested scroll viewport and its descendants', () => {
        const nested = document.createElement('div')
        nested.dataset.hapiNestedScroll = 'true'
        const child = document.createElement('span')
        child.textContent = 'reasoning'
        nested.append(child)
        document.body.append(nested)

        const nestedEvent = new Event('wheel')
        Object.defineProperty(nestedEvent, 'target', { value: nested })
        const childEvent = new Event('keydown')
        Object.defineProperty(childEvent, 'target', { value: child })

        expect(isNestedScrollEvent(new WheelEvent('wheel'))).toBe(false)
        expect(isNestedScrollEvent(nestedEvent)).toBe(true)
        expect(isNestedScrollEvent(childEvent)).toBe(true)

        nested.remove()
    })
})

describe('ThreadMessagesById', () => {
    it('does not crash when rewind shortens the transcript and then clears it', async () => {
        type TestMessage = { id: string; role: 'user' | 'assistant'; text: string }
        let setMessages!: (messages: TestMessage[]) => void
        function Harness() {
            const [messages, updateMessages] = useState<TestMessage[]>([
                { id: 'user-1', role: 'user', text: 'first' },
                { id: 'assistant-1', role: 'assistant', text: 'answer' },
                { id: 'user-2', role: 'user', text: 'second' },
                { id: 'assistant-2', role: 'assistant', text: 'second answer' }
            ])
            setMessages = updateMessages
            const runtime = useExternalStoreRuntime({
                messages,
                convertMessage: (message): ThreadMessageLike => ({
                    id: message.id,
                    role: message.role,
                    content: [{ type: 'text', text: message.text }]
                }),
                onNew: async () => {}
            })
            return (
                <AssistantRuntimeProvider runtime={runtime}>
                    <ThreadMessagesById components={{
                        UserMessage: () => <div data-testid="user-message" />,
                        AssistantMessage: () => <div data-testid="assistant-message" />,
                        SystemMessage: () => <div data-testid="system-message" />
                    }} />
                </AssistantRuntimeProvider>
            )
        }

        render(<Harness />)
        expect(screen.getAllByTestId('user-message')).toHaveLength(2)
        expect(screen.getAllByTestId('assistant-message')).toHaveLength(2)

        await act(async () => {
            setMessages([
                { id: 'user-1', role: 'user', text: 'first' },
                { id: 'assistant-1', role: 'assistant', text: 'answer' }
            ])
        })

        await waitFor(() => {
            expect(screen.getAllByTestId('user-message')).toHaveLength(1)
            expect(screen.getAllByTestId('assistant-message')).toHaveLength(1)
        })

        await act(async () => {
            setMessages([])
        })

        await waitFor(() => {
            expect(screen.queryByTestId('user-message')).not.toBeInTheDocument()
            expect(screen.queryByTestId('assistant-message')).not.toBeInTheDocument()
        })
    })
})

function rect(values: Pick<DOMRect, 'top' | 'bottom'> & Partial<DOMRect>): DOMRect {
    return {
        left: 0,
        right: 300,
        width: 300,
        height: values.bottom - values.top,
        x: 0,
        y: values.top,
        toJSON: () => ({}),
        ...values
    } as DOMRect
}

function renderPanel(props: Partial<ComponentProps<typeof ConversationOutlinePanel>> = {}) {
    return render(
        <I18nProvider>
            <ConversationOutlinePanel
                items={outlineItems}
                hasMoreMessages={false}
                isLoadingMoreMessages={false}
                onLoadMore={vi.fn()}
                onSelect={vi.fn()}
                onClose={vi.fn()}
                {...props}
            />
        </I18nProvider>
    )
}

describe('ConversationOutlinePanel', () => {
    it('renders outline items and selects an item', () => {
        const onSelect = vi.fn()
        renderPanel({ onSelect })

        fireEvent.click(screen.getByText('Implement the panel'))

        expect(onSelect).toHaveBeenCalledWith(outlineItems[0])
    })

    it('shows each message time instead of a redundant user label', () => {
        const { container } = renderPanel()

        const timestamps = container.querySelectorAll('time')
        expect(timestamps).toHaveLength(outlineItems.length)
        expect(timestamps[0]).toHaveAttribute('dateTime', new Date(outlineItems[0].createdAt).toISOString())
        expect(timestamps[0]).toHaveAttribute('title')
        expect(screen.queryByText('User')).not.toBeInTheDocument()
    })

    it('shows load earlier when older messages exist', () => {
        const onLoadMore = vi.fn()
        renderPanel({ hasMoreMessages: true, onLoadMore })

        fireEvent.click(screen.getByRole('button', { name: /Load earlier/ }))

        expect(onLoadMore).toHaveBeenCalledTimes(1)
    })

    it('uses a concise placeholder for outline search', () => {
        renderPanel()

        expect(screen.getByPlaceholderText('Search outline')).toBeInTheDocument()
    })

    it('filters loaded outline items without hiding load earlier', () => {
        const onLoadMore = vi.fn()
        renderPanel({ hasMoreMessages: true, onLoadMore })

        fireEvent.change(screen.getByRole('searchbox', { name: 'Search outline items' }), {
            target: { value: 'SECOND' }
        })

        expect(screen.queryByText('Implement the panel')).not.toBeInTheDocument()
        expect(screen.getByText('Second user prompt')).toBeInTheDocument()
        expect(screen.getByText('1 of 2 items')).toBeInTheDocument()
        fireEvent.click(screen.getByRole('button', { name: /Load earlier/ }))
        expect(onLoadMore).toHaveBeenCalledTimes(1)
    })

    it('supports wildcard patterns in outline search', () => {
        renderPanel()

        const searchbox = screen.getByRole('searchbox', { name: 'Search outline items' })
        fireEvent.change(searchbox, { target: { value: 'Implement*' } })

        expect(screen.getByText('Implement the panel')).toBeInTheDocument()
        expect(screen.queryByText('Second user prompt')).not.toBeInTheDocument()

        fireEvent.change(searchbox, { target: { value: 'Second user p?????' } })

        expect(screen.queryByText('Implement the panel')).not.toBeInTheDocument()
        expect(screen.getByText('Second user prompt')).toBeInTheDocument()
    })

    it('lets the shared matcher normalize outline queries consistently', () => {
        const toLocaleLowerCase = vi.spyOn(String.prototype, 'toLocaleLowerCase').mockImplementation(function (this: string) {
            return this.toString() === 'I' ? 'ı' : this.toLowerCase()
        })
        try {
            renderPanel({
                items: [
                    ...outlineItems,
                    {
                        id: 'outline:user-text:m3',
                        targetMessageId: 'user-text:m3',
                        kind: 'user',
                        label: 'Istanbul deployment',
                        createdAt: 3000
                    }
                ]
            })
            fireEvent.change(screen.getByRole('searchbox', { name: 'Search outline items' }), {
                target: { value: 'I' }
            })

            expect(screen.getByText('Istanbul deployment')).toBeInTheDocument()
        } finally {
            toLocaleLowerCase.mockRestore()
        }
    })

    it('shows a search-specific empty state', () => {
        renderPanel()

        fireEvent.change(screen.getByRole('searchbox', { name: 'Search outline items' }), {
            target: { value: 'missing' }
        })

        expect(screen.getByText('No matching outline items')).toBeInTheDocument()
        expect(screen.queryByText('No outline items in loaded messages')).not.toBeInTheDocument()
    })

    it('keeps an in-panel close action available', () => {
        const onClose = vi.fn()
        renderPanel({ onClose })

        const closeButton = screen.getByRole('button', { name: 'Close' })
        expect(closeButton).toHaveClass('border', 'rounded-md', 'h-9', 'w-9')
        fireEvent.click(closeButton)

        expect(onClose).toHaveBeenCalledTimes(1)
    })

    it('renders an empty state', () => {
        renderPanel({ items: [] })

        expect(screen.getByText('No outline items in loaded messages')).toBeInTheDocument()
    })
})

describe('scroll anchor helpers', () => {
    const anchorViewports: HTMLElement[] = []
    let anchorFixtureId = 0
    afterEach(() => {
        for (const viewport of anchorViewports.splice(0)) viewport.remove()
    })

    function anchorRows(bounds: Array<[number, number]>, viewportBounds: [number, number] = [100, 500]) {
        const viewport = document.createElement('div')
        const messages = document.createElement('div')
        messages.className = 'happy-thread-messages'
        const prefix = `anchor-fixture-${anchorFixtureId++}`
        const rows = bounds.map(([top, bottom], index) => {
            const row = document.createElement('div')
            row.id = `${prefix}-${index}`
            vi.spyOn(row, 'getBoundingClientRect').mockReturnValue(rect({ top, bottom }))
            messages.append(row)
            return row
        })
        viewport.append(messages)
        document.body.append(viewport)
        anchorViewports.push(viewport)
        vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(rect({ top: viewportBounds[0], bottom: viewportBounds[1] }))
        return { viewport, rows, query: vi.spyOn(viewport, 'querySelectorAll') }
    }

    it('captures the same preferred row with constant layout reads in a long thread', () => {
        const { viewport, rows, query } = anchorRows([
            ...Array.from({ length: 399 }, (_, index): [number, number] => [index * 22 - 9000, index * 22 - 8980]),
            [80, 180]
        ])
        const preferred = rows[399]!
        for (let frame = 0; frame < 3; frame++) {
            expect(captureScrollAnchor(viewport, preferred.id)).toEqual({ id: preferred.id, topOffset: -20 })
        }
        expect(query).not.toHaveBeenCalled()
        expect(viewport.getBoundingClientRect).toHaveBeenCalledTimes(3)
        expect(preferred.getBoundingClientRect).toHaveBeenCalledTimes(3)
        for (const earlier of rows.slice(0, -1)) expect(earlier.getBoundingClientRect).not.toHaveBeenCalled()
    })

    it.each([
        { bounds: [[80, 110], [120, 180]] as Array<[number, number]>, preferred: 1, expected: 0, offset: -20 },
        { bounds: [[60, 90], [100, 180]] as Array<[number, number]>, preferred: 0, expected: 1, offset: 0 }
    ])('falls back to the first visible row after crossing a message boundary ($preferred)', ({ bounds, preferred, expected, offset }) => {
        const { viewport, rows, query } = anchorRows(bounds)
        expect(captureScrollAnchor(viewport, rows[preferred]!.id)).toEqual({ id: rows[expected]!.id, topOffset: offset })
        expect(query).toHaveBeenCalledTimes(1)
    })

    it('uses the original scan when the viewport top is in a gap between rows', () => {
        const { viewport, rows, query } = anchorRows([[60, 90], [120, 180]])
        expect(captureScrollAnchor(viewport, rows[1]!.id)).toEqual({ id: rows[1]!.id, topOffset: 20 })
        expect(query).toHaveBeenCalledTimes(1)
        expect(rows[0]!.getBoundingClientRect).toHaveBeenCalledTimes(1)
    })

    it.each(['missing', 'detached', 'outside', 'nested'] as const)('ignores a preferred ID that is %s', (kind) => {
        const { viewport, rows, query } = anchorRows([[80, 180]])
        let preferredId = 'missing-anchor-fixture'
        if (kind === 'detached') {
            const detached = document.createElement('div')
            detached.id = 'detached-anchor-fixture'
            document.body.append(detached)
            detached.remove()
            preferredId = detached.id
        } else if (kind === 'outside') {
            preferredId = anchorRows([[90, 190]]).rows[0]!.id
        } else if (kind === 'nested') {
            const nested = document.createElement('span')
            nested.id = 'nested-anchor-fixture'
            rows[0]!.append(nested)
            vi.spyOn(nested, 'getBoundingClientRect').mockReturnValue(rect({ top: 90, bottom: 190 }))
            preferredId = nested.id
        }
        expect(captureScrollAnchor(viewport, preferredId)).toEqual({ id: rows[0]!.id, topOffset: -20 })
        expect(query).toHaveBeenCalledTimes(1)
    })

    it.each([80, 100])('preserves the original intersection rule for a zero-height viewport and row top %s', (top) => {
        const { viewport, rows } = anchorRows([[top, 180]], [100, 100])
        const original = captureScrollAnchor(viewport)
        expect(captureScrollAnchor(viewport, rows[0]!.id)).toEqual(original)
        expect(original).toEqual(top === 100 ? null : { id: rows[0]!.id, topOffset: -20 })
    })

    it('captures the first visible message relative to the viewport', () => {
        const viewport = document.createElement('div')
        const first = document.createElement('div')
        const second = document.createElement('div')
        first.id = 'first-message'
        second.id = 'second-message'
        viewport.className = 'viewport'
        const messages = document.createElement('div')
        messages.className = 'happy-thread-messages'
        messages.append(first, second)
        viewport.append(messages)
        document.body.append(viewport)

        vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(rect({ top: 100, bottom: 500 }))
        vi.spyOn(first, 'getBoundingClientRect').mockReturnValue(rect({ top: 60, bottom: 90 }))
        vi.spyOn(second, 'getBoundingClientRect').mockReturnValue(rect({ top: 120, bottom: 180 }))

        expect(captureScrollAnchor(viewport)).toEqual({
            id: 'second-message',
            topOffset: 20
        })

        viewport.remove()
    })

    it('requires a gesture for small upward steps and ignores downward jitter', () => {
        const metrics = { previousScrollTop: 600, scrollHeight: 1232, clientHeight: 530 }
        for (const delta of [0.5, 1]) {
            const up = { ...metrics, scrollTop: 600 - delta }
            expect(getScrollIntent(up).isScrollingUp).toBe(false)
            expect(getScrollIntent({ ...up, hasExplicitUpwardIntent: true }).isScrollingUp).toBe(true)
            expect(getScrollIntent({ ...metrics, scrollTop: 600 + delta }).isScrollingDown).toBe(false)
        }
    })

    it('treats upward motion near the bottom as manual scroll intent', () => {
        expect(getScrollIntent({
            scrollTop: 690,
            previousScrollTop: 702,
            scrollHeight: 1232,
            clientHeight: 530
        })).toMatchObject({
            distanceFromBottom: 12,
            isNearBottom: false,
            isScrollingUp: true
        })
    })

    it('does not resume tail-following merely because downward reading is close to the bottom', () => {
        expect(getScrollIntent({
            scrollTop: 610,
            previousScrollTop: 590,
            scrollHeight: 1232,
            clientHeight: 530
        })).toMatchObject({
            distanceFromBottom: 92,
            isNearBottom: false,
            isScrollingUp: false
        })
    })

    it('does not classify downward movement as upward manual scroll intent', () => {
        expect(getScrollIntent({
            scrollTop: 702,
            previousScrollTop: 690,
            scrollHeight: 1232,
            clientHeight: 530
        })).toMatchObject({
            distanceFromBottom: 0,
            isNearBottom: true,
            isScrollingUp: false
        })
    })

    it('shows the jump button in either direction away from the bottom', () => {
        const downward = getScrollIntent({
            scrollTop: 610,
            previousScrollTop: 590,
            scrollHeight: 1232,
            clientHeight: 530
        })
        const upward = getScrollIntent({
            scrollTop: 590,
            previousScrollTop: 610,
            scrollHeight: 1232,
            clientHeight: 530
        })
        const atBottom = getScrollIntent({
            scrollTop: 702,
            previousScrollTop: 690,
            scrollHeight: 1232,
            clientHeight: 530
        })

        expect(downward.isScrollingDown).toBe(true)
        expect(shouldShowScrollToBottomButton(downward)).toBe(true)
        expect(shouldShowScrollToBottomButton(upward)).toBe(true)
        expect(shouldShowScrollToBottomButton(atBottom)).toBe(false)
    })

    it('keeps the jump button hidden while the new-message indicator has content', () => {
        expect(shouldRenderScrollToBottomButton(true, 0)).toBe(true)
        expect(shouldRenderScrollToBottomButton(true, 1)).toBe(false)
        expect(shouldRenderScrollToBottomButton(false, 0)).toBe(false)
    })

    it('keeps the jump button visible when scrolling stops or reverses', () => {
        const downward = getScrollIntent({
            scrollTop: 610,
            previousScrollTop: 590,
            scrollHeight: 1232,
            clientHeight: 530
        })
        const stationary = getScrollIntent({
            scrollTop: 610,
            previousScrollTop: 610,
            scrollHeight: 1232,
            clientHeight: 530
        })
        const upward = getScrollIntent({
            scrollTop: 590,
            previousScrollTop: 610,
            scrollHeight: 1232,
            clientHeight: 530
        })

        expect(getScrollToBottomButtonVisibility(false, downward)).toBe(true)
        expect(getScrollToBottomButtonVisibility(true, stationary)).toBe(true)
        expect(getScrollToBottomButtonVisibility(true, upward)).toBe(true)
    })

    it('cancels initial scroll settling when the user scrolls up away from the bottom', () => {
        const intent = getScrollIntent({
            scrollTop: 520,
            previousScrollTop: 700,
            scrollHeight: 1232,
            clientHeight: 530
        })

        expect(intent).toMatchObject({
            distanceFromBottom: 182,
            isScrollingUp: true
        })
        expect(shouldCancelInitialScrollSettling(intent, true)).toBe(true)
    })

    it('keeps initial scroll settling for programmatic upward movement', () => {
        const intent = getScrollIntent({
            scrollTop: 0,
            previousScrollTop: 700,
            scrollHeight: 1232,
            clientHeight: 530
        })

        expect(shouldCancelInitialScrollSettling(intent, false)).toBe(false)
    })

    it('releases the tail on a deliberate pixel but ignores fractional layout jitter', () => {
        const bottom = { scrollHeight: 1232, clientHeight: 530, previousScrollTop: 702 }
        const step = getScrollIntent({ ...bottom, scrollTop: 701, hasExplicitUpwardIntent: true })
        expect(shouldCancelInitialScrollSettling(step, true)).toBe(true)
        const jitter = getScrollIntent({ ...bottom, scrollTop: 701.9999999, hasExplicitUpwardIntent: true })
        expect(shouldCancelInitialScrollSettling(jitter, true)).toBe(false)
        expect(getScrollIntent({ ...bottom, scrollTop: 701 }).isScrollingUp).toBe(false)
    })

    it('keeps initial scroll settling for negligible movement at the bottom', () => {
        const intent = getScrollIntent({
            scrollTop: 702,
            previousScrollTop: 702,
            scrollHeight: 1232,
            clientHeight: 530
        })

        expect(intent).toMatchObject({
            distanceFromBottom: 0,
            isScrollingUp: false
        })
        expect(shouldCancelInitialScrollSettling(intent, false)).toBe(false)
    })

    it('resolves a streamed card anchor to its raw message id, not the stream id', () => {
        // A Pi assistant card renders with its stream id in the DOM id, while
        // the store protects rows by canonical message id.
        const group = document.createElement('div')
        group.id = 'hapi-message-agent-text:stream-abc:0'
        group.setAttribute('data-hapi-source-message-ids', 'raw-msg-1 raw-msg-2')
        document.body.append(group)

        expect(anchorMessageIdFromAnchor({ id: group.id, topOffset: 0 })).toBe('raw-msg-1')

        group.remove()
    })

    it('falls back to the DOM id for kinds that embed a raw message id', () => {
        expect(anchorMessageIdFromAnchor({ id: 'hapi-message-user-text:raw-msg-9', topOffset: 0 }))
            .toBe('raw-msg-9')
    })

    it('restores the captured message to the same viewport offset', () => {
        const viewport = document.createElement('div')
        const message = document.createElement('div')
        message.id = 'anchored-message'
        viewport.append(message)
        document.body.append(viewport)
        viewport.scrollTop = 200

        vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(rect({ top: 100, bottom: 500 }))
        vi.spyOn(message, 'getBoundingClientRect').mockReturnValue(rect({ top: 180, bottom: 260 }))

        expect(restoreScrollAnchor(viewport, { id: 'anchored-message', topOffset: 30 })).toBe(true)
        expect(viewport.scrollTop).toBe(250)

        viewport.remove()
    })
})

describe('top-triggered history loading', () => {
    it('recognizes an underfilled viewport and a top sentinel inside the preload margin', () => {
        expect(shouldLoadOlderForViewport({
            scrollHeight: 300,
            clientHeight: 500,
            viewportTop: 100,
            sentinelTop: 100,
            sentinelBottom: 101
        })).toBe(true)
        expect(shouldLoadOlderForViewport({
            scrollHeight: 1_000,
            clientHeight: 500,
            viewportTop: 100,
            sentinelTop: -200,
            sentinelBottom: -199
        })).toBe(false)
    })

    it('defers an intersection signal until the initial scroll-settling deadline', () => {
        expect(getHistoryCoverageRetryDelay(2_800, 1_000)).toBe(1_816)
        expect(getHistoryCoverageRetryDelay(900, 1_000)).toBe(16)
    })

    it('shows pull feedback at 16px and arms release loading at 64px', () => {
        expect(getPullToLoadState(15)).toBe('idle')
        expect(getPullToLoadState(16)).toBe('pulling')
        expect(getPullToLoadState(63)).toBe('pulling')
        expect(getPullToLoadState(64)).toBe('ready')
    })
})

describe('outline target loading', () => {
    it('loads older messages through the scroll-preserving wrapper until the target appears', async () => {
        const loadOlderPreservingScroll = vi.fn<() => Promise<boolean>>()
        let loadCount = 0
        loadOlderPreservingScroll.mockImplementation(async () => {
            loadCount += 1
            return true
        })

        const findTarget = vi.fn((anchorId: string) => {
            if (anchorId !== 'hapi-message-user-text:target') {
                return null
            }
            return loadCount >= 2 ? document.createElement('div') : null
        })

        const target = await locateOutlineTargetMessage({
            targetMessageId: 'user-text:target',
            findTarget,
            hasMoreMessages: () => loadCount < 2,
            loadOlderPreservingScroll
        })

        expect(target).toBeInstanceOf(HTMLElement)
        expect(loadOlderPreservingScroll).toHaveBeenCalledTimes(2)
        expect(findTarget).toHaveBeenCalledWith('hapi-message-user-text:target')
    })

    it('stops when history is exhausted before the target is loaded', async () => {
        const loadOlderPreservingScroll = vi.fn(async () => false)

        const target = await locateOutlineTargetMessage({
            targetMessageId: 'user-text:missing',
            findTarget: () => null,
            hasMoreMessages: () => true,
            loadOlderPreservingScroll
        })

        expect(target).toBeNull()
        expect(loadOlderPreservingScroll).toHaveBeenCalledTimes(1)
    })
})

describe('share turn snapshots', () => {
    it('restores the preceding user prompt when a long rendered turn only contains assistant DOM', () => {
        const assistant = { html: '<div data-hapi-message-role="assistant">answer</div>', text: 'answer', role: 'assistant' as const }
        const user = { html: '', text: 'original long-conversation prompt', role: 'user' as const }

        expect(prependMissingUserSnapshot([assistant], user)).toEqual([user, assistant])
    })

    it('does not duplicate a user prompt already captured from the DOM', () => {
        const user = { html: '<div data-hapi-message-role="user">prompt</div>', text: 'prompt' }
        const fallback = { html: '', text: 'prompt', role: 'user' as const }

        expect(prependMissingUserSnapshot([user], fallback)).toEqual([user])
    })
})
