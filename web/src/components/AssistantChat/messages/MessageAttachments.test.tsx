import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'
import { SessionMedia } from '@/components/SessionMedia'
import { MessageAttachments } from './MessageAttachments'

const getSessionMediaUrl = vi.fn(async () => ({ success: true, url: '/api/media/token', size: 10 }))
vi.mock('@/components/AssistantChat/context', () => ({
    useHappyChatContext: () => ({ api: { getSessionMediaUrl }, sessionId: 's1' })
}))

afterEach(cleanup)

it('loads an uploaded video only after it is opened, and offers a download when it cannot play', async () => {
    const { container } = render(
        <QueryClientProvider client={new QueryClient()}>
            <I18nProvider>
                <MessageAttachments attachments={[
                    { id: '1', filename: 'clip.mov', mimeType: 'video/quicktime', size: 10, path: '/tmp/hapi-blobs/s1-x/clip.mov' },
                    { id: '2', filename: 'data.zip', mimeType: 'application/zip', size: 10, path: '/tmp/hapi-blobs/s1-x/data.zip' }
                ]} />
            </I18nProvider>
        </QueryClientProvider>
    )
    expect(getSessionMediaUrl).not.toHaveBeenCalled()
    expect(screen.getAllByRole('button')).toHaveLength(1)

    fireEvent.click(screen.getByRole('button', { name: /clip\.mov/ }))
    await waitFor(() => expect(container.querySelector('video')?.getAttribute('src')).toBe('/api/media/token'))
    expect(getSessionMediaUrl).toHaveBeenCalledWith('s1', '/tmp/hapi-blobs/s1-x/clip.mov', undefined)

    fireEvent.error(container.querySelector('video')!)
    await waitFor(() => expect(container.querySelector('video')).toBeNull())
    expect(screen.getByRole('link').getAttribute('href')).toBe('/api/media/token?download=clip.mov')
})

it('continues at the same position with a new URL after the first one expired', async () => {
    const client = new QueryClient()
    const api = { getSessionMediaUrl: vi.fn()
        .mockResolvedValueOnce({ success: true, url: '/api/media/old', size: 10 })
        .mockResolvedValue({ success: true, url: '/api/media/new', size: 10 }) }
    const { container } = render(
        <QueryClientProvider client={client}>
            <I18nProvider>
                <SessionMedia api={api as never} sessionId="s1" path="clip.mp4" fileName="clip.mp4" />
            </I18nProvider>
        </QueryClientProvider>
    )
    await waitFor(() => expect(container.querySelector('video')).not.toBeNull())
    const video = container.querySelector('video')!
    fireEvent.loadedMetadata(video)
    expect(video.getAttribute('src')).toBe('/api/media/old')

    // The tab was in the background, so nothing renewed the URL before the seek failed.
    const now = Date.now()
    vi.spyOn(Date, 'now').mockReturnValue(now + 5 * 60 * 60 * 1000)
    video.currentTime = 33
    fireEvent.error(video)
    await waitFor(() => expect(video.getAttribute('src')).toBe('/api/media/new'))
    expect(screen.getByRole('link').getAttribute('href')).toContain('/api/media/new')
    vi.restoreAllMocks()
    video.currentTime = 0
    fireEvent.loadedMetadata(video)
    expect(video.currentTime).toBe(33)
})

it('offers a retry when the file becomes unavailable while the player is open', async () => {
    const api = { getSessionMediaUrl: vi.fn()
        .mockResolvedValueOnce({ success: true, url: '/api/media/token', size: 10 })
        .mockResolvedValueOnce({ success: false, error: 'Session is offline' })
        .mockResolvedValue({ success: true, url: '/api/media/new', size: 10 }) }
    const { container } = render(
        <QueryClientProvider client={new QueryClient()}>
            <I18nProvider>
                <SessionMedia api={api as never} sessionId="s1" path="clip.mp4" fileName="clip.mp4" />
            </I18nProvider>
        </QueryClientProvider>
    )
    await waitFor(() => expect(container.querySelector('video')).not.toBeNull())
    container.querySelector('video')!.currentTime = 12
    fireEvent.error(container.querySelector('video')!)
    await screen.findByText('This file is no longer available.')
    expect(screen.queryByRole('link')).toBeNull()

    fireEvent.click(screen.getByRole('button'))
    await waitFor(() => expect(container.querySelector('video')?.getAttribute('src')).toBe('/api/media/new'))
    const video = container.querySelector('video')!
    fireEvent.loadedMetadata(video)
    expect(video.currentTime).toBe(12)
})
