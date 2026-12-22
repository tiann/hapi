import { describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { ApiError, type ApiClient } from '@/api/client'
import { MarkdownRenderer } from '@/components/MarkdownRenderer'
import { HappyChatProvider, type HappyChatContextValue } from '@/components/AssistantChat/context'
import { I18nProvider } from '@/lib/i18n-context'
import { encodeBase64 } from '@/lib/utils'
import { MAX_MARKDOWN_IMAGE_BYTES } from '@/lib/markdown-file-assets'
import { ja } from '@/lib/locales'
import { ChatMarkdownImage } from './markdown-image'

function chatValue(api: ApiClient, metadataPath: string | null = '/home/ada/coding/hapi'): HappyChatContextValue {
    return {
        api,
        sessionId: 'session-1',
        metadata: metadataPath ? { path: metadataPath, host: 'local' } : null,
        terminalToolDisplayMode: 'compact',
        showSessionSummaryInChat: false,
        disabled: false,
        onRefresh: () => {},
        hasMoreMessages: false,
        isSyncingTail: false,
        isLoadingMoreMessages: false,
        loadOlderMessagesPreservingScroll: async () => 'loaded',
    }
}

function renderImage(props: {
    src: string
    alt: string
    api?: ApiClient
    metadataPath?: string | null
    onLoad?: React.ReactEventHandler<HTMLImageElement>
    onError?: React.ReactEventHandler<HTMLImageElement>
}) {
    const api = props.api ?? ({ readSessionFile: vi.fn() } as unknown as ApiClient)
    return render(
        <I18nProvider>
            <HappyChatProvider value={chatValue(api, props.metadataPath)}>
                <ChatMarkdownImage src={props.src} alt={props.alt} onLoad={props.onLoad} onError={props.onError} />
            </HappyChatProvider>
        </I18nProvider>
    )
}

describe('ChatMarkdownImage', () => {
    it('loads a relative workspace image through the authenticated session API', async () => {
        const readSessionFile = vi.fn(async () => ({
            success: true,
            content: encodeBase64('png-bytes'),
            size: 9,
        }))
        const api = { readSessionFile } as unknown as ApiClient

        renderImage({ src: 'images/chart.png', alt: 'Chart', api })

        await waitFor(() => expect(screen.getByRole('img', { name: 'Chart', hidden: false }).tagName).toBe('IMG'))
        expect(screen.getByRole('img', { name: 'Chart' })).toHaveAttribute('src', 'data:image/png;base64,cG5nLWJ5dGVz')
        expect(readSessionFile).toHaveBeenCalledWith('session-1', 'images/chart.png', MAX_MARKDOWN_IMAGE_BYTES, expect.any(AbortSignal))
    })

    it('wraps a local image in the shared preview trigger while it loads', async () => {
        const readSessionFile = vi.fn(async () => ({
            success: true,
            content: encodeBase64('png-bytes'),
            size: 9,
        }))
        const api = { readSessionFile } as unknown as ApiClient

        renderImage({ src: 'images/chart.png', alt: 'Chart', api })

        await waitFor(() => expect(screen.getByRole('img', { name: 'Chart' }).tagName).toBe('IMG'))
        const image = screen.getByRole('img', { name: 'Chart' })
        const trigger = screen.getByRole('button', { name: /chart/i })
        expect(trigger).toBeDisabled()
        expect(trigger).toHaveAttribute('title', 'Loading image')
        expect(trigger).toHaveAttribute('data-image-preview-file-name', 'chart.png')
        expect(trigger).toHaveAttribute('data-image-preview-file-size', '9')
        expect(image).toHaveAttribute('src', 'data:image/png;base64,cG5nLWJ5dGVz')
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    })

    it('renders a relative workspace image through the conversation Markdown renderer', async () => {
        const readSessionFile = vi.fn(async () => ({
            success: true,
            content: encodeBase64('png-bytes'),
            size: 9,
        }))
        const api = { readSessionFile } as unknown as ApiClient

        render(
            <I18nProvider>
                <HappyChatProvider value={chatValue(api)}>
                    <MarkdownRenderer content={'![Chart](images/chart.png)'} />
                </HappyChatProvider>
            </I18nProvider>
        )

        await waitFor(() => expect(screen.getByRole('img', { name: 'Chart' }).tagName).toBe('IMG'))
        expect(readSessionFile).toHaveBeenCalledWith('session-1', 'images/chart.png', MAX_MARKDOWN_IMAGE_BYTES, expect.any(AbortSignal))
    })

    it('does not nest the image preview trigger inside a Markdown link', async () => {
        const readSessionFile = vi.fn(async () => ({
            success: true,
            content: encodeBase64('png-bytes'),
            size: 9,
        }))
        const api = { readSessionFile } as unknown as ApiClient

        render(
            <I18nProvider>
                <HappyChatProvider value={chatValue(api)}>
                    <MarkdownRenderer content={'[![Linked chart](images/chart.png)](report.md)'} />
                </HappyChatProvider>
            </I18nProvider>
        )

        await waitFor(() => expect(screen.getByRole('img', { name: 'Linked chart' }).tagName).toBe('IMG'))
        const trigger = screen.getByRole('button', { name: /linked chart/i })
        expect(trigger.closest('a')).toBeNull()

        fireEvent.load(screen.getByRole('img', { name: 'Linked chart' }))
        fireEvent.click(trigger)
        const dialog = screen.getByRole('dialog', { name: 'Linked chart' })
        fireEvent.click(within(dialog).getByTitle('Zoom in', { exact: true }))
        expect(screen.getByRole('dialog', { name: 'Linked chart' })).toBeInTheDocument()
        fireEvent.click(within(dialog).getByTitle('Close', { exact: true }))
        expect(screen.queryByRole('dialog', { name: 'Linked chart' })).not.toBeInTheDocument()
    })

    it('preserves text navigation in mixed image and text links', async () => {
        const readSessionFile = vi.fn(async () => ({
            success: true,
            content: encodeBase64('png-bytes'),
            size: 9,
        }))
        const api = { readSessionFile } as unknown as ApiClient

        render(
            <I18nProvider>
                <HappyChatProvider value={chatValue(api)}>
                    <MarkdownRenderer content={'[![Linked chart](images/chart.png) Open report](report.md)'} />
                </HappyChatProvider>
            </I18nProvider>
        )

        await waitFor(() => expect(screen.getByRole('img', { name: 'Linked chart' }).tagName).toBe('IMG'))
        const trigger = screen.getByRole('button', { name: /linked chart/i })
        const reportLink = screen.getByText('Open report').closest('a')
        expect(trigger.closest('a')).toBeNull()
        expect(reportLink).not.toBeNull()
        expect(reportLink).toHaveAttribute('href', '/sessions/session-1/file?path=cmVwb3J0Lm1k&origin=chat')
    })

    it.each([
        ['strong', '[**![Nested chart](images/chart.png) Open report**](report.md)', 'STRONG'],
        ['emphasis', '[*![Nested chart](images/chart.png) Open report*](report.md)', 'EM'],
    ])('preserves text navigation inside %s wrappers', async (_name, content, wrapperTag) => {
        const readSessionFile = vi.fn(async () => ({
            success: true,
            content: encodeBase64('png-bytes'),
            size: 9,
        }))
        const api = { readSessionFile } as unknown as ApiClient

        render(
            <I18nProvider>
                <HappyChatProvider value={chatValue(api)}>
                    <MarkdownRenderer content={content} />
                </HappyChatProvider>
            </I18nProvider>
        )

        await waitFor(() => expect(screen.getByRole('img', { name: 'Nested chart' }).tagName).toBe('IMG'))
        const trigger = screen.getByRole('button', { name: /nested chart/i })
        const reportText = screen.getByText('Open report')
        const reportLink = reportText.closest('a')
        expect(trigger.closest('a')).toBeNull()
        expect(reportLink).not.toBeNull()
        expect(reportLink?.querySelector(wrapperTag)).not.toBeNull()
    })

    it('loads reachable HTTPS images directly without reading a session file', () => {
        const readSessionFile = vi.fn()
        const api = { readSessionFile } as unknown as ApiClient

        renderImage({ src: 'https://example.com/chart.png', alt: 'Remote chart', api })

        expect(screen.getByRole('img', { name: 'Remote chart' })).toHaveAttribute('src', 'https://example.com/chart.png')
        expect(readSessionFile).not.toHaveBeenCalled()
    })

    it('opens a successfully loaded remote image in the shared fullscreen preview', async () => {
        const readSessionFile = vi.fn()
        const api = { readSessionFile } as unknown as ApiClient

        renderImage({ src: 'https://example.com/chart.png', alt: 'Remote chart', api })

        const image = screen.getByRole('img', { name: 'Remote chart' })
        const trigger = screen.getByRole('button', { name: /remote chart/i })
        expect(trigger).toBeDisabled()
        expect(image).toHaveAttribute('referrerpolicy', 'no-referrer')

        fireEvent.load(image)
        expect(trigger).toBeEnabled()
        fireEvent.click(trigger)

        const dialog = screen.getByRole('dialog', { name: 'Remote chart' })
        expect(within(dialog).getByRole('img', { name: 'Remote chart' }))
            .toHaveAttribute('referrerpolicy', 'no-referrer')
        expect(dialog).toHaveTextContent('chart.png')
        expect(readSessionFile).not.toHaveBeenCalled()
    })

    it('classifies a remote load failure and retries it', async () => {
        const onError = vi.fn()
        renderImage({ src: 'https://example.com/missing.png', alt: 'Missing remote', onError })

        fireEvent.error(screen.getByRole('img', { name: 'Missing remote' }))

        const failure = await screen.findByRole('group', { name: 'Missing remote' })
        expect(failure).toHaveAttribute('data-hapi-markdown-image-failure', 'remote-load-failed')
        expect(failure).toHaveAttribute('data-hapi-markdown-image-failure-layout', 'placeholder')
        expect(failure).toHaveTextContent('Image unavailable')
        expect(failure).toHaveTextContent('Could not load remote image')
        expect(onError).toHaveBeenCalledTimes(1)

        fireEvent.click(within(failure).getByRole('button', { name: 'Retry Missing remote' }))
        fireEvent.load(await screen.findByRole('img', { name: 'Missing remote' }))

        await waitFor(() => expect(screen.getByRole('button', { name: /missing remote/i })).toBeEnabled())
        expect(screen.queryByRole('group', { name: 'Missing remote' })).not.toBeInTheDocument()
    })

    it('classifies local failures and retries without duplicate requests', async () => {
        const readSessionFile = vi.fn()
            .mockResolvedValueOnce({ success: false, error: 'missing', reason: 'not-found' })
            .mockResolvedValueOnce({ success: true, content: encodeBase64('png-bytes'), size: 9 })
        const api = { readSessionFile } as unknown as ApiClient

        renderImage({ src: 'images/chart.png', alt: 'Retry chart', api })

        const failure = await screen.findByRole('group', { name: 'Retry chart' })
        expect(failure).toHaveAttribute('data-hapi-markdown-image-failure', 'not-found')
        expect(failure).toHaveAttribute('data-hapi-markdown-image-failure-layout', 'placeholder')
        expect(failure).toHaveTextContent('Image not found')
        const retry = within(failure).getByRole('button', { name: 'Retry Retry chart' })

        fireEvent.click(retry)
        fireEvent.click(retry)

        await waitFor(() => expect(readSessionFile).toHaveBeenCalledTimes(2))
        const image = await screen.findByRole('img', { name: 'Retry chart' })
        fireEvent.load(image)
        await waitFor(() => expect(screen.getByRole('button', { name: /retry chart/i })).toBeEnabled())
    })

    it('classifies rejected session reads as unavailable and retries them', async () => {
        const readSessionFile = vi.fn()
            .mockRejectedValueOnce(new Error('offline'))
            .mockResolvedValueOnce({ success: true, content: encodeBase64('png-bytes'), size: 9 })
        const api = { readSessionFile } as unknown as ApiClient

        renderImage({ src: 'images/chart.png', alt: 'Offline chart', api })

        const failure = await screen.findByRole('group', { name: 'Offline chart' })
        expect(failure).toHaveAttribute('data-hapi-markdown-image-failure', 'session-unavailable')
        expect(failure).toHaveTextContent('Image could not be loaded because the session is unavailable')
        fireEvent.click(within(failure).getByRole('button', { name: 'Retry Offline chart' }))

        const image = await screen.findByRole('img', { name: 'Offline chart' })
        fireEvent.load(image)
        await waitFor(() => expect(screen.getByRole('button', { name: /offline chart/i })).toBeEnabled())
        expect(readSessionFile).toHaveBeenCalledTimes(2)
    })
    it('keeps the classified failure visible when retry fails again', async () => {
        const readSessionFile = vi.fn(async () => ({
            success: false,
            error: 'denied',
            reason: 'access-denied',
        }))
        const api = { readSessionFile } as unknown as ApiClient

        renderImage({ src: 'images/chart.png', alt: 'Denied chart', api })

        const failure = await screen.findByRole('group', { name: 'Denied chart' })
        fireEvent.click(within(failure).getByRole('button', { name: 'Retry Denied chart' }))

        await waitFor(() => expect(readSessionFile).toHaveBeenCalledTimes(2))
        const retriedFailure = await screen.findByRole('group', { name: 'Denied chart' })
        expect(retriedFailure).toHaveAttribute('data-hapi-markdown-image-failure', 'access-denied')
        expect(retriedFailure).toHaveTextContent('Access to the image was denied')
        expect(within(retriedFailure).getByRole('button', { name: 'Retry Denied chart' })).toBeEnabled()
    })
    it('shows actual size details for oversized local images', async () => {
        const readSessionFile = vi.fn(async () => ({
            success: false,
            error: 'File is too large to display inline',
            reason: 'too-large',
            size: 12 * 1024 * 1024,
        }))
        const api = { readSessionFile } as unknown as ApiClient

        renderImage({ src: 'images/large.png', alt: 'Large chart', api })

        const failure = await screen.findByRole('group', { name: 'Large chart' })
        expect(failure).toHaveAttribute('data-hapi-markdown-image-failure', 'too-large')
        expect(failure).toHaveAttribute('data-hapi-markdown-image-failure-layout', 'placeholder')
        expect(failure).toHaveTextContent('Image is too large (12 MB; limit 10 MB)')
        expect(within(failure).getByRole('button', { name: 'Retry Large chart' })).toBeEnabled()
    })

    it.each([
        ['../outside.png', 'parent traversal'],
        ['/etc/secret.png', 'outside absolute path'],
        ['data:image/png;base64,ZmFrZQ==', 'data URI'],
        ['file:///tmp/secret.png', 'file URI'],
    ])('does not read or offer retry for %s (%s)', (src) => {
        const readSessionFile = vi.fn()
        const api = { readSessionFile } as unknown as ApiClient

        renderImage({ src, alt: 'Blocked image', api })

        const failure = screen.getByRole('group', { name: 'Blocked image' })
        expect(failure).toHaveAttribute('data-hapi-markdown-image-failure', 'invalid-source')
        expect(failure).toHaveAttribute('data-hapi-markdown-image-failure-layout', 'compact')
        expect(failure).toHaveTextContent('Image path is not allowed')
        expect(within(failure).queryByRole('button')).not.toBeInTheDocument()
        expect(readSessionFile).not.toHaveBeenCalled()
    })

    it('classifies unsupported image formats without a retry action', () => {
        const readSessionFile = vi.fn()
        const api = { readSessionFile } as unknown as ApiClient

        renderImage({ src: 'images/chart.md', alt: 'Unsupported chart', api })

        const failure = screen.getByRole('group', { name: 'Unsupported chart' })
        expect(failure).toHaveAttribute('data-hapi-markdown-image-failure', 'unsupported-format')
        expect(failure).toHaveAttribute('data-hapi-markdown-image-failure-layout', 'compact')
        expect(failure).toHaveTextContent('Unsupported image format')
        expect(within(failure).queryByRole('button')).not.toBeInTheDocument()
        expect(readSessionFile).not.toHaveBeenCalled()
    })

    it('ignores stale local reads after the image source changes', async () => {
        let resolveFirst!: (value: { success: boolean; content: string; size: number }) => void
        const firstRead = new Promise<{ success: boolean; content: string; size: number }>((resolve) => {
            resolveFirst = resolve
        })
        const readSessionFile = vi.fn()
            .mockImplementationOnce(() => firstRead)
            .mockResolvedValueOnce({ success: true, content: encodeBase64('second-bytes'), size: 12 })
        const api = { readSessionFile } as unknown as ApiClient
        const renderFor = (source: string, label: string) => (
            <I18nProvider>
                <HappyChatProvider value={chatValue(api)}>
                    <ChatMarkdownImage src={source} alt={label} />
                </HappyChatProvider>
            </I18nProvider>
        )
        const view = render(renderFor('images/first.png', 'First chart'))

        await waitFor(() => expect(readSessionFile).toHaveBeenCalledTimes(1))
        view.rerender(renderFor('images/second.png', 'Second chart'))
        await waitFor(() => expect(readSessionFile).toHaveBeenCalledTimes(2))
        const secondImage = await screen.findByRole('img', { name: 'Second chart' })
        expect(secondImage).toHaveAttribute('src', 'data:image/png;base64,c2Vjb25kLWJ5dGVz')

        resolveFirst({ success: true, content: encodeBase64('first-bytes'), size: 11 })

        await waitFor(() => expect(screen.queryByRole('img', { name: 'First chart' })).not.toBeInTheDocument())
        expect(screen.getByRole('img', { name: 'Second chart' })).toBe(secondImage)
        expect(readSessionFile).toHaveBeenCalledTimes(2)
    })
    it('does not expose blocked source paths in failure labels or tooltips', () => {
        const api = { readSessionFile: vi.fn() } as unknown as ApiClient

        renderImage({ src: '%2Fhome%2Fada%2Fsecrets%2Fdiagram.png', alt: 'Blocked chart', api })

        const labelled = screen.getByRole('group', { name: 'Blocked chart' })
        expect(labelled).toHaveAttribute('data-hapi-markdown-image-failure', 'invalid-source')
        expect(labelled).toHaveAttribute('title', 'Blocked chart')
        expect(labelled).not.toHaveTextContent('/home/ada/secrets')

        const view = renderImage({ src: '%2Fhome%2Fada%2Fsecrets%2Fdiagram.png', alt: '', api })
        const unlabelled = view.getByRole('group', { name: 'Image' })
        expect(unlabelled.getAttribute('title') ?? '').not.toContain('/home/ada/secrets')
        expect(unlabelled.textContent ?? '').not.toContain('/home/ada/secrets')
        expect(api.readSessionFile).not.toHaveBeenCalled()
    })

    it('localizes the fallback name of an unlabeled failure', async () => {
        localStorage.setItem('hapi-lang', 'ja')
        try {
            const api = { readSessionFile: vi.fn() } as unknown as ApiClient

            renderImage({ src: 'https://example.test/', alt: '', api })
            fireEvent.error(screen.getByRole('img'))

            const fallbackName = ja['markdownImage.untitled']
            const failure = await screen.findByRole('group', { name: fallbackName })
            expect(failure).toHaveTextContent(fallbackName)
            expect(within(failure).getByRole('button')).toHaveAccessibleName(`${fallbackName} の再試行`)
        } finally {
            localStorage.removeItem('hapi-lang')
        }
    })

    it('collapses a pending retry placeholder when prose streams in', async () => {
        let resolveRetry!: (value: { success: boolean; error: string; reason: string }) => void
        const readSessionFile = vi.fn()
            .mockResolvedValueOnce({ success: false, error: 'missing', reason: 'not-found' })
            .mockImplementationOnce(() => new Promise<{ success: boolean; error: string; reason: string }>((resolve) => {
                resolveRetry = resolve
            }))
        const api = { readSessionFile } as unknown as ApiClient
        const streamedView = (tail: string) => (
            <I18nProvider>
                <HappyChatProvider value={chatValue(api)}>
                    <p data-testid="streamed-paragraph">
                        <ChatMarkdownImage src="images/missing.png" alt="Retry chart" />
                        {tail}
                    </p>
                </HappyChatProvider>
            </I18nProvider>
        )

        const view = render(streamedView(''))
        const failure = await screen.findByRole('group', { name: 'Retry chart' })
        expect(failure).toHaveAttribute('data-hapi-markdown-image-failure-layout', 'placeholder')
        // jsdom has no layout, so the measured card height is supplied explicitly.
        Object.defineProperty(failure, 'offsetHeight', { configurable: true, value: 120 })

        fireEvent.click(within(failure).getByRole('button', { name: 'Retry Retry chart' }))
        const placeholder = await screen.findByRole('status')
        expect(placeholder).toHaveAttribute('data-hapi-markdown-image-loading-layout', 'placeholder')
        expect(placeholder.style.minHeight).toBe('120px')

        // The failure card is gone, so the observer has to follow the image itself: prose that lands
        // during the retry must collapse the placeholder instead of breaking the sentence.
        view.rerender(streamedView(' and the rest of the answer arrives'))

        await waitFor(() => expect(placeholder).toHaveAttribute('data-hapi-markdown-image-loading-layout', 'compact'))
        // A card height measured in the standalone layout would leave a tall gap in the sentence.
        expect(placeholder.style.minHeight).toBe('')
        resolveRetry({ success: false, error: 'missing', reason: 'not-found' })
        await screen.findByRole('group', { name: 'Retry chart' })
    })

    it('renders failure and loading states as phrasing content inside paragraphs', async () => {
        const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
        let resolveRead!: (value: { success: boolean; error: string; reason: string }) => void
        const readSessionFile = vi.fn(() => new Promise<{ success: boolean; error: string; reason: string }>((resolve) => {
            resolveRead = resolve
        }))
        const api = { readSessionFile } as unknown as ApiClient

        try {
            render(
                <I18nProvider>
                    <HappyChatProvider value={chatValue(api)}>
                        <MarkdownRenderer content={'Intro ![Broken chart](images/missing.png) outro'} />
                    </HappyChatProvider>
                </I18nProvider>
            )

            const loading = screen.getByRole('status')
            expect(loading.tagName).toBe('SPAN')
            expect(loading.closest('p')).not.toBeNull()

            resolveRead({ success: false, error: 'missing', reason: 'not-found' })

            const failure = await screen.findByRole('group', { name: 'Broken chart' })
            expect(failure.tagName).toBe('SPAN')
            expect(failure.closest('p')).not.toBeNull()
            // Embedded in prose the fallback uses the inline row layout so the sentence keeps flowing.
            await waitFor(() => expect(failure).toHaveAttribute('data-hapi-markdown-image-failure-layout', 'compact'))
            expect(within(failure).getByRole('button', { name: 'Retry Broken chart' })).toBeInTheDocument()

            const messages = consoleError.mock.calls.map((call) => call.map(String).join(' ')).join('\n')
            expect(messages).not.toContain('cannot be a descendant of <p>')
        } finally {
            consoleError.mockRestore()
        }
    })

    it('re-measures a streamed failure card once prose lands next to it', async () => {
        const readSessionFile = vi.fn(async () => ({ success: false, error: 'missing', reason: 'not-found' }))
        const api = { readSessionFile } as unknown as ApiClient
        const streamedView = (tail: string) => (
            <I18nProvider>
                <HappyChatProvider value={chatValue(api)}>
                    <p data-testid="streamed-paragraph">
                        <ChatMarkdownImage src="images/missing.png" alt="Streamed chart" />
                        {tail}
                    </p>
                </HappyChatProvider>
            </I18nProvider>
        )

        const view = render(streamedView(''))
        const failure = await screen.findByRole('group', { name: 'Streamed chart' })
        // Alone in its paragraph the failure keeps the full-width card.
        expect(failure).toHaveAttribute('data-hapi-markdown-image-failure-layout', 'placeholder')

        // The reply keeps streaming into the same paragraph after the image already failed.
        view.rerender(streamedView(' and the rest of the answer arrives'))

        // The card follows the paragraph: prose now surrounds it, so it has to collapse into the
        // compact row instead of breaking the sentence it ended up inside.
        await waitFor(() => expect(failure).toHaveAttribute('data-hapi-markdown-image-failure-layout', 'compact'))
        expect(screen.getByTestId('streamed-paragraph')).toContainElement(failure)
    })

    it('keeps keyboard focus on the retry control and moves it to the preview after recovery', async () => {
        const readSessionFile = vi.fn()
            .mockResolvedValueOnce({ success: false, error: 'denied', reason: 'access-denied' })
            .mockResolvedValueOnce({ success: false, error: 'denied', reason: 'access-denied' })
            .mockResolvedValueOnce({ success: true, content: encodeBase64('png-bytes'), size: 9 })
        const api = { readSessionFile } as unknown as ApiClient

        renderImage({ src: 'images/chart.png', alt: 'Focus chart', api })

        const failure = await screen.findByRole('group', { name: 'Focus chart' })
        const retry = within(failure).getByRole('button', { name: 'Retry Focus chart' })
        retry.focus()
        fireEvent.click(retry)

        const retriedFailure = await screen.findByRole('group', { name: 'Focus chart' })
        const retriedButton = within(retriedFailure).getByRole('button', { name: 'Retry Focus chart' })
        await waitFor(() => expect(document.activeElement).toBe(retriedButton))

        fireEvent.click(retriedButton)

        const image = await screen.findByRole('img', { name: 'Focus chart' })
        fireEvent.load(image)
        const trigger = screen.getByRole('button', { name: /focus chart/i })
        await waitFor(() => expect(trigger).toBeEnabled())
        await waitFor(() => expect(document.activeElement).toBe(trigger))
    })

    it('revalidates a remote source on retry without rewriting parameterized URLs', async () => {
        const fetchSpy = vi.fn(() => Promise.resolve(new Response(null)))
        vi.stubGlobal('fetch', fetchSpy)
        const renderRemote = (src: string) => render(
            <I18nProvider>
                <HappyChatProvider value={chatValue({ readSessionFile: vi.fn() } as unknown as ApiClient)}>
                    <ChatMarkdownImage src={src} alt="Remote retry" />
                </HappyChatProvider>
            </I18nProvider>
        )

        try {
            const first = renderRemote('https://example.com/chart.png')
            fireEvent.error(screen.getByRole('img', { name: 'Remote retry' }))
            const failure = await screen.findByRole('group', { name: 'Remote retry' })
            fireEvent.click(within(failure).getByRole('button', { name: 'Retry Remote retry' }))
            const retried = await screen.findByRole('img', { name: 'Remote retry' })
            expect(retried.getAttribute('src')).toMatch(/^https:\/\/example\.com\/chart\.png\?hapi-retry=[\w-]+$/)

            // A later retry must not reuse the previous attempt's cache entry.
            const firstSrc = retried.getAttribute('src')
            // A cache-busted retry needs no extra fetch by itself.
            expect(fetchSpy).not.toHaveBeenCalled()
            fireEvent.error(retried)
            // The cache-busted URL failed, so the retry falls back to the original URL once.
            const fallbackImage = await screen.findByRole('img', { name: 'Remote retry' })
            expect(fallbackImage).toHaveAttribute('src', 'https://example.com/chart.png')
            fireEvent.error(fallbackImage)
            const secondFailure = await screen.findByRole('group', { name: 'Remote retry' })
            fireEvent.click(within(secondFailure).getByRole('button', { name: 'Retry Remote retry' }))
            const retriedAgain = await screen.findByRole('img', { name: 'Remote retry' })
            expect(retriedAgain.getAttribute('src')).not.toBe(firstSrc)
            first.unmount()

            // A parameterized source keeps its URL and waits for the cache reload first.
            let releaseFetch!: () => void
            fetchSpy.mockImplementationOnce(() => new Promise((resolve) => {
                releaseFetch = () => resolve(new Response(null))
            }))
            renderRemote('https://example.com/chart.png?signature=abc')
            fireEvent.error(screen.getByRole('img', { name: 'Remote retry' }))
            const signedFailure = await screen.findByRole('group', { name: 'Remote retry' })
            fireEvent.click(within(signedFailure).getByRole('button', { name: 'Retry Remote retry' }))
            expect(fetchSpy).toHaveBeenCalledWith('https://example.com/chart.png?signature=abc', expect.objectContaining({
                cache: 'reload',
            }))
            // The stale URL is not mounted while the reload is in flight.
            await waitFor(() => expect(screen.queryByRole('img', { name: 'Remote retry' })).not.toBeInTheDocument())
            expect(screen.getByRole('status')).toHaveAttribute('data-hapi-markdown-image-retrying', 'true')
            releaseFetch()
            expect(await screen.findByRole('img', { name: 'Remote retry' }))
                .toHaveAttribute('src', 'https://example.com/chart.png?signature=abc')
            // An unreadable body falls back to an opaque reload of the same URL that carries the
            // <img> Accept header, so a `Vary: Accept` cache entry is refreshed for that variant.
            expect(fetchSpy).toHaveBeenLastCalledWith('https://example.com/chart.png?signature=abc', expect.objectContaining({
                mode: 'no-cors',
                headers: expect.objectContaining({ Accept: expect.stringContaining('image/') }),
            }))
        } finally {
            vi.unstubAllGlobals()
        }
    })

    it('renders freshly fetched bytes for a parameterized retry', async () => {
        const calls: Array<{ url: string; init?: RequestInit }> = []
        const fetchSpy = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
            calls.push({ url: String(url), init })
            if (init?.mode === 'cors') {
                return new Response(new Uint8Array([1, 2, 3, 4]), {
                    status: 200,
                    headers: { 'content-type': 'image/svg+xml; charset=utf-8' },
                })
            }
            return new Response(null)
        })
        vi.stubGlobal('fetch', fetchSpy)

        try {
            render(
                <I18nProvider>
                    <HappyChatProvider value={chatValue({ readSessionFile: vi.fn() } as unknown as ApiClient)}>
                        <ChatMarkdownImage src="https://cdn.example.com/chart.png?signature=abc" alt="Signed bytes" />
                    </HappyChatProvider>
                </I18nProvider>
            )
            fireEvent.error(screen.getByRole('img', { name: 'Signed bytes' }))
            const failure = await screen.findByRole('group', { name: 'Signed bytes' })
            fireEvent.click(within(failure).getByRole('button', { name: 'Retry Signed bytes' }))

            // Readable bytes are rendered directly, so no cached variant of the URL can resurface.
            expect(await screen.findByRole('img', { name: 'Signed bytes' }))
                .toHaveAttribute('src', 'data:image/svg+xml;base64,AQIDBA==')
            expect(calls[0]?.init?.mode).toBe('cors')
            expect((calls[0]?.init?.headers as Record<string, string>).Accept)
                .toBe('image/png,image/webp,image/svg+xml,*/*;q=0.5')
        } finally {
            vi.unstubAllGlobals()
        }
    })

    it('ignores a cache reload that settles after the source changed', async () => {
        let releaseFetch!: () => void
        const fetchSpy = vi.fn(() => Promise.resolve(new Response(null)))
        fetchSpy.mockImplementationOnce(() => new Promise((resolve) => {
            releaseFetch = () => resolve(new Response(null))
        }))
        vi.stubGlobal('fetch', fetchSpy)
        const renderRemote = (src: string) => (
            <I18nProvider>
                <HappyChatProvider value={chatValue({ readSessionFile: vi.fn() } as unknown as ApiClient)}>
                    <ChatMarkdownImage src={src} alt="Swapped source" />
                </HappyChatProvider>
            </I18nProvider>
        )

        try {
            const view = render(renderRemote('https://example.com/chart.png?v=1'))
            fireEvent.error(screen.getByRole('img', { name: 'Swapped source' }))
            const failure = await screen.findByRole('group', { name: 'Swapped source' })
            fireEvent.click(within(failure).getByRole('button', { name: 'Retry Swapped source' }))
            await waitFor(() => expect(screen.getByRole('status'))
                .toHaveAttribute('data-hapi-markdown-image-retrying', 'true'))

            // The replacement source finishes before the abandoned reload settles.
            view.rerender(renderRemote('https://example.com/chart.png?v=2'))
            fireEvent.load(screen.getByRole('img', { name: 'Swapped source' }))
            releaseFetch()

            await waitFor(() => expect(screen.queryByRole('status')).not.toBeInTheDocument())
            expect(screen.getByRole('img', { name: 'Swapped source' }))
                .toHaveAttribute('src', 'https://example.com/chart.png?v=2')
        } finally {
            vi.unstubAllGlobals()
        }
    })

    it('does not revive an abandoned retry when the source comes back', async () => {
        let releaseFetch!: () => void
        const fetchSpy = vi.fn(() => Promise.resolve(new Response(null)))
        fetchSpy.mockImplementationOnce(() => new Promise((resolve) => {
            releaseFetch = () => resolve(new Response(null))
        }))
        vi.stubGlobal('fetch', fetchSpy)
        const renderRemote = (src: string) => (
            <I18nProvider>
                <HappyChatProvider value={chatValue({ readSessionFile: vi.fn() } as unknown as ApiClient)}>
                    <ChatMarkdownImage src={src} alt="Round trip" />
                </HappyChatProvider>
            </I18nProvider>
        )

        try {
            const view = render(renderRemote('https://example.com/chart.png?v=1'))
            fireEvent.error(screen.getByRole('img', { name: 'Round trip' }))
            fireEvent.click(within(await screen.findByRole('group', { name: 'Round trip' }))
                .getByRole('button', { name: 'Retry Round trip' }))
            await waitFor(() => expect(screen.getByRole('status'))
                .toHaveAttribute('data-hapi-markdown-image-retrying', 'true'))

            // Leaving and returning to the same URL is a new activation, not the old retry.
            view.rerender(renderRemote('https://example.com/other.png'))
            view.rerender(renderRemote('https://example.com/chart.png?v=1'))
            expect(screen.getByRole('img', { name: 'Round trip' }))
                .toHaveAttribute('src', 'https://example.com/chart.png?v=1')

            releaseFetch()
            await waitFor(() => expect(screen.queryByRole('status')).not.toBeInTheDocument())
            expect(screen.getByRole('img', { name: 'Round trip' }))
                .toHaveAttribute('src', 'https://example.com/chart.png?v=1')
        } finally {
            vi.unstubAllGlobals()
        }
    })

    it('keeps a recovered remote thumbnail when the workspace path arrives', async () => {
        const renderWith = (metadataPath: string | null) => (
            <I18nProvider>
                <HappyChatProvider value={chatValue({ readSessionFile: vi.fn() } as unknown as ApiClient, metadataPath)}>
                    <ChatMarkdownImage src="https://example.com/chart.png" alt="Remote late path" />
                </HappyChatProvider>
            </I18nProvider>
        )

        const view = render(renderWith(null))
        fireEvent.error(screen.getByRole('img', { name: 'Remote late path' }))
        fireEvent.click(within(await screen.findByRole('group', { name: 'Remote late path' }))
            .getByRole('button', { name: 'Retry Remote late path' }))
        const retried = await screen.findByRole('img', { name: 'Remote late path' })
        fireEvent.load(retried)
        const trigger = screen.getByRole('button', { name: /remote late path/i })
        await waitFor(() => expect(trigger).toBeEnabled())

        view.rerender(renderWith('/home/ada/coding/hapi'))

        await waitFor(() => expect(screen.getByRole('button', { name: /remote late path/i })).toBeEnabled())
        expect(screen.queryByRole('status')).not.toBeInTheDocument()
        expect(screen.getByRole('img', { name: 'Remote late path' }))
            .toHaveAttribute('src', expect.stringContaining('hapi-retry='))
    })

    it('refreshes every plausible image Accept variant of the running engine', async () => {
        const cases = [
            {
                userAgent: 'Mozilla/5.0 (X11; Linux x86_64; rv:161.0) Gecko/20100101 Firefox/161.0',
                accepts: [
                    'image/avif,image/jxl,image/webp,image/png,image/svg+xml,image/*;q=0.8,*/*;q=0.5',
                    'image/avif,image/webp,image/png,image/svg+xml,image/*;q=0.8,*/*;q=0.5',
                ],
            },
            {
                userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15',
                accepts: ['image/webp,image/png,image/svg+xml,image/*;q=0.8,video/*;q=0.8,*/*;q=0.5'],
            },
            {
                userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36',
                accepts: [
                    'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8',
                    'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
                ],
            },
        ]

        for (const testCase of cases) {
            const fetchSpy = vi.fn((_url: string, _init?: RequestInit) => Promise.resolve(new Response(null)))
            vi.stubGlobal('fetch', fetchSpy)
            const userAgentSpy = vi.spyOn(window.navigator, 'userAgent', 'get')
                .mockReturnValue(testCase.userAgent)
            try {
                const view = render(
                    <I18nProvider>
                        <HappyChatProvider value={chatValue({ readSessionFile: vi.fn() } as unknown as ApiClient)}>
                            <ChatMarkdownImage src="https://example.com/chart.png?sig=abc" alt="Accept probe" />
                        </HappyChatProvider>
                    </I18nProvider>
                )
                fireEvent.error(screen.getByRole('img', { name: 'Accept probe' }))
                fireEvent.click(within(await screen.findByRole('group', { name: 'Accept probe' }))
                    .getByRole('button', { name: 'Retry Accept probe' }))
                // One readable attempt, then a reload for every candidate variant.
                await waitFor(() => expect(fetchSpy.mock.calls.length).toBe(testCase.accepts.length + 1))
                const accepts = fetchSpy.mock.calls.map(([, init]) => (init?.headers as Record<string, string>).Accept)
                // The readable attempt advertises only universally decodable formats.
                expect(accepts[0]).toBe('image/png,image/webp,image/svg+xml,*/*;q=0.5')
                expect(accepts.slice(1)).toEqual(testCase.accepts)
                // Cookies follow the thumbnail's browser policy on both refresh paths.
                expect(fetchSpy.mock.calls.every(([, init]) => init?.credentials === 'include')).toBe(true)
                view.unmount()
            } finally {
                userAgentSpy.mockRestore()
                vi.unstubAllGlobals()
            }
        }
    })

    it('falls back to the original URL when a cache-busted retry fails', async () => {
        const fetchSpy = vi.fn((_url: string, _init?: RequestInit) => Promise.resolve(new Response(null)))
        vi.stubGlobal('fetch', fetchSpy)

        try {
            render(
                <I18nProvider>
                    <HappyChatProvider value={chatValue({ readSessionFile: vi.fn() } as unknown as ApiClient)}>
                        <ChatMarkdownImage src="https://example.com/chart.png" alt="Fallback chart" />
                    </HappyChatProvider>
                </I18nProvider>
            )
            fireEvent.error(screen.getByRole('img', { name: 'Fallback chart' }))
            fireEvent.click(within(await screen.findByRole('group', { name: 'Fallback chart' }))
                .getByRole('button', { name: 'Retry Fallback chart' }))
            const cacheBusted = await screen.findByRole('img', { name: 'Fallback chart' })
            expect(cacheBusted.getAttribute('src')).toContain('hapi-retry=')

            // The origin rejects unexpected parameters, so the retried URL errors.
            fireEvent.error(cacheBusted)

            await waitFor(() => expect(fetchSpy).toHaveBeenCalledWith('https://example.com/chart.png',
                expect.objectContaining({ cache: 'reload' })))
            await waitFor(() => expect(screen.getByRole('img', { name: 'Fallback chart' }))
                .toHaveAttribute('src', 'https://example.com/chart.png'))
            expect(screen.queryByRole('group', { name: 'Fallback chart' })).not.toBeInTheDocument()
        } finally {
            vi.unstubAllGlobals()
        }
    })

    it('starts a clean attempt when a cache-busted source comes back', async () => {
        const renderRemote = (src: string) => (
            <I18nProvider>
                <HappyChatProvider value={chatValue({ readSessionFile: vi.fn() } as unknown as ApiClient)}>
                    <ChatMarkdownImage src={src} alt="Returning source" />
                </HappyChatProvider>
            </I18nProvider>
        )

        const view = render(renderRemote('https://example.com/chart.png'))
        fireEvent.error(screen.getByRole('img', { name: 'Returning source' }))
        fireEvent.click(within(await screen.findByRole('group', { name: 'Returning source' }))
            .getByRole('button', { name: 'Retry Returning source' }))
        expect((await screen.findByRole('img', { name: 'Returning source' })).getAttribute('src'))
            .toContain('hapi-retry=')

        view.rerender(renderRemote('https://example.com/other.png'))
        view.rerender(renderRemote('https://example.com/chart.png'))

        // The token and attempt do not survive the round trip: no stale cache-buster, no Retrying….
        expect(screen.getByRole('img', { name: 'Returning source' }))
            .toHaveAttribute('src', 'https://example.com/chart.png')
        expect(screen.queryByRole('status')).not.toBeInTheDocument()
    })

    it('keeps an SVG view fragment on freshly fetched bytes', async () => {
        const fetchSpy = vi.fn((_url: string, init?: RequestInit) => {
            if (init?.mode === 'cors') {
                return Promise.resolve(new Response(new Uint8Array([1, 2, 3, 4]), {
                    status: 200,
                    headers: { 'content-type': 'image/svg+xml' },
                }))
            }
            return Promise.resolve(new Response(null))
        })
        vi.stubGlobal('fetch', fetchSpy)

        try {
            render(
                <I18nProvider>
                    <HappyChatProvider value={chatValue({ readSessionFile: vi.fn() } as unknown as ApiClient)}>
                        <ChatMarkdownImage src="https://cdn.example.com/diagram.svg?v=2#detail" alt="Fragmented svg" />
                    </HappyChatProvider>
                </I18nProvider>
            )
            fireEvent.error(screen.getByRole('img', { name: 'Fragmented svg' }))
            fireEvent.click(within(await screen.findByRole('group', { name: 'Fragmented svg' }))
                .getByRole('button', { name: 'Retry Fragmented svg' }))

            expect(await screen.findByRole('img', { name: 'Fragmented svg' }))
                .toHaveAttribute('src', 'data:image/svg+xml;base64,AQIDBA==#detail')
        } finally {
            vi.unstubAllGlobals()
        }
    })

    it('leaves oversized retry bodies on the native thumbnail path', async () => {
        const fetchSpy = vi.fn((_url: string, init?: RequestInit) => {
            if (init?.mode === 'cors') {
                return Promise.resolve(new Response(new Uint8Array([1, 2, 3, 4]), {
                    status: 200,
                    headers: {
                        'content-type': 'image/png',
                        'content-length': String(9 * 1024 * 1024),
                    },
                }))
            }
            return Promise.resolve(new Response(null))
        })
        vi.stubGlobal('fetch', fetchSpy)

        try {
            render(
                <I18nProvider>
                    <HappyChatProvider value={chatValue({ readSessionFile: vi.fn() } as unknown as ApiClient)}>
                        <ChatMarkdownImage src="https://cdn.example.com/huge.png?sig=abc" alt="Huge retry" />
                    </HappyChatProvider>
                </I18nProvider>
            )
            fireEvent.error(screen.getByRole('img', { name: 'Huge retry' }))
            fireEvent.click(within(await screen.findByRole('group', { name: 'Huge retry' }))
                .getByRole('button', { name: 'Retry Huge retry' }))

            await waitFor(() => expect(fetchSpy.mock.calls.some(([, init]) => init?.mode === 'no-cors'))
                .toBe(true))
            // No buffering into a data URL: the thumbnail is remounted from the refreshed URL.
            expect(await screen.findByRole('img', { name: 'Huge retry' }))
                .toHaveAttribute('src', 'https://cdn.example.com/huge.png?sig=abc')
        } finally {
            vi.unstubAllGlobals()
        }
    })

    it('does not restore focus into a different source', async () => {
        const renderRemote = (src: string) => (
            <I18nProvider>
                <HappyChatProvider value={chatValue({ readSessionFile: vi.fn() } as unknown as ApiClient)}>
                    <ChatMarkdownImage src={src} alt="Focus swap" />
                </HappyChatProvider>
            </I18nProvider>
        )

        const view = render(renderRemote('https://example.com/a.png'))
        fireEvent.error(screen.getByRole('img', { name: 'Focus swap' }))
        const retry = within(await screen.findByRole('group', { name: 'Focus swap' }))
            .getByRole('button', { name: 'Retry Focus swap' })
        retry.focus()
        fireEvent.click(retry)

        view.rerender(renderRemote('https://example.com/b.png'))
        fireEvent.load(screen.getByRole('img', { name: 'Focus swap' }))
        const trigger = await screen.findByRole('button', { name: /focus swap/i })
        await waitFor(() => expect(trigger).toBeEnabled())
        expect(document.activeElement).not.toBe(trigger)
    })

    it('falls back to the native thumbnail when the retry body read fails', async () => {
        const fetchSpy = vi.fn((_url: string, init?: RequestInit) => {
            if (init?.mode === 'cors') {
                const body = new ReadableStream({
                    start(controller) {
                        controller.error(new Error('connection dropped'))
                    },
                })
                return Promise.resolve(new Response(body, {
                    status: 200,
                    headers: { 'content-type': 'image/png' },
                }))
            }
            return Promise.resolve(new Response(null))
        })
        vi.stubGlobal('fetch', fetchSpy)

        try {
            render(
                <I18nProvider>
                    <HappyChatProvider value={chatValue({ readSessionFile: vi.fn() } as unknown as ApiClient)}>
                        <ChatMarkdownImage src="https://cdn.example.com/chart.png?sig=abc" alt="Damaged body" />
                    </HappyChatProvider>
                </I18nProvider>
            )
            fireEvent.error(screen.getByRole('img', { name: 'Damaged body' }))
            fireEvent.click(within(await screen.findByRole('group', { name: 'Damaged body' }))
                .getByRole('button', { name: 'Retry Damaged body' }))

            await waitFor(() => expect(screen.getByRole('img', { name: 'Damaged body' }))
                .toHaveAttribute('src', 'https://cdn.example.com/chart.png?sig=abc'))
            // The thumbnail is mounted again instead of leaving the placeholder with no retry path.
            expect(screen.queryByRole('group', { name: 'Damaged body' })).not.toBeInTheDocument()
        } finally {
            vi.unstubAllGlobals()
        }
    })

    it('does not render an anonymous body when credentialed CORS is rejected', async () => {
        const fetchSpy = vi.fn((_url: string, init?: RequestInit) => (
            init?.mode === 'cors'
                ? Promise.reject(new TypeError('CORS'))
                : Promise.resolve(new Response(null))
        ))
        vi.stubGlobal('fetch', fetchSpy)

        try {
            render(
                <I18nProvider>
                    <HappyChatProvider value={chatValue({ readSessionFile: vi.fn() } as unknown as ApiClient)}>
                        <ChatMarkdownImage src="https://cdn.example.com/chart.png?sig=abc" alt="Credentialed" />
                    </HappyChatProvider>
                </I18nProvider>
            )
            fireEvent.error(screen.getByRole('img', { name: 'Credentialed' }))
            fireEvent.click(within(await screen.findByRole('group', { name: 'Credentialed' }))
                .getByRole('button', { name: 'Retry Credentialed' }))

            await waitFor(() => expect(screen.getByRole('img', { name: 'Credentialed' }))
                .toHaveAttribute('src', 'https://cdn.example.com/chart.png?sig=abc'))
            // No anonymous retry: the credentialed request failed and the native path takes over.
            expect(fetchSpy.mock.calls.filter(([, init]) => init?.mode === 'cors')).toHaveLength(1)
            expect(fetchSpy.mock.calls.some(([, init]) => init?.credentials === 'omit')).toBe(false)
        } finally {
            vi.unstubAllGlobals()
        }
    })

    it('stops reading a retry body past the byte cap', async () => {
        const oversized = new Uint8Array(9 * 1024 * 1024)
        const fetchSpy = vi.fn((_url: string, init?: RequestInit) => (
            init?.mode === 'cors'
                ? Promise.resolve(new Response(oversized, {
                    status: 200,
                    headers: { 'content-type': 'image/png' },
                }))
                : Promise.resolve(new Response(null))
        ))
        vi.stubGlobal('fetch', fetchSpy)

        try {
            render(
                <I18nProvider>
                    <HappyChatProvider value={chatValue({ readSessionFile: vi.fn() } as unknown as ApiClient)}>
                        <ChatMarkdownImage src="https://cdn.example.com/huge.png?sig=abc" alt="Padded" />
                    </HappyChatProvider>
                </I18nProvider>
            )
            fireEvent.error(screen.getByRole('img', { name: 'Padded' }))
            fireEvent.click(within(await screen.findByRole('group', { name: 'Padded' }))
                .getByRole('button', { name: 'Retry Padded' }))

            await waitFor(() => expect(screen.getByRole('img', { name: 'Padded' }))
                .toHaveAttribute('src', 'https://cdn.example.com/huge.png?sig=abc'))
        } finally {
            vi.unstubAllGlobals()
        }
    })

    it('switches to the native thumbnail when fetched bytes fail to decode', async () => {
        const fetchSpy = vi.fn((_url: string, init?: RequestInit) => (
            init?.mode === 'cors'
                ? Promise.resolve(new Response(new Uint8Array([1, 2, 3, 4]), {
                    status: 200,
                    headers: { 'content-type': 'image/png' },
                }))
                : Promise.resolve(new Response(null))
        ))
        vi.stubGlobal('fetch', fetchSpy)

        try {
            render(
                <I18nProvider>
                    <HappyChatProvider value={chatValue({ readSessionFile: vi.fn() } as unknown as ApiClient)}>
                        <ChatMarkdownImage src="https://cdn.example.com/chart.png?sig=abc" alt="Undecodable" />
                    </HappyChatProvider>
                </I18nProvider>
            )
            fireEvent.error(screen.getByRole('img', { name: 'Undecodable' }))
            fireEvent.click(within(await screen.findByRole('group', { name: 'Undecodable' }))
                .getByRole('button', { name: 'Retry Undecodable' }))
            const rendered = await screen.findByRole('img', { name: 'Undecodable' })
            expect(rendered).toHaveAttribute('src', 'data:image/png;base64,AQIDBA==')

            fireEvent.error(rendered)

            await waitFor(() => expect(screen.getByRole('img', { name: 'Undecodable' }))
                .toHaveAttribute('src', 'https://cdn.example.com/chart.png?sig=abc'))
            // The native path must not re-read the same undecodable bytes.
            expect(fetchSpy.mock.calls.filter(([, init]) => init?.mode === 'cors')).toHaveLength(1)
        } finally {
            vi.unstubAllGlobals()
        }
    })

    it('gives up on a stalled retry refresh instead of blocking Retry', async () => {
        const nativeCalls: string[] = []
        const fetchSpy = vi.fn((url: string, init?: RequestInit) => {
            if (init?.mode === 'cors') {
                // Headers arrive, then the body never settles.
                const body = new ReadableStream({ start() { /* never enqueues or closes */ } })
                return Promise.resolve(new Response(body, {
                    status: 200,
                    headers: { 'content-type': 'image/png' },
                }))
            }
            nativeCalls.push(url)
            return Promise.resolve(new Response(null))
        })
        vi.stubGlobal('fetch', fetchSpy)
        vi.useFakeTimers()

        try {
            render(
                <I18nProvider>
                    <HappyChatProvider value={chatValue({ readSessionFile: vi.fn() } as unknown as ApiClient)}>
                        <ChatMarkdownImage src="https://cdn.example.com/chart.png?sig=abc" alt="Stalled body" />
                    </HappyChatProvider>
                </I18nProvider>
            )
            fireEvent.error(screen.getByRole('img', { name: 'Stalled body' }))
            fireEvent.click(within(screen.getByRole('group', { name: 'Stalled body' }))
                .getByRole('button', { name: 'Retry Stalled body' }))

            await vi.advanceTimersByTimeAsync(16_000)
            vi.useRealTimers()

            // The stalled body spends the readable budget only; the native cache entry is still
            // refreshed before the thumbnail remounts.
            expect(nativeCalls.length).toBeGreaterThan(0)
            expect(nativeCalls.every((url) => url === 'https://cdn.example.com/chart.png?sig=abc')).toBe(true)
            await waitFor(() => expect(screen.getByRole('img', { name: 'Stalled body' }))
                .toHaveAttribute('src', 'https://cdn.example.com/chart.png?sig=abc'))
        } finally {
            vi.useRealTimers()
            vi.unstubAllGlobals()
        }
    })

    it('uses the native thumbnail after fallback bytes fail to decode', async () => {
        const readableCalls: string[] = []
        const fetchSpy = vi.fn((url: string, init?: RequestInit) => {
            if (init?.mode === 'cors') {
                readableCalls.push(url)
                return Promise.resolve(new Response(new Uint8Array([1, 2, 3, 4]), {
                    status: 200,
                    headers: { 'content-type': 'image/png' },
                }))
            }
            return Promise.resolve(new Response(null))
        })
        vi.stubGlobal('fetch', fetchSpy)

        try {
            render(
                <I18nProvider>
                    <HappyChatProvider value={chatValue({ readSessionFile: vi.fn() } as unknown as ApiClient)}>
                        <ChatMarkdownImage src="https://example.com/chart.png" alt="Fallback bytes" />
                    </HappyChatProvider>
                </I18nProvider>
            )
            fireEvent.error(screen.getByRole('img', { name: 'Fallback bytes' }))
            fireEvent.click(within(await screen.findByRole('group', { name: 'Fallback bytes' }))
                .getByRole('button', { name: 'Retry Fallback bytes' }))
            const cacheBusted = await screen.findByRole('img', { name: 'Fallback bytes' })
            expect(cacheBusted.getAttribute('src')).toContain('hapi-retry=')

            // The cache-busted URL is rejected, and the fallback's readable bytes do not decode.
            fireEvent.error(cacheBusted)
            const fetchedBytes = await screen.findByRole('img', { name: 'Fallback bytes' })
            expect(fetchedBytes).toHaveAttribute('src', 'data:image/png;base64,AQIDBA==')
            fireEvent.error(fetchedBytes)

            await waitFor(() => expect(screen.getByRole('img', { name: 'Fallback bytes' }))
                .toHaveAttribute('src', 'https://example.com/chart.png'))
            // The native transition is still allowed after the earlier URL fallback.
            expect(readableCalls).toEqual(['https://example.com/chart.png'])
        } finally {
            vi.unstubAllGlobals()
        }
    })

    it('re-reads a local image once the session workspace path arrives', async () => {
        const readSessionFile = vi.fn()
            .mockResolvedValueOnce({ success: false, error: 'no path', reason: 'session-unavailable' })
            .mockResolvedValueOnce({ success: true, content: encodeBase64('png-bytes'), size: 9 })
        const api = { readSessionFile } as unknown as ApiClient
        const renderWith = (metadataPath: string | null) => (
            <I18nProvider>
                <HappyChatProvider value={chatValue(api, metadataPath)}>
                    <ChatMarkdownImage src="images/chart.png" alt="Late metadata chart" />
                </HappyChatProvider>
            </I18nProvider>
        )

        const view = render(renderWith(null))
        expect(await screen.findByRole('group', { name: 'Late metadata chart' })).toBeInTheDocument()

        view.rerender(renderWith('/home/ada/coding/hapi'))
        await waitFor(() => expect(readSessionFile).toHaveBeenCalledTimes(2))
        expect(await screen.findByRole('img', { name: 'Late metadata chart' }))
            .toHaveAttribute('src', 'data:image/png;base64,cG5nLWJ5dGVz')
    })

    it('does not offer a retry when the image has no session context', () => {
        render(
            <I18nProvider>
                <ChatMarkdownImage src="images/chart.png" alt="No context chart" />
            </I18nProvider>
        )

        const failure = screen.getByRole('group', { name: 'No context chart' })
        expect(failure).toHaveAttribute('data-hapi-markdown-image-failure', 'session-unavailable')
        expect(within(failure).queryByRole('button')).not.toBeInTheDocument()
    })

    it('keeps an emphasized image inline with its sentence', async () => {
        const readSessionFile = vi.fn(async () => ({ success: false, error: 'missing', reason: 'not-found' }))
        const api = { readSessionFile } as unknown as ApiClient

        render(
            <I18nProvider>
                <HappyChatProvider value={chatValue(api)}>
                    <MarkdownRenderer content={'Before *![Emphasis chart](images/missing.png)* after'} />
                </HappyChatProvider>
            </I18nProvider>
        )

        const failure = await screen.findByRole('group', { name: 'Emphasis chart' })
        await waitFor(() => expect(failure).toHaveAttribute('data-hapi-markdown-image-failure-layout', 'compact'))
        expect(failure.closest('p')).not.toBeNull()
        expect(failure.closest('em')).not.toBeNull()
    })

    it('distinguishes a size just above the limit from the limit itself', async () => {
        const readSessionFile = vi.fn(async () => ({
            success: false,
            error: 'File is too large to display inline',
            reason: 'too-large',
            size: MAX_MARKDOWN_IMAGE_BYTES + 1,
        }))
        const api = { readSessionFile } as unknown as ApiClient

        renderImage({ src: 'images/edge.png', alt: 'Edge chart', api })

        const failure = await screen.findByRole('group', { name: 'Edge chart' })
        expect(failure).toHaveTextContent(`Image is too large (${MAX_MARKDOWN_IMAGE_BYTES + 1} B; limit 10 MB)`)
    })

    it('does not leak URL credentials into remote failure labels', async () => {
        renderImage({ src: '//user:secret@example.com', alt: 'Credential chart' })

        fireEvent.error(screen.getByRole('img', { name: 'Credential chart' }))
        const failure = await screen.findByRole('group', { name: 'Credential chart' })
        expect(failure).toHaveAttribute('title', 'Credential chart')
        expect(failure.textContent ?? '').not.toContain('secret')
        expect(failure.getAttribute('title') ?? '').not.toContain('secret')
    })

    it('does not nest a retry control inside an interactive option', async () => {
        const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
        const api = { readSessionFile: vi.fn(async () => ({ success: false, error: 'missing', reason: 'not-found' })) } as unknown as ApiClient

        try {
            render(
                <I18nProvider>
                    <HappyChatProvider value={chatValue(api)}>
                        <button type="button">
                            <ChatMarkdownImage src="images/chart.png" alt="Option chart" />
                        </button>
                    </HappyChatProvider>
                </I18nProvider>
            )

            const failure = await screen.findByRole('group', { name: 'Option chart' })
            expect(within(failure).queryByRole('button')).not.toBeInTheDocument()
            expect(failure).toHaveAttribute('data-hapi-markdown-image-failure-layout', 'compact')
            // React reports invalid nesting through format-string arguments ("In HTML, %s cannot
            // be a descendant of <%s>"), so match the diagnostic text, not the substituted DOM.
            const messages = consoleError.mock.calls.map((call) => call.map(String).join(' ')).join('\n')
            expect(messages).not.toMatch(/cannot be a descendant of/)
        } finally {
            consoleError.mockRestore()
        }
    })

    it('does not pull focus back when the user moved on during a retry', async () => {
        let resolveRetry!: (value: { success: boolean; error: string; reason: string }) => void
        const readSessionFile = vi.fn()
            .mockResolvedValueOnce({ success: false, error: 'denied', reason: 'access-denied' })
            .mockImplementationOnce(() => new Promise((resolve) => {
                resolveRetry = resolve
            }))
        const api = { readSessionFile } as unknown as ApiClient

        render(
            <I18nProvider>
                <HappyChatProvider value={chatValue(api)}>
                    <ChatMarkdownImage src="images/chart.png" alt="Abandoned chart" />
                    <input aria-label="Composer" />
                </HappyChatProvider>
            </I18nProvider>
        )

        const failure = await screen.findByRole('group', { name: 'Abandoned chart' })
        const retry = within(failure).getByRole('button', { name: 'Retry Abandoned chart' })
        retry.focus()
        fireEvent.click(retry)
        await waitFor(() => expect(readSessionFile).toHaveBeenCalledTimes(2))

        const composer = screen.getByRole('textbox', { name: 'Composer' })
        composer.focus()
        resolveRetry({ success: false, error: 'denied', reason: 'access-denied' })

        const retriedFailure = await screen.findByRole('group', { name: 'Abandoned chart' })
        expect(within(retriedFailure).getByRole('button', { name: 'Retry Abandoned chart' })).toBeInTheDocument()
        await waitFor(() => expect(document.activeElement).toBe(composer))
    })

    it('restores Retry when a retried thumbnail never settles', async () => {
        const fetchSpy = vi.fn(() => Promise.resolve(new Response(null)))
        vi.stubGlobal('fetch', fetchSpy)
        vi.useFakeTimers()

        try {
            renderImage({ src: 'https://example.com/stall.png', alt: 'Stalled native' })
            fireEvent.error(screen.getByRole('img', { name: 'Stalled native' }))
            fireEvent.click(within(screen.getByRole('group', { name: 'Stalled native' }))
                .getByRole('button', { name: 'Retry Stalled native' }))

            // The cache-busted thumbnail never emits load or error: the retry falls back to the
            // original URL, whose thumbnail never settles either.
            await vi.advanceTimersByTimeAsync(26_000)
            await vi.advanceTimersByTimeAsync(200)
            expect(screen.getByRole('img', { name: 'Stalled native' }))
                .toHaveAttribute('src', 'https://example.com/stall.png')

            await vi.advanceTimersByTimeAsync(10_000)
            await vi.advanceTimersByTimeAsync(200)
            vi.useRealTimers()

            const failure = await screen.findByRole('group', { name: 'Stalled native' })
            expect(failure).toHaveAttribute('data-hapi-markdown-image-failure', 'remote-load-failed')
            expect(within(failure).getByRole('button', { name: 'Retry Stalled native' })).toBeEnabled()
        } finally {
            vi.useRealTimers()
            vi.unstubAllGlobals()
        }
    })

    it('reports an empty local image as a retryable decode failure', async () => {
        const readSessionFile = vi.fn()
            .mockResolvedValueOnce({ success: true, content: '', size: 0 })
            .mockResolvedValueOnce({ success: true, content: encodeBase64('png-bytes'), size: 9 })
        const api = { readSessionFile } as unknown as ApiClient

        renderImage({ src: 'images/empty.png', alt: 'Empty chart', api })

        const failure = await screen.findByRole('group', { name: 'Empty chart' })
        expect(failure).toHaveAttribute('data-hapi-markdown-image-failure', 'decode-failed')
        expect(failure).toHaveTextContent('Image could not be decoded')

        // Populating the file turns the same source into a rendered image on the next attempt.
        fireEvent.click(within(failure).getByRole('button', { name: 'Retry Empty chart' }))
        await waitFor(() => expect(screen.getByRole('img', { name: 'Empty chart' }))
            .toHaveAttribute('src', 'data:image/png;base64,cG5nLWJ5dGVz'))
        expect(readSessionFile).toHaveBeenCalledTimes(2)
    })

    it('ignores a refresh that finishes after its retry expired', async () => {
        let releaseRefresh!: (response: Response) => void
        const fetchSpy = vi.fn((_url: string, init?: RequestInit) => {
            if (init?.mode === 'cors') {
                return new Promise<Response>((resolve) => {
                    releaseRefresh = resolve
                })
            }
            return Promise.resolve(new Response(null))
        })
        vi.stubGlobal('fetch', fetchSpy)
        vi.useFakeTimers()

        try {
            renderImage({ src: 'https://example.com/slow.png', alt: 'Slow refresh' })
            fireEvent.error(screen.getByRole('img', { name: 'Slow refresh' }))
            fireEvent.click(within(screen.getByRole('group', { name: 'Slow refresh' }))
                .getByRole('button', { name: 'Retry Slow refresh' }))

            // The cache-busted thumbnail is rejected, so the retry falls back to a readable refresh
            // whose response never arrives before the retry deadline.
            fireEvent.error(screen.getByRole('img', { name: 'Slow refresh' }))
            await vi.advanceTimersByTimeAsync(26_000)
            vi.useRealTimers()

            const expired = await screen.findByRole('group', { name: 'Slow refresh' })
            fireEvent.click(within(expired).getByRole('button', { name: 'Retry Slow refresh' }))
            const settled = screen.getByRole('img', { name: 'Slow refresh' })
            const settledSrc = settled.getAttribute('src')
            expect(settledSrc).toContain('hapi-retry=')
            fireEvent.load(settled)

            // The expired attempt's refresh finally resolves: it must not replace the newer image.
            const staleResponse = new Response(new Uint8Array([1, 2, 3, 4]), {
                status: 200,
                headers: { 'content-type': 'image/png' },
            })
            releaseRefresh(staleResponse)
            // Let the released response be processed before asserting, so the check cannot pass
            // merely because the stale refresh has not landed yet.
            await act(async () => {
                for (let tick = 0; tick < 5; tick += 1) {
                    await new Promise((resolve) => setTimeout(resolve, 0))
                }
            })
            expect(screen.queryByText('Retrying…')).not.toBeInTheDocument()
            expect(screen.getByRole('img', { name: 'Slow refresh' })).toHaveAttribute('src', settledSrc!)
        } finally {
            vi.useRealTimers()
            vi.unstubAllGlobals()
        }
    })

    it('loads a retried thumbnail eagerly', async () => {
        renderImage({ src: 'https://example.com/lazy.png', alt: 'Eager chart' })
        expect(screen.getByRole('img', { name: 'Eager chart' })).toHaveAttribute('loading', 'lazy')

        fireEvent.error(screen.getByRole('img', { name: 'Eager chart' }))
        fireEvent.click(within(screen.getByRole('group', { name: 'Eager chart' }))
            .getByRole('button', { name: 'Retry Eager chart' }))

        expect(screen.getByRole('img', { name: 'Eager chart' })).toHaveAttribute('loading', 'eager')
    })

    it('refreshes the HTTPS URL the browser upgrades an HTTP image to', async () => {
        const originalLocation = window.location
        Object.defineProperty(window, 'location', {
            configurable: true,
            value: { ...originalLocation, protocol: 'https:', origin: 'https://hapi.example.com' },
        })
        const fetchSpy = vi.fn((_url: string, init?: RequestInit) => {
            if (init?.mode === 'cors') {
                return Promise.resolve(new Response(new Uint8Array([1, 2, 3, 4]), {
                    status: 200,
                    headers: { 'content-type': 'image/png' },
                }))
            }
            return Promise.resolve(new Response(null))
        })
        vi.stubGlobal('fetch', fetchSpy)

        try {
            renderImage({ src: 'http://cdn.example.com/chart.png?sig=abc', alt: 'Upgraded chart' })
            fireEvent.error(screen.getByRole('img', { name: 'Upgraded chart' }))
            fireEvent.click(within(screen.getByRole('group', { name: 'Upgraded chart' }))
                .getByRole('button', { name: 'Retry Upgraded chart' }))

            // The refresh has to address the upgraded URL whose cache entry the thumbnail reads.
            await waitFor(() => expect(fetchSpy.mock.calls.some(([url]) =>
                String(url) === 'https://cdn.example.com/chart.png?sig=abc')).toBe(true))
        } finally {
            vi.unstubAllGlobals()
            Object.defineProperty(window, 'location', { configurable: true, value: originalLocation })
        }
    })

    it('preserves loopback HTTP URLs during retry', async () => {
        const originalLocation = window.location
        Object.defineProperty(window, 'location', {
            configurable: true,
            value: { ...originalLocation, protocol: 'https:', origin: 'https://hapi.example.com' },
        })
        const fetchSpy = vi.fn((_url: string, init?: RequestInit) => {
            if (init?.mode === 'cors') return Promise.resolve(new Response(null))
            return Promise.resolve(new Response(null))
        })
        vi.stubGlobal('fetch', fetchSpy)

        try {
            renderImage({ src: 'http://localhost:8080/chart.png?sig=abc', alt: 'Loopback chart' })
            fireEvent.error(screen.getByRole('img', { name: 'Loopback chart' }))
            fireEvent.click(within(screen.getByRole('group', { name: 'Loopback chart' }))
                .getByRole('button', { name: 'Retry Loopback chart' }))

            // Loopback is potentially trustworthy, so the plain HTTP URL the server actually serves
            // keeps being the refresh target.
            await waitFor(() => expect(fetchSpy).toHaveBeenCalledWith(
                'http://localhost:8080/chart.png?sig=abc',
                expect.objectContaining({ mode: 'cors' }),
            ))
        } finally {
            vi.unstubAllGlobals()
            Object.defineProperty(window, 'location', { configurable: true, value: originalLocation })
        }
    })

    it('reports a session file read rejected with 403 as access denied', async () => {
        const readSessionFile = vi.fn(async () => {
            throw new ApiError('HTTP 403 Forbidden', 403)
        })
        const api = { readSessionFile } as unknown as ApiClient

        renderImage({ src: 'images/chart.png', alt: 'Denied chart', api })

        const failure = await screen.findByRole('group', { name: 'Denied chart' })
        expect(failure).toHaveAttribute('data-hapi-markdown-image-failure', 'access-denied')
    })

    it('keeps the retry announcement region mounted across the activation', async () => {
        const { container } = renderImage({ src: 'https://example.com/announce.png', alt: 'Announced chart' })
        fireEvent.error(screen.getByRole('img', { name: 'Announced chart' }))
        await screen.findByRole('group', { name: 'Announced chart' })

        const region = container.querySelector('[data-hapi-markdown-image-announce]')
        expect(region).not.toBeNull()
        // Mounted and empty while the failure card is shown, so the change can be announced.
        expect(region?.textContent).toBe('')

        fireEvent.click(within(screen.getByRole('group', { name: 'Announced chart' }))
            .getByRole('button', { name: 'Retry Announced chart' }))

        const after = container.querySelector('[data-hapi-markdown-image-announce]')
        expect(after).toBe(region)
        expect(after).toHaveTextContent('Retrying…')

        // The recovered thumbnail keeps its DOM node instead of remounting with stale loaded state.
        const retriedImage = container.querySelector('img')
        expect(retriedImage).not.toBeNull()
        fireEvent.load(retriedImage as HTMLImageElement)
        expect(container.querySelector('img')).toBe(retriedImage)
        expect(after?.textContent).toBe('')
    })

    it('refreshes later native cache variants when the first one stalls', async () => {
        const accepts: (string | null)[] = []
        const fetchSpy = vi.fn((_url: string, init?: RequestInit) => {
            if (init?.mode === 'cors') return Promise.resolve(new Response(null))
            accepts.push((init?.headers as Record<string, string> | undefined)?.Accept ?? null)
            if (accepts.length === 1) {
                // The first candidate never answers until it is aborted.
                return new Promise<Response>((_resolve, reject) => {
                    init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
                })
            }
            return Promise.resolve(new Response(null))
        })
        vi.stubGlobal('fetch', fetchSpy)
        vi.useFakeTimers()

        try {
            renderImage({ src: 'https://example.com/variants.png?sig=abc', alt: 'Variants chart' })
            fireEvent.error(screen.getByRole('img', { name: 'Variants chart' }))
            fireEvent.click(within(screen.getByRole('group', { name: 'Variants chart' }))
                .getByRole('button', { name: 'Retry Variants chart' }))

            await vi.advanceTimersByTimeAsync(6_000)
            vi.useRealTimers()

            expect(accepts).toHaveLength(2)
            expect(accepts[0]).not.toEqual(accepts[1])
        } finally {
            vi.useRealTimers()
            vi.unstubAllGlobals()
        }
    })

    it('restores Retry when a local read never returns', async () => {
        const readSessionFile = vi.fn()
            .mockResolvedValueOnce({ success: false, error: 'missing', reason: 'not-found' })
            .mockImplementationOnce(() => new Promise(() => { /* never settles */ }))
        const api = { readSessionFile } as unknown as ApiClient
        vi.useFakeTimers()

        try {
            renderImage({ src: 'images/stall.png', alt: 'Stalled read', api })
            await vi.advanceTimersByTimeAsync(0)
            fireEvent.click(within(screen.getByRole('group', { name: 'Stalled read' }))
                .getByRole('button', { name: 'Retry Stalled read' }))

            await vi.advanceTimersByTimeAsync(41_000)
            vi.useRealTimers()

            const failure = await screen.findByRole('group', { name: 'Stalled read' })
            expect(within(failure).getByRole('button', { name: 'Retry Stalled read' })).toBeEnabled()
        } finally {
            vi.useRealTimers()
        }
    })

    it('waits for a slow local read before declaring the retry failed', async () => {
        let resolveSlowRead!: (value: { success: boolean; content: string; size: number }) => void
        const readSessionFile = vi.fn()
            .mockResolvedValueOnce({ success: false, error: 'missing', reason: 'not-found' })
            .mockImplementationOnce(() => new Promise((resolve) => {
                resolveSlowRead = resolve
            }))
        const api = { readSessionFile } as unknown as ApiClient
        vi.useFakeTimers()

        try {
            renderImage({ src: 'images/slow.png', alt: 'Slow read', api })
            // Flush the first (immediate) read failure before starting the slow retry.
            await act(async () => { await Promise.resolve() })
            fireEvent.click(within(screen.getByRole('group', { name: 'Slow read' }))
                .getByRole('button', { name: 'Retry Slow read' }))

            // The Hub allows its file RPC 30s; a read that lands afterwards is still valid.
            await vi.advanceTimersByTimeAsync(32_000)
            resolveSlowRead({ success: true, content: encodeBase64('png-bytes'), size: 9 })
            await vi.advanceTimersByTimeAsync(200)
            vi.useRealTimers()

            await waitFor(() => expect(screen.getByRole('img', { name: 'Slow read' }))
                .toHaveAttribute('src', 'data:image/png;base64,cG5nLWJ5dGVz'))
            expect(screen.queryByRole('group', { name: 'Slow read' })).not.toBeInTheDocument()
        } finally {
            vi.useRealTimers()
        }
    })

    it('aborts a pending refresh when the source is superseded', async () => {
        const signals: (AbortSignal | undefined)[] = []
        const fetchSpy = vi.fn((_url: string, init?: RequestInit) => {
            if (init?.mode === 'cors') {
                signals.push(init.signal ?? undefined)
                return new Promise<Response>(() => { /* never settles */ })
            }
            return Promise.resolve(new Response(null))
        })
        vi.stubGlobal('fetch', fetchSpy)

        try {
            const api = { readSessionFile: vi.fn() } as unknown as ApiClient
            const { rerender } = render(
                <I18nProvider>
                    <HappyChatProvider value={chatValue(api)}>
                        <ChatMarkdownImage src="https://example.com/signed.png?sig=abc" alt="Superseded" />
                    </HappyChatProvider>
                </I18nProvider>
            )
            fireEvent.error(screen.getByRole('img', { name: 'Superseded' }))
            fireEvent.click(within(screen.getByRole('group', { name: 'Superseded' }))
                .getByRole('button', { name: 'Retry Superseded' }))
            expect(signals).toHaveLength(1)
            expect(signals[0]?.aborted).toBe(false)

            rerender(
                <I18nProvider>
                    <HappyChatProvider value={chatValue(api)}>
                        <ChatMarkdownImage src="https://example.com/other.png?sig=def" alt="Superseded" />
                    </HappyChatProvider>
                </I18nProvider>
            )

            expect(signals[0]?.aborted).toBe(true)
        } finally {
            vi.unstubAllGlobals()
        }
    })

    it('keeps a load window for the thumbnail after a slow refresh', async () => {
        const fetchSpy = vi.fn((_url: string, init?: RequestInit) => {
            if (init?.mode === 'cors') {
                // The readable response arrives only after most of the refresh budget is gone.
                return new Promise<Response>((resolve) => {
                    setTimeout(() => resolve(new Response(null)), 24_000)
                })
            }
            return Promise.resolve(new Response(null))
        })
        vi.stubGlobal('fetch', fetchSpy)
        vi.useFakeTimers()

        try {
            renderImage({ src: 'https://example.com/slow-window.png?sig=abc', alt: 'Slow window' })
            fireEvent.error(screen.getByRole('img', { name: 'Slow window' }))
            fireEvent.click(within(screen.getByRole('group', { name: 'Slow window' }))
                .getByRole('button', { name: 'Retry Slow window' }))

            await vi.advanceTimersByTimeAsync(24_500)
            // Let React commit the refresh outcome before asserting on the mounted thumbnail.
            await vi.advanceTimersByTimeAsync(200)
            expect(screen.getByRole('img', { name: 'Slow window' })).toBeInTheDocument()

            // Past the overall retry budget the mounted thumbnail still has its own load window.
            await vi.advanceTimersByTimeAsync(2_000)
            await vi.advanceTimersByTimeAsync(200)
            expect(screen.queryByRole('group', { name: 'Slow window' })).not.toBeInTheDocument()

            await vi.advanceTimersByTimeAsync(9_000)
            await vi.advanceTimersByTimeAsync(200)
            vi.useRealTimers()
            expect(await screen.findByRole('group', { name: 'Slow window' })).toBeInTheDocument()
        } finally {
            vi.useRealTimers()
            vi.unstubAllGlobals()
        }
    })

    it('classifies an unparseable remote URL as a non-retryable source', async () => {
        renderImage({ src: 'https://images.example.com:99999/chart.png', alt: 'Bad port' })

        const failure = await screen.findByRole('group', { name: 'Bad port' })
        expect(failure).toHaveAttribute('data-hapi-markdown-image-failure', 'invalid-source')
        expect(within(failure).queryByRole('button')).not.toBeInTheDocument()
    })

    it('gives a late fallback refresh its own window', async () => {
        const fetchSpy = vi.fn((_url: string, init?: RequestInit) => {
            if (init?.mode === 'cors') {
                return new Promise<Response>((resolve) => {
                    setTimeout(() => resolve(new Response(null)), 4_000)
                })
            }
            return Promise.resolve(new Response(null))
        })
        vi.stubGlobal('fetch', fetchSpy)
        vi.useFakeTimers()

        try {
            renderImage({ src: 'https://example.com/late-fallback.png', alt: 'Late fallback' })
            fireEvent.error(screen.getByRole('img', { name: 'Late fallback' }))
            fireEvent.click(within(screen.getByRole('group', { name: 'Late fallback' }))
                .getByRole('button', { name: 'Retry Late fallback' }))

            // The cache-busted URL is only rejected 22 seconds into the retry.
            await vi.advanceTimersByTimeAsync(22_000)
            fireEvent.error(screen.getByRole('img', { name: 'Late fallback' }))

            // The original-URL refresh that follows still gets a window of its own, even though its
            // thumbnail can only mount past the original overall budget.
            await vi.advanceTimersByTimeAsync(4_500)
            await vi.advanceTimersByTimeAsync(200)
            expect(screen.getByRole('img', { name: 'Late fallback' })).toBeInTheDocument()
            expect(screen.queryByRole('group', { name: 'Late fallback' })).not.toBeInTheDocument()
        } finally {
            vi.useRealTimers()
            vi.unstubAllGlobals()
        }
    })

    it('falls back to the original URL when the cache-busted request times out', async () => {
        const fetchSpy = vi.fn((_url: string, init?: RequestInit) => {
            if (init?.mode === 'cors') return Promise.resolve(new Response(null))
            return Promise.resolve(new Response(null))
        })
        vi.stubGlobal('fetch', fetchSpy)
        vi.useFakeTimers()

        try {
            renderImage({ src: 'https://example.com/timeout.png', alt: 'Timed out' })
            fireEvent.error(screen.getByRole('img', { name: 'Timed out' }))
            fireEvent.click(within(screen.getByRole('group', { name: 'Timed out' }))
                .getByRole('button', { name: 'Retry Timed out' }))
            expect(screen.getByRole('img', { name: 'Timed out' }).getAttribute('src')).toContain('hapi-retry=')

            // The cache-busted request never settles: the retry falls back to the original URL.
            await vi.advanceTimersByTimeAsync(26_000)
            await vi.advanceTimersByTimeAsync(200)
            vi.useRealTimers()

            await waitFor(() => expect(screen.getByRole('img', { name: 'Timed out' }))
                .toHaveAttribute('src', 'https://example.com/timeout.png'))
            expect(screen.queryByRole('group', { name: 'Timed out' })).not.toBeInTheDocument()
        } finally {
            vi.useRealTimers()
            vi.unstubAllGlobals()
        }
    })

    it('cancels a discarded readable body before falling back', async () => {
        let cancelled = false
        const stream = new ReadableStream({
            start() { /* keeps the body open */ },
            cancel() { cancelled = true },
        })
        const fetchSpy = vi.fn((_url: string, init?: RequestInit) => {
            if (init?.mode === 'cors') {
                return Promise.resolve(new Response(stream, {
                    status: 200,
                    headers: {
                        'content-type': 'image/png',
                        'content-length': String(MAX_MARKDOWN_IMAGE_BYTES * 2),
                    },
                }))
            }
            return Promise.resolve(new Response(null))
        })
        vi.stubGlobal('fetch', fetchSpy)

        try {
            renderImage({ src: 'https://example.com/big.png?sig=abc', alt: 'Big chart' })
            fireEvent.error(screen.getByRole('img', { name: 'Big chart' }))
            fireEvent.click(within(screen.getByRole('group', { name: 'Big chart' }))
                .getByRole('button', { name: 'Retry Big chart' }))

            await waitFor(() => expect(cancelled).toBe(true))
        } finally {
            vi.unstubAllGlobals()
        }
    })

    it('uses WebKit image headers for an installed iOS PWA', async () => {
        const userAgentSpy = vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(
            'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148',
        )
        const accepts: (string | null)[] = []
        const fetchSpy = vi.fn((_url: string, init?: RequestInit) => {
            if (init?.mode === 'cors') return Promise.resolve(new Response(null))
            accepts.push((init?.headers as Record<string, string> | undefined)?.Accept ?? null)
            return Promise.resolve(new Response(null))
        })
        vi.stubGlobal('fetch', fetchSpy)

        try {
            renderImage({ src: 'https://example.com/pwa.png?sig=abc', alt: 'PWA chart' })
            fireEvent.error(screen.getByRole('img', { name: 'PWA chart' }))
            fireEvent.click(within(screen.getByRole('group', { name: 'PWA chart' }))
                .getByRole('button', { name: 'Retry PWA chart' }))

            await waitFor(() => expect(accepts.length).toBeGreaterThan(0))
            expect(accepts).toEqual(['image/webp,image/png,image/svg+xml,image/*;q=0.8,video/*;q=0.8,*/*;q=0.5'])
        } finally {
            vi.unstubAllGlobals()
            userAgentSpy.mockRestore()
        }
    })

    it('cancels a native reload body when the source is superseded', async () => {
        let cancelled = 0
        const makeStream = () => new ReadableStream({
            start() { /* keeps the body open */ },
            cancel() { cancelled += 1 },
        })
        const fetchSpy = vi.fn((_url: string, init?: RequestInit) => {
            if (init?.mode === 'cors') return Promise.resolve(new Response(null))
            return Promise.resolve(new Response(makeStream(), { status: 200 }))
        })
        vi.stubGlobal('fetch', fetchSpy)

        try {
            const api = { readSessionFile: vi.fn() } as unknown as ApiClient
            const { rerender } = render(
                <I18nProvider>
                    <HappyChatProvider value={chatValue(api)}>
                        <ChatMarkdownImage src="https://example.com/native.png?sig=abc" alt="Native reload" />
                    </HappyChatProvider>
                </I18nProvider>
            )
            fireEvent.error(screen.getByRole('img', { name: 'Native reload' }))
            fireEvent.click(within(screen.getByRole('group', { name: 'Native reload' }))
                .getByRole('button', { name: 'Retry Native reload' }))
            // Headers have arrived and the body is still transferring.
            await waitFor(() => expect(fetchSpy.mock.calls.some(([, init]) => init?.mode === 'no-cors')).toBe(true))
            expect(cancelled).toBe(0)

            rerender(
                <I18nProvider>
                    <HappyChatProvider value={chatValue(api)}>
                        <ChatMarkdownImage src="https://example.com/other.png?sig=def" alt="Native reload" />
                    </HappyChatProvider>
                </I18nProvider>
            )

            await waitFor(() => expect(cancelled).toBeGreaterThan(0))
        } finally {
            vi.unstubAllGlobals()
        }
    })

    it('aborts an opaque native reload when the source is superseded', async () => {
        const signals: (AbortSignal | undefined)[] = []
        const fetchSpy = vi.fn((_url: string, init?: RequestInit) => {
            if (init?.mode === 'cors') return Promise.resolve(new Response(null))
            signals.push(init?.signal ?? undefined)
            // An opaque cross-origin response exposes no body the page can cancel.
            return Promise.resolve(new Response(null))
        })
        vi.stubGlobal('fetch', fetchSpy)

        try {
            const api = { readSessionFile: vi.fn() } as unknown as ApiClient
            const { rerender } = render(
                <I18nProvider>
                    <HappyChatProvider value={chatValue(api)}>
                        <ChatMarkdownImage src="https://example.com/opaque.png?sig=abc" alt="Opaque reload" />
                    </HappyChatProvider>
                </I18nProvider>
            )
            fireEvent.error(screen.getByRole('img', { name: 'Opaque reload' }))
            fireEvent.click(within(screen.getByRole('group', { name: 'Opaque reload' }))
                .getByRole('button', { name: 'Retry Opaque reload' }))
            await waitFor(() => expect(signals.length).toBeGreaterThan(0))
            expect(signals[0]?.aborted).toBe(false)

            rerender(
                <I18nProvider>
                    <HappyChatProvider value={chatValue(api)}>
                        <ChatMarkdownImage src="https://example.com/other.png?sig=def" alt="Opaque reload" />
                    </HappyChatProvider>
                </I18nProvider>
            )

            // Without a body handle the request itself has to be aborted.
            expect(signals[0]?.aborted).toBe(true)
        } finally {
            vi.unstubAllGlobals()
        }
    })

    it('upgrades a DNS host that merely starts with 127', async () => {
        const originalLocation = window.location
        Object.defineProperty(window, 'location', {
            configurable: true,
            value: { ...originalLocation, protocol: 'https:', origin: 'https://hapi.example.com' },
        })
        const fetchSpy = vi.fn((_url: string, init?: RequestInit) => {
            if (init?.mode === 'cors') return Promise.resolve(new Response(null))
            return Promise.resolve(new Response(null))
        })
        vi.stubGlobal('fetch', fetchSpy)

        try {
            renderImage({ src: 'http://127.images.example/chart.png?sig=abc', alt: 'Lookalike chart' })
            fireEvent.error(screen.getByRole('img', { name: 'Lookalike chart' }))
            fireEvent.click(within(screen.getByRole('group', { name: 'Lookalike chart' }))
                .getByRole('button', { name: 'Retry Lookalike chart' }))

            // Not a loopback address: the browser would upgrade it, so the refresh must too.
            await waitFor(() => expect(fetchSpy).toHaveBeenCalledWith(
                'https://127.images.example/chart.png?sig=abc',
                expect.objectContaining({ mode: 'cors' }),
            ))
        } finally {
            vi.unstubAllGlobals()
            Object.defineProperty(window, 'location', { configurable: true, value: originalLocation })
        }
    })

    it('strips encoded Windows directories from failure labels', async () => {
        const { container } = renderImage({ src: 'https://example.com/dir%5Csub%5Cchart.png', alt: '' })

        fireEvent.error(container.querySelector('img') as HTMLImageElement)
        const failure = await screen.findByRole('group', { name: 'chart.png' })
        expect(failure).not.toHaveTextContent('dir')
        expect(failure).toHaveAttribute('title', 'chart.png')
    })

    it('keeps an in-workspace absolute path behind the session file API', async () => {
        const readSessionFile = vi.fn(async () => ({
            success: true,
            content: encodeBase64('png-bytes'),
            size: 9,
        }))
        const api = { readSessionFile } as unknown as ApiClient

        renderImage({ src: '/home/ada/coding/hapi/images/chart.png', alt: 'Absolute chart', api })

        await waitFor(() => expect(screen.getByRole('img', { name: 'Absolute chart' }).tagName).toBe('IMG'))
        expect(readSessionFile).toHaveBeenCalledWith('session-1', '/home/ada/coding/hapi/images/chart.png', MAX_MARKDOWN_IMAGE_BYTES, expect.any(AbortSignal))
    })

    it('waits for the refreshed body before remounting a signed thumbnail', async () => {
        let closeBody: (() => void) | undefined
        let nativeHeadersArrived = false
        let nativeCalls = 0
        const fetchSpy = vi.fn((_url: string, init?: RequestInit) => {
            // The readable probe is declined so the native cache refresh runs.
            if (init?.mode === 'cors') return Promise.resolve(new Response(null))
            nativeCalls += 1
            if (nativeCalls > 1) return Promise.resolve(new Response(null))
            nativeHeadersArrived = true
            // Headers arrive immediately; the replacement body is still being transferred.
            const body = new ReadableStream<Uint8Array>({
                start(controller) {
                    controller.enqueue(new Uint8Array([1, 2, 3]))
                    closeBody = () => controller.close()
                },
            })
            return Promise.resolve(new Response(body, { headers: { 'content-type': 'image/svg+xml' } }))
        })
        vi.stubGlobal('fetch', fetchSpy)

        try {
            renderImage({ src: 'https://example.com/signed.svg?sig=abc', alt: 'Streamed chart' })
            fireEvent.error(screen.getByRole('img', { name: 'Streamed chart' }))
            fireEvent.click(within(screen.getByRole('group', { name: 'Streamed chart' }))
                .getByRole('button', { name: 'Retry Streamed chart' }))

            await waitFor(() => expect(nativeHeadersArrived).toBe(true))
            // Give a remount on headers-only every chance to happen before asserting it did not.
            await act(async () => {
                for (let tick = 0; tick < 5; tick += 1) {
                    await new Promise((resolve) => setTimeout(resolve, 0))
                }
            })
            // The shared cache entry is only replaced once the whole body has landed, so remounting
            // now would read the undecodable response this refresh is replacing.
            expect(screen.queryByRole('img', { name: 'Streamed chart' })).not.toBeInTheDocument()
            expect(screen.getByRole('status')).toHaveTextContent('Retrying…')

            closeBody?.()

            await waitFor(() => expect(screen.getByRole('img', { name: 'Streamed chart' }))
                .toHaveAttribute('src', 'https://example.com/signed.svg?sig=abc'))
        } finally {
            vi.unstubAllGlobals()
        }
    })

    it('offers no Retry for a mixed-content IP literal on an HTTPS page', async () => {
        const originalLocation = window.location
        Object.defineProperty(window, 'location', {
            configurable: true,
            value: { ...originalLocation, protocol: 'https:', origin: 'https://hapi.example.com' },
        })
        try {
            renderImage({ src: 'http://192.0.2.77/chart.png', alt: 'Mixed content chart' })

            const failure = await screen.findByRole('group', { name: 'Mixed content chart' })
            expect(failure).toHaveAttribute('data-hapi-markdown-image-failure', 'invalid-source')
            expect(within(failure).queryByRole('button')).not.toBeInTheDocument()
        } finally {
            Object.defineProperty(window, 'location', { configurable: true, value: originalLocation })
        }
    })

    it('keeps Retry for a loopback HTTP image on an HTTPS page', async () => {
        const originalLocation = window.location
        Object.defineProperty(window, 'location', {
            configurable: true,
            value: { ...originalLocation, protocol: 'https:', origin: 'https://hapi.example.com' },
        })
        try {
            renderImage({ src: 'http://127.0.0.1:8080/chart.png', alt: 'Loopback retry chart' })
            fireEvent.error(screen.getByRole('img', { name: 'Loopback retry chart' }))

            const failure = await screen.findByRole('group', { name: 'Loopback retry chart' })
            expect(failure).toHaveAttribute('data-hapi-markdown-image-failure', 'remote-load-failed')
            expect(within(failure).getByRole('button', { name: 'Retry Loopback retry chart' })).toBeInTheDocument()
        } finally {
            Object.defineProperty(window, 'location', { configurable: true, value: originalLocation })
        }
    })
})
