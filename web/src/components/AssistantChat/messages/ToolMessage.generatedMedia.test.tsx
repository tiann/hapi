import { describe, expect, it, vi } from 'vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { HappyChatProvider } from '@/components/AssistantChat/context'
import { computeTinyImageScale, GeneratedImageCard } from '@/components/AssistantChat/messages/ToolMessage'
import { I18nProvider } from '@/lib/i18n-context'
import type { ApiClient } from '@/api/client'
import type { HappyChatContextValue } from '@/components/AssistantChat/context'

function renderCard(options: {
    mimeType: string | null
    locale?: 'en' | 'zh-CN' | 'ru'
    getGeneratedImageBlob?: ReturnType<typeof vi.fn>
    stream?: { path: string; version: string }
    getSessionMediaUrl?: ReturnType<typeof vi.fn>
}) {
    if (options.locale) {
        localStorage.setItem('hapi-lang', options.locale)
    } else {
        localStorage.removeItem('hapi-lang')
    }

    const getGeneratedImageBlob = options.getGeneratedImageBlob ?? vi.fn(async () => new Blob(['x'], { type: options.mimeType ?? 'image/png' }))
    const api = { getGeneratedImageBlob, getSessionMediaUrl: options.getSessionMediaUrl } as unknown as ApiClient
    const value: HappyChatContextValue = {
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

    render(
        <QueryClientProvider client={new QueryClient()}><I18nProvider>
            <HappyChatProvider value={value}>
                <GeneratedImageCard
                    block={{
                        kind: 'generated-image',
                        id: 'block-1',
                        localId: null,
                        createdAt: 1,
                        imageId: 'img-1',
                        fileName: 'clip.mp4',
                        mimeType: options.mimeType,
                        stream: options.stream,
                    }}
                />
            </HappyChatProvider>
        </I18nProvider></QueryClientProvider>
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
        const { getGeneratedImageBlob } = renderCard({ mimeType: 'video/mp4' })

        fireEvent.click(screen.getByRole('button', { name: 'Load video' }))

        await waitFor(() => {
            expect(getGeneratedImageBlob).toHaveBeenCalledWith('session-1', 'img-1')
        })
    })

    it('streams a large video after the user clicks Load video', async () => {
        const getSessionMediaUrl = vi.fn(async () => ({ success: true, url: '/api/media/token', size: 1 }))
        const { getGeneratedImageBlob } = renderCard({ mimeType: 'video/mp4', stream: { path: '/tmp/long.mp4', version: '1-2' }, getSessionMediaUrl })
        expect(getSessionMediaUrl).not.toHaveBeenCalled()

        fireEvent.click(screen.getByRole('button', { name: 'Load video' }))

        await waitFor(() => expect(document.querySelector('video')).toHaveAttribute('src', '/api/media/token'))
        expect(getSessionMediaUrl).toHaveBeenCalledWith('session-1', '/tmp/long.mp4', '1-2')
        expect(getGeneratedImageBlob).not.toHaveBeenCalled()
    })

    it('still fetches images on mount', async () => {
        const { getGeneratedImageBlob } = renderCard({ mimeType: 'image/png' })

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

    it('offers the original HEIC file, and a file card when it cannot be decoded', async () => {
        renderCard({ mimeType: 'image/heic' })

        const image = await screen.findByRole('img', { name: 'clip.mp4' })
        expect(screen.getByRole('link', { name: 'Download file' })).toHaveAttribute('download', 'clip.mp4')
        fireEvent.error(image)

        expect(await screen.findByRole('link', { name: /Download clip\.mp4/ })).toHaveAttribute('download', 'clip.mp4')
    })

    it('offers the file when the browser cannot play a video', async () => {
        renderCard({ mimeType: 'video/mp4' })
        fireEvent.click(screen.getByRole('button', { name: 'Load video' }))
        await waitFor(() => expect(document.querySelector('video')).not.toBeNull())
        fireEvent.error(document.querySelector('video')!)

        expect(screen.getByRole('link', { name: /Download clip\.mp4/ })).toHaveAttribute('download', 'clip.mp4')
    })
})
