import ReactDOM from 'react-dom/client'
import type { ApiClient } from '../src/api/client'
import { MarkdownRenderer } from '../src/components/MarkdownRenderer'
import { HappyChatProvider, type HappyChatContextValue } from '../src/components/AssistantChat/context'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger } from '../src/components/ui/dialog'
import { I18nProvider } from '../src/lib/i18n-context'
import '../src/index.css'

const SVG_CONTENT = '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="160"><rect width="480" height="160" rx="20" fill="#0f766e"/><text x="24" y="92" fill="white" font-family="Arial" font-size="32">chat local image</text></svg>'
const SVG_BASE64 = btoa(SVG_CONTENT)
const REMOTE_IMAGE_URL = new URL('/favicon.ico', window.location.origin).href
const BASE_CONTENT = `# Chat Markdown image fixture

[![Local chart](images/chart.svg)](report.md)

![Remote chart](${REMOTE_IMAGE_URL})

![Retry chart](images/retry.svg)

![Blocked chart](/outside/secret.png)

An image inside a sentence: ![Inline broken](images/slow-inline.svg) and the prose continues.

Before *![Emphasis broken](images/missing.svg)* after.

![Slow chart](images/slow.svg)`

// The remote retry cases need request interception, so they are opt-in.
const search = new URLSearchParams(window.location.search)
const BASE_REMOTE_CONTENT = search.get('remote-retry') === '1'
    ? `${BASE_CONTENT}

Retry a remote inline image: ![Remote inline](https://retry.example.test/inline.png) and keep reading.

![Signed remote](https://retry.example.test/signed.png?sig=abc)`
    : BASE_CONTENT
// A cross-origin URL served by the test's own HTTP server, used for the `Vary: Accept` cache check.
const CROSS_ORIGIN_URL = search.get('remote-url')
const CONTENT = CROSS_ORIGIN_URL
    ? `${BASE_REMOTE_CONTENT}

![Vary remote](${CROSS_ORIGIN_URL})`
    : BASE_REMOTE_CONTENT

let retryReads = 0
let slowReads = 0
let inlineReads = 0

const API = {
    readSessionFile: async (_sessionId: string, path: string, _maxBytes?: number) => {
        if (path === 'images/chart.svg') {
            return { success: true, content: SVG_BASE64, size: SVG_CONTENT.length }
        }
        if (path === 'images/retry.svg') {
            retryReads += 1
            if (retryReads === 1) {
                return { success: false, error: 'temporarily unavailable', reason: 'read-failed' }
            }
            return { success: true, content: SVG_BASE64, size: SVG_CONTENT.length }
        }
        if (path === 'images/missing.svg') {
            return { success: false, error: 'missing', reason: 'not-found' }
        }
        if (path === 'images/slow-inline.svg') {
            inlineReads += 1
            if (inlineReads === 1) {
                return { success: false, error: 'missing', reason: 'not-found' }
            }
            await new Promise((resolve) => setTimeout(resolve, 700))
            return { success: false, error: 'missing', reason: 'not-found' }
        }
        if (path === 'images/slow.svg') {
            slowReads += 1
            if (slowReads === 1) {
                return { success: false, error: 'temporarily unavailable', reason: 'read-failed' }
            }
            await new Promise((resolve) => setTimeout(resolve, 700))
            return { success: true, content: SVG_BASE64, size: SVG_CONTENT.length }
        }
        return { success: false, error: 'outside workspace', reason: 'outside-workspace' }
    },
} as unknown as ApiClient

const chatValue: HappyChatContextValue = {
    api: API,
    sessionId: 'fixture-session',
    metadata: { path: '/workspace', host: 'fixture' },
    terminalToolDisplayMode: 'compact',
    showSessionSummaryInChat: false,
    disabled: false,
    onRefresh: () => {},
    hasMoreMessages: false,
    isSyncingTail: false,
    isLoadingMoreMessages: false,
    loadOlderMessagesPreservingScroll: async () => 'loaded',
}

const theme = new URLSearchParams(window.location.search).get('theme') === 'light' ? 'light' : 'dark'
document.documentElement.dataset.theme = theme
document.documentElement.style.colorScheme = theme
document.documentElement.style.backgroundColor = theme === 'light' ? '#ffffff' : '#1c1c1e'
const root = document.getElementById('root')
if (!root) throw new Error('missing #root')

ReactDOM.createRoot(root).render(
    <I18nProvider>
        <HappyChatProvider value={chatValue}>
            <MarkdownRenderer content={CONTENT} />
            <Dialog>
                <DialogTrigger asChild>
                    <button type="button" className="mt-6 rounded-md border border-white/20 px-3 py-2">
                        Open tool detail
                    </button>
                </DialogTrigger>
                <DialogContent className="max-h-56 overflow-auto" aria-describedby={undefined}>
                    <DialogHeader className="text-left">
                        <DialogTitle>Tool detail</DialogTitle>
                    </DialogHeader>
                    <div className="max-h-24 overflow-auto">
                        <MarkdownRenderer content="![Dialog chart](images/chart.svg)" />
                    </div>
                </DialogContent>
            </Dialog>
        </HappyChatProvider>
    </I18nProvider>
)
