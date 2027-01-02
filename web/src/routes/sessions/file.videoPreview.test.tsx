import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@/lib/i18n-context'
import { queryKeys } from '@/lib/query-keys'
import { encodeBase64 } from '@/lib/utils'
import FilePage from './file'

const readSessionFileMock = vi.hoisted(() => vi.fn())
const fakeMp4Base64 = 'AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDE='
const videoPath = 'demo/clip.mp4'
const MAX_VIDEO_PREVIEW_BYTES = 10 * 1024 * 1024
const MAX_VIDEO_DOWNLOAD_BYTES = 35 * 1024 * 1024

vi.mock('@tanstack/react-router', () => ({
    useParams: () => ({ sessionId: 'session-1' }),
    useSearch: () => ({ path: encodeBase64(videoPath), staged: undefined })
}))

vi.mock('@/lib/app-context', () => ({
    useAppContext: () => ({
        api: {
            getGitDiffFile: async () => ({ success: true, stdout: '' }),
            readSessionFile: readSessionFileMock
        }
    })
}))

vi.mock('@/hooks/useAppGoBack', () => ({ useAppGoBack: () => vi.fn() }))

vi.mock('@/lib/shiki', () => ({
    langAlias: {},
    useShikiHighlighter: (content: string) => content
}))

function renderPage() {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const result = render(
        <QueryClientProvider client={queryClient}>
            <I18nProvider>
                <FilePage />
            </I18nProvider>
        </QueryClientProvider>
    )
    return { ...result, queryClient }
}

describe('FilePage video preview', () => {
    beforeEach(() => {
        readSessionFileMock.mockReset()
        readSessionFileMock.mockResolvedValue({
            success: true,
            content: fakeMp4Base64,
            size: 128
        })
        window.localStorage.clear()
    })

    it('uses a bounded read with a separate cache key and renders an inline playsInline video player', async () => {
        const { queryClient } = renderPage()

        const video = await waitFor(() => screen.getByTestId('video-preview'))
        expect(readSessionFileMock).toHaveBeenCalledWith('session-1', videoPath, MAX_VIDEO_PREVIEW_BYTES)
        expect(queryClient.getQueryData(queryKeys.sessionFile('session-1', videoPath))).toBeUndefined()
        expect(queryClient.getQueryData([...queryKeys.sessionFile('session-1', videoPath), 'video-preview', MAX_VIDEO_PREVIEW_BYTES])).toBeDefined()
        expect(video.tagName).toBe('VIDEO')
        expect(video.getAttribute('src')).toBe(`data:video/mp4;base64,${fakeMp4Base64}`)
        expect(video).toHaveAttribute('controls')
        expect(video).toHaveAttribute('playsinline')
        expect(video).toHaveAttribute('aria-label', 'clip.mp4')
        expect(screen.queryByText(/binary/i)).toBeNull()
    })

    it('shows a fallback with download action when the browser cannot decode the video', async () => {
        renderPage()

        const video = await waitFor(() => screen.getByTestId('video-preview'))
        fireEvent.error(video)

        const fallback = await waitFor(() => screen.getByTestId('video-preview-error'))
        expect(fallback).toHaveTextContent('This video format cannot be played in this browser.')
        expect(fallback.querySelector('button')).not.toBeNull()
    })

    it('shows a clear size-limit message with a bounded on-demand download action for a 30 MiB video', async () => {
        readSessionFileMock
            .mockResolvedValueOnce({
                success: false,
                error: 'File too large',
                reason: 'too-large',
                size: 30 * 1024 * 1024
            })
            .mockResolvedValueOnce({
                success: false,
                error: 'File too large',
                reason: 'too-large',
                size: 40 * 1024 * 1024
            })
        renderPage()

        const box = await waitFor(() => screen.getByTestId('video-too-large'))
        expect(box).toHaveTextContent('Video is too large to preview inline (limit 10 MiB).')
        const button = box.querySelector('button')
        expect(button).not.toBeNull()
        fireEvent.click(button!)

        await waitFor(() => {
            expect(readSessionFileMock).toHaveBeenLastCalledWith('session-1', videoPath, MAX_VIDEO_DOWNLOAD_BYTES)
        })
        expect(screen.queryByTestId('video-preview')).toBeNull()
    })

    it('hides the download button when a video exceeds the 35 MiB safe transfer bound', async () => {
        readSessionFileMock.mockResolvedValue({
            success: false,
            error: 'File too large',
            reason: 'too-large',
            size: 40 * 1024 * 1024
        })
        renderPage()

        const box = await waitFor(() => screen.getByTestId('video-too-large'))
        expect(box).toHaveTextContent('Video is too large to preview inline (limit 10 MiB).')
        expect(box.querySelector('button')).toBeNull()
        expect(screen.queryByTestId('video-preview')).toBeNull()
    })
})
