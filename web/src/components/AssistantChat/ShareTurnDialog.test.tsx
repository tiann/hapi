import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'
import { ShareTurnDialog, inlineBlobImageSources } from './ShareTurnDialog'

vi.mock('html2canvas-pro', () => ({
    default: vi.fn(async () => {
        const canvas = document.createElement('canvas')
        Object.defineProperty(canvas, 'toBlob', {
            value: (callback: BlobCallback) => callback(new Blob(['png'], { type: 'image/png' })),
        })
        return canvas
    }),
}))

const snapshots = [{
    html: '<div><div data-hapi-collapsible="true" class="max-h-60 overflow-hidden">long prompt</div></div>',
    text: 'long prompt',
    role: 'user' as const,
}, {
    html: `
        <div data-hapi-message-role="assistant">
            <div data-hapi-generated-media-id="generated-1" data-hapi-generated-media-file-name="fixture.zip">
                <button type="button" data-hapi-generated-media-download="true">Prepare download</button>
            </div>
        </div>
    `,
    text: 'Prepare download',
    role: 'assistant' as const,
}]

function renderDialog(getGeneratedMediaBlob: (imageId: string) => Promise<Blob>, isOpen = true) {
    return render(
        <I18nProvider>
            <ShareTurnDialog
                isOpen={isOpen}
                title="Generated file fixture"
                metadataItems={[]}
                sourceSnapshots={snapshots}
                getGeneratedMediaBlob={getGeneratedMediaBlob}
                onClose={vi.fn()}
            />
        </I18nProvider>
    )
}

afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
})

describe('ShareTurnDialog', () => {
    it('gives the icon-only Agent metadata an accessible name', () => {
        render(
            <I18nProvider>
                <ShareTurnDialog
                    isOpen={true}
                    title="Shared turn"
                    metadataItems={[{
                        key: 'agent',
                        text: 'codex',
                        flavor: 'codex',
                        showIcon: true,
                        showText: false,
                    }]}
                    sourceSnapshots={[]}
                    onClose={vi.fn()}
                />
            </I18nProvider>
        )

        expect(screen.getByRole('img', { name: 'codex' })).toBeInTheDocument()
    })

    it('surfaces a metadata item title as a hover tooltip', () => {
        render(
            <I18nProvider>
                <ShareTurnDialog
                    isOpen={true}
                    title="Shared turn"
                    metadataItems={[{
                        key: 'lastActive',
                        text: '2 minutes ago',
                        title: '2026-12-20 10:00:00',
                    }]}
                    sourceSnapshots={[]}
                    onClose={vi.fn()}
                />
            </I18nProvider>
        )

        expect(screen.getByText('2 minutes ago')).toHaveAttribute('title', '2026-12-20 10:00:00')
    })
})

describe('ShareTurnDialog generated-file lifecycle', () => {
    it('ignores a generated-file response after the preview closes', async () => {
        let resolveBlob: ((blob: Blob) => void) | undefined
        const getGeneratedMediaBlob = vi.fn(() => new Promise<Blob>((resolve) => {
            resolveBlob = resolve
        }))
        const createObjectUrl = vi.spyOn(URL, 'createObjectURL')
        const anchorClick = vi.spyOn(HTMLAnchorElement.prototype, 'click')
        const view = renderDialog(getGeneratedMediaBlob)

        expect((await screen.findByText('long prompt')).className).toBe('')
        fireEvent.click(await screen.findByRole('button', { name: 'Prepare download' }))
        await waitFor(() => expect(getGeneratedMediaBlob).toHaveBeenCalledWith('generated-1'))

        view.rerender(
            <I18nProvider>
                <ShareTurnDialog
                    isOpen={false}
                    title="Generated file fixture"
                    metadataItems={[]}
                    sourceSnapshots={snapshots}
                    getGeneratedMediaBlob={getGeneratedMediaBlob}
                    onClose={vi.fn()}
                />
            </I18nProvider>
        )

        await act(async () => {
            resolveBlob?.(new Blob(['file'], { type: 'application/zip' }))
            await Promise.resolve()
            await Promise.resolve()
        })

        expect(createObjectUrl).not.toHaveBeenCalled()
        expect(anchorClick).not.toHaveBeenCalled()
    })
})

describe('inlineBlobImageSources', () => {
    it('replaces blob sources with data URLs and reuses duplicate conversions', async () => {
        const root = document.createElement('div')
        root.innerHTML = `
            <img src="blob:http://localhost/generated-image" srcset="blob:http://localhost/generated-image 1x" alt="First generated image">
            <img src="blob:http://localhost/generated-image" alt="Second generated image">
            <img src="data:image/png;base64,existing" alt="Existing data image">
        `
        const fetchMock = vi.fn(async () => new Response(new Blob(['image'], { type: 'image/png' })))
        vi.stubGlobal('fetch', fetchMock)
        vi.stubGlobal('FileReader', class {
            result: string | ArrayBuffer | null = null
            onload: ((this: FileReader, event: ProgressEvent<FileReader>) => void) | null = null
            onerror: ((this: FileReader, event: ProgressEvent<FileReader>) => void) | null = null

            readAsDataURL() {
                this.result = 'data:image/png;base64,aW1hZ2U='
                this.onload?.call(this as unknown as FileReader, new ProgressEvent('load'))
            }
        })

        await inlineBlobImageSources(root)

        const images = Array.from(root.querySelectorAll('img'))
        expect(fetchMock).toHaveBeenCalledTimes(1)
        expect(images[0].src).toBe('data:image/png;base64,aW1hZ2U=')
        expect(images[0].hasAttribute('srcset')).toBe(false)
        expect(images[1].src).toBe('data:image/png;base64,aW1hZ2U=')
        expect(images[2].src).toBe('data:image/png;base64,existing')
    })

    it('keeps the original blob source when inlining fails', async () => {
        const root = document.createElement('div')
        root.innerHTML = '<img src="blob:http://localhost/generated-image" alt="Generated image">'
        vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 404 })))

        await inlineBlobImageSources(root)

        expect(root.querySelector('img')?.src).toBe('blob:http://localhost/generated-image')
    })
})
