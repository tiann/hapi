import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ImagePreview } from './ImagePreview'

const heicTo = vi.hoisted(() => vi.fn())
vi.mock('heic-to/csp', () => ({ heicTo }))

function renderGallery() {
    render(
        <>
            <ImagePreview src="/first.png" fileName="first.png" label="First image" fileSize={1536} />
            <ImagePreview src="/second.png" fileName="second.png" label="Second image" fileSize={2048} />
        </>
    )
}

describe('ImagePreview gallery navigation', () => {
    it('gates preview activation and forwards thumbnail loading behavior', () => {
        const onThumbnailLoad = vi.fn()
        const onThumbnailError = vi.fn()
        const { rerender } = render(
            <ImagePreview
                src="/gated.png"
                fileName="gated.png"
                label="Gated image"
                disabled
                loading="lazy"
                referrerPolicy="no-referrer"
                thumbnailProps={{ title: 'Image source title' }}
                onThumbnailLoad={onThumbnailLoad}
                onThumbnailError={onThumbnailError}
            />
        )

        const disabledTrigger = screen.getByRole('button', { name: /gated image/i })
        expect(disabledTrigger).toBeDisabled()
        expect(disabledTrigger).toHaveAttribute('title', 'Loading image')
        fireEvent.click(disabledTrigger)
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument()

        const thumbnail = within(disabledTrigger).getByRole('img', { name: 'Gated image' })
        expect(thumbnail).toHaveAttribute('loading', 'lazy')
        expect(thumbnail).toHaveAttribute('referrerpolicy', 'no-referrer')
        expect(thumbnail).toHaveAttribute('title', 'Image source title')
        fireEvent.load(thumbnail)
        fireEvent.error(thumbnail)
        expect(onThumbnailLoad).toHaveBeenCalledTimes(1)
        expect(onThumbnailError).toHaveBeenCalledTimes(1)

        rerender(
            <ImagePreview
                src="/gated.png"
                fileName="gated.png"
                label="Gated image"
                loading="lazy"
                referrerPolicy="no-referrer"
                thumbnailProps={{ title: 'Image source title' }}
                onThumbnailLoad={onThumbnailLoad}
                onThumbnailError={onThumbnailError}
            />
        )

        fireEvent.click(screen.getByRole('button', { name: /gated image/i }))
        const dialog = screen.getByRole('dialog', { name: 'Gated image' })
        expect(document.body.querySelector('[data-image-preview-viewer]')).toBe(dialog)
        expect(within(dialog).getByRole('img', { name: 'Gated image' }))
            .toHaveAttribute('referrerpolicy', 'no-referrer')
    })

    it.each(['mouse', 'touch', 'pen'])('keeps %s preview gestures out of the surrounding attachment drag handler', (pointerType) => {
        const onAttachmentPointerDown = vi.fn()
        render(
            <div onPointerDown={onAttachmentPointerDown}>
                <ImagePreview src="/photo.png" fileName="photo.png" label="Photo" />
            </div>
        )
        fireEvent.click(screen.getByTitle('Click to zoom'))
        const dialog = screen.getByRole('dialog')
        const image = within(dialog).getByRole('img', { name: 'Photo' })
        const canvas = image.parentElement!
        const setPointerCapture = vi.fn()
        Object.defineProperty(canvas, 'setPointerCapture', { value: setPointerCapture, configurable: true })
        const pointer = (type: string, x: number, y: number, buttons: number) => {
            const event = new Event(type, { bubbles: true, cancelable: true })
            Object.defineProperties(event, {
                pointerId: { value: 1 }, pointerType: { value: pointerType },
                button: { value: 0 }, buttons: { value: buttons },
                clientX: { value: x }, clientY: { value: y },
            })
            fireEvent(image, event)
        }

        pointer('pointerdown', 100, 100, 1)
        expect(setPointerCapture).toHaveBeenCalledWith(1)
        expect(onAttachmentPointerDown).not.toHaveBeenCalled()
        pointer('pointermove', 140, 120, 1)
        expect(image.style.transform).toContain('40px')
        pointer('pointerup', 140, 120, 0)
        const releasedTransform = image.style.transform
        pointer('pointermove', 180, 160, 0)
        expect(image.style.transform).toBe(releasedTransform)

        pointer('pointerdown', 180, 160, 1)
        pointer('pointermove', 200, 180, 1)
        pointer('pointercancel', 200, 180, 0)
        const cancelledTransform = image.style.transform
        pointer('pointermove', 240, 220, 0)
        expect(image.style.transform).toBe(cancelledTransform)

        fireEvent.pointerDown(within(dialog).getByTitle('Zoom in'))
        expect(onAttachmentPointerDown).not.toHaveBeenCalled()
        fireEvent.click(within(dialog).getByTitle('Zoom in'))
        expect(within(dialog).getByTitle('Reset zoom')).toHaveTextContent('125%')
    })

    it('navigates between rendered image previews with toolbar buttons', () => {
        renderGallery()

        fireEvent.click(screen.getByRole('button', { name: /first image/i }))

        const dialog = screen.getByRole('dialog', { name: 'First image' })
        expect(within(dialog).getAllByRole('button').map((button) => button.getAttribute('title'))).toEqual([
            'Close',
            'Zoom out',
            'Reset zoom',
            'Zoom in',
            'Previous image',
            'Next image',
        ])
        expect(within(dialog).getAllByRole('button')
            .map((button) => button.querySelector('svg')?.getAttribute('class'))
            .filter(Boolean)).toEqual([
            'h-4 w-4',
            'h-4 w-4',
            'h-4 w-4',
            'h-4 w-4',
            'h-4 w-4',
        ])
        expect(within(dialog).getByRole('button', { name: '100%' })).toHaveClass(
            'flex',
            'h-8',
            'items-center',
            'justify-center',
        )
        const image = within(dialog).getByRole('img', { name: 'First image' })
        Object.defineProperty(image, 'naturalWidth', { configurable: true, value: 1200 })
        Object.defineProperty(image, 'naturalHeight', { configurable: true, value: 700 })
        fireEvent.load(image)
        expect(image).toHaveClass('max-h-full', 'max-w-full')
        const desktopInfo = dialog.querySelector('[data-image-preview-info="desktop"]')
        expect(desktopInfo).not.toBeNull()
        expect(desktopInfo).toHaveClass('flex', 'flex-1', 'items-center', 'max-sm:hidden')
        expect(desktopInfo).toHaveTextContent('first.png')
        const mobileInfo = dialog.querySelector('[data-image-preview-info="mobile"]')
        expect(mobileInfo).not.toBeNull()
        expect(mobileInfo).toHaveClass('hidden', 'max-sm:flex', 'border-t')
        const imageMetadata = within(desktopInfo as HTMLElement).getByText('1200 × 700 px · 1.5 KB')
        expect(imageMetadata).toBeInTheDocument()
        expect(imageMetadata).toHaveClass('shrink-0', 'text-sm', 'text-white/60')
        expect(imageMetadata.parentElement).toHaveClass('items-center', 'text-sm')
        expect(imageMetadata.parentElement).toHaveAttribute('data-image-preview-info', 'desktop')
        expect(dialog).toHaveClass('fixed', 'inset-0', 'flex-col')
        expect(within(dialog).getByRole('button', { name: 'Zoom out' }).parentElement).toHaveAttribute('data-image-preview-controls', '')
        expect(within(dialog).getByRole('button', { name: 'Zoom out' }).parentElement).toHaveClass('max-sm:order-2', 'max-sm:gap-1')
        expect(within(dialog).getByText('1 / 2')).toBeInTheDocument()
        expect(within(dialog).getByRole('button', { name: 'Previous image' })).toBeDisabled()

        fireEvent.click(within(dialog).getByRole('button', { name: 'Next image' }))

        const nextDialog = screen.getByRole('dialog', { name: 'Second image' })
        const nextDesktopInfo = nextDialog.querySelector('[data-image-preview-info="desktop"]')
        expect(nextDesktopInfo).not.toBeNull()
        expect(nextDesktopInfo).toHaveTextContent('second.png')
        expect(nextDesktopInfo).toHaveTextContent('2 KB')
        expect(within(nextDialog).getByText('2 / 2')).toBeInTheDocument()
        expect(within(nextDialog).getByRole('img', { name: 'Second image' })).toHaveAttribute('src', '/second.png')
        expect(within(nextDialog).getByRole('button', { name: 'Next image' })).toBeDisabled()
    })

    it('supports left and right arrow keys', () => {
        renderGallery()

        fireEvent.click(screen.getByRole('button', { name: /first image/i }))
        fireEvent.keyDown(window, { key: 'ArrowRight' })
        expect(screen.getByRole('dialog', { name: 'Second image' })).toBeInTheDocument()

        fireEvent.keyDown(window, { key: 'ArrowLeft' })
        expect(screen.getByRole('dialog', { name: 'First image' })).toBeInTheDocument()
    })

    it('leaves modified zoom keys to the browser', () => {
        renderGallery()
        fireEvent.click(screen.getByRole('button', { name: /first image/i }))
        const reset = within(screen.getByRole('dialog')).getByTitle('Reset zoom')

        fireEvent.keyDown(window, { key: '+' })
        expect(reset).toHaveTextContent('125%')
        fireEvent.keyDown(window, { key: '+', ctrlKey: true })
        fireEvent.keyDown(window, { key: '0', metaKey: true })
        expect(reset).toHaveTextContent('125%')
    })

    it('keeps named galleries separate from ungrouped previews', () => {
        render(
            <>
                <ImagePreview src="/sent.png" fileName="sent.png" label="Sent image" />
                <ImagePreview src="/draft-one.png" fileName="draft-one.png" label="First draft" galleryId="composer-attachments" />
                <ImagePreview src="/draft-two.png" fileName="draft-two.png" label="Second draft" galleryId="composer-attachments" />
            </>
        )

        fireEvent.click(screen.getByRole('button', { name: /first draft/i }))

        const dialog = screen.getByRole('dialog', { name: 'First draft' })
        expect(within(dialog).getByText('1 / 2')).toBeInTheDocument()
        fireEvent.click(within(dialog).getByRole('button', { name: 'Next image' }))
        expect(screen.getByRole('dialog', { name: 'Second draft' })).toBeInTheDocument()
        expect(within(screen.getByRole('dialog')).queryByRole('img', { name: 'Sent image' })).not.toBeInTheDocument()
    })

    it('exposes trigger pointer and context-menu hooks for sortable image attachments', () => {
        const onTriggerPointerDown = vi.fn()
        const onTriggerContextMenu = vi.fn()
        const onTriggerClick = vi.fn()

        render(
            <ImagePreview
                src="/drag.png"
                fileName="drag.png"
                label="Drag image"
                onTriggerPointerDown={onTriggerPointerDown}
                onTriggerContextMenu={onTriggerContextMenu}
                onTriggerClick={onTriggerClick}
            />
        )

        const trigger = screen.getByRole('button', { name: /drag image/i })
        fireEvent.pointerDown(trigger)
        fireEvent.contextMenu(trigger)
        fireEvent.click(trigger)

        expect(onTriggerPointerDown).toHaveBeenCalledTimes(1)
        expect(onTriggerContextMenu).toHaveBeenCalledTimes(1)
        expect(onTriggerClick).toHaveBeenCalledTimes(1)
        expect(screen.getByRole('dialog', { name: 'Drag image' })).toBeInTheDocument()
    })
})

describe('ImagePreview HEIC fallback', () => {
    // Conversions are cached by source, so every case uses its own bytes.
    const heicSource = (id: string) => `data:image/heic;base64,${btoa(`\0\0\0\x18ftypheic\0\0\0\0mif1heic${id}`)}`

    it('converts a HEIC image the browser cannot decode, and reports only a failed conversion', async () => {
        const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:converted')
        const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
        heicTo.mockResolvedValueOnce(new Blob(['jpeg'], { type: 'image/jpeg' }))
        const onThumbnailError = vi.fn()
        const view = render(<ImagePreview src={heicSource('a')} fileName="a.heic" label="Photo" onThumbnailError={onThumbnailError} />)

        fireEvent.error(screen.getByRole('img', { name: 'Photo' }))
        await waitFor(() => expect(screen.getByRole('img', { name: 'Photo' })).toHaveAttribute('src', 'blob:converted'))
        expect(onThumbnailError).not.toHaveBeenCalled()
        view.unmount()
        expect(revokeObjectURL).toHaveBeenCalledWith('blob:converted')

        heicTo.mockRejectedValueOnce(new Error('corrupt'))
        render(<ImagePreview src={heicSource('b')} fileName="b.heic" label="Broken" onThumbnailError={onThumbnailError} />)
        fireEvent.error(screen.getByRole('img', { name: 'Broken' }))
        await waitFor(() => expect(onThumbnailError).toHaveBeenCalledTimes(1))
        createObjectURL.mockRestore()
        revokeObjectURL.mockRestore()
    })

    it('reuses a finished conversion when the open gallery reaches that image', async () => {
        const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:converted')
        const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
        heicTo.mockReset().mockResolvedValue(new Blob(['jpeg'], { type: 'image/jpeg' }))
        render(
            <>
                <ImagePreview src="/first.png" fileName="first.png" label="First" />
                <ImagePreview src={heicSource('c')} fileName="c.heic" label="Second" />
            </>
        )

        const thumbnail = screen.getByRole('img', { name: 'Second' })
        fireEvent.click(screen.getByRole('button', { name: /first/i }))
        fireEvent.error(thumbnail)
        await waitFor(() => expect(thumbnail).toHaveAttribute('src', 'blob:converted'))

        fireEvent.click(screen.getByRole('button', { name: 'Next image' }))
        const fullscreen = within(screen.getByRole('dialog')).getByRole('img', { name: 'Second' })
        fireEvent.error(fullscreen)
        await waitFor(() => expect(fullscreen).toHaveAttribute('src', 'blob:converted'))
        expect(heicTo).toHaveBeenCalledTimes(1)
        createObjectURL.mockRestore()
        revokeObjectURL.mockRestore()
    })

    it('keeps every running conversion shared, however many there are', async () => {
        const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:converted')
        const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
        let finish: (blob: Blob) => void = () => {}
        const decoded = new Promise<Blob>((resolve) => { finish = resolve })
        heicTo.mockReset().mockReturnValue(decoded)
        const names = Array.from({ length: 10 }, (_, index) => `many-${index}`)
        render(<>{names.map((name) => <ImagePreview key={name} src={heicSource(name)} fileName={name} label={name} />)}</>)

        const first = screen.getByRole('img', { name: 'many-0' })
        // Start one at a time: Vitest resolves concurrent dynamic imports to the real module.
        for (const [index, name] of names.entries()) {
            fireEvent.error(screen.getByRole('img', { name }))
            await waitFor(() => expect(heicTo).toHaveBeenCalledTimes(index + 1))
        }
        fireEvent.click(screen.getByRole('button', { name: /many-0/ }))
        const fullscreen = within(screen.getByRole('dialog')).getByRole('img', { name: 'many-0' })
        fireEvent.error(fullscreen)
        finish(new Blob(['jpeg'], { type: 'image/jpeg' }))
        await waitFor(() => expect(fullscreen).toHaveAttribute('src', 'blob:converted'))
        expect(first).toHaveAttribute('src', 'blob:converted')
        expect(heicTo).toHaveBeenCalledTimes(names.length)
        createObjectURL.mockRestore()
        revokeObjectURL.mockRestore()
    })

    it('releases every converted URL when the viewer closes, even after leaving an image mid-conversion', async () => {
        let created = 0
        const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:converted-${created++}`)
        const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
        let finish: (blob: Blob) => void = () => {}
        heicTo.mockReset().mockReturnValue(new Promise<Blob>((resolve) => { finish = resolve }))
        render(
            <>
                <ImagePreview src={heicSource('leave')} fileName="leave.heic" label="Leave" />
                <ImagePreview src="/other.png" fileName="other.png" label="Other" />
            </>
        )

        fireEvent.click(screen.getByRole('button', { name: /leave/i }))
        const dialog = within(screen.getByRole('dialog'))
        fireEvent.error(dialog.getByRole('img', { name: 'Leave' }))
        await waitFor(() => expect(heicTo).toHaveBeenCalledTimes(1))
        fireEvent.click(screen.getByRole('button', { name: 'Next image' }))
        fireEvent.click(screen.getByRole('button', { name: 'Previous image' }))
        fireEvent.error(dialog.getByRole('img', { name: 'Leave' }))
        finish(new Blob(['jpeg'], { type: 'image/jpeg' }))
        await waitFor(() => expect(dialog.getByRole('img', { name: 'Leave' })).toHaveAttribute('src', expect.stringContaining('blob:converted')))

        fireEvent.click(screen.getByTitle('Close'))
        const urls = createObjectURL.mock.results.map((result) => result.value)
        expect(revokeObjectURL.mock.calls.map(([url]) => url)).toEqual(urls)
        createObjectURL.mockRestore()
        revokeObjectURL.mockRestore()
    })

    it('shows a converted image again after navigating away and back', async () => {
        let created = 0
        const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:converted-${created++}`)
        const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
        heicTo.mockReset().mockResolvedValue(new Blob(['jpeg'], { type: 'image/jpeg' }))
        const src = heicSource('return')
        render(
            <>
                <ImagePreview src={src} fileName="return.heic" label="Return" />
                <ImagePreview src="/other.png" fileName="other.png" label="Other" />
            </>
        )

        fireEvent.click(screen.getByRole('button', { name: /return/i }))
        const dialog = within(screen.getByRole('dialog'))
        const shown = () => dialog.getByRole('img', { name: 'Return' })
        fireEvent.error(shown())
        await waitFor(() => expect(shown()).toHaveAttribute('src', 'blob:converted-0'))

        fireEvent.click(screen.getByRole('button', { name: 'Next image' }))
        fireEvent.click(screen.getByRole('button', { name: 'Previous image' }))
        expect(shown()).toHaveAttribute('src', src)
        fireEvent.error(shown())
        await waitFor(() => expect(shown()).toHaveAttribute('src', 'blob:converted-1'))
        expect(heicTo).toHaveBeenCalledTimes(1)
        createObjectURL.mockRestore()
        revokeObjectURL.mockRestore()
    })

    it('does not read an oversized file into memory', async () => {
        const arrayBuffer = vi.fn()
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
            headers: new Headers({ 'content-length': String(26 * 1024 * 1024) }), arrayBuffer
        } as unknown as Response)
        const onThumbnailError = vi.fn()
        render(<ImagePreview src="blob:huge" fileName="huge.heic" label="Huge" onThumbnailError={onThumbnailError} />)

        fireEvent.error(screen.getByRole('img', { name: 'Huge' }))
        await waitFor(() => expect(onThumbnailError).toHaveBeenCalledTimes(1))
        expect(arrayBuffer).not.toHaveBeenCalled()
        fetchSpy.mockRestore()
    })
})
