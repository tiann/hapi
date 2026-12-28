import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { HappyChatProvider } from '@/components/AssistantChat/context'
import { computeTinyImageScale, GeneratedImageCard } from '@/components/AssistantChat/messages/ToolMessage'
import { consumeCodeWrapScroll } from '@/lib/code-wrap-scroll'
import { I18nProvider } from '@/lib/i18n-context'
import type { ApiClient } from '@/api/client'
import type { HappyChatContextValue } from '@/components/AssistantChat/context'

// jsdom loads no pictures, so tests decide when one has its size.
class MockImage {
    static instances: MockImage[] = []
    static autoLoad = true
    naturalWidth = 800
    naturalHeight = 600
    onload: (() => void) | null = null
    onerror: (() => void) | null = null

    constructor() {
        MockImage.instances.push(this)
    }

    set src(_value: string) {
        if (MockImage.autoLoad) queueMicrotask(() => this.onload?.())
    }
}

class BrokenImage extends MockImage {
    set src(_value: string) {
        queueMicrotask(() => this.onerror?.())
    }
}

beforeEach(() => {
    MockImage.instances = []
    MockImage.autoLoad = true
    vi.stubGlobal('Image', MockImage)
})

afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
})

function renderCard(options: {
    mimeType: string | null
    locale?: 'en' | 'zh-CN' | 'ru'
    getGeneratedImageBlob?: ReturnType<typeof vi.fn>
    sessionId?: string
    imageId?: string
    container?: HTMLElement
    isFollowingTail?: boolean
    onReflow?: () => void
}) {
    if (options.locale) {
        localStorage.setItem('hapi-lang', options.locale)
    } else {
        localStorage.removeItem('hapi-lang')
    }

    const getGeneratedImageBlob = options.getGeneratedImageBlob ?? vi.fn(async () => new Blob(['x'], { type: options.mimeType ?? 'image/png' }))
    const api = { getGeneratedImageBlob } as unknown as ApiClient
    const value: HappyChatContextValue = {
        api,
        sessionId: options.sessionId ?? 'session-1',
        metadata: null,
        terminalToolDisplayMode: 'compact',
        showSessionSummaryInChat: false,
        disabled: false,
        onRefresh: () => {},
        hasMoreMessages: false,
        isSyncingTail: false,
        isLoadingMoreMessages: false,
        loadOlderMessagesPreservingScroll: async () => 'loaded',
    }

    render(
        <I18nProvider>
            <HappyChatProvider
                value={value}
                codeWrapScroll={{
                    isFollowingTail: () => options.isFollowingTail ?? false,
                    onReflow: options.onReflow ?? (() => {})
                }}
            >
                <GeneratedImageCard
                    block={{
                        kind: 'generated-image',
                        id: 'block-1',
                        localId: null,
                        createdAt: 1,
                        imageId: options.imageId ?? crypto.randomUUID(),
                        fileName: 'clip.mp4',
                        mimeType: options.mimeType,
                    }}
                />
            </HappyChatProvider>
        </I18nProvider>,
        { container: options.container }
    )

    return { getGeneratedImageBlob }
}

describe('GeneratedImageCard media fetch', () => {
    it('labels displayed images in English without implying AI generation', () => {
        renderCard({ mimeType: 'image/png', locale: 'en' })

        expect(screen.getByText('Displayed image: clip.mp4')).toBeInTheDocument()
        expect(screen.queryByText(/Generated image/)).not.toBeInTheDocument()
    })

    it('localizes the displayed image label in Chinese', () => {
        renderCard({ mimeType: 'image/png', locale: 'zh-CN' })

        expect(screen.getByText('展示图片：clip.mp4')).toBeInTheDocument()
        expect(screen.queryByText(/Generated image/)).not.toBeInTheDocument()
    })

    it('does not call the API for an untouched video card', async () => {
        const { getGeneratedImageBlob } = renderCard({ mimeType: 'video/mp4' })

        expect(screen.getByRole('button', { name: 'Load video' })).toBeInTheDocument()
        await new Promise((resolve) => setTimeout(resolve, 20))
        expect(getGeneratedImageBlob).not.toHaveBeenCalled()
    })

    it('fetches the blob after the user clicks Load video', async () => {
        const { getGeneratedImageBlob } = renderCard({ imageId: 'img-1', mimeType: 'video/mp4' })

        fireEvent.click(screen.getByRole('button', { name: 'Load video' }))

        await waitFor(() => {
            expect(getGeneratedImageBlob).toHaveBeenCalledWith('session-1', 'img-1')
        })
    })

    it('still fetches images on mount', async () => {
        const { getGeneratedImageBlob } = renderCard({ imageId: 'img-1', mimeType: 'image/png' })

        await waitFor(() => {
            expect(getGeneratedImageBlob).toHaveBeenCalledWith('session-1', 'img-1')
        })
    })

    it('keeps tiny image previews sized to their content instead of stretching the frame', async () => {
        renderCard({ mimeType: 'image/png' })

        const image = await screen.findByRole('img', { name: 'clip.mp4' })
        const frame = image.parentElement?.parentElement
        if (!frame) throw new Error('Expected generated image frame')
        const card = frame.parentElement
        if (!card) throw new Error('Expected generated image card')

        expect(frame).toHaveClass('w-fit', 'max-w-full')
        expect(frame).not.toHaveClass('min-h-32', 'min-w-[12rem]')
        expect(card).toHaveClass('w-fit', 'max-w-[92%]')
    })

    it('reserves layout space when scaling a skinny tiny image', async () => {
        expect(computeTinyImageScale(16, 32)).toBe(2)

        vi.stubGlobal('Image', class extends MockImage {
            naturalWidth = 16
            naturalHeight = 32
        })
        renderCard({ mimeType: 'image/png' })
        const image = await screen.findByRole('img', { name: 'clip.mp4' })

        expect(image).toHaveStyle({ width: '32px', height: '64px' })
        expect(image).not.toHaveStyle({ transform: 'scale(2)' })
    })

    it('keeps the placeholder until the picture has its size', async () => {
        MockImage.autoLoad = false
        renderCard({ mimeType: 'image/png' })

        await waitFor(() => expect(MockImage.instances).toHaveLength(1))
        expect(screen.queryByRole('img')).not.toBeInTheDocument()
        expect(document.querySelector('.animate-pulse')).toBeInTheDocument()

        MockImage.instances[0]!.onload?.()
        expect(await screen.findByRole('img', { name: 'clip.mp4' })).toBeInTheDocument()
        expect(document.querySelector('.animate-pulse')).not.toBeInTheDocument()
    })

    it.each([
        ['a picture', { natural: [800, 600], shown: [800, 600] }],
        ['an enlarged icon', { natural: [16, 32], shown: [32, 64] }]
    ])('keeps the size of %s when its card is mounted again', async (_name, { natural, shown }) => {
        vi.stubGlobal('Image', class extends MockImage {
            naturalWidth = natural[0]!
            naturalHeight = natural[1]!
        })
        const imageId = crypto.randomUUID()
        renderCard({ mimeType: 'image/png', imageId })
        await screen.findByRole('img', { name: 'clip.mp4' })
        cleanup()

        renderCard({ mimeType: 'image/png', imageId })
        const placeholder = document.querySelector('canvas')
        expect(placeholder).toHaveAttribute('width', String(shown[0]))
        expect(placeholder).toHaveAttribute('height', String(shown[1]))
        expect(await screen.findByRole('img', { name: 'clip.mp4' })).toBeInTheDocument()
        expect(placeholder).not.toBeInTheDocument()
    })

    it.each([
        ['is gone', { getGeneratedImageBlob: vi.fn().mockRejectedValue(new Error('HTTP 404')) }],
        ['cannot be decoded', { isBroken: true }]
    ] as Array<[string, { getGeneratedImageBlob?: ReturnType<typeof vi.fn>; isBroken?: boolean }]>)('keeps the error of a picture that %s when its card is mounted again', async (_name, props) => {
        const imageId = crypto.randomUUID()
        if (props.isBroken) vi.stubGlobal('Image', BrokenImage)
        renderCard({ mimeType: 'image/png', imageId, getGeneratedImageBlob: props.getGeneratedImageBlob })
        await screen.findByRole('button', { name: 'Retry' })
        cleanup()
        vi.stubGlobal('Image', MockImage)

        renderCard({ mimeType: 'image/png', imageId })
        expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()
        expect(await screen.findByRole('img', { name: 'clip.mp4' })).toBeInTheDocument()
        expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
    })

    it('releases a picture that cannot be decoded while its card shows the error', async () => {
        vi.stubGlobal('Image', BrokenImage)
        const create = vi.spyOn(URL, 'createObjectURL')
        const revoke = vi.spyOn(URL, 'revokeObjectURL')
        renderCard({ mimeType: 'image/png', imageId: crypto.randomUUID() })

        await screen.findByRole('button', { name: 'Retry' })

        expect(revoke.mock.calls).toEqual([[create.mock.results[0]?.value]])
    })

    it('releases a picture once its card is gone', async () => {
        const create = vi.spyOn(URL, 'createObjectURL')
        const revoke = vi.spyOn(URL, 'revokeObjectURL')
        renderCard({ mimeType: 'image/png', imageId: crypto.randomUUID() })
        await screen.findByRole('img', { name: 'clip.mp4' })
        expect(revoke).not.toHaveBeenCalled()

        cleanup()

        expect(revoke.mock.calls).toEqual([[create.mock.results[0]?.value]])
    })

    it('keeps the size of a picture that another session cannot load', async () => {
        const imageId = crypto.randomUUID()
        renderCard({ mimeType: 'image/png', imageId })
        await screen.findByRole('img', { name: 'clip.mp4' })
        cleanup()
        renderCard({
            mimeType: 'image/png',
            imageId,
            sessionId: 'fork',
            getGeneratedImageBlob: vi.fn().mockRejectedValue(new Error('HTTP 404'))
        })
        await screen.findByRole('button', { name: 'Retry' })
        cleanup()

        renderCard({ mimeType: 'image/png', imageId })
        expect(document.querySelector('canvas')).toHaveAttribute('width', '800')
        expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
    })

    it('offers a failed video again when its card is mounted again', async () => {
        const imageId = crypto.randomUUID()
        renderCard({
            mimeType: 'video/mp4',
            imageId,
            getGeneratedImageBlob: vi.fn().mockRejectedValue(new Error('HTTP 404'))
        })
        fireEvent.click(screen.getByRole('button', { name: 'Load video' }))
        await screen.findByRole('button', { name: 'Retry' })
        cleanup()

        renderCard({ mimeType: 'video/mp4', imageId })
        expect(screen.getByRole('button', { name: 'Load video' })).toBeInTheDocument()
    })

    it('shows a friendly error and retries a failed image load', async () => {
        const getGeneratedImageBlob = vi.fn()
            .mockRejectedValueOnce(new Error('HTTP 404'))
            .mockResolvedValueOnce(new Blob(['x'], { type: 'image/png' }))
        renderCard({ mimeType: 'image/png', locale: 'en', getGeneratedImageBlob })

        await waitFor(() => {
            expect(screen.getByText('Displayed image is currently unavailable.')).toBeInTheDocument()
        })
        expect(screen.queryByText('HTTP 404')).not.toBeInTheDocument()

        fireEvent.click(screen.getByRole('button', { name: 'Retry' }))

        await waitFor(() => {
            expect(getGeneratedImageBlob).toHaveBeenCalledTimes(2)
            expect(screen.getByRole('img', { name: 'clip.mp4' })).toBeInTheDocument()
        })
    })

    it('keeps the retry control mounted and focused when a retry fails again', async () => {
        let rejectRetry: (error: Error) => void = () => {}
        const getGeneratedImageBlob = vi.fn()
            .mockRejectedValueOnce(new Error('HTTP 404'))
            .mockImplementationOnce(() => new Promise<Blob>((_resolve, reject) => {
                rejectRetry = reject
            }))
        renderCard({ mimeType: 'image/png', locale: 'en', getGeneratedImageBlob })

        await waitFor(() => {
            expect(screen.getByText('Displayed image is currently unavailable.')).toBeInTheDocument()
        })

        const retry = screen.getByRole('button', { name: 'Retry' })
        retry.focus()
        fireEvent.click(retry)

        await waitFor(() => expect(retry).toHaveAttribute('aria-busy', 'true'))
        // Repeat activation while the request is in flight must not queue a second fetch.
        fireEvent.click(retry)
        expect(getGeneratedImageBlob).toHaveBeenCalledTimes(2)

        rejectRetry(new Error('HTTP 404'))
        await waitFor(() => expect(retry).not.toHaveAttribute('aria-busy'))
        expect(screen.getByText('Displayed image is currently unavailable.')).toBeInTheDocument()
        // Same DOM node, so a keyboard user keeps the focus position they had.
        expect(screen.getByRole('button', { name: 'Retry' })).toBe(retry)
        expect(document.activeElement).toBe(retry)
    })

    it('moves focus to the loaded preview when a retry succeeds', async () => {
        const getGeneratedImageBlob = vi.fn()
            .mockRejectedValueOnce(new Error('HTTP 404'))
            .mockResolvedValueOnce(new Blob(['x'], { type: 'image/png' }))
        renderCard({ mimeType: 'image/png', locale: 'en', getGeneratedImageBlob })

        await waitFor(() => {
            expect(screen.getByText('Displayed image is currently unavailable.')).toBeInTheDocument()
        })

        const retry = screen.getByRole('button', { name: 'Retry' })
        retry.focus()
        fireEvent.click(retry)

        await waitFor(() => {
            expect(screen.getByRole('img', { name: 'clip.mp4' })).toBeInTheDocument()
        })
        // The retry control unmounts on success; focus must land on the preview control.
        await waitFor(() => {
            expect(document.activeElement).toBe(document.querySelector('[data-image-preview-trigger]'))
        })
    })

    it('leaves focus where the user moved it when a retry succeeds later', async () => {
        let resolveRetry: (blob: Blob) => void = () => {}
        const getGeneratedImageBlob = vi.fn()
            .mockRejectedValueOnce(new Error('HTTP 404'))
            .mockImplementationOnce(() => new Promise<Blob>((resolve) => {
                resolveRetry = resolve
            }))
        renderCard({ mimeType: 'image/png', locale: 'en', getGeneratedImageBlob })

        await waitFor(() => {
            expect(screen.getByText('Displayed image is currently unavailable.')).toBeInTheDocument()
        })

        const retry = screen.getByRole('button', { name: 'Retry' })
        retry.focus()
        fireEvent.click(retry)
        await waitFor(() => expect(retry).toHaveAttribute('aria-busy', 'true'))

        // While the request is pending the user tabs to an unrelated control.
        const elsewhere = document.createElement('button')
        elsewhere.textContent = 'elsewhere'
        document.body.appendChild(elsewhere)
        elsewhere.focus()
        expect(document.activeElement).toBe(elsewhere)

        try {
            resolveRetry(new Blob(['x'], { type: 'image/png' }))
            await waitFor(() => {
                expect(screen.getByRole('img', { name: 'clip.mp4' })).toBeInTheDocument()
            })
            // The late success must not drag focus back off the user's new target.
            expect(document.activeElement).toBe(elsewhere)
        } finally {
            elsewhere.remove()
        }
    })

    it('moves focus to the preview without scrolling the chat', async () => {
        const getGeneratedImageBlob = vi.fn()
            .mockRejectedValueOnce(new Error('HTTP 404'))
            .mockResolvedValueOnce(new Blob(['x'], { type: 'image/png' }))
        renderCard({ mimeType: 'image/png', locale: 'en', getGeneratedImageBlob })

        await waitFor(() => {
            expect(screen.getByText('Displayed image is currently unavailable.')).toBeInTheDocument()
        })

        const retry = screen.getByRole('button', { name: 'Retry' })
        retry.focus()
        // Scrolling with a wheel keeps Retry focused, so the hand-off has to take
        // focus without yanking the chat back to the card.
        const focusSpy = vi.spyOn(HTMLElement.prototype, 'focus')
        try {
            fireEvent.click(retry)
            await waitFor(() => {
                expect(screen.getByRole('img', { name: 'clip.mp4' })).toBeInTheDocument()
            })
            const preview = document.querySelector('[data-image-preview-trigger]')
            await waitFor(() => expect(document.activeElement).toBe(preview))
            expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true })
        } finally {
            focusSpy.mockRestore()
        }
    })

    it('does not take focus back when the retry control was blurred first', async () => {
        let resolveRetry: (blob: Blob) => void = () => {}
        const getGeneratedImageBlob = vi.fn()
            .mockRejectedValueOnce(new Error('HTTP 404'))
            .mockImplementationOnce(() => new Promise<Blob>((resolve) => {
                resolveRetry = resolve
            }))
        renderCard({ mimeType: 'image/png', locale: 'en', getGeneratedImageBlob })

        await waitFor(() => {
            expect(screen.getByText('Displayed image is currently unavailable.')).toBeInTheDocument()
        })

        const retry = screen.getByRole('button', { name: 'Retry' })
        retry.focus()
        fireEvent.click(retry)
        await waitFor(() => expect(retry).toHaveAttribute('aria-busy', 'true'))

        // Clicking non-focusable chat text drops focus to the document body, which is
        // indistinguishable from the retry control unmounting once the swap is done.
        retry.blur()
        expect(document.activeElement).toBe(document.body)

        resolveRetry(new Blob(['x'], { type: 'image/png' }))
        await waitFor(() => {
            expect(screen.getByRole('img', { name: 'clip.mp4' })).toBeInTheDocument()
        })
        // The user moved on, so the late success must not pull focus back.
        expect(document.activeElement).toBe(document.body)
    })

    it('keeps the unavailable message outside the share-filtered retry action', async () => {
        const getGeneratedImageBlob = vi.fn().mockRejectedValue(new Error('HTTP 404'))
        renderCard({ mimeType: 'image/png', locale: 'en', getGeneratedImageBlob })

        await waitFor(() => {
            expect(screen.getByText('Displayed image is currently unavailable.')).toBeInTheDocument()
        })

        const retry = screen.getByRole('button', { name: 'Retry' })
        // Share Turn snapshots strip [data-hapi-share-action="true"] because the copied
        // markup carries no click handler; the message has to survive that removal.
        expect(retry).toHaveAttribute('data-hapi-share-action', 'true')
        const message = screen.getByText('Displayed image is currently unavailable.')
        expect(retry.contains(message)).toBe(false)
        expect(message.closest('[data-hapi-share-action="true"]')).toBeNull()
    })

    it('localizes the failed image retry state in Simplified Chinese', async () => {
        const getGeneratedImageBlob = vi.fn().mockRejectedValue(new Error('HTTP 404'))
        renderCard({ mimeType: 'image/png', locale: 'zh-CN', getGeneratedImageBlob })

        await waitFor(() => {
            expect(screen.getByText('展示图片暂不可用。')).toBeInTheDocument()
            expect(screen.getByText('重新加载')).toBeInTheDocument()
        })
        expect(screen.queryByText('HTTP 404')).not.toBeInTheDocument()
    })

    it('localizes the failed image retry state in Russian', async () => {
        const getGeneratedImageBlob = vi.fn().mockRejectedValue(new Error('HTTP 404'))
        renderCard({ mimeType: 'image/png', locale: 'ru', getGeneratedImageBlob })

        await waitFor(() => {
            expect(screen.getByText('Показано изображение недоступно.')).toBeInTheDocument()
            expect(screen.getByText('Повторить')).toBeInTheDocument()
        })
        expect(screen.queryByText('HTTP 404')).not.toBeInTheDocument()
    })

    it('loads audio on demand and renders controls', async () => {
        renderCard({ mimeType: 'audio/wav' })

        fireEvent.click(screen.getByRole('button', { name: 'Load audio' }))

        await waitFor(() => {
            expect(document.querySelector('audio[controls]')).toBeInTheDocument()
        })
    })

    it('loads unknown files on demand and renders a download link', async () => {
        renderCard({ imageId: 'img-1', mimeType: 'application/octet-stream' })

        const prepareButton = screen.getByRole('button', { name: 'Prepare download' })
        expect(prepareButton.closest('[data-hapi-generated-media-id]')).toHaveAttribute('data-hapi-generated-media-id', 'img-1')
        expect(prepareButton).toHaveAttribute('data-hapi-generated-media-download', 'true')
        fireEvent.click(prepareButton)

        await waitFor(() => {
            expect(screen.getByRole('link', { name: /Download clip\.mp4/ })).toHaveAttribute('download', 'clip.mp4')
        })
        expect(screen.getByRole('link', { name: /Download clip\.mp4/ }).closest('[data-hapi-generated-media-id]')).toHaveAttribute('data-hapi-generated-media-loaded', 'true')
        expect(screen.getByRole('link', { name: /Download clip\.mp4/ })).toHaveAttribute('data-hapi-generated-media-download', 'true')
    })
})

describe('GeneratedImageCard in a scrolled chat', () => {
    const VIEWPORT_HEIGHT = 600
    const CARD_TOP = 1_000
    const HEIGHT_BELOW = 900
    const PLACEHOLDER_HEIGHT = 240
    const PICTURE_HEIGHT = 500
    const ERROR_HEIGHT = 180
    const END = CARD_TOP + PLACEHOLDER_HEIGHT + HEIGHT_BELOW - VIEWPORT_HEIGHT

    /** A chat whose card is as high as what it shows, and that clamps its
     *  scroll position to its height like a browser. */
    function createChat(scrollTop: number) {
        const viewport = document.createElement('div')
        viewport.className = 'chat-scroll-y'
        const messages = viewport.appendChild(document.createElement('div'))
        messages.className = 'happy-thread-messages'
        document.body.appendChild(viewport)

        const cardHeight = () => {
            if (messages.querySelector('img, video:not(.h-48)')) return PICTURE_HEIGHT
            return messages.querySelector('[data-hapi-share-action]') ? ERROR_HEIGHT : PLACEHOLDER_HEIGHT
        }
        let top = scrollTop
        Object.defineProperty(viewport, 'scrollTop', {
            get: () => (top = Math.min(top, CARD_TOP + cardHeight() + HEIGHT_BELOW - VIEWPORT_HEIGHT)),
            set: (value: number) => { top = value }
        })
        viewport.scrollTo = ((options: ScrollToOptions) => { viewport.scrollTop = options.top ?? 0 }) as typeof viewport.scrollTo
        vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
            const rect = (y: number, height: number) => ({ top: y, bottom: y + height, height }) as DOMRect
            if (this === viewport) return rect(0, VIEWPORT_HEIGHT)
            return this.hasAttribute('data-hapi-generated-media-id')
                ? rect(CARD_TOP - viewport.scrollTop, cardHeight())
                : rect(0, 0)
        })
        return { viewport, messages }
    }

    afterEach(() => {
        vi.restoreAllMocks()
        document.querySelector('.chat-scroll-y')?.remove()
    })

    it.each([
        ['keeps the text below in place when a picture above it loads', { from: 1_100, to: 1_360 }],
        ['keeps the text below in place when a picture above it fails', { from: 1_100, to: 1_040, fails: true }],
        ['does not scroll for a picture whose top is visible', { from: 900, to: 900 }],
        ['leaves following the end to the thread', { from: END, to: END, isFollowingTail: true }],
        ['does not pass off a clamp at the end as scrolling', { from: END, to: END - 60, isFollowingTail: true, fails: true }]
    ] as Array<[string, { from: number; to: number; fails?: boolean; isFollowingTail?: boolean }]>)('%s', async (_name, props) => {
        const { from, to, fails, isFollowingTail } = props
        const { viewport, messages } = createChat(from)
        const onReflow = vi.fn()
        renderCard({
            mimeType: 'image/png',
            container: messages,
            isFollowingTail,
            onReflow,
            getGeneratedImageBlob: fails ? vi.fn().mockRejectedValue(new Error('HTTP 404')) : undefined
        })

        await waitFor(() => expect(messages.querySelector(fails ? '[data-hapi-share-action]' : 'img')).not.toBeNull())
        expect(viewport.scrollTop).toBe(to)
        expect(consumeCodeWrapScroll(viewport)).toBe(from !== to)
        expect(onReflow).toHaveBeenCalledTimes(isFollowingTail ? 0 : 1)
    })

    it('keeps the text below in place when a video above it gets its size', async () => {
        const { viewport, messages } = createChat(1_100)
        renderCard({ mimeType: 'video/mp4', container: messages })
        fireEvent.click(screen.getByRole('button', { name: 'Load video' }))
        await waitFor(() => expect(messages.querySelector('video')).not.toBeNull())
        expect(viewport.scrollTop).toBe(1_100)

        fireEvent.loadedMetadata(messages.querySelector('video')!)
        expect(viewport.scrollTop).toBe(1_360)
    })
})
