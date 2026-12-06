import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { ApiError, ApiTimeoutError, type ApiClient } from '@/api/client'
import { HappyChatProvider } from '@/components/AssistantChat/context'
import { computeTinyImageScale, GeneratedImageCard } from '@/components/AssistantChat/messages/ToolMessage'
import { I18nProvider } from '@/lib/i18n-context'
import type { HappyChatContextValue } from '@/components/AssistantChat/context'

type IntersectionRecord = {
    callback: IntersectionObserverCallback
    options: IntersectionObserverInit | undefined
    elements: Set<Element>
    disconnected: boolean
}

let observerRecords: IntersectionRecord[] = []

function installControlledIntersectionObserver() {
    observerRecords = []
    class ControlledIntersectionObserver implements IntersectionObserver {
        readonly root: Element | Document | null = null
        readonly rootMargin: string
        readonly thresholds: ReadonlyArray<number> = [0]
        private readonly record: IntersectionRecord

        constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
            this.rootMargin = options?.rootMargin ?? ''
            this.record = {
                callback,
                options,
                elements: new Set(),
                disconnected: false,
            }
            observerRecords.push(this.record)
        }

        observe(target: Element): void {
            this.record.elements.add(target)
        }

        unobserve(target: Element): void {
            this.record.elements.delete(target)
        }

        disconnect(): void {
            this.record.disconnected = true
            this.record.elements.clear()
        }

        takeRecords(): IntersectionObserverEntry[] {
            return []
        }
    }

    vi.stubGlobal('IntersectionObserver', ControlledIntersectionObserver)
}

function triggerIntersection(isIntersecting: boolean, element?: Element) {
    for (const record of [...observerRecords]) {
        if (record.disconnected) continue
        const targets = element
            ? (record.elements.has(element) ? [element] : [])
            : Array.from(record.elements)
        if (targets.length === 0) continue
        act(() => {
            record.callback(
                targets.map((target) => ({ isIntersecting, target } as IntersectionObserverEntry)),
                {} as IntersectionObserver
            )
        })
    }
}

function createContextValue(getGeneratedImageBlob: ReturnType<typeof vi.fn>): HappyChatContextValue {
    const api = { getGeneratedImageBlob } as unknown as ApiClient
    return {
        api,
        sessionId: 'session-1',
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
}

function renderCard(options: {
    mimeType: string | null
    locale?: 'en' | 'zh-CN' | 'ru'
    imageId?: string
    fileName?: string
    autoIntersect?: boolean
    getGeneratedImageBlob?: ReturnType<typeof vi.fn>
}) {
    if (options.locale) {
        localStorage.setItem('hapi-lang', options.locale)
    } else {
        localStorage.removeItem('hapi-lang')
    }

    const getGeneratedImageBlob = options.getGeneratedImageBlob ?? vi.fn(async () => new Blob(['x'], { type: options.mimeType ?? 'image/png' }))
    const value = createContextValue(getGeneratedImageBlob)

    const result = render(
        <I18nProvider>
            <HappyChatProvider value={value}>
                <GeneratedImageCard
                    block={{
                        kind: 'generated-image',
                        id: `block-${options.imageId ?? '1'}`,
                        localId: null,
                        createdAt: 1,
                        imageId: options.imageId ?? 'img-1',
                        fileName: options.fileName ?? 'clip.mp4',
                        mimeType: options.mimeType,
                    }}
                />
            </HappyChatProvider>
        </I18nProvider>
    )

    if (options.autoIntersect !== false) {
        triggerIntersection(true)
    }

    return { getGeneratedImageBlob, ...result }
}

beforeEach(() => {
    installControlledIntersectionObserver()
})

afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
})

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
        const { getGeneratedImageBlob } = renderCard({ mimeType: 'video/mp4' })

        fireEvent.click(screen.getByRole('button', { name: 'Load video' }))

        await waitFor(() => {
            expect(getGeneratedImageBlob).toHaveBeenCalledWith(
                'session-1',
                'img-1',
                expect.objectContaining({ signal: expect.any(AbortSignal) })
            )
        })
    })

    it('still fetches images on mount when IntersectionObserver is unavailable', async () => {
        vi.stubGlobal('IntersectionObserver', undefined)
        const { getGeneratedImageBlob } = renderCard({ mimeType: 'image/png', autoIntersect: false })

        await waitFor(() => {
            expect(getGeneratedImageBlob).toHaveBeenCalledWith(
                'session-1',
                'img-1',
                expect.objectContaining({ signal: expect.any(AbortSignal) })
            )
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

        class MockImage {
            naturalWidth = 16
            naturalHeight = 32
            onload: (() => void) | null = null

            set src(_value: string) {
                queueMicrotask(() => this.onload?.())
            }
        }

        vi.stubGlobal('Image', MockImage)
        try {
            renderCard({ mimeType: 'image/png' })
            const image = await screen.findByRole('img', { name: 'clip.mp4' })

            await waitFor(() => {
                expect(image).toHaveStyle({ width: '32px', height: '64px' })
            })
            expect(image).not.toHaveStyle({ transform: 'scale(2)' })
        } finally {
            vi.unstubAllGlobals()
        }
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
        renderCard({ mimeType: 'application/octet-stream' })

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

    it('lazy-loads images only after entering the viewport (with 200px rootMargin)', async () => {
        const { getGeneratedImageBlob } = renderCard({ mimeType: 'image/png', fileName: 'chart.png', autoIntersect: false })

        expect(observerRecords).toHaveLength(1)
        expect(observerRecords[0]?.options?.rootMargin).toBe('200px')
        await new Promise((resolve) => setTimeout(resolve, 20))
        expect(getGeneratedImageBlob).not.toHaveBeenCalled()

        triggerIntersection(true)

        await waitFor(() => {
            expect(getGeneratedImageBlob).toHaveBeenCalledWith(
                'session-1',
                'img-1',
                expect.objectContaining({ signal: expect.any(AbortSignal) })
            )
        })
    })

    it('aborts an in-flight image request when the card leaves the viewport or unmounts', async () => {
        const capturedSignals: AbortSignal[] = []
        const getGeneratedImageBlob = vi.fn((_sessionId: string, _imageId: string, opts?: { signal?: AbortSignal }) => {
            if (opts?.signal) capturedSignals.push(opts.signal)
            return new Promise<Blob>((_resolve, reject) => {
                opts?.signal?.addEventListener('abort', () => reject(opts.signal?.reason), { once: true })
            })
        })

        const { unmount } = renderCard({ mimeType: 'image/png', getGeneratedImageBlob, autoIntersect: false })
        triggerIntersection(true)

        await waitFor(() => {
            expect(capturedSignals).toHaveLength(1)
        })
        expect(capturedSignals[0]?.aborted).toBe(false)

        triggerIntersection(false)
        expect(capturedSignals[0]?.aborted).toBe(true)

        triggerIntersection(true)
        await waitFor(() => {
            expect(capturedSignals).toHaveLength(2)
        })
        expect(capturedSignals[1]?.aborted).toBe(false)

        unmount()
        expect(capturedSignals[1]?.aborted).toBe(true)
    })

    it('bounds concurrent in-flight generated image requests to 3 and cancels queued cards leaving viewport', async () => {
        installControlledIntersectionObserver()
        const resolvers = new Map<string, (blob: Blob) => void>()
        let inFlight = 0
        let maxInFlight = 0
        const startedIds: string[] = []

        const getGeneratedImageBlob = vi.fn((_sessionId: string, imageId: string, opts?: { signal?: AbortSignal }) => {
            startedIds.push(imageId)
            inFlight += 1
            maxInFlight = Math.max(maxInFlight, inFlight)
            return new Promise<Blob>((resolve, reject) => {
                const finish = () => {
                    inFlight -= 1
                    resolvers.delete(imageId)
                }
                resolvers.set(imageId, (blob) => {
                    finish()
                    resolve(blob)
                })
                opts?.signal?.addEventListener('abort', () => {
                    finish()
                    reject(opts.signal?.reason)
                }, { once: true })
            })
        })

        const value = createContextValue(getGeneratedImageBlob)
        const blocks = ['img-1', 'img-2', 'img-3', 'img-4', 'img-5'].map((imageId) => ({
            kind: 'generated-image' as const,
            id: `block-${imageId}`,
            localId: null,
            createdAt: 1,
            imageId,
            fileName: `${imageId}.png`,
            mimeType: 'image/png',
        }))

        const { container } = render(
            <I18nProvider>
                <HappyChatProvider value={value}>
                    {blocks.map((block) => <GeneratedImageCard key={block.id} block={block} />)}
                </HappyChatProvider>
            </I18nProvider>
        )

        triggerIntersection(true)

        await waitFor(() => {
            expect(startedIds).toHaveLength(3)
        })
        expect(maxInFlight).toBe(3)
        expect(startedIds).toEqual(['img-1', 'img-2', 'img-3'])

        const card4 = container.querySelector('[data-hapi-generated-media-id="img-4"]')!
        triggerIntersection(false, card4)

        act(() => {
            resolvers.get('img-1')?.(new Blob(['1'], { type: 'image/png' }))
            resolvers.get('img-2')?.(new Blob(['2'], { type: 'image/png' }))
            resolvers.get('img-3')?.(new Blob(['3'], { type: 'image/png' }))
        })

        await waitFor(() => {
            expect(startedIds).toEqual(['img-1', 'img-2', 'img-3', 'img-5'])
        })
        expect(maxInFlight).toBe(3)

        act(() => {
            resolvers.get('img-5')?.(new Blob(['5'], { type: 'image/png' }))
        })
    })

    it('shows localized weak-network error details (504/timeout/503/network) with Retry', async () => {
        const getGeneratedImageBlob = vi.fn()
            .mockRejectedValueOnce(new ApiError('HTTP 504', 504))
            .mockRejectedValueOnce(new ApiTimeoutError('GET', 25_000))
            .mockRejectedValueOnce(new ApiError('HTTP 503', 503))
            .mockRejectedValueOnce(new TypeError('Failed to fetch'))
            .mockResolvedValueOnce(new Blob(['ok'], { type: 'image/png' }))

        renderCard({ mimeType: 'image/png', locale: 'zh-CN', fileName: 'plot.png', getGeneratedImageBlob })

        await waitFor(() => {
            expect(screen.getByText('等待会话响应超时（504）')).toBeInTheDocument()
        })
        fireEvent.click(screen.getByRole('button', { name: '重新加载' }))

        await waitFor(() => {
            expect(screen.getByText('请求超时')).toBeInTheDocument()
        })
        fireEvent.click(screen.getByRole('button', { name: '重新加载' }))

        await waitFor(() => {
            expect(screen.getByText('会话暂时不可用（503）')).toBeInTheDocument()
        })
        fireEvent.click(screen.getByRole('button', { name: '重新加载' }))

        await waitFor(() => {
            expect(screen.getByText('网络错误')).toBeInTheDocument()
        })
        fireEvent.click(screen.getByRole('button', { name: '重新加载' }))

        await waitFor(() => {
            expect(screen.getByAltText('plot.png')).toBeInTheDocument()
        })
        expect(getGeneratedImageBlob).toHaveBeenCalledTimes(5)
    })
})
