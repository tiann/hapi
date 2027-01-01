import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@/lib/i18n-context'
import { encodeBase64 } from '@/lib/utils'
import FilePage from './file'

const readSessionFileMock = vi.hoisted(() => vi.fn())
const fakeMp4Base64 = 'AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDE='

vi.mock('@tanstack/react-router', () => ({
    useParams: () => ({ sessionId: 'session-1' }),
    useSearch: () => ({ path: encodeBase64('demo/clip.mp4'), staged: undefined })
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
    return render(
        <QueryClientProvider client={queryClient}>
            <I18nProvider>
                <FilePage />
            </I18nProvider>
        </QueryClientProvider>
    )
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

    it('renders supported video files with an inline video player instead of the binary fallback', async () => {
        renderPage()

        const video = await waitFor(() => screen.getByTestId('video-preview'))
        expect(video.tagName).toBe('VIDEO')
        expect(video.getAttribute('src')).toBe(`data:video/mp4;base64,${fakeMp4Base64}`)
        expect(video).toHaveAttribute('controls')
        expect(video).toHaveAttribute('aria-label', 'clip.mp4')
        expect(screen.queryByText(/binary/i)).toBeNull()
    })
})
