import { act, cleanup, render } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionSummary } from '@/types/api'
import { I18nProvider } from '@/lib/i18n-context'
import { ToastProvider } from '@/lib/toast-context'
import { SessionList } from './SessionList'

const PROJECT_PATH = '/work/proj'
const OPEN_SESSION_ID = 's-open'
const TICK_SELECTOR = '.session-list-open-tick'
const HINT_SELECTOR = '.session-list-open-tick-hint'

const originalResizeObserver = Object.getOwnPropertyDescriptor(globalThis, 'ResizeObserver')
let observers: TestResizeObserver[] = []

/** Records what each observer watches so a resize can be delivered per element. */
class TestResizeObserver {
    readonly targets = new Set<Element>()
    constructor(private readonly callback: ResizeObserverCallback) {
        observers.push(this)
    }
    observe(target: Element) { this.targets.add(target) }
    unobserve(target: Element) { this.targets.delete(target) }
    disconnect() { this.targets.clear() }
    fire() { this.callback([], this as unknown as ResizeObserver) }
}

/** Resize one element — observers that never watched it stay silent, as in a browser. */
function resize(target: Element) {
    act(() => {
        for (const observer of observers) {
            if (observer.targets.has(target)) observer.fire()
        }
    })
}

beforeEach(() => {
    observers = []
    Object.defineProperty(globalThis, 'ResizeObserver', {
        configurable: true,
        value: TestResizeObserver,
    })
})

afterEach(() => {
    cleanup()
    if (originalResizeObserver) {
        Object.defineProperty(globalThis, 'ResizeObserver', originalResizeObserver)
    } else {
        Reflect.deleteProperty(globalThis, 'ResizeObserver')
    }
})

function makeSession(overrides: Partial<SessionSummary> & { id: string }): SessionSummary {
    return {
        active: false,
        thinking: false,
        activeAt: 0,
        updatedAt: 0,
        metadata: null,
        metadataVersion: 0,
        agentStateVersion: 0,
        todosUpdatedAt: 0,
        todoProgress: null,
        pendingRequestsCount: 0,
        pendingRequestKinds: [],
        pendingRequests: [],
        backgroundTaskCount: 0,
        futureScheduledMessageCount: 0,
        nextScheduledAt: null,
        attachedJob: null,
        attachedJobUpdatedAt: 0,
        model: null,
        effort: null,
        ...overrides,
    }
}

function sessions(): SessionSummary[] {
    return Array.from({ length: 6 }, (_, index) => makeSession({
        id: index === 0 ? OPEN_SESSION_ID : `s-${index}`,
        updatedAt: 1000 - index,
        metadata: { path: PROJECT_PATH, name: `Session ${index}`, flavor: 'codex' },
    }))
}

function renderList() {
    return render(
        <QueryClientProvider
            client={new QueryClient({
                defaultOptions: {
                    queries: { retry: false },
                    mutations: { retry: false },
                },
            })}
        >
            <ToastProvider>
                <I18nProvider>
                    <SessionList
                        sessions={sessions()}
                        selectedSessionId={OPEN_SESSION_ID}
                        onSelect={vi.fn()}
                        onNewSession={vi.fn()}
                        onRefresh={vi.fn()}
                        isLoading={false}
                        renderHeader={false}
                        api={null}
                    />
                </I18nProvider>
            </ToastProvider>
        </QueryClientProvider>
    )
}

/** jsdom has no layout engine: fake the scroll extent and the open row's box. */
type Layout = { scrollHeight: number; rowTop: number }

const STUB_CLIENT_HEIGHT = 400
const STUB_ROW_HEIGHT = 40

// Scrolled far enough that `rowTop` (a content-relative offset) always lands
// outside the [0, STUB_CLIENT_HEIGHT] viewport window below, so these fixtures
// exercise the off-screen case the mark exists for rather than being hidden
// by the fully-visible check.
const OFFSCREEN_SCROLL_TOP = 10000

function stubLayout(container: HTMLElement, row: HTMLElement, layout: Layout) {
    Object.defineProperty(container, 'scrollHeight', {
        configurable: true,
        get: () => layout.scrollHeight,
    })
    Object.defineProperty(container, 'clientHeight', { configurable: true, get: () => STUB_CLIENT_HEIGHT })
    Object.defineProperty(container, 'scrollTop', { configurable: true, get: () => OFFSCREEN_SCROLL_TOP })
    // Classic (non-overlay) scrollbar reserving the documented 10px gutter by
    // default, so the hint is interactive unless a test explicitly simulates
    // overlay scrollbars (offsetWidth === clientWidth) or a different width
    // via these same properties.
    Object.defineProperty(container, 'offsetWidth', { configurable: true, get: () => 410 })
    Object.defineProperty(container, 'clientWidth', { configurable: true, get: () => 400 })
    // `bottom` is a real `DOMRect` field (computed from `top + height`) that
    // `isSessionRowFullyVisible` reads — a plain `{top, height}` literal cast
    // to `DOMRect` has no such field, so it must be set explicitly here or
    // every visibility check sees `undefined <= undefined` and reads false.
    container.getBoundingClientRect = () => ({ top: 0, bottom: STUB_CLIENT_HEIGHT, height: STUB_CLIENT_HEIGHT }) as DOMRect
    // `contentOffsetTop = rowRect.top - containerRect.top + container.scrollTop`,
    // so subtracting the stubbed scrollTop here keeps that derived content
    // offset equal to `layout.rowTop` while placing the row's viewport
    // position (what visibility checks against) far outside the viewport.
    row.getBoundingClientRect = () => {
        const top = layout.rowTop - OFFSCREEN_SCROLL_TOP
        return { top, bottom: top + STUB_ROW_HEIGHT, height: STUB_ROW_HEIGHT } as DOMRect
    }
    // The visibility check reads the title's rect, not the row's — mirror it
    // to the row by default so these fixtures behave as before. Tests that
    // specifically exercise the clipped-padding case override this after
    // calling stubLayout.
    const title = row.querySelector<HTMLElement>('[data-testid="session-row-title"]')
    if (title) {
        title.getBoundingClientRect = () => row.getBoundingClientRect()
    }
}

/** Matches `ASSUMED_MIN_THUMB_PX` in SessionList.tsx. */
const ASSUMED_MIN_THUMB_PX = 20

/**
 * Mirrors `computeOpenSessionTickRatio`: the rail's travel is
 * `scrollHeight - clientHeight` (the same range a scrollbar thumb moves
 * across), not the full `scrollHeight`. That scroll ratio is then projected
 * onto where a thumb's CENTER would sit — inset by half an assumed thumb
 * height from each rail edge, since the thumb itself has height and its
 * center can't reach the literal edges.
 */
function expectedTop(layout: Layout): string {
    const centeredScrollTop = layout.rowTop + STUB_ROW_HEIGHT / 2 - STUB_CLIENT_HEIGHT / 2
    const scrollRange = layout.scrollHeight - STUB_CLIENT_HEIGHT
    const scrollRatio = Math.min(1, Math.max(0, centeredScrollTop / scrollRange))
    const proportionalThumbHeight = (STUB_CLIENT_HEIGHT * STUB_CLIENT_HEIGHT) / layout.scrollHeight
    const thumbHeight = Math.min(STUB_CLIENT_HEIGHT, Math.max(ASSUMED_MIN_THUMB_PX, proportionalThumbHeight))
    const thumbTravel = STUB_CLIENT_HEIGHT - thumbHeight
    const thumbCenterPx = thumbHeight / 2 + scrollRatio * thumbTravel
    return `${(thumbCenterPx / STUB_CLIENT_HEIGHT) * 100}%`
}

/** Longer than TICK_RECOMPUTE_THROTTLE_MS so a throttled recompute has landed. */
async function flushTick() {
    await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 180))
    })
}

function tickTop(): string | null {
    return document.querySelector<HTMLElement>(TICK_SELECTOR)?.style.top ?? null
}

function listParts() {
    const container = document.querySelector<HTMLElement>('.session-list-scrollbar-left')
    expect(container).toBeTruthy()
    const content = container!.firstElementChild as HTMLElement
    expect(content).toBeTruthy()
    const marked = container!.querySelector<HTMLElement>('[aria-current="page"]')
    const row = marked?.closest<HTMLElement>('.session-list-item') ?? marked
    expect(row).toBeTruthy()
    return { container: container!, content, row: row! }
}

describe('SessionList open-session scroll tick', () => {
    it('follows the open row when an animated collapse resizes only the content (#1733 review)', async () => {
        renderList()
        const { container, content, row } = listParts()

        const layout: Layout = { scrollHeight: 1000, rowTop: 300 }
        stubLayout(container, row, layout)
        resize(container)
        await flushTick()
        expect(tickTop()).toBe(expectedTop(layout))

        // A section above the open row collapses. `.collapsible-panel` animates
        // `grid-template-rows` for 250ms, so the scroll container's own box never
        // changes — only the scrolled content shrinks. Watching the container
        // alone leaves the mark at the pre-collapse position.
        layout.scrollHeight = 700
        layout.rowTop = 100
        resize(content)
        await flushTick()
        expect(tickTop()).toBe(expectedTop(layout))
    })

    it('recomputes once the collapse transition finishes', async () => {
        renderList()
        const { container, content, row } = listParts()

        const layout: Layout = { scrollHeight: 1000, rowTop: 300 }
        stubLayout(container, row, layout)
        resize(container)
        await flushTick()
        expect(tickTop()).toBe(expectedTop(layout))

        // Last animation frame lands without a further resize notification.
        layout.scrollHeight = 850
        layout.rowTop = 180
        act(() => {
            const event = new Event('transitionend', { bubbles: true })
            Object.defineProperty(event, 'propertyName', { value: 'grid-template-rows' })
            content.dispatchEvent(event)
        })
        await flushTick()
        expect(tickTop()).toBe(expectedTop(layout))
    })

    it('hides the tick when the open row sits in a collapsed group', async () => {
        renderList()
        const { container, row } = listParts()

        stubLayout(container, row, { scrollHeight: 1000, rowTop: 300 })
        resize(container)
        await flushTick()
        expect(document.querySelector(TICK_SELECTOR)).toBeTruthy()

        const panel = row.closest('.collapsible-panel') as HTMLElement
        expect(panel).toBeTruthy()
        act(() => {
            panel.removeAttribute('data-open')
        })
        await flushTick()
        expect(document.querySelector(TICK_SELECTOR)).toBeNull()
    })

    it('hides the tick while the open row is fully visible, and shows it again once scrolled off (#2639 ambiguity)', async () => {
        renderList()
        const { container, row } = listParts()

        const layout: Layout = { scrollHeight: 1000, rowTop: 300 }
        stubLayout(container, row, layout)
        resize(container)
        await flushTick()
        expect(tickTop()).toBe(expectedTop(layout))

        // The row scrolls into view: its own highlight already marks it as
        // current, so the detached rail mark would only risk sitting beside
        // a different row — the exact ambiguity #2639 reported.
        Object.defineProperty(container, 'scrollTop', { configurable: true, get: () => layout.rowTop })
        row.getBoundingClientRect = () => ({ top: 0, bottom: STUB_ROW_HEIGHT, height: STUB_ROW_HEIGHT }) as DOMRect
        act(() => {
            container.dispatchEvent(new Event('scroll'))
        })
        await flushTick()
        expect(document.querySelector(TICK_SELECTOR)).toBeNull()

        // Scrolling back away brings it off screen again.
        Object.defineProperty(container, 'scrollTop', { configurable: true, get: () => OFFSCREEN_SCROLL_TOP })
        row.getBoundingClientRect = () => {
            const top = layout.rowTop - OFFSCREEN_SCROLL_TOP
            return { top, bottom: top + STUB_ROW_HEIGHT, height: STUB_ROW_HEIGHT } as DOMRect
        }
        act(() => {
            container.dispatchEvent(new Event('scroll'))
        })
        await flushTick()
        expect(tickTop()).toBe(expectedTop(layout))
    })

    it('keeps the tick visible when a pinned project header covers the open row, and hides it once clear (#2639 ambiguity)', async () => {
        renderList()
        const { container, row } = listParts()
        const header = container.querySelector<HTMLElement>('.sticky')
        expect(header).toBeTruthy()

        stubLayout(container, row, { scrollHeight: 1000, rowTop: 300 })

        // The row is geometrically inside the viewport (would read as fully
        // visible on its own), but the project header is pinned at the
        // container's top edge and its bottom edge still overlaps the row —
        // the header, not the row, is what the user actually sees there.
        Object.defineProperty(container, 'scrollTop', { configurable: true, get: () => 0 })
        row.getBoundingClientRect = () => ({ top: 10, bottom: 10 + STUB_ROW_HEIGHT, height: STUB_ROW_HEIGHT }) as DOMRect
        header!.getBoundingClientRect = () => ({ top: 0, bottom: 30, height: 30 }) as DOMRect
        resize(container)
        await flushTick()
        expect(document.querySelector(TICK_SELECTOR)).toBeTruthy()

        // The row moves clear of the header (still pinned) while staying
        // inside the viewport: now it's genuinely visible, so the mark hides.
        row.getBoundingClientRect = () => ({ top: 40, bottom: 40 + STUB_ROW_HEIGHT, height: STUB_ROW_HEIGHT }) as DOMRect
        act(() => {
            container.dispatchEvent(new Event('scroll'))
        })
        await flushTick()
        expect(document.querySelector(TICK_SELECTOR)).toBeNull()
    })

    it('hides the tick once the readable title is visible, even if the row element itself is clipped by padding', async () => {
        renderList()
        const { container, row } = listParts()
        const title = row.querySelector<HTMLElement>('[data-testid="session-row-title"]')
        expect(title).toBeTruthy()

        stubLayout(container, row, { scrollHeight: 1000, rowTop: 300 })
        Object.defineProperty(container, 'scrollTop', { configurable: true, get: () => 0 })
        // The row element (with its own padding) pokes 10px past the
        // container's bottom edge, but the title inside it is fully clear —
        // the clipped pixels are padding, not anything the user reads.
        row.getBoundingClientRect = () => ({ top: 370, bottom: 410, height: 40 }) as DOMRect
        title!.getBoundingClientRect = () => ({ top: 378, bottom: 394, height: 16 }) as DOMRect
        resize(container)
        await flushTick()
        expect(document.querySelector(TICK_SELECTOR)).toBeNull()
    })

    it('marks the hover hint non-interactive when the scrollbar reserves no real gutter (overlay scrollbar)', async () => {
        renderList()
        const { container, row } = listParts()

        stubLayout(container, row, { scrollHeight: 1000, rowTop: 300 })
        // Overlay scrollbars reserve zero layout width — offsetWidth equals
        // clientWidth — so the hint's assumed position isn't real empty
        // space here, and the attribute that enables its pointer-events
        // must not be set.
        Object.defineProperty(container, 'offsetWidth', { configurable: true, get: () => 400 })
        Object.defineProperty(container, 'clientWidth', { configurable: true, get: () => 400 })
        resize(container)
        await flushTick()

        const hint = document.querySelector<HTMLElement>(HINT_SELECTOR)
        expect(hint).toBeTruthy()
        expect(hint!.hasAttribute('data-gutter-reserved')).toBe(false)
        // Still positioned at the (zero) measured gutter rather than a
        // hardcoded guess, even though it's non-interactive here.
        expect(hint!.style.left).toBe('0px')
    })

    it('marks the hover hint interactive and positions it at the real measured gutter width, for a 10px classic scrollbar', async () => {
        renderList()
        const { container, row } = listParts()

        // Default stub: offsetWidth - clientWidth = 10px, the documented
        // assumption. A fixed >=16px threshold would wrongly disable this.
        stubLayout(container, row, { scrollHeight: 1000, rowTop: 300 })
        resize(container)
        await flushTick()

        const hint = document.querySelector<HTMLElement>(HINT_SELECTOR)
        expect(hint).toBeTruthy()
        expect(hint!.hasAttribute('data-gutter-reserved')).toBe(true)
        expect(hint!.style.left).toBe('10px')
    })

    it('repositions the hint to match a wider classic scrollbar instead of leaving it inside the gutter', async () => {
        renderList()
        const { container, row } = listParts()

        stubLayout(container, row, { scrollHeight: 1000, rowTop: 300 })
        // A Windows-style ~17px scrollbar: a fixed 10px offset would leave
        // the hint's whole hit area inside the scrollbar's own track.
        Object.defineProperty(container, 'offsetWidth', { configurable: true, get: () => 417 })
        Object.defineProperty(container, 'clientWidth', { configurable: true, get: () => 400 })
        resize(container)
        await flushTick()

        const hint = document.querySelector<HTMLElement>(HINT_SELECTOR)
        expect(hint).toBeTruthy()
        expect(hint!.hasAttribute('data-gutter-reserved')).toBe(true)
        expect(hint!.style.left).toBe('17px')
    })
})
