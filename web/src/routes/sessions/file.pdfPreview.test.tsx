import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@/lib/i18n-context'
import { encodeBase64 } from '@/lib/utils'
import FilePage from './file'

const readSessionFileMock = vi.hoisted(() => vi.fn())
const route = vi.hoisted(() => ({ path: '', blob: '1111111' }))

vi.mock('@tanstack/react-router', () => ({
    useParams: () => ({ sessionId: 'session-1' }),
    useSearch: () => ({ path: encodeBase64(route.path), staged: undefined })
}))

vi.mock('@/lib/app-context', () => ({
    useAppContext: () => ({
        api: {
            getGitDiffFile: async (_sessionId: string, path: string) => ({
                success: true,
                stdout: route.blob === '' ? '' : path === 'docs/report.pdf'
                    ? `index 0000000..${route.blob}\nBinary files a/${path} and b/${path} differ`
                    : '@@ -1 +1 @@\n-old line\n+new line'
            }),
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
    const page = () => (
        <QueryClientProvider client={queryClient}>
            <I18nProvider>
                <FilePage />
            </I18nProvider>
        </QueryClientProvider>
    )
    const { rerender } = render(page())
    return {
        refetch: () => queryClient.refetchQueries(),
        openFile: (path: string) => {
            route.path = path
            rerender(page())
        }
    }
}

describe('FilePage PDF preview', () => {
    beforeEach(() => {
        window.localStorage.clear()
        route.path = 'docs/report.pdf'
        route.blob = '1111111'
    })

    afterEach(() => {
        Reflect.deleteProperty(navigator, 'pdfViewerEnabled')
    })

    it('shows a PDF in the browser viewer even when the file has a diff', async () => {
        readSessionFileMock.mockResolvedValue({ success: true, content: btoa('%PDF-1.7\n\0\xff') })
        renderPage()

        const frame = await screen.findByTitle('report.pdf')
        expect(frame.tagName).toBe('IFRAME')
        const href = screen.getByRole('link', { name: 'Open in new window' }).getAttribute('href')
        expect(href).toMatch(/^blob:/)
        expect(frame).toHaveAttribute('src', `${href}#navpanes=0`)
    })

    it('offers only the link when the browser has no inline PDF viewer', async () => {
        Object.defineProperty(navigator, 'pdfViewerEnabled', { configurable: true, value: false })
        readSessionFileMock.mockResolvedValue({ success: true, content: btoa('%PDF-1.7\n\0\xff') })
        renderPage()

        await screen.findByRole('link', { name: 'Open in new window' })
        expect(document.querySelector('iframe')).toBeNull()
    })

    it('does not reuse the viewer of the previous PDF, whose URL is revoked', async () => {
        readSessionFileMock.mockImplementation(async (_sessionId: string, path: string) => ({
            success: true,
            content: btoa(`%PDF-1.7\n${path}`)
        }))
        const { openFile } = renderPage()
        await screen.findByTitle('report.pdf')
        openFile('docs/other.pdf')
        const previousFrame = await screen.findByTitle('other.pdf')

        // Already cached, so no loading state comes between the two viewers.
        openFile('docs/report.pdf')

        expect(await screen.findByTitle('report.pdf')).not.toBe(previousFrame)
    })

    it('returns to the diff view for the next file', async () => {
        readSessionFileMock.mockResolvedValue({ success: true, content: btoa('%PDF-1.7') })
        const { openFile } = renderPage()
        await screen.findByTitle('report.pdf')

        openFile('docs/notes.txt')

        expect(await screen.findByText('+new line')).toBeInTheDocument()
    })

    it('stays on the diff the reader chose when the PDF changes', async () => {
        readSessionFileMock.mockResolvedValue({ success: true, content: btoa('%PDF-1.7\none') })
        const { refetch } = renderPage()
        await screen.findByTitle('report.pdf')
        fireEvent.click(screen.getByRole('button', { name: 'Diff' }))
        readSessionFileMock.mockResolvedValue({ success: true, content: btoa('%PDF-1.7\ntwo') })
        route.blob = '2222222'

        await act(refetch)

        expect(await screen.findByText(/2222222$/)).toBeInTheDocument()
        expect(screen.queryByTitle('report.pdf')).toBeNull()
    })

    it('returns to the PDF when its diff is gone', async () => {
        readSessionFileMock.mockResolvedValue({ success: true, content: btoa('%PDF-1.7') })
        const { refetch } = renderPage()
        await screen.findByTitle('report.pdf')
        fireEvent.click(screen.getByRole('button', { name: 'Diff' }))
        route.blob = ''

        await act(refetch)

        expect(await screen.findByTitle('report.pdf')).toBeInTheDocument()
    })

    it('keeps the diff first for text that only has a .pdf name', async () => {
        route.path = 'docs/text.pdf'
        readSessionFileMock.mockResolvedValue({ success: true, content: btoa('plain text') })
        renderPage()

        expect(await screen.findByText('+new line')).toBeInTheDocument()
        expect(screen.queryByText('plain text')).toBeNull()
    })

    it('does not open other content as a PDF', async () => {
        readSessionFileMock.mockResolvedValue({ success: true, content: btoa('<script>alert(1)</script>') })
        renderPage()

        // Without a PDF signature the page starts from the diff, like any other file.
        await screen.findByText(/^Binary files/)
        fireEvent.click(screen.getByRole('button', { name: 'File' }))
        await waitFor(() => {
            expect(screen.getByText('<script>alert(1)</script>')).toBeInTheDocument()
        })
        expect(document.querySelector('iframe')).toBeNull()
    })
})
