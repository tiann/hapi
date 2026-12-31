import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { expect, it } from 'vitest'
import { MessageAttachments } from './MessageAttachments'

it('falls back to the file card when an image preview cannot be decoded', async () => {
    render(<MessageAttachments attachments={[{
        id: 'heic', filename: 'photo.heic', mimeType: 'image/heic', size: 2048, path: '/uploads/photo.heic',
        previewUrl: 'data:image/heic;base64,Y29ycnVwdA=='
    }]} />)

    fireEvent.error(screen.getByRole('img', { name: 'photo.heic' }))

    expect(await screen.findByText('2.0 KB')).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByRole('img', { name: 'photo.heic' })).not.toBeInTheDocument())
})
