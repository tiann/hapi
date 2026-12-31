import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'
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
    expect(getSessionMediaUrl).toHaveBeenCalledWith('s1', '/tmp/hapi-blobs/s1-x/clip.mov')

    fireEvent.error(container.querySelector('video')!)
    expect(container.querySelector('video')).toBeNull()
    expect(screen.getByRole('link').getAttribute('href')).toBe('/api/media/token?download=clip.mov')
})
