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

it('can retry with a new URL after playback or the hub connection fails', async () => {
    const api = { getSessionMediaUrl: vi.fn()
        .mockResolvedValueOnce({ success: true, url: '/api/media/old', size: 10 })
        .mockRejectedValueOnce(new Error('Hub is offline'))
        .mockResolvedValue({ success: true, url: '/api/media/new', size: 10 }) }
    const { container } = render(
        <QueryClientProvider client={new QueryClient()}>
            <I18nProvider>
                <SessionMedia api={api as never} sessionId="s1" path="clip.mp4" fileName="clip.mp4" />
            </I18nProvider>
        </QueryClientProvider>
    )
    const player = () => container.querySelector('video')
    await waitFor(() => expect(player()).not.toBeNull())
    fireEvent.error(player()!)
    await screen.findByText('This file is not available right now.')
    fireEvent.click(screen.getByRole('button'))
    await waitFor(() => expect(player()?.getAttribute('src')).toBe('/api/media/new'))

    fireEvent.error(player()!)
    await waitFor(() => expect(screen.getByRole('button')).toBeEnabled())
    expect(screen.getByRole('link').getAttribute('href')).toContain('/api/media/new')
    fireEvent.click(screen.getByRole('button'))
    await waitFor(() => expect(player()).not.toBeNull())
})

it('falls back to the file card when an image preview cannot be decoded', async () => {
    render(<MessageAttachments attachments={[{
        id: 'heic', filename: 'photo.heic', mimeType: 'image/heic', size: 2048, path: '/uploads/photo.heic',
        previewUrl: 'data:image/heic;base64,Y29ycnVwdA=='
    }]} />)

    fireEvent.error(screen.getByRole('img', { name: 'photo.heic' }))

    expect(await screen.findByText('2.0 KB')).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByRole('img', { name: 'photo.heic' })).not.toBeInTheDocument())
})

it('opens a HEIC photo that is too large for an inline preview', async () => {
    render(
        <QueryClientProvider client={new QueryClient()}>
            <I18nProvider>
                <MessageAttachments attachments={[
                    { id: 'big', filename: 'big.heic', mimeType: 'image/heic', size: 6 * 1024 * 1024, path: '/tmp/hapi-blobs/s1-x/big.heic' }
                ]} />
            </I18nProvider>
        </QueryClientProvider>
    )
    fireEvent.click(screen.getByRole('button', { name: 'big.heic' }))

    expect(await screen.findByRole('img', { name: 'big.heic' })).toHaveAttribute('src', '/api/media/token')
})
