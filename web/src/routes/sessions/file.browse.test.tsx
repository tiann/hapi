import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import FilePage, { isBinaryContent, isPureBrowseFileSearch } from '@/routes/sessions/file'
import { I18nProvider } from '@/lib/i18n-context'
import { encodeBase64 } from '@/lib/utils'

const getGitDiffFileMock = vi.hoisted(() => vi.fn())
const readSessionFileMock = vi.hoisted(() => vi.fn())

const filePath = 'src/index.ts'
const encodedPath = encodeBase64(filePath)
const fileContent = 'export const answer = 42\n'
const encodedContent = encodeBase64(fileContent)

vi.mock('@tanstack/react-router', () => ({
    useParams: () => ({ sessionId: 'session-browse' }),
    useSearch: () => ({
        path: encodedPath,
        tab: 'directories' as const,
        staged: undefined,
    }),
}))

vi.mock('@/lib/app-context', () => ({
    useAppContext: () => ({
        api: {
            getGitDiffFile: getGitDiffFileMock,
            readSessionFile: readSessionFileMock,
        },
    }),
}))

vi.mock('@/hooks/useAppGoBack', () => ({
    useAppGoBack: () => vi.fn(),
}))

vi.mock('@/lib/shiki', () => ({
    langAlias: { ts: 'typescript' },
    useShikiHighlighter: (content: string) => content,
}))

describe('file viewer pure-browse and binary detection', () => {
    beforeEach(() => {
        vi.clearAllMocks()
        getGitDiffFileMock.mockResolvedValue({ success: true, stdout: '' })
        readSessionFileMock.mockResolvedValue({
            success: true,
            content: encodedContent,
            size: fileContent.length,
        })
        window.localStorage.clear()
        window.sessionStorage.clear()
    })

    it('classifies pure browse navigation (directories, chat origin, search) without diff RTT', () => {
        expect(isPureBrowseFileSearch({ tab: 'directories' })).toBe(true)
        expect(isPureBrowseFileSearch({ origin: 'chat' })).toBe(true)
        expect(isPureBrowseFileSearch({ query: 'readme' })).toBe(true)
        expect(isPureBrowseFileSearch({ staged: true, tab: 'directories' })).toBe(false)
        expect(isPureBrowseFileSearch({ staged: false })).toBe(false)
        expect(isPureBrowseFileSearch({ tab: 'changes' })).toBe(false)
        expect(isPureBrowseFileSearch({})).toBe(false)
    })

    it('detects binary content using only the first 8,192 characters without full-string split', () => {
        expect(isBinaryContent('')).toBe(false)
        expect(isBinaryContent('hello world\n\tline 2\r\n')).toBe(false)
        expect(isBinaryContent('prefix\0binary')).toBe(true)
        expect(isBinaryContent('\x01\x02\x03\x04\x05abc')).toBe(true)
        // A NUL byte past 8,192 characters is outside the bounded fast scan window
        const longTextWithTailNul = 'a'.repeat(8_192) + '\0'
        expect(isBinaryContent(longTextWithTailNul)).toBe(false)
        const longTextWithBoundaryNul = 'a'.repeat(8_191) + '\0'
        expect(isBinaryContent(longTextWithBoundaryNul)).toBe(true)
    })

    it('opens pure-browse files directly in file mode without issuing a git diff request', async () => {
        const queryClient = new QueryClient({
            defaultOptions: { queries: { retry: false } },
        })
        render(
            <QueryClientProvider client={queryClient}>
                <I18nProvider>
                    <FilePage />
                </I18nProvider>
            </QueryClientProvider>
        )

        await waitFor(() => {
            expect(screen.getByRole('code')).toHaveTextContent('export const answer = 42')
        })
        expect(readSessionFileMock).toHaveBeenCalledTimes(1)
        expect(getGitDiffFileMock).not.toHaveBeenCalled()
    })
})
